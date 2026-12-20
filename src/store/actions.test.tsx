import { expect, test } from "nsh/test";
import { localizeNativeError, setLocale } from "../i18n";
import { FileSystem, type FileEntry } from "explorer-fs";
import {
  getAvailableDiskTreeWorkerPresets,
  groupByForPath,
  reconcileKnownFolderShortcuts,
  resolveDiskTreeWorkers,
  resolveEffectiveDiskTreeWorkerPreset,
  setFolderGroupBy,
  setFolderSort,
  sortDirForPath,
  sortKeyForPath,
} from "./prefs";
import {
  activeTransfersForWindow,
  askArchivePassword,
  askConflictResolution,
  createWindowActionUi,
  dismissToast,
  registerWindowActionUi,
  removeActiveTransfer,
  resolveConflictPrompt,
  showNotice,
  showToast,
  unregisterWindowActionUi,
  upsertActiveTransfer,
  type ActiveTransferProgress,
} from "./actionsCore";
import {
  blockingTaskCount,
  clearFinishedTasks,
  finishedTasks,
  getBackgroundTask,
  inlineTasks,
  registerTask,
  taskSettingsReady,
} from "./backgroundTasks";
import { createTaskScheduler, MAX_TASKS } from "./taskScheduler";
import { reversiblePairs } from "./actionsHistory";
import { openExplorerWindow, openWindows, removeExplorerWindow } from "./windows";
import {
  archiveViewPath,
  createListingRefreshFilter,
  createTabsStore,
  loadPaneListing,
  makePane,
  makeTab,
  moveTabToWindow,
  refreshChangedPaths,
  registerTabsStore,
  unregisterTabsStore,
} from "./tabs";
import {
  calculateFolderSizes,
  clearFolderSizeCache,
  cleanupFolderSizeJobs,
  folderSizeFor,
  invalidateFolderSizesForPaths,
} from "./folderSizes";
import {
  clearTagsOnPaths,
  clearTagsUnderPaths,
  migrateMovedTags,
  retainedSourceTags,
  tagCounts,
  taggedPathsForColor,
  tagViewPath,
  toggleTagOnPaths,
} from "./tags";

function sampleEntry(name: string): FileEntry {
  return {
    name,
    path: `C:\\tmp\\${name}`,
    isDir: false,
    isHidden: false,
    size: 128,
    modifiedMs: 1,
    extension: "txt",
    kind: "document",
  };
}

test("isolates per-window notices, conflict prompts, and concurrent transfer queues with orphan fallback", async () => {
  const uiA = createWindowActionUi();
  const uiB = createWindowActionUi();
  const winB = openExplorerWindow();
  registerWindowActionUi("main", uiA);
  registerWindowActionUi(winB, uiB);

  try {
    // 1. Pinned origin UI keeps toasts/notices isolated, preserves errors over routine evictions, and deduplicates
    showNotice("Copied in main", false, uiA);
    expect(uiA.notice()?.message).toBe("Copied in main");
    expect(uiA.toasts().length).toBe(1);
    expect(uiB.notice()).toBeNull();
    expect(uiB.toasts().length).toBe(0);

    showNotice("Disk write failed", true, uiA);
    showToast("Renamed item", "success", uiA);
    showToast("Pinned folder", "info", uiA);
    // Queue caps at 3 and evicts oldest non-error toast before the error toast
    expect(uiA.toasts().map((item) => item.message)).toEqual([
      "Disk write failed",
      "Renamed item",
      "Pinned folder",
    ]);
    // Duplicate identical toast refreshes rather than duplicating
    showToast("Pinned folder", "info", uiA);
    expect(uiA.toasts().length).toBe(3);
    dismissToast(uiA.toasts()[0].id, uiA);
    expect(uiA.toasts().some((item) => item.message === "Disk write failed")).toBe(false);

    // 2. Conflict prompt in Window A stays isolated from Window B
    const promptPromise = askConflictResolution(
      {
        kind: "copy",
        destDir: "C:\\dst",
        source: sampleEntry("a.txt"),
        existing: sampleEntry("a.txt"),
        conflictIndex: 1,
        totalConflicts: 2,
      },
      uiA,
    );
    expect(uiA.conflictPrompt()).not.toBeNull();
    expect(uiB.conflictPrompt()).toBeNull();
    resolveConflictPrompt("keepBoth", true, uiA);
    expect(await promptPromise).toEqual({ choice: "keepBoth", applyAll: true });
    expect(uiA.conflictPrompt()).toBeNull();

    // 3. Concurrent transfer jobs route to their owning window and fall back to primary if closed
    const txA: ActiveTransferProgress = {
      taskKey: "transfer:101",
      windowId: "main",
      jobId: 101,
      kind: "copy",
      destDir: "C:\\destA",
      totalBytes: 1000,
      transferredBytes: 400,
      totalItems: 2,
      processedItems: 1,
      currentName: "one.bin",
      bytesPerSec: 100,
      cancelling: false,
    };
    const txB: ActiveTransferProgress = {
      taskKey: "archive:202",
      windowId: winB,
      jobId: 202,
      kind: "compress",
      destDir: "C:\\destB",
      targetLabel: "ZIP",
      totalBytes: 2000,
      transferredBytes: 500,
      totalItems: 4,
      processedItems: 1,
      currentName: "two.bin",
      bytesPerSec: 250,
      cancelling: true,
    };

    upsertActiveTransfer(txA);
    upsertActiveTransfer(txB);
    // Upserting a fresh poll snapshot must preserve `cancelling: true`
    upsertActiveTransfer({ ...txB, transferredBytes: 900, cancelling: false });

    expect(activeTransfersForWindow("main").map((t) => t.taskKey)).toEqual(["transfer:101"]);
    expect(activeTransfersForWindow(winB).map((t) => t.taskKey)).toEqual(["archive:202"]);
    expect(activeTransfersForWindow(winB)[0].cancelling).toBe(true);

    // Closing winB migrates visibility of its still-running job to the remaining primary window
    removeExplorerWindow(winB);
    expect(activeTransfersForWindow("main").map((t) => t.taskKey)).toEqual([
      "transfer:101",
      "archive:202",
    ]);

    // Unregistering a window with an active conflict prompt auto-cancels its pending promise
    const orphanConflict = askConflictResolution(
      {
        kind: "move",
        destDir: "C:\\dst",
        source: sampleEntry("b.txt"),
        existing: sampleEntry("b.txt"),
        conflictIndex: 1,
        totalConflicts: 1,
      },
      uiB,
    );
    unregisterWindowActionUi(winB, uiB);
    expect(await orphanConflict).toEqual({ choice: "cancel", applyAll: false });
  } finally {
    removeActiveTransfer("transfer:101");
    removeActiveTransfer("archive:202");
    removeExplorerWindow(winB);
    unregisterWindowActionUi("main", uiA);
    unregisterWindowActionUi(winB, uiB);
  }
});

