use super::copy::{CHUNK_SIZE, execute_planned_target, transfer_one_chunked};
use super::planner::{
    PARALLEL_MIN_TASKS, TopPlanOutcome, choose_transfer_workers, estimate_copy_bytes,
    plan_parallel_top_tasks,
};
use super::{TransferJob, TransferStop};
use crate::types::{TransferJobState, TransferKind, TransferPair, TransferPlanItem};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub(super) fn run_transfer_job(
    job: Arc<TransferJob>,
    items: Vec<TransferPlanItem>,
    dest_dir: PathBuf,
    kind: TransferKind,
) {
    let mut item_sizes = Vec::with_capacity(items.len());
    let mut grand_total = 0u64;
    let mut has_copy_work = false;
    for item in &items {
        let bytes = match estimate_copy_bytes(item, &dest_dir, kind, &job) {
            Ok(None) => {
                item_sizes.push(0);
                continue;
            }
            Ok(Some(bytes)) => bytes,
            Err(TransferStop::Cancelled) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.state = TransferJobState::Cancelled;
                }
                return;
            }
            // An estimate failure must not replace the per-item transfer error.
            Err(TransferStop::Error(_)) => 0,
            Err(TransferStop::SkipItem) => unreachable!("sizing cannot skip a link"),
        };
        has_copy_work = true;
        item_sizes.push(bytes);
        grand_total = grand_total.saturating_add(bytes);
    }
    job.total_bytes.store(grand_total, Ordering::Relaxed);

    // Pass 2: multi-threaded work-stealing pool for bulk copies and cross-drive moves.
    if has_copy_work && items.len() >= PARALLEL_MIN_TASKS {
        match plan_parallel_top_tasks(&items, &item_sizes, &dest_dir, &job.pause, &job.cancel) {
            TopPlanOutcome::Stopped(TransferStop::SkipItem) => {
                unreachable!("planning cannot skip a link")
            }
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
                skipped_sources,
                active_bytes,
            } => {
                let workers = choose_transfer_workers(tasks.len(), active_bytes);
                if workers > 1 {
                    if !skipped_sources.is_empty()
                        && let Ok(mut snap) = job.snapshot.lock()
                    {
                        snap.processed_items += skipped_sources.len() as u32;
                        snap.skipped_sources = skipped_sources;
                    }

                    // Dispatch indices largest-first (LPT) so large items start immediately.
                    let mut dispatch_order: Vec<usize> = (0..tasks.len()).collect();
                    dispatch_order
                        .sort_unstable_by(|&a, &b| tasks[b].item_bytes.cmp(&tasks[a].item_bytes));

                    let next_pos = AtomicUsize::new(0);
                    let abort = AtomicBool::new(false);
                    let first_err: Mutex<Option<(String, TransferStop)>> = Mutex::new(None);
                    let ordered_results: Mutex<Vec<(usize, TransferPair, bool)>> =
                        Mutex::new(Vec::with_capacity(tasks.len()));

                    let tasks_ref = &tasks;
                    let dispatch_ref = &dispatch_order;
                    let job_ref = &job;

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
                                    kind,
                                    task.overwrite,
                                    task.item_bytes,
                                    &mut buf,
                                    job_ref,
                                    Some(&abort),
                                    false,
                                );

                                match res {
                                    Ok(pair) => {
                                        if let Ok(mut out) = ordered_results.lock() {
                                            out.push((task.order_idx, pair, task.overwrite));
                                        }
                                        if let Ok(mut snap) = job_ref.snapshot.lock() {
                                            snap.processed_items += 1;
                                        }
                                    }
                                    Err(TransferStop::SkipItem) => {
                                        if let Ok(mut snap) = job_ref.snapshot.lock() {
                                            snap.skipped_sources.push(task.source.clone());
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
                            TransferStop::SkipItem => unreachable!("skips do not abort workers"),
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
            &job,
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
            Ok(None) | Err(TransferStop::SkipItem) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.skipped_sources.push(item.source.clone());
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

    if let Ok(mut snap) = job.snapshot.lock() {
        snap.state = TransferJobState::Done;
    }
}
