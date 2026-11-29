mod source;
#[doc(hidden)]
pub mod worker;

use anyhow::{Context, Result, ensure};
use rieul_daemon_core::generated::rpc::{UpdatePhase, UpdateStatus, UpdateStatusOrdering};
use rieul_daemon_host::{
    maintenance::{DrainRequest, DrainState, MaintenanceHooks},
    updates::{StatusFeed, UpdateCommand, UpdateRequest, UpdateService},
};
use semver::Version;
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Child,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::watch;

const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY_INTERVAL: Duration = Duration::from_secs(15 * 60);
const STAGE_PREFIX: &str = ".rieul-update-";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Intent {
    Automatic,
    Manual,
    Force,
    Restart,
}

struct Pending {
    child: Child,
    request: DrainRequest,
}

impl Drop for Pending {
    fn drop(&mut self) {
        if self.child.stdin.is_some() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

struct Candidate {
    directory: worker::Stage,
    version: Option<Version>,
}

struct State {
    candidate: Option<Candidate>,
    pending: Option<Pending>,
    intent: Option<Intent>,
    check_at: Instant,
    serial: u64,
}

pub(crate) struct Updater {
    root: PathBuf,
    current: Option<Version>,
    feed: StatusFeed,
    state: Mutex<State>,
}

impl Updater {
    pub fn installed(config: &Path) -> Result<Option<Arc<Self>>> {
        if !crate::terminal_ipc::running_as_local_system()? {
            return Ok(None);
        }
        let root = worker::installed_root()?;
        let executable = std::env::current_exe()?.canonicalize()?;
        if executable != root.join("rieul-windows-system.exe")
            || rieul_daemon_core::config::profile_id_for_config_path(config)
                != rieul_daemon_core::config::profile_id_for_config_path(
                    rieul_daemon_core::config::windows_program_data_config_path(),
                )
        {
            return Ok(None);
        }
        let current = source::stable_version(rieul_daemon_core::rpc::daemon_build_version()).ok();
        let updater = Arc::new(Self {
            root,
            current,
            feed: StatusFeed::default(),
            state: Mutex::new(State {
                candidate: None,
                pending: None,
                intent: None,
                check_at: Instant::now(),
                serial: 0,
            }),
        });
        if let Some(error) = worker::take_failures_and_cleanup(&updater.root) {
            updater.state.lock().unwrap().check_at = Instant::now() + RETRY_INTERVAL;
            updater.publish(UpdatePhase::Failed, None, Some(error));
        } else if updater.automatic_enabled() {
            updater.publish(UpdatePhase::Idle, None, None);
        } else {
            updater.publish(
                UpdatePhase::Unavailable,
                None,
                Some("This build has no Windows release signing configuration".into()),
            );
        }
        Ok(Some(updater))
    }

    fn automatic_enabled(&self) -> bool {
        self.current.is_some() && source::public_key().is_ok()
    }

    fn publish(
        &self,
        phase: UpdatePhase,
        target: Option<&Version>,
        reason: Option<String>,
    ) -> UpdateStatus {
        self.feed.publish(UpdateStatus {
            phase,
            current_version: Some(rieul_daemon_core::rpc::daemon_build_version().into()),
            target_version: target.map(ToString::to_string),
            reason,
            can_install: target.is_some()
                && matches!(phase, UpdatePhase::Ready | UpdatePhase::Deferred),
            ordering: UpdateStatusOrdering {
                epoch: String::new(),
                revision: 0,
            },
        })
    }

    pub fn maintenance(self: &Arc<Self>) -> Arc<MaintenanceHooks> {
        let request = self.clone();
        let report = self.clone();
        Arc::new(MaintenanceHooks {
            request: Arc::new(move || {
                Ok(request
                    .state
                    .lock()
                    .unwrap()
                    .pending
                    .as_ref()
                    .map(|p| p.request.clone()))
            }),
            report: Arc::new(move |nonce, state| report.report(nonce, state)),
        })
    }

    fn report(&self, nonce: &str, report: DrainState) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let Some(pending) = state.pending.as_mut().filter(|p| p.request.nonce == nonce) else {
            anyhow::bail!("Windows update drain was cancelled");
        };
        match report {
            DrainState::Granted { .. } => {
                pending.request.commit = true;
                let candidate = state.candidate.as_ref().unwrap();
                let phase = if candidate.version.is_some() {
                    UpdatePhase::Installing
                } else {
                    UpdatePhase::Restarting
                };
                self.publish(phase, candidate.version.as_ref(), None);
            }
            DrainState::Busy(_) => {
                self.publish(
                    UpdatePhase::Deferred,
                    state.candidate.as_ref().and_then(|c| c.version.as_ref()),
                    None,
                );
            }
            DrainState::Exiting => {
                let mut pending = state.pending.take().unwrap();
                let release = pending
                    .child
                    .stdin
                    .as_mut()
                    .context("missing Windows update worker gate")
                    .and_then(|stdin| stdin.write_all(b"1").map_err(anyhow::Error::from));
                if let Err(error) = release {
                    drop(pending);
                    state.intent = None;
                    state.candidate = None;
                    state.check_at = Instant::now() + RETRY_INTERVAL;
                    self.publish(
                        UpdatePhase::Failed,
                        None,
                        Some("Could not release the Windows update worker".into()),
                    );
                    return Err(error);
                }
                pending.child.stdin.take();
                state.candidate.take().unwrap().directory.keep();
                state.intent = None;
            }
            DrainState::Expired => {
                state.pending.take();
                state.intent = None;
                state.candidate = None;
                state.check_at = Instant::now() + RETRY_INTERVAL;
                self.publish(
                    UpdatePhase::Failed,
                    None,
                    Some("Windows update drain expired".into()),
                );
            }
        }
        Ok(())
    }

    pub async fn run(self: Arc<Self>) {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut receipts = Instant::now();
        loop {
            tick.tick().await;
            if Instant::now() >= receipts {
                receipts = Instant::now() + Duration::from_secs(10);
                if let Some(error) = worker::take_failures_and_cleanup(&self.root) {
                    let mut state = self.state.lock().unwrap();
                    state.check_at = Instant::now() + RETRY_INTERVAL;
                    self.publish(UpdatePhase::Failed, None, Some(error));
                }
            }
            let check = {
                let mut state = self.state.lock().unwrap();
                if let Some(pending) = &mut state.pending {
                    if !matches!(pending.child.try_wait(), Ok(None)) {
                        state.pending = None;
                        state.candidate = None;
                        state.intent = None;
                        state.check_at = Instant::now() + RETRY_INTERVAL;
                        self.publish(
                            UpdatePhase::Failed,
                            None,
                            Some(
                                "Windows update worker exited before receiving the drain grant"
                                    .into(),
                            ),
                        );
                    }
                    continue;
                }
                if state.intent.is_some() {
                    if let Err(error) = self.prepare_drain(&mut state) {
                        state.intent = None;
                        state.candidate = None;
                        state.check_at = Instant::now() + RETRY_INTERVAL;
                        self.publish(UpdatePhase::Failed, None, Some(error.to_string()));
                    }
                    continue;
                }
                let check = self.automatic_enabled() && Instant::now() >= state.check_at;
                if check {
                    state.check_at = Instant::now() + CHECK_INTERVAL;
                    self.publish(UpdatePhase::Checking, None, None);
                }
                check
            };
            if !check {
                continue;
            }
            let updater = self.clone();
            let found = tokio::task::spawn_blocking(move || updater.discover())
                .await
                .map_err(anyhow::Error::from)
                .and_then(|result| result);
            let mut state = self.state.lock().unwrap();
            match found {
                Ok(Some(candidate)) => {
                    self.publish(UpdatePhase::Ready, candidate.version.as_ref(), None);
                    state.candidate = Some(candidate);
                    state.intent = Some(Intent::Automatic);
                }
                Ok(None) => {
                    self.publish(UpdatePhase::Idle, None, None);
                }
                Err(error) => {
                    state.check_at = Instant::now() + RETRY_INTERVAL;
                    self.publish(UpdatePhase::Failed, None, Some(error.to_string()));
                }
            }
        }
    }

    fn discover(&self) -> Result<Option<Candidate>> {
        let current = self
            .current
            .as_ref()
            .context("no comparable installed Windows release")?;
        let Some(version) = source::latest()?.filter(|version| version > current) else {
            return Ok(None);
        };
        self.publish(UpdatePhase::Downloading, Some(&version), None);
        let directory = worker::Stage::create(&self.root)?;
        source::download(&version, directory.path())?;
        self.publish(UpdatePhase::Verifying, Some(&version), None);
        source::verify(directory.path(), current)?;
        Ok(Some(Candidate {
            directory,
            version: Some(version),
        }))
    }

    fn prepare_drain(&self, state: &mut State) -> Result<()> {
        let intent = state.intent.unwrap();
        if state.candidate.is_none() {
            ensure!(
                intent == Intent::Restart,
                "no verified Windows update is ready"
            );
            let directory = worker::Stage::create(&self.root)?;
            state.candidate = Some(Candidate {
                directory,
                version: None,
            });
        }
        let candidate = state.candidate.as_ref().unwrap();
        let child = worker::spawn(candidate.directory.path(), candidate.version.is_some())?;
        state.serial += 1;
        state.pending = Some(Pending {
            child,
            request: DrainRequest {
                nonce: state.serial.to_string(),
                commit: false,
                manual: intent != Intent::Automatic,
                force: intent == Intent::Force,
            },
        });
        Ok(())
    }
}

impl UpdateService for Updater {
    fn status(&self) -> Result<UpdateStatus> {
        Ok(self.feed.subscribe().borrow().clone())
    }

