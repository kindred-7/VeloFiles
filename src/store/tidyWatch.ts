// Hazel-style debounced background Auto-Tidy watcher coordinator with write-lock retry,
// dual-side cooldown, and per-file loop circuit breaker.
import { folderTitleFromPath } from "../format";
import { t } from "../i18n";
import { logWarn } from "../logger";
import { showNotice } from "./actionsCore";
import {
  tidyAutoWatchDebounceSec,
  tidyAutoWatchEnabled,
  tidyEnabled,
} from "./prefs";
import { normalizePathKey } from "./tabs";
import {
  autoWatchTargetFolders,
  executeTidyPlan,
  planAutoWatchFolderTidy,
} from "./tidyRules";

const SELF_COOLDOWN_MS = 4_000;
const LOCK_RETRY_DELAY_MS = 5_000;
const MAX_LOCK_RETRIES = 2;
const CIRCUIT_WINDOW_MS = 60_000;
const CIRCUIT_MAX_HITS = 3;
const CIRCUIT_PAUSE_MS = 60_000;

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightFolders = new Set<string>();
const selfCooldownUntil = new Map<string, number>();
const folderCircuitPausedUntil = new Map<string, number>();
const recentFileHits = new Map<string, { count: number; firstMs: number }>();

/** Stops all pending background Auto-Tidy debounce timers and resets loop-guard state. */
export function stopTidyAutoWatch(): void {
  for (const timer of pendingTimers.values()) {
    clearTimeout(timer);
  }
  pendingTimers.clear();
  inFlightFolders.clear();
  selfCooldownUntil.clear();
  folderCircuitPausedUntil.clear();
  recentFileHits.clear();
}

function recordAutoFileHitsAndCheckLoop(fingerprints: readonly string[]): boolean {
  const now = Date.now();
  // Prune expired entries occasionally
  if (recentFileHits.size > 200) {
    for (const [k, v] of recentFileHits) {
      if (now - v.firstMs > CIRCUIT_WINDOW_MS) recentFileHits.delete(k);
    }
  }
  let tripped = false;
  for (const fp of fingerprints) {
    const prev = recentFileHits.get(fp);
    if (!prev || now - prev.firstMs > CIRCUIT_WINDOW_MS) {
      recentFileHits.set(fp, { count: 1, firstMs: now });
    } else {
      const nextCount = prev.count + 1;
      recentFileHits.set(fp, { count: nextCount, firstMs: prev.firstMs });
      if (nextCount >= CIRCUIT_MAX_HITS) {
        tripped = true;
      }
    }
  }
  return tripped;
}

async function runAutoWatchForFolder(folderPath: string, retryCount: number): Promise<void> {
  if (!tidyEnabled() || !tidyAutoWatchEnabled()) return;
  const key = normalizePathKey(folderPath);
  if (!key || inFlightFolders.has(key)) return;
  const pausedUntil = folderCircuitPausedUntil.get(key) ?? 0;
  if (Date.now() < pausedUntil) return;

  inFlightFolders.add(key);
  try {
    const plan = await planAutoWatchFolderTidy(folderPath);
    if (!tidyEnabled() || !tidyAutoWatchEnabled()) return;
    if (plan.items.length === 0) return;

    selfCooldownUntil.set(key, Date.now() + SELF_COOLDOWN_MS);
    const result = await executeTidyPlan(plan, undefined, {
      trigger: "auto",
      checkWritable: true,
    });
    if (result.appliedCount > 0) {
      const until = Date.now() + SELF_COOLDOWN_MS;
      selfCooldownUntil.set(key, until);
      if (result.touchedDestDirs) {
        for (const destDir of result.touchedDestDirs) {
          const dk = normalizePathKey(destDir);
          if (dk) selfCooldownUntil.set(dk, until);
        }
      }
      if (
        result.processedFingerprints &&
        recordAutoFileHitsAndCheckLoop(result.processedFingerprints)
      ) {
        folderCircuitPausedUntil.set(key, Date.now() + CIRCUIT_PAUSE_MS);
        showNotice(
          t("tidyRules.autoWatchLoopTripped", { folder: folderTitleFromPath(folderPath) }),
          false,
          undefined,
          { tone: "warning", durationMs: 8000 },
        );
      }
    }
    if (result.deferredLockedCount > 0 && retryCount < MAX_LOCK_RETRIES) {
      scheduleAutoWatch(folderPath, LOCK_RETRY_DELAY_MS, retryCount + 1);
    }
  } catch (err) {
    logWarn("tidy-watch", `Auto-tidy failed for ${folderPath}`, err);
  } finally {
    inFlightFolders.delete(key);
  }
}

function scheduleAutoWatch(folderPath: string, delayMs: number, retryCount: number): void {
  const key = normalizePathKey(folderPath);
  if (!key) return;
  const existing = pendingTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    pendingTimers.delete(key);
    void runAutoWatchForFolder(folderPath, retryCount);
  }, Math.max(50, delayMs));
  pendingTimers.set(key, timer);
}

/**
 * Called by `directoryWatch` when OS `ReadDirectoryChangesW` reports changed folder keys.
 * Debounces incoming bursts, skips self-triggered events, and runs only opt-in `autoWatch` rules.
 */
export function notifyTidyWatchedDirChanges(
  changedKeys: ReadonlySet<string>,
  overrideDebounceMs?: number,
): void {
  if (!tidyEnabled() || !tidyAutoWatchEnabled()) {
    if (pendingTimers.size > 0) stopTidyAutoWatch();
    return;
  }

  const watchedFolders = autoWatchTargetFolders();
  if (watchedFolders.length === 0) return;

  const now = Date.now();
  const delayMs = overrideDebounceMs ?? tidyAutoWatchDebounceSec() * 1000;

  for (const folderPath of watchedFolders) {
    const key = normalizePathKey(folderPath);
    if (!changedKeys.has(key)) continue;
    const pausedUntil = folderCircuitPausedUntil.get(key) ?? 0;
    if (now < pausedUntil) continue;
    const cooldown = selfCooldownUntil.get(key) ?? 0;
    if (now < cooldown) continue;
    scheduleAutoWatch(folderPath, delayMs, 0);
  }
}

/** Directly triggers one debounced auto-watch evaluation pass (useful for tests). */
export async function flushAutoWatchFolderNow(folderPath: string): Promise<void> {
  const key = normalizePathKey(folderPath);
  const existing = pendingTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingTimers.delete(key);
  }
  await runAutoWatchForFolder(folderPath, 0);
}
