use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use crate::ops::{remove_path_impl, same_existing_path, unique_destination, unique_temp_backup};
use crate::types::{
    ConflictPolicy, TransferJobProgress, TransferJobState, TransferKind, TransferPair,
    TransferPlanItem,
};

const CHUNK_SIZE: usize = 256 * 1024;
const PARALLEL_MIN_TASKS: usize = 4;
const PARALLEL_MIN_FILES_ANY_SIZE: usize = 16;
const PARALLEL_MIN_BYTES: u64 = 4 * 1024 * 1024;
const PARALLEL_MAX_WORKERS: usize = 6;

struct JobSnapshot {
    state: TransferJobState,
    processed_items: u32,
    current_name: String,
    completed: Vec<TransferPair>,
    overwritten_destinations: Vec<String>,
    skipped_count: u32,
    error: Option<String>,
}

struct TransferJob {
    id: u32,
    total_items: u32,
    cancel: Arc<AtomicBool>,
    pause: Arc<(Mutex<bool>, Condvar)>,
    total_bytes: Arc<AtomicU64>,
    transferred_bytes: Arc<AtomicU64>,
    snapshot: Mutex<JobSnapshot>,
}

enum TransferStop {
    Cancelled,
    Error(String),
}

fn wait_if_paused(
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
) -> Result<(), TransferStop> {
    if cancel.load(Ordering::Acquire) || abort.is_some_and(|a| a.load(Ordering::Acquire)) {
        return Err(TransferStop::Cancelled);
    }
    let (lock, cv) = pause;
    let mut paused = match lock.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    while *paused
        && !cancel.load(Ordering::Acquire)
        && !abort.is_some_and(|a| a.load(Ordering::Acquire))
    {
        paused = match cv.wait(paused) {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
    }
    if cancel.load(Ordering::Acquire) || abort.is_some_and(|a| a.load(Ordering::Acquire)) {
        return Err(TransferStop::Cancelled);
    }
    Ok(())
}

fn signal_cancel(job: &TransferJob) {
    let mut paused = match job.pause.0.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    job.cancel.store(true, Ordering::Release);
    *paused = false;
    job.pause.1.notify_all();
}

static NEXT_JOB_ID: AtomicU32 = AtomicU32::new(1);
static JOBS: OnceLock<Mutex<HashMap<u32, Arc<TransferJob>>>> = OnceLock::new();

fn jobs_map() -> &'static Mutex<HashMap<u32, Arc<TransferJob>>> {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn choose_transfer_workers(task_count: usize, total_bytes: u64) -> usize {
    if task_count < PARALLEL_MIN_TASKS {
        return 1;
    }
    let worth_parallel =
        task_count >= PARALLEL_MIN_FILES_ANY_SIZE || total_bytes >= PARALLEL_MIN_BYTES;
    if !worth_parallel {
        return 1;
    }
    let avail = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    avail.min(PARALLEL_MAX_WORKERS).min(task_count).max(1)
}

/// Returns `true` when `src` and `dst` clearly reside on the same filesystem volume/drive,
/// so `fs::rename` is expected to complete in O(1) without copying bytes.
fn is_same_volume(src: &Path, dst: &Path) -> bool {
    #[cfg(windows)]
    {
        let prefix_key = |p: &Path| -> Option<String> {
            match p.components().next()? {
                Component::Prefix(pre) => {
                    Some(pre.as_os_str().to_string_lossy().to_ascii_lowercase())
                }
                _ => None,
            }
        };
        match (prefix_key(src), prefix_key(dst)) {
            (Some(a), Some(b)) => a == b,
            _ => false,
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let src_dev = fs::metadata(src).ok().map(|m| m.dev());
        let dst_dev = fs::metadata(dst).ok().map(|m| m.dev());
        matches!((src_dev, dst_dev), (Some(a), Some(b)) if a == b)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (src, dst);
        false
    }
}

fn unique_destination_reserved(
    dest_dir: &Path,
    name: &str,
    reserved: &HashSet<String>,
) -> PathBuf {
    let is_taken = |p: &Path| {
        p.exists() || reserved.contains(&p.to_string_lossy().to_ascii_lowercase())
    };
    let initial = dest_dir.join(name);
    if !is_taken(&initial) {
        return initial;
    }
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let ext = path.extension().and_then(|e| e.to_str());

    for n in 1u64.. {
        let candidate_name = match ext {
            Some(e) if !e.is_empty() => {
                if n == 1 {
                    format!("{stem} - Copy.{e}")
                } else {
                    format!("{stem} - Copy ({n}).{e}")
                }
            }
            _ => {
                if n == 1 {
                    format!("{name} - Copy")
                } else {
                    format!("{name} - Copy ({n})")
                }
            }
        };
        let candidate = dest_dir.join(candidate_name);
        if !is_taken(&candidate) {
            return candidate;
        }
    }
    unique_destination(dest_dir, name)
}

fn measure_path_bytes(
    path: &Path,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
) -> Result<u64, TransferStop> {
    wait_if_paused(pause, cancel, None)?;
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return Ok(0),
    };
    if !meta.is_dir() {
        return Ok(meta.len());
    }
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            total = total.saturating_add(measure_path_bytes(&entry.path(), pause, cancel)?);
        }
    }
    Ok(total)
}