    fn subscribe(&self) -> Result<watch::Receiver<UpdateStatus>> {
        Ok(self.feed.subscribe())
    }

    fn request(&self, request: UpdateCommand) -> UpdateRequest<'_> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            let snapshot = self.status()?;
            match request {
                UpdateCommand::Check => {
                    ensure!(
                        self.automatic_enabled(),
                        "Windows updater signing key is unavailable"
                    );
                    if matches!(snapshot.phase, UpdatePhase::Idle | UpdatePhase::Failed) {
                        state.check_at = Instant::now();
                        return Ok(self.publish(UpdatePhase::Checking, None, None));
                    }
                }
                UpdateCommand::InstallConfirmed | UpdateCommand::ForceInstallConfirmed => {
                    ensure!(snapshot.can_install, "no verified Windows update is ready");
                    let force = request == UpdateCommand::ForceInstallConfirmed;
                    if let Some(pending) = &mut state.pending {
                        ensure!(
                            !pending.request.commit,
                            "Windows update is already committing"
                        );
                        pending.request.manual = true;
                        pending.request.force |= force;
                    }
                    state.intent = Some(if force || state.intent == Some(Intent::Force) {
                        Intent::Force
                    } else {
                        Intent::Manual
                    });
                }
            }
            Ok(snapshot)
        })
    }

    fn restart(&self) -> UpdateRequest<'_> {
        Box::pin(async move {
            {
                let mut state = self.state.lock().unwrap();
                let snapshot = self.status()?;
                if !snapshot.can_install {
                    ensure!(
                        matches!(
                            snapshot.phase,
                            UpdatePhase::Idle | UpdatePhase::Unavailable | UpdatePhase::Failed
                        ) && state.intent.is_none()
                            && state.pending.is_none(),
                        "Windows updater is busy"
                    );
                    state.intent = Some(Intent::Restart);
                    return Ok(self.publish(UpdatePhase::Restarting, None, None));
                }
            }
            self.request(UpdateCommand::InstallConfirmed).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn force_requires_a_verified_candidate_and_cannot_be_downgraded() {
        let updater = Updater {
            root: PathBuf::new(),
            current: Some(Version::new(1, 0, 0)),
            feed: StatusFeed::default(),
            state: Mutex::new(State {
                candidate: None,
                pending: None,
                intent: None,
                check_at: Instant::now(),
                serial: 0,
            }),
        };
        assert!(
            updater
                .request(UpdateCommand::ForceInstallConfirmed)
                .await
                .is_err()
        );
        updater.publish(UpdatePhase::Deferred, Some(&Version::new(1, 0, 1)), None);
        updater
            .request(UpdateCommand::ForceInstallConfirmed)
            .await
            .unwrap();
        updater
            .request(UpdateCommand::InstallConfirmed)
            .await
            .unwrap();
        assert!(updater.state.lock().unwrap().intent == Some(Intent::Force));
    }
}
