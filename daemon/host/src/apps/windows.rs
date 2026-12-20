use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use base64::prelude::*;
use rieul_daemon_core::generated::ipc::WindowsAppShortcut;
use rieul_daemon_core::generated::rpc::AppEntry;
use rieul_daemon_core::traits::{ServiceError, SystemApps};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

mod package_context;
pub use package_context::{is_package_family_name, read_package_context};

use super::{system_entry_by_identity, validate_local_platform_path, MAX_SYSTEM_APPS};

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

pub async fn list() -> Result<SystemApps, ServiceError> {
    // A fixed bootstrap reads the bundled script from stdin, not a file or
    // caller-provided data. This avoids Windows' 32k command-line limit.
    const BOOTSTRAP: &str = "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))))";
    let mut command = tokio::process::Command::from(powershell()?);
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        BOOTSTRAP,
    ]);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(io_error)?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(35);
    let script = BASE64_STANDARD.encode(include_bytes!("windows.ps1"));
    let mut stdin = child.stdin.take().expect("piped stdin");
    tokio::time::timeout_at(deadline, stdin.write_all(script.as_bytes()))
        .await
        .map_err(|_| ServiceError::OperationFailed("Windows app discovery timed out".into()))?
        .map_err(io_error)?;
    drop(stdin);
    let stdout = child.stdout.take().expect("piped stdout");
    let (apps, complete) = read_inventory(stdout, deadline).await?;
    if complete {
        if !matches!(tokio::time::timeout_at(deadline, child.wait()).await, Ok(Ok(status)) if status.success())
        {
            return Err(ServiceError::OperationFailed(
                "Windows app discovery failed".into(),
            ));
        }
    }
    // A stalled shell metadata lookup must not discard apps already found.
    // Dropping the child kills it when the optional scan exceeds its deadline.
    Ok(apps)
}

async fn read_inventory(
    input: impl AsyncRead + Unpin,
    deadline: tokio::time::Instant,
) -> Result<(SystemApps, bool), ServiceError> {
    const LIMIT: usize = 9 * 1024 * 1024;
    const LINE_LIMIT: u64 = 64 * 1024;
    let mut reader = BufReader::new(input);
    let mut rows = Vec::new();
    let mut bytes = 0;
    let mut line = Vec::new();
    loop {
        line.clear();
        let mut bounded = (&mut reader).take(LINE_LIMIT + 1);
        let count =
            match tokio::time::timeout_at(deadline, bounded.read_until(b'\n', &mut line)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(count)) => count,
                Ok(Err(error)) => return Err(io_error(error)),
                Err(_) => {
                    let apps = decode_rows(rows);
                    return if apps.entries.is_empty() {
                        Err(ServiceError::OperationFailed(
                            "Windows app discovery timed out".into(),
                        ))
                    } else {
                        Ok((apps, false))
                    };
                }
            };
        bytes += count;
        if bytes > LIMIT || count as u64 > LINE_LIMIT || !line.ends_with(b"\n") {
            break;
        }
        let value: Value = serde_json::from_slice(&line)
            .map_err(|error| ServiceError::OperationFailed(error.to_string()))?;
        if value["done"] == true {
            return Ok((decode_rows(rows), true));
        }
        match value["index"]
            .as_u64()
            .and_then(|i| usize::try_from(i).ok())
        {
            Some(index) if index == rows.len() && index < MAX_SYSTEM_APPS => rows.push(value),
            Some(index) if index < rows.len() => {
                // Enrichment can update just these optional fields, not identity.
                for key in ["icon", "extensions", "launchExecutable", "launchArguments"] {
                    if let Some(field) = value.get(key) {
                        rows[index][key] = field.clone();
                    }
                }
                if let Some(path) = value.get("installPath") {
                    rows[index]["path"] = path.clone();
                }
            }
            _ => break,
        }
    }
    Err(ServiceError::OperationFailed(
        "Invalid Windows app discovery output".into(),
    ))
}