test("supports batch tab close operations (respecting pinned tabs) and cross-window tab merging", () => {
  const winB = openExplorerWindow({ initialPath: "C:\\WinB" });
  const storeA = createTabsStore({
    windowId: "main",
    initialPath: "C:\\Tab1",
    isPrimary: true,
    skipSessionRestore: true,
  });
  const storeB = createTabsStore({
    windowId: winB,
    initialPath: "C:\\WinB",
    skipSessionRestore: true,
  });
  registerTabsStore("main", storeA);
  registerTabsStore(winB, storeB);

  try {
    storeA.openNewTab("C:\\Tab2");
    storeA.openNewTab("C:\\Tab3");
    storeA.openNewTab("C:\\Tab4");
    storeA.openNewTab("C:\\Tab5");
    const [t1, t2, t3, t4, t5] = storeA.tabs();

    // Pin Tab4 -> moves to far left; pin Tab2 next -> appends after Tab4 in pinned group
    storeA.togglePinTab(t4.id);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual([
      "C:\\Tab4",
      "C:\\Tab1",
      "C:\\Tab2",
      "C:\\Tab3",
      "C:\\Tab5",
    ]);
    storeA.togglePinTab(t2.id);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual([
      "C:\\Tab4",
      "C:\\Tab2",
      "C:\\Tab1",
      "C:\\Tab3",
      "C:\\Tab5",
    ]);
    // Unpin Tab4 -> moves right after remaining pinned Tab2; then unpin Tab2 to restore order
    storeA.togglePinTab(t4.id);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual([
      "C:\\Tab2",
      "C:\\Tab4",
      "C:\\Tab1",
      "C:\\Tab3",
      "C:\\Tab5",
    ]);
    storeA.togglePinTab(t2.id);
    // Restore original [Tab1..Tab5] order before continuing batch-close assertions
    storeA.reorderTab(t1.id, 0);
    storeA.reorderTab(t2.id, 2);
    storeA.reorderTab(t3.id, 3);
    storeA.reorderTab(t4.id, 4);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual([
      "C:\\Tab1",
      "C:\\Tab2",
      "C:\\Tab3",
      "C:\\Tab4",
      "C:\\Tab5",
    ]);

    // Pin Tab1 so batch close operations never close it
    storeA.togglePinTab(t1.id);

    // Reorder Tab5 before Tab2, then move it back to the end
    storeA.reorderTab(t5.id, 1);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual([
      "C:\\Tab1",
      "C:\\Tab5",
      "C:\\Tab2",
      "C:\\Tab3",
      "C:\\Tab4",
    ]);
    storeA.reorderTab(t5.id, 5);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual([
      "C:\\Tab1",
      "C:\\Tab2",
      "C:\\Tab3",
      "C:\\Tab4",
      "C:\\Tab5",
    ]);

    // Close tabs to the right of Tab3 -> removes Tab4 & Tab5
    storeA.closeTabsToRight(t3.id);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual(["C:\\Tab1", "C:\\Tab2", "C:\\Tab3"]);
    expect(storeA.canReopenClosedTab()).toBe(true);

    // Reopen restores Tab5
    storeA.reopenClosedTab();
    expect(storeA.tabs().some((t) => t.left.path === "C:\\Tab5")).toBe(true);

    // Close tabs to the left of Tab3 -> skips pinned Tab1, removes Tab2
    storeA.closeTabsToLeft(t3.id);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual(["C:\\Tab1", "C:\\Tab3", "C:\\Tab5"]);

    // Close other tabs around Tab3 -> keeps pinned Tab1 and Tab3, closes Tab5
    storeA.closeOtherTabs(t3.id);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual(["C:\\Tab1", "C:\\Tab3"]);

    // Move Tab3 from main window into winB
    expect(moveTabToWindow(t3.id, "main", winB)).toBe(true);
    expect(storeA.tabs().map((t) => t.left.path)).toEqual(["C:\\Tab1"]);
    expect(storeB.tabs().map((t) => t.left.path)).toEqual(["C:\\WinB", "C:\\Tab3"]);

    // Close all unpinned tabs in winB -> resets to a single fresh default tab
    storeB.closeAllTabs();
    expect(storeB.tabs().length).toBe(1);

    // Moving the sole remaining tab from winB back into main closes winB automatically
    const soleTabId = storeB.tabs()[0].id;
    expect(moveTabToWindow(soleTabId, winB, "main")).toBe(true);
    expect(storeA.tabs().length).toBe(2);
    expect(openWindows().some((w) => w.id === winB)).toBe(false);
    // Keep unused references satisfied
    expect(t2.id).not.toBe(t4.id);
    expect(t5.id).not.toBe(t1.id);
  } finally {
    removeExplorerWindow(winB);
    unregisterTabsStore("main", storeA);
    unregisterTabsStore(winB, storeB);
  }
});

