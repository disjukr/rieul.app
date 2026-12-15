use super::map_io_error;
use crate::terminal_ipc;
use rieul_daemon_core::{
    generated::{
        ipc::{UserWindowsFileReq, UserWindowsFileRes},
        rpc::{QueryWindowsFileInfoReq, WindowsFileError, WindowsFileInfo, WindowsFileQuery},
    },
    rpc::MAX_U53,
    traits::{ServiceError, MAX_WINDOWS_FILE_REQUEST},
};
use std::os::windows::fs::MetadataExt;
use windows::{
    core::PCWSTR,
    Win32::{
        Storage::FileSystem::GetDriveTypeW,
        System::Com::{
            CoInitializeEx, CoUninitialize,
            Urlmon::{
                CoInternetCreateSecurityManager, MUTZ_DONT_USE_CACHE, MUTZ_ISFILE,
                MUTZ_REQUIRESAVEDFILECHECK,
            },
            COINIT_MULTITHREADED,
        },
    },
};

const MAX_PATH_UNITS: usize = 32_767;

fn failure() -> WindowsFileError {
    WindowsFileError::Failed {
        message: "Native file operation failed.".into(),
    }
}

fn file_error(error: ServiceError) -> WindowsFileError {
    let message = error.to_string();
    match error {
        ServiceError::PermissionDenied => WindowsFileError::PermissionDenied { message },
        ServiceError::NotFound => WindowsFileError::NotFound { message },
        ServiceError::NotFile => WindowsFileError::NotFile { message },
        ServiceError::NotDirectory => WindowsFileError::NotDirectory { message },
        ServiceError::AlreadyExists => WindowsFileError::AlreadyExists { message },
        ServiceError::InvalidPath => WindowsFileError::InvalidPath { message },
        _ => failure(),
    }
}

fn valid_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['/', ':', '"', '<', '>', '|', '*', '?'])
        || name.bytes().any(|b| b < 32)
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    !matches!(
        stem.strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT")),
        Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
}

fn validate_path(path: &str) -> Result<(), WindowsFileError> {
    let bytes = path.as_bytes();
    if bytes.len() < 3
        || bytes.len() > MAX_WINDOWS_FILE_REQUEST
        || !bytes[0].is_ascii_alphabetic()
        || &bytes[1..3] != b":\\"
        || path.encode_utf16().count() >= MAX_PATH_UNITS
        || (bytes.len() > 3 && !path[3..].split('\\').all(valid_component))
    {
        return Err(file_error(ServiceError::InvalidPath));
    }
    Ok(())
}

async fn dispatch(
    profile: &str,
    request: UserWindowsFileReq,
) -> Result<UserWindowsFileRes, WindowsFileError> {
    let session = terminal_ipc::current_process_session_id().map_err(|_| failure())?;
    let reply = if session == 0 || terminal_ipc::running_as_local_system().map_err(|_| failure())? {
        terminal_ipc::call_user_windows_file(profile, request)
            .await
            .map_err(file_error)?
    } else {
        operate_as_active_user(request).await
    };
    match reply {
        UserWindowsFileRes::Failed { error } => {
            Err(WindowsFileError::decode(&error).unwrap_or_else(|_| failure()))
        }
        response => Ok(response),
    }
}

pub(super) async fn query(
    profile: &str,
    request: QueryWindowsFileInfoReq,
) -> Result<WindowsFileInfo, WindowsFileError> {
    validate_path(&request.path)?;
    match dispatch(
        profile,
        UserWindowsFileReq::QueryInfo {
            request: request.encode(),
        },
    )
    .await?
    {
        UserWindowsFileRes::Info { result } => {
            WindowsFileInfo::decode(&result).map_err(|_| failure())
        }
        _ => Err(failure()),
    }
}

pub(super) async fn create_directory(profile: &str, path: String) -> Result<(), WindowsFileError> {
    validate_path(&path)?;
    match dispatch(profile, UserWindowsFileReq::CreateDirectory { path }).await? {
        UserWindowsFileRes::Created {} => Ok(()),
        _ => Err(failure()),
    }
}

