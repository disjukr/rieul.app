use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use rieul_daemon_core::generated::rpc::{
    GetProcessIconsError, GetProcessIconsReq, ProcessIcon, ProcessIcons,
};

use super::*;

const MAX_PIDS: usize = 32;
static WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
type Targets = Vec<(u32, PathBuf)>;

fn request_pids(pids: Vec<u64>) -> Option<Vec<u32>> {
    if pids.len() > MAX_PIDS {
        return None;
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for pid in pids {
        let pid = u32::try_from(pid).ok().filter(|pid| *pid > 0)?;
        if seen.insert(pid) {
            result.push(pid);
        }
    }
    Some(result)
}

fn find_exes(pids: Vec<u32>) -> Targets {
    let pids = pids.into_iter().map(SysPid::from_u32).collect::<Vec<_>>();
    let mut system = SysinfoSystem::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        true,
        ProcessRefreshKind::nothing().with_exe(UpdateKind::OnlyIfNotSet),
    );
    pids.into_iter()
        .filter_map(|pid| Some((pid.as_u32(), system.process(pid)?.exe()?.to_owned())))
        .collect()
}

fn method_error(error: GetProcessIconsError) -> UnaryRpcOutcome {
    UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
        error: error.encode(),
        error_kind: RpcErrorKind::Method,
    })
}

impl HostRpcHandler {
    pub(super) fn get_process_icons_rpc<'a>(
        &'a mut self,
        req: GetProcessIconsReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let Some(pids) = request_pids(req.pids) else {
                return Ok(method_error(GetProcessIconsError::Invalid {
                    message: "Expected up to 32 valid process IDs.".into(),
                }));
            };
            if pids.is_empty() {
                return Ok(RpcResponse::GetProcessIcons(ProcessIcons { icons: vec![] }).into());
            }
            let Ok(permit) = WORKERS.try_acquire() else {
                return Ok(method_error(GetProcessIconsError::Failed {
                    message: "Process icon lookup is busy. Try again.".into(),
                }));
            };
            let icons = platform_icons(self, pids, permit).await;
            Ok(RpcResponse::GetProcessIcons(ProcessIcons { icons }).into())
        })
    }
}

fn rows(targets: Targets, icons: HashMap<PathBuf, Option<Vec<u8>>>) -> Vec<ProcessIcon> {
    targets
        .into_iter()
        .filter_map(|(pid, path)| {
            let icon_png = icons.get(&path)?.as_ref()?;
            if icon_png.len() > 16 * 1024 || !icon_png.starts_with(b"\x89PNG\r\n\x1a\n") {
                return None;
            }
            Some(ProcessIcon {
                pid: u64::from(pid),
                icon_png: icon_png.clone(),
            })
        })
        .collect()
}

#[cfg(windows)]
#[path = "process_icons_windows.rs"]
mod windows;

#[cfg(windows)]
async fn platform_icons(
    _: &HostRpcHandler,
    pids: Vec<u32>,
    permit: tokio::sync::SemaphorePermit<'static>,
) -> Vec<ProcessIcon> {
    // Keep the permit in the blocking worker even if a user's request cancels.
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let targets = find_exes(pids);
        let mut icons = HashMap::new();
        for (_, path) in &targets {
            icons
                .entry(path.clone())
                .or_insert_with(|| windows::icon_for_exe(path));
        }
        rows(targets, icons)
    })
    .await
    .unwrap_or_default()
}

#[cfg(target_os = "macos")]
async fn platform_icons(
    handler: &HostRpcHandler,
    pids: Vec<u32>,
    _permit: tokio::sync::SemaphorePermit<'static>,
) -> Vec<ProcessIcon> {
    use crate::apps::macos::{User, process_bundle, process_bundle_icon};
    let Ok(scope) = handler.files.app_user_scope().await else {
        return vec![];
    };
    let Some((uid, home)) = scope.split_once(':') else {
        return vec![];
    };
    let Ok(uid) = uid.parse::<u32>() else {
        return vec![];
    };
    let effective = unsafe { libc::geteuid() };
    if uid < 500 || effective != 0 && effective != uid {
        return vec![];
    }
    let user = User {
        uid,
        sudo: effective == 0,
    };
    let home = PathBuf::from(home);
    let targets = tokio::task::spawn_blocking(move || {
        find_exes(pids)
            .into_iter()
            .filter_map(|(pid, exe)| Some((pid, process_bundle(&exe, &home)?)))
            .collect::<Targets>()
    })
    .await
    .unwrap_or_default();
    let mut workers = tokio::task::JoinSet::new();
    let unique = targets.iter().map(|(_, path)| path).collect::<HashSet<_>>();
    let parallel = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
    for path in unique {
        let path = path.clone();
        let parallel = parallel.clone();
        workers.spawn(async move {
            let _slot = parallel
                .acquire()
                .await
                .expect("local semaphore remains open");
            let icon = process_bundle_icon(user, &path).await;
            (path, icon)
        });
    }
    let mut icons = HashMap::new();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while let Some(result) = workers.join_next().await {
            if let Ok((path, icon)) = result {
                icons.insert(path, icon);
            }
        }
    })
    .await;
    if handler.files.app_user_scope().await.ok().as_deref() != Some(scope.as_str()) {
        return vec![];
    }
    rows(targets, icons)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_icon_request_checks_pid_count_and_range() {
        assert_eq!(request_pids(vec![1, 2, 1]), Some(vec![1, 2]));
        assert_eq!(request_pids(vec![0]), None);
        assert_eq!(request_pids(vec![u64::from(u32::MAX) + 1]), None);
        assert_eq!(request_pids(vec![1; MAX_PIDS + 1]), None);
    }

    #[test]
    fn process_icon_result_omits_unknown_or_oversized() {
        let path = PathBuf::from("known");
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut icons = HashMap::from([(path.clone(), Some(png.clone()))]);
        let targets = vec![
            (1, path.clone()),
            (2, PathBuf::from("unknown")),
            (3, path.clone()),
        ];
        assert_eq!(
            rows(targets.clone(), icons.clone())
                .iter()
                .map(|row| row.pid)
                .collect::<Vec<_>>(),
            [1, 3]
        );
        png.resize(16 * 1024 + 1, 0);
        icons.insert(path, Some(png));
        assert!(rows(targets, icons).is_empty());
    }
}
