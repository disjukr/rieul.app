use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use rieul_daemon_core::generated::rpc::AppEntry;
use rieul_daemon_core::traits::ServiceError;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::{MAX_APP_ICON_BYTES, MAX_SYSTEM_APPS, system_entry, validate_local_platform_path};

#[derive(Clone, Copy)]
pub struct User {
    pub uid: u32,
    pub sudo: bool,
}

fn command(user: User, program: &str) -> Command {
    if user.sudo {
        let mut command = Command::new("/usr/bin/sudo");
        command.args(["-n", "-H", "-u", &format!("#{}", user.uid), "--", program]);
        command
    } else {
        Command::new(program)
    }
}

async fn output(mut command: Command, limit: usize) -> Result<(bool, Vec<u8>), ServiceError> {
    let fail = |error: std::io::Error| ServiceError::OperationFailed(error.to_string());
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(fail)?;
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .expect("piped stdout")
            .take(limit as u64 + 1)
            .read_to_end(&mut output)
            .await
            .map_err(fail)?;
        if output.len() > limit {
            return Err(ServiceError::OperationFailed(
                "macOS app metadata exceeds limit".into(),
            ));
        }
        let success = child.wait().await.map_err(fail)?.success();
        Ok((success, output))
    })
    .await
    .map_err(|_| ServiceError::OperationFailed("macOS app metadata query timed out".into()))?
}

pub async fn inspect_path(user: User, path: &str) -> Result<bool, ServiceError> {
    validate_local_platform_path(path)?;
    let mut stat = command(user, "/usr/bin/stat");
    stat.args(["-f", "%HT", path]);
    let (ok, kind) = output(stat, 128).await?;
    if !ok {
        return Err(ServiceError::NotFound);
    }
    let directory = match std::str::from_utf8(&kind).unwrap_or("").trim() {
        "Directory" => true,
        "Regular File" => false,
        _ => return Err(ServiceError::InvalidPath),
    };
    let mut access = command(user, "/bin/test");
    access.args(["-r", path]);
    if !output(access, 1).await?.0 {
        return Err(ServiceError::PermissionDenied);
    }
    if directory {
        let mut access = command(user, "/bin/test");
        access.args(["-x", path]);
        if !output(access, 1).await?.0 {
            return Err(ServiceError::PermissionDenied);
        }
    }
    Ok(directory)
}

pub async fn list(user: User, home: PathBuf) -> Result<Vec<AppEntry>, ServiceError> {
    let mut paths = Vec::new();
    for root in [
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
        home.join("Applications"),
    ] {
        let mut find = command(user, "/usr/bin/find");
        find.arg("-P").arg(root).args([
            "-xdev",
            "-maxdepth",
            "3",
            "-type",
            "d",
            "-iname",
            "*.app",
            "-prune",
            "-print0",
        ]);
        let (_, bytes) = output(find, 1024 * 1024).await?;
        for path in bytes
            .split(|b| *b == 0)
            .filter_map(|path| std::str::from_utf8(path).ok())
        {
            if path.ends_with(".app") && path.starts_with('/') {
                paths.push(PathBuf::from(path));
            }
        }
    }
    paths.sort();
    paths.dedup();
    paths.truncate(MAX_SYSTEM_APPS);
    let mut entries = Vec::new();
    let mut workers = tokio::task::JoinSet::new();
    for (index, path) in paths.into_iter().enumerate() {
        if workers.len() >= 8 {
            if let Some(Ok(Some(entry))) = workers.join_next().await {
                entries.push(entry);
            }
        }
        workers.spawn(inspect_bundle(user, path, index < 128));
    }
    while let Some(result) = workers.join_next().await {
        if let Ok(Some(entry)) = result {
            entries.push(entry);
        }
    }
    Ok(entries)
}

