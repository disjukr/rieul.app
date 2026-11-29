//! Windows callbacks only queue events. UI work occurs after returning to GPUI.
use anyhow::{Result, ensure};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use rieul_windows_close_guard::{
    rieul_install_close_guard, rieul_take_close_requests, rieul_uninstall_close_guard,
};
use std::{
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    System::LibraryLoader::GetModuleHandleW,
    UI::{Shell::*, WindowsAndMessaging::*},
};
static EVENTS: AtomicU32 = AtomicU32::new(0);
static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
const TRAY_CALLBACK: u32 = WM_APP + 1;
const TRAY_ICON_ID: u32 = 1;
const NIN_KEYSELECT: u32 = NIN_SELECT | NINF_KEY;
const TASKBAR_CHANGED: u32 = 16;
const TRAY_MENU: u32 = 32;
const TRAY_RETRY: Duration = Duration::from_secs(1);
const TRAY_CHECK: Duration = Duration::from_secs(5);
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}
fn text<const N: usize>(target: &mut [u16; N], value: &str) {
    for (slot, value) in target.iter_mut().take(N - 1).zip(value.encode_utf16()) {
        *slot = value;
    }
}
unsafe extern "system" fn tray_proc(hwnd: HWND, message: u32, w: usize, l: isize) -> isize {
    let event = if message == TASKBAR_CREATED.load(Ordering::Relaxed) {
        TASKBAR_CHANGED
    } else if message == TRAY_CALLBACK {
        match l as u32 & 0xffff {
            WM_LBUTTONUP | WM_LBUTTONDBLCLK | NIN_SELECT | NIN_KEYSELECT | NIN_BALLOONUSERCLICK => {
                2
            }
            WM_CONTEXTMENU => TRAY_MENU,
            // Legacy callbacks have no icon ID packed into the high word.
            WM_RBUTTONUP if (l as u32) >> 16 == 0 => TRAY_MENU,
            _ => 0,
        }
    } else {
        return unsafe { DefWindowProcW(hwnd, message, w, l) };
    };
    EVENTS.fetch_or(event, Ordering::Release);
    0
}
pub struct Shell {
    window: HWND,
    tray: HWND,
    icon: HICON,
    class: Vec<u16>,
    instance: HINSTANCE,
    next_tray_check: Instant,
    updates: UpdateMenu,
}

#[derive(Default)]
struct UpdateMenu {
    label: &'static str,
    detail: Option<String>,
    restart_label: String,
    check: bool,
    install: bool,
    restart: bool,
}

impl Shell {
    pub fn updates(&mut self, model: &rieul_gui::updates::Updates) {
        self.updates = UpdateMenu {
            label: model.label(),
            detail: model.detail().map(str::to_owned),
            restart_label: model.restart_label(),
            check: model.can_check(),
            install: model.can_install(),
            restart: model.can_restart(),
        };
    }

    pub fn confirm_update(&self, title: &str, force: bool) -> bool {
        let body = if force {
            "Force installation will disconnect clients and may interrupt active terminals, commands, or agent work. Install the verified update now?"
        } else {
            "The daemon will disconnect clients when it is ready. Continue?"
        };
        unsafe {
            MessageBoxW(
                self.tray,
                wide(body).as_ptr(),
                wide(title).as_ptr(),
                MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
            ) == IDYES
        }
    }

