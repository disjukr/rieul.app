use super::map_io_error;
use crate::terminal_ipc;
use rieul_daemon_core::{
    generated::{
        ipc::{UserWindowsFileReq, UserWindowsFileRes},
        rpc::{
            MutateWindowsFileReq, QueryWindowsFileInfoReq, WindowsFileError, WindowsFileInfo,
            WindowsFileMutation, WindowsFileQuery,
        },
    },
    rpc::MAX_U53,
    traits::{ServiceError, MAX_WINDOWS_FILE_REQUEST},
};
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{HANDLE, WIN32_ERROR},
        Storage::FileSystem::{
            DeleteFileW, FileBasicInfo, FileIdInfo, GetDriveTypeW, GetFileInformationByHandle,
            GetFileInformationByHandleEx, MoveFileExW, SetFileAttributesW,
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_NORMAL, FILE_BASIC_INFO,
            FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO,
            FILE_READ_ATTRIBUTES, FILE_SHARE_READ, MOVEFILE_REPLACE_EXISTING, MOVE_FILE_FLAGS,
        },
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

fn validate_mutation(req: &MutateWindowsFileReq) -> Result<(), WindowsFileError> {
    validate_path(&req.path)?;
    if req.path.len() == 3 {
        return Err(file_error(ServiceError::InvalidPath));
    }
    match &req.mutation {
        WindowsFileMutation::MoveFile { destination, .. } => {
            validate_path(destination)?;
            if destination.len() == 3 || !req.path[..1].eq_ignore_ascii_case(&destination[..1]) {
                return Err(file_error(ServiceError::InvalidPath));
            }
        }
        WindowsFileMutation::SetAttributes { attributes } => {
            // Read-only, hidden, system, archive, temporary, offline and
            // not-content-indexed. NORMAL is represented by an empty set.
            if attributes & !0x3127 != 0 {
                return Err(file_error(ServiceError::InvalidPath));
            }
        }
        WindowsFileMutation::DeleteFile {} => {}
    }
    Ok(())
}

pub(super) async fn mutate(
    profile: &str,
    request: MutateWindowsFileReq,
) -> Result<(), WindowsFileError> {
    validate_mutation(&request)?;
    let request = UserWindowsFileReq::Mutate {
        request: request.encode(),
    };
    if request.encode().len() > MAX_WINDOWS_FILE_REQUEST {
        return Err(file_error(ServiceError::InvalidPath));
    }
    match dispatch(profile, request).await? {
        UserWindowsFileRes::Mutated {} => Ok(()),
        _ => Err(failure()),
    }
}

fn win32_error(error: windows::core::Error) -> WindowsFileError {
    match WIN32_ERROR::from_error(&error) {
        Some(code) => file_error(map_io_error(std::io::Error::from_raw_os_error(
            code.0 as i32,
        ))),
        None => failure(),
    }
}

// Only the interactive user's helper executes a mutation. The broader
// bulk DeletePaths operation can remove a tree and fs::rename can replace
// a destination. Neither operation has the required Win32 file contract.
fn apply_mutation(req: MutateWindowsFileReq) -> Result<(), WindowsFileError> {
    validate_mutation(&req)?;
    let source: Vec<_> = req.path.encode_utf16().chain([0]).collect();
    let name = PCWSTR(source.as_ptr());
    match req.mutation {
        WindowsFileMutation::DeleteFile {} => unsafe { DeleteFileW(name) },
        WindowsFileMutation::SetAttributes { attributes } => {
            let flags = if attributes == 0 {
                FILE_ATTRIBUTE_NORMAL
            } else {
                FILE_FLAGS_AND_ATTRIBUTES(attributes as u32)
            };
            unsafe { SetFileAttributesW(name, flags) }
        }
        WindowsFileMutation::MoveFile {
            destination,
            replace_existing,
        } => {
            let meta = std::fs::symlink_metadata(&req.path)
                .map_err(map_io_error)
                .map_err(file_error)?;
            if !meta.is_file() {
                return Err(file_error(ServiceError::NotFile));
            }
            let target: Vec<_> = destination.encode_utf16().chain([0]).collect();
            let flags = if replace_existing {
                MOVEFILE_REPLACE_EXISTING
            } else {
                MOVE_FILE_FLAGS(0)
            };
            unsafe { MoveFileExW(name, PCWSTR(target.as_ptr()), flags) }
        }
    }
    .map_err(win32_error)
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
        UserWindowsFileReq::Mutate { request } => {
            let req = MutateWindowsFileReq::decode(&request)
                .map_err(|_| file_error(ServiceError::InvalidPath))?;
            apply_mutation(req)?;
            Ok(UserWindowsFileRes::Mutated {})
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

// A successful check covers the same file handle as the size and access
// probe. Only report a revision when Windows excludes writers, including
// existing ones. Providers without file IDs or change time stay uncached.
fn read_revision(file: &std::fs::File) -> Option<String> {
    let handle = HANDLE(file.as_raw_handle());
    let mut id = FILE_ID_INFO::default();
    let mut basic = FILE_BASIC_INFO::default();
    unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&raw mut id).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
        .ok()?;
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&raw mut basic).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
        .ok()?;
    }
    let index = u128::from_le_bytes(id.FileId.Identifier);
    if index == 0 || basic.ChangeTime == 0 || basic.LastWriteTime == 0 {
        return None;
    }
    Some(format!(
        "{:016x}:{index:032x}:{:016x}:{:016x}:{:016x}",
        id.VolumeSerialNumber, basic.CreationTime, basic.LastWriteTime, basic.ChangeTime,
    ))
}

