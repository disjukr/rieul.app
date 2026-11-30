use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
#[cfg(not(test))]
use std::process::Command;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::DEFAULT_LISTEN_ADDR;

const DOMAIN_EXAMPLE_COMMENT: &str = "# domain: example.your-tailnet.ts.net";

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("yaml error: {0}")]
    Yaml(#[from] serde_yaml::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemConfig {
    #[serde(default = "default_listen_addr")]
    pub listen_addr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<TlsConfig>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_servers: BTreeMap<String, AgentServerConfig>,
}

impl Default for SystemConfig {
    fn default() -> Self {
        Self {
            listen_addr: default_listen_addr(),
            domain: None,
            tls: None,
            agent_servers: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentServerConfig {
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientCredentials {
    #[serde(default)]
    pub clients: Vec<ClientCredentialRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TlsConfig {
    pub cert_file: String,
    pub key_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientCredentialRecord {
    pub client_id: String,
    pub label: String,
    pub secret_sha256_base64url: String,
    pub created_at_unix: i64,
    pub expires_at_unix: i64,
}

#[derive(Debug, Deserialize)]
struct TailscaleStatus {
    #[serde(rename = "Self")]
    self_node: Option<TailscaleSelfNode>,
}

#[derive(Debug, Deserialize)]
struct TailscaleSelfNode {
    #[serde(rename = "DNSName")]
    dns_name: Option<String>,
}

fn default_listen_addr() -> String {
    DEFAULT_LISTEN_ADDR.to_string()
}

pub fn generated_default_system_config() -> SystemConfig {
    let mut config = SystemConfig::default();
    config.domain = detect_tailscale_self_dns_name();
    config
}

pub fn load_or_default(path: impl AsRef<Path>) -> Result<SystemConfig, ConfigError> {
    let path = path.as_ref();
    if !path.exists() {
        return Ok(SystemConfig::default());
    }
    let yaml = fs::read_to_string(path)?;
    Ok(serde_yaml::from_str(&yaml)?)
}

pub fn load_or_generated_default(path: impl AsRef<Path>) -> Result<SystemConfig, ConfigError> {
    let path = path.as_ref();
    if !path.exists() {
        return Ok(generated_default_system_config());
    }
    load_or_default(path)
}

pub fn save(path: impl AsRef<Path>, config: &SystemConfig) -> Result<(), ConfigError> {
    let path = path.as_ref();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let yaml = serialize_system_config(config)?;
    fs::write(path, yaml)?;
    Ok(())
}

fn serialize_system_config(config: &SystemConfig) -> Result<String, ConfigError> {
    let yaml = serde_yaml::to_string(config)?;
    if config.domain.is_some() {
        return Ok(yaml);
    }
    Ok(insert_domain_example_comment(yaml))
}

fn insert_domain_example_comment(yaml: String) -> String {
    let mut output = String::with_capacity(yaml.len() + DOMAIN_EXAMPLE_COMMENT.len() + 1);
    let mut inserted = false;

    for line in yaml.lines() {
        output.push_str(line);
        output.push('\n');
        if !inserted && line.starts_with("listenAddr:") {
            output.push_str(DOMAIN_EXAMPLE_COMMENT);
            output.push('\n');
            inserted = true;
        }
    }

    if !inserted {
        output.push_str(DOMAIN_EXAMPLE_COMMENT);
        output.push('\n');
    }

    output
}

pub fn client_credentials_path(config_path: impl AsRef<Path>) -> PathBuf {
    config_path
        .as_ref()
        .with_file_name("client-credentials.yaml")
}

pub fn daemon_status_path(config_path: impl AsRef<Path>) -> PathBuf {
    config_path.as_ref().with_file_name("daemon.status")
}

/// The daemon's display name is presentation data, stored independently of the
/// endpoint, configuration, and authentication records.
pub fn read_daemon_name(config_path: &Path) -> io::Result<Option<String>> {
    let path = daemon_name_path(config_path);
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    use std::io::Read as _;
    let mut name = String::new();
    file.take(513).read_to_string(&mut name)?;
    if name.len() > 512 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Daemon name is too long",
        ));
    }
    normalize_daemon_name(&name).map(|name| (!name.is_empty()).then(|| name.to_owned()))
}

pub fn write_daemon_name(config_path: &Path, name: &str) -> io::Result<()> {
    let name = normalize_daemon_name(name)?;
    let path = daemon_name_path(config_path);
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(name.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(&path).map_err(|err| err.error)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

fn daemon_name_path(config_path: &Path) -> PathBuf {
    let mut path = config_path.as_os_str().to_os_string();
    path.push(".name");
    PathBuf::from(path)
}

fn normalize_daemon_name(name: &str) -> io::Result<&str> {
    let name = name.trim();
    if name.len() > 512 || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Daemon name must be at most 80 characters, without control characters.",
        ));
    }
    Ok(name)
}

#[cfg(test)]
mod daemon_name_tests {
    use super::*;

    #[test]
    fn persisted_name_preserves_config_and_blank_restores_default() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("rieul-user.yaml");
        let other_config = dir.path().join("rieul.yaml");
        let contents = "domain: studio.example.test\n";
        fs::write(&config, contents).unwrap();
        assert_eq!(read_daemon_name(&config).unwrap(), None);
        write_daemon_name(&config, "  리을 Studio  ").unwrap();
        assert_eq!(
            read_daemon_name(&config).unwrap().as_deref(),
            Some("리을 Studio")
        );
        assert_eq!(read_daemon_name(&other_config).unwrap(), None);
        assert!(write_daemon_name(&config, "invalid\nmultiline").is_err());
        assert_eq!(
            read_daemon_name(&config).unwrap().as_deref(),
            Some("리을 Studio")
        );
        assert_eq!(fs::read_to_string(&config).unwrap(), contents);
        write_daemon_name(&config, "").unwrap();
        assert_eq!(read_daemon_name(&config).unwrap(), None);
        let custom_path = dir.path().join("custom-config.name");
        fs::write(&custom_path, contents).unwrap();
        write_daemon_name(&custom_path, "Custom daemon").unwrap();
        assert_eq!(fs::read_to_string(&custom_path).unwrap(), contents);
    }
}

pub fn daemon_state_database_path(config_path: impl AsRef<Path>) -> PathBuf {
    config_path.as_ref().with_file_name("daemon-state.sqlite3")
}

pub fn daemon_agent_workspaces_path(config_path: impl AsRef<Path>) -> PathBuf {
    config_path.as_ref().with_file_name("agent-workspaces")
}

pub fn profile_id_for_config_path(config_path: impl AsRef<Path>) -> String {
    let path = stable_config_path(config_path.as_ref());
    let mut hasher = Sha256::new();
    let path = profile_path_text(&path);
    hasher.update(path.as_bytes());
    let digest = hasher.finalize();
    let mut id = String::with_capacity(24);
    for byte in &digest[..12] {
        id.push_str(&format!("{byte:02x}"));
    }
    id
}

fn profile_path_text(path: &Path) -> std::borrow::Cow<'_, str> {
    let path = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(path) = path.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{path}").into();
        }
        if let Some(path) = path.strip_prefix(r"\\?\") {
            return path.to_owned().into();
        }
    }
    path
}

