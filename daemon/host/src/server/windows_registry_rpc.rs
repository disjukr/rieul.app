use rieul_daemon_core::generated::rpc::{
    MutateWindowsRegistryKeyReq, QueryWindowsRegistryKeyReq, ReadWindowsRegistryValuesReq,
    WindowsRegistryError, WindowsRegistryReadResult, WindowsRegistryValueRef,
    WriteWindowsRegistryValueReq,
};
use rieul_daemon_core::windows_registry::{validate_batch, validate_ref, validate_write};

use super::*;

fn registry_error(error: WindowsRegistryError) -> UnaryRpcOutcome {
    UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
        error: error.encode(),
        error_kind: RpcErrorKind::Method,
    })
}

impl HostRpcHandler {
    pub(super) fn read_windows_registry_value_rpc(
        &mut self,
        target: WindowsRegistryValueRef,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            if let Err(error) = validate_ref(&target) {
                return Ok(registry_error(error));
            }
            let outcome = match self
                .files
                .read_windows_registry_values(ReadWindowsRegistryValuesReq {
                    targets: vec![target],
                })
                .await
            {
                Ok(batch) => match batch.items.into_iter().next() {
                    Some(item) if item.index == 0 => match item.result {
                        WindowsRegistryReadResult::Found { value } => {
                            RpcResponse::ReadWindowsRegistryValue(value).into()
                        }
                        WindowsRegistryReadResult::Failed { error } => registry_error(error),
                    },
                    _ => registry_error(WindowsRegistryError::Failed {
                        message: "The Windows registry operation failed.".into(),
                    }),
                },
                Err(error) => registry_error(error),
            };
            Ok(outcome)
        })
    }

    pub(super) fn write_windows_registry_value_rpc(
        &mut self,
        request: WriteWindowsRegistryValueReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            if let Err(error) = validate_write(&request) {
                return Ok(registry_error(error));
            }
            Ok(
                match self.files.write_windows_registry_value(request).await {
                    Ok(()) => RpcResponse::WriteWindowsRegistryValue.into(),
                    Err(error) => registry_error(error),
                },
            )
        })
    }

    pub(super) fn query_windows_registry_key_rpc(
        &mut self,
        request: QueryWindowsRegistryKeyReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            if let Err(error) = rieul_daemon_core::windows_registry::validate_query(&request) {
                return Ok(registry_error(error));
            }
            Ok(match self.files.query_windows_registry_key(request).await {
                Ok(result) => RpcResponse::QueryWindowsRegistryKey(result).into(),
                Err(error) => registry_error(error),
            })
        })
    }

    pub(super) fn mutate_windows_registry_key_rpc(
        &mut self,
        request: MutateWindowsRegistryKeyReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            if let Err(error) = rieul_daemon_core::windows_registry::validate_mutation(&request) {
                return Ok(registry_error(error));
            }
            Ok(
                match self.files.mutate_windows_registry_key(request).await {
                    Ok(result) => RpcResponse::MutateWindowsRegistryKey(result).into(),
                    Err(error) => registry_error(error),
                },
            )
        })
    }

    pub(super) fn read_windows_registry_values_rpc(
        &mut self,
        request: ReadWindowsRegistryValuesReq,
    ) -> RpcHandlerFuture<'_, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            if let Err(error) = validate_batch(request.targets.len()) {
                return Ok(registry_error(error));
            }
            Ok(
                match self.files.read_windows_registry_values(request).await {
                    Ok(result) => RpcResponse::ReadWindowsRegistryValues(result).into(),
                    Err(error) => registry_error(error),
                },
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::*;
    use rieul_daemon_core::generated::rpc::{
        WindowsRegistryHive, WindowsRegistryValue, WindowsRegistryView,
    };

    #[tokio::test]
    async fn windows_registry_rpc_requires_pairing() {
        let fixture = Fixture::new().await;
        let target = WindowsRegistryValueRef {
            hive: WindowsRegistryHive::CurrentUser,
            key: r"Software\RieulUnauthorizedFixture".into(),
            name: "test".into(),
            view: WindowsRegistryView::View64,
        };
        let requests = [
            (
                ProcId::MutateWindowsRegistryKey,
                MutateWindowsRegistryKeyReq {
                    hive: target.hive.clone(),
                    key: target.key.clone(),
                    view: target.view.clone(),
                    mutation:
                        rieul_daemon_core::generated::rpc::WindowsRegistryMutation::CreateKey {},
                }
                .encode(),
            ),
            (
                ProcId::QueryWindowsRegistryKey,
                QueryWindowsRegistryKeyReq {
                    hive: target.hive.clone(),
                    key: target.key.clone(),
                    view: target.view.clone(),
                    query: rieul_daemon_core::generated::rpc::WindowsRegistryQuery::Info {},
                    count: None,
                }
                .encode(),
            ),
            (ProcId::ReadWindowsRegistryValue, target.encode()),
            (
                ProcId::WriteWindowsRegistryValue,
                WriteWindowsRegistryValueReq {
                    target: target.clone(),
                    value: WindowsRegistryValue {
                        r#type: 3,
                        bytes: vec![1],
                    },
                }
                .encode(),
            ),
            (
                ProcId::ReadWindowsRegistryValues,
                ReadWindowsRegistryValuesReq {
                    targets: vec![target],
                }
                .encode(),
            ),
        ];
        for (proc, payload) in requests {
            let response = fixture.unary(proc, Some(payload)).await;
            let ReqResMessage::ResponseUnaryError { error, .. } = response else {
                panic!("expected auth error, got {response:?}");
            };
            assert_eq!(
                RpcErrorPayload::decode(&error).unwrap().code,
                RpcErrorCode::Unauthorized
            );
        }
    }

    #[test]
    fn windows_registry_rpc_is_advertised_only_on_windows() {
        let handlers = super::super::build_rpc_handlers(None, None, None, None);
        for proc in [
            ProcId::QueryWindowsRegistryKey,
            ProcId::MutateWindowsRegistryKey,
            ProcId::ReadWindowsRegistryValue,
            ProcId::WriteWindowsRegistryValue,
            ProcId::ReadWindowsRegistryValues,
        ] {
            assert_eq!(handlers.supported_procs().contains(&proc), cfg!(windows));
        }
    }
}