pub(crate) async fn operate_as_active_user(request: UserWindowsFileReq) -> UserWindowsFileRes {
    let result = tokio::task::spawn_blocking(move || {
        if !terminal_ipc::active_user() {
            return Err(file_error(ServiceError::PermissionDenied));
        }
        let response = operate(request)?;
        if matches!(&response, UserWindowsFileRes::Info { .. }) && !terminal_ipc::active_user() {
            return Err(file_error(ServiceError::PermissionDenied));
        }
        Ok(response)
    })
    .await
    .unwrap_or_else(|_| Err(failure()));
    result.unwrap_or_else(|error| UserWindowsFileRes::Failed {
        error: error.encode(),
    })
}

fn operate(request: UserWindowsFileReq) -> Result<UserWindowsFileRes, WindowsFileError> {
    match request {
        UserWindowsFileReq::QueryInfo { request } => {
            let request = QueryWindowsFileInfoReq::decode(&request)
                .map_err(|_| file_error(ServiceError::InvalidPath))?;
            Ok(UserWindowsFileRes::Info {
                result: inspect(request)?.encode(),
            })
        }
        UserWindowsFileReq::CreateDirectory { path } => {
            validate_path(&path)?;
            std::fs::create_dir(path)
                .map_err(map_io_error)
                .map_err(file_error)?;
            Ok(UserWindowsFileRes::Created {})
        }
    }
}

fn inspect(request: QueryWindowsFileInfoReq) -> Result<WindowsFileInfo, WindowsFileError> {
    let QueryWindowsFileInfoReq { path, query } = request;
    validate_path(&path)?;
    if query == WindowsFileQuery::DriveType {
        if path.len() != 3 {
            return Err(file_error(ServiceError::InvalidPath));
        }
        let root: Vec<_> = path.encode_utf16().chain([0]).collect();
        let kind = unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) };
        return match kind {
            1 => Err(file_error(ServiceError::NotFound)),
            2..=6 => Ok(WindowsFileInfo {
                directory: true,
                drive_type: Some(kind.into()),
                ..Default::default()
            }),
            _ => Err(failure()),
        };
    }
    let meta = if query == WindowsFileQuery::Readable {
        std::fs::File::open(&path).and_then(|file| file.metadata())
    } else {
        std::fs::metadata(&path)
    }
    .map_err(map_io_error)
    .map_err(file_error)?;
    if !meta.is_file() && (!meta.is_dir() || query != WindowsFileQuery::Attributes) {
        return Err(file_error(ServiceError::NotFile));
    }
    if meta.len() > MAX_U53 {
        return Err(failure());
    }
    let security_zone = if query == WindowsFileQuery::SecurityZone {
        Some(zone_for_file(&path).map_err(|_| failure())?.into())
    } else {
        None
    };
    Ok(WindowsFileInfo {
        directory: meta.is_dir(),
        size: meta.is_file().then_some(meta.len()),
        attributes: Some(meta.file_attributes().into()),
        security_zone,
        ..Default::default()
    })
}

