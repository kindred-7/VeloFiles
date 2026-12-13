// Hazel-style debounced background Auto-Tidy watcher coordinator with write-lock retry and loop guard.
import { logWarn } from "../logger";
import {
  smartCollectionsEnabled,
  tidyAutoWatchDebounceSec,
  tidyAutoWatchEnabled,
} from "./prefs";
import { normalizePathKey } from "./tabs";
import {
  autoWatchTargetFolders,
  executeTidyPlan,
  planAutoWatchFolderTidy,
} from "./tidyRules";

const SELF_COOLDOWN_MS = 2_500;
const LOCK_RETRY_DELAY_MS = 5_000;
const MAX_LOCK_RETRIES = 2;

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightFolders = new Set<string>();
const selfCooldownUntil = new Map<string, number>();

/** Stops all pending background Auto-Tidy debounce timers and resets loop-guard state. */
export function stopTidyAutoWatch(): void {
  for (const timer of pendingTimers.values()) {
    clearTimeout(timer);
  }
  pendingTimers.clear();
  inFlightFolders.clear();
  selfCooldownUntil.clear();
}

async function runAutoWatchForFolder(folderPath: string, retryCount: number): Promise<void> {
  if (!smartCollectionsEnabled() || !tidyAutoWatchEnabled()) return;
  const key = normalizePathKey(folderPath);
  if (!key || inFlightFolders.has(key)) return;

  inFlightFolders.add(key);
  try {
    const plan = await planAutoWatchFolderTidy(folderPath);
    if (!smartCollectionsEnabled() || !tidyAutoWatchEnabled()) return;
    if (plan.items.length === 0) return;

    selfCooldownUntil.set(key, Date.now() + SELF_COOLDOWN_MS);
    const result = await executeTidyPlan(plan, undefined, {
      trigger: "auto",
      checkWritable: true,
    });
    if (result.appliedCount > 0) {
      selfCooldownUntil.set(key, Date.now() + SELF_COOLDOWN_MS);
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
  if (!smartCollectionsEnabled() || !tidyAutoWatchEnabled()) {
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