fn copy_file_chunked(
    src: &Path,
    dst: &Path,
    buf: &mut [u8],
    transferred: &AtomicU64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
) -> Result<(), TransferStop> {
    wait_if_paused(pause, cancel, abort)?;
    let mut reader = fs::File::open(src)
        .map_err(|e| TransferStop::Error(format!("Could not read “{}”: {e}", src.display())))?;
    let mut writer = fs::File::create_new(dst)
        .map_err(|e| TransferStop::Error(format!("Could not create file: {e}")))?;

    let copy_result = (|| -> Result<(), TransferStop> {
        loop {
            wait_if_paused(pause, cancel, abort)?;
            let read_len = reader
                .read(buf)
                .map_err(|e| TransferStop::Error(format!("Could not read file: {e}")))?;
            if read_len == 0 {
                break;
            }
            writer
                .write_all(&buf[..read_len])
                .map_err(|e| TransferStop::Error(format!("Could not write file: {e}")))?;
            transferred.fetch_add(read_len as u64, Ordering::Relaxed);
        }
        writer
            .flush()
            .map_err(|e| TransferStop::Error(format!("Could not flush file: {e}")))?;
        Ok(())
    })();

    drop(writer);
    drop(reader);

    if let Err(stop) = copy_result {
        let _ = fs::remove_file(dst);
        return Err(stop);
    }
    Ok(())
}

struct FileCopyTask {
    src: PathBuf,
    dst: PathBuf,
    size: u64,
}

fn collect_dir_tree(
    src: &Path,
    dst: &Path,
    dirs: &mut Vec<PathBuf>,
    files: &mut Vec<FileCopyTask>,
    total_bytes: &mut u64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
) -> Result<(), TransferStop> {
    wait_if_paused(pause, cancel, abort)?;
    let entries = fs::read_dir(src).map_err(|e| TransferStop::Error(e.to_string()))?;
    for entry in entries {
        wait_if_paused(pause, cancel, abort)?;
        let child = entry.map_err(|e| TransferStop::Error(e.to_string()))?;
        let child_src = child.path();
        let child_dst = dst.join(child.file_name());
        let meta = fs::metadata(&child_src).map_err(|e| TransferStop::Error(e.to_string()))?;
        if meta.is_dir() {
            dirs.push(child_dst.clone());
            collect_dir_tree(
                &child_src,
                &child_dst,
                dirs,
                files,
                total_bytes,
                pause,
                cancel,
                abort,
            )?;
        } else {
            let size = meta.len();
            *total_bytes = total_bytes.saturating_add(size);
            files.push(FileCopyTask {
                src: child_src,
                dst: child_dst,
                size,
            });
        }
    }
    Ok(())
}

