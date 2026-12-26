//! Dedicated long-lived Windows STA thread with a message pump and hidden owner window.
//!
//! Shell COM interfaces (`IContextMenu`, `IContextMenu2/3`, `IExplorerCommand`, `IShellLinkW`)
//! require an OLE Single-Threaded Apartment with an active message pump. Running them on this
//! isolated thread keeps the NSH UI thread responsive even when a third-party shell extension is slow.

#[cfg(windows)]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;

    use windows::Win32::Foundation::{HMODULE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::{
        GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, GET_MODULE_HANDLE_EX_FLAG_PIN, GetModuleHandleExW,
        GetModuleHandleW,
    };
    use windows::Win32::System::Ole::OleInitialize;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, MSG, PostMessageW,
        RegisterClassW, TranslateMessage, WM_APP, WNDCLASSW, WS_EX_TOOLWINDOW, WS_POPUP,
    };
    use windows::core::{Interface, PCWSTR, w};

    type Job = Box<dyn FnOnce(HWND) + Send>;

    struct ShellThread {
        hwnd: isize,
        queue: Mutex<VecDeque<Job>>,
    }

    const WM_RUN: u32 = WM_APP + 1;

    static THREAD: OnceLock<ShellThread> = OnceLock::new();

    thread_local! {
        static ON_SHELL_THREAD: Cell<bool> = const { Cell::new(false) };
        static OWNER_HWND: Cell<isize> = const { Cell::new(0) };
        pub(crate) static MENU_HOOK: RefCell<
            Option<Box<dyn Fn(u32, WPARAM, LPARAM) -> Option<LRESULT>>>,
        > = const { RefCell::new(None) };
    }

    unsafe extern "system" fn wndproc(
        hwnd: HWND,
        msg: u32,
        wp: WPARAM,
        lp: LPARAM,
    ) -> LRESULT {
        if msg == WM_RUN {
            drain(hwnd);
            return LRESULT(0);
        }
        if msg == crate::shell_notify::imp::WM_SHELL_NOTIFY {
            crate::shell_notify::imp::handle_change_notify(wp, lp);
            return LRESULT(0);
        }
        let hooked = MENU_HOOK.with(|h| h.borrow().as_ref().and_then(|f| f(msg, wp, lp)));
        if let Some(res) = hooked {
            return res;
        }
        unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
    }

    fn drain(hwnd: HWND) {
        let Some(t) = THREAD.get() else {
            return;
        };
        if t.hwnd != hwnd.0 as isize {
            return;
        }
        loop {
            let job = t
                .queue
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pop_front();
            match job {
                Some(j) => j(hwnd),
                None => break,
            }
        }
    }

    fn start() -> ShellThread {
        let (tx, rx) = std::sync::mpsc::channel::<isize>();
        std::thread::Builder::new()
            .name("velofiles-shell-sta".into())
            .spawn(move || unsafe {
                ON_SHELL_THREAD.with(|c| c.set(true));
                let _ = OleInitialize(None);
                let hinst = GetModuleHandleW(None).unwrap_or_default();
                let class = w!("VeloFiles.ShellOwner");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(wndproc),
                    hInstance: hinst.into(),
                    lpszClassName: class,
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);
                let hwnd = CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    class,
                    w!(""),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    HWND::default(),
                    None,
                    hinst,
                    None,
                )
                .unwrap_or_default();
                OWNER_HWND.with(|c| c.set(hwnd.0 as isize));
                let _ = tx.send(hwnd.0 as isize);
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            })
            .expect("failed to spawn velofiles-shell-sta thread");
        let hwnd = rx.recv().unwrap_or(0);
        ShellThread {
            hwnd,
            queue: Mutex::new(VecDeque::new()),
        }
    }

    /// Posts a fire-and-forget job onto the dedicated STA shell thread.
    pub fn post(f: impl FnOnce(HWND) + Send + 'static) {
        let t = THREAD.get_or_init(start);
        t.queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(Box::new(f));
        unsafe {
            let _ = PostMessageW(HWND(t.hwnd as *mut _), WM_RUN, WPARAM(0), LPARAM(0));
        }
    }

    /// Posts a fire-and-forget job only if the STA shell thread has already been started.
    pub fn post_if_started(f: impl FnOnce(HWND) + Send + 'static) {
        let Some(t) = THREAD.get() else {
            return;
        };
        t.queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(Box::new(f));
        unsafe {
            let _ = PostMessageW(HWND(t.hwnd as *mut _), WM_RUN, WPARAM(0), LPARAM(0));
        }
    }

    /// Runs `f` on the shell STA thread and waits up to `timeout` for its result.
    /// Re-entrant safe when already executing on the shell STA thread.
    pub fn call<R: Send + 'static>(
        timeout: Duration,
        f: impl FnOnce(HWND) -> R + Send + 'static,
    ) -> Option<R> {
        if ON_SHELL_THREAD.with(|c| c.get()) {
            let hwnd = HWND(OWNER_HWND.with(|c| c.get()) as *mut _);
            return Some(f(hwnd));
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        post(move |owner| {
            let _ = tx.send(f(owner));
        });
        rx.recv_timeout(timeout).ok()
    }

    /// Pins the DLL backing a COM interface object's vtable so third-party C++ shell
    /// extensions cannot be unloaded while their background worker threads are still active.
    pub fn pin_com_module<T: Interface>(obj: &T) {
        unsafe {
            let raw = obj.as_raw();
            if raw.is_null() {
                return;
            }
            let vtable = *(raw as *const *const *const std::ffi::c_void);
            if vtable.is_null() {
                return;
            }
            let query_fn = *vtable;
            if query_fn.is_null() {
                return;
            }
            let mut hmod = HMODULE::default();
            let _ = GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                PCWSTR(query_fn as *const u16),
                &mut hmod,
            );
        }
    }
}

#[cfg(windows)]
pub use imp::*;
