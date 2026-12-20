use super::*;
use rieul_daemon_core::generated::rpc::{
    CreateWindowsDirectoryReq, MutateWindowsFileReq, QueryWindowsFileInfoReq, WindowsFileError,
};

fn file_error(error: WindowsFileError) -> UnaryRpcOutcome {
    UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
        error: error.encode(),
        error_kind: RpcErrorKind::Method,
    })
}

impl HostRpcHandler {
    pub(super) fn query_windows_file_info_rpc(
        &mut self,
        request: QueryWindowsFileInfoReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(match self.files.query_windows_file_info(request).await {
                Ok(info) => RpcResponse::QueryWindowsFileInfo(info).into(),
                Err(error) => file_error(error),
            })
        })
    }

    pub(super) fn mutate_windows_file_rpc(
        &mut self,
        request: MutateWindowsFileReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(match self.files.mutate_windows_file(request).await {
                Ok(()) => RpcResponse::MutateWindowsFile.into(),
                Err(error) => file_error(error),
            })
        })
    }

    pub(super) fn create_windows_directory_rpc(
        &mut self,
        request: CreateWindowsDirectoryReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(
                match self.files.create_windows_directory(request.path).await {
                    Ok(()) => RpcResponse::CreateWindowsDirectory.into(),
                    Err(error) => file_error(error),
                },
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::*;
    use rieul_daemon_core::generated::rpc::{WindowsFileMutation, WindowsFileQuery};

    #[tokio::test]
    async fn file_queries_are_bounded_before_decoding() {
        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        for proc in [
            ProcId::QueryWindowsFileInfo,
            ProcId::CreateWindowsDirectory,
            ProcId::MutateWindowsFile,
        ] {
            for payload in [
                vec![0u8; rieul_daemon_core::traits::MAX_WINDOWS_FILE_REQUEST + 1],
                vec![0x81; 36],
            ] {
                let response = fixture.unary(proc, Some(payload)).await;
                let ReqResMessage::ResponseUnaryError { error, .. } = response else {
                    panic!("unexpected file RPC response {response:?}");
                };
                assert_eq!(
                    RpcErrorPayload::decode(&error).unwrap().code,
                    RpcErrorCode::BadMessage
                );
            }
        }
    }

    #[tokio::test]
    async fn guest_file_operations_require_pairing() {
        let fixture = Fixture::new().await;
        let path = r"C:\RieulUnauthorizedFixture".to_owned();
        let requests = [
            (
                ProcId::QueryWindowsFileInfo,
                QueryWindowsFileInfoReq {
                    path: path.clone(),
                    query: WindowsFileQuery::Attributes,
                    volume_serial_number: Some(true),
                    read_revision: None,
                }
                .encode(),
            ),
            (
                ProcId::MutateWindowsFile,
                MutateWindowsFileReq {
                    path: path.clone(),
                    mutation: WindowsFileMutation::SetAttributes { attributes: 0 },
                }
                .encode(),
            ),
            (
                ProcId::CreateWindowsDirectory,
                CreateWindowsDirectoryReq { path }.encode(),
            ),
        ];
        for (proc, payload) in requests {
            let response = fixture.unary(proc, Some(payload)).await;
            let ReqResMessage::ResponseUnaryError { error, .. } = response else {
                panic!("unexpected file RPC response {response:?}");
            };
            assert_eq!(
                RpcErrorPayload::decode(&error).unwrap().code,
                RpcErrorCode::Unauthorized
            );
        }
    }
}