fn copy_recursive_chunked(
    src: &Path,
    dst: &Path,
    buf: &mut [u8],
    transferred: &AtomicU64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
    allow_parallel: bool,
) -> Result<(), TransferStop> {
    wait_if_paused(pause, cancel, abort)?;
    if !src.is_dir() {
        return copy_file_chunked(src, dst, buf, transferred, pause, cancel, abort);
    }

    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    collect_dir_tree(
        src,
        dst,
        &mut dirs,
        &mut files,
        &mut total_bytes,
        pause,
        cancel,
        abort,
    )?;

    fs::create_dir(dst)
        .map_err(|e| TransferStop::Error(format!("Could not create directory: {e}")))?;

    let copied = (|| -> Result<(), TransferStop> {
        for dir in &dirs {
            wait_if_paused(pause, cancel, abort)?;
            fs::create_dir(dir)
                .map_err(|e| TransferStop::Error(format!("Could not create directory: {e}")))?;
        }

        let workers = if allow_parallel {
            choose_transfer_workers(files.len(), total_bytes)
        } else {
            1
        };

        if workers <= 1 {
            for task in &files {
                copy_file_chunked(
                    &task.src,
                    &task.dst,
                    buf,
                    transferred,
                    pause,
                    cancel,
                    abort,
                )?;
            }
            return Ok(());
        }

        // Longest-Processing-Time-first ordering keeps all cores busy until completion.
        files.sort_unstable_by(|a, b| b.size.cmp(&a.size));

        let next_idx = AtomicUsize::new(0);
        let local_abort = AtomicBool::new(false);
        let first_err: Mutex<Option<TransferStop>> = Mutex::new(None);
        let tasks_slice: &[FileCopyTask] = &files;

        let run_worker = |worker_buf: &mut [u8]| {
            loop {
                if local_abort.load(Ordering::Acquire)
                    || cancel.load(Ordering::Acquire)
                    || abort.is_some_and(|a| a.load(Ordering::Acquire))
                {
                    break;
                }
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                let Some(task) = tasks_slice.get(idx) else {
                    break;
                };
                if let Err(stop) = copy_file_chunked(
                    &task.src,
                    &task.dst,
                    worker_buf,
                    transferred,
                    pause,
                    cancel,
                    Some(&local_abort),
                ) {
                    local_abort.store(true, Ordering::Release);
                    if let Ok(mut guard) = first_err.lock()
                        && guard.is_none()
                    {
                        *guard = Some(stop);
                    }
                    break;
                }
            }
        };

        std::thread::scope(|scope| {
            for _ in 1..workers {
                scope.spawn(|| {
                    let mut worker_buf = vec![0u8; CHUNK_SIZE];
                    run_worker(&mut worker_buf);
                });
            }
            run_worker(buf);
        });

        if let Ok(mut guard) = first_err.lock()
            && let Some(stop) = guard.take()
        {
            return Err(stop);
        }
        wait_if_paused(pause, cancel, abort)?;
        Ok(())
    })();

    if let Err(stop) = copied {
        let _ = fs::remove_dir_all(dst);
        return Err(stop);
    }
    Ok(())
}

fn move_path_chunked(
    src: &Path,
    dst: &Path,
    item_bytes: u64,
    buf: &mut [u8],
    transferred: &AtomicU64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
    allow_parallel: bool,
) -> Result<(), TransferStop> {
    wait_if_paused(pause, cancel, abort)?;
    match fs::rename(src, dst) {
        Ok(()) => {
            transferred.fetch_add(item_bytes, Ordering::Relaxed);
            return Ok(());
        }
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {}
        Err(e) => {
            return Err(TransferStop::Error(format!(
                "Could not move “{}”: {e}",
                src.display()
            )));
        }
    }
    copy_recursive_chunked(
        src,
        dst,
        buf,
        transferred,
        pause,
        cancel,
        abort,
        allow_parallel,
    )?;
    // Cancellation and new source entries must not turn a completed copy
    // into an unconditional recursive deletion. Only remove copied items.
    wait_if_paused(pause, cancel, abort)?;
    remove_copied_source(src, dst).map_err(|e| {
        TransferStop::Error(format!(
            "Copied to “{}”, but could not finish removing “{}”: {e}",
            dst.display(), src.display()
        ))
    })
}