    pub fn new(window: &gpui::Window, icon: &Path) -> Result<Self> {
        let handle = HasWindowHandle::window_handle(window)
            .map_err(|error| anyhow::anyhow!("get GPUI window handle: {error}"))?;
        let RawWindowHandle::Win32(handle) = handle.as_raw() else {
            anyhow::bail!("GPUI did not provide a Win32 window handle");
        };
        let window = handle.hwnd.get() as HWND;
        let icon_path: Vec<_> = icon.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            ensure!(
                rieul_install_close_guard(window) > 0,
                "close guard installation failed"
            );
            let mut shell = Self {
                window,
                tray: null_mut(),
                icon: null_mut(),
                class: wide(&format!("RieulGPUITray-{}", std::process::id())),
                instance: GetModuleHandleW(null()),
                next_tray_check: Instant::now(),
                updates: UpdateMenu::default(),
            };
            let mut class: WNDCLASSW = std::mem::zeroed();
            class.lpfnWndProc = Some(tray_proc);
            class.hInstance = shell.instance;
            class.lpszClassName = shell.class.as_ptr();
            let taskbar_created = RegisterWindowMessageW(wide("TaskbarCreated").as_ptr());
            ensure!(taskbar_created != 0, "RegisterWindowMessageW failed");
            TASKBAR_CREATED.store(taskbar_created, Ordering::Relaxed);
            EVENTS.store(0, Ordering::Release);
            ensure!(
                RegisterClassW(&class) != 0,
                "RegisterClassW failed: {}",
                std::io::Error::last_os_error()
            );
            shell.tray = CreateWindowExW(
                0,
                shell.class.as_ptr(),
                wide("Rieul tray").as_ptr(),
                0,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                shell.instance,
                null(),
            );
            ensure!(!shell.tray.is_null(), "CreateWindowExW failed");
            shell.icon = LoadImageW(
                null_mut(),
                icon_path.as_ptr(),
                IMAGE_ICON,
                32,
                32,
                LR_LOADFROMFILE,
            ) as HICON;
            ensure!(!shell.icon.is_null(), "LoadImageW failed");
            SendMessageW(
                shell.window,
                WM_SETICON,
                ICON_BIG as usize,
                shell.icon as isize,
            );
            SendMessageW(
                shell.window,
                WM_SETICON,
                ICON_SMALL as usize,
                shell.icon as isize,
            );
            shell.refresh_tray();
            Ok(shell)
        }
    }
    fn data(&self) -> NOTIFYICONDATAW {
        let mut data: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        data.cbSize = std::mem::size_of_val(&data) as u32;
        data.hWnd = self.tray;
        data.uID = TRAY_ICON_ID;
        data
    }
    fn icon_data(&self) -> NOTIFYICONDATAW {
        let mut data = self.data();
        data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
        data.uCallbackMessage = TRAY_CALLBACK;
        data.hIcon = self.icon;
        text(&mut data.szTip, "Rieul");
        data
    }
    fn refresh_tray(&mut self) {
        let mut data = self.icon_data();
        // Explorer can be unavailable at logon or during a taskbar restart.
        // Keep the existing registration when it's still present.
        let registered = unsafe {
            if Shell_NotifyIconW(NIM_MODIFY, &data) != 0 {
                true
            } else if Shell_NotifyIconW(NIM_ADD, &data) != 0 {
                data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
                Shell_NotifyIconW(NIM_SETVERSION, &data);
                true
            } else {
                false
            }
        };
        self.next_tray_check = Instant::now() + if registered { TRAY_CHECK } else { TRAY_RETRY };
    }
    #[cfg(feature = "qa")]
    pub fn tray_registered(&self) -> bool {
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &self.icon_data()) != 0 }
    }
    #[cfg(feature = "qa")]
    pub fn remove_tray_icon(&self) -> bool {
        unsafe { Shell_NotifyIconW(NIM_DELETE, &self.data()) != 0 }
    }
    fn menu_position(&self) -> POINT {
        unsafe {
            let mut id: NOTIFYICONIDENTIFIER = std::mem::zeroed();
            id.cbSize = std::mem::size_of_val(&id) as u32;
            id.hWnd = self.tray;
            id.uID = TRAY_ICON_ID;
            let mut rect = RECT::default();
            if Shell_NotifyIconGetRect(&id, &mut rect) == 0 {
                POINT {
                    x: rect.left,
                    y: rect.top,
                }
            } else {
                let mut point = POINT::default();
                GetCursorPos(&mut point);
                point
            }
        }
    }
    pub fn visible(&self, visible: bool) {
        unsafe {
            if visible {
                let command = if IsIconic(self.window) != 0 {
                    SW_RESTORE
                } else {
                    SW_SHOW
                };
                ShowWindow(self.window, command);
                SetForegroundWindow(self.window);
            } else {
                ShowWindow(self.window, SW_HIDE);
            }
        }
    }
    pub fn is_visible(&self) -> bool {
        unsafe { IsWindowVisible(self.window) != 0 }
    }
    pub fn close(&self) {
        unsafe {
            PostMessageW(self.window, WM_CLOSE, 0, 0);
        }
    }
    pub fn events(&mut self) -> u32 {
        let mut events = EVENTS.swap(0, Ordering::AcqRel);
        if rieul_take_close_requests() != 0 {
            events |= 1;
        }
        if events & TASKBAR_CHANGED != 0 || Instant::now() >= self.next_tray_check {
            self.refresh_tray();
        }
        if events & TRAY_MENU != 0 {
            unsafe {
                let menu = CreatePopupMenu();
                if !menu.is_null() {
                    AppendMenuW(menu, MF_STRING, 1, wide("Daemon info").as_ptr());
                    AppendMenuW(menu, MF_SEPARATOR, 0, null());
                    AppendMenuW(
                        menu,
                        MF_STRING | MF_GRAYED,
                        0,
                        wide(if self.updates.label.is_empty() {
                            "Updates unavailable"
                        } else {
                            self.updates.label
                        })
                        .as_ptr(),
                    );
                    if let Some(detail) = &self.updates.detail {
                        let detail: String = detail
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(100)
                            .collect();
                        AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, wide(&detail).as_ptr());
                    }
                    for (id, label, enabled) in [
                        (64, "Check for Updates", self.updates.check),
                        (128, "Install Update…", self.updates.install),
                        (512, "Force Install Update…", self.updates.install),
                        (
                            256,
                            self.updates.restart_label.as_str(),
                            self.updates.restart,
                        ),
                    ] {
                        AppendMenuW(
                            menu,
                            MF_STRING | if enabled { 0 } else { MF_GRAYED },
                            id,
                            wide(label).as_ptr(),
                        );
                    }
                    AppendMenuW(menu, MF_SEPARATOR, 0, null());
                    AppendMenuW(menu, MF_STRING, 2, wide("Quit").as_ptr());
                    let point = self.menu_position();
                    SetForegroundWindow(self.tray);
                    let command = TrackPopupMenu(
                        menu,
                        TPM_RETURNCMD | TPM_RIGHTBUTTON,
                        point.x,
                        point.y,
                        0,
                        self.tray,
                        null(),
                    );
                    PostMessageW(self.tray, WM_NULL, 0, 0);
                    DestroyMenu(menu);
                    if command == 0 {
                        Shell_NotifyIconW(NIM_SETFOCUS, &self.data());
                    }
                    events |= match command {
                        1 => 4,
                        2 => 8,
                        64 | 128 | 256 | 512 => command as u32,
                        _ => 0,
                    };
                }
            }
        }
        events & !(TASKBAR_CHANGED | TRAY_MENU)
    }
    pub fn notify(&self, title: &str, body: &str) {
        let mut data = self.data();
        data.uFlags = NIF_INFO | NIF_REALTIME;
        data.dwInfoFlags = NIIF_INFO;
        text(&mut data.szInfoTitle, title);
        text(&mut data.szInfo, body);
        unsafe {
            Shell_NotifyIconW(NIM_MODIFY, &data);
        }
    }
    pub fn open_config(path: &str) -> Result<()> {
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                wide("open").as_ptr(),
                wide(path).as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        ensure!(result > 32, "Open config failed ({result})");
        Ok(())
    }
}
impl Drop for Shell {
    fn drop(&mut self) {
        unsafe {
            rieul_uninstall_close_guard();
            if !self.tray.is_null() {
                Shell_NotifyIconW(NIM_DELETE, &self.data());
                DestroyWindow(self.tray);
            }
            if !self.icon.is_null() {
                SendMessageW(self.window, WM_SETICON, ICON_BIG as usize, 0);
                SendMessageW(self.window, WM_SETICON, ICON_SMALL as usize, 0);
                DestroyIcon(self.icon);
            }
            UnregisterClassW(self.class.as_ptr(), self.instance);
        }
    }
}
