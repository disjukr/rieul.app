use super::{STAGE_PREFIX, source};
use anyhow::{Context, Result, ensure};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    ffi::OsString,
    fs,
    io::Read,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::MetadataExt,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE},
        Storage::FileSystem::{CreateDirectoryW, FILE_ATTRIBUTE_REPARSE_POINT},
        System::{
            Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock},
            RemoteDesktop::WTSQueryUserToken,
            SystemInformation::GetSystemDirectoryW,
            Threading::{
                CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW,
                PROCESS_INFORMATION, STARTUPINFOW,
            },
        },
    },
    core::{PCWSTR, PWSTR, w},
};

const WORKER: &str = "rieul-update-worker.exe";
const DONE: &str = "worker-complete";

pub struct Stage(PathBuf);

impl Stage {
    pub fn create(root: &Path) -> Result<Self> {
        let mut random = [0u8; 16];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| anyhow::anyhow!("could not generate Windows staging directory name"))?;
        // Stage under Program Files with a protected ACL before writing code.
        let path = root
            .parent()
            .context("missing Windows staging parent")?
            .join(format!("{STAGE_PREFIX}{}", hex::encode(random)));
        let wide: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        crate::local_update::with_acl(w!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"), |attributes| {
            unsafe { CreateDirectoryW(PCWSTR(wide.as_ptr()), Some(attributes)) }?;
            Ok(())
        })?;
        Ok(Self(path))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    pub fn keep(mut self) {
        self.0.clear();
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

pub fn installed_root() -> Result<PathBuf> {
    let base = PathBuf::from(
        std::env::var_os("ProgramW6432")
            .or_else(|| std::env::var_os("ProgramFiles"))
            .context("missing Windows Program Files path")?,
    )
    .canonicalize()?;
    let root = base.join("Rieul");
    verify_directory(&root)?;
    Ok(root)
}

fn verify_directory(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    ensure!(
        metadata.is_dir() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0,
        "unexpected Windows update directory type"
    );
    Ok(())
}

fn verify_stage(root: &Path, stage: &Path) -> Result<()> {
    ensure!(stage.parent() == root.parent()
        && stage.file_name().and_then(|name| name.to_str()).and_then(|name| name.strip_prefix(STAGE_PREFIX))
            .is_some_and(|name| name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit())),
        "update worker is outside the installed staging location");
    verify_directory(stage)
}

pub fn spawn(stage: &Path, install: bool) -> Result<Child> {
    verify_stage(&installed_root()?, stage)?;
    let binary = stage.join(WORKER);
    fs::copy(std::env::current_exe()?, &binary)?;
    Command::new(binary)
        .arg("internal-update-worker")
        .args(if install { Some("--install") } else { None })
        .current_dir(stage)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW.0)
        .spawn()
        .context("launch Windows update worker")
}

pub fn take_failures_and_cleanup(root: &Path) -> Option<String> {
    let mut last_error = None;
    if let Ok(entries) = fs::read_dir(root.parent()?) {
        for entry in entries.flatten() {
            let path = entry.path();
            let done = path.join(DONE);
            if verify_stage(root, &path).is_ok() && done.is_file() {
                if let Ok(file) = fs::File::open(&done) {
                    let mut error = String::new();
                    if file.take(4096).read_to_string(&mut error).is_ok() && !error.is_empty() {
                        last_error = Some(error);
                        let _ = fs::write(&done, "");
                    }
                }
                let _ = fs::remove_dir_all(path);
            }
        }
    }
    last_error
}

pub fn run(install: bool) -> Result<()> {
    // Prevent using this internal entry point as an alternate installer launcher.
    ensure!(
        crate::terminal_ipc::current_process_session_id()? == 0
            && crate::terminal_ipc::running_as_local_system()?,
        "worker requires LocalSystem in the service session"
    );
    let root = installed_root()?;
    let exe = std::env::current_exe()?.canonicalize()?;
    let stage = exe.parent().context("missing Windows worker directory")?;
    verify_stage(&root, stage)?;
    ensure!(
        exe.file_name() == Some(WORKER.as_ref()),
        "unexpected Windows worker image"
    );

    let mut gate = [0; 1];
    std::io::stdin().read_exact(&mut gate)?;
    ensure!(&gate == b"1", "invalid Windows maintenance grant");
    let result = run_granted(&root, stage, install);
    if result.is_err() {
        let _ = crate::service::start_service();
    }
    let receipt = result
        .as_ref()
        .err()
        .map(|error| format!("{error:#}"))
        .unwrap_or_default();
    let _ = fs::write(stage.join(DONE), receipt);
    result
}

