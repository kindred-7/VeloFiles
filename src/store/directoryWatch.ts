import { batch } from "nsh";
import { FileSystem } from "explorer-fs";
import { tidyAutoWatchEnabled, tidyEnabled } from "./prefs";
import {
  isSmartView,
  smartCollectionForPath,
  smartCollectionsVersion,
} from "./smartCollections";
import { getAllTabsStores, isNonDirectoryPath } from "./tabs";
import { autoWatchTargets, tidyRulesVersion } from "./tidyRules";
import { notifyTidyWatchedDirChanges, stopTidyAutoWatch } from "./tidyWatch";

const SMART_LIVE_REFRESH_DEBOUNCE_MS = 450;

function normalizeWatchKey(path: string): string {
  const trimmed = path.trim().replace(/\//g, "\\").toLowerCase();
  if (trimmed.length <= 3) return trimmed;
  return trimmed.replace(/\\+$/, "");
}

let dirWatchTimer: ReturnType<typeof setInterval> | null = null;
let lastWatchedKeySignature = "";
const smartRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearSmartRefreshTimers() {
  for (const timer of smartRefreshTimers.values()) {
    clearTimeout(timer);
  }
  smartRefreshTimers.clear();
}

function scheduleSmartPaneRefresh(
  storeIndex: number,
  pane: "left" | "right",
  expectedPath: string,
) {
  const timerKey = `${storeIndex}:${pane}`;
  const existing = smartRefreshTimers.get(timerKey);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    smartRefreshTimers.delete(timerKey);
    const stores = getAllTabsStores();
    const store = stores[storeIndex];
    if (!store) return;
    const cur = store.activeTab();
    const curPath = pane === "left" ? cur.left.path : cur.right.path;
    if (curPath === expectedPath) {
      store.bumpRefreshTick(pane);
    }
  }, SMART_LIVE_REFRESH_DEBOUNCE_MS);
  smartRefreshTimers.set(timerKey, timer);
}

/** Stops all active OS directory watchers and clears the poll interval. */
export function stopDirWatchers() {
  if (dirWatchTimer !== null) {
    clearInterval(dirWatchTimer);
    dirWatchTimer = null;
  }
  lastWatchedKeySignature = "";
  clearSmartRefreshTimers();
  stopTidyAutoWatch();
  FileSystem.stopAllWatchers();
}

/**
 * Syncs OS directory watchers (`ReadDirectoryChangesW`) with active panes, foreground
 * `smart://` collection roots (with subtree watch when recursive), and opt-in Auto-Tidy folders.
 */
export function syncDirWatchers(paused = false) {
  const autoWatchActive = tidyEnabled() && tidyAutoWatchEnabled();
  void tidyRulesVersion();
  void smartCollectionsVersion();
  const tidyTargets = autoWatchActive ? autoWatchTargets() : [];
  if (!autoWatchActive) {
    stopTidyAutoWatch();
  }

  if (paused && tidyTargets.length === 0) {
    if (lastWatchedKeySignature !== "" || dirWatchTimer !== null) {
      stopDirWatchers();
    }
    return;
  }

  const seenImmediate = new Set<string>();
  const seenRecursive = new Set<string>();
  const immediatePaths: string[] = [];
  const recursivePaths: string[] = [];

  const addImmediate = (dir: string) => {
    const k = normalizeWatchKey(dir);
    if (!k || seenImmediate.has(k) || seenRecursive.has(k)) return;
    seenImmediate.add(k);
    immediatePaths.push(dir);
  };

  const addRecursive = (dir: string) => {
    const k = normalizeWatchKey(dir);
    if (!k || seenRecursive.has(k)) return;
    seenRecursive.add(k);
    recursivePaths.push(dir);
  };

  const registerPaneWatch = (panePath: string) => {
    if (isSmartView(panePath)) {
      const col = smartCollectionForPath(panePath);
      if (!col) return;
      for (const root of col.roots) {
        if (col.recursive) addRecursive(root);
        else addImmediate(root);
      }
      return;
    }
    if (!isNonDirectoryPath(panePath)) {
      addImmediate(panePath);
    }
  };

  if (!paused) {
    const stores = getAllTabsStores();
    for (const store of stores) {
      const tab = store.activeTab();
      registerPaneWatch(tab.left.path);
      if (tab.dualPane) {
        registerPaneWatch(tab.right.path);
      }
    }
  } else {
    clearSmartRefreshTimers();
  }

  for (const target of tidyTargets) {
    if (target.recursive) addRecursive(target.path);
    else addImmediate(target.path);
  }

  const filteredImmediate = immediatePaths.filter((p) => !seenRecursive.has(normalizeWatchKey(p)));
  const sig =
    filteredImmediate.map(normalizeWatchKey).sort().join("|") +
    "##" +
    recursivePaths.map(normalizeWatchKey).sort().join("|");

  if (sig !== lastWatchedKeySignature) {
    lastWatchedKeySignature = sig;
    FileSystem.setWatchedDirsEx(filteredImmediate, recursivePaths);
  }

  if (filteredImmediate.length === 0 && recursivePaths.length === 0) {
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

      const smartPaneDirty = (panePath: string): boolean => {
        if (!isSmartView(panePath)) return false;
        const col = smartCollectionForPath(panePath);
        if (!col) return false;
        return col.roots.some((r) => dirty.has(normalizeWatchKey(r)));
      };

      batch(() => {
        for (let i = 0; i < currentStores.length; i++) {
          const store = currentStores[i];
          const cur = store.activeTab();
          if (smartPaneDirty(cur.left.path)) {
            scheduleSmartPaneRefresh(i, "left", cur.left.path);
          } else if (
            !isNonDirectoryPath(cur.left.path) &&
            dirty.has(normalizeWatchKey(cur.left.path))
          ) {
            store.bumpRefreshTick("left");
          }

          if (cur.dualPane) {
            if (smartPaneDirty(cur.right.path)) {
              scheduleSmartPaneRefresh(i, "right", cur.right.path);
            } else if (
              !isNonDirectoryPath(cur.right.path) &&
              dirty.has(normalizeWatchKey(cur.right.path))
            ) {
              store.bumpRefreshTick("right");
            }
          }
        }
      });
      notifyTidyWatchedDirChanges(dirty);
    }, 250);
  }
}