test("defaults Downloads folder to Group by Date modified and Sort by Date modified desc while allowing overrides", () => {
  const downloadsPath =
    FileSystem.quickAccess().find((item) => item.id === "downloads")?.path ??
    `${FileSystem.homeDir()}\\Downloads`;
  const plainPath = "C:\\PlainRegularFolder";

  // Regular folders default to Name asc / Group by none
  expect(sortKeyForPath(plainPath)).toBe("name");
  expect(sortDirForPath(plainPath)).toBe("asc");
  expect(groupByForPath(plainPath)).toBe("none");

  // Uncustomized Downloads folder defaults to Date modified desc + Group by Date modified
  expect(sortKeyForPath(downloadsPath)).toBe("modified");
  expect(sortDirForPath(downloadsPath)).toBe("desc");
  expect(groupByForPath(downloadsPath)).toBe("modified");

  // Explicit override to Group by none and Name sort works cleanly
  setFolderGroupBy(downloadsPath, "none");
  expect(groupByForPath(downloadsPath)).toBe("none");
  setFolderSort(downloadsPath, "name");
  expect(sortKeyForPath(downloadsPath)).toBe("name");
  expect(sortDirForPath(downloadsPath)).toBe("asc");

  // Restoring Downloads defaults
  setFolderGroupBy(downloadsPath, "modified");
  expect(groupByForPath(downloadsPath)).toBe("modified");
});

test("refreshes only affected visible panes across windows, including both sides of a move", () => {
  const calls: string[] = [];
  function register(id: string, left: string, right: string, dualPane: boolean) {
    const store = createTabsStore({
      windowId: id,
      initialTab: { ...makeTab(left), right: makePane(right), dualPane },
      skipSessionRestore: true,
    });
    store.bumpRefreshTick = (pane) => { calls.push(id + ":" + pane); };
    store.bumpGlobalSearchTick = (pane) => { calls.push(id + ":search-" + pane); };
    registerTabsStore(id, store);
    return store;
  }
  const first = register("split", "C:\\source", "D:\\target", true);
  const second = register("single", "d:/TARGET/", "D:\\target", false);
  const other = register("other", "C:\\source-old", "C:\\source\\dir\\nested", true);
  const refresh = (paths: string[]) => refreshChangedPaths(paths, { refreshDrives: false });
  try {
    refresh(["D:\\target\\file.txt", "d:/target/file.txt", "d:/target/other.txt"]);
    expect(calls).toEqual(["split:right", "single:left"]);
    calls.length = 0;
    refresh(["C:\\source\\dir", "D:\\target\\dir"]);
    expect(calls).toEqual(["split:left", "split:right", "single:left", "other:right"]);
    calls.length = 0;
    second.openNewTab("C:\\unrelated");
    other.paneIsGlobalSearch = (pane) => pane === "left";
    refresh([]);
    expect(calls).toEqual([]);
    refresh(["D:\\target\\file.txt"]);
    expect(calls).toEqual(["split:right", "other:search-left"]);
  } finally {
    for (const store of [first, second, other]) unregisterTabsStore(store.windowId, store);
  }
});