fn remove_copied_source(src: &Path, dst: &Path) -> std::io::Result<()> {
    let source = fs::symlink_metadata(src)?;
    let copied = fs::symlink_metadata(dst)?;
    if source.is_symlink() || copied.is_symlink() || source.file_type() != copied.file_type() {
        return Err(std::io::Error::other("Source or destination type changed"));
    }
    if source.is_dir() {
        for child in fs::read_dir(src)? {
            let child = child?;
            remove_copied_source(&child.path(), &dst.join(child.file_name()))?;
        }
        // Fails safely if another item appeared during cleanup.
        fs::remove_dir(src)
    } else if source.is_file() && source.len() == copied.len() {
        fs::remove_file(src)
    } else {
        Err(std::io::Error::other("Missing or incomplete destination"))
    }
}

fn execute_planned_target(
    src: &Path,
    dst: &Path,
    dest_dir: &Path,
    kind: TransferKind,
    overwrite: bool,
    item_bytes: u64,
    buf: &mut [u8],
    transferred: &AtomicU64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
    allow_parallel: bool,
) -> Result<(), TransferStop> {
    if !overwrite {
        return match kind {
            TransferKind::Copy => copy_recursive_chunked(
                src,
                dst,
                buf,
                transferred,
                pause,
                cancel,
                abort,
                allow_parallel,
            ),
            TransferKind::Move => move_path_chunked(
                src,
                dst,
                item_bytes,
                buf,
                transferred,
                pause,
                cancel,
                abort,
                allow_parallel,
            ),
        };
    }

    let backup = unique_temp_backup(dest_dir);
    fs::rename(dst, &backup).map_err(|e| {
        TransferStop::Error(format!(
            "Could not prepare overwrite for “{}”: {e}",
            dst.display()
        ))
    })?;
    let res = match kind {
        TransferKind::Copy => copy_recursive_chunked(
            src,
            dst,
            buf,
            transferred,
            pause,
            cancel,
            abort,
            allow_parallel,
        ),
        TransferKind::Move => move_path_chunked(
            src,
            dst,
            item_bytes,
            buf,
            transferred,
            pause,
            cancel,
            abort,
            allow_parallel,
        ),
    };
    match res {
        Ok(()) => {
            let _ = remove_path_impl(&backup);
            Ok(())
        }
        Err(stop) => {
            // Copy failures clean their partial target. If source cleanup
            // failed after copying, the new target may hold the only copy.
            if dst.exists() {
                return Err(TransferStop::Error(format!(
                    "Transfer incomplete. Kept “{}” and the original at “{}”.",
                    dst.display(), backup.display()
                )));
            }
            fs::rename(&backup, dst).map_err(|e| TransferStop::Error(format!(
                "Could not restore “{}” from “{}”: {e}", dst.display(), backup.display()
            )))?;
            Err(stop)
        }
    }
}

fn transfer_one_chunked(
    src_str: &str,
    dest: &Path,
    kind: TransferKind,
    policy: ConflictPolicy,
    item_bytes: u64,
    buf: &mut [u8],
    transferred: &AtomicU64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
) -> Result<Option<(TransferPair, bool)>, TransferStop> {
    wait_if_paused(pause, cancel, None)?;
    let src = Path::new(src_str);
    let metadata = fs::metadata(src).map_err(|e| TransferStop::Error(e.to_string()))?;
    let name = src
        .file_name()
        .ok_or_else(|| TransferStop::Error(format!("Invalid source path: {src_str}")))?;
    if metadata.is_dir() {
        let parent = dest
            .canonicalize()
            .map_err(|e| TransferStop::Error(e.to_string()))?;
        let original = src
            .canonicalize()
            .map_err(|e| TransferStop::Error(e.to_string()))?;
        if parent.starts_with(original) {
            return Err(TransferStop::Error(
                "Cannot transfer a folder into itself.".to_owned(),
            ));
        }
    }

    let exact_dst = dest.join(name);
    if !exact_dst.exists() {
        execute_planned_target(
            src,
            &exact_dst,
            dest,
            kind,
            false,
            item_bytes,
            buf,
            transferred,
            pause,
            cancel,
            None,
            true,
        )?;
        return Ok(Some((
            TransferPair {
                from: src_str.to_owned(),
                to: exact_dst.to_string_lossy().into_owned(),
            },
            false,
        )));
    }

    match policy {
        ConflictPolicy::Skip => Ok(None),
        ConflictPolicy::KeepBoth => {
            let dst = unique_destination(dest, &name.to_string_lossy());
            execute_planned_target(
                src,
                &dst,
                dest,
                kind,
                false,
                item_bytes,
                buf,
                transferred,
                pause,
                cancel,
                None,
                true,
            )?;
            Ok(Some((
                TransferPair {
                    from: src_str.to_owned(),
                    to: dst.to_string_lossy().into_owned(),
                },
                false,
            )))
        }
        ConflictPolicy::Overwrite => {
            if same_existing_path(src, &exact_dst) {
                return Err(TransferStop::Error(
                    "Cannot overwrite an item with itself.".to_owned(),
                ));
            }
            execute_planned_target(
                src,
                &exact_dst,
                dest,
                kind,
                true,
                item_bytes,
                buf,
                transferred,
                pause,
                cancel,
                None,
                true,
            )?;
            Ok(Some((
                TransferPair {
                    from: src_str.to_owned(),
                    to: exact_dst.to_string_lossy().into_owned(),
                },
                true,
            )))
        }
    }
}

