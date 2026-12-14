//! Real-time directory change watcher backed by Windows `ReadDirectoryChangesW`
//! with overlapped I/O and immediate cancel-on-stop semantics.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(windows)]
use std::collections::HashMap;

#[cfg(windows)]
use std::ffi::c_void;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::path::Path;
#[cfg(windows)]
use std::thread::{self, JoinHandle};

static CHANGE_SEQ: AtomicU64 = AtomicU64::new(0);
static TAKEN_SEQ: AtomicU64 = AtomicU64::new(0);

fn dirty_dirs() -> &'static Mutex<HashSet<String>> {
    static DIRTY: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    DIRTY.get_or_init(|| Mutex::new(HashSet::new()))
}

fn normalize_key(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    #[cfg(windows)]
    {
        let mut s = trimmed.replace('/', "\\").to_lowercase();
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s
    }
    #[cfg(not(windows))]
    {
        let mut s = trimmed.to_owned();
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

#[cfg(windows)]
mod win {
    use super::*;

    const INVALID_HANDLE_VALUE: isize = -1;
    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const NOTIFY_FILTER: u32 = 0x0000_0001 // FILE_NOTIFY_CHANGE_FILE_NAME
        | 0x0000_0002 // FILE_NOTIFY_CHANGE_DIR_NAME
        | 0x0000_0004 // FILE_NOTIFY_CHANGE_ATTRIBUTES
        | 0x0000_0008 // FILE_NOTIFY_CHANGE_SIZE
        | 0x0000_0010; // FILE_NOTIFY_CHANGE_LAST_WRITE
    const WAIT_OBJECT_0: u32 = 0;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: isize,
    }

    unsafe extern "system" {
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> isize;
        fn CreateEventW(
            lp_event_attributes: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> isize;
        fn SetEvent(h_event: isize) -> i32;
        fn ResetEvent(h_event: isize) -> i32;
        fn CloseHandle(h_object: isize) -> i32;
        fn CancelIoEx(h_file: isize, lp_overlapped: *const Overlapped) -> i32;
        fn ReadDirectoryChangesW(
            h_directory: isize,
            lp_buffer: *mut c_void,
            n_buffer_length: u32,
            b_watch_subtree: i32,
            dw_notify_filter: u32,
            lp_bytes_returned: *mut u32,
            lp_overlapped: *mut Overlapped,
            lp_completion_routine: *const c_void,
        ) -> i32;
        fn GetOverlappedResult(
            h_file: isize,
            lp_overlapped: *const Overlapped,
            lp_number_of_bytes_transferred: *mut u32,
            b_wait: i32,
        ) -> i32;
        fn WaitForMultipleObjects(
            n_count: u32,
            lp_handles: *const isize,
            b_wait_all: i32,
            dw_milliseconds: u32,
        ) -> u32;
    }

    pub(super) struct DirWatcher {
        pub(super) recursive: bool,
        stop_flag: Arc<AtomicBool>,
        stop_event: isize,
        thread: Option<JoinHandle<()>>,
    }

    impl DirWatcher {
        pub(super) fn spawn(path: String, key: String, recursive: bool) -> Option<Self> {
            let p = Path::new(&path);
            if !p.is_dir() {
                return None;
            }
            let wide: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
            let dir_handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_LIST_DIRECTORY,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    std::ptr::null_mut(),
                )
            };
            if dir_handle == INVALID_HANDLE_VALUE || dir_handle == 0 {
                return None;
            }

            let io_event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
            if io_event == 0 {
                unsafe {
                    CloseHandle(dir_handle);
                }
                return None;
            }

            let stop_event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
            if stop_event == 0 {
                unsafe {
                    CloseHandle(io_event);
                    CloseHandle(dir_handle);
                }
                return None;
            }

            let stop_flag = Arc::new(AtomicBool::new(false));
            let loop_stop_flag = Arc::clone(&stop_flag);

            let thread = match thread::Builder::new()
                .name("velofiles-dir-watch".into())
                .spawn(move || {
                    watch_loop(
                        dir_handle,
                        io_event,
                        stop_event,
                        loop_stop_flag,
                        key,
                        recursive,
                    );
                }) {
                Ok(t) => t,
                Err(_) => {
                    unsafe {
                        CloseHandle(stop_event);
                        CloseHandle(io_event);
                        CloseHandle(dir_handle);
                    }
                    return None;
                }
            };

            Some(Self {
                recursive,
                stop_flag,
                stop_event,
                thread: Some(thread),
            })
        }

        pub(super) fn signal_stop(&self) {
            self.stop_flag.store(true, Ordering::Release);
            unsafe {
                SetEvent(self.stop_event);
            }
        }

        pub(super) fn stop(mut self) {
            self.signal_stop();
            if let Some(handle) = self.thread.take() {
                let _ = handle.join();
            }
            unsafe {
                CloseHandle(self.stop_event);
            }
        }
    }

    fn watch_loop(
        dir_handle: isize,
        io_event: isize,
        stop_event: isize,
        stop_flag: Arc<AtomicBool>,
        key: String,
        recursive: bool,
    ) {
        let mut buf = vec![0u8; 16 * 1024];
        let mut overlapped = Box::new(Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: io_event,
        });
        // Place `stop_event` at index 0 so Win32 `WaitForMultipleObjects` always prioritizes
        // stop requests over a continuous write flood on `io_event`.
        let handles = [stop_event, io_event];

        loop {
            if stop_flag.load(Ordering::Acquire) {
                break;
            }
            overlapped.internal = 0;
            overlapped.internal_high = 0;
            overlapped.offset = 0;
            overlapped.offset_high = 0;
            overlapped.h_event = io_event;

            unsafe {
                ResetEvent(io_event);
            }

            let ok = unsafe {
                ReadDirectoryChangesW(
                    dir_handle,
                    buf.as_mut_ptr().cast::<c_void>(),
                    buf.len() as u32,
                    if recursive { 1 } else { 0 },
                    NOTIFY_FILTER,
                    std::ptr::null_mut(),
                    &mut *overlapped as *mut Overlapped,
                    std::ptr::null(),
                )
            };
            if ok == 0 {
                break;
            }

            let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if wait == WAIT_OBJECT_0 + 1 && !stop_flag.load(Ordering::Acquire) {
                let mut transferred: u32 = 0;
                let got = unsafe {
                    GetOverlappedResult(
                        dir_handle,
                        &*overlapped as *const Overlapped,
                        &mut transferred,
                        0,
                    )
                };
                if got == 0 {
                    // Directory may have been deleted/unmounted; signal once and stop.
                    mark_dirty(&key);
                    break;
                }
                // Even if transferred == 0 (kernel buffer overflow), directory changed.
                mark_dirty(&key);
            } else {
                // Stop requested (WAIT_OBJECT_0) or unexpected wait error: cancel pending I/O
                // and wait for completion so the kernel never writes into freed `buf`/`overlapped`.
                unsafe {
                    CancelIoEx(dir_handle, &*overlapped as *const Overlapped);
                    let mut transferred: u32 = 0;
                    GetOverlappedResult(
                        dir_handle,
                        &*overlapped as *const Overlapped,
                        &mut transferred,
                        1,
                    );
                }
                break;
            }
        }

        unsafe {
            CloseHandle(io_event);
            CloseHandle(dir_handle);
        }
    }

    fn mark_dirty(key: &str) {
        if let Ok(mut set) = dirty_dirs().lock() {
            set.insert(key.to_owned());
        }
        CHANGE_SEQ.fetch_add(1, Ordering::Release);
    }

    pub(super) fn watchers() -> &'static Mutex<HashMap<String, DirWatcher>> {
        static WATCHERS: OnceLock<Mutex<HashMap<String, DirWatcher>>> = OnceLock::new();
        WATCHERS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(super) static WATCHER_GEN: AtomicU64 = AtomicU64::new(0);

    pub(super) fn stop_watchers(list: Vec<DirWatcher>, sync_join: bool) {
        if list.is_empty() {
            return;
        }
        for w in &list {
            w.signal_stop();
        }
        if sync_join {
            for w in list {
                w.stop();
            }
        } else {
            let _ = thread::Builder::new()
                .name("velofiles-dir-watch-stop".into())
                .spawn(move || {
                    for w in list {
                        w.stop();
                    }
                });
        }
    }
}

