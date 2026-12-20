use super::planner::choose_transfer_workers;
use super::{TransferJob, TransferStop, wait_if_paused};
use crate::copy_snapshot::CopyLog;
use crate::ops::{
    CopyEntry, copy_metadata, copy_options, resolve_transfer_target, transfer_target,
    walk_copy_tree,
};
use crate::types::{ConflictPolicy, TransferKind, TransferPair};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};

pub(super) const CHUNK_SIZE: usize = 256 * 1024;

fn copy_file_chunked(
    src: &Path,
    dst: &Path,
    buf: &mut [u8],
    transferred: &AtomicU64,
    pause: &(Mutex<bool>, Condvar),
    cancel: &AtomicBool,
    abort: Option<&AtomicBool>,
    log: &CopyLog<'_>,
) -> Result<(), TransferStop> {
    wait_if_paused(pause, cancel, abort)?;
    // A queued file may have become a link since the planning pass.
    if !matches!(copy_metadata(src)?, CopyEntry::File(_)) {
        return Err(TransferStop::Error(format!(
            "Source file changed: “{}”",
            src.display()
        )));
    }
    let pending = log.begin(src);
    let mut reader = copy_options()
        .read(true)
        .open(src)
        .map_err(|e| TransferStop::Error(format!("Could not read “{}”: {e}", src.display())))?;
    let mut writer = copy_options()
        .write(true)
        .create_new(true)
        .open(dst)
        .map_err(|e| TransferStop::Error(format!("Could not create file: {e}")))?;

    let mut content = matches!(log, CopyLog::Undo(_)).then(blake3::Hasher::new);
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
            if let Some(hash) = &mut content {
                hash.update(&buf[..read_len]);
            }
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
    pending.finish(dst, content.map(|hash| hash.finalize()));
    Ok(())
}

struct FileCopyTask {
    src: PathBuf,
    dst: PathBuf,
    size: u64,
}

pub(super) fn copy_recursive_chunked(
    src: &Path,
    dst: &Path,
    buf: &mut [u8],
    job: &TransferJob,
    item_bytes: u64,
    abort: Option<&AtomicBool>,
    allow_parallel: bool,
    log: &CopyLog<'_>,
) -> Result<(), TransferStop> {
    let transferred = job.transferred_bytes.as_ref();
    let pause = job.pause.as_ref();
    let cancel = job.cancel.as_ref();
    wait_if_paused(pause, cancel, abort)?;
    match copy_metadata(src)? {
        CopyEntry::Directory => {}
        CopyEntry::Link => {
            return crate::copy_link::copy(src, dst, log)
                .or_else(|e| job.link_failure(src, Some(src), e, abort));
        }
        CopyEntry::File(size) => {
            if item_bytes == 0 {
                job.total_bytes.fetch_add(size, Ordering::Relaxed);
            }
            return copy_file_chunked(src, dst, buf, transferred, pause, cancel, abort, log);
        }
    }

    let mut dirs = Vec::new();
    let mut links = Vec::new();
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    walk_copy_tree(
        src,
        || wait_if_paused(pause, cancel, abort),
        |child, meta| {
            let target = dst.join(child.strip_prefix(src).map_err(|e| e.to_string())?);
            match meta {
                CopyEntry::Directory => dirs.push((child.to_owned(), target)),
                CopyEntry::Link => links.push((child.to_owned(), target)),
                CopyEntry::File(size) => {
                    total_bytes = total_bytes.saturating_add(size);
                    files.push(FileCopyTask {
                        src: child.to_owned(),
                        dst: target,
                        size,
                    });
                }
            }
            Ok(())
        },
    )?;

    // A predicted rename can cross a mount point. Reuse the copy plan's
    // size before dispatching workers instead of scanning the tree again.
    if item_bytes == 0 {
        job.total_bytes.fetch_add(total_bytes, Ordering::Relaxed);
    }

    let pending = log.begin(src);
    fs::create_dir(dst)
        .map_err(|e| TransferStop::Error(format!("Could not create directory: {e}")))?;

    pending.finish(dst, None);
    let copied = (|| -> Result<(), TransferStop> {
        for (source, dir) in &dirs {
            let pending = log.begin(source);
            wait_if_paused(pause, cancel, abort)?;
            fs::create_dir(dir)
                .map_err(|e| TransferStop::Error(format!("Could not create directory: {e}")))?;
            pending.finish(dir, None);
        }

        // Never create descendants below a link. Resolve failures before starting
        // file workers, so skipping an overwrite can still restore its backup.
        for (source, target) in &links {
            wait_if_paused(pause, cancel, abort)?;
            if let Err(err) = crate::copy_link::copy(source, target, log) {
                let skip_item = (!matches!(log, CopyLog::Undo(_))).then_some(src);
                let decision = job.link_failure(source, skip_item, err, abort);
                if matches!(decision, Err(TransferStop::SkipItem)) {
                    // Links are created before any file bytes are transferred.
                    let reserved = if item_bytes == 0 {
                        total_bytes
                    } else {
                        item_bytes
                    };
                    job.total_bytes.fetch_sub(reserved, Ordering::Relaxed);
                }
                decision?;
            }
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
                    log,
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
                    log,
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
        if let Err(err) = fs::remove_dir_all(dst) {
            return Err(TransferStop::Error(format!(
                "{stop}. Could not clean up “{}”: {err}",
                dst.display()
            )));
        }
        return Err(stop);
    }
    Ok(())
}

pub(super) fn execute_planned_target(
    src: &Path,
    dst: &Path,
    kind: TransferKind,
    overwrite: bool,
    item_bytes: u64,
    buf: &mut [u8],
    job: &TransferJob,
    abort: Option<&AtomicBool>,
    allow_parallel: bool,
) -> Result<TransferPair, TransferStop> {
    wait_if_paused(&job.pause, &job.cancel, abort)?;
    let mut copied = false;
    let (cleanup, copy_snapshot) = transfer_target(src, dst, kind, overwrite, |log| {
        copied = true;
        copy_recursive_chunked(src, dst, buf, job, item_bytes, abort, allow_parallel, log)
    })?;
    if !copied && item_bytes > 0 {
        // Different prefixes can also refer to the same volume.
        job.total_bytes.fetch_sub(item_bytes, Ordering::Relaxed);
    }
    Ok(TransferPair {
        from: src.to_string_lossy().into_owned(),
        to: dst.to_string_lossy().into_owned(),
        copy_snapshot,
        cleanup,
    })
}

pub(super) fn transfer_one_chunked(
    src_str: &str,
    dest: &Path,
    kind: TransferKind,
    policy: ConflictPolicy,
    item_bytes: u64,
    buf: &mut [u8],
    job: &TransferJob,
) -> Result<Option<(TransferPair, bool)>, TransferStop> {
    wait_if_paused(&job.pause, &job.cancel, None)?;
    let src = Path::new(src_str);
    let Some((dst, overwrite)) = resolve_transfer_target(src, dest, policy)? else {
        return Ok(None);
    };
    let pair =
        execute_planned_target(src, &dst, kind, overwrite, item_bytes, buf, job, None, true)?;
    Ok(Some((pair, overwrite)))
}
