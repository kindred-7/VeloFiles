// Reactive Git repository status & TortoiseGit-style folder overlay cache store.
import { batch, signal } from "nsh";
import type { FileEntry } from "explorer-fs";
import {
  Git,
  type GitEntryStatus,
  type GitEnvironment,
  type GitRepoSummary,
  type GitStatusKind,
} from "git";
import {
  gitExecutablePath,
  gitLocalDrivesOnly,
  gitMaxChildRepos,
  gitMaxConcurrency,
  gitScanChildRepos,
  gitShowCleanBadge,
  gitShowIgnoredBadge,
  gitStatusEnabled,
  gitTimeoutSecs,
  prefsHydrated,
  setGitExecutablePathPref,
} from "./prefs";

const MAX_ENTRY_CACHE = 4000;
const MAX_SUMMARY_CACHE = 256;
const GIT_POLL_MS = 45;

const entryStatusCache = new Map<string, GitEntryStatus>();
const dirSummaryCache = new Map<string, GitRepoSummary | null>();
const dirChildReposCache = new Map<string, string[]>();

const _gitStatusVersion = signal(0);
const _gitRefreshSeq = signal(0);
const _gitEnv = signal<GitEnvironment>({
  available: false,
  version: "",
  executablePath: "",
  error: null,
});
let envInitialized = false;

interface ActiveGitChannel {
  jobId: number;
  dirKey: string;
  timer: ReturnType<typeof setInterval> | null;
}

const activeChannels = new Map<string, ActiveGitChannel>();

