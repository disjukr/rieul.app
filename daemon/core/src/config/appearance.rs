use super::{load_or_default, save, ConfigError, SystemConfig};
use serde_yaml::Value;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use yaml_edit::YamlFile;

static CONFIG_EDIT: Mutex<()> = Mutex::new(());

pub fn read_daemon_name(config_path: &Path) -> io::Result<Option<String>> {
    let config = load_or_default(config_path).map_err(io::Error::other)?;
    let name = normalize(config.name.as_deref().unwrap_or_default())?;
    Ok((!name.is_empty()).then(|| name.to_owned()))
}

pub fn write_daemon_name(config_path: &Path, name: &str) -> io::Result<()> {
    let name = normalize(name)?;
    edit_scalar(config_path, "name", (!name.is_empty()).then_some(name))
}

fn normalize(name: &str) -> io::Result<&str> {
    let name = name.trim();
    if name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Daemon name must be at most 80 characters, without control characters.",
        ));
    }
    Ok(name)
}

/// One-time cutover. Only the old per-config sidecar is considered, and an
/// explicit name (even a blank one) in the user's YAML always wins.
pub fn import_daemon_name(config_path: &Path) -> io::Result<()> {
    let mut old = config_path.as_os_str().to_os_string();
    old.push(".name");
    let old = PathBuf::from(old);
    let file = match fs::File::open(&old) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    let mut name = String::new();
    file.take(513).read_to_string(&mut name)?;
    if name.len() > 512 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid legacy daemon name.",
        ));
    }
    let name = normalize(&name)?;
    if !name.is_empty() {
        edit_document(config_path, |source| {
            if mapping(source)?.contains_key("name") {
                return Ok(source.to_owned());
            }
            replace_scalar(source, "name", Some(name))
        })?;
    }
    fs::remove_file(old)
}

/// Existing configs may have changed since startup. Apply just the CLI
/// override and leave the display name, certificates and other edits alone.
pub fn save_listen_addr(path: &Path, config: &SystemConfig) -> Result<(), ConfigError> {
    if !path.try_exists()? {
        return save(path, config);
    }
    Ok(edit_scalar(path, "listenAddr", Some(&config.listen_addr))?)
}

fn edit_scalar(path: &Path, key: &str, value: Option<&str>) -> io::Result<()> {
    edit_document(path, |source| replace_scalar(source, key, value))
}

fn edit_document(path: &Path, update: impl Fn(&str) -> io::Result<String>) -> io::Result<()> {
    let _guard = CONFIG_EDIT
        .lock()
        .map_err(|_| io::Error::other("Configuration edit failed."))?;
    let path = if path.try_exists()? {
        path.canonicalize()?
    } else {
        path.to_owned()
    };
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let read = || match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    };
    for _ in 0..3 {
        let original = read()?;
        let source = original.as_deref().unwrap_or_default();
        let updated = update(source)?;
        if updated == source {
            return Ok(());
        }
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(updated.as_bytes())?;
        if let Ok(metadata) = fs::metadata(&path) {
            file.as_file().set_permissions(metadata.permissions())?;
        }
        file.as_file().sync_all()?;
        // Do not overwrite edits made by the user while parsing or writing.
        if read()? != original {
            continue;
        }
        file.persist(&path).map_err(|err| err.error)?;
        #[cfg(unix)]
        fs::File::open(parent)?.sync_all()?;
        return Ok(());
    }
    Err(io::Error::other("Configuration changed during the edit."))
}

fn mapping(yaml: &str) -> io::Result<serde_yaml::Mapping> {
    match serde_yaml::from_str(yaml).map_err(io::Error::other)? {
        Value::Mapping(map) => Ok(map),
        Value::Null => Ok(Default::default()),
        _ => Err(io::Error::other("Expected a YAML mapping.")),
    }
}

