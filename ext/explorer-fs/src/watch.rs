//! Windows directory monitoring without keeping descendants open between scans.
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::types::DirMove;

#[cfg(windows)]
use std::collections::HashMap;

#[cfg(windows)]
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::thread::{self, JoinHandle};

static CHANGE_SEQ: AtomicU64 = AtomicU64::new(0);
static TAKEN_SEQ: AtomicU64 = AtomicU64::new(0);

fn dirty_dirs() -> &'static Mutex<HashSet<String>> {
    static DIRTY: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    DIRTY.get_or_init(|| Mutex::new(HashSet::new()))
}

fn moved_dirs() -> &'static Mutex<Vec<DirMove>> {
    static MOVED: OnceLock<Mutex<Vec<DirMove>>> = OnceLock::new();
    MOVED.get_or_init(|| Mutex::new(Vec::new()))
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

    use std::os::windows::fs::MetadataExt;
    use std::time::{Duration, Instant};

    // Even FILE_SHARE_DELETE does not let Explorer rename a parent while a
    // descendant has an outstanding ReadDirectoryChangesW request (ERROR_ACCESS_DENIED).
    // Only hold enumeration handles during a scan. DirEntry metadata on Windows
    // comes from the enumeration, so this does not open each file.
    fn snapshot(path: &Path, stop: &AtomicBool) -> std::io::Result<u64> {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        for entry in std::fs::read_dir(path)? {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let entry = entry?;
            entry.file_name().hash(&mut hash);
            if let Ok(m) = entry.metadata() {
                (m.file_attributes(), m.file_size(), m.last_write_time()).hash(&mut hash);
            }
        }
        Ok(hash.finish())
    }

    type DirIdentity = (u32, u64);

    const MAX_RELOC_ATTEMPTS: u32 = 20;

    /// Identity of the entry itself (never its link target), so a renamed directory or
    /// junction matches the parent enumeration exactly.
    fn file_identity(path: &Path) -> Option<DirIdentity> {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
            GetFileInformationByHandle, OPEN_EXISTING,
        };
        use windows::core::PCWSTR;

        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                None,
            )
        }
        .ok()?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok = unsafe { GetFileInformationByHandle(handle, &mut info) }.is_ok();
        let _ = unsafe { CloseHandle(handle) };
        if !ok {
            return None;
        }
        Some((
            info.dwVolumeSerialNumber,
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ))
    }

    /// Finds `id` among the directory children of `parent`, without following reparse points.
    fn find_by_identity(parent: &Path, id: DirIdentity) -> Option<PathBuf> {
        for entry in std::fs::read_dir(parent).ok()?.flatten() {
            if !entry.metadata().map(|m| m.is_dir()).unwrap_or(false) {
                continue;
            }
            if file_identity(&entry.path()) == Some(id) {
                return Some(entry.path());
            }
        }
        None
    }

    fn record_dir_move(from: String, to: String) {
        if let Ok(mut moved) = moved_dirs().lock() {
            moved.push(DirMove { from, to });
        }
    }

    pub(super) struct DirWatcher {
        stop_flag: Arc<AtomicBool>,
        thread: JoinHandle<()>,
    }

    impl DirWatcher {
        pub(super) fn spawn(path: String, key: String) -> Option<Self> {
            let mut path = Path::new(&path).to_owned();
            let stop_flag = Arc::new(AtomicBool::new(false));
            let stop = stop_flag.clone();
            let thread = thread::Builder::new()
                .name("velofiles-dir-watch".into())
                .spawn(move || {
                    let mut previous = None;
                    let mut stamp = None;
                    let mut identity: Option<DirIdentity> = None;
                    let mut reloc_attempts: u32 = 0;
                    let mut next_scan = Instant::now();
                    while !stop.load(Ordering::Acquire) {
                        let meta = path.metadata().ok();
                        let current = meta.as_ref().and_then(|m| m.modified().ok());
                        if meta.is_some() {
                            if identity.is_none() {
                                identity = file_identity(&path);
                            }
                        } else if identity.is_some() && reloc_attempts < MAX_RELOC_ATTEMPTS {
                            // The watched directory itself stopped resolving: look for it
                            // under its parent before giving up, so renames made by other
                            // apps keep the watch on the same folder.
                            reloc_attempts += 1;
                            if let (Some(id), Some(parent)) = (identity, path.parent()) {
                                if let Some(found) = find_by_identity(parent, id) {
                                    if let (Some(old_s), Some(new_s)) = (
                                        path.to_str().map(str::to_owned),
                                        found.to_str().map(str::to_owned),
                                    ) {
                                        if old_s != new_s {
                                            record_dir_move(old_s, new_s.clone());
                                            mark_dirty(&key);
                                            mark_dirty(&normalize_key(&new_s));
                                        }
                                    }
                                    path = found;
                                    reloc_attempts = 0;
                                }
                            }
                        }
                        if stamp != current || Instant::now() >= next_scan {
                            let start = Instant::now();
                            let state = snapshot(&path, &stop).ok();
                            if stop.load(Ordering::Acquire) {
                                break;
                            }
                            if previous.is_some() && (previous != Some(state) || stamp != current) {
                                mark_dirty(&key);
                            }
                            previous = Some(state);
                            stamp = current;
                            // Bound enumeration cost for large folders. Directory
                            // timestamps alone miss edits to existing files.
                            next_scan = Instant::now()
                                + (start.elapsed() * 20)
                                    .clamp(Duration::from_secs(1), Duration::from_secs(15));
                        }
                        thread::park_timeout(Duration::from_millis(300));
                    }
                })
                .ok()?;
            Some(Self { stop_flag, thread })
        }

        fn signal_stop(&self) {
            self.stop_flag.store(true, Ordering::Release);
            self.thread.thread().unpark();
        }

        fn stop(self) {
            let _ = self.thread.join();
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
    #[cfg(windows)]
    {
        let epoch = win::WATCHER_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        let mut desired: HashMap<String, String> = HashMap::new();
        for p in paths {
            let key = normalize_key(&p);
            if !key.is_empty() {
                desired.entry(key).or_insert(p);
            }
        }

        let mut to_stop = Vec::new();
        let mut to_start = Vec::new();

        if let Ok(mut map) = win::watchers().lock() {
            let obsolete: Vec<String> = map
                .keys()
                .filter(|k| !desired.contains_key(*k))
                .cloned()
                .collect();
            for k in obsolete {
                if let Some(w) = map.remove(&k) {
                    to_stop.push(w);
                }
            }
            for (k, raw) in desired {
                if !map.contains_key(&k) {
                    to_start.push((k, raw));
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
            for (k, raw) in to_start {
                if win::WATCHER_GEN.load(Ordering::Acquire) != epoch {
                    break;
                }
                if let Some(w) = win::DirWatcher::spawn(raw, k.clone()) {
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
        let _ = paths;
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

/// Drains and returns watched directories that were renamed or moved within their parent
/// since the last call. Each pair carries the path as watched and the path found by file
/// identity, so callers can follow a folder that other applications renamed.
pub fn take_dir_moves() -> Vec<DirMove> {
    match moved_dirs().lock() {
        Ok(mut list) if !list.is_empty() => list.drain(..).collect(),
        _ => Vec::new(),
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
    if let Ok(mut moved) = moved_dirs().lock() {
        moved.clear();
    }
}
