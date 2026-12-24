// Undo/Redo history stack, two-phase transactional batch rename, and file/folder creation actions.
import { childPath, copyVariant, pathConflict, reservePaths } from "./pathConflicts";
import { batch, signal } from "nsh";
import { FileSystem, type FileEntry, type TransferPair } from "explorer-fs";
import { OsShell } from "os-shell";
import { folderTitleFromPath } from "../format";
import { localizeNativeError, t } from "../i18n";
import { isArchiveView } from "../archivePath";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import { newFolderDialog } from "./prefs";
import { migrateMovedTags, retainedSourceTags } from "./tags";
import {
  activePane,
  bumpTrashVersion,
  getAllTabsStores,
  isNonDirectoryPath,
  isVirtualView,
  paneState,
  paneVisibleEntries,
  primarySelectedEntry,
  refreshChangedPaths,
  selectedEntries,
  selectOnly,
  updatePane,
  type PaneId,
} from "./tabs";
import {
  beginOperation,
  captureActionOrigin,
  currentUi,
  inlineRename,
  inlineRenameDraft,
  openNewFolderDialog,
  setDialogState,
  setInlineRenameState,
  showCleanupWarnings,
  showNotice,
  type UndoRecord,
  type WindowActionUi,
} from "./actionsCore";

const MAX_UNDO_STACK = 50;

const _undoStack = signal<UndoRecord[]>([]);
const _redoStack = signal<UndoRecord[]>([]);

export const canUndo = () => _undoStack().length > 0;
export const canRedo = () => _redoStack().length > 0;
export const undoLabel = () => {
  const s = _undoStack();
  return s.length > 0 ? s[s.length - 1].label : "";
};
export const redoLabel = () => {
  const s = _redoStack();
  return s.length > 0 ? s[s.length - 1].label : "";
};

// A committed transfer starts a new history branch even when none of it can be undone.
export function pushUndo(record: UndoRecord | null) {
  batch(() => {
    if (record) _undoStack.update((stack) => [...stack.slice(-(MAX_UNDO_STACK - 1)), record]);
    _redoStack.set([]);
  });
}

export function reversiblePairs(
  kind: UndoRecord["kind"],
  pairs: TransferPair[],
  ui: WindowActionUi,
): TransferPair[] {
  const clean = pairs.filter((pair) => !pair.cleanup);
  if (kind !== "copy") return clean;
  const withSnapshot = clean.filter((pair) => !!pair.copySnapshot);
  const count = clean.length - withSnapshot.length;
  if (count) {
    showNotice(t("actions.copyUndoUnavailable", { count }), false, ui, { tone: "warning" });
  }
  return withSnapshot;
}

export function historyRecord(kind: UndoRecord["kind"], pairs: TransferPair[]): UndoRecord {
  const first = pairs[0];
  let label = "";
  if (kind === "rename") {
    label =
      pairs.length === 1
        ? t("actions.histRenameOne", {
            from: folderTitleFromPath(first.from),
            to: folderTitleFromPath(first.to),
          })
        : t("actions.histBatchRename", { count: pairs.length });
  } else if (kind === "copy") {
    label =
      pairs.length === 1
        ? t("actions.histCopyOne", { name: folderTitleFromPath(first.to) })
        : t("actions.histCopyMany", { count: pairs.length });
  } else {
    label =
      pairs.length === 1
        ? t("actions.histMoveOne", { name: folderTitleFromPath(first.to) })
        : t("actions.histMoveMany", { count: pairs.length });
  }
  return { kind, pairs, label };
}

let batchTempSeq = 1;

