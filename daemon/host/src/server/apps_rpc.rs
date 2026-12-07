use rieul_daemon_core::generated::rpc::{
    AddCustomAppReq, AppsError, AppsList, RemoveCustomAppReq, ResolveAppLaunchReq,
};

use super::*;
use crate::apps::{self, AppsFailure};

fn apps_error(error: AppsFailure) -> UnaryRpcOutcome {
    let error = match error {
        AppsFailure::Invalid(message) => AppsError::Invalid {
            message: message.into(),
        },
        AppsFailure::NotFound(message) => AppsError::NotFound {
            message: message.into(),
        },
        AppsFailure::Failed(error) => {
            warn!(?error, "Apps catalog operation failed");
            AppsError::Failed {
                message: "The daemon could not access the Apps catalog.".into(),
            }
        }
    };
    UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
        error: error.encode(),
        error_kind: RpcErrorKind::Method,
    })
}

impl HostRpcHandler {
    pub(super) fn list_apps_rpc<'a>(
        &'a mut self,
        _: (),
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(
                match apps::list(self.files.as_ref(), self.config_path.clone()).await {
                    Ok(apps) => RpcResponse::ListApps(AppsList { apps }).into(),
                    Err(error) => apps_error(error),
                },
            )
        })
    }

    pub(super) fn resolve_app_launch_rpc<'a>(
        &'a mut self,
        req: ResolveAppLaunchReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(
                match apps::resolve_launch(self.files.as_ref(), self.config_path.clone(), req).await
                {
                    Ok(plan) => RpcResponse::ResolveAppLaunch(plan).into(),
                    Err(error) => apps_error(error),
                },
            )
        })
    }

    pub(super) fn add_custom_app_rpc<'a>(
        &'a mut self,
        req: AddCustomAppReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(
                match apps::add(self.files.as_ref(), self.config_path.clone(), req).await {
                    Ok(app) => RpcResponse::AddCustomApp(app).into(),
                    Err(error) => apps_error(error),
                },
            )
        })
    }

    pub(super) fn remove_custom_app_rpc<'a>(
        &'a mut self,
        req: RemoveCustomAppReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(
                match apps::remove(self.files.as_ref(), self.config_path.clone(), req.id).await {
                    Ok(()) => RpcResponse::RemoveCustomApp.into(),
                    Err(error) => apps_error(error),
                },
            )
        })
    }
}
