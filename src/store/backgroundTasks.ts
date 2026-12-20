import { signal } from "nsh";
import { logWarn } from "../logger";
import { currentWindowId, tasksForWindow } from "./windows";

import { createTaskScheduler, MAX_TASKS, MIN_TASKS, type TaskPriority } from "./taskScheduler";
import { loadTaskLimit, saveTaskLimit } from "./taskSettings";

// Visibility is independent of scheduling priority. In particular, manual
// update checks run in the foreground but have their own UI.
const userOperations = {
  copy: true,
  move: true,
  compress: true,
  extract: true,
  delete: true,
  trash: true,
  history: true,
  hardlink: true,
  folderSize: true,
  diskScan: true,
  dedupeScan: true,
  gitStatus: false,
  searchIndex: false,
  updateCheck: false,
  updateDownload: false,
  operation: false,
} as const;
export type TaskKind = keyof typeof userOperations;
export type TaskResult = "completed" | "failed" | "cancelled";
export type TaskStatus = "queued" | "running" | "paused" | "cancelling" | TaskResult;

export interface TaskOptions {
  id?: string;
  blocksQuit?: boolean;
  // Only a task that starts work acquires a slot. Parent operations and
  // observers of an existing service must not acquire a second slot.
  priority?: TaskPriority;
  label?: string;
  windowId?: string;
  // The live transfer row takes over once a queued native job starts.
  transferBanner?: boolean;
  destination?: string;
  hidden?: boolean;
  pause?: () => void;
  resume?: () => void;
  cancel?: () => void;
  release?: () => void;
  onFinish?: (result: TaskResult) => void;
}

export interface BackgroundTask {
  readonly id: string;
  readonly kind: TaskKind;
  readonly status: TaskStatus;
  readonly priority?: TaskPriority;
  readonly label?: string;
  readonly windowId: string;
  readonly inline: boolean;
  readonly ready: Promise<boolean>;
  readonly progress?: number;
  readonly disposed: boolean;
  readonly blocksQuit: boolean;
  pause?: () => void;
  resume?: () => void;
  cancel?: () => void;
  report(done: number, total: number, paused?: boolean): void;
  finish(result: TaskResult, retrying?: boolean): void;
  dispose(): void;
}

const scheduler = createTaskScheduler();
scheduler.suspend();
export const taskSettingsReady = loadTaskLimit(scheduler.setLimit).finally(scheduler.resume);

export function setTaskLimit(n: number) {
  if (!Number.isInteger(n) || n < MIN_TASKS || n > MAX_TASKS) return;
  saveTaskLimit(n);
  scheduler.setLimit(n);
}

// Keep display data for this session only. A finished job must release its
// native handle, scheduler slot and quit blocker even while its row is visible.
export interface FinishedTask {
  id: string;
  windowId: string;
  kind: TaskKind;
  label?: string;
  status: TaskResult;
}
const MAX_FINISHED_TASKS = 50;
const finished = signal<FinishedTask[]>([]);
export const finishedTasks = () => tasksForWindow(finished());

export function clearFinishedTasks() {
  const visible = new Set(finishedTasks());
  finished.update((items) => items.filter((item) => !visible.has(item)));
}

const revision = signal(0);
let progressTimer: ReturnType<typeof setTimeout> | null = null;

const tasks = new Map<string, BackgroundTask>();
let serial = 0;
const blockingCount = signal(0);

// Only user operations need a quit prompt. Rebuildable caches and scans can be discarded.
export const blockingTaskCount = () => blockingCount();
export const getBackgroundTask = (id: string) => tasks.get(id);
// File jobs have a detailed progress row once started. Disk scans already
// show live progress and controls in their own view.
export function inlineTasks(): readonly BackgroundTask[] {
  revision();
  return tasksForWindow(Array.from(tasks.values()).filter((task) => task.inline));
}

function displayName(path?: string) {
  return path?.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 120);
}

