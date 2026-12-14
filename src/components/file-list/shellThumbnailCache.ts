// Bounded, concurrency-limited async thumbnail cache for entries whose poster comes from Windows
// Shell (videos, plus any format an installed codec or thumbnail pack provides). The shell returns
// the same image File Explorer shows, via `OsShell.fileThumbnail`, as a small base64 JPEG data URI.
import { signal } from "nsh";
import { OsShell } from "os-shell";

const MAX_CACHE_ENTRIES = 240;
const MAX_FAILED_ENTRIES = 512;
const MAX_INFOTIP_ENTRIES = 256;
const MAX_CONCURRENCY = 2;

/** Grid cells are at most ~128 logical px, so 256 covers 2x displays without wasting cache. */
export const GRID_THUMBNAIL_EDGE = 256;
/** The Details pane header is much larger and benefits from a sharper poster. */
export const DETAILS_THUMBNAIL_EDGE = 512;

export type ShellThumbnailState =
  | { status: "ready"; url: string; durationSecs?: number | null }
  | { status: "failed" };

interface PendingJob {
  key: string;
  path: string;
  maxEdge: number;
}

const readyCache = new Map<string, { status: "ready"; url: string; durationSecs?: number | null }>();
const failedCache = new Map<string, { status: "failed" }>();
const inFlight = new Set<string>();
const queue: PendingJob[] = [];
let activeCount = 0;

const _version = signal(0);

/** Reactive signal incremented whenever any queued shell thumbnail settles. */
export const shellThumbCacheVersion = () => _version();

/** Formats whole media seconds as `MM:SS` (or `H:MM:SS` for >= 1 hour). */
export function formatMediaDuration(secs: number): string {
  const total = Math.max(0, Math.floor(secs));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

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

/** Releases cached thumbnail data URIs and hover infotips when trimming idle memory in tray. */
export function trimShellThumbnailCache(): void {
  let changed = false;
  if (readyCache.size > 0 || failedCache.size > 0) {
    readyCache.clear();
    failedCache.clear();
    changed = true;
  }
  if (infoTipCache.size > 0) {
    infoTipCache.clear();
    _infoTipVersion.update((n) => n + 1);
  }
  if (changed) {
    _version.update((n) => n + 1);
  }
}

function pumpQueue() {
  while (activeCount < MAX_CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    activeCount += 1;
    const req =
      typeof OsShell.fileThumbnailInfo === "function"
        ? OsShell.fileThumbnailInfo(job.path, job.maxEdge).then((info) =>
            info?.uri
              ? ({
                  status: "ready",
                  url: info.uri,
                  durationSecs: info.durationSecs ?? null,
                } as const)
              : ({ status: "failed" } as const),
          )
        : OsShell.fileThumbnail(job.path, job.maxEdge).then((url) =>
            url ? ({ status: "ready", url, durationSecs: null } as const) : ({ status: "failed" } as const),
          );
    void req
      .then((res) => {
        storeResult(job.key, res);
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

const infoTipCache = new Map<string, string[] | null>();
const infoTipInFlight = new Set<string>();
const _infoTipVersion = signal(0);

/** Reactive signal incremented whenever a lazily fetched Windows Shell hover InfoTip settles. */
export const fileInfoTipCacheVersion = () => _infoTipVersion();

export function fileInfoTipCacheKey(path: string, modifiedMs: number, size: number): string {
  return `${path.toLowerCase()}\0${modifiedMs}\0${size}`;
}

export function getCachedFileInfoTip(key: string): string[] | null | undefined {
  const hit = infoTipCache.get(key);
  if (hit === undefined) return undefined;
  infoTipCache.delete(key);
  infoTipCache.set(key, hit);
  return hit;
}

/** Lazily fetches Windows Shell's localized hover InfoTip when the user actually hovers an item. */
export function requestFileInfoTip(path: string, modifiedMs: number, size: number): void {
  if (!path || typeof OsShell.fileInfoTip !== "function") return;
  const key = fileInfoTipCacheKey(path, modifiedMs, size);
  if (infoTipCache.has(key) || infoTipInFlight.has(key)) return;
  infoTipInFlight.add(key);
  void OsShell.fileInfoTip(path)
    .then((tip) => {
      const lines = tip
        ? tip
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length > 0)
        : null;
      if (infoTipCache.size >= MAX_INFOTIP_ENTRIES) {
        const oldest = infoTipCache.keys().next().value;
        if (oldest !== undefined) infoTipCache.delete(oldest);
      }
      infoTipCache.set(key, lines && lines.length > 0 ? lines : null);
      _infoTipVersion.update((n) => n + 1);
    })
    .catch(() => {
      infoTipCache.set(key, null);
      _infoTipVersion.update((n) => n + 1);
    })
    .finally(() => {
      infoTipInFlight.delete(key);
    });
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