test("matches roots, UNC paths, archives and tagged entries without refreshing unrelated views", () => {
  const tagged = "C:\\refresh-" + Date.now() + "\\item.txt";
  try {
    toggleTagOnPaths([tagged], "red");
    const affected = createListingRefreshFilter([
      "C:\\root.txt", "\\\\Server\\Share\\folder", "C:\\Data\\project", tagged,
    ]);
    expect(affected("c:/")).toBe(true);
    const deep = ["C:\\Data\\nested\\file.txt"];
    expect(createListingRefreshFilter(deep)("C:\\Data")).toBe(false);
    expect(createListingRefreshFilter(deep, true)("C:\\Data")).toBe(true);
    expect(createListingRefreshFilter(deep, true)("C:\\Data\\sibling")).toBe(false);
    expect(affected("//server/share/")).toBe(true);
    expect(affected("\\\\server\\share\\folder\\inside")).toBe(true);
    expect(affected("\\\\server\\share\\folder2")).toBe(false);
    expect(affected(archiveViewPath("c:/data/project/test.zip", "inside"))).toBe(true);
    expect(affected(archiveViewPath("C:\\Data\\other.zip"))).toBe(false);
    expect(affected(tagViewPath("red"))).toBe(true);
    expect(createListingRefreshFilter(["Z:\\unrelated-" + Date.now()])(tagViewPath("red"))).toBe(false);
    for (const view of ["home://", "trash://", "settings://", "linux://", "disktree://C:\\Data"]) {
      expect(affected(view)).toBe(false);
    }
  } finally {
    clearTagsOnPaths([tagged]);
  }
});

test("no-op clearSelection and selection changes never re-trigger folder listing fetches", async () => {
  const curDir = FileSystem.currentDir();
  const emptyDir = FileSystem.createDir(`${curDir}\\.nsh`, `empty-click-test-${Date.now()}`);
  const store = createTabsStore({
    windowId: "click-stability-test",
    initialPath: emptyDir,
    skipSessionRestore: true,
  });
  try {
    const deadline = Date.now() + 3000;
    while ((store.paneListingLoading("left") || !store.paneListingPath("left")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(store.paneListingLoading("left")).toBe(false);
    expect(store.paneListingPath("left")).toBeTruthy();

    // No-op clearSelection when nothing is selected must not allocate a new tabs() array or reload
    const tabsBefore = store.tabs();
    store.clearSelection("left");
    expect(store.tabs()).toBe(tabsBefore);
    expect(store.paneListingLoading("left")).toBe(false);

    // Selecting then clearing updates selection cleanly without re-fetching the directory listing
    store.selectOnly(`${emptyDir}\\ghost.txt`, "left");
    expect(store.selectedPaths()).toEqual([`${emptyDir}\\ghost.txt`]);
    expect(store.paneListingLoading("left")).toBe(false);
    store.clearSelection("left");
    expect(store.selectedPaths()).toEqual([]);
    expect(store.paneListingLoading("left")).toBe(false);

    // Second consecutive clearSelection is again a strict no-op
    const tabsAfterClear = store.tabs();
    store.clearSelection("left");
    expect(store.tabs()).toBe(tabsAfterClear);
  } finally {
    store.dispose();
    FileSystem.deleteEntries([emptyDir]);
  }
});

test("copy history excludes unverifiable items and distinguishes them from committed moves", () => {
  const ui = createWindowActionUi();
  const plain = { from: "a", to: "b" };
  const verified = { from: "c", to: "d", copySnapshot: "digest" };
  const partial = { from: "e", to: "f", cleanup: { stage: "source" as const, detail: "locked" } };
  try {
    expect(reversiblePairs("move", [plain, partial], ui)).toEqual([plain]);
    expect(ui.toasts().length).toBe(0);
    expect(reversiblePairs("copy", [plain, verified], ui)).toEqual([verified]);
    expect(ui.toasts()[0].tone).toBe("warning");
    expect(ui.toasts()[0].message).toContain("1");
    expect(reversiblePairs("copy", [plain], ui)).toEqual([]);
  } finally {
    for (const toast of ui.toasts()) dismissToast(toast.id, ui);
  }
});

test("a partial move keeps tags on surviving source entries and the committed copy", async () => {
  const root = FileSystem.createDir(FileSystem.currentDir() + "\\.nsh", "partial-tags-" + Date.now());
  const from = FileSystem.createDir(root, "source");
  const to = FileSystem.createDir(root, "copy");
  const remaining = FileSystem.createFile(from, "locked.txt");
  const removed = FileSystem.createFile(from, "removed.txt");
  const pairs = [{ from, to }];
  try {
    toggleTagOnPaths([remaining, removed], "red");
    FileSystem.copyEntries([remaining, removed], to);
    FileSystem.deleteEntries([removed]);
    migrateMovedTags(pairs, await retainedSourceTags(pairs));
    const tagged = taggedPathsForColor("red");
    expect(tagged).toContain(remaining);
    expect(tagged).not.toContain(removed);
    expect(tagged).toContain(to + "\\locked.txt");
    expect(tagged).toContain(to + "\\removed.txt");
  } finally {
    clearTagsUnderPaths([root]);
    FileSystem.deleteEntries([root]);
  }
});

test("localizes nested recovery and undo errors without dropping recovery paths", () => {
  setLocale("zh-CN");
  try {
    const message = localizeNativeError(
      "“source”: Transfer cancelled. Could not restore “dest” from backup “saved”: denied",
    );
    expect(message).toContain("已取消传输");
    expect(message).toContain("备份“saved”");
    expect(message).toContain("“dest”");
    expect(message).toContain("denied");
    const rollback = localizeNativeError(
      "Cannot copy special file “pipe”. Could not restore “dest” from backup “saved”: Destination “dest” already exists.",
    );
    expect(rollback).toContain("无法复制特殊文件“pipe”。");
    expect(rollback).toContain("备份“saved”");
    expect(rollback).toContain("目标“dest”已存在。");
    expect(localizeNativeError("Could not verify “copy”: File changed during verification"))
      .toContain("验证期间文件发生了变化");
    expect(localizeNativeError("RECYCLE_TOO_LARGE:123")).toContain("回收站容量");
    expect(localizeNativeError("RECYCLE_UNAVAILABLE: unavailable")).toContain("未执行永久删除");
    expect(localizeNativeError("Cannot copy special file “pipe”.")).toContain("特殊文件");
    expect(localizeNativeError("Could not preserve link “logs”: Unsupported mount point"))
      .toContain("不支持复制此挂载点或重解析点");
    expect(localizeNativeError("“src”: Cannot copy symbolic link or junction “link”. The link target was not traversed."))
      .toContain("目录联接“link”");
  } finally {
    setLocale(null);
  }
});

test("prunes missing local paths when opening a tag view and clears descendant tags on permanent delete", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `tag-prune-test-${Date.now()}`);
  const liveFile = FileSystem.createFile(root, "alive.txt");
  const goneFile = FileSystem.createFile(root, "gone.txt");
  const subDir = FileSystem.createDir(root, "sub");
  const childFile = FileSystem.createFile(subDir, "nested.txt");
  const uncPath = "\\\\offline-test-host\\share\\remote.txt";

  try {
    toggleTagOnPaths([liveFile, goneFile, childFile, uncPath], "red");
    expect(tagCounts().red).toBe(4);

    // Deleting a directory clears tags on both the directory and tagged descendants inside it
    clearTagsUnderPaths([subDir]);
    expect(taggedPathsForColor("red")).not.toContain(childFile);
    expect(tagCounts().red).toBe(3);

    // Externally deleting `goneFile` and opening `tag://red` prunes the dead local path
    // while keeping both the live local file and the offline UNC path untouched
    FileSystem.deleteEntries([goneFile]);
    const listing = await loadPaneListing("tag://red", false);
    expect(listing.entries.map((e) => e.path)).toEqual([liveFile]);
    expect(taggedPathsForColor("red")).toContain(liveFile);
    expect(taggedPathsForColor("red")).not.toContain(goneFile);
    expect(taggedPathsForColor("red")).toContain(uncPath);
    expect(tagCounts().red).toBe(2);
  } finally {
    clearTagsOnPaths([liveFile, goneFile, childFile, uncPath]);
    FileSystem.deleteEntries([root]);
  }
});