function normalizeKey(path: string): string {
  const trimmed = path.trim().replace(/\//g, "\\").toLowerCase();
  if (trimmed.length <= 3) return trimmed;
  return trimmed.replace(/\\+$/, "");
}

function setEntryStatus(key: string, entry: GitEntryStatus) {
  if (entryStatusCache.has(key)) {
    entryStatusCache.delete(key);
  }
  entryStatusCache.set(key, entry);
  while (entryStatusCache.size > MAX_ENTRY_CACHE) {
    const oldest = entryStatusCache.keys().next().value;
    if (oldest === undefined) break;
    entryStatusCache.delete(oldest);
  }
}

function setDirSummary(dirKey: string, summary: GitRepoSummary | null) {
  if (dirSummaryCache.has(dirKey)) {
    dirSummaryCache.delete(dirKey);
  }
  dirSummaryCache.set(dirKey, summary);
  while (dirSummaryCache.size > MAX_SUMMARY_CACHE) {
    const oldest = dirSummaryCache.keys().next().value;
    if (oldest === undefined) break;
    dirSummaryCache.delete(oldest);
  }
}

function recordDiscoveredChildRepo(dirKey: string, repoPath: string) {
  const existing = dirChildReposCache.get(dirKey) ?? [];
  const repoKey = normalizeKey(repoPath);
  if (existing.some((p) => normalizeKey(p) === repoKey)) return;
  const next = [...existing, repoPath];
  dirChildReposCache.delete(dirKey);
  dirChildReposCache.set(dirKey, next);
  while (dirChildReposCache.size > MAX_SUMMARY_CACHE) {
    const oldest = dirChildReposCache.keys().next().value;
    if (oldest === undefined) break;
    dirChildReposCache.delete(oldest);
  }
}

function stopChannel(channel: string) {
  const existing = activeChannels.get(channel);
  if (!existing) return;
  activeChannels.delete(channel);
  if (existing.timer !== null) {
    clearInterval(existing.timer);
  }
  Git.releaseJob(existing.jobId);
}

let envProbed = false;
let envProbeGen = 0;

function applyProbedEnvironment(env: GitEnvironment, clearCaches: boolean) {
  envProbed = true;
  batch(() => {
    _gitEnv.set(env);
    if (clearCaches) {
      entryStatusCache.clear();
      dirSummaryCache.clear();
      _gitStatusVersion.update((n) => n + 1);
    }
    if (env.available) {
      _gitRefreshSeq.update((n) => n + 1);
    }
  });
}

function runAsyncEnvProbe(savedPath: string, force: boolean, clearCaches: boolean): Promise<GitEnvironment> {
  const gen = ++envProbeGen;
  const promise = Promise.resolve(
    savedPath
      ? Git.setExecutablePathAsync(savedPath)
      : Git.probeEnvironmentAsync(force),
  );
  return promise
    .then((env) => {
      if (gen === envProbeGen) {
        applyProbedEnvironment(env, clearCaches);
      }
      return env;
    })
    .catch((err) => {
      const fallback: GitEnvironment = {
        available: false,
        version: "",
        executablePath: savedPath,
        error: err instanceof Error ? err.message : String(err),
      };
      if (gen === envProbeGen) {
        applyProbedEnvironment(fallback, clearCaches);
      }
      return fallback;
    });
}

/** Ensures the host Git CLI environment probe has been kicked off off the UI thread. */
export function ensureGitEnvironmentProbed(): GitEnvironment {
  if (!envInitialized) {
    envInitialized = true;
    void runAsyncEnvProbe(gitExecutablePath(), false, false);
  }
  return _gitEnv();
}

// Re-sync custom Git path once persistent preferences hydrate on startup.
void prefsHydrated.then(() => {
  const saved = gitExecutablePath();
  if (saved) {
    envInitialized = true;
    void runAsyncEnvProbe(saved, false, true);
  } else if (!envInitialized) {
    ensureGitEnvironmentProbed();
  }
});

/** Reactive detected host Git environment (availability, version, executable path). */
export const gitEnvironment = () => {
  if (!envInitialized) {
    ensureGitEnvironmentProbed();
  }
  return _gitEnv();
};

/** Re-probes the host Git CLI environment asynchronously and refreshes visible directories if available. */
export function refreshGitEnvironment(): Promise<GitEnvironment> {
  envInitialized = true;
  return runAsyncEnvProbe(gitExecutablePath(), true, true);
}

/** Saves a custom `git` executable path (empty string restores auto-detection) and re-probes asynchronously. */
export function applyGitExecutablePath(path: string): Promise<GitEnvironment> {
  const trimmed = path.trim();
  setGitExecutablePathPref(trimmed);
  envInitialized = true;
  return runAsyncEnvProbe(trimmed, true, true);
}

/** Reactive signal incremented whenever Git status data updates. */
export const gitStatusVersion = () => _gitStatusVersion();

/** Reactive signal incremented when callers should re-query Git status for open panes. */
export const gitRefreshSeq = () => _gitRefreshSeq();

/** Returns the raw cached Git entry status for `path`, or `null` when unavailable/disabled. */
export function gitEntryStatusFor(path: string): GitEntryStatus | null {
  if (!gitStatusEnabled()) return null;
  void _gitStatusVersion();
  const key = normalizeKey(path);
  if (!key) return null;
  return entryStatusCache.get(key) ?? null;
}

/** Returns the visible badge kind for `path` after applying user visibility preferences. */
export function gitVisibleBadgeFor(path: string): GitStatusKind {
  const info = gitEntryStatusFor(path);
  if (!info || info.status === "none") return "none";
  if (info.status === "clean" && !gitShowCleanBadge()) return "none";
  if (info.status === "ignored" && !gitShowIgnoredBadge()) return "none";
  return info.status;
}

/** Returns the cached enclosing Git repository summary for directory `dirPath`, if any. */
export function gitRepoSummaryFor(dirPath: string): GitRepoSummary | null {
  if (!gitStatusEnabled()) return null;
  void _gitStatusVersion();
  const key = normalizeKey(dirPath);
  if (!key) return null;
  return dirSummaryCache.get(key) ?? null;
}

/** Returns discovered child Git repository root paths directly under `dirPath`. */
export function discoveredChildReposFor(dirPath: string): string[] {
  if (!gitStatusEnabled()) return [];
  void _gitStatusVersion();
  const key = normalizeKey(dirPath);
  if (!key) return [];
  return dirChildReposCache.get(key) ?? [];
}

/** Triggers a stale-while-revalidate rescan for repositories reported dirty by the live Rust watcher. */
export function handleWatchedReposDirty(repoRoots: string[]) {
  if (repoRoots.length === 0) return;
  const dirtyKeys = repoRoots.map(normalizeKey).filter(Boolean);
  if (dirtyKeys.length === 0) return;

  // Keep existing `dirSummaryCache` and `entryStatusCache` entries until the rescan completes
  // so live watchers are not torn down mid-scan and the StatusBar Git pill does not flicker.
  _gitRefreshSeq.update((n) => n + 1);
}

/** Cancels any active Git status scan running on `channel`. */
export function cancelGitStatusChannel(channel: string) {
  stopChannel(channel);
}

/** A refreshed file list triggers its own Git scan. Avoid broadcasting a second scan to other panes. */
export function invalidateGitStatusForDir(dirPath: string, options?: { listingWillReload?: boolean }) {
  if (!normalizeKey(dirPath)) return;
  Git.invalidatePath(dirPath);
  if (!options?.listingWillReload) _gitRefreshSeq.update((n) => n + 1);
}

/** Clears all Rust and JS Git status caches and triggers active panes to re-scan. */
export function clearGitStatusCache() {
  Git.clearCache();
  batch(() => {
    entryStatusCache.clear();
    dirSummaryCache.clear();
    dirChildReposCache.clear();
    _gitStatusVersion.update((n) => n + 1);
    _gitRefreshSeq.update((n) => n + 1);
  });
}

/** Triggers a forced Git status re-scan for currently visible panes (e.g. from StatusBar click). */
export function triggerGitStatusRefresh(dirPath?: string) {
  if (dirPath) {
    invalidateGitStatusForDir(dirPath);
  } else {
    clearGitStatusCache();
  }
}

/** Triggers a lightweight non-forced re-check (uses `.git/HEAD` & `.git/index` fingerprint). */
export function bumpGitRefreshSeq() {
  if (!gitStatusEnabled()) return;
  _gitRefreshSeq.update((n) => n + 1);
}

/** Stops all active Git status poll timers and cancels Rust background jobs cleanly. */
export function cleanupGitStatusJobs() {
  for (const ch of Array.from(activeChannels.keys())) {
    stopChannel(ch);
  }
  Git.cancelAllJobs();
  Git.stopAllWatchers();
}

/** Starts an asynchronous Git status scan for `dirPath` and its direct `entries` on `channel`. */
export function requestGitStatusForDir(
  dirPath: string,
  entries: FileEntry[],
  options: { channel: string; force?: boolean },
) {
  const { channel, force = false } = options;
  stopChannel(channel);

  if (!gitStatusEnabled()) return;
  const env = ensureGitEnvironmentProbed();
  if (!envProbed || !env.available) return;
  const trimmedDir = dirPath.trim();
  if (!trimmedDir) return;

  const dirKey = normalizeKey(trimmedDir);
  const childPaths = entries.map((e) => e.path);
  const childIsDirs = entries.map((e) => e.isDir);

  const jobId = Git.startDirQuery(
    trimmedDir,
    childPaths,
    childIsDirs,
    gitShowIgnoredBadge(),
    gitScanChildRepos(),
    gitLocalDrivesOnly(),
    gitTimeoutSecs(),
    gitMaxChildRepos(),
    gitMaxConcurrency(),
    force,
  );

  const record: ActiveGitChannel = {
    jobId,
    dirKey,
    timer: null,
  };
  activeChannels.set(channel, record);

  const pollOnce = () => {
    const current = activeChannels.get(channel);
    if (!current || current.jobId !== jobId) return;

    const snap = Git.pollJob(jobId);
    if (!snap) {
      stopChannel(channel);
      return;
    }

    let changed = false;
    if (snap.repoSummary !== undefined) {
      const nextSummary = snap.repoSummary ?? null;
      const prevSummary = dirSummaryCache.get(dirKey);
      if (snap.done || nextSummary !== null) {
        if (JSON.stringify(prevSummary) !== JSON.stringify(nextSummary)) {
          setDirSummary(dirKey, nextSummary);
          changed = true;
        }
      }
    }

    if (snap.updates.length > 0) {
      for (const item of snap.updates) {
        const key = normalizeKey(item.path);
        if (!key) continue;
        setEntryStatus(key, item);
        if (item.isRepoRoot) {
          recordDiscoveredChildRepo(dirKey, item.path);
        }
        changed = true;
      }
    }

    if (changed) {
      _gitStatusVersion.update((n) => n + 1);
    }

    if (snap.done) {
      stopChannel(channel);
    }
  };

  // Immediate first poll catches cache hits without waiting for the timer tick.
  pollOnce();
  if (activeChannels.get(channel)?.jobId === jobId) {
    record.timer = setInterval(pollOnce, GIT_POLL_MS);
  }
}
