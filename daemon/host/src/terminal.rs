use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::shell_integration;
use anyhow::Result;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use rieul_daemon_core::rpc::{
    AttachTerminalSessionReq, AvailableShellInfo, CreateTerminalSessionReq, TakeTerminalControlReq,
    TakeTerminalControlRes, TakeTerminalControlError, TerminalAttachControlResult, TerminalEvent, TerminalExit, TerminalLaunchSpec,
    TerminalSessionCloseReason, TerminalSessionInfo, TerminalSessionKey,
    TerminalSessionsTableEvent, MAX_U53,
};
use rieul_daemon_core::traits::ServiceError;
use tokio::sync::broadcast;
use tracing::warn;

const TERMINAL_OUTPUT_RETENTION_BYTES: usize = 1024 * 1024;
const TERMINAL_EVENT_CHANNEL_CAPACITY: usize = 4096;
const TERMINAL_TABLE_CHANNEL_CAPACITY: usize = 256;
const MAX_OSC_METADATA_BYTES: usize = 4096;

type SharedSession = Arc<Mutex<TerminalSession>>;

#[derive(Clone)]
pub struct TerminalManager {
    inner: Arc<TerminalManagerInner>,
    backend: Arc<dyn TerminalBackend>,
}

struct TerminalManagerInner {
    sessions: Mutex<BTreeMap<String, SharedSession>>,
    next_session_id: AtomicU64,
    next_attach_id: AtomicU64,
    table_tx: broadcast::Sender<TerminalSessionsTableEvent>,
}

struct TerminalSession {
    info: TerminalSessionInfo,
    host: Box<dyn HostedTerminalControl>,
    output_tx: broadcast::Sender<TerminalEvent>,
    output_buffer: VecDeque<OutputRecord>,
    retained_output_bytes: usize,
    metadata_parser: TerminalMetadataParser,
    screen: Option<TerminalScreen>,
    attach_owners: HashMap<String, u64>,
    input_epoch: u64,
    closed: bool,
}

// The snapshot path uses a bounded, independently parsed VT viewport. Raw
// output remains the fallback when the model cannot faithfully resume.
const MAX_SNAPSHOT_CELLS: u64 = 64 * 1024;
const MAX_SNAPSHOT_STRING_BYTES: usize = 16 * 1024;

struct TerminalScreen {
    parser: vt100::Parser,
    boundary: VtBoundary,
    utf8_pending: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VtBoundary {
    Ground,
    Escape,
    Intermediate,
    Csi,
    String { osc: bool, len: usize },
}

impl TerminalScreen {
    fn new(cols: u64, rows: u64) -> Option<Self> {
        Self::fits(cols, rows).then(|| Self {
            parser: vt100::Parser::new(rows as u16, cols as u16, 0),
            boundary: VtBoundary::Ground,
            utf8_pending: 0,
        })
    }

    fn fits(cols: u64, rows: u64) -> bool {
        cols > 0 && rows > 0 && cols.saturating_mul(rows) <= MAX_SNAPSHOT_CELLS
    }

    // Do not cut a raw continuation after an unfinished UTF-8 or VT sequence.
    // Unsupported encodings disable the checkpoint rather than claiming a
    // state that a fresh xterm parser cannot continue from.
    fn process(&mut self, bytes: &[u8]) -> bool {
        for &byte in bytes {
            use VtBoundary::*;
            if self.utf8_pending != 0 {
                if !(0x80..=0xbf).contains(&byte) {
                    return false;
                }
                self.utf8_pending -= 1;
                continue;
            }
            self.boundary = match (self.boundary, byte) {
                (String { osc: true, .. }, 7) | (_, 0x18 | 0x1a) => Ground,
                (_, 0x1b) => Escape,
                (String { len, .. }, _) if len >= MAX_SNAPSHOT_STRING_BYTES => return false,
                (String { osc, len }, _) => String { osc, len: len + 1 },
                (Escape, b'[') => Csi,
                (Escape, b']' | b'P' | b'X' | b'^' | b'_') => String {
                    osc: byte == b']',
                    len: 0,
                },
                (Escape | Intermediate, 0x20..=0x2f) => Intermediate,
                (Escape | Intermediate, 0x30..=0x7e) | (Csi, 0x40..=0x7e) => Ground,
                (Ground, 0xc2..=0xdf) => {
                    self.utf8_pending = 1;
                    Ground
                }
                (Ground, 0xe0..=0xef) => {
                    self.utf8_pending = 2;
                    Ground
                }
                (Ground, 0xf0..=0xf4) => {
                    self.utf8_pending = 3;
                    Ground
                }
                (_, 0x80..=0xff) => return false,
                (current, _) => current,
            };
        }
        self.parser.process(bytes);
        true
    }

    fn snapshot(&self, base_seq: u64) -> Option<TerminalEvent> {
        let screen = self.parser.screen();
        if self.boundary != VtBoundary::Ground
            || self.utf8_pending != 0
            || screen.alternate_screen()
        {
            return None;
        }
        let (rows, cols) = screen.size();
        let bytes = screen.state_formatted();
        // Keep snapshots subject to the same byte budget as legacy replay.
        if bytes.len() > TERMINAL_OUTPUT_RETENTION_BYTES {
            return None;
        }
        Some(TerminalEvent::ScreenSnapshot {
            base_seq,
            cols: u64::from(cols),
            rows: u64::from(rows),
            bytes,
        })
    }
}

pub trait TerminalBackend: Send + Sync {
    fn available_shells(&self) -> Result<Vec<AvailableShellInfo>, ServiceError>;

    fn spawn(&self, request: &CreateTerminalSessionReq) -> Result<HostedTerminal, ServiceError>;
}

pub trait HostedTerminalControl: Send {
    fn write_input(&mut self, bytes: &[u8]) -> Result<(), ServiceError>;
    fn resize(&mut self, cols: u64, rows: u64) -> Result<(), ServiceError>;
    fn close(&mut self) -> Result<(), ServiceError>;
}

pub struct HostedTerminal {
    pub initial_cwd: Option<String>,
    pub control: Box<dyn HostedTerminalControl>,
    pub events: mpsc::Receiver<HostedTerminalEvent>,
}

#[derive(Debug)]
pub enum HostedTerminalEvent {
    Output(Vec<u8>),
    Exited {
        code: Option<i64>,
        signal: Option<String>,
    },
    Closed {
        message: String,
    },
}

pub struct LocalTerminalBackend {
    shell_integration_dir: PathBuf,
}

impl LocalTerminalBackend {
    pub fn new(shell_integration_dir: PathBuf) -> Self {
        Self {
            shell_integration_dir,
        }
    }
}

struct LocalHostedTerminalControl {
    master: Box<dyn MasterPty + Send>,
    #[cfg(not(windows))]
    writer: Box<dyn Write + Send>,
    #[cfg(windows)]
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child_killer: Option<Box<dyn ChildKiller + Send + Sync>>,
}

#[derive(Debug, Clone)]
struct OutputRecord {
    seq: u64,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
struct LaunchCommand {
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Vec<(String, String)>,
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
struct MacosConsoleUser {
    name: String,
    home: String,
    shell: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TerminalMetadata {
    Title(String),
    Cwd(String),
}

#[derive(Debug, Clone)]
enum TerminalMetadataParserState {
    Normal,
    Escape,
    Osc { buffer: Vec<u8>, escape: bool },
}

#[derive(Debug, Clone)]
struct TerminalMetadataParser {
    state: TerminalMetadataParserState,
}

impl TerminalMetadataParser {
    fn new() -> Self {
        Self {
            state: TerminalMetadataParserState::Normal,
        }
    }