test("reconcileKnownFolderShortcuts updates relocated Windows user folders and backfills legacy configs once", () => {
  const latestQuickAccess = [
    { id: "home", label: "Home", path: "C:\\Users\\alice" },
    { id: "desktop", label: "Desktop", path: "D:\\UserData\\Desktop" },
    { id: "downloads", label: "Downloads", path: "D:\\UserData\\Downloads" },
    { id: "documents", label: "Documents", path: "E:\\OneDrive\\Documents" },
    { id: "pictures", label: "Pictures", path: "D:\\UserData\\Pictures" },
    { id: "music", label: "Music", path: "C:\\Users\\alice\\Music" },
    { id: "videos", label: "Videos", path: "D:\\UserData\\Videos" },
  ];

  // Legacy un-customized config: stale C:\ paths + missing relocated folders -> syncs paths AND backfills missing ones
  const legacy = reconcileKnownFolderShortcuts(
    [
      { id: "desktop", label: "Desktop", path: "C:\\Users\\alice\\Desktop" },
      { id: "music", label: "Music", path: "C:\\Users\\alice\\Music" },
    ],
    [
      { id: "documents", label: "Documents", path: "C:\\Users\\alice\\Documents" },
      { label: "Projects", path: "F:\\repos" },
    ],
    latestQuickAccess,
    { quickGridCustomized: false, knownFoldersMigrated: false },
  );

  expect(legacy.changed).toBe(true);
  expect(legacy.knownFoldersMigrated).toBe(true);
  expect(legacy.grid.find((i) => i.id === "desktop")?.path).toBe("D:\\UserData\\Desktop");
  expect(legacy.grid.find((i) => i.id === "downloads")?.path).toBe("D:\\UserData\\Downloads");
  expect(legacy.grid.find((i) => i.id === "pictures")?.path).toBe("D:\\UserData\\Pictures");
  expect(legacy.grid.find((i) => i.id === "videos")?.path).toBe("D:\\UserData\\Videos");
  // Documents already lives in favorites -> its path is updated there and NOT duplicated into grid
  expect(legacy.grid.some((i) => i.id === "documents")).toBe(false);
  expect(legacy.favorites.find((i) => i.id === "documents")?.path).toBe("E:\\OneDrive\\Documents");
  expect(legacy.favorites.find((i) => i.path === "F:\\repos")?.label).toBe("Projects");

  // Customized config: updates relocated path for remaining items, but never re-adds user-removed items
  const customized = reconcileKnownFolderShortcuts(
    [{ id: "downloads", label: "Downloads", path: "C:\\Users\\alice\\Downloads" }],
    [],
    latestQuickAccess,
    { quickGridCustomized: true, knownFoldersMigrated: true },
  );
  expect(customized.changed).toBe(true);
  expect(customized.grid).toEqual([
    { id: "downloads", label: "Downloads", path: "D:\\UserData\\Downloads" },
  ]);

  // Already up-to-date config produces no redundant writes
  const noop = reconcileKnownFolderShortcuts(
    customized.grid,
    [],
    latestQuickAccess,
    { quickGridCustomized: true, knownFoldersMigrated: true },
  );
  expect(noop.changed).toBe(false);
});

