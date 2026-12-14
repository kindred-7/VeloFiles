// Bounded, concurrency-limited async thumbnail cache for entries whose poster comes from Windows
// Shell (videos, plus any format an installed codec or thumbnail pack provides). The shell returns
// the same image File Explorer shows, via `OsShell.fileThumbnail`, as a small base64 JPEG data URI.
import { signal } from "nsh";
import { OsShell } from "os-shell";

const MAX_CACHE_ENTRIES = 240;
const MAX_FAILED_ENTRIES = 512;
const MAX_CONCURRENCY = 2;

/** Grid cells are at most ~128 logical px, so 256 covers 2x displays without wasting cache. */
export const GRID_THUMBNAIL_EDGE = 256;
/** The Details pane header is much larger and benefits from a sharper poster. */
export const DETAILS_THUMBNAIL_EDGE = 512;

export type ShellThumbnailState = { status: "ready"; url: string } | { status: "failed" };

interface PendingJob {
  key: string;
  path: string;
  maxEdge: number;
}

const readyCache = new Map<string, { status: "ready"; url: string }>();
const failedCache = new Map<string, { status: "failed" }>();
const inFlight = new Set<string>();
const queue: PendingJob[] = [];
let activeCount = 0;

const _version = signal(0);

/** Reactive signal incremented whenever any queued shell thumbnail settles. */
export const shellThumbCacheVersion = () => _version();

export function shellThumbCacheKey(
  path: string,
  modifiedMs: number,
  size: number,
  maxEdge: number,
): string {
  return `${path.toLowerCase()}\0${modifiedMs}\0${size}\0${maxEdge}`;
}

export function getCachedShellThumbnail(key: string): ShellThumbnailState | undefined {
  const ready = readyCache.get(key);
  if (ready) {
    // Refresh LRU recency
    readyCache.delete(key);
    readyCache.set(key, ready);
    return ready;
  }
  const failed = failedCache.get(key);
  if (failed) {
    failedCache.delete(key);
    failedCache.set(key, failed);
    return failed;
  }
  return undefined;
}

function storeResult(key: string, value: ShellThumbnailState) {
  if (value.status === "ready") {
    failedCache.delete(key);
    if (readyCache.has(key)) {
      readyCache.delete(key);
    } else if (readyCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = readyCache.keys().next().value;
      if (oldest !== undefined) readyCache.delete(oldest);
    }
    readyCache.set(key, value);
  } else {
    readyCache.delete(key);
    if (failedCache.has(key)) {
      failedCache.delete(key);
    } else if (failedCache.size >= MAX_FAILED_ENTRIES) {
      const oldest = failedCache.keys().next().value;
      if (oldest !== undefined) failedCache.delete(oldest);
    }
    failedCache.set(key, value);
  }
  _version.update((n) => n + 1);
}

/** Releases cached thumbnail data URIs when the app trims idle memory in the background tray. */
export function trimShellThumbnailCache(): void {
  if (readyCache.size === 0 && failedCache.size === 0) return;
  readyCache.clear();
  failedCache.clear();
  _version.update((n) => n + 1);
}

function pumpQueue() {
  while (activeCount < MAX_CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    activeCount += 1;
    void OsShell.fileThumbnail(job.path, job.maxEdge)
      .then((url) => {
        storeResult(job.key, url ? { status: "ready", url } : { status: "failed" });
      })
      .catch(() => {
        storeResult(job.key, { status: "failed" });
      })
      .finally(() => {
        inFlight.delete(job.key);
        activeCount -= 1;
        pumpQueue();
      });
  }
}

/** Queues a background Windows Shell thumbnail extraction for a local file. */
export function requestShellThumbnail(
  path: string,
  modifiedMs: number,
  size: number,
  maxEdge: number,
): void {
  const key = shellThumbCacheKey(path, modifiedMs, size, maxEdge);
  if (readyCache.has(key) || failedCache.has(key) || inFlight.has(key)) return;
  inFlight.add(key);
  queue.push({ key, path, maxEdge });
  pumpQueue();
}

export function markShellThumbnailFailed(
  path: string,
  modifiedMs: number,
  size: number,
  maxEdge: number,
): void {
  storeResult(shellThumbCacheKey(path, modifiedMs, size, maxEdge), { status: "failed" });
}