export function registerTask(kind: TaskKind, options: TaskOptions = {}): BackgroundTask {
  const id = options.id ?? `task:${++serial}`;
  if (tasks.has(id)) throw new Error(`Task already registered: ${id}`);
  // Store only a short display name, never a full path, password or native error.
  const source = displayName(options.label);
  const destination = displayName(options.destination);
  const label =
    source && destination && source !== destination ? `${source} → ${destination}` : source;
  let status: TaskStatus = options.priority ? "queued" : "running";
  let grant!: (ready: boolean) => void;
  const ready = new Promise<boolean>((resolve) => {
    grant = resolve;
  });
  let releaseSlot: (() => void) | undefined;
  let progress: number | undefined;
  const hidden = !userOperations[kind] || !!options.hidden;
  const windowId = options.windowId ?? (hidden ? "" : currentWindowId());
  const inline = !hidden && kind !== "diskScan" && kind !== "dedupeScan";
  function notify() {
    if (inline) revision.update((n) => n + 1);
  }
  let disposed = false;
  const task: BackgroundTask = {
    id,
    kind,
    priority: options.priority,
    label,
    windowId,
    get inline() {
      return inline && (!options.transferBanner || status === "queued");
    },
    ready,
    blocksQuit: options.blocksQuit ?? false,
    get status() {
      return status;
    },
    get progress() {
      return progress;
    },
    get disposed() {
      return disposed;
    },
    report(done, total, paused) {
      if (disposed || status === "queued") return;
      progress = total > 0 ? Math.min(1, Math.max(0, done / total)) : undefined;
      if (paused !== undefined && status !== "cancelling") status = paused ? "paused" : "running";
      if (task.inline && !progressTimer)
        progressTimer = setTimeout(() => {
          progressTimer = null;
          notify();
        }, 120);
    },
    finish(result, retrying = false) {
      if (disposed) return;
      disposed = true;
      if (status === "queued") grant(false);
      status = result;
      tasks.delete(id);
      if (task.blocksQuit) blockingCount.update((n) => n - 1);
      try {
        options.release?.();
      } catch (err) {
        logWarn("tasks", `Could not release ${kind}`, err);
      } finally {
        releaseSlot?.();
        if (!hidden && !retrying) {
          finished.update((items) =>
            [{ id, windowId, kind, label, status: result }, ...items].slice(0, MAX_FINISHED_TASKS),
          );
        }
        notify();
        options.onFinish?.(result);
      }
    },
    dispose() {
      if (disposed) return;
      try {
        task.cancel?.();
      } finally {
        task.finish("cancelled");
      }
    },
  };
  if (options.pause && options.resume) {
    task.pause = () => {
      if (status !== "running") return;
      options.pause?.();
      status = "paused";
      notify();
    };
    task.resume = () => {
      if (status !== "paused") return;
      options.resume?.();
      status = "running";
      notify();
    };
  }
  if (options.cancel || options.priority) {
    task.cancel = () => {
      if (disposed || status === "cancelling") return;
      if (status === "queued") {
        task.finish("cancelled");
        return;
      }
      if (!options.cancel) return;
      const previous = status;
      status = "cancelling";
      try {
        options.cancel();
        notify();
      } catch (err) {
        if (!disposed) status = previous;
        throw err;
      }
    };
  }
  tasks.set(id, task);
  if (task.blocksQuit) blockingCount.update((n) => n + 1);
  function start() {
    status = "running";
    if (!options.cancel) task.cancel = undefined;
    grant(true);
    notify();
  }
  if (options.priority) {
    releaseSlot = scheduler.enqueue(options.priority, start);
    if (disposed) releaseSlot();
  } else start();
  if (status === "queued") notify();
  return task;
}

export function disposeBackgroundTasks() {
  // Never start a queued native job while tearing down the application.
  scheduler.suspend();
  try {
    for (const task of Array.from(tasks.values())) {
      try {
        task.dispose();
      } catch (err) {
        logWarn("tasks", `Could not stop ${task.kind}`, err);
      }
    }
    finished.set([]);
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = null;
  } finally {
    scheduler.resume();
  }
}