test("invalidateFolderSizesForPaths clears mutated subtree and ancestors while keeping sibling folders cached", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `folder-size-inv-${Date.now()}`);
  const dirA = FileSystem.createDir(root, "dirA");
  const dirANested = FileSystem.createDir(dirA, "nested");
  const dirB = FileSystem.createDir(root, "dirB");
  FileSystem.writeTextFile(`${dirANested}\\a.txt`, "hello world");
  FileSystem.writeTextFile(`${dirB}\\b.txt`, "keep cached");

  try {
    clearFolderSizeCache();
    const rootList = (await FileSystem.listDir(root, true)).entries;
    const parentList = (await FileSystem.listDir(FileSystem.parentDir(root)!, true)).entries;
    const dirAList = (await FileSystem.listDir(dirA, true)).entries;
    const rootEntry = parentList.find((e) => e.path.toLowerCase() === root.toLowerCase())!;
    const dirAEntry = rootList.find((e) => e.path.toLowerCase() === dirA.toLowerCase())!;
    const dirBEntry = rootList.find((e) => e.path.toLowerCase() === dirB.toLowerCase())!;
    const nestedEntry = dirAList.find((e) => e.path.toLowerCase() === dirANested.toLowerCase())!;

    calculateFolderSizes([rootEntry, dirAEntry, dirBEntry, nestedEntry], {
      force: true,
      channel: "test-inv",
    });

    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (!folderSizeFor(rootEntry.path) ||
        !folderSizeFor(dirAEntry.path) ||
        !folderSizeFor(dirBEntry.path) ||
        !folderSizeFor(nestedEntry.path))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(folderSizeFor(rootEntry.path)?.bytes).toBeGreaterThan(0);
    expect(folderSizeFor(dirAEntry.path)?.bytes).toBeGreaterThan(0);
    expect(folderSizeFor(nestedEntry.path)?.bytes).toBeGreaterThan(0);
    const dirBSizeBefore = folderSizeFor(dirBEntry.path);
    expect(dirBSizeBefore?.bytes).toBeGreaterThan(0);

    // Deleting/mutating dirA invalidates dirA, dirA\nested, and ancestor root —
    // but sibling dirB stays warm in cache.
    invalidateFolderSizesForPaths([dirAEntry.path]);

    expect(folderSizeFor(dirAEntry.path)).toBeNull();
    expect(folderSizeFor(nestedEntry.path)).toBeNull();
    expect(folderSizeFor(rootEntry.path)).toBeNull();
    expect(folderSizeFor(dirBEntry.path)).toEqual(dirBSizeBefore);
  } finally {
    cleanupFolderSizeJobs();
    clearFolderSizeCache();
    FileSystem.deleteEntries([root]);
  }
});