struct PlannedTopTask {
    order_idx: usize,
    source: String,
    dst: PathBuf,
    overwrite: bool,
    item_bytes: u64,
    display_name: String,
}

enum TopPlanOutcome {
    Ready {
        tasks: Vec<PlannedTopTask>,
        skipped_count: u32,
        active_bytes: u64,
    },
    FallbackSequential,
    Stopped(TransferStop),
}

/// Pre-plans non-conflicting destinations for multi-item batch transfers so worker threads
/// can copy/move concurrently without contending on the same destination filename.
fn plan_parallel_top_tasks(
    items: &[TransferPlanItem],
    item_sizes: &[u64],
    dest_dir: &Path,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
) -> TopPlanOutcome {
    let Ok(dest_canon) = dest_dir.canonicalize() else {
        return TopPlanOutcome::FallbackSequential;
    };

    let mut tasks = Vec::with_capacity(items.len());
    let mut reserved_paths: HashSet<String> = HashSet::with_capacity(items.len());
    let mut skipped_count = 0u32;
    let mut active_bytes = 0u64;

    for (idx, item) in items.iter().enumerate() {
        if let Err(stop) = wait_if_paused(pause, cancel, None) {
            return TopPlanOutcome::Stopped(stop);
        }
        let src = Path::new(&item.source);
        let Ok(meta) = fs::metadata(src) else {
            return TopPlanOutcome::FallbackSequential;
        };
        let Some(name_os) = src.file_name() else {
            return TopPlanOutcome::FallbackSequential;
        };
        let display_name = name_os.to_string_lossy().into_owned();
        if meta.is_dir() {
            let Ok(orig_canon) = src.canonicalize() else {
                return TopPlanOutcome::FallbackSequential;
            };
            if dest_canon.starts_with(&orig_canon) {
                return TopPlanOutcome::FallbackSequential;
            }
        }

        let exact_dst = dest_dir.join(name_os);
        let exact_key = exact_dst.to_string_lossy().to_ascii_lowercase();
        let exists_on_disk = exact_dst.exists();
        let already_reserved = reserved_paths.contains(&exact_key);
        let item_bytes = item_sizes.get(idx).copied().unwrap_or(0);

        let (dst, overwrite) = if !exists_on_disk && !already_reserved {
            (exact_dst, false)
        } else {
            match item.policy {
                ConflictPolicy::Skip => {
                    skipped_count = skipped_count.saturating_add(1);
                    continue;
                }
                ConflictPolicy::KeepBoth => {
                    let unique = unique_destination_reserved(dest_dir, &display_name, &reserved_paths);
                    (unique, false)
                }
                ConflictPolicy::Overwrite => {
                    if already_reserved {
                        // Two inputs target the exact same destination with Overwrite: keep
                        // strict sequential last-wins semantics.
                        return TopPlanOutcome::FallbackSequential;
                    }
                    if exists_on_disk && same_existing_path(src, &exact_dst) {
                        return TopPlanOutcome::FallbackSequential;
                    }
                    (exact_dst, exists_on_disk)
                }
            }
        };

        reserved_paths.insert(dst.to_string_lossy().to_ascii_lowercase());
        active_bytes = active_bytes.saturating_add(item_bytes);
        tasks.push(PlannedTopTask {
            order_idx: idx,
            source: item.source.clone(),
            dst,
            overwrite,
            item_bytes,
            display_name,
        });
    }

    TopPlanOutcome::Ready {
        tasks,
        skipped_count,
        active_bytes,
    }
}

