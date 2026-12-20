//! Transfer job registration, progress snapshots and lifecycle controls.

mod copy;
mod planner;
#[cfg(all(test, any(windows, unix)))]
mod tests;
mod worker;

use crate::types::{
    TransferJobProgress, TransferJobState, TransferKind, TransferLinkIssue, TransferPair,
    TransferPlanItem,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use worker::run_transfer_job;

struct JobSnapshot {
    state: TransferJobState,
    processed_items: u32,
    current_name: String,
    completed: Vec<TransferPair>,
    overwritten_destinations: Vec<String>,
    skipped_sources: Vec<String>,
    skipped_links: u32,
    link_issue: Option<TransferLinkIssue>,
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
    interactive_links: bool,
    link_prompt: Mutex<()>,
    link_answer: Condvar,
}

#[derive(Debug)]
enum TransferStop {
    Cancelled,
    SkipItem,
    Error(String),
}

impl From<String> for TransferStop {
    fn from(message: String) -> Self {
        Self::Error(message)
    }
}

impl std::fmt::Display for TransferStop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SkipItem => f.write_str("Item skipped"),
            Self::Cancelled => f.write_str("Transfer cancelled"),
            Self::Error(message) => f.write_str(message),
        }
    }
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
    job.link_answer.notify_all();
}

static NEXT_JOB_ID: AtomicU32 = AtomicU32::new(1);
static JOBS: OnceLock<Mutex<HashMap<u32, Arc<TransferJob>>>> = OnceLock::new();

fn jobs_map() -> &'static Mutex<HashMap<u32, Arc<TransferJob>>> {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(test)]
fn new_transfer_job(job_id: u32, items: &[TransferPlanItem]) -> Arc<TransferJob> {
    make_transfer_job(job_id, items, false)
}

fn make_transfer_job(
    job_id: u32,
    items: &[TransferPlanItem],
    interactive_links: bool,
) -> Arc<TransferJob> {
    let first_name = items
        .first()
        .and_then(|item| Path::new(&item.source).file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    Arc::new(TransferJob {
        id: job_id,
        total_items: items.len() as u32,
        cancel: Arc::new(AtomicBool::new(false)),
        pause: Arc::new((Mutex::new(false), Condvar::new())),
        total_bytes: Arc::new(AtomicU64::new(0)),
        transferred_bytes: Arc::new(AtomicU64::new(0)),
        interactive_links,
        link_prompt: Mutex::new(()),
        link_answer: Condvar::new(),
        snapshot: Mutex::new(JobSnapshot {
            state: TransferJobState::Running,
            processed_items: 0,
            current_name: first_name,
            completed: Vec::new(),
            overwritten_destinations: Vec::new(),
            skipped_sources: Vec::new(),
            skipped_links: 0,
            link_issue: None,
            error: None,
        }),
    })
}

pub fn start_transfer_job(
    items: Vec<TransferPlanItem>,
    dest_dir: String,
    kind: TransferKind,
    interactive_links: bool,
) -> Result<u32, String> {
    let dest = PathBuf::from(&dest_dir);
    if !dest.is_dir() {
        return Err(format!("Destination “{dest_dir}” is not a directory."));
    }
    let job_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let job = make_transfer_job(job_id, &items, interactive_links);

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
        skipped_count: snap.skipped_sources.len() as u32,
        skipped_links: snap.skipped_links,
        link_issue: if job.cancel.load(Ordering::Acquire) {
            None
        } else {
            snap.link_issue.clone()
        },
        skipped_sources: match snap.state {
            TransferJobState::Running | TransferJobState::Paused => Vec::new(),
            _ => snap.skipped_sources.clone(),
        },
        error: snap.error.clone(),
    })
}

impl TransferJob {
    // Serialize prompts across top-level workers, without keeping the progress
    // mutex locked while waiting for the UI. An abort in a sibling also wakes us.
    fn link_failure(
        &self,
        src: &Path,
        skip_item: Option<&Path>,
        err: std::io::Error,
        abort: Option<&AtomicBool>,
    ) -> Result<(), TransferStop> {
        if !self.interactive_links {
            return Err(TransferStop::Error(format!(
                "Could not preserve link “{}”: {err}",
                src.display()
            )));
        }
        let _prompt = self.link_prompt.lock().unwrap_or_else(|e| e.into_inner());
        wait_if_paused(&self.pause, &self.cancel, abort)?;
        let mut snap = self.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        snap.link_issue = Some(TransferLinkIssue {
            path: src.to_string_lossy().into_owned(),
            error: err.to_string(),
            skip_item: skip_item.map(|path| path.to_string_lossy().into_owned()),
        });
        loop {
            if self.cancel.load(Ordering::Acquire)
                || abort.is_some_and(|a| a.load(Ordering::Acquire))
            {
                snap.link_issue = None;
                return Err(TransferStop::Cancelled);
            }
            if snap.link_issue.is_none() {
                if skip_item.is_some() {
                    return Err(TransferStop::SkipItem);
                }
                snap.skipped_links += 1;
                return Ok(());
            }
            snap = self
                .link_answer
                .wait_timeout(snap, std::time::Duration::from_millis(100))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    fn skip_link(&self) {
        let mut snap = self.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        snap.link_issue = None;
        self.link_answer.notify_one();
    }
}

pub fn skip_transfer_link(job_id: u32) {
    if let Ok(guard) = jobs_map().lock()
        && let Some(job) = guard.get(&job_id)
    {
        job.skip_link();
    }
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