test("dynamically scales and deduplicates DiskTree worker presets across CPU core counts", () => {
  expect(getAvailableDiskTreeWorkerPresets(1)).toEqual(["balanced"]);
  expect(resolveDiskTreeWorkers("balanced", 1)).toBe(1);
  expect(resolveEffectiveDiskTreeWorkerPreset("max", 1)).toBe("balanced");

  expect(getAvailableDiskTreeWorkerPresets(2)).toEqual(["balanced", "max"]);
  expect(resolveDiskTreeWorkers("balanced", 2)).toBe(1);
  expect(resolveDiskTreeWorkers("max", 2)).toBe(2);
  expect(resolveEffectiveDiskTreeWorkerPreset("aggressive", 2)).toBe("max");

  expect(getAvailableDiskTreeWorkerPresets(3)).toEqual(["miser", "balanced", "max"]);
  expect(getAvailableDiskTreeWorkerPresets(3).map((p) => resolveDiskTreeWorkers(p, 3))).toEqual([
    1, 2, 3,
  ]);

  expect(getAvailableDiskTreeWorkerPresets(4)).toEqual(["miser", "balanced", "aggressive", "max"]);
  expect(getAvailableDiskTreeWorkerPresets(4).map((p) => resolveDiskTreeWorkers(p, 4))).toEqual([
    1, 2, 3, 4,
  ]);

  expect(getAvailableDiskTreeWorkerPresets(8).map((p) => resolveDiskTreeWorkers(p, 8))).toEqual([
    1, 2, 4, 8,
  ]);

  expect(getAvailableDiskTreeWorkerPresets(16).map((p) => resolveDiskTreeWorkers(p, 16))).toEqual([
    2, 4, 8, 16,
  ]);

  // Across every core count 1..32, visible presets must be strictly ascending and never exceed host CPUs.
  for (let cpus = 1; cpus <= 32; cpus++) {
    const presets = getAvailableDiskTreeWorkerPresets(cpus);
    expect(presets.length).toBeGreaterThanOrEqual(1);
    let prev = 0;
    for (const p of presets) {
      const w = resolveDiskTreeWorkers(p, cpus);
      expect(w).toBeGreaterThan(prev);
      expect(w).toBeLessThanOrEqual(cpus);
      prev = w;
    }
  }
});

test("tracks task handles independently and releases each native job once", () => {
  const before = blockingTaskCount();
  const events: string[] = [];
  const transfer = registerTask("move", {
    hidden: true,
    blocksQuit: true,
    pause: () => events.push("pause"),
    resume: () => events.push("resume"),
    cancel: () => events.push("cancel"),
    release: () => events.push("release"),
  });
  const scan = registerTask("gitStatus");
  try {
    expect(blockingTaskCount()).toBe(before + 1);
    transfer.pause?.();
    transfer.pause?.();
    transfer.resume?.();
    transfer.cancel?.();
    transfer.report(2, 4, false);
    expect(transfer.progress).toBe(0.5);
    expect(transfer.status).toBe("cancelling");
    expect(scan.status).toBe("running");
    transfer.dispose();
    transfer.finish("completed");
    expect(transfer.status).toBe("cancelled");
    expect(events).toEqual(["pause", "resume", "cancel", "release"]);
    expect(blockingTaskCount()).toBe(before);
  } finally {
    transfer.dispose();
    scan.dispose();
  }
});

test("index monitoring and updates stay out of the bottom task bar", async () => {
  await taskSettingsReady;
  const before = inlineTasks().length;
  const results = finishedTasks().length;
  const visibleIds = () => inlineTasks().map((task) => task.id);
  const original = visibleIds();
  const jobs = [
    registerTask("searchIndex"),
    registerTask("updateCheck", { priority: "maintenance" }),
    registerTask("updateCheck", { priority: "foreground" }),
    registerTask("updateDownload", { priority: "foreground" }),
    registerTask("updateDownload", { priority: "maintenance" }),
  ];
  try {
    expect(visibleIds()).toEqual(original);
    expect(inlineTasks().length).toBe(before);
    for (const job of jobs) {
      expect(await job.ready).toBe(true);
      expect(getBackgroundTask(job.id)).toBe(job);
      job.report(1, 2);
      expect(job.progress).toBe(0.5);
      expect(visibleIds()).toEqual(original);
      job.finish("completed");
    }
    expect(finishedTasks().length).toBe(results);
    expect(inlineTasks().length).toBe(before);
  } finally {
    for (const job of jobs) job.dispose();
  }
});

test("reserves capacity for user operations and schedules queued jobs by priority then FIFO", () => {
  const scheduler = createTaskScheduler();
  scheduler.setLimit(2);
  const started: string[] = [];
  const scan = scheduler.enqueue("scan", () => started.push("scan"));
  const background = scheduler.enqueue("maintenance", () => started.push("maintenance"));
  const second = scheduler.enqueue("scan", () => started.push("second"));
  const removed = scheduler.enqueue("foreground", () => started.push("first"));
  const next = scheduler.enqueue("foreground", () => started.push("next"));
  const last = scheduler.enqueue("foreground", () => started.push("last"));
  expect(started).toEqual(["scan", "first"]);
  removed();
  removed();
  expect(started).toEqual(["scan", "first", "next"]);
  scan();
  expect(started).toEqual(["scan", "first", "next", "last"]);
  next();
  last();
  expect(started).toEqual(["scan", "first", "next", "last", "second"]);
  second();
  expect(started).toEqual(["scan", "first", "next", "last", "second", "maintenance"]);
  background();
});

