use anyhow::{Context, Result, ensure};
use rieul_daemon_core::{
    local_update::{self as wire, Operation},
    socket_wire::{SocketReqResMessage as Message, SocketRpcErrorKind},
};
use rieul_daemon_host::updates::{UpdateCommand, UpdateService};
use std::{
    ffi::OsString,
    os::windows::{ffi::OsStringExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
    sync::Semaphore,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree},
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        },
        System::{
            Pipes::GetNamedPipeClientProcessId,
            RemoteDesktop::ProcessIdToSessionId,
            Threading::{
                OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                QueryFullProcessImageNameW,
            },
        },
    },
    core::{PCWSTR, PWSTR, w},
};

pub(crate) fn with_acl<T>(
    sddl: PCWSTR,
    action: impl FnOnce(&SECURITY_ATTRIBUTES) -> Result<T>,
) -> Result<T> {
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl,
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
    }?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    let result = action(&attributes);
    unsafe {
        let _ = LocalFree(Some(HLOCAL(descriptor.0)));
    }
    result
}

fn new_pipe(first: bool) -> Result<NamedPipeServer> {
    // Grant data access without FILE_CREATE_PIPE_INSTANCE to local interactive users.
    with_acl(w!("D:P(A;;GA;;;SY)(A;;0x12019b;;;IU)"), |attributes| {
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .max_instances(9);
        Ok(unsafe {
            options.create_with_security_attributes_raw(
                wire::WINDOWS_PIPE,
                std::ptr::from_ref(attributes).cast_mut().cast(),
            )
        }?)
    })
}

pub async fn serve(updater: Arc<dyn UpdateService>, ready: Arc<AtomicBool>) -> Result<()> {
    let gui = crate::update::worker::installed_root()?
        .join("gui/rieul-windows-gui.exe")
        .canonicalize()?;
    let slots = Arc::new(Semaphore::new(8));
    let mut server = new_pipe(true)?;
    loop {
        server.connect().await?;
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            server.disconnect()?;
            continue;
        };
        let pipe = std::mem::replace(&mut server, new_pipe(false)?);
        let updater = updater.clone();
        let ready = ready.clone();
        let gui = gui.clone();
        tokio::spawn(async move {
            let _permit = permit;
            if let Err(error) = connection(pipe, updater, &ready, &gui).await {
                tracing::debug!(?error, "Windows local updater connection ended");
            }
        });
    }
}

fn authenticate(pipe: HANDLE, gui: &Path) -> Result<()> {
    let mut pid = 0;
    unsafe { GetNamedPipeClientProcessId(pipe, &mut pid) }?;
    let mut session = 0;
    unsafe { ProcessIdToSessionId(pid, &mut session) }?;
    ensure!(
        session != 0 && session == crate::terminal_ipc::active_console_session_id()?,
        "updater client is outside the active Windows login"
    );
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }?;
    let mut path = vec![0; 32768];
    let mut length = path.len() as u32;
    let result = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut length,
        )
    };
    unsafe {
        let _ = CloseHandle(process);
    }
    result?;
    let image = PathBuf::from(OsString::from_wide(&path[..length as usize])).canonicalize()?;
    ensure!(
        image == gui,
        "updater request did not originate from the installed GUI"
    );
    Ok(())
}

async fn read<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Message> {
    let length = reader.read_u32().await? as usize;
    ensure!(
        (1..=wire::MAX_FRAME).contains(&length),
        "invalid updater frame length"
    );
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await?;
    wire::decode(&body).context("invalid Windows updater frame")
}

async fn write<W: AsyncWrite + Unpin>(writer: &mut W, message: Message) -> Result<()> {
    let frame = wire::encode(&message).context("oversized Windows updater response")?;
    tokio::time::timeout(Duration::from_secs(2), writer.write_all(&frame)).await??;
    Ok(())
}

async fn connection(
    pipe: NamedPipeServer,
    updater: Arc<dyn UpdateService>,
    ready: &AtomicBool,
    gui: &Path,
) -> Result<()> {
    authenticate(HANDLE(pipe.as_raw_handle()), gui)?;
    // Preserve the instance handle while checking the authenticated peer again.
    let handle = pipe.as_raw_handle() as usize;
    let (mut reader, mut writer) = tokio::io::split(pipe);
    let operation =
        Operation::parse(tokio::time::timeout(Duration::from_secs(5), read(&mut reader)).await??)
            .context("unknown Windows update operation")?;
    authenticate(HANDLE(handle as _), gui)?;
    if operation == Operation::Subscribe {
        let mut events = updater.subscribe()?;
        let mut first = true;
        loop {
            authenticate(HANDLE(handle as _), gui)?;
            let payload = events.borrow_and_update().encode();
            let message = if first {
                Message::ResponseStreamStart {
                    stream_id: 1,
                    payload: Some(payload),
                }
            } else {
                Message::ResponseStreamChunk {
                    stream_id: 1,
                    payload,
                }
            };
            first = false;
            write(&mut writer, message).await?;
            loop {
                let mut unexpected = [0];
                tokio::select! {
                    result = events.changed() => {
                        result?;
                        break;
                    },
                    _ = reader.read(&mut unexpected) => return Ok(()),
                    _ = tokio::time::sleep(Duration::from_secs(10)) => authenticate(HANDLE(handle as _), gui)?,
                }
            }
        }
    }
    let result = if !ready.load(Ordering::Acquire) {
        Err(anyhow::anyhow!("Windows daemon is starting"))
    } else {
        match operation {
            Operation::Subscribe => unreachable!(),
            Operation::Check => updater.request(UpdateCommand::Check).await,
            Operation::Install => updater.request(UpdateCommand::InstallConfirmed).await,
            Operation::ForceInstall => updater.request(UpdateCommand::ForceInstallConfirmed).await,
            Operation::Restart => updater.restart().await,
        }
    };
    let message = match result {
        Ok(status) => Message::ResponseUnaryOk {
            stream_id: 1,
            payload: Some(status.encode()),
        },
        Err(error) => Message::ResponseUnaryError {
            stream_id: 1,
            error_kind: SocketRpcErrorKind::Method,
            error: rieul_daemon_core::ipc::failed_error(error.to_string()).encode(),
        },
    };
    write(&mut writer, message).await?;
    write(&mut writer, Message::ResponseStreamEnd { stream_id: 1 }).await?;
    let _ = tokio::time::timeout(Duration::from_secs(2), reader.read(&mut [0])).await;
    Ok(())
}
