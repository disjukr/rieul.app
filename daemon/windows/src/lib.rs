pub mod fs;
pub mod ipc;
#[cfg(windows)]
mod local_update;
pub mod process_modules;
pub mod process_resources;
pub mod process_sockets;
#[cfg(windows)]
pub mod service;
pub mod terminal_ipc;
mod registry;
pub mod user_process;
#[cfg(windows)]
#[doc(hidden)]
pub mod update;
pub mod windows;

#[cfg(windows)]
pub mod desktop_native;

#[cfg(any(windows, test))]
pub mod desktop_pixels;

#[cfg(windows)]
pub mod desktop;

#[cfg(windows)]
pub mod desktop_ipc;

#[cfg(windows)]
mod desktop_capture;

#[cfg(any(windows, test))]
pub mod desktop_recovery;
