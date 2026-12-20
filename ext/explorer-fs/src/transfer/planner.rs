use super::{TransferJob, TransferStop, wait_if_paused};
use crate::ops::{
    CopyEntry, copy_metadata, entry_exists, same_existing_path, unique_destination, walk_copy_tree,
};
use crate::types::{ConflictPolicy, TransferKind, TransferPlanItem};
use std::collections::HashSet;
use std::fs;
#[cfg(windows)]
use std::path::Component;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Condvar, Mutex};

pub(super) const PARALLEL_MIN_TASKS: usize = 4;
const PARALLEL_MIN_FILES_ANY_SIZE: usize = 16;
const PARALLEL_MIN_BYTES: u64 = 4 * 1024 * 1024;
const PARALLEL_MAX_WORKERS: usize = 6;

pub(super) fn choose_transfer_workers(task_count: usize, total_bytes: u64) -> usize {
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

/// Scheduling hint only. A drive can contain mounted volumes, so the actual
/// rename result still decides whether a move needs to copy data.
pub(super) fn is_same_volume(src: &Path, dst: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::Prefix::{Disk, UNC, VerbatimDisk, VerbatimUNC};
        let (Some(Component::Prefix(a)), Some(Component::Prefix(b))) =
            (src.components().next(), dst.components().next())
        else {
            return false;
        };
        match (a.kind(), b.kind()) {
            (Disk(x) | VerbatimDisk(x), Disk(y) | VerbatimDisk(y)) => x.eq_ignore_ascii_case(&y),
            (
                UNC(host, share) | VerbatimUNC(host, share),
                UNC(other_host, other_share) | VerbatimUNC(other_host, other_share),
            ) => host.eq_ignore_ascii_case(other_host) && share.eq_ignore_ascii_case(other_share),
            _ => a.as_os_str().eq_ignore_ascii_case(b.as_os_str()),
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let src_dev = fs::symlink_metadata(src).ok().map(|m| m.dev());
        let dst_dev = fs::metadata(dst).ok().map(|m| m.dev());
        matches!((src_dev, dst_dev), (Some(a), Some(b)) if a == b)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (src, dst);
        false
    }
}

fn measure_path_bytes(
    path: &Path,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
) -> Result<u64, TransferStop> {
    wait_if_paused(pause, cancel, None)?;
    match copy_metadata(path)? {
        CopyEntry::Directory => {}
        CopyEntry::File(size) => return Ok(size),
        CopyEntry::Link => return Ok(0),
    }
    let mut total = 0u64;
    walk_copy_tree(
        path,
        || wait_if_paused(pause, cancel, None),
        |_, meta| {
            if let CopyEntry::File(size) = meta {
                total = total.saturating_add(size);
            }
            Ok(())
        },
    )?;
    Ok(total)
}

pub(super) struct PlannedTopTask {
    pub(super) order_idx: usize,
    pub(super) source: String,
    pub(super) dst: PathBuf,
    pub(super) overwrite: bool,
    pub(super) item_bytes: u64,
    pub(super) display_name: String,
}

pub(super) enum TopPlanOutcome {
    Ready {
        tasks: Vec<PlannedTopTask>,
        skipped_sources: Vec<String>,
        active_bytes: u64,
    },
    FallbackSequential,
    Stopped(TransferStop),
}

/// Pre-plans non-conflicting destinations for multi-item batch transfers so worker threads
/// can copy/move concurrently without contending on the same destination filename.
pub(super) fn plan_parallel_top_tasks(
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
    let mut skipped_sources = Vec::new();
    let mut active_bytes = 0u64;

    for (idx, item) in items.iter().enumerate() {
        if let Err(stop) = wait_if_paused(pause, cancel, None) {
            return TopPlanOutcome::Stopped(stop);
        }
        let src = Path::new(&item.source);
        let Ok(meta) = fs::symlink_metadata(src) else {
            return TopPlanOutcome::FallbackSequential;
        };
        let Some(name_os) = src.file_name() else {
            return TopPlanOutcome::FallbackSequential;
        };
        let display_name = name_os.to_string_lossy().into_owned();
        if meta.is_dir() && matches!(copy_metadata(src), Ok(CopyEntry::Directory)) {
            let Ok(orig_canon) = src.canonicalize() else {
                return TopPlanOutcome::FallbackSequential;
            };
            if dest_canon.starts_with(&orig_canon) {
                return TopPlanOutcome::FallbackSequential;
            }
        }

        let exact_dst = dest_dir.join(name_os);
        let exact_key = exact_dst.to_string_lossy().to_ascii_lowercase();
        let exists_on_disk = match entry_exists(&exact_dst) {
            Ok(exists) => exists,
            Err(e) => return TopPlanOutcome::Stopped(TransferStop::Error(e)),
        };
        let already_reserved = reserved_paths.contains(&exact_key);
        let item_bytes = item_sizes.get(idx).copied().unwrap_or(0);

        let (dst, overwrite) = if !exists_on_disk && !already_reserved {
            (exact_dst, false)
        } else {
            match item.policy {
                ConflictPolicy::Skip => {
                    skipped_sources.push(item.source.clone());
                    continue;
                }
                ConflictPolicy::KeepBoth => {
                    match unique_destination(dest_dir, &display_name, Some(&reserved_paths)) {
                        Ok(unique) => (unique, false),
                        Err(e) => return TopPlanOutcome::Stopped(TransferStop::Error(e)),
                    }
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
        skipped_sources,
        active_bytes,
    }
}

/// None means no data copy is anticipated. Keep zero-byte copies distinct
/// so a batch of empty files can still use the parallel planner.
pub(super) fn estimate_copy_bytes(
    item: &TransferPlanItem,
    dest_dir: &Path,
    kind: TransferKind,
    job: &TransferJob,
) -> Result<Option<u64>, TransferStop> {
    wait_if_paused(&job.pause, &job.cancel, None)?;
    let src = Path::new(&item.source);
    if matches!(kind, TransferKind::Move) && is_same_volume(src, dest_dir) {
        return Ok(None);
    }
    if matches!(item.policy, ConflictPolicy::Skip)
        && let Some(name) = src.file_name()
        && entry_exists(&dest_dir.join(name))?
    {
        return Ok(None);
    }
    measure_path_bytes(src, &job.pause, &job.cancel).map(Some)
}
