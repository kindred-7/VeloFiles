import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import {
  beginOperation,
  removeActiveTransfer,
  upsertActiveTransfer,
  type ActiveTransferKind,
} from "./actionsCore";
import {
  getBackgroundTask,
  registerTask,
  type TaskOptions,
  type TaskResult,
} from "./backgroundTasks";

interface JobProgress {
  state: string;
  totalBytes: number;
  totalItems: number;
  processedItems: number;
  currentName: string;
}

function controls(kind: ActiveTransferKind, jobId: number): TaskOptions {
  switch (kind) {
    case "compress":
    case "extract":
      return {
        cancel: () => FileSystem.cancelArchiveJob(jobId),
        release: () => FileSystem.releaseArchiveJob(jobId),
      };
    case "delete":
      return {
        cancel: () => FileSystem.cancelDeleteJob(jobId),
        release: () => FileSystem.releaseDeleteJob(jobId),
      };
    case "trash":
      return {
        cancel: () => OsShell.cancelTrashJob(jobId),
        release: () => OsShell.releaseTrashJob(jobId),
      };
    default:
      return {
        pause: () => FileSystem.pauseTransferJob(jobId),
        resume: () => FileSystem.resumeTransferJob(jobId),
        cancel: () => FileSystem.cancelTransferJob(jobId),
        release: () => FileSystem.releaseTransferJob(jobId),
      };
  }
}

// Deletion owns one parent operation across the recycle-bin fallback prompt.
// Keep polling after a cancel request to collect partially completed transfers.
export async function runFileJob<T extends JobProgress>(options: {
  kind: ActiveTransferKind;
  start: () => number | Promise<number>;
  label?: string;
  windowId: string;
  destDir: string;
  targetLabel?: string;
  poll: (jobId: number) => T | null | Promise<T | null>;
  bytes: (snap: T) => number;
  onProgress?: (snap: T, jobId: number, cancel: () => void) => Promise<void> | undefined;
  failed?: (snap: T) => boolean;
  retrying?: (snap: T) => boolean;
}): Promise<T | null> {
  const { kind, windowId, destDir, targetLabel } = options;
  const register = kind === "trash" || kind === "delete" ? registerTask : beginOperation;
  let native: TaskOptions | undefined;
  const transfer = kind === "copy" || kind === "move";
  const task = register(kind, {
    priority: "foreground",
    windowId,
    transferBanner: true,
    destination: transfer ? destDir : undefined,
    label: options.label || targetLabel || destDir,
    pause: transfer ? () => native?.pause?.() : undefined,
    resume: transfer ? () => native?.resume?.() : undefined,
    cancel: () => native?.cancel?.(),
    release: () => native?.release?.(),
  });
  let outcome: TaskResult = "failed";
  let retrying = false;
  try {
    if (!(await task.ready) || task.disposed || task.status === "cancelling") {
      outcome = "cancelled";
      return null;
    }
    const started = options.start();
    const jobId = typeof started === "number" ? started : await started;
    native = controls(kind, jobId);
    if (task.disposed) {
      try {
        native.cancel?.();
      } finally {
        native.release?.();
      }
      return null;
    }
    let lastTick = Date.now();
    let activeMs = 0;
    while (true) {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      if (task.disposed) return null;
      const snap = await options.poll(jobId);
      if (task.disposed || !snap) {
        outcome = "cancelled";
        return null;
      }
      if (snap.state !== "running" && snap.state !== "paused") {
        retrying = options.retrying?.(snap) ?? false;
        const failed = !retrying && (snap.state === "error" || options.failed?.(snap));
        outcome = failed ? "failed" : snap.state === "cancelled" ? "cancelled" : "completed";
        return snap;
      }
      if (options.onProgress) {
        const cancel = () => {
          if (task.cancel) task.cancel();
          else native?.cancel?.();
        };
        const decision = options.onProgress(snap, jobId, cancel);
        if (decision) {
          await decision;
          // The next poll reports cancellation or the next pending decision.
          lastTick = Date.now();
          continue;
        }
      }
      const now = Date.now();
      const paused = snap.state === "paused";
      if (!paused) activeMs += Math.max(0, now - lastTick);
      lastTick = now;
      const transferredBytes = options.bytes(snap);
      const { totalBytes, totalItems, processedItems, currentName } = snap;
      if (totalBytes > 0) task.report(transferredBytes, totalBytes, paused);
      else task.report(processedItems, totalItems, paused);
      upsertActiveTransfer({
        taskKey: task.id,
        windowId,
        jobId,
        kind,
        destDir,
        targetLabel,
        totalBytes,
        transferredBytes,
        totalItems,
        processedItems,
        currentName,
        bytesPerSec: paused ? 0 : transferredBytes / Math.max(0.05, activeMs / 1000),
        paused,
        cancelling: getBackgroundTask(task.id)?.status === "cancelling",
      });
    }
  } finally {
    try {
      removeActiveTransfer(task.id);
    } finally {
      task.finish(outcome, retrying);
    }
  }
}