pub(crate) fn process_bundle(exe: &Path, home: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    if macos.file_name()? != "MacOS"
        || contents.file_name()? != "Contents"
        || !bundle.extension()?.eq_ignore_ascii_case("app")
    {
        return None;
    }
    let user_applications = home.join("Applications");
    let allowed_roots = [
        Path::new("/Applications"),
        Path::new("/System/Applications"),
        Path::new("/System/Library/CoreServices"),
        user_applications.as_path(),
    ];
    if !allowed_roots.iter().any(|root| bundle.starts_with(root))
        || !physical_parts(Path::new("/"), exe.strip_prefix("/").ok()?)?.is_file()
    {
        return None;
    }
    use std::os::unix::ffi::OsStrExt;
    let native = std::ffi::CString::new(bundle.as_os_str().as_bytes()).ok()?;
    let mut mount = std::mem::MaybeUninit::<libc::statfs>::uninit();
    if unsafe { libc::statfs(native.as_ptr(), mount.as_mut_ptr()) } != 0
        || unsafe { mount.assume_init().f_flags } & libc::MNT_LOCAL as u32 == 0
    {
        return None;
    }
    Some(bundle.to_owned())
}

pub(crate) async fn process_bundle_icon(user: User, path: &Path) -> Option<Vec<u8>> {
    let plist = read_bundle_plist(user, path).await;
    bundle_icon(user, path, &plist).await
}

async fn read_bundle_plist(user: User, path: &Path) -> Value {
    let plist = path.join("Contents/Info.plist");
    if physical_parts(path, Path::new("Contents/Info.plist")).is_some() {
        let mut plutil = command(user, "/usr/bin/plutil");
        plutil
            .args(["-convert", "json", "-o", "-", "--"])
            .arg(plist);
        match output(plutil, 256 * 1024).await {
            Ok((true, output)) => serde_json::from_slice(&output).unwrap_or(Value::Null),
            _ => Value::Null,
        }
    } else {
        Value::Null
    }
}

async fn inspect_bundle(user: User, path: PathBuf, with_icon: bool) -> Option<AppEntry> {
    let bundle = path.to_str()?.to_owned();
    let plist = read_bundle_plist(user, &path).await;
    let display_name = plist["CFBundleDisplayName"]
        .as_str()
        .or_else(|| plist["CFBundleName"].as_str())
        .or_else(|| path.file_stem().and_then(OsStr::to_str))?
        .to_owned();
    let os_app_id = plist["CFBundleIdentifier"].as_str().map(ToOwned::to_owned);
    let extensions = associated_extensions(&plist);
    let icon = if with_icon {
        bundle_icon(user, &path, &plist).await
    } else {
        None
    };
    system_entry(display_name, bundle, os_app_id, icon, extensions)
}

fn associated_extensions(plist: &Value) -> Vec<String> {
    use std::collections::HashMap;
    fn strings(value: &Value) -> Vec<&str> {
        match value {
            Value::String(s) => vec![s],
            Value::Array(values) => values.iter().take(128).filter_map(Value::as_str).collect(),
            _ => vec![],
        }
    }
    let mut tags = HashMap::new();
    for field in ["UTImportedTypeDeclarations", "UTExportedTypeDeclarations"] {
        for ty in plist[field].as_array().into_iter().flatten().take(128) {
            if let Some(id) = ty["UTTypeIdentifier"].as_str() {
                tags.insert(
                    id,
                    strings(&ty["UTTypeTagSpecification"]["public.filename-extension"]),
                );
            }
        }
    }
    let mut result = Vec::new();
    for doc in plist["CFBundleDocumentTypes"]
        .as_array()
        .into_iter()
        .flatten()
        .take(128)
    {
        if doc["CFBundleTypeRole"].as_str() == Some("None") {
            continue;
        }
        result.extend(strings(&doc["CFBundleTypeExtensions"]));
        for id in strings(&doc["LSItemContentTypes"]) {
            if let Some(extensions) = tags.get(id) {
                result.extend(extensions.iter().copied());
            }
        }
        if result.len() >= 128 {
            break;
        }
    }
    result
        .into_iter()
        .take(128)
        .map(ToOwned::to_owned)
        .collect()
}

fn physical_parts(base: &Path, relative: &Path) -> Option<PathBuf> {
    // Inspect only fixed path components and never follow a bundle resource
    // symlink to an external icon or property list.
    let mut path = base.to_owned();
    for part in relative.components() {
        let Component::Normal(part) = part else {
            return None;
        };
        path.push(part);
        if std::fs::symlink_metadata(&path).ok()?.is_symlink() {
            return None;
        }
    }
    Some(path)
}