    fn push(&mut self, bytes: &[u8]) -> Vec<TerminalMetadata> {
        let mut events = Vec::new();
        for byte in bytes {
            let mut finish_osc = false;
            match &mut self.state {
                TerminalMetadataParserState::Normal => {
                    if *byte == 0x1b {
                        self.state = TerminalMetadataParserState::Escape;
                    }
                }
                TerminalMetadataParserState::Escape => match *byte {
                    b']' => {
                        self.state = TerminalMetadataParserState::Osc {
                            buffer: Vec::new(),
                            escape: false,
                        };
                    }
                    0x1b => {}
                    _ => {
                        self.state = TerminalMetadataParserState::Normal;
                    }
                },
                TerminalMetadataParserState::Osc { buffer, escape } => {
                    if *escape {
                        if *byte == b'\\' {
                            finish_osc = true;
                        } else {
                            push_osc_byte(buffer, 0x1b);
                            push_osc_byte(buffer, *byte);
                            *escape = false;
                        }
                    } else if *byte == 0x07 {
                        finish_osc = true;
                    } else if *byte == 0x1b {
                        *escape = true;
                    } else if buffer.len() < MAX_OSC_METADATA_BYTES {
                        buffer.push(*byte);
                    } else {
                        self.state = TerminalMetadataParserState::Normal;
                    }
                }
            }
            if finish_osc {
                self.finish_osc(&mut events);
            }
        }
        events
    }