/// Replaces the active set of watched directories, starting new watchers and stopping
/// obsolete ones cleanly so handles are never leaked when navigating away.
pub fn set_watched_dirs(paths: Vec<String>) {
    set_watched_dirs_ex(paths, Vec::new());
}

/// Replaces the active set of watched directories, supporting both immediate-only (`paths`)
/// and subtree-recursive (`recursive_paths`) OS directory watchers.
pub fn set_watched_dirs_ex(paths: Vec<String>, recursive_paths: Vec<String>) {
    #[cfg(windows)]
    {
        let epoch = win::WATCHER_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        let mut desired: HashMap<String, (String, bool)> = HashMap::new();
        for p in paths {
            let key = normalize_key(&p);
            if !key.is_empty() {
                desired.entry(key).or_insert((p, false));
            }
        }
        for p in recursive_paths {
            let key = normalize_key(&p);
            if !key.is_empty() {
                desired
                    .entry(key)
                    .and_modify(|e| e.1 = true)
                    .or_insert((p, true));
            }
        }

        let mut to_stop = Vec::new();
        let mut to_start = Vec::new();

        if let Ok(mut map) = win::watchers().lock() {
            let obsolete: Vec<String> = map
                .iter()
                .filter(|(k, w)| match desired.get(*k) {
                    Some((_, rec)) => w.recursive != *rec,
                    None => true,
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in obsolete {
                if let Some(w) = map.remove(&k) {
                    to_stop.push(w);
                }
            }
            for (k, (raw, rec)) in desired {
                if !map.contains_key(&k) {
                    to_start.push((k, raw, rec));
                }
            }
        }

        // Stop removed watchers off the caller/UI thread so rapid folder switching never stalls on join().
        win::stop_watchers(to_stop, cfg!(test));

        if to_start.is_empty() {
            return;
        }

        let spawn_and_insert = move || {
            let mut started = Vec::new();
            for (k, raw, rec) in to_start {
                if win::WATCHER_GEN.load(Ordering::Acquire) != epoch {
                    break;
                }
                if let Some(w) = win::DirWatcher::spawn(raw, k.clone(), rec) {
                    started.push((k, w));
                }
            }

            if started.is_empty() {
                return;
            }

            let mut discarded = Vec::new();
            if let Ok(mut map) = win::watchers().lock() {
                if win::WATCHER_GEN.load(Ordering::Acquire) != epoch {
                    discarded.extend(started.into_iter().map(|(_, w)| w));
                } else {
                    for (k, w) in started {
                        if let Some(old) = map.insert(k, w) {
                            discarded.push(old);
                        }
                    }
                }
            } else {
                discarded.extend(started.into_iter().map(|(_, w)| w));
            }
            win::stop_watchers(discarded, cfg!(test));
        };

        if cfg!(test) {
            spawn_and_insert();
        } else {
            let _ = thread::Builder::new()
                .name("velofiles-dir-watch-open".into())
                .spawn(spawn_and_insert);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (paths, recursive_paths);
    }
}

/// Returns normalized paths of watched directories that changed since the last call.
/// Lock-free when no changes occurred.
pub fn take_dir_changes() -> Vec<String> {
    let seq = CHANGE_SEQ.load(Ordering::Acquire);
    if seq == TAKEN_SEQ.load(Ordering::Relaxed) {
        return Vec::new();
    }
    TAKEN_SEQ.store(seq, Ordering::Relaxed);
    match dirty_dirs().lock() {
        Ok(mut set) => set.drain().collect(),
        Err(_) => Vec::new(),
    }
}

/// Stops active directory watchers whose root equals or is nested under any path in `paths`,
/// releasing Windows directory handles synchronously before deletion without disturbing unrelated watchers.
pub fn unwatch_under(paths: &[String]) {
    if paths.is_empty() {
        return;
    }
    let prefixes: Vec<String> = paths
        .iter()
        .map(|p| normalize_key(p))
        .filter(|k| !k.is_empty())
        .collect();
    if prefixes.is_empty() {
        return;
    }

    #[cfg(windows)]
    {
        let mut to_stop = Vec::new();
        if let Ok(mut map) = win::watchers().lock() {
            let matching: Vec<String> = map
                .keys()
                .filter(|k| {
                    prefixes.iter().any(|pref| {
                        *k == pref
                            || (k.starts_with(pref.as_str())
                                && k.as_bytes().get(pref.len()) == Some(&b'\\'))
                    })
                })
                .cloned()
                .collect();
            for k in matching {
                if let Some(w) = map.remove(&k) {
                    to_stop.push(w);
                }
            }
        }
        win::stop_watchers(to_stop, true);
    }
    #[cfg(not(windows))]
    {
        let _ = prefixes;
    }
}

/// Stops all active directory watchers and releases their OS handles immediately.
pub fn stop_all_watchers() {
    #[cfg(windows)]
    {
        win::WATCHER_GEN.fetch_add(1, Ordering::AcqRel);
        let removed: Vec<win::DirWatcher> = match win::watchers().lock() {
            Ok(mut map) => map.drain().map(|(_, w)| w).collect(),
            Err(_) => Vec::new(),
        };
        // Offload thread joins off the UI thread during app quit so slow/stalled
        // filesystem redirectors (e.g. WSL/SMB) can never deadlock process shutdown.
        win::stop_watchers(removed, cfg!(test));
    }
    if let Ok(mut set) = dirty_dirs().lock() {
        set.clear();
    }
}