// Ask URLMon for the user's effective policy, including a saved origin.
// Never infer a trusted zone from a drive letter or a filename.
fn zone_for_file(path: &str) -> windows::core::Result<u32> {
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
    let wide: Vec<_> = path.encode_utf16().chain([0]).collect();
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let _apartment = Apartment;
        let mut manager = None;
        CoInternetCreateSecurityManager(None, &mut manager, 0)?;
        let manager = manager.ok_or_else(windows::core::Error::empty)?;
        let mut zone = u32::MAX;
        manager.MapUrlToZone(
            PCWSTR(wide.as_ptr()),
            &mut zone,
            MUTZ_ISFILE | MUTZ_REQUIRESAVEDFILECHECK | MUTZ_DONT_USE_CACHE,
        )?;
        if zone > 4 {
            return Err(windows::core::Error::empty());
        }
        Ok(zone)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn query_path(
        path: &Path,
        query: WindowsFileQuery,
    ) -> Result<WindowsFileInfo, WindowsFileError> {
        let request = QueryWindowsFileInfoReq {
            path: path.to_str().unwrap().to_owned(),
            query,
        }
        .encode();
        let UserWindowsFileRes::Info { result } =
            operate(UserWindowsFileReq::QueryInfo { request })?
        else {
            panic!("unexpected response")
        };
        Ok(WindowsFileInfo::decode(&result).unwrap())
    }

    #[test]
    fn validate_local_drive_paths() {
        for invalid in [
            r"relative",
            r"C:relative",
            r"\\server\share",
            r"\\?\C:\dir",
            r"\\.\NUL",
            r"C:\..\parent",
            r"D:\trailing.",
            r"D:\dir\\file",
            r"D:\dir\.\file",
            r"C:\aux.txt",
            r"C:\Com¹ ",
            r"C:\LPT2.txt",
            r"D:\file:stream",
            "D:\\bad\0",
        ] {
            assert!(validate_path(invalid).is_err(), "{invalid:?}");
        }
        assert!(validate_path(r"C:\").is_ok());
        assert!(validate_path(r"C:\폴더\com10.txt").is_ok());
        assert!(validate_path(&format!("C:\\{}", "z".repeat(MAX_PATH_UNITS))).is_err());
    }

    #[test]
    fn metadata_and_readable_use_the_live_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("한 글.txt");
        let volume = Path::new(&dir.path().to_str().unwrap()[..3]);
        let drive = query_path(volume, WindowsFileQuery::DriveType).unwrap();
        assert!(drive.directory);
        assert!(matches!(drive.drive_type, Some(2..=6)));
        assert!(query_path(&path, WindowsFileQuery::DriveType).is_err());
        assert!(matches!(
            query_path(&path, WindowsFileQuery::Readable),
            Err(WindowsFileError::NotFound { .. })
        ));
        std::fs::write(&path, []).unwrap();
        let info = query_path(&path, WindowsFileQuery::Readable).unwrap();
        assert_eq!(info.size, Some(0));
        assert!(!info.directory);
        assert_eq!(info.security_zone, None);
        std::fs::write(&path, b"contents").unwrap();
        assert_eq!(
            query_path(&path, WindowsFileQuery::Readable).unwrap().size,
            Some(8)
        );
        let parent = query_path(dir.path(), WindowsFileQuery::Attributes).unwrap();
        assert!(parent.directory);
        assert_ne!(parent.attributes.unwrap() & 16, 0);
        assert!(query_path(dir.path(), WindowsFileQuery::Readable).is_err());
    }

    #[test]
    fn windows_zone_observes_saved_origin() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["regular.txt", "origin #테스트.txt", "x%20y.txt"] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"example").unwrap();
            let local = query_path(&path, WindowsFileQuery::SecurityZone).unwrap();
            assert!(matches!(local.security_zone, Some(0..=4)));
            std::fs::write(
                format!("{}:Zone.Identifier", path.display()),
                b"[ZoneTransfer]\r\nZoneId=3\r\n",
            )
            .unwrap();
            let internet = query_path(&path, WindowsFileQuery::SecurityZone).unwrap();
            assert_eq!(internet.security_zone, Some(3), "{name}");
        }
    }

    #[test]
    fn directory_creation_is_atomic_and_nonrecursive() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().join("settings");
        let child = parent.join("history");
        let create = |path: &Path| {
            operate(UserWindowsFileReq::CreateDirectory {
                path: path.to_str().unwrap().to_owned(),
            })
        };
        assert!(matches!(
            create(&child),
            Err(WindowsFileError::NotFound { .. })
        ));
        assert!(!parent.exists());
        assert!(matches!(
            create(&parent),
            Ok(UserWindowsFileRes::Created {})
        ));
        assert!(matches!(
            create(&parent),
            Err(WindowsFileError::AlreadyExists { .. })
        ));
        assert!(matches!(create(&child), Ok(UserWindowsFileRes::Created {})));
    }
}