fn should_parallelize_top_batch(
    items: &[TransferPlanItem],
    dest_dir: &Path,
    kind: TransferKind,
) -> bool {
    if items.len() < PARALLEL_MIN_TASKS {
        return false;
    }
    match kind {
        TransferKind::Copy => true,
        TransferKind::Move => items
            .iter()
            .any(|item| !is_same_volume(Path::new(&item.source), dest_dir)),
    }
}

fn run_transfer_job(
    job: Arc<TransferJob>,
    items: Vec<TransferPlanItem>,
    dest_dir: PathBuf,
    kind: TransferKind,
) {
    // Pass 1: estimate total bytes across all non-skipped entries.
    let mut item_sizes = Vec::with_capacity(items.len());
    let mut grand_total = 0u64;
    for item in &items {
        if wait_if_paused(&job.pause, &job.cancel, None).is_err() {
            if let Ok(mut snap) = job.snapshot.lock() {
                snap.state = TransferJobState::Cancelled;
            }
            return;
        }
        let src = Path::new(&item.source);
        let skip_existing = matches!(item.policy, ConflictPolicy::Skip)
            && src
                .file_name()
                .map(|n| dest_dir.join(n).exists())
                .unwrap_or(false);
        if skip_existing {
            item_sizes.push(0);
            continue;
        }
        match measure_path_bytes(src, &job.pause, &job.cancel) {
            Ok(bytes) => {
                item_sizes.push(bytes);
                grand_total = grand_total.saturating_add(bytes);
            }
            Err(TransferStop::Cancelled) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.state = TransferJobState::Cancelled;
                }
                return;
            }
            Err(TransferStop::Error(_)) => {
                item_sizes.push(0);
            }
        }
    }
    job.total_bytes.store(grand_total, Ordering::Relaxed);

    // Pass 2: multi-threaded work-stealing pool for bulk copies and cross-drive moves.
    if should_parallelize_top_batch(&items, &dest_dir, kind) {
        match plan_parallel_top_tasks(&items, &item_sizes, &dest_dir, &job.pause, &job.cancel) {
            TopPlanOutcome::Stopped(TransferStop::Cancelled) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.state = TransferJobState::Cancelled;
                }
                return;
            }
            TopPlanOutcome::Stopped(TransferStop::Error(msg)) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.error = Some(msg);
                    snap.state = TransferJobState::Error;
                }
                return;
            }
            TopPlanOutcome::Ready {
                tasks,
                skipped_count,
                active_bytes,
            } => {
                let workers = choose_transfer_workers(tasks.len(), active_bytes);
                if workers > 1 {
                    if skipped_count > 0
                        && let Ok(mut snap) = job.snapshot.lock()
                    {
                        snap.skipped_count += skipped_count;
                        snap.processed_items += skipped_count;
                    }

                    // Dispatch indices largest-first (LPT) so large items start immediately.
                    let mut dispatch_order: Vec<usize> = (0..tasks.len()).collect();
                    dispatch_order.sort_unstable_by(|&a, &b| {
                        tasks[b].item_bytes.cmp(&tasks[a].item_bytes)
                    });

                    let next_pos = AtomicUsize::new(0);
                    let abort = AtomicBool::new(false);
                    let first_err: Mutex<Option<(String, TransferStop)>> = Mutex::new(None);
                    let ordered_results: Mutex<Vec<(usize, TransferPair, bool)>> =
                        Mutex::new(Vec::with_capacity(tasks.len()));

                    let tasks_ref = &tasks;
                    let dispatch_ref = &dispatch_order;
                    let job_ref = &job;
                    let dest_ref = &dest_dir;

                    std::thread::scope(|scope| {
                        let run_worker = || {
                            let mut buf = vec![0u8; CHUNK_SIZE];
                            loop {
                                if abort.load(Ordering::Acquire)
                                    || job_ref.cancel.load(Ordering::Acquire)
                                {
                                    break;
                                }
                                let pos = next_pos.fetch_add(1, Ordering::Relaxed);
                                let Some(&task_idx) = dispatch_ref.get(pos) else {
                                    break;
                                };
                                let task = &tasks_ref[task_idx];
                                if let Ok(mut snap) = job_ref.snapshot.lock() {
                                    snap.current_name = task.display_name.clone();
                                }

                                let res = execute_planned_target(
                                    Path::new(&task.source),
                                    &task.dst,
                                    dest_ref,
                                    kind,
                                    task.overwrite,
                                    task.item_bytes,
                                    &mut buf,
                                    &job_ref.transferred_bytes,
                                    &job_ref.pause,
                                    &job_ref.cancel,
                                    Some(&abort),
                                    false,
                                );

                                match res {
                                    Ok(()) => {
                                        let pair = TransferPair {
                                            from: task.source.clone(),
                                            to: task.dst.to_string_lossy().into_owned(),
                                        };
                                        if let Ok(mut out) = ordered_results.lock() {
                                            out.push((task.order_idx, pair, task.overwrite));
                                        }
                                        if let Ok(mut snap) = job_ref.snapshot.lock() {
                                            snap.processed_items += 1;
                                        }
                                    }
                                    Err(stop) => {
                                        abort.store(true, Ordering::Release);
                                        if let Ok(mut guard) = first_err.lock()
                                            && guard.is_none()
                                        {
                                            *guard = Some((task.source.clone(), stop));
                                        }
                                        break;
                                    }
                                }
                            }
                        };

                        for _ in 1..workers {
                            scope.spawn(run_worker);
                        }
                        run_worker();
                    });

                    // Publish completed items in deterministic original input order.
                    if let Ok(mut out) = ordered_results.lock() {
                        out.sort_unstable_by_key(|(idx, _, _)| *idx);
                        if let Ok(mut snap) = job.snapshot.lock() {
                            for (_, pair, was_overwritten) in out.drain(..) {
                                if was_overwritten {
                                    snap.overwritten_destinations.push(pair.to.clone());
                                }
                                snap.completed.push(pair);
                            }
                        }
                    }

                    if let Ok(mut guard) = first_err.lock()
                        && let Some((src_path, stop)) = guard.take()
                    {
                        match stop {
                            TransferStop::Cancelled => {
                                if let Ok(mut snap) = job.snapshot.lock() {
                                    snap.state = TransferJobState::Cancelled;
                                }
                            }
                            TransferStop::Error(msg) => {
                                if let Ok(mut snap) = job.snapshot.lock() {
                                    snap.error = Some(format!("“{src_path}”: {msg}"));
                                    snap.state = TransferJobState::Error;
                                }
                            }
                        }
                        return;
                    }

                    if job.cancel.load(Ordering::Acquire) {
                        if let Ok(mut snap) = job.snapshot.lock() {
                            snap.state = TransferJobState::Cancelled;
                        }
                        return;
                    }

                    job.transferred_bytes.store(grand_total, Ordering::Relaxed);
                    if let Ok(mut snap) = job.snapshot.lock() {
                        snap.state = TransferJobState::Done;
                    }
                    return;
                }
            }
            TopPlanOutcome::FallbackSequential => {}
        }
    }

    // Sequential fallback (small batches, same-drive renames, or duplicate overwrite collisions).
    // Individual large folders copied here still parallelize their internal files automatically.
    let mut buf = vec![0u8; CHUNK_SIZE];
    for (idx, item) in items.iter().enumerate() {
        let name = Path::new(&item.source)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| item.source.clone());
        if let Ok(mut snap) = job.snapshot.lock() {
            snap.current_name = name;
        }

        let item_bytes = item_sizes.get(idx).copied().unwrap_or(0);
        match transfer_one_chunked(
            &item.source,
            &dest_dir,
            kind,
            item.policy,
            item_bytes,
            &mut buf,
            &job.transferred_bytes,
            &job.pause,
            &job.cancel,
        ) {
            Ok(Some((pair, was_overwritten))) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    if was_overwritten {
                        snap.overwritten_destinations.push(pair.to.clone());
                    }
                    snap.completed.push(pair);
                    snap.processed_items += 1;
                }
            }
            Ok(None) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.skipped_count += 1;
                    snap.processed_items += 1;
                }
            }
            Err(TransferStop::Cancelled) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.state = TransferJobState::Cancelled;
                }
                return;
            }
            Err(TransferStop::Error(msg)) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.error = Some(format!("“{}”: {msg}", item.source));
                    snap.state = TransferJobState::Error;
                }
                return;
            }
        }
    }

    job.transferred_bytes.store(grand_total, Ordering::Relaxed);
    if let Ok(mut snap) = job.snapshot.lock() {
        snap.state = TransferJobState::Done;
    }
}