fn shortcut_arguments(text: &str) -> Option<Vec<String>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::UI::Shell::CommandLineToArgvW;

    if text.contains('\0') {
        return None;
    }
    // The shortcut supplies only the tail. The first token has different
    // quoting rules, so supply and then discard a dummy executable name.
    let command: Vec<u16> = "app "
        .encode_utf16()
        .chain(text.encode_utf16())
        .chain([0])
        .collect();
    let mut count = 0;
    // SAFETY: command is NUL-terminated. Windows returns count NUL-terminated
    // strings in one allocation, released after copying all the arguments.
    unsafe {
        let argv = CommandLineToArgvW(command.as_ptr(), &mut count);
        if argv.is_null() {
            return None;
        }
        let args = (1..count)
            .map(|i| {
                let arg = *argv.add(i as usize);
                let mut len = 0;
                while *arg.add(len) != 0 {
                    len += 1;
                }
                String::from_utf16(std::slice::from_raw_parts(arg, len)).ok()
            })
            .collect();
        LocalFree(argv.cast());
        args
    }
}

fn decode_rows(rows: Vec<Value>) -> SystemApps {
    let mut shortcuts = Vec::new();
    let apps = rows
        .into_iter()
        .take(MAX_SYSTEM_APPS)
        .filter_map(|row| {
            let name = row["name"].as_str()?.to_owned();
            let path = row["path"]
                .as_str()
                .filter(|path| validate_local_platform_path(path).is_ok())
                .map(ToOwned::to_owned);
            let identity = row["identity"]
                .as_str()
                .filter(|id| id.len() <= 2048 && !id.chars().any(char::is_control))?;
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
            let identity = identity.to_lowercase();
            let mut entry = system_entry_by_identity(name, path, &identity, id, icon, extensions)?;
            if let AppEntry::System {
                id,
                windows_executable_path,
                ..
            } = &mut entry
            {
                if identity.starts_with("arp:") || identity.starts_with("package:") {
                    let target = row["launchExecutable"]
                        .as_str()
                        .filter(|path| validate_local_platform_path(path).is_ok())
                        .filter(|path| {
                            Path::new(path)
                                .extension()
                                .and_then(|ext| ext.to_str())
                                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
                        })
                        .map(ToOwned::to_owned);
                    if let Some(raw) = row.get("launchArguments") {
                        if let (Some(executable_path), Some(arguments)) =
                            (target, raw.as_str().and_then(shortcut_arguments))
                        {
                            shortcuts.push(WindowsAppShortcut {
                                app_id: id.clone(),
                                executable_path,
                                arguments,
                            });
                        }
                    } else {
                        *windows_executable_path = target;
                    }
                }
            }
            Some(entry)
        })
        .collect();
    SystemApps {
        entries: apps,
        shortcuts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_installed_path_metadata_without_loading_unsafe_paths() {
        let rows = decode_rows(vec![
            json!({"name":"App","identity":"arp:app","path":"C:\\Apps\\App.exe","osAppId":"app","extensions":[".TXT","*"]}),
            json!({"name":"No path","identity":"package:pkg"}),
            json!({"name":"Bad","identity":"arp:bad","path":"\\\\remote\\share\\App.exe"}),
            json!({"name":"Device","identity":"arp:device","path":"\\\\.\\NUL"}),
        ]);
        assert!(matches!(&rows.entries[..], [
                AppEntry::System { os_app_id: Some(id), extensions, .. },
                AppEntry::System { path: None, .. },
                AppEntry::System { path: None, .. },
                AppEntry::System { path: None, .. },
            ]
            if id == "app" && extensions == &[".txt"]));
    }

    #[test]
    fn decodes_only_verified_local_launch_metadata() {
        let rows = decode_rows(vec![
            json!({"name":"Good","identity":"arp:good","path":r"C:\Apps\Good","launchExecutable":r"C:\Apps\Good\Good.exe"}),
            json!({"name":"Packaged","identity":"package:packaged","launchExecutable":r"C:\Apps\Packaged.exe"}),
            json!({"name":"Unknown source","identity":"unknown:source","launchExecutable":r"C:\Apps\Unknown.exe"}),
            json!({"name":"Remote","identity":"arp:remote","launchExecutable":r"\\remote\share\App.exe"}),
            json!({"name":"Document","identity":"arp:doc","launchExecutable":r"C:\Document.docx"}),
        ]);
        assert!(matches!(
            &rows.entries[0],
            AppEntry::System { path: Some(path), windows_executable_path: Some(exe), .. }
                if path == r"C:\Apps\Good" && exe == r"C:\Apps\Good\Good.exe"
        ));
        assert!(matches!(
            &rows.entries[1],
            AppEntry::System { windows_executable_path: Some(exe), .. }
                if exe == r"C:\Apps\Packaged.exe"
        ));
        assert!(rows.entries[2..].iter().all(|row| matches!(
            row,
            AppEntry::System {
                windows_executable_path: None,
                ..
            }
        )));
    }

    #[test]
    fn keeps_shortcut_arguments_private_and_parses_windows_quoting() {
        let apps = decode_rows(vec![
            json!({"name":"Browser","identity":"arp:browser",
                "launchExecutable":r"C:\Apps\Browser.exe",
                "launchArguments":r#"--source-shortcut-location=start-menu "two words" "" "한글" "--path=C:\Some Dir\\""#}),
            json!({"name":"Malformed","identity":"arp:bad","launchExecutable":r"C:\Apps\Bad.exe","launchArguments":"a\0b"}),
            json!({"name":"Not local","identity":"arp:remote","launchExecutable":r"\\remote\share\App.exe","launchArguments":"--arg"}),
        ]);
        assert!(apps.entries.iter().all(|app| matches!(
            app,
            AppEntry::System {
                windows_executable_path: None,
                ..
            }
        )));
        assert_eq!(apps.shortcuts.len(), 1);
        let plan = &apps.shortcuts[0];
        assert!(matches!(&apps.entries[0], AppEntry::System { id, .. } if id == &plan.app_id));
        assert_eq!(plan.executable_path, r"C:\Apps\Browser.exe");
        assert_eq!(
            plan.arguments,
            [
                "--source-shortcut-location=start-menu",
                "two words",
                "",
                "한글",
                "--path=C:\\Some Dir\\"
            ]
        );
    }

    #[test]
    fn native_launcher_matching_handles_package_manifests_and_ambiguous_paths() {
        let fixture = tempfile::tempdir().unwrap();
        std::fs::write(fixture.path().join("Editor.exe"), []).unwrap();
        let result = powershell()
            .unwrap()
            .env("RIEUL_APP_DISCOVERY_SOURCE", include_str!("windows.ps1"))
            .env("RIEUL_APP_DISCOVERY_ROOT", fixture.path())
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                include_str!("windows-launch-fixture.ps1"),
            ])
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    #[tokio::test]
    async fn interactive_windows_inventory_runs_without_prompting() {
        let rows = list()
            .await
            .expect("run fixed Windows catalog reader")
            .entries;
        assert!(rows.len() <= MAX_SYSTEM_APPS);
        assert!(rows
            .iter()
            .all(|row| matches!(row, AppEntry::System { .. })));
    }

    #[test]
    fn catalog_identity_is_independent_of_the_optional_install_path() {
        let rows = decode_rows(vec![
            json!({"name":"First component","identity":"arp:one","path":"C:\\Apps"}),
            json!({"name":"Second component","identity":"arp:two","path":"C:\\Apps"}),
            json!({"name":"Packaged viewer","identity":"package:viewer"}),
            json!({"name":"Packaged viewer","identity":"PACKAGE:VIEWER","path":"D:\\Apps"}),
        ]);
        let installed = super::super::catalog(rows.entries, vec![]);
        assert_eq!(installed.len(), 3);
        assert!(matches!(
            &installed[1],
            AppEntry::System { name, path: None, .. } if name == "Packaged viewer"
        ));
    }

    #[tokio::test]
    async fn stalled_optional_metadata_preserves_discovered_apps() {
        use tokio::io::AsyncWriteExt;

        let (input, mut output) = tokio::io::duplex(1024);
        output
            .write_all(
                br#"{"index":0,"name":"App","identity":"arp:app","path":"C:\\Apps\\App.exe"}
{"index":0,"name":"wrong","path":"C:\\wrong.exe","extensions":[".TXT"]}
{"index":1,"name":"not yet received""#,
            )
            .await
            .unwrap();
        // Keep the writer alive to simulate a stuck shell call.
        let (apps, complete) = read_inventory(
            input,
            tokio::time::Instant::now() + Duration::from_millis(50),
        )
        .await
        .unwrap();
        assert!(!complete);
        assert!(matches!(
            &apps.entries[..],
            [AppEntry::System { name, path: Some(path), extensions, .. }]
                if name == "App" && path == r"C:\Apps\App.exe" && extensions == &[".txt"]
        ));
        drop(output);
    }

    #[tokio::test]
    async fn a_clean_empty_catalog_differs_from_missing_inventory() {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        let (apps, complete) = read_inventory(&b"{\"done\":true}\r\n"[..], deadline)
            .await
            .unwrap();
        assert!(apps.entries.is_empty() && complete);
        assert!(read_inventory(&b""[..], deadline).await.is_err());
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
