use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use base64::prelude::*;
use rieul_daemon_core::generated::rpc::AppEntry;
use rieul_daemon_core::traits::ServiceError;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

use super::{system_entry, validate_local_platform_path, MAX_SYSTEM_APPS};

pub fn inspect_path(path: &str) -> Result<bool, ServiceError> {
    validate_local_platform_path(path)?;
    let mut components = Path::new(path).components();
    let mut physical = PathBuf::new();
    physical.push(
        components
            .next()
            .ok_or(ServiceError::InvalidPath)?
            .as_os_str(),
    );
    physical.push(
        components
            .next()
            .ok_or(ServiceError::InvalidPath)?
            .as_os_str(),
    );
    let root: Vec<_> = physical.as_os_str().encode_wide().chain([0]).collect();
    const DRIVE_FIXED: u32 = 3;
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return Err(ServiceError::InvalidPath);
    }
    for part in components {
        if !matches!(part, Component::Normal(_)) {
            return Err(ServiceError::InvalidPath);
        }
        physical.push(part.as_os_str());
        let metadata = std::fs::symlink_metadata(&physical).map_err(io_error)?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(ServiceError::InvalidPath);
        }
    }
    let metadata = std::fs::symlink_metadata(&physical).map_err(io_error)?;
    if metadata.is_dir() {
        std::fs::read_dir(&physical).map_err(io_error)?;
        Ok(true)
    } else if metadata.is_file() {
        std::fs::File::open(&physical).map_err(io_error)?;
        Ok(false)
    } else {
        Err(ServiceError::InvalidPath)
    }
}

fn io_error(error: std::io::Error) -> ServiceError {
    match error.kind() {
        std::io::ErrorKind::NotFound => ServiceError::NotFound,
        std::io::ErrorKind::PermissionDenied => ServiceError::PermissionDenied,
        _ => ServiceError::OperationFailed(error.to_string()),
    }
}

fn powershell() -> Result<Command, ServiceError> {
    use std::os::windows::process::CommandExt;
    let mut path = [0u16; 1024];
    let len = unsafe { GetSystemDirectoryW(path.as_mut_ptr(), path.len() as u32) } as usize;
    if len == 0 || len >= path.len() {
        return Err(ServiceError::OperationFailed(
            "Cannot resolve Windows system directory".into(),
        ));
    }
    let exe = PathBuf::from(OsString::from_wide(&path[..len]))
        .join(r"WindowsPowerShell\v1.0\powershell.exe");
    let mut command = Command::new(exe);
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no interactive shell or UI.
    Ok(command)
}

pub async fn list() -> Result<Vec<AppEntry>, ServiceError> {
    let script: Vec<u8> = include_str!("windows.ps1")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let mut command = tokio::process::Command::from(powershell()?);
    command
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
        ])
        .arg(BASE64_STANDARD.encode(script));
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(io_error)?;
    const LIMIT: usize = 9 * 1024 * 1024;
    let output = tokio::time::timeout(Duration::from_secs(35), async {
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .expect("piped stdout")
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut output)
            .await
            .map_err(io_error)?;
        if output.len() > LIMIT || !child.wait().await.map_err(io_error)?.success() {
            return Err(ServiceError::OperationFailed(
                "Windows app discovery failed".into(),
            ));
        }
        Ok(output)
    })
    .await
    .map_err(|_| ServiceError::OperationFailed("Windows app discovery timed out".into()))??;
    let rows: Vec<Value> = serde_json::from_slice(&output)
        .map_err(|error| ServiceError::OperationFailed(error.to_string()))?;
    Ok(decode_rows(rows))
}

fn decode_rows(rows: Vec<Value>) -> Vec<AppEntry> {
    rows.into_iter()
        .take(MAX_SYSTEM_APPS)
        .filter_map(|row| {
            let name = row["name"].as_str()?.to_owned();
            let path = row["path"].as_str()?.to_owned();
            let id = row["osAppId"].as_str().map(ToOwned::to_owned);
            let icon = row["icon"]
                .as_str()
                .filter(|s| s.len() <= 22_000)
                .and_then(|s| BASE64_STANDARD.decode(s).ok());
            let extensions = row["extensions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|value| value.as_str().map(ToOwned::to_owned))
                .collect();
            system_entry(name, path, id, icon, extensions)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_installed_path_metadata_without_loading_unsafe_paths() {
        let rows = decode_rows(vec![
            json!({"name":"App","path":"C:\\Apps\\App.exe","osAppId":"app","extensions":[".TXT","*"]}),
            json!({"name":"Bad","path":"\\\\remote\\share\\App.exe"}),
            json!({"name":"Device","path":"\\\\.\\NUL"}),
        ]);
        assert!(
            matches!(&rows[..], [AppEntry::System { os_app_id: Some(id), extensions, .. }]
            if id == "app" && extensions == &[".txt"])
        );
    }

    #[tokio::test]
    async fn interactive_windows_inventory_runs_without_prompting() {
        let rows = list().await.expect("run fixed Windows catalog reader");
        assert!(rows.len() <= MAX_SYSTEM_APPS);
        assert!(rows
            .iter()
            .all(|row| matches!(row, AppEntry::System { .. })));
    }

    #[test]
    fn custom_path_inspection_checks_existing_local_regular_objects_only() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("example.exe");
        std::fs::write(&file, b"app fixture").unwrap();
        assert!(inspect_path(root.path().to_str().unwrap()).unwrap());
        assert!(!inspect_path(file.to_str().unwrap()).unwrap());
        assert!(matches!(
            inspect_path(root.path().join("missing").to_str().unwrap()),
            Err(ServiceError::NotFound)
        ));
        for path in [
            r"\\remote\share\example.exe",
            r"\\.\NUL",
            r"C:\Apps\App.exe:stream",
        ] {
            assert!(matches!(inspect_path(path), Err(ServiceError::InvalidPath)));
        }
    }
}