    fn finish_osc(&mut self, events: &mut Vec<TerminalMetadata>) {
        let state = std::mem::replace(&mut self.state, TerminalMetadataParserState::Normal);
        let TerminalMetadataParserState::Osc { buffer, .. } = state else {
            return;
        };
        let text = String::from_utf8_lossy(&buffer);
        if let Some(event) = parse_osc_metadata(&text) {
            events.push(event);
        }
    }
}

fn push_osc_byte(buffer: &mut Vec<u8>, byte: u8) {
    if buffer.len() < MAX_OSC_METADATA_BYTES {
        buffer.push(byte);
    }
}

fn parse_osc_metadata(text: &str) -> Option<TerminalMetadata> {
    let (kind, payload) = text.split_once(';')?;
    match kind {
        "0" | "2" => non_empty_string(payload).map(TerminalMetadata::Title),
        "7" => parse_osc7_cwd(payload).map(TerminalMetadata::Cwd),
        "633" => parse_osc633_metadata(payload),
        "9" => {
            let (subkind, cwd) = payload.split_once(';')?;
            if subkind == "9" {
                non_empty_string(strip_wrapping_quotes(cwd)).map(TerminalMetadata::Cwd)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn parse_osc633_metadata(payload: &str) -> Option<TerminalMetadata> {
    let (kind, rest) = payload.split_once(';')?;
    if kind != "P" {
        return None;
    }
    let (name, value) = rest.split_once('=')?;
    match name {
        "Cwd" => non_empty_string(&unescape_osc633_value(value)).map(TerminalMetadata::Cwd),
        _ => None,
    }
}

fn parse_osc7_cwd(payload: &str) -> Option<String> {
    let payload = payload.trim();
    let Some(rest) = payload.strip_prefix("file://") else {
        return non_empty_string(payload);
    };
    let path = rest.find('/').map(|index| &rest[index..])?;
    let decoded = percent_decode(path);
    normalize_file_url_path(&decoded)
}

fn normalize_file_url_path(path: &str) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    #[cfg(windows)]
    {
        let bytes = path.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' {
            return Some(path[1..].replace('/', "\\"));
        }
    }
    non_empty_string(path)
}

fn unescape_osc633_value(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\' {
            if index + 1 < bytes.len() && bytes[index + 1] == b'\\' {
                output.push(b'\\');
                index += 2;
                continue;
            }
            if index + 3 < bytes.len() && bytes[index + 1] == b'x' {
                if let (Some(high), Some(low)) =
                    (hex_value(bytes[index + 2]), hex_value(bytes[index + 3]))
                {
                    output.push((high << 4) | low);
                    index += 4;
                    continue;
                }
            }
        }
        output.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&output).into_owned()
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
            {
                output.push((high << 4) | low);
                index += 3;
                continue;
            }
        }
        output.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&output).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn strip_wrapping_quotes(text: &str) -> &str {
    text.trim().trim_matches('"')
}

fn non_empty_string(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

impl TerminalManager {
    pub fn new(shell_integration_dir: PathBuf) -> Self {
        Self::with_backend(Arc::new(LocalTerminalBackend::new(shell_integration_dir)))
    }

    pub fn with_backend(backend: Arc<dyn TerminalBackend>) -> Self {
        let (table_tx, _) = broadcast::channel(TERMINAL_TABLE_CHANNEL_CAPACITY);
        Self {
            inner: Arc::new(TerminalManagerInner {
                sessions: Mutex::new(BTreeMap::new()),
                next_session_id: AtomicU64::new(1),
                next_attach_id: AtomicU64::new(1),
                table_tx,
            }),
            backend,
        }
    }

    pub fn create_session(
        &self,
        request: CreateTerminalSessionReq,
        creator_client_id: String,
    ) -> Result<TerminalSessionInfo, ServiceError> {
        validate_size(request.cols, request.rows)?;
        let hosted = self.backend.spawn(&request)?;
        let terminal_session_id = format!(
            "terminal-{}",
            self.inner.next_session_id.fetch_add(1, Ordering::Relaxed)
        );
        let now = current_unix_ms();
        let (output_tx, _) = broadcast::channel(TERMINAL_EVENT_CHANNEL_CAPACITY);
        let info = TerminalSessionInfo {
            terminal_session_id: terminal_session_id.clone(),
            creator_client_id,
            created_at_ms: now,
            last_attached_at_ms: None,
            last_detached_at_ms: None,
            last_output_at_ms: None,
            cols: request.cols,
            rows: request.rows,
            primary_attach_id: None,
            latest_output_seq: 0,
            last_known_title: request.title.clone(),
            exit: None,
            last_known_cwd: hosted.initial_cwd,
            launch: request.launch.clone(),
        };
        let session = Arc::new(Mutex::new(TerminalSession {
            info: info.clone(),
            host: hosted.control,
            output_tx,
            output_buffer: VecDeque::new(),
            retained_output_bytes: 0,
            metadata_parser: TerminalMetadataParser::new(),
            screen: TerminalScreen::new(request.cols, request.rows),
            attach_owners: HashMap::new(),
            input_epoch: 0,
            closed: false,
        }));

        self.inner
            .sessions
            .lock()
            .expect("terminal sessions lock poisoned")
            .insert(terminal_session_id.clone(), session.clone());
        self.broadcast_table_upsert(&info);
        spawn_host_event_reader(self.clone(), terminal_session_id, hosted.events);
        Ok(info)
    }

    pub fn subscribe_sessions(&self) -> broadcast::Receiver<TerminalSessionsTableEvent> {
        self.inner.table_tx.subscribe()
    }

    pub fn sessions_snapshot(&self) -> Vec<TerminalSessionInfo> {
        self.inner
            .sessions
            .lock()
            .expect("terminal sessions lock poisoned")
            .values()
            .map(|session| {
                session
                    .lock()
                    .expect("terminal session lock poisoned")
                    .info
                    .clone()
            })
            .collect()
    }

    pub fn available_shells_snapshot(&self) -> Vec<AvailableShellInfo> {
        match self.backend.available_shells() {
            Ok(shells) => shells,
            Err(err) => {
                warn!(?err, "failed to discover terminal shells");
                Vec::new()
            }
        }
    }

    pub fn attach(
        &self,
        request: AttachTerminalSessionReq,
        rpc_session_id: u64,
    ) -> Result<AttachedTerminal, ServiceError> {
        validate_size(request.viewport_cols, request.viewport_rows)?;
        let session = self.get_session(&request.terminal_session_id)?;
        let attach_id = format!(
            "attach-{}",
            self.inner.next_attach_id.fetch_add(1, Ordering::Relaxed)
        );
        let now = current_unix_ms();
        let mut guard = session.lock().expect("terminal session lock poisoned");
        if guard.closed {
            return Err(ServiceError::NotFound);
        }
        guard
            .attach_owners
            .insert(attach_id.clone(), rpc_session_id);
        guard.info.last_attached_at_ms = Some(now);
        let control_result = if request.request_control == Some(true) {
            let live_primary = guard.info.primary_attach_id.as_ref()
                .is_some_and(|primary| guard.attach_owners.contains_key(primary));
            if guard.info.exit.is_some() || live_primary {
                Some(TerminalAttachControlResult::NotAttempted)
            } else {
                Some(match acquire_control(&mut guard, &attach_id, request.viewport_cols, request.viewport_rows) {
                    Ok(result) => TerminalAttachControlResult::Granted { primary_attach_id: result.primary_attach_id },
                    Err(error) => TerminalAttachControlResult::Rejected { error: attach_control_error(error) },
                })
            }
        } else {
            None
        };
        let info = guard.info.clone();
        let primary_attach_id = guard.info.primary_attach_id.clone();
        let screen_snapshots = request.screen_snapshots == Some(true);
        let replay = replay_events(&guard, request.after_seq, screen_snapshots);
        let receiver = guard.output_tx.subscribe();
        drop(guard);
        self.broadcast_table_upsert(&info);
        Ok(AttachedTerminal {
            terminal_session_id: request.terminal_session_id,
            attach_id,
            primary_attach_id,
            session: info,
            replay,
            receiver,
            screen_snapshots,
            control_result,
        })
    }

    pub fn detach(&self, terminal_session_id: &str, attach_id: &str) {
        let Ok(session) = self.get_session(terminal_session_id) else {
            return;
        };
        let mut guard = session.lock().expect("terminal session lock poisoned");
        if guard.attach_owners.remove(attach_id).is_none() {
            return;
        }
        guard.info.last_detached_at_ms = Some(current_unix_ms());
        let info = guard.info.clone();
        drop(guard);
        self.broadcast_table_upsert(&info);
    }

    pub fn take_control(
        &self,
        request: TakeTerminalControlReq,
        rpc_session_id: u64,
    ) -> Result<TakeTerminalControlRes, ServiceError> {
        validate_size(request.viewport_cols, request.viewport_rows)?;
        let session = self.get_session(&request.terminal_session_id)?;
        let mut guard = session.lock().expect("terminal session lock poisoned");
        validate_attach_owner(&guard, &request.attach_id, rpc_session_id)?;

        let result = acquire_control(&mut guard, &request.attach_id, request.viewport_cols, request.viewport_rows)?;
        let info = guard.info.clone();
        drop(guard);
        self.broadcast_table_upsert(&info);
        Ok(result)
    }

    pub fn begin_input(
        &self,
        terminal_session_id: &str,
        attach_id: &str,
        rpc_session_id: u64,
    ) -> Result<u64, ServiceError> {
        let session = self.get_session(terminal_session_id)?;
        let guard = session.lock().expect("terminal session lock poisoned");
        validate_attach_owner(&guard, attach_id, rpc_session_id)?;
        if guard.info.primary_attach_id.as_deref() != Some(attach_id) {
            return Err(ServiceError::OperationFailed(
                "attach is not the live primary attach".to_string(),
            ));
        }
        Ok(guard.input_epoch)
    }

    pub fn write_input(
        &self,
        terminal_session_id: &str,
        attach_id: &str,
        bytes: &[u8],
        rpc_session_id: u64,
        input_epoch: u64,
    ) -> Result<(), ServiceError> {
        let session = self.get_session(terminal_session_id)?;
        let mut guard = session.lock().expect("terminal session lock poisoned");
        validate_attach_owner(&guard, attach_id, rpc_session_id)?;
        if guard.info.primary_attach_id.as_deref() != Some(attach_id)
            || guard.input_epoch != input_epoch
        {
            return Err(ServiceError::OperationFailed(
                "attach is not the live primary attach".to_string(),
            ));
        }
        guard.host.write_input(bytes)
    }

    pub fn close_session(&self, terminal_session_id: &str) -> Result<(), ServiceError> {
        let session = {
            let mut sessions = self
                .inner
                .sessions
                .lock()
                .expect("terminal sessions lock poisoned");
            sessions
                .remove(terminal_session_id)
                .ok_or(ServiceError::NotFound)?
        };

        let mut guard = session.lock().expect("terminal session lock poisoned");
        guard.closed = true;
        if guard.info.exit.is_none() {
            if let Err(err) = guard.host.close() {
                warn!(?err, terminal_session_id, "failed to close terminal host");
            }
        }
        let _ = guard.output_tx.send(TerminalEvent::SessionClosed {
            reason: TerminalSessionCloseReason::ClosedByClient,
        });
        drop(guard);
        self.broadcast_table_remove(terminal_session_id);
        Ok(())
    }

    fn record_output(&self, terminal_session_id: &str, bytes: Vec<u8>) -> bool {
        let Ok(session) = self.get_session(terminal_session_id) else {
            return false;
        };
        let mut guard = session.lock().expect("terminal session lock poisoned");
        if guard.closed || bytes.is_empty() {
            return false;
        }
        if guard
            .screen
            .as_mut()
            .is_some_and(|screen| !screen.process(&bytes))
        {
            guard.screen = None;
        }
        let metadata = guard.metadata_parser.push(&bytes);
        let seq = guard.info.latest_output_seq.saturating_add(1);
        guard.info.latest_output_seq = seq;
        guard.info.last_output_at_ms = Some(current_unix_ms());
        let mut metadata_changed = false;
        for event in &metadata {
            match event {
                TerminalMetadata::Title(title) => {
                    if guard.info.last_known_title.as_deref() != Some(title) {
                        guard.info.last_known_title = Some(title.clone());
                        metadata_changed = true;
                    }
                }
                TerminalMetadata::Cwd(cwd) => {
                    if guard.info.last_known_cwd.as_deref() != Some(cwd) {
                        guard.info.last_known_cwd = Some(cwd.clone());
                        metadata_changed = true;
                    }
                }
            }
        }
        let updated_info = metadata_changed.then(|| guard.info.clone());
        guard.retained_output_bytes += bytes.len();
        guard.output_buffer.push_back(OutputRecord {
            seq,
            bytes: bytes.clone(),
        });
        while guard.retained_output_bytes > TERMINAL_OUTPUT_RETENTION_BYTES {
            let Some(record) = guard.output_buffer.pop_front() else {
                break;
            };
            guard.retained_output_bytes = guard
                .retained_output_bytes
                .saturating_sub(record.bytes.len());
        }
        let _ = guard
            .output_tx
            .send(TerminalEvent::OutputChunk { seq, bytes });
        for event in metadata {
            let _ = match event {
                TerminalMetadata::Title(title) => {
                    guard.output_tx.send(TerminalEvent::TitleChanged { title })
                }
                TerminalMetadata::Cwd(cwd) => guard
                    .output_tx
                    .send(TerminalEvent::WorkingDirectoryChanged { cwd }),
            };
        }
        drop(guard);
        if let Some(info) = updated_info {
            self.broadcast_table_upsert(&info);
        }
        true
    }

    fn mark_exited(&self, terminal_session_id: &str, code: Option<i64>, signal: Option<String>) {
        let Ok(session) = self.get_session(terminal_session_id) else {
            return;
        };
        let mut guard = session.lock().expect("terminal session lock poisoned");
        if guard.closed || guard.info.exit.is_some() {
            return;
        }
        let exit = TerminalExit {
            code,
            signal,
            exited_at_ms: current_unix_ms(),
        };
        guard.info.exit = Some(exit.clone());
        let info = guard.info.clone();
        let _ = guard.output_tx.send(TerminalEvent::SessionExited { exit });
        drop(guard);
        self.broadcast_table_upsert(&info);
    }

    fn mark_host_closed(&self, terminal_session_id: &str, message: String) {
        let session = {
            let mut sessions = self
                .inner
                .sessions
                .lock()
                .expect("terminal sessions lock poisoned");
            let Some(session) = sessions.remove(terminal_session_id) else {
                return;
            };
            session
        };
        let mut guard = session.lock().expect("terminal session lock poisoned");
        if guard.closed || guard.info.exit.is_some() {
            return;
        }
        guard.closed = true;
        let _ = guard.output_tx.send(TerminalEvent::SessionClosed {
            reason: TerminalSessionCloseReason::Failed { message },
        });
        drop(guard);
        self.broadcast_table_remove(terminal_session_id);
    }

    fn get_session(&self, terminal_session_id: &str) -> Result<SharedSession, ServiceError> {
        self.inner
            .sessions
            .lock()
            .expect("terminal sessions lock poisoned")
            .get(terminal_session_id)
            .cloned()
            .ok_or(ServiceError::NotFound)
    }

    fn broadcast_table_upsert(&self, info: &TerminalSessionInfo) {
        let _ = self.inner.table_tx.send(TerminalSessionsTableEvent::Patch {
            removes: Vec::new(),
            upserts: vec![info.clone()],
        });
    }

    fn broadcast_table_remove(&self, terminal_session_id: &str) {
        let _ = self.inner.table_tx.send(TerminalSessionsTableEvent::Patch {
            removes: vec![TerminalSessionKey {
                terminal_session_id: terminal_session_id.to_string(),
            }],
            upserts: Vec::new(),
        });
    }
}

pub struct AttachedTerminal {
    pub terminal_session_id: String,
    pub attach_id: String,
    pub primary_attach_id: Option<String>,
    pub session: TerminalSessionInfo,
    pub replay: Vec<TerminalEvent>,
    pub receiver: broadcast::Receiver<TerminalEvent>,
    pub screen_snapshots: bool,
    pub control_result: Option<TerminalAttachControlResult>,
}

fn acquire_control(session: &mut TerminalSession, attach_id: &str, cols: u64, rows: u64) -> Result<TakeTerminalControlRes, ServiceError> {
    let previous_primary = session.info.primary_attach_id.clone();
    let previous_size = (session.info.cols, session.info.rows);
    // The only fallible operation precedes all authority, parser and epoch changes.
    session.host.resize(cols, rows)?;
    session.info.primary_attach_id = Some(attach_id.into());
    session.info.cols = cols;
    session.info.rows = rows;
    if previous_size != (cols, rows) {
        if TerminalScreen::fits(cols, rows) {
            if let Some(screen) = &mut session.screen {
                screen.parser.screen_mut().set_size(rows as u16, cols as u16);
            }
        } else {
            session.screen = None;
        }
    }
    if previous_primary.as_deref() != Some(attach_id) {
        session.input_epoch = session.input_epoch.wrapping_add(1);
        let _ = session.output_tx.send(TerminalEvent::ControlChanged { primary_attach_id: attach_id.into() });
    }
    if previous_size != (cols, rows) {
        let _ = session.output_tx.send(TerminalEvent::PseudoTerminalResized { cols, rows });
    }
    Ok(TakeTerminalControlRes { primary_attach_id: attach_id.into() })
}

pub(crate) fn attach_control_error(error: ServiceError) -> TakeTerminalControlError {
    let message = error.to_string();
    match error {
        ServiceError::PermissionDenied => TakeTerminalControlError::PermissionDenied { message },
        ServiceError::NotFound => TakeTerminalControlError::NotFound { message },
        ServiceError::OperationFailed(cause) if cause.contains("attach not found") => {
            TakeTerminalControlError::AttachNotFound { message }
        }
        ServiceError::OperationFailed(cause) if cause.contains("terminal size is invalid") => {
            TakeTerminalControlError::InvalidSize { message }
        }
        _ => TakeTerminalControlError::Failed { message },
    }
}

fn spawn_host_event_reader(
    manager: TerminalManager,
    terminal_session_id: String,
    events: mpsc::Receiver<HostedTerminalEvent>,
) {
    thread::spawn(move || {
        while let Ok(event) = events.recv() {
            match event {
                HostedTerminalEvent::Output(bytes) => {
                    if !manager.record_output(&terminal_session_id, bytes) {
                        break;
                    }
                }
                HostedTerminalEvent::Exited { code, signal } => {
                    manager.mark_exited(&terminal_session_id, code, signal);
                    break;
                }
                HostedTerminalEvent::Closed { message } => {
                    manager.mark_host_closed(&terminal_session_id, message);
                    break;
                }
            }
        }
    });
}

fn replay_events(
    session: &TerminalSession,
    after_seq: Option<u64>,
    screen_snapshots: bool,
) -> Vec<TerminalEvent> {
    let first_seq = session
        .output_buffer
        .front()
        .map_or(session.info.latest_output_seq.saturating_add(1), |record| {
            record.seq
        });
    let gap = after_seq.is_some_and(|seq| seq.saturating_add(1) < first_seq);
    if screen_snapshots && (after_seq.is_none() || gap) && session.info.latest_output_seq != 0 {
        if let Some(snapshot) = session
            .screen
            .as_ref()
            .and_then(|screen| screen.snapshot(session.info.latest_output_seq))
        {
            return vec![snapshot];
        }
    }
    let mut events = Vec::new();
    if gap || (screen_snapshots && after_seq.is_none() && first_seq > 1) {
        events.push(TerminalEvent::HistoryGap {
            next_seq: first_seq,
            reconnect: None,
        });
    }
    events.extend(
        session
            .output_buffer
            .iter()
            .filter(|record| after_seq.map_or(true, |seq| record.seq > seq))
            .map(|record| TerminalEvent::OutputChunk {
                seq: record.seq,
                bytes: record.bytes.clone(),
            }),
    );
    events
}

fn validate_attach_owner(
    session: &TerminalSession,
    attach_id: &str,
    rpc_session_id: u64,
) -> Result<(), ServiceError> {
    match session.attach_owners.get(attach_id) {
        Some(owner) if *owner == rpc_session_id => Ok(()),
        Some(_) => Err(ServiceError::PermissionDenied),
        None => Err(ServiceError::OperationFailed(
            "attach not found".to_string(),
        )),
    }
}

fn validate_size(cols: u64, rows: u64) -> Result<(), ServiceError> {
    if cols == 0 || rows == 0 || cols > u64::from(u16::MAX) || rows > u64::from(u16::MAX) {
        return Err(ServiceError::OperationFailed(
            "terminal size is invalid".to_string(),
        ));
    }
    Ok(())
}

fn resolve_launch(launch: &TerminalLaunchSpec) -> Result<LaunchCommand, ServiceError> {
    if launch.command.trim().is_empty() {
        return Err(ServiceError::OperationFailed(
            "terminal command is empty".to_string(),
        ));
    }
    Ok(LaunchCommand {
        command: launch.command.clone(),
        args: launch.args.clone(),
        cwd: None,
        env: Vec::new(),
    })
}

impl TerminalBackend for LocalTerminalBackend {
    fn available_shells(&self) -> Result<Vec<AvailableShellInfo>, ServiceError> {
        Ok(discover_available_shells())
    }

    fn spawn(&self, request: &CreateTerminalSessionReq) -> Result<HostedTerminal, ServiceError> {
        validate_size(request.cols, request.rows)?;
        let launch = resolve_launch(&request.launch)?;
        let spawn_launch = terminal_spawn_launch(&launch, &self.shell_integration_dir);
        let mut command = CommandBuilder::new(&spawn_launch.command);
        command.args(&spawn_launch.args);
        for (key, value) in &spawn_launch.env {
            command.env(key, value);
        }
        let initial_cwd = request
            .cwd
            .clone()
            .or_else(|| spawn_launch.cwd.clone())
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .map(|path| path.to_string_lossy().into_owned())
            });
        if let Some(cwd) = initial_cwd.as_deref() {
            command.cwd(PathBuf::from(cwd));
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: request.rows as u16,
                cols: request.cols as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(operation_failed)?;
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(operation_failed)?;
        let child_killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().map_err(operation_failed)?;
        let writer = pair.master.take_writer().map_err(operation_failed)?;
        #[cfg(windows)]
        let writer = Arc::new(Mutex::new(writer));
        #[cfg(windows)]
        let cursor_writer = writer.clone();
        let (event_tx, events) = mpsc::channel();
        let output_tx = event_tx.clone();
        thread::spawn(move || {
            #[cfg(windows)]
            {
                let result = initialize_conpty_cursor(&mut reader, || {
                    let mut writer = cursor_writer
                        .lock()
                        .map_err(|_| std::io::Error::other("terminal writer lock poisoned"))?;
                    writer.write_all(b"\x1b[1;1R")?;
                    writer.flush()
                });
                drop(cursor_writer);
                match result {
                    Ok(prefix) if !prefix.is_empty() => {
                        if output_tx.send(HostedTerminalEvent::Output(prefix)).is_err() {
                            return;
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        let _ = output_tx.send(HostedTerminalEvent::Closed {
                            message: format!("terminal cursor initialization failed: {err}"),
                        });
                        return;
                    }
                }
            }
            let mut buffer = [0_u8; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        if output_tx
                            .send(HostedTerminalEvent::Output(buffer[..count].to_vec()))
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(err) => {
                        let _ = output_tx.send(HostedTerminalEvent::Closed {
                            message: format!("terminal output reader failed: {err}"),
                        });
                        break;
                    }
                }
            }
        });
        thread::spawn(move || match child.wait() {
            Ok(status) => {
                let _ = event_tx.send(HostedTerminalEvent::Exited {
                    code: Some(i64::from(status.exit_code())),
                    signal: status.signal().map(ToString::to_string),
                });
            }
            Err(err) => {
                let _ = event_tx.send(HostedTerminalEvent::Closed {
                    message: format!("failed to wait for terminal child: {err}"),
                });
            }
        });

        Ok(HostedTerminal {
            initial_cwd,
            control: Box::new(LocalHostedTerminalControl {
                master: pair.master,
                writer,
                child_killer: Some(child_killer),
            }),
            events,
        })
    }
}

/// portable-pty creates ConPTY with INHERIT_CURSOR. Its first output is a
/// cursor-position request, which must be answered before the console can
/// start or resize. A new PTY has no parent viewport, so start at row 1,
/// column 1 without depending on a remote viewer (or its replay mode).
#[cfg(windows)]
fn initialize_conpty_cursor(
    reader: &mut impl Read,
    reply: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<Vec<u8>> {
    const QUERY: &[u8] = b"\x1b[6n";
    let mut prefix = Vec::with_capacity(QUERY.len());
    for expected in QUERY {
        let mut byte = [0];
        loop {
            match reader.read(&mut byte) {
                Ok(0) => return Ok(prefix),
                Ok(_) => break,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            }
        }
        prefix.push(byte[0]);
        if byte[0] != *expected {
            // Preserve the entire prefix on hosts that do not issue a query.
            // Do not intercept any later query sent by the shell/application.
            return Ok(prefix);
        }
    }
    reply()?;
    Ok(Vec::new())
}

impl HostedTerminalControl for LocalHostedTerminalControl {
    fn write_input(&mut self, bytes: &[u8]) -> Result<(), ServiceError> {
        #[cfg(windows)]
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| operation_failed("terminal writer lock poisoned"))?;
        #[cfg(not(windows))]
        let writer = &mut self.writer;
        writer.write_all(bytes).map_err(operation_failed)?;
        writer.flush().map_err(operation_failed)
    }

    fn resize(&mut self, cols: u64, rows: u64) -> Result<(), ServiceError> {
        validate_size(cols, rows)?;
        self.master
            .resize(PtySize {
                rows: rows as u16,
                cols: cols as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(operation_failed)
    }

    fn close(&mut self) -> Result<(), ServiceError> {
        let Some(mut child_killer) = self.child_killer.take() else {
            return Ok(());
        };
        child_killer.kill().map_err(operation_failed)
    }
}

impl Drop for LocalHostedTerminalControl {
    fn drop(&mut self) {
        if let Some(mut child_killer) = self.child_killer.take() {
            let _ = child_killer.kill();
        }
    }
}

fn terminal_spawn_launch(launch: &LaunchCommand, shell_integration_dir: &Path) -> LaunchCommand {
    let integrated = shell_integration::integrate_shell_launch(
        shell_integration_dir,
        &launch.command,
        &launch.args,
    );
    let launch = LaunchCommand {
        command: integrated.command,
        args: integrated.args,
        cwd: launch.cwd.clone(),
        env: integrated.env,
    };

    #[cfg(target_os = "macos")]
    if should_spawn_terminal_as_macos_console_user() {
        if let Some(user) = macos_console_user() {
            return macos_console_user_launch(&launch, &user);
        }
    }

    launch
}

#[cfg(target_os = "macos")]
fn macos_console_user_launch(launch: &LaunchCommand, user: &MacosConsoleUser) -> LaunchCommand {
    let mut child_env = launch.env.clone();
    set_launch_env(&mut child_env, "TERM", "xterm-256color");
    set_launch_env(&mut child_env, "COLORTERM", "truecolor");
    set_launch_env(&mut child_env, "TERM_PROGRAM", "Rieul");
    if child_env.iter().any(|(key, _)| key == "RIEUL_USER_ZDOTDIR") {
        set_launch_env(&mut child_env, "RIEUL_USER_ZDOTDIR", &user.home);
    }

    let mut args = vec![
        "-flq".to_string(),
        user.name.clone(),
        "/usr/bin/env".to_string(),
        format!("HOME={}", user.home),
        format!("USER={}", user.name),
        format!("LOGNAME={}", user.name),
        format!("SHELL={}", user.shell),
    ];
    args.extend(
        child_env
            .iter()
            .map(|(key, value)| format!("{key}={value}")),
    );
    args.push(launch.command.clone());
    args.extend(launch.args.clone());

    LaunchCommand {
        command: "/usr/bin/login".to_string(),
        args,
        cwd: launch.cwd.clone().or_else(|| Some(user.home.clone())),
        env: Vec::new(),
    }
}

#[cfg(target_os = "macos")]
fn set_launch_env(env: &mut Vec<(String, String)>, key: &str, value: &str) {
    env.retain(|(candidate, _)| candidate != key);
    env.push((key.to_string(), value.to_string()));
}

#[cfg(target_os = "macos")]
fn should_spawn_terminal_as_macos_console_user() -> bool {
    current_effective_uid().as_deref() == Some("0")
}

#[cfg(target_os = "macos")]
fn current_effective_uid() -> Option<String> {
    trimmed_command_output("/usr/bin/id", &["-u"])
}

fn discover_available_shells() -> Vec<AvailableShellInfo> {
    let mut shells = Vec::new();
    #[cfg(windows)]
    discover_windows_shells(&mut shells);
    #[cfg(not(windows))]
    discover_unix_shells(&mut shells);
    dedupe_shells(shells)
}

#[cfg(windows)]
fn discover_windows_shells(shells: &mut Vec<AvailableShellInfo>) {
    if let Some(shell) = discover_windows_terminal_default_shell() {
        shells.push(shell);
    }
    if let Some(path) = find_on_path("pwsh.exe") {
        shells.push(shell_info(
            "pwsh",
            "PowerShell 7",
            path,
            Vec::new(),
            shells.is_empty(),
        ));
    }
    if let Some(path) = find_on_path("powershell.exe") {
        shells.push(shell_info(
            "windows-powershell",
            "Windows PowerShell",
            path,
            Vec::new(),
            shells.is_empty(),
        ));
    }
    let cmd = std::env::var("COMSPEC")
        .ok()
        .or_else(|| find_on_path("cmd.exe"))
        .unwrap_or_else(|| "cmd.exe".to_string());
    shells.push(shell_info(
        "cmd",
        "Command Prompt",
        cmd,
        Vec::new(),
        shells.is_empty(),
    ));
    let git_bash = find_git_bash_command();
    if let Some(path) = find_on_path("bash.exe").filter(|path| !is_git_bash_command(path)) {
        shells.push(shell_info("bash", "Bash", path, Vec::new(), false));
    }
    if let Some(command) = git_bash {
        shells.push(shell_info(
            "git-bash",
            "Git Bash",
            command,
            vec!["--login".to_string(), "-i".to_string()],
            false,
        ));
    }
}

#[cfg(windows)]
fn discover_windows_terminal_default_shell() -> Option<AvailableShellInfo> {
    windows_terminal_settings_paths()
        .into_iter()
        .find_map(|path| read_windows_terminal_default_shell(&path))
}

#[cfg(windows)]
fn windows_terminal_settings_paths() -> Vec<PathBuf> {
    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return Vec::new();
    };
    let local_app_data = PathBuf::from(local_app_data);
    vec![
        local_app_data
            .join("Packages")
            .join("Microsoft.WindowsTerminal_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
        local_app_data
            .join("Packages")
            .join("Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
        local_app_data
            .join("Packages")
            .join("Microsoft.WindowsTerminalCanary_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
        local_app_data
            .join("Microsoft")
            .join("Windows Terminal")
            .join("settings.json"),
    ]
}

#[cfg(windows)]
fn read_windows_terminal_default_shell(path: &Path) -> Option<AvailableShellInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    let value = jsonc_parser::parse_to_value(&text, &Default::default())
        .ok()
        .flatten()?;
    let jsonc_parser::JsonValue::Object(root) = value else {
        return None;
    };
    let default_profile = normalize_windows_terminal_guid(root.get_string("defaultProfile")?);
    let profiles = root.get_object("profiles")?;
    let profile_list = profiles.get_array("list")?;

    for profile_value in profile_list.iter() {
        let jsonc_parser::JsonValue::Object(profile) = profile_value else {
            continue;
        };
        let Some(guid) = profile.get_string("guid") else {
            continue;
        };
        if normalize_windows_terminal_guid(guid) != default_profile {
            continue;
        }

        let name = profile.get_string("name").map(|name| name.trim());
        if let Some(command_line) = profile.get_string("commandline") {
            let command_line = command_line.trim();
            if !command_line.is_empty() {
                return windows_terminal_profile_shell_info(name, command_line);
            }
        }
        if let Some(source) = profile.get_string("source") {
            return windows_terminal_source_shell_info(name, source.trim());
        }
        return None;
    }

    None
}

#[cfg(windows)]
fn windows_terminal_source_shell_info(
    profile_name: Option<&str>,
    source: &str,
) -> Option<AvailableShellInfo> {
    match source {
        "Git" => {
            let command = find_git_bash_command()?;
            let name = profile_name
                .filter(|name| !name.is_empty())
                .unwrap_or("Git Bash");
            Some(shell_info(
                "git-bash",
                name,
                command,
                vec!["--login".to_string(), "-i".to_string()],
                true,
            ))
        }
        _ => None,
    }
}

#[cfg(windows)]
fn find_git_bash_command() -> Option<String> {
    git_bash_candidate_paths()
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn git_bash_candidate_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        push_git_bash_candidate_paths(&mut paths, PathBuf::from(program_files).join("Git"));
    }
    if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
        push_git_bash_candidate_paths(&mut paths, PathBuf::from(program_files_x86).join("Git"));
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        push_git_bash_candidate_paths(
            &mut paths,
            PathBuf::from(local_app_data).join("Programs").join("Git"),
        );
    }
    paths
}

#[cfg(windows)]
fn push_git_bash_candidate_paths(paths: &mut Vec<PathBuf>, git_root: PathBuf) {
    paths.push(git_root.join("bin").join("bash.exe"));
    paths.push(git_root.join("usr").join("bin").join("bash.exe"));
}

#[cfg(windows)]
fn windows_terminal_profile_shell_info(
    profile_name: Option<&str>,
    command_line: &str,
) -> Option<AvailableShellInfo> {
    let mut args = split_windows_command_line(command_line)
        .into_iter()
        .map(|arg| expand_windows_env_vars(&arg))
        .collect::<Vec<_>>();
    if args.is_empty() {
        return None;
    }
    let command = args.remove(0);
    let name = profile_name
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .or_else(|| command_file_name(&command))
        .unwrap_or_else(|| "Windows Terminal default".to_string());
    let shell_id = windows_terminal_shell_id(&command);
    Some(shell_info(&shell_id, &name, command, args, true))
}

#[cfg(windows)]
fn normalize_windows_terminal_guid(guid: &str) -> String {
    guid.trim()
        .trim_start_matches('{')
        .trim_end_matches('}')
        .to_ascii_lowercase()
}

#[cfg(windows)]
fn windows_terminal_shell_id(command: &str) -> String {
    let Some(file_name) = command_file_name(command) else {
        return "windows-terminal-default".to_string();
    };
    match file_name.to_ascii_lowercase().as_str() {
        "pwsh.exe" => "pwsh".to_string(),
        "powershell.exe" => "windows-powershell".to_string(),
        "cmd.exe" => "cmd".to_string(),
        "bash.exe" if is_git_bash_command(command) => "git-bash".to_string(),
        "bash.exe" => "bash".to_string(),
        _ => "windows-terminal-default".to_string(),
    }
}

#[cfg(windows)]
fn is_git_bash_command(command: &str) -> bool {
    git_bash_candidate_paths()
        .iter()
        .any(|candidate| same_windows_command(command, &candidate.to_string_lossy()))
}

#[cfg(windows)]
fn same_windows_command(left: &str, right: &str) -> bool {
    normalize_windows_command_path(left) == normalize_windows_command_path(right)
}

#[cfg(windows)]
fn normalize_windows_command_path(command: &str) -> String {
    command
        .trim()
        .trim_matches('"')
        .trim_start_matches(r"\\?\")
        .replace('/', r"\")
        .to_ascii_lowercase()
}

#[cfg(windows)]
fn command_file_name(command: &str) -> Option<String> {
    PathBuf::from(command)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
}

#[cfg(windows)]
fn expand_windows_env_vars(text: &str) -> String {
    let mut output = String::new();
    let mut rest = text;

    while let Some(start) = rest.find('%') {
        output.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        let Some(end) = after_start.find('%') else {
            output.push_str(&rest[start..]);
            return output;
        };
        let name = &after_start[..end];
        if name.is_empty() {
            output.push_str("%%");
        } else if let Ok(value) = std::env::var(name) {
            output.push_str(&value);
        } else {
            output.push('%');
            output.push_str(name);
            output.push('%');
        }
        rest = &after_start[end + 1..];
    }

    output.push_str(rest);
    output
}

#[cfg(windows)]
fn split_windows_command_line(command_line: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in command_line.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ch if ch.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }

    if !current.is_empty() {
        args.push(current);
    }

    args
}

#[cfg(not(windows))]
fn discover_unix_shells(shells: &mut Vec<AvailableShellInfo>) {
    let default_shell = default_unix_shell();
    let mut paths = Vec::new();
    if let Ok(text) = std::fs::read_to_string("/etc/shells") {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            paths.push(line.to_string());
        }
    }
    if let Some(shell) = &default_shell {
        paths.insert(0, shell.clone());
    }
    for path in paths {
        let name = PathBuf::from(&path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(path.as_str())
            .to_string();
        let id = format!("path:{path}");
        #[cfg(target_os = "macos")]
        let args = vec!["-l".to_string()];
        #[cfg(not(target_os = "macos"))]
        let args = Vec::new();
        shells.push(shell_info(
            &id,
            &name,
            path.clone(),
            args,
            default_shell.as_deref() == Some(path.as_str()) || shells.is_empty(),
        ));
    }
}

#[cfg(not(windows))]
fn default_unix_shell() -> Option<String> {
    #[cfg(target_os = "macos")]
    if let Some(shell) = macos_console_user_shell() {
        return Some(shell);
    }

    std::env::var("SHELL")
        .ok()
        .map(|shell| shell.trim().to_string())
        .filter(|shell| !shell.is_empty())
}

#[cfg(target_os = "macos")]
fn macos_console_user_shell() -> Option<String> {
    macos_console_user().map(|user| user.shell)
}

#[cfg(target_os = "macos")]
fn macos_console_user() -> Option<MacosConsoleUser> {
    let name = macos_console_user_name()?;
    let output = std::process::Command::new("/usr/bin/dscl")
        .args([
            ".",
            "-read",
            &format!("/Users/{name}"),
            "NFSHomeDirectory",
            "UserShell",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_dscl_console_user(&name, &String::from_utf8(output.stdout).ok()?)
}

#[cfg(target_os = "macos")]
fn macos_console_user_name() -> Option<String> {
    trimmed_command_output("/usr/bin/stat", &["-f", "%Su", "/dev/console"])
        .filter(|user| user != "root")
}

#[cfg(target_os = "macos")]
fn parse_dscl_console_user(name: &str, output: &str) -> Option<MacosConsoleUser> {
    let home = parse_dscl_attribute(output, "NFSHomeDirectory")?;
    let shell = parse_dscl_attribute(output, "UserShell")?;
    Some(MacosConsoleUser {
        name: name.to_string(),
        home,
        shell,
    })
}

#[cfg(target_os = "macos")]
fn parse_dscl_attribute(output: &str, attribute: &str) -> Option<String> {
    output
        .lines()
        .find_map(|line| line.trim().strip_prefix(&format!("{attribute}:")))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

#[cfg(target_os = "macos")]
fn trimmed_command_output(command: &str, args: &[&str]) -> Option<String> {
    let output = std::process::Command::new(command)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn shell_info(
    shell_id: &str,
    name: &str,
    command: String,
    args: Vec<String>,
    is_default: bool,
) -> AvailableShellInfo {
    AvailableShellInfo {
        shell_id: shell_id.to_string(),
        name: name.to_string(),
        command,
        args,
        is_default,
    }
}

fn dedupe_shells(shells: Vec<AvailableShellInfo>) -> Vec<AvailableShellInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut output = Vec::new();
    let mut has_default = false;
    for mut shell in shells {
        let key = shell.shell_id.clone();
        if !seen.insert(key) {
            continue;
        }
        if shell.is_default {
            if has_default {
                shell.is_default = false;
            } else {
                has_default = true;
            }
        }
        output.push(shell);
    }
    if !has_default {
        if let Some(shell) = output.first_mut() {
            shell.is_default = true;
        }
    }
    output
}

#[cfg(windows)]
fn find_on_path(binary: &str) -> Option<String> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .map(|path| path.join(binary))
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

fn current_unix_ms() -> u64 {
    let Ok(duration) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return 0;
    };
    let millis = duration.as_millis();
    if millis > u128::from(MAX_U53) {
        MAX_U53
    } else {
        millis as u64
    }
}

fn operation_failed(err: impl std::fmt::Display) -> ServiceError {
    ServiceError::OperationFailed(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::{parse_osc_metadata, TerminalMetadata};

    #[test]
    fn snapshot_round_trips_display_and_omits_osc_side_effects() {
        use super::{TerminalEvent, TerminalScreen};
        let mut model = TerminalScreen::new(80, 24).unwrap();
        assert!(model.process(b"first\r\n\x1b[31mred\x1b]52;c;YWJj\x07\x1b[?2004h"));
        let TerminalEvent::ScreenSnapshot {
            base_seq,
            cols,
            rows,
            bytes,
        } = model.snapshot(12).unwrap()
        else {
            panic!("expected snapshot");
        };
        assert_eq!((base_seq, cols, rows), (12, 80, 24));
        assert!(!bytes.windows(2).any(|pair| pair == b"\x1b]"));
        assert!(!bytes.contains(&7));
        let mut restored = vt100::Parser::new(24, 80, 0);
        restored.process(&bytes);
        assert_eq!(
            restored.screen().contents(),
            model.parser.screen().contents()
        );
        assert_eq!(
            restored.screen().cursor_position(),
            model.parser.screen().cursor_position()
        );
        assert_eq!(
            restored.screen().cell(1, 0),
            model.parser.screen().cell(1, 0)
        );
        assert!(restored.screen().bracketed_paste());
    }

    #[test]
    fn snapshot_waits_for_complete_ansi_utf8_and_normal_screen() {
        use super::TerminalScreen;
        let mut model = TerminalScreen::new(80, 24).unwrap();
        assert!(model.process(b"\x1b["));
        assert!(model.snapshot(1).is_none());
        assert!(model.process(b"31m"));
        assert!(model.process(&"한".as_bytes()[..2]));
        assert!(model.snapshot(2).is_none());
        assert!(model.process(&"한".as_bytes()[2..]));
        assert!(model.snapshot(3).is_some());
        assert!(model.process(b"\x1b[?1049h"));
        assert!(model.snapshot(4).is_none());
        assert!(model.process(b"\x1b[?1049l"));
        assert!(model.snapshot(5).is_some());
        assert!(TerminalScreen::new(1000, 1000).is_none());
    }

    #[test]
    fn control_reacquisition_does_not_reauthorize_old_input_stream() {
        use super::*;

        struct Backend;
        impl TerminalBackend for Backend {
            fn available_shells(&self) -> Result<Vec<AvailableShellInfo>, ServiceError> {
                Ok(vec![])
            }
            fn spawn(&self, _: &CreateTerminalSessionReq) -> Result<HostedTerminal, ServiceError> {
                let (_, events) = mpsc::channel();
                Ok(HostedTerminal {
                    initial_cwd: None,
                    control: Box::new(Control),
                    events,
                })
            }
        }

        struct Control;
        impl HostedTerminalControl for Control {
            fn write_input(&mut self, _: &[u8]) -> Result<(), ServiceError> {
                Ok(())
            }
            fn resize(&mut self, _: u64, _: u64) -> Result<(), ServiceError> {
                Ok(())
            }
            fn close(&mut self) -> Result<(), ServiceError> {
                Ok(())
            }
        }

        let manager = TerminalManager::with_backend(Arc::new(Backend));
        let info = manager
            .create_session(
                CreateTerminalSessionReq {
                    cols: 80,
                    rows: 24,
                    cwd: None,
                    launch: TerminalLaunchSpec {
                        command: "shell".into(),
                        args: vec![],
                    },
                    title: None,
                },
                "client".into(),
            )
            .unwrap();
        let id = info.terminal_session_id;
        let attach = |owner| {
            manager
                .attach(
                    AttachTerminalSessionReq {
                        terminal_session_id: id.clone(),
                        after_seq: None,
                        viewport_cols: 80,
                        viewport_rows: 24,
                        screen_snapshots: None,
                        request_control: None,
                    },
                    owner,
                )
                .unwrap()
                .attach_id
        };
        let take = |attach_id: &str, owner| {
            manager
                .take_control(
                    TakeTerminalControlReq {
                        terminal_session_id: id.clone(),
                        attach_id: attach_id.into(),
                        viewport_cols: 80,
                        viewport_rows: 24,
                    },
                    owner,
                )
                .unwrap()
        };
        let a = attach(1);
        let b = attach(2);
        take(&a, 1);
        let epoch = manager.begin_input(&id, &a, 1).unwrap();
        assert!(manager.write_input(&id, &a, b"a", 1, epoch).is_ok());
        take(&b, 2);
        take(&a, 1);
        assert!(manager.write_input(&id, &a, b"b", 1, epoch).is_err());
        let new_epoch = manager.begin_input(&id, &a, 1).unwrap();
        assert!(manager.write_input(&id, &a, b"c", 1, new_epoch).is_ok());
    }

    #[cfg(windows)]
    use super::{
        discover_available_shells, find_git_bash_command, is_git_bash_command,
        same_windows_command, windows_terminal_shell_id, HostedTerminalEvent, LocalTerminalBackend,
        TerminalBackend,
    };
    #[cfg(windows)]
    use crate::terminal::{CreateTerminalSessionReq, TerminalLaunchSpec};
    #[cfg(windows)]
    use std::time::Duration;

    #[cfg(target_os = "macos")]
    use super::{
        discover_available_shells, macos_console_user_launch, parse_dscl_console_user,
        LaunchCommand, MacosConsoleUser,
    };

    #[test]
    fn parses_osc633_cwd_property() {
        assert_eq!(
            parse_osc_metadata("633;P;Cwd=C:\\\\Users\\\\user\\\\repo"),
            Some(TerminalMetadata::Cwd("C:\\Users\\user\\repo".to_string()))
        );
    }

    #[test]
    fn parses_osc633_escaped_cwd_property() {
        assert_eq!(
            parse_osc_metadata("633;P;Cwd=/tmp/has\\x3bsemi"),
            Some(TerminalMetadata::Cwd("/tmp/has;semi".to_string()))
        );
    }

    #[cfg(windows)]
    #[test]
    fn conpty_startup_consumes_only_a_complete_leading_cursor_query() {
        for (output, remaining, answered) in [
            (&b"\x1b[6nPS> "[..], &b"PS> "[..], true),
            (&b"\x1b[5n\x1b[6n"[..], &b"\x1b[5n\x1b[6n"[..], false),
            (&b"\x1b[6"[..], &b"\x1b[6"[..], false),
            (&b"PS> \x1b[6n"[..], &b"PS> \x1b[6n"[..], false),
        ] {
            let mut reader = output;
            let mut called = false;
            let mut bytes = super::initialize_conpty_cursor(&mut reader, || {
                called = true;
                Ok(())
            })
            .unwrap();
            bytes.extend_from_slice(reader);
            assert_eq!(called, answered);
            assert_eq!(bytes, remaining);
        }
    }

    #[cfg(windows)]
    #[test]
    fn local_terminal_backend_reports_output_and_exit() {
        let backend = LocalTerminalBackend::new(std::env::temp_dir().join("rieul-terminal-test"));
        let mut hosted = backend
            .spawn(&CreateTerminalSessionReq {
                cols: 80,
                rows: 24,
                cwd: None,
                launch: TerminalLaunchSpec {
                    command: "powershell.exe".to_string(),
                    args: vec!["-NoLogo".to_string(), "-NoProfile".to_string()],
                },
                title: None,
            })
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut output = Vec::new();
        let mut sent_command = false;
        loop {
            match hosted
                .events
                .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
                .expect("ConPTY starts without a viewer answering its initial cursor request")
            {
                HostedTerminalEvent::Output(bytes) => {
                    output.extend(bytes);
                    if !sent_command && output.windows(3).any(|window| window == b"PS ") {
                        hosted.control.write_input(b"whoami\r\nexit\r\n").unwrap();
                        sent_command = true;
                    }
                }
                HostedTerminalEvent::Exited { .. } => break,
                HostedTerminalEvent::Closed { message } => panic!("terminal closed: {message}"),
            }
        }
        assert!(sent_command, "PowerShell must reach its interactive prompt");
    }

    #[cfg(windows)]
    #[test]
    fn standard_git_bash_install_is_discoverable() {
        let Some(command) = find_git_bash_command() else {
            return;
        };
        let shells = discover_available_shells();
        let git_bash = shells
            .iter()
            .find(|shell| shell.shell_id == "git-bash")
            .expect("Git Bash shell option");
        assert_eq!(git_bash.command, command);
        assert_eq!(git_bash.args, ["--login", "-i"]);
        assert_eq!(windows_terminal_shell_id(&command), "git-bash");
    }

    #[cfg(windows)]
    #[test]
    fn windows_shell_paths_match_case_and_separator_insensitively() {
        assert!(same_windows_command(
            r"C:\Program Files\Git\bin\bash.exe",
            r"c:/program files/git/bin/BASH.EXE"
        ));
        assert!(same_windows_command(
            r"\\?\C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files\Git\bin\bash.exe"
        ));
        assert!(is_git_bash_command(
            r"C:\Program Files\Git\usr\bin\bash.exe"
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn parses_macos_console_user_from_dscl_output() {
        assert_eq!(
            parse_dscl_console_user("me", "NFSHomeDirectory: /Users/me\nUserShell: /bin/zsh\n")
                .map(|user| (user.name, user.home, user.shell)),
            Some((
                "me".to_string(),
                "/Users/me".to_string(),
                "/bin/zsh".to_string()
            ))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_console_user_uses_login_without_a_nested_sudo_pty() {
        let launch = LaunchCommand {
            command: "/bin/zsh".to_string(),
            args: vec!["-l".to_string()],
            cwd: None,
            env: vec![
                ("ZDOTDIR".to_string(), "/tmp/rieul-zdotdir".to_string()),
                ("RIEUL_USER_ZDOTDIR".to_string(), "/var/root".to_string()),
            ],
        };
        let user = MacosConsoleUser {
            name: "me".to_string(),
            home: "/Users/me".to_string(),
            shell: "/bin/zsh".to_string(),
        };

        let wrapped = macos_console_user_launch(&launch, &user);

        assert_eq!(wrapped.command, "/usr/bin/login");
        assert_eq!(wrapped.cwd.as_deref(), Some("/Users/me"));
        assert!(wrapped.env.is_empty());
        assert!(wrapped.args.starts_with(&[
            "-flq".to_string(),
            "me".to_string(),
            "/usr/bin/env".to_string(),
        ]));
        assert!(wrapped
            .args
            .contains(&"RIEUL_USER_ZDOTDIR=/Users/me".to_string()));
        assert!(wrapped.args.contains(&"TERM=xterm-256color".to_string()));
        assert!(wrapped.args.contains(&"COLORTERM=truecolor".to_string()));
        assert!(wrapped
            .args
            .ends_with(&["/bin/zsh".to_string(), "-l".to_string()]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_shells_start_as_login_shells() {
        let shells = discover_available_shells();
        assert!(!shells.is_empty());
        assert!(shells.iter().all(|shell| shell.args == ["-l"]));
    }
}

#[cfg(test)]
mod control_tests;
