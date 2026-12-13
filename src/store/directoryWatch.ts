import { batch } from "nsh";
import { FileSystem } from "explorer-fs";
import { smartCollectionsEnabled, tidyAutoWatchEnabled } from "./prefs";
import { getAllTabsStores, isNonDirectoryPath } from "./tabs";
import { autoWatchTargetFolders, tidyRulesVersion } from "./tidyRules";
import { notifyTidyWatchedDirChanges, stopTidyAutoWatch } from "./tidyWatch";

function normalizeWatchKey(path: string): string {
  const trimmed = path.trim().replace(/\//g, "\\").toLowerCase();
  if (trimmed.length <= 3) return trimmed;
  return trimmed.replace(/\\+$/, "");
}

let dirWatchTimer: ReturnType<typeof setInterval> | null = null;
let lastWatchedKeySignature = "";

/** Stops all active OS directory watchers and clears the poll interval. */
export function stopDirWatchers() {
  if (dirWatchTimer !== null) {
    clearInterval(dirWatchTimer);
    dirWatchTimer = null;
  }
  lastWatchedKeySignature = "";
  stopTidyAutoWatch();
  FileSystem.stopAllWatchers();
}

/** Syncs OS directory watchers (`ReadDirectoryChangesW`) with active panes and opt-in Auto-Tidy folders. */
export function syncDirWatchers(paused = false) {
  const autoWatchActive = smartCollectionsEnabled() && tidyAutoWatchEnabled();
  void tidyRulesVersion();
  const tidyFolders = autoWatchActive ? autoWatchTargetFolders() : [];
  if (!autoWatchActive) {
    stopTidyAutoWatch();
  }

  if (paused && tidyFolders.length === 0) {
    if (lastWatchedKeySignature !== "" || dirWatchTimer !== null) {
      stopDirWatchers();
    }
    return;
  }

  const seen = new Set<string>();
  const paths: string[] = [];

  if (!paused) {
    const stores = getAllTabsStores();
    for (const store of stores) {
      const tab = store.activeTab();
      if (!isNonDirectoryPath(tab.left.path)) {
        const k = normalizeWatchKey(tab.left.path);
        if (!seen.has(k)) {
          seen.add(k);
          paths.push(tab.left.path);
        }
      }
      if (tab.dualPane && !isNonDirectoryPath(tab.right.path)) {
        const k = normalizeWatchKey(tab.right.path);
        if (!seen.has(k)) {
          seen.add(k);
          paths.push(tab.right.path);
        }
      }
    }
  }

  for (const folder of tidyFolders) {
    const k = normalizeWatchKey(folder);
    if (!seen.has(k)) {
      seen.add(k);
      paths.push(folder);
    }
  }

  const sig = paths.map(normalizeWatchKey).sort().join("|");
  if (sig !== lastWatchedKeySignature) {
    lastWatchedKeySignature = sig;
    FileSystem.setWatchedDirs(paths);
  }

  if (paths.length === 0) {
    if (dirWatchTimer !== null) {
      clearInterval(dirWatchTimer);
      dirWatchTimer = null;
    }
    return;
  }

  if (dirWatchTimer === null) {
    dirWatchTimer = setInterval(() => {
      const changed = FileSystem.takeDirChanges();
      if (changed.length === 0) return;
      const dirty = new Set(changed);
      const currentStores = getAllTabsStores();
      batch(() => {
        for (const store of currentStores) {
          const cur = store.activeTab();
          const leftDirty =
            !isNonDirectoryPath(cur.left.path) && dirty.has(normalizeWatchKey(cur.left.path));
          const rightDirty =
            cur.dualPane &&
            !isNonDirectoryPath(cur.right.path) &&
            dirty.has(normalizeWatchKey(cur.right.path));
          if (leftDirty) store.bumpRefreshTick("left");
          if (rightDirty) store.bumpRefreshTick("right");
        }
      });
      notifyTidyWatchedDirChanges(dirty);
    }, 250);
  }
}
