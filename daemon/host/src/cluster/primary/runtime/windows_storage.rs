//! The cluster journal contains signing keys. Keep SQLite and all its sidecars
//! in a directory with a protected DACL created atomically, never repaired in place.
use super::RuntimeError;
use std::{
    ffi::OsStr,
    fs::File,
    io,
    mem::{size_of, zeroed},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, INVALID_HANDLE_VALUE, LocalFree},
    Security::{
        ACCESS_ALLOWED_ACE, ACL,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetSecurityInfo, SE_FILE_OBJECT,
        },
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetSecurityDescriptorControl,
        GetTokenInformation, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
        SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateDirectoryW, CreateFileW, FILE_ALL_ACCESS,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, GetFileInformationByHandle, OPEN_EXISTING, READ_CONTROL,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

struct Local(*mut std::ffi::c_void);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}
fn wide(s: &OsStr) -> io::Result<Vec<u16>> {
    let mut units: Vec<u16> = s.encode_wide().collect();
    if units.contains(&0) {
        return Err(io::Error::other("embedded NUL"));
    }
    units.push(0);
    Ok(units)
}
fn win(ok: bool) -> io::Result<()> {
    if ok {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}
fn reject() -> io::Error {
    io::Error::other("unsafe cluster storage")
}

struct Identity {
    token_user: Vec<usize>,
    sid_text: String,
}
impl Identity {
    fn current() -> io::Result<Self> {
        let mut token = null_mut();
        win(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } != 0)?;
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut bytes = 0;
        unsafe {
            GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut bytes);
        }
        if bytes < size_of::<TOKEN_USER>() as u32 {
            return Err(reject());
        }
        let mut token_user = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        win(unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                token_user.as_mut_ptr().cast(),
                bytes,
                &mut bytes,
            )
        } != 0)?;
        let mut id = Self {
            token_user,
            sid_text: String::new(),
        };
        id.sid_text = sid_text(id.sid())?;
        Ok(id)
    }
    fn sid(&self) -> PSID {
        unsafe { (*self.token_user.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }
    fn owner_ok(&self, sid: PSID) -> io::Result<bool> {
        Ok(!sid.is_null()
            && (unsafe { EqualSid(sid, self.sid()) } != 0
                || matches!(sid_text(sid)?.as_str(), "S-1-5-18" | "S-1-5-32-544")))
    }
    fn aces(&self) -> Vec<&str> {
        let mut aces = vec!["S-1-5-18", "S-1-5-32-544"];
        if !aces.contains(&self.sid_text.as_str()) {
            aces.push(&self.sid_text);
        }
        aces
    }
}

fn sid_text(sid: PSID) -> io::Result<String> {
    let mut raw = null_mut();
    win(unsafe { ConvertSidToStringSidW(sid, &mut raw) } != 0)?;
    let _local = Local(raw.cast());
    let mut n = 0;
    unsafe {
        while *raw.add(n) != 0 {
            n += 1;
        }
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(raw, n)))
    }
}

fn open(path: &Path, directory: bool, check_acl: bool) -> io::Result<File> {
    // Don't share deletion on directories: keep every resolved component stable
    // while SQLite may reopen its database and journal by name.
    let raw = unsafe {
        CreateFileW(
            wide(path.as_os_str())?.as_ptr(),
            FILE_READ_ATTRIBUTES | if check_acl { READ_CONTROL } else { 0 },
            FILE_SHARE_READ | FILE_SHARE_WRITE | if directory { 0 } else { FILE_SHARE_DELETE },
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(raw) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    win(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } != 0)?;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || (!directory && info.nNumberOfLinks != 1)
    {
        return Err(reject());
    }
    Ok(file)
}

fn create_directory(path: &Path, identity: &Identity) -> io::Result<()> {
    let mut sddl = format!("O:{}D:P", identity.sid_text);
    for sid in identity.aces() {
        sddl.push_str(&format!("(A;OICI;FA;;;{sid})"));
    }
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    win(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide(OsStr::new(&sddl))?.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    } != 0)?;
    let _local = Local(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let result =
        win(unsafe { CreateDirectoryW(wide(path.as_os_str())?.as_ptr(), &attributes) } != 0);
    match result {
        Err(e) if e.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32) => Ok(()),
        other => other,
    }
}