fn run_granted(root: &Path, stage: &Path, install: bool) -> Result<()> {
    crate::service::wait_for_update_stop()?;
    let status_path = rieul_daemon_core::config::daemon_status_path(
        rieul_daemon_core::config::windows_program_data_config_path(),
    );
    let previous_status = fs::metadata(&status_path)
        .and_then(|metadata| metadata.modified())
        .ok();
    let target = if install {
        let current = source::stable_version(rieul_daemon_core::rpc::daemon_build_version())?;
        let (version, _verified_file) = source::verify(stage, &current)?;
        let mut buffer = vec![0u16; 32768];
        let length = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
        ensure!(
            (1..buffer.len()).contains(&length),
            "could not determine Windows system directory"
        );
        let installer = PathBuf::from(OsString::from_wide(&buffer[..length])).join("msiexec.exe");
        let status = Command::new(installer)
            .arg("/i")
            .arg(installer_argument(source::msi_path(stage))?)
            .args(["/qn", "/norestart", "/L*v"])
            .arg(installer_argument(stage.join("installer.log"))?)
            .current_dir(stage)
            .creation_flags(CREATE_NO_WINDOW.0)
            .status()?;
        ensure!(
            matches!(status.code(), Some(0 | 3010)),
            "Windows Installer failed: {status}"
        );
        Some(version)
    } else {
        None
    };
    crate::service::start_service()?;
    if install {
        start_user_apps(root)?;
    }
    if let Some(version) = target {
        let installed = Command::new(root.join("rieul-windows-system.exe"))
            .arg("--version")
            .creation_flags(CREATE_NO_WINDOW.0)
            .output()?;
        let expected = format!("rieul-windows-system {version}");
        ensure!(
            installed.status.success()
                && std::str::from_utf8(&installed.stdout)?.trim() == expected,
            "Windows Installer did not activate the expected Rieul version"
        );
    }
    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        let fresh = fs::metadata(&status_path)
            .and_then(|metadata| metadata.modified())
            .ok();
        if fresh.is_some_and(|modified| previous_status.is_none_or(|previous| modified > previous))
            && fs::read_to_string(&status_path)
                .is_ok_and(|status| status.lines().next() == Some("ready"))
        {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    anyhow::bail!("Windows daemon did not become ready after maintenance")
}

fn installer_argument(path: PathBuf) -> Result<PathBuf> {
    let text = path
        .to_str()
        .context("Windows Installer path cannot be encoded")?;
    Ok(text.strip_prefix(r"\\?\").unwrap_or(text).into())
}

fn start_user_apps(root: &Path) -> Result<()> {
    let Ok(session) = crate::terminal_ipc::active_console_session_id() else {
        return Ok(()); // MSI registers both apps to start at the next sign-in.
    };
    ensure!(session != 0, "no interactive Windows login");
    let mut token = HANDLE::default();
    unsafe { WTSQueryUserToken(session, &mut token) }
        .context("query Windows user session after update")?;
    let result = (|| {
        let mut environment = std::ptr::null_mut();
        unsafe { CreateEnvironmentBlock(&mut environment, Some(token), false) }?;
        let result = (|| {
            let working_directory: Vec<_> = root.as_os_str().encode_wide().chain(Some(0)).collect();
            for relative in ["rieul-windows-user.exe", "gui/rieul-windows-gui.exe"] {
                let mut desktop: Vec<_> =
                    "winsta0\\default".encode_utf16().chain(Some(0)).collect();
                let image: Vec<_> = root
                    .join(relative)
                    .as_os_str()
                    .encode_wide()
                    .chain(Some(0))
                    .collect();
                let startup = STARTUPINFOW {
                    cb: std::mem::size_of::<STARTUPINFOW>() as u32,
                    lpDesktop: PWSTR(desktop.as_mut_ptr()),
                    ..Default::default()
                };
                let mut process = PROCESS_INFORMATION::default();
                unsafe {
                    CreateProcessAsUserW(
                        Some(token),
                        PCWSTR(image.as_ptr()),
                        None,
                        None,
                        None,
                        false,
                        CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                        Some(environment),
                        PCWSTR(working_directory.as_ptr()),
                        &startup,
                        &mut process,
                    )
                }
                .with_context(|| format!("start {relative} in the interactive Windows session"))?;
                unsafe {
                    let _ = CloseHandle(process.hThread);
                    let _ = CloseHandle(process.hProcess);
                }
            }
            Ok(())
        })();
        unsafe {
            let _ = DestroyEnvironmentBlock(environment);
        }
        result
    })();
    unsafe {
        let _ = CloseHandle(token);
    }
    result
}