test("changing the task limit drains queued work without interrupting active jobs", () => {
  const scheduler = createTaskScheduler();
  const started: number[] = [];
  scheduler.suspend();
  scheduler.setLimit(1);
  const jobs = [1, 2, 3, 4].map((id) => scheduler.enqueue("foreground", () => started.push(id)));
  jobs[2]();
  expect(started).toEqual([]);
  scheduler.resume();
  expect(started).toEqual([1]);
  scheduler.setLimit(2);
  expect(started).toEqual([1, 2]);
  scheduler.setLimit(1);
  jobs[0]();
  expect(started).toEqual([1, 2]);
  jobs[1]();
  expect(started).toEqual([1, 2, 4]);
  jobs[3]();
});

test("cancelling a queued task never calls the native cancellation handler", async () => {
  await taskSettingsReady;
  const held: ReturnType<typeof registerTask>[] = [];
  const events: string[] = [];
  try {
    for (let i = 0; i < MAX_TASKS; i++) {
      held.push(registerTask("gitStatus", { priority: "foreground" }));
    }
    const pending = registerTask("folderSize", {
      priority: "maintenance",
      cancel: () => events.push("cancel"),
      release: () => events.push("release"),
    });
    held.push(pending);
    expect(pending.status).toBe("queued");
    pending.cancel?.();
    expect(await pending.ready).toBe(false);
    expect(pending.status).toBe("cancelled");
    expect(events).toEqual(["release"]);
  } finally {
    for (const task of held) task.dispose();
  }
});

test("a queued transfer leaves the waiting list when its live progress takes over", async () => {
  await taskSettingsReady;
  const held = Array.from({ length: MAX_TASKS }, () =>
    registerTask("gitStatus", { priority: "foreground" }),
  );
  const transfer = registerTask("copy", {
    priority: "foreground",
    transferBanner: true,
    label: "source/OrcaSlicer",
    destination: "target/3mf-engine",
  });
  const waiting = () => inlineTasks().some((item) => item.id === transfer.id);
  try {
    expect(waiting()).toBe(true);
    expect(transfer.label).toBe("OrcaSlicer → 3mf-engine");
    for (const job of held) job.dispose();
    expect(await transfer.ready).toBe(true);
    expect(waiting()).toBe(false);
    transfer.finish("completed");
    expect(finishedTasks().filter((item) => item.id === transfer.id).length).toBe(1);
  } finally {
    transfer.dispose();
    for (const job of held) job.dispose();
    clearFinishedTasks();
  }
});

test("finished tasks retain their results without retaining active handles", () => {
  const before = inlineTasks().length;
  const blocking = blockingTaskCount();
  for (const result of ["completed", "cancelled", "failed"] as const) {
    const task = registerTask("copy", { label: "folder/example.txt", blocksQuit: true });
    task.finish(result);
    task.finish("failed");
    expect(getBackgroundTask(task.id)).toBe(undefined);
    expect(inlineTasks().length).toBe(before);
    expect(blockingTaskCount()).toBe(blocking);
    expect(finishedTasks().filter((item) => item.id === task.id)).toEqual([
      { id: task.id, windowId: task.windowId, kind: "copy", label: "example.txt", status: result },
    ]);
  }
  const count = finishedTasks().length;
  registerTask("gitStatus").finish("completed");
  registerTask("extract").finish("completed", true);
  expect(finishedTasks().length).toBe(count);
  expect(
    finishedTasks()
      .slice(0, 3)
      .map((item) => item.status),
  ).toEqual(["failed", "cancelled", "completed"]);

  const active = registerTask("move", { blocksQuit: true });
  try {
    clearFinishedTasks();
    expect(finishedTasks()).toEqual([]);
    expect(getBackgroundTask(active.id)).toBe(active);
    expect(inlineTasks().length).toBe(before + 1);
    expect(blockingTaskCount()).toBe(blocking + 1);
  } finally {
    active.dispose();
    clearFinishedTasks();
  }
});

test("closed originating window cancels future prompts and routes notices to a live window", async () => {
  const uiMain = createWindowActionUi();
  const uiSecond = createWindowActionUi();
  const winSecond = openExplorerWindow();
  registerWindowActionUi("main", uiMain);
  registerWindowActionUi(winSecond, uiSecond);
  try {
    unregisterWindowActionUi(winSecond, uiSecond);
    removeExplorerWindow(winSecond);

    const conflictRes = await askConflictResolution(
      {
        kind: "copy",
        destDir: "C:\\dst",
        source: sampleEntry("a.txt"),
        existing: sampleEntry("a.txt"),
        conflictIndex: 1,
        totalConflicts: 1,
      },
      uiSecond,
    );
    expect(conflictRes).toEqual({ choice: "cancel", applyAll: false });
    expect(uiSecond.conflictPrompt()).toBeNull();

    const pwRes = await askArchivePassword("C:\\secret.zip", "secret.zip", false, uiSecond);
    expect(pwRes).toBeNull();
    expect(uiSecond.dialog()).toBeNull();

    showNotice("Recovery backup kept", true, uiSecond);
    expect(uiSecond.toasts().length).toBe(0);
    expect(uiMain.toasts().some((item) => item.message === "Recovery backup kept")).toBe(true);
  } finally {
    unregisterWindowActionUi("main", uiMain);
    unregisterWindowActionUi(winSecond, uiSecond);
  }
});