async fn bundle_icon(user: User, bundle: &Path, plist: &Value) -> Option<Vec<u8>> {
    let file = plist["CFBundleIconFile"]
        .as_str()
        .or_else(|| plist["CFBundleIconName"].as_str())?;
    if file.is_empty()
        || file.len() > 240
        || Path::new(file).components().count() != 1
        || !matches!(
            Path::new(file).components().next(),
            Some(Component::Normal(_))
        )
    {
        return None;
    }
    let mut relative = PathBuf::from("Contents/Resources").join(file);
    match relative.extension().and_then(OsStr::to_str) {
        None => {
            relative.set_extension("icns");
        }
        Some(ext) if ext.eq_ignore_ascii_case("icns") || ext.eq_ignore_ascii_case("png") => {}
        _ => return None,
    }
    let icon = physical_parts(bundle, &relative)?;
    let metadata = std::fs::symlink_metadata(&icon).ok()?;
    if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
        return None;
    }

    let output_dir = tempfile::Builder::new()
        .prefix("rieul-app-icon-")
        .tempdir_in("/private/tmp")
        .ok()?;
    if user.sudo {
        std::os::unix::fs::chown(output_dir.path(), Some(user.uid), None).ok()?;
    }
    let png = output_dir.path().join("icon.png");
    let mut sips = command(user, "/usr/bin/sips");
    sips.args(["-s", "format", "png", "-Z", "48"])
        .arg(&icon)
        .arg("-o")
        .arg(&png);
    if !output(sips, 8 * 1024).await.ok()?.0 {
        return None;
    }
    let mut cat = command(user, "/bin/cat");
    cat.arg(png);
    let (ok, bytes) = output(cat, MAX_APP_ICON_BYTES).await.ok()?;
    ok.then_some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_declared_document_extensions_but_not_none_roles() {
        let metadata = serde_json::json!({
            "CFBundleDocumentTypes": [
                {"CFBundleTypeRole":"Viewer", "CFBundleTypeExtensions":["png","jpeg"]},
                {"CFBundleTypeRole":"Editor", "LSItemContentTypes":["org.rieul.test"]},
                {"CFBundleTypeRole":"None", "CFBundleTypeExtensions":["secret"]}
            ],
            "UTExportedTypeDeclarations": [
                {"UTTypeIdentifier":"org.rieul.test", "UTTypeTagSpecification":{"public.filename-extension":"rieultest"}}
            ],
        });
        assert_eq!(
            associated_extensions(&metadata),
            ["png", "jpeg", "rieultest"]
        );
    }

    #[tokio::test]
    async fn native_commands_read_a_bundle_fixture_without_launching_it() {
        use std::os::unix::fs::MetadataExt;
        let home = tempfile::tempdir().unwrap();
        let uid = std::fs::metadata(home.path()).unwrap().uid();
        let user = User { uid, sudo: false };
        let bundle = home.path().join("Applications/Apps Smoke Test.app");
        let contents = bundle.join("Contents");
        std::fs::create_dir_all(&contents).unwrap();
        let plist = contents.join("Info.plist");
        std::fs::write(
            &plist,
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleDisplayName</key><string>Fixture App</string>
<key>CFBundleIdentifier</key><string>app.rieul.fixture</string>
<key>CFBundleDocumentTypes</key><array><dict>
<key>CFBundleTypeRole</key><string>Editor</string>
<key>CFBundleTypeExtensions</key><array><string>rieultest</string></array>
</dict></array></dict></plist>"#,
        )
        .unwrap();
        let mut find = command(user, "/usr/bin/find");
        find.arg("-P").arg(home.path().join("Applications")).args([
            "-xdev",
            "-maxdepth",
            "3",
            "-type",
            "d",
            "-iname",
            "*.app",
            "-prune",
            "-print0",
        ]);
        let (success, paths) = output(find, 4096).await.unwrap();
        assert!(success);
        assert_eq!(
            paths.strip_suffix(&[0]).unwrap(),
            bundle.to_str().unwrap().as_bytes()
        );
        assert!(inspect_path(user, bundle.to_str().unwrap()).await.unwrap());
        assert!(!inspect_path(user, plist.to_str().unwrap()).await.unwrap());
        assert!(matches!(inspect_bundle(user, bundle, false).await.unwrap(),
            AppEntry::System { name, os_app_id: Some(id), extensions, .. }
                if name == "Fixture App" && id == "app.rieul.fixture" && extensions == [".rieultest"]));
    }
}