fn stable_config_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    absolute.canonicalize().unwrap_or(absolute)
}

pub fn load_client_credentials_or_default(
    path: impl AsRef<Path>,
) -> Result<ClientCredentials, ConfigError> {
    let path = path.as_ref();
    if !path.exists() {
        return Ok(ClientCredentials::default());
    }
    let yaml = fs::read_to_string(path)?;
    Ok(serde_yaml::from_str(&yaml)?)
}

pub fn save_client_credentials(
    path: impl AsRef<Path>,
    credentials: &ClientCredentials,
) -> Result<(), ConfigError> {
    let path = path.as_ref();
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let yaml = serde_yaml::to_string(credentials)?;
    // Readers must see either the old or new credentials, never a truncated
    // file after interruption. A sibling temporary file stays on the volume.
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(yaml.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

pub fn windows_program_data_config_path() -> PathBuf {
    let root = std::env::var_os("ProgramData")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    root.join("Rieul").join("rieul.yaml")
}

pub fn macos_system_config_path() -> PathBuf {
    PathBuf::from("/Library")
        .join("Application Support")
        .join("rieul")
        .join("rieul.yaml")
}

pub fn macos_user_config_path() -> PathBuf {
    let root = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    root.join("Library")
        .join("Application Support")
        .join("rieul")
        .join("rieul-user.yaml")
}

#[cfg(not(test))]
fn detect_tailscale_self_dns_name() -> Option<String> {
    for exe in tailscale_exe_candidates() {
        let Ok(output) = Command::new(exe).args(["status", "--json"]).output() else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let Ok(json) = std::str::from_utf8(&output.stdout) else {
            continue;
        };
        if let Some(dns_name) = tailscale_self_dns_name_from_status_json(json) {
            return Some(dns_name);
        }
    }
    None
}

#[cfg(test)]
fn detect_tailscale_self_dns_name() -> Option<String> {
    None
}

fn tailscale_self_dns_name_from_status_json(json: &str) -> Option<String> {
    let status: TailscaleStatus = serde_json::from_str(json).ok()?;
    let dns_name = status.self_node?.dns_name?;
    let dns_name = dns_name.trim().trim_end_matches('.').to_ascii_lowercase();
    if dns_name.ends_with(".ts.net") {
        Some(dns_name)
    } else {
        None
    }
}

#[cfg(not(test))]
fn tailscale_exe_candidates() -> Vec<PathBuf> {
    let mut candidates = vec![PathBuf::from("tailscale")];
    if cfg!(windows) {
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            candidates.push(
                PathBuf::from(program_files)
                    .join("Tailscale")
                    .join("tailscale.exe"),
            );
        }
        if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
            candidates.push(
                PathBuf::from(program_files_x86)
                    .join("Tailscale")
                    .join("tailscale.exe"),
            );
        }
    } else if cfg!(target_os = "macos") {
        candidates.push(PathBuf::from("/usr/local/bin/tailscale"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/tailscale"));
        candidates.push(PathBuf::from(
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        ));
    }
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_roundtrip_yaml() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rieul.yaml");
        let config = SystemConfig {
            listen_addr: "0.0.0.0:9012".to_string(),
            domain: Some("pc.example.com".to_string()),
            tls: Some(TlsConfig {
                cert_file: r"C:\rieul\cert.pem".to_string(),
                key_file: r"C:\rieul\key.pem".to_string(),
            }),
            agent_servers: BTreeMap::from([(
                "codex".to_string(),
                AgentServerConfig {
                    command: "codex".to_string(),
                    args: vec!["acp".to_string()],
                    env: BTreeMap::from([("RUST_LOG".to_string(), "info".to_string())]),
                },
            )]),
        };
        save(&path, &config).unwrap();
        assert_eq!(load_or_default(&path).unwrap(), config);
    }

    #[test]
    fn omits_absent_optional_system_config_fields() {
        let config = SystemConfig::default();
        let yaml = serde_yaml::to_string(&config).unwrap();

        assert!(yaml.contains("listenAddr:"));
        assert!(!yaml.contains("domain:"));
        assert!(!yaml.contains("tls:"));
        assert!(!yaml.contains("agentServers:"));
        assert_eq!(serde_yaml::from_str::<SystemConfig>(&yaml).unwrap(), config);
    }

    #[test]
    fn parses_agent_servers_without_type_field() {
        let config: SystemConfig = serde_yaml::from_str(
            r#"
listenAddr: 0.0.0.0:9012
agentServers:
  codex:
    command: codex
    args: [acp]
    env:
      RUST_LOG: info
"#,
        )
        .unwrap();

        let codex = &config.agent_servers["codex"];
        assert_eq!(codex.command, "codex");
        assert_eq!(codex.args, ["acp"]);
        assert_eq!(codex.env["RUST_LOG"], "info");
    }

    #[test]
    fn save_writes_domain_example_comment_when_domain_is_absent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rieul.yaml");

        save(&path, &SystemConfig::default()).unwrap();

        let yaml = fs::read_to_string(&path).unwrap();
        assert!(yaml.contains("listenAddr:"));
        assert!(yaml.contains(DOMAIN_EXAMPLE_COMMENT));
        assert!(!yaml.lines().any(|line| line.starts_with("domain:")));
        assert_eq!(
            load_or_default(&path).unwrap(),
            SystemConfig {
                listen_addr: default_listen_addr(),
                domain: None,
                tls: None,
                agent_servers: BTreeMap::new(),
            }
        );
    }

    #[test]
    fn client_credentials_roundtrip_yaml() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("rieul.yaml");
        let path = client_credentials_path(&config_path);
        let credentials = ClientCredentials {
            clients: vec![ClientCredentialRecord {
                client_id: "client".to_string(),
                label: "browser".to_string(),
                secret_sha256_base64url: "hash".to_string(),
                created_at_unix: 100,
                expires_at_unix: 200,
            }],
        };

        save_client_credentials(&path, &credentials).unwrap();

        assert_eq!(
            load_client_credentials_or_default(&path).unwrap(),
            credentials
        );
    }

    #[test]
    fn state_database_path_lives_next_to_config() {
        let config_path = PathBuf::from("config-root")
            .join("Rieul")
            .join("rieul.yaml");

        assert_eq!(
            daemon_state_database_path(&config_path),
            PathBuf::from("config-root")
                .join("Rieul")
                .join("daemon-state.sqlite3")
        );
    }

    #[test]
    fn agent_workspaces_path_lives_next_to_config() {
        let config_path = PathBuf::from("config-root")
            .join("Rieul")
            .join("rieul.yaml");

        assert_eq!(
            daemon_agent_workspaces_path(&config_path),
            PathBuf::from("config-root")
                .join("Rieul")
                .join("agent-workspaces")
        );
    }

    #[test]
    fn profile_id_for_config_path_is_stable_and_endpoint_safe() {
        let first = profile_id_for_config_path(PathBuf::from("config-root").join("rieul.yaml"));
        let second = profile_id_for_config_path(PathBuf::from("config-root").join("rieul.yaml"));

        assert_eq!(first, second);
        assert_eq!(first.len(), 24);
        assert!(first.chars().all(|ch| ch.is_ascii_hexdigit()));
    }

    #[cfg(windows)]
    #[test]
    fn profile_id_ignores_windows_verbatim_path_prefix() {
        assert_eq!(
            profile_path_text(Path::new(r"\\?\C:\Rieul\rieul.yaml")),
            r"C:\Rieul\rieul.yaml"
        );
        assert_eq!(
            profile_path_text(Path::new(r"\\?\UNC\server\Rieul\rieul.yaml")),
            r"\\server\Rieul\rieul.yaml"
        );
    }

    #[test]
    fn parses_tailscale_self_dns_name() {
        let json = r#"{
          "Self": {
            "DNSName": "Example.tail123456.ts.net."
          }
        }"#;

        assert_eq!(
            tailscale_self_dns_name_from_status_json(json).as_deref(),
            Some("example.tail123456.ts.net")
        );
    }

    #[test]
    fn ignores_non_tailscale_self_dns_name() {
        let json = r#"{
          "Self": {
            "DNSName": "example.com."
          }
        }"#;

        assert_eq!(tailscale_self_dns_name_from_status_json(json), None);
    }
}