fn verify_acl(file: &File, identity: &Identity, directory: bool) -> io::Result<()> {
    let mut owner = null_mut();
    let mut acl: *mut ACL = null_mut();
    let mut descriptor = null_mut();
    let code = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        )
    };
    let _local = Local(descriptor);
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    if acl.is_null() || !identity.owner_ok(owner)? {
        return Err(reject());
    }
    let mut control = 0;
    let mut revision = 0;
    win(unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } != 0)?;
    if directory && control & SE_DACL_PROTECTED == 0 {
        return Err(reject());
    }

    let mut expected = identity.aces();
    let n = unsafe { (*acl).AceCount };
    if usize::from(n) != expected.len() {
        return Err(reject());
    }
    for i in 0..u32::from(n) {
        let mut raw = null_mut();
        win(unsafe { GetAce(acl, i, &mut raw) } != 0)?;
        let ace = unsafe { &*raw.cast::<ACCESS_ALLOWED_ACE>() };
        // ACCESS_ALLOWED_ACE_TYPE, (OBJECT_INHERIT | CONTAINER_INHERIT), INHERITED_ACE.
        if ace.Header.AceType != 0
            || ace.Mask != FILE_ALL_ACCESS
            || (directory && ace.Header.AceFlags != 0x03)
            || (!directory && !matches!(ace.Header.AceFlags, 0 | 0x10))
        {
            return Err(reject());
        }
        let sid = sid_text(std::ptr::addr_of!(ace.SidStart).cast_mut().cast())?;
        let Some(j) = expected.iter().position(|e| *e == sid) else {
            return Err(reject());
        };
        expected.swap_remove(j);
    }
    Ok(())
}

pub(in crate::cluster::primary) struct Guard {
    _directories: Vec<File>,
}

impl Guard {
    pub(super) fn open(path: &Path, create: bool) -> Result<Self, RuntimeError> {
        Self::open_inner(path, create).map_err(|e| {
            if !create && e.kind() == io::ErrorKind::NotFound {
                RuntimeError::InvalidState
            } else {
                tracing::warn!(error = %e, "refusing unsafe Windows cluster storage");
                RuntimeError::Storage
            }
        })
    }

    fn open_inner(path: &Path, create: bool) -> io::Result<Self> {
        let absolute = std::path::absolute(path)?;
        let private = absolute.parent().ok_or_else(reject)?;
        let identity = Identity::current()?;
        let mut iter = private.components();
        let Some(Component::Prefix(prefix)) = iter.next() else {
            return Err(reject());
        };
        if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
            || iter.next() != Some(Component::RootDir)
        {
            return Err(reject());
        }
        let mut current = PathBuf::from(prefix.as_os_str());
        current.push(r"\");
        let mut directories = vec![open(&current, true, false)?];
        let mut parts = iter.peekable();
        if parts.peek().is_none() {
            return Err(reject());
        }
        while let Some(part) = parts.next() {
            let Component::Normal(name) = part else {
                return Err(reject());
            };
            current.push(name);
            let is_private = parts.peek().is_none();
            if is_private && create {
                create_directory(&current, &identity)?;
            }
            let directory = open(&current, true, is_private)?;
            if is_private {
                verify_acl(&directory, &identity, true)?;
            }
            directories.push(directory);
        }
        // Sidecars can legitimately appear and disappear while another caller holds
        // SQLite locks. Only a missing name is ignored, never an unsafe existing file.
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let mut child = absolute.as_os_str().to_owned();
            child.push(suffix);
            match open(Path::new(&child), false, true) {
                Ok(file) => verify_acl(&file, &identity, false)?,
                Err(e) if e.kind() == io::ErrorKind::NotFound && (create || !suffix.is_empty()) => {
                }
                Err(e) => return Err(e),
            }
        }
        Ok(Self {
            _directories: directories,
        })
    }
}

pub(super) fn database_path(config: &Path) -> io::Result<PathBuf> {
    let id = Identity::current()?;
    let parent = if id.sid_text == "S-1-5-18" {
        // ProgramData inherits write-attributes rights for ordinary users.
        // Resolve the OS-owned system profile without reading user-controlled env.
        use std::os::windows::ffi::OsStringExt;
        use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
        let mut buf = vec![0u16; 32768];
        let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
        if n == 0 || n >= buf.len() {
            return Err(reject());
        }
        PathBuf::from(std::ffi::OsString::from_wide(&buf[..n]))
            .join("config")
            .join("systemprofile")
    } else {
        std::path::absolute(config)?
            .parent()
            .ok_or_else(reject)?
            .to_owned()
    };
    let profile = rieul_daemon_core::config::profile_id_for_config_path(config);
    Ok(parent
        .join(format!("rieul-cluster-{profile}"))
        .join("cluster.sqlite"))
}
