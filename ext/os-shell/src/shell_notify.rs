//! Shell change notifications that keep browsing aligned with Windows Explorer.
//!
//! Renames and moves made by any application broadcast `SHCNE_RENAMEITEM` /
//! `SHCNE_RENAMEFOLDER` through the shell namespace, including moves across
//! parent folders and renames of ancestors of a watched folder. A registration
//! on the dedicated STA window queues `(from, to)` pairs so open folders can
//! follow their new location. The listener keeps running while the app is
//! backgrounded and the queue drains when the UI polls again, so renames made
//! in the background are not lost.

use nsh_core::prelude::*;

/// A folder or file that the shell reports renamed or moved.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ShellDirMove {
    /// Path as reported before the move.
    pub from: String,
    /// Location of the same entry after the move.
    pub to: String,
}

#[cfg(windows)]
pub(crate) mod imp {
    use super::ShellDirMove;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};

    use windows::Win32::Foundation::{BOOL, HANDLE, HWND, LPARAM, WPARAM};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        SHChangeNotification_Lock, SHChangeNotification_Unlock, SHChangeNotifyEntry,
        SHChangeNotifyRegister, SHCNRF_InterruptLevel, SHCNRF_NewDelivery, SHCNRF_ShellLevel,
        SHCNE_RENAMEFOLDER, SHCNE_RENAMEITEM, SHGetPathFromIDListW,
    };
    use windows::Win32::UI::WindowsAndMessaging::WM_APP;

    /// Message delivered to the STA window for every shell change notification.
    pub(crate) const WM_SHELL_NOTIFY: u32 = WM_APP + 2;

    /// Bounds the backlog built while the app is backgrounded; overflow drops the tail.
    const MAX_QUEUED_MOVES: usize = 5000;

    static STARTED: AtomicBool = AtomicBool::new(false);

    fn moved() -> &'static Mutex<Vec<(String, String)>> {
        static MOVED: OnceLock<Mutex<Vec<(String, String)>>> = OnceLock::new();
        MOVED.get_or_init(|| Mutex::new(Vec::new()))
    }

    fn push_move(from: String, to: String) {
        let mut list = moved().lock().unwrap_or_else(|e| e.into_inner());
        if list.len() < MAX_QUEUED_MOVES {
            list.push((from, to));
        }
    }

    fn path_from_pidl(pidl: *mut ITEMIDLIST) -> Option<String> {
        if pidl.is_null() {
            return None;
        }
        let mut buf = [0u16; 260];
        if !unsafe { SHGetPathFromIDListW(pidl, &mut buf) }.as_bool() {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        if len == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len]))
    }

    /// Handles one `WM_SHELL_NOTIFY` delivery on the STA thread: locks the
    /// notification, converts rename events to path pairs, and queues them.
    /// With `SHCNRF_NewDelivery` the message's `wp` is the change handle and
    /// `lp` the process ID of the sender, matching `SHChangeNotification_Lock`.
    pub(crate) fn handle_change_notify(wp: WPARAM, lp: LPARAM) {
        unsafe {
            let mut pidls: *mut *mut ITEMIDLIST = std::ptr::null_mut();
            let mut event: i32 = 0;
            let lock = SHChangeNotification_Lock(
                HANDLE(wp.0 as *mut std::ffi::c_void),
                lp.0 as u32,
                Some(&mut pidls as *mut *mut *mut ITEMIDLIST),
                Some(&mut event),
            );
            if lock.is_invalid() {
                return;
            }
            let pair = read_rename_pair(pidls, event);
            let _ = SHChangeNotification_Unlock(lock);
            if let Some((from, to)) = pair {
                push_move(from, to);
            }
        }
    }

    fn read_rename_pair(
        pidls: *mut *mut ITEMIDLIST,
        event: i32,
    ) -> Option<(String, String)> {
        let flags = event as u32;
        if flags & (SHCNE_RENAMEITEM.0 | SHCNE_RENAMEFOLDER.0) == 0 {
            return None;
        }
        if pidls.is_null() {
            return None;
        }
        unsafe {
            let from = path_from_pidl(*pidls)?;
            let to = path_from_pidl(*pidls.add(1))?;
            if from == to {
                return None;
            }
            Some((from, to))
        }
    }

    /// Registers shell rename notifications on the STA owner window. Idempotent.
    fn register(hwnd: HWND) {
        unsafe {
            let entry = SHChangeNotifyEntry {
                pidl: std::ptr::null_mut(),
                fRecursive: BOOL(1),
            };
            let sources = SHCNRF_InterruptLevel | SHCNRF_ShellLevel | SHCNRF_NewDelivery;
            let events = (SHCNE_RENAMEITEM.0 | SHCNE_RENAMEFOLDER.0) as i32;
            let _ = SHChangeNotifyRegister(hwnd, sources, events, WM_SHELL_NOTIFY, 1, &entry);
        }
    }

    /// Starts listening for shell rename/move notifications on the STA window.
    pub fn start_watch() {
        if STARTED.swap(true, Ordering::AcqRel) {
            return;
        }
        crate::sta::post(register);
    }

    /// Drains and returns rename/move pairs reported by the shell since the last call.
    pub fn take_dir_moves() -> Vec<ShellDirMove> {
        let drained = moved()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(..)
            .collect::<Vec<(String, String)>>();
        drained
            .into_iter()
            .map(|(from, to)| ShellDirMove { from, to })
            .collect()
    }
}

/// Starts listening for shell rename/move notifications. Idempotent; the
/// listener keeps running while the app is backgrounded so queued events
/// survive until the UI polls again.
pub fn start_watch() {
    #[cfg(windows)]
    imp::start_watch();
}

/// Drains and returns rename/move pairs reported by the shell since the last call.
pub fn take_dir_moves() -> Vec<ShellDirMove> {
    #[cfg(windows)]
    return imp::take_dir_moves();
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}