function executeTwoPhaseRenames(items: { from: string; toName: string }[]): TransferPair[] {
  if (items.length === 0) return [];
  const staged: { originalFrom: string; tempPath: string; toName: string }[] = [];
  const stamp = Date.now();
  try {
    for (let i = 0; i < items.length; i++) {
      const { from, toName } = items[i];
      const tempName = `.velofiles_batch_tmp_${stamp}_${i}_${batchTempSeq++}`;
      const tempPath = FileSystem.renameEntry(from, tempName);
      staged.push({ originalFrom: from, tempPath, toName });
    }
  } catch (err) {
    for (let i = staged.length - 1; i >= 0; i--) {
      const s = staged[i];
      try {
        FileSystem.renameEntry(s.tempPath, folderTitleFromPath(s.originalFrom));
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  }

  const finished: { originalFrom: string; tempPath: string; finalPath: string }[] = [];
  try {
    for (const s of staged) {
      const finalPath = FileSystem.renameEntry(s.tempPath, s.toName);
      finished.push({ originalFrom: s.originalFrom, tempPath: s.tempPath, finalPath });
    }
    const pairs = finished.map((f) => ({ from: f.originalFrom, to: f.finalPath }));
    for (const pair of pairs) {
      for (const store of getAllTabsStores()) store.remapMovedPath(pair.from, pair.to);
    }
    return pairs;
  } catch (err) {
    for (let i = finished.length - 1; i >= 0; i--) {
      const f = finished[i];
      try {
        f.tempPath = FileSystem.renameEntry(
          f.finalPath,
          `.velofiles_batch_rb_${stamp}_${i}_${batchTempSeq++}`,
        );
      } catch {
        try {
          FileSystem.renameEntry(f.finalPath, folderTitleFromPath(f.originalFrom));
          f.tempPath = "";
        } catch {
          // Best-effort rollback
        }
      }
    }
    for (let i = staged.length - 1; i >= finished.length; i--) {
      const s = staged[i];
      try {
        FileSystem.renameEntry(s.tempPath, folderTitleFromPath(s.originalFrom));
      } catch {
        // Best-effort rollback
      }
    }
    for (let i = finished.length - 1; i >= 0; i--) {
      const f = finished[i];
      if (!f.tempPath) continue;
      try {
        FileSystem.renameEntry(f.tempPath, folderTitleFromPath(f.originalFrom));
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  }
}

async function replayPair(
  kind: UndoRecord["kind"],
  pair: TransferPair,
  undo: boolean,
): Promise<TransferPair> {
  if (kind === "copy") {
    if (undo) {
      if (!pair.copySnapshot || !(await FileSystem.matchesCopySnapshot(pair.to, pair.copySnapshot))) {
        throw new Error(t("actions.copyUndoChanged", { path: pair.to }));
      }
      // Never fall back to permanent deletion if the volume cannot recycle this item.
      if ((await OsShell.trashEntriesAsync([pair.to])) !== 1) {
        throw new Error(t("actions.copyUndoChanged", { path: pair.to }));
      }
      return pair;
    }
    const dest = FileSystem.parentDir(pair.to);
    if (!dest) throw new Error("Copy destination has no parent directory.");
    const result = await FileSystem.transferEntriesAsync([pair.from], dest, "copy");
    if (result.error) throw new Error(result.error);
    return result.completed[0];
  }
  const from = undo ? pair.to : pair.from;
  const to = undo ? pair.from : pair.to;
  const cleanup = await FileSystem.moveExactAsync(from, to);
  return cleanup ? { ...pair, cleanup } : pair;
}

let isReplayingHistory = false;

async function replayHistory(direction: "undo" | "redo"): Promise<void> {
  if (isReplayingHistory) {
    showNotice(t("actions.historyBusy"), true);
    return;
  }
  const origin = captureActionOrigin();
  const originPane = origin.tabs.activePane();
  const undo = direction === "undo";
  const source = undo ? _undoStack : _redoStack;
  const target = undo ? _redoStack : _undoStack;
  const stack = source();
  const action = stack[stack.length - 1];
  if (!action) return;

  const from = action.pairs.map((pair) => pair.from);
  const to = action.pairs.map((pair) => pair.to);
  // Redo calls transferEntriesAsync, which recomputes the destination from
  // the source name even if the previous copy had a keep-both suffix.
  const outputs =
    action.kind === "copy" && !undo
      ? action.pairs.map((pair) => {
          const parent = FileSystem.parentDir(pair.to);
          return parent ? childPath(parent, folderTitleFromPath(pair.from)) : pair.to;
        })
      : [];
  const release = reservePaths(
    action.kind !== "copy"
      ? { write: [...from, ...to] }
      : undo
        ? { write: to, trash: "add" }
        : {
            read: from,
            write: outputs.filter((path, i) => path !== from[i]),
            numbered: outputs.map(copyVariant),
          },
  );
  if (typeof release === "string") {
    showNotice(release, true, origin.ui);
    return;
  }
  isReplayingHistory = true;
  const isAsyncIo = action.kind !== "rename";
  const operation = isAsyncIo
    ? beginOperation("history", {
        priority: "foreground",
        windowId: origin.windowId,
        label: action.pairs[0]?.to,
      })
    : null;

  const pending = undo ? action.pairs.slice().reverse() : action.pairs;
  let completed: TransferPair[] = [];
  let remaining: TransferPair[] = [];
  let failure: string | null = null;
  let moves: TransferPair[] = [];
  let warnings: TransferPair[] = [];
  let retained: Set<string> | undefined;

  try {
    if (operation && (!(await operation.ready) || operation.disposed)) return;
    // Another window may have changed the history while this command waited.
    if (source()[source().length - 1] !== action) {
      operation?.finish("cancelled");
      return;
    }
    if (action.kind === "rename") {
      try {
        const renameInputs = pending.map((pair) => ({
          from: undo ? pair.to : pair.from,
          toName: folderTitleFromPath(undo ? pair.from : pair.to),
        }));
        const executed = executeTwoPhaseRenames(renameInputs);
        completed = undo
          ? executed.map((ex) => ({ from: ex.to, to: ex.from }))
          : executed;
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
    } else {
      for (const pair of pending) {
        try {
          completed.push(await replayPair(action.kind, pair, undo));
          operation?.report(completed.length, pending.length);
        } catch (err) {
          failure = err instanceof Error ? err.message : String(err);
          break;
        }
      }
      if (completed.length > 0) {
        remaining = pending.slice(completed.length);
      }
    }
    if (undo) {
      completed.reverse();
      remaining.reverse();
    }
    if (action.kind !== "copy") {
      // History always stores the forward direction. Tags and diagnostics need the actual move.
      moves = undo ? completed.map((pair) => ({ ...pair, from: pair.to, to: pair.from })) : completed;
      warnings = moves.filter((pair) => pair.cleanup);
      const partial = warnings.filter((pair) => pair.cleanup?.stage === "source");
      if (partial.length) retained = await retainedSourceTags(partial);
    }
  } finally {
    release();
    operation?.finish(failure !== null || warnings.length > 0 ? "failed" : "completed");
    isReplayingHistory = false;
  }

  if (completed.length > 0) {
    const reversible = reversiblePairs(action.kind, completed, origin.ui);
    const affectedPaths =
      action.kind === "copy"
        ? completed.map((pair) => pair.to)
        : completed.flatMap((pair) => [pair.from, pair.to]);
    invalidateFolderSizesForPaths(affectedPaths);
    batch(() => {
      let actionRemoved = false;
      source.update((current) => {
        const idx = current.lastIndexOf(action);
        if (idx === -1) return current;
        actionRemoved = true;
        const next = current.slice();
        if (remaining.length) next.splice(idx, 1, historyRecord(action.kind, remaining));
        else next.splice(idx, 1);
        return next;
      });
      if (reversible.length && actionRemoved) {
        target.update((items) => [
          ...items.slice(-(MAX_UNDO_STACK - 1)),
          historyRecord(action.kind, reversible),
        ]);
      }
      if (action.kind !== "copy") {
        migrateMovedTags(moves, retained);
        origin.tabs.removePathsFromSelection(
          moves.filter((pair) => pair.cleanup?.stage !== "source").map((pair) => pair.from),
        );
      } else if (undo) {
        origin.tabs.removePathsFromSelection(completed.map((pair) => pair.to));
      }
      if (action.kind === "rename") {
        const nextPaths = completed.map((pair) => (undo ? pair.from : pair.to));
        origin.tabs.updatePane(originPane, (p) => ({
          ...p,
          selectedPaths: nextPaths,
          selectionAnchor: nextPaths[0] ?? null,
          selectionFocus: nextPaths[0] ?? null,
        }));
      }
      refreshChangedPaths(affectedPaths, { refreshDrives: action.kind !== "rename" });
      if (action.kind === "copy" && undo) bumpTrashVersion();
    });
  }

  if (warnings.length) {
    const extra = failure !== null ? [localizeNativeError(failure)] : [];
    showCleanupWarnings(warnings, completed.length, pending.length, origin.ui, extra);
  } else if (failure !== null) {
    showNotice(
      undo
        ? t("actions.undoFailed", {
            action: action.label,
            done: completed.length,
            total: pending.length,
            error: localizeNativeError(failure),
          })
        : t("actions.redoFailed", {
            action: action.label,
            done: completed.length,
            total: pending.length,
            error: localizeNativeError(failure),
          }),
      true,
      origin.ui,
    );
  } else {
    showNotice(
      undo
        ? t("actions.undid", { action: action.label })
        : t("actions.redid", { action: action.label }),
      false,
      origin.ui,
    );
  }
}

export function undoLastAction() {
  void replayHistory("undo");
}

export function redoLastAction() {
  void replayHistory("redo");
}

export function createFolder(name: string): string | null {
  try {
    const pane = activePane();
    const curPath = paneState(pane).path;
    if (isNonDirectoryPath(curPath)) {
      return t("actions.cannotCreateInView");
    }
    const conflict = pathConflict({ write: [childPath(curPath, name.trim())] });
    if (conflict) return conflict;
    const created = FileSystem.createDir(curPath, name);
    invalidateFolderSizesForPaths([created]);
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: [created],
        selectionAnchor: created,
        selectionFocus: created,
      }));
      refreshChangedPaths([created], { refreshDrives: false });
    });
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function createFile(name: string): string | null {
  try {
    const pane = activePane();
    const parent = paneState(pane).path;
    const conflict = pathConflict({ write: [childPath(parent, name.trim())] });
    if (conflict) return conflict;
    const created = FileSystem.createFile(parent, name);
    invalidateFolderSizesForPaths([created]);
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({ ...p, selectedPaths: [created] }));
      refreshChangedPaths([created], { refreshDrives: false });
    });
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export async function createFolderAndRename(): Promise<void> {
  const pane = activePane();
  const curPath = paneState(pane).path;
  if (isNonDirectoryPath(curPath)) {
    showNotice(t("actions.cannotCreateInView"), true);
    return;
  }
  try {
    const base = t("dialogs.newFolderDefault");
    const taken = new Set(
      (await FileSystem.listDir(curPath, true)).entries.map((e) => e.name.toLowerCase()),
    );
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} (${n})`;
    const busy = pathConflict({ write: [childPath(curPath, name)] });
    if (busy) return showNotice(busy, true);
    const created = FileSystem.createDir(curPath, name);
    invalidateFolderSizesForPaths([created]);
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: [created],
        selectionAnchor: created,
        selectionFocus: created,
      }));
      refreshChangedPaths([created], { refreshDrives: false });
    });
    const [entry] = await FileSystem.statEntries([created]);
    if (entry) startInlineRename(entry, pane);
  } catch (err) {
    showNotice(localizeNativeError(err instanceof Error ? err.message : String(err)), true);
  }
}

export function newFolderAction(): void {
  if (newFolderDialog()) {
    openNewFolderDialog();
    return;
  }
  void createFolderAndRename();
}

function renamePaths(entry: FileEntry, name: string) {
  const parent = FileSystem.parentDir(entry.path);
  return parent ? [entry.path, childPath(parent, name.trim())] : [entry.path];
}

export function renameEntry(
  entry: FileEntry,
  newName: string,
  targetPane?: PaneId,
): string | null {
  try {
    const pane = targetPane ?? activePane();
    const conflict = pathConflict({ write: renamePaths(entry, newName) });
    if (conflict) return conflict;
    const renamed = FileSystem.renameEntry(entry.path, newName);
    batch(() => {
      if (renamed !== entry.path) {
        const pairs = [{ from: entry.path, to: renamed }];
        const affectedPaths = [entry.path, renamed];
        invalidateFolderSizesForPaths(affectedPaths);
        migrateMovedTags(pairs);
        for (const store of getAllTabsStores()) store.remapMovedPath(entry.path, renamed);
        pushUndo(historyRecord("rename", pairs));
        refreshChangedPaths(affectedPaths, { refreshDrives: false });
      }
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: [renamed],
        selectionAnchor: renamed,
        selectionFocus: renamed,
      }));
    });
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function batchRenameEntries(renames: { entry: FileEntry; newName: string }[]): string | null {
  const changing = renames.filter((r) => r.entry.name !== r.newName);
  if (changing.length === 0) {
    setDialogState(null);
    return null;
  }
  try {
    const pane = activePane();
    const conflict = pathConflict({
      write: changing.flatMap((r) => renamePaths(r.entry, r.newName)),
    });
    if (conflict) return conflict;
    const pairs = executeTwoPhaseRenames(
      changing.map((r) => ({ from: r.entry.path, toName: r.newName })),
    );
    const pairMap = new Map(pairs.map((p) => [p.from.toLowerCase(), p.to]));
    const nextPaths = renames.map((r) => pairMap.get(r.entry.path.toLowerCase()) ?? r.entry.path);
    const affectedPaths = pairs.flatMap((p) => [p.from, p.to]);
    batch(() => {
      invalidateFolderSizesForPaths(affectedPaths);
      migrateMovedTags(pairs);
      pushUndo(historyRecord("rename", pairs));
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: nextPaths,
        selectionAnchor: nextPaths[0] ?? null,
        selectionFocus: nextPaths[0] ?? null,
      }));
      refreshChangedPaths(affectedPaths, { refreshDrives: false });
    });
    showNotice(
      pairs.length === 1
        ? t("actions.renamedOne")
        : t("actions.renamedMany", { count: pairs.length }),
    );
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function startInlineRename(entry?: FileEntry, pane?: PaneId) {
  const ui = currentUi();
  const p = pane ?? activePane();
  const curPath = paneState(p).path;
  if (isArchiveView(curPath) || isVirtualView(curPath)) return;
  const target = entry ?? primarySelectedEntry();
  if (!target || isArchiveView(target.path)) return;
  batch(() => {
    setDialogState(null, ui);
    selectOnly(target.path, p);
    setInlineRenameState({ pane: p, entry: target }, target.name, ui);
  });
}

export function cancelInlineRename() {
  batch(() => {
    setInlineRenameState(null, "");
  });
}

export function commitInlineRename(rawName?: string): boolean {
  const target = inlineRename();
  if (!target) return false;
  const next = (rawName ?? inlineRenameDraft()).trim();
  batch(() => {
    setInlineRenameState(null, "");
  });
  if (!next || next === target.entry.name) {
    return true;
  }
  const err = renameEntry(target.entry, next, target.pane);
  if (err) {
    showNotice(err, true);
    return false;
  }
  return true;
}

/** Tab/Shift+Tab while renaming: commit, then rename the next/previous visible entry, wrapping at the edges. */
export function cycleInlineRename(delta: 1 | -1) {
  const target = inlineRename();
  if (!target) return;
  const list = paneVisibleEntries(target.pane);
  const idx = list.findIndex((e) => e.path === target.entry.path);
  const next = idx === -1 ? undefined : list[(idx + delta + list.length) % list.length];
  if (!commitInlineRename()) return;
  if (next && next.path !== target.entry.path) startInlineRename(next, target.pane);
}

export function openRenameDialog(entry?: FileEntry, pane?: PaneId) {
  const p = pane ?? activePane();
  if (isArchiveView(paneState(p).path) || isVirtualView(paneState(p).path)) return;
  if (!entry) {
    const sel = selectedEntries();
    if (sel.length >= 2) {
      setDialogState({ kind: "batchRename", entries: sel });
      return;
    }
    const target = primarySelectedEntry();
    if (!target || isArchiveView(target.path)) return;
    startInlineRename(target, p);
    return;
  }
  if (isArchiveView(entry.path)) return;
  startInlineRename(entry, p);
}

export function openBatchRenameDialog(entries?: FileEntry[]) {
  const targets = entries ?? selectedEntries();
  if (targets.length >= 2) {
    setDialogState({ kind: "batchRename", entries: targets });
  } else if (targets.length === 1) {
    startInlineRename(targets[0]);
  }
}
