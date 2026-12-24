import { batch } from "nsh";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import { migrateMovedTags } from "./tags";
import { getAllTabsStores, isNonDirectoryPath, refreshChangedPaths, type TabsStore } from "./tabs";

function normalizeWatchKey(path: string): string {
  const trimmed = path.trim().replace(/\//g, "\\").toLowerCase();
  if (trimmed.length <= 3) return trimmed;
  return trimmed.replace(/\\+$/, "");
}

let dirWatchTimer: ReturnType<typeof setInterval> | null = null;
let lastWatchedKeySignature = "";

/** Follows a folder other apps renamed: rewrites open tab paths and keeps their state. */
function followDirMove(move: { from: string; to: string }, stores: TabsStore[]) {
  for (const store of stores) {
    store.remapMovedPath(move.from, move.to);
  }
  migrateMovedTags([{ from: move.from, to: move.to }]);
  invalidateFolderSizesForPaths([move.from, move.to]);
  refreshChangedPaths([move.from, move.to], { refreshDrives: false });
}

/** Stops all active OS directory watchers and clears the poll interval. */
export function stopDirWatchers() {
  if (dirWatchTimer !== null) {
    clearInterval(dirWatchTimer);
    dirWatchTimer = null;
  }
  lastWatchedKeySignature = "";
  FileSystem.stopAllWatchers();
}

/** Syncs directory monitors with the active tab's visible pane(s). */
export function syncDirWatchers(paused = false) {
  // Shell rename notifications stay registered while backgrounded so queued
  // moves survive until the poll below drains them again.
  OsShell.startWatch();
  if (paused) {
    if (lastWatchedKeySignature !== "" || dirWatchTimer !== null) {
      stopDirWatchers();
    }
    return;
  }

  const stores = getAllTabsStores();
  const seen = new Set<string>();
  const paths: string[] = [];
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
      const moves = [...FileSystem.takeDirMoves(), ...OsShell.takeDirMoves()];
      const changed = FileSystem.takeDirChanges();
      if (moves.length === 0 && changed.length === 0) return;
      const dirty = new Set(changed);
      const currentStores = getAllTabsStores();
      batch(() => {
        for (const move of moves) {
          followDirMove(move, currentStores);
        }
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
    }, 250);
  }
}