fn replace_scalar(source: &str, key: &str, value: Option<&str>) -> io::Result<String> {
    let mut expected = mapping(source)?;
    if let Some(value) = value {
        if expected.get(key).and_then(Value::as_str) == Some(value) {
            return Ok(source.to_owned());
        }
        expected.insert(key.into(), value.into());
    } else if expected.remove(key).is_none() {
        return Ok(source.to_owned());
    }

    let yaml = source.parse::<YamlFile>().map_err(io::Error::other)?;
    let mut updated = if let Some(doc) = yaml.document() {
        if let Some(value) = value {
            // A JSON-quoted scalar is also a YAML string, even for names such
            // as "null", "2026", or values containing colons or comments.
            let quoted = serde_json::to_string(value)?;
            let fragment = format!("value: {quoted}")
                .parse::<yaml_edit::Document>()
                .map_err(io::Error::other)?;
            let scalar = fragment
                .get("value")
                .ok_or_else(|| io::Error::other("Invalid scalar."))?;
            doc.set(key, scalar);
        } else {
            doc.remove(key);
        }
        yaml.to_string()
    } else {
        let separator = if source.is_empty() || source.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        format!(
            "{source}{separator}{key}: {}\n",
            serde_json::to_string(&value)?
        )
    };
    if source.contains("\r\n") {
        updated = updated.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    // Verify the *whole* document with the daemon's parser, including fields
    // not represented in SystemConfig, before replacing the original file.
    if mapping(&updated)? != expected {
        return Err(io::Error::other("Could not preserve configuration fields."));
    }
    serde_yaml::from_str::<SystemConfig>(&updated).map_err(io::Error::other)?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_unrelated_settings_and_comments() {
        let source = "# studio settings\r\nlistenAddr: 0.0.0.0:9012 # LAN\r\nname: Office # display\r\n# retained\r\nother:\r\n  name: 'nested'\r\n  port: 7\r\n";
        for name in ["리을 Studio", "null", "true", "007", "a: # \u{1f600} '\\\""] {
            let changed = replace_scalar(source, "name", Some(name)).unwrap();
            assert!(
                changed.contains("# studio settings\r\nlistenAddr: 0.0.0.0:9012 # LAN\r\n"),
                "{changed:?}"
            );
            assert!(
                changed.contains(
                    "# display\r\n# retained\r\nother:\r\n  name: 'nested'\r\n  port: 7\r\n"
                ),
                "{changed:?}"
            );
            assert_eq!(
                serde_yaml::from_str::<SystemConfig>(&changed)
                    .unwrap()
                    .name
                    .as_deref(),
                Some(name)
            );
            let cleared = replace_scalar(&changed, "name", None).unwrap();
            assert!(
                cleared.contains("# retained\r\nother:\r\n  name: 'nested'\r\n  port: 7\r\n"),
                "{cleared:?}"
            );
        }
    }

    #[test]
    fn appends_to_manual_configs_and_does_not_overwrite_invalid_yaml() {
        for source in [
            "",
            "# comment\n",
            "domain: host",
            "---\n# comment\nlistenAddr: 'a'\n",
            "{domain: host}",
        ] {
            let changed = replace_scalar(source, "name", Some("test")).unwrap();
            assert_eq!(
                serde_yaml::from_str::<SystemConfig>(&changed)
                    .unwrap()
                    .name
                    .as_deref(),
                Some("test")
            );
            let cleared = replace_scalar(&changed, "name", None).unwrap();
            assert_eq!(
                serde_yaml::from_str::<SystemConfig>(&cleared).unwrap().name,
                None
            );
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rieul.yaml");
        fs::write(&path, "tls: [broken").unwrap();
        assert!(write_daemon_name(&path, "ignored").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "tls: [broken");
    }

    #[test]
    fn explicit_empty_yaml_name_prevents_legacy_import() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rieul.yaml");
        let old = dir.path().join("rieul.yaml.name");
        for source in ["name: null\n", "name: ''\n", "name:\n"] {
            fs::write(&path, source).unwrap();
            fs::write(&old, "Legacy").unwrap();
            import_daemon_name(&path).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), source);
            assert_eq!(read_daemon_name(&path).unwrap(), None);
            assert!(!old.exists());
        }
    }

    #[test]
    fn cutover_happens_once_and_listen_changes_keep_the_latest_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rieul.yaml");
        let old = dir.path().join("rieul.yaml.name");
        fs::write(&path, "# custom\nlistenAddr: 0.0.0.0:9012\n").unwrap();
        fs::write(&old, "Saved").unwrap();
        let mut stale_config = load_or_default(&path).unwrap();
        import_daemon_name(&path).unwrap();
        assert_eq!(read_daemon_name(&path).unwrap().as_deref(), Some("Saved"));
        assert!(!old.exists());
        write_daemon_name(&path, "New").unwrap();
        fs::write(&old, "Saved").unwrap();
        import_daemon_name(&path).unwrap();
        stale_config.listen_addr = "127.0.0.1:4567".into();
        save_listen_addr(&path, &stale_config).unwrap();
        assert_eq!(read_daemon_name(&path).unwrap().as_deref(), Some("New"));
        assert!(fs::read_to_string(&path).unwrap().starts_with("# custom\n"));
        write_daemon_name(&path, "").unwrap();
        import_daemon_name(&path).unwrap();
        assert_eq!(read_daemon_name(&path).unwrap(), None);
    }
}