fn inspect(request: QueryWindowsFileInfoReq) -> Result<WindowsFileInfo, WindowsFileError> {
    let QueryWindowsFileInfoReq {
        path,
        query,
        volume_serial_number,
        read_revision: want_revision,
    } = request;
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
    // Resolve mount points and junctions under the same user token as other
    // file requests. Never infer the volume from a drive-letter prefix.
    let volume_file = if query == WindowsFileQuery::Attributes && volume_serial_number == Some(true)
    {
        std::fs::File::options()
            .access_mode(FILE_READ_ATTRIBUTES.0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(&path)
            .ok()
    } else {
        None
    };
    let mut revision = None;
    let meta = if let Some(file) = &volume_file {
        file.metadata()
    } else if query == WindowsFileQuery::Readable {
        let snapshot = if want_revision == Some(true) {
            std::fs::File::options()
                .read(true)
                .share_mode(FILE_SHARE_READ.0)
                .open(&path)
                .ok()
        } else {
            None
        };
        if let Some(file) = snapshot {
            revision = read_revision(&file);
            file.metadata()
        } else {
            // A concurrent writer precludes byte reuse but need not prevent a read.
            std::fs::File::open(&path).and_then(|file| file.metadata())
        }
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
        read_revision: revision,
        volume_serial_number: volume_file.and_then(|file| {
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
                .ok()
                .map(|()| u64::from(info.dwVolumeSerialNumber))
        }),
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
        query_info(path, query, None)
    }

    fn query_info(
        path: &Path,
        query: WindowsFileQuery,
        volume_serial_number: Option<bool>,
    ) -> Result<WindowsFileInfo, WindowsFileError> {
        let request = QueryWindowsFileInfoReq {
            path: path.to_str().unwrap().to_owned(),
            query,
            volume_serial_number,
            read_revision: None,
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
    fn volume_number_is_opt_in_for_file_and_directory_attributes() {
        use windows::Win32::Storage::FileSystem::GetVolumeInformationW;

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("volume.txt");
        std::fs::write(&file, []).unwrap();
        let root = Path::new(&dir.path().to_str().unwrap()[..3]);
        let wide: Vec<_> = root.to_str().unwrap().encode_utf16().chain([0]).collect();
        let mut serial = 0;
        unsafe {
            GetVolumeInformationW(
                PCWSTR(wide.as_ptr()),
                None,
                Some(&mut serial),
                None,
                None,
                None,
            )
        }
        .unwrap();
        for path in [root, dir.path(), &file] {
            let query = WindowsFileQuery::Attributes;
            let base = query_path(path, query).unwrap();
            assert!(base.volume_serial_number.is_none());
            let info = query_info(path, query, Some(true)).unwrap();
            assert!(info.volume_serial_number == Some(u64::from(serial)));
            assert_eq!(base.directory, info.directory);
            assert_eq!(base.size, info.size);
            assert_eq!(base.attributes, info.attributes);
        }
        let plain = query_info(&file, WindowsFileQuery::Readable, Some(true)).unwrap();
        assert!(plain.volume_serial_number.is_none());
    }

    #[test]
    fn read_revision_requires_a_readable_file_without_writers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.dll");
        let probe = || {
            let request = QueryWindowsFileInfoReq {
                path: path.to_str().unwrap().to_owned(),
                query: WindowsFileQuery::Readable,
                read_revision: Some(true),
                ..Default::default()
            }
            .encode();
            let UserWindowsFileRes::Info { result } =
                operate(UserWindowsFileReq::QueryInfo { request }).unwrap()
            else {
                panic!("unexpected response")
            };
            WindowsFileInfo::decode(&result).unwrap()
        };
        std::fs::write(&path, b"first").unwrap();
        assert_eq!(
            query_path(&path, WindowsFileQuery::Readable)
                .unwrap()
                .read_revision,
            None
        );
        let first = probe().read_revision.unwrap();
        assert_eq!(probe().read_revision, Some(first.clone()));

        let writer = std::fs::File::options().write(true).open(&path).unwrap();
        let open = probe();
        assert_eq!(open.size, Some(5));
        assert_eq!(open.read_revision, None);
        drop(writer);

        // Keep size and last-write time equal when replacing the file.
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::rename(&path, dir.path().join("old.dll")).unwrap();
        std::fs::write(&path, b"other").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_ne!(probe().read_revision.unwrap(), first);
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

    fn mutate_path(path: &Path, mutation: WindowsFileMutation) -> Result<(), WindowsFileError> {
        let request = MutateWindowsFileReq {
            path: path.to_str().unwrap().to_owned(),
            mutation,
        }
        .encode();
        let result = operate(UserWindowsFileReq::Mutate { request })?;
        assert!(matches!(result, UserWindowsFileRes::Mutated {}));
        Ok(())
    }

    #[test]
    fn move_honors_replacement_and_delete_only_accepts_files() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("saved.tmp");
        let dst = dir.path().join("저장된 게임.dat");
        let op = |replace_existing| WindowsFileMutation::MoveFile {
            destination: dst.to_str().unwrap().to_owned(),
            replace_existing,
        };
        std::fs::write(&src, b"first").unwrap();
        mutate_path(&src, op(false)).unwrap();
        std::fs::write(&src, b"second").unwrap();
        assert!(matches!(
            mutate_path(&src, op(false)),
            Err(WindowsFileError::AlreadyExists { .. })
        ));
        assert_eq!(std::fs::read(&dst).unwrap(), b"first");
        assert_eq!(std::fs::read(&src).unwrap(), b"second");
        mutate_path(&src, op(true)).unwrap();
        assert!(!src.exists());
        assert!(mutate_path(dir.path(), WindowsFileMutation::DeleteFile {}).is_err());
        assert_eq!(std::fs::read(&dst).unwrap(), b"second");
        mutate_path(&dst, WindowsFileMutation::DeleteFile {}).unwrap();
        assert!(matches!(
            mutate_path(&dst, WindowsFileMutation::DeleteFile {}),
            Err(WindowsFileError::NotFound { .. })
        ));
    }

    #[test]
    fn file_attributes_round_trip_without_touching_contents() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop.ini");
        std::fs::write(&file, b"preserved").unwrap();
        mutate_path(&file, WindowsFileMutation::SetAttributes { attributes: 6 }).unwrap();
        assert_eq!(
            query_path(&file, WindowsFileQuery::Attributes)
                .unwrap()
                .attributes
                .unwrap()
                & 6,
            6
        );
        mutate_path(&file, WindowsFileMutation::SetAttributes { attributes: 0 }).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"preserved");
    }

    #[test]
    fn user_helper_rejects_unsafe_mutation_targets() {
        use WindowsFileMutation::*;
        for path in [
            r"C:\",
            r"\\server\share\file",
            r"C:\dir\..\file",
            r"C:\name:stream",
            r"C:\NUL",
        ] {
            assert!(validate_mutation(&MutateWindowsFileReq {
                path: path.into(),
                mutation: DeleteFile {}
            })
            .is_err());
        }
        for destination in [
            r"C:\",
            r"D:\other",
            r"\\?\C:\device",
            r"C:\x\..\y",
            r"C:\file:stream",
        ] {
            let req = MutateWindowsFileReq {
                path: r"C:\file".into(),
                mutation: MoveFile {
                    destination: destination.into(),
                    replace_existing: false,
                },
            };
            assert!(validate_mutation(&req).is_err());
        }
        for attributes in [0x10, 0x400, 0x800, 0x1_0000_0001] {
            let req = MutateWindowsFileReq {
                path: r"C:\file".into(),
                mutation: SetAttributes { attributes },
            };
            assert!(validate_mutation(&req).is_err());
        }
    }
}