pub fn start_transfer_job(
    items: Vec<TransferPlanItem>,
    dest_dir: String,
    kind: TransferKind,
) -> Result<u32, String> {
    let dest = PathBuf::from(&dest_dir);
    if !dest.is_dir() {
        return Err(format!("Destination “{dest_dir}” is not a directory."));
    }
    let job_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let first_name = items
        .first()
        .and_then(|item| Path::new(&item.source).file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    let job = Arc::new(TransferJob {
        id: job_id,
        total_items: items.len() as u32,
        cancel: Arc::new(AtomicBool::new(false)),
        pause: Arc::new((Mutex::new(false), Condvar::new())),
        total_bytes: Arc::new(AtomicU64::new(0)),
        transferred_bytes: Arc::new(AtomicU64::new(0)),
        snapshot: Mutex::new(JobSnapshot {
            state: TransferJobState::Running,
            processed_items: 0,
            current_name: first_name,
            completed: Vec::new(),
            overwritten_destinations: Vec::new(),
            skipped_count: 0,
            error: None,
        }),
    });

    if let Ok(mut guard) = jobs_map().lock() {
        guard.insert(job_id, Arc::clone(&job));
    }

    std::thread::spawn(move || {
        run_transfer_job(job, items, dest, kind);
    });

    Ok(job_id)
}

pub fn poll_transfer_job(job_id: u32) -> Option<TransferJobProgress> {
    let job = jobs_map()
        .lock()
        .ok()
        .and_then(|guard| guard.get(&job_id).cloned())?;
    let snap = job.snapshot.lock().ok()?;
    Some(TransferJobProgress {
        job_id: job.id,
        state: snap.state,
        total_bytes: job.total_bytes.load(Ordering::Relaxed) as f64,
        transferred_bytes: job.transferred_bytes.load(Ordering::Relaxed) as f64,
        total_items: job.total_items,
        processed_items: snap.processed_items,
        current_name: snap.current_name.clone(),
        completed: snap.completed.clone(),
        overwritten_destinations: snap.overwritten_destinations.clone(),
        skipped_count: snap.skipped_count,
        error: snap.error.clone(),
    })
}

pub fn pause_transfer_job(job_id: u32) {
    if let Ok(guard) = jobs_map().lock()
        && let Some(job) = guard.get(&job_id)
    {
        if let Ok(mut paused) = job.pause.0.lock() {
            *paused = true;
        }
        if let Ok(mut snap) = job.snapshot.lock()
            && snap.state == TransferJobState::Running
        {
            snap.state = TransferJobState::Paused;
        }
    }
}

pub fn resume_transfer_job(job_id: u32) {
    if let Ok(guard) = jobs_map().lock()
        && let Some(job) = guard.get(&job_id)
    {
        if let Ok(mut paused) = job.pause.0.lock() {
            *paused = false;
        }
        if let Ok(mut snap) = job.snapshot.lock()
            && snap.state == TransferJobState::Paused
        {
            snap.state = TransferJobState::Running;
        }
        job.pause.1.notify_all();
    }
}

pub fn cancel_transfer_job(job_id: u32) {
    if let Ok(guard) = jobs_map().lock()
        && let Some(job) = guard.get(&job_id)
    {
        signal_cancel(job);
    }
}

pub fn release_transfer_job(job_id: u32) {
    if let Ok(mut guard) = jobs_map().lock()
        && let Some(job) = guard.remove(&job_id)
    {
        signal_cancel(&job);
    }
}

pub fn cancel_all_transfer_jobs() {
    if let Ok(mut guard) = jobs_map().lock() {
        for (_, job) in guard.drain() {
            signal_cancel(&job);
        }
    }
}
