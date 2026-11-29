use super::{Event, UpdateStatus};
use anyhow::{Context, Result, ensure};
use rieul_daemon_core::{
    ipc::IpcProcError,
    local_update::{self as wire, Operation},
    socket_wire::SocketReqResMessage as Message,
};
use std::{io, os::windows::io::AsRawHandle, ptr::null_mut, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::NamedPipeClient,
    sync::mpsc,
};
use windows_sys::{
    Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            CreateFileW, FILE_FLAG_OVERLAPPED, FILE_GENERIC_READ, FILE_WRITE_ATTRIBUTES,
            FILE_WRITE_DATA, FILE_WRITE_EA, OPEN_EXISTING, SECURITY_IDENTIFICATION,
            SECURITY_SQOS_PRESENT,
        },
        System::{
            Pipes::GetNamedPipeServerProcessId,
            Services::{
                CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx,
                SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS,
                SERVICE_STATUS_PROCESS,
            },
        },
    },
    w,
};

fn service_pid() -> Result<u32> {
    unsafe {
        let manager = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
        if manager.is_null() {
            return Err(io::Error::last_os_error())
                .context("connect to Windows Service Control Manager");
        }
        let service = OpenServiceW(manager, w!("rieul-windows-system"), SERVICE_QUERY_STATUS);
        if service.is_null() {
            let error = io::Error::last_os_error();
            CloseServiceHandle(manager);
            return Err(error).context("open the installed Rieul service");
        }
        let mut status = SERVICE_STATUS_PROCESS::default();
        let mut required = 0;
        let success = QueryServiceStatusEx(
            service,
            SC_STATUS_PROCESS_INFO,
            std::ptr::from_mut(&mut status).cast(),
            std::mem::size_of_val(&status) as u32,
            &mut required,
        );
        let error = (success == 0).then(io::Error::last_os_error);
        CloseServiceHandle(service);
        CloseServiceHandle(manager);
        if let Some(error) = error {
            return Err(error).context("query the installed Rieul service");
        }
        Ok(status.dwProcessId)
    }
}

fn authenticate(pipe: &NamedPipeClient) -> Result<()> {
    let mut server = 0;
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut server) } == 0 {
        return Err(io::Error::last_os_error()).context("query updater pipe owner");
    }
    ensure!(
        server != 0 && server == service_pid()?,
        "updater pipe is not owned by the installed Rieul service"
    );
    Ok(())
}

fn connect() -> Result<NamedPipeClient> {
    let name: Vec<_> = wire::WINDOWS_PIPE.encode_utf16().chain(Some(0)).collect();
    // GENERIC_WRITE would request FILE_CREATE_PIPE_INSTANCE on a named pipe.
    let access = FILE_GENERIC_READ | FILE_WRITE_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES;
    let handle: HANDLE = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error()).context("open Windows local updater");
    }
    let pipe = unsafe { NamedPipeClient::from_raw_handle(handle)? };
    authenticate(&pipe)?;
    Ok(pipe)
}

async fn read(pipe: &mut NamedPipeClient) -> Result<Message> {
    let size = pipe.read_u32().await? as usize;
    ensure!(
        (1..=wire::MAX_FRAME).contains(&size),
        "invalid updater frame length"
    );
    let mut bytes = vec![0; size];
    pipe.read_exact(&mut bytes).await?;
    wire::decode(&bytes).context("invalid updater frame")
}

pub async fn exchange(action: &str, events: Option<&mpsc::Sender<Event>>) -> Result<UpdateStatus> {
    let operation = match action {
        "subscribe" => Operation::Subscribe,
        "check" => Operation::Check,
        "install" => Operation::Install,
        "force-install" => Operation::ForceInstall,
        "restart" => Operation::Restart,
        _ => anyhow::bail!("unknown updater action"),
    };
    let mut pipe = connect()?;
    let frame = wire::encode(&operation.request()).context("invalid updater request")?;
    tokio::time::timeout(Duration::from_secs(3), pipe.write_all(&frame)).await??;
    let mut first = true;
    loop {
        let message = if first || events.is_none() {
            tokio::time::timeout(Duration::from_secs(5), read(&mut pipe)).await??
        } else {
            read(&mut pipe).await?
        };
        authenticate(&pipe)?;
        let payload = match message {
            Message::ResponseStreamStart {
                stream_id: 1,
                payload: Some(payload),
            } if first && events.is_some() => payload,
            Message::ResponseStreamChunk {
                stream_id: 1,
                payload,
            } if !first && events.is_some() => payload,
            Message::ResponseUnaryOk {
                stream_id: 1,
                payload: Some(payload),
            } if events.is_none() => {
                let end = tokio::time::timeout(Duration::from_secs(5), read(&mut pipe)).await??;
                ensure!(
                    matches!(end, Message::ResponseStreamEnd { stream_id: 1 }),
                    "invalid updater response end"
                );
                payload
            }
            Message::ResponseUnaryError {
                stream_id: 1,
                error,
                ..
            } => {
                let error = IpcProcError::decode(&error)
                    .map_err(|_| anyhow::anyhow!("invalid Windows updater error"))?;
                anyhow::bail!("{}", error.message());
            }
            _ => anyhow::bail!("unexpected updater response"),
        };
        first = false;
        let status = UpdateStatus::decode(&payload)
            .map_err(|_| anyhow::anyhow!("invalid Windows updater status"))?;
        ensure!(
            !status.ordering.epoch.is_empty(),
            "missing updater identity"
        );
        if let Some(events) = events {
            events.send(Event::Snapshot(status)).await?;
        } else {
            return Ok(status);
        }
    }
}
