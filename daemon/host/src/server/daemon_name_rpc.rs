use super::*;
use rieul_daemon_core::config::write_daemon_name;
use rieul_daemon_core::generated::rpc::SetDaemonNameReq;

impl HostRpcHandler {
    pub(super) fn set_daemon_name_rpc<'a>(
        &'a mut self,
        request: SetDaemonNameReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc_id = ProcId::SetDaemonName.as_u64();
            let path = self.config_path.clone();
            match tokio::task::spawn_blocking(move || write_daemon_name(&path, &request.name))
                .await?
            {
                Ok(()) => Ok(RpcResponse::SetDaemonName.into()),
                Err(error) => {
                    let message = if error.kind() == std::io::ErrorKind::InvalidInput {
                        error.to_string()
                    } else {
                        "Could not save the daemon name.".into()
                    };
                    Ok(UnaryRpcOutcome::Message(error_message(
                        proc_id, "failed", &message,
                    )))
                }
            }
        })
    }
}
