// Async file copy/move transfers, paste, dual-pane transfer, and folder drag-drop actions.
import { childPath, copyVariant, reservePaths } from "./pathConflicts";
import { runFileJob } from "./fileJobs";
import { batch } from "nsh";
import { AlertDialog } from "nsh/base";
import {
  FileSystem,
  type ConflictPolicy,
  type FileEntry,
  type TransferKind,
  type TransferLinkIssue,
  type TransferPair,
  type TransferPlanItem,
} from "explorer-fs";
import { isArchiveView } from "../archivePath";
import { fileUrlsToPaths, folderTitleFromPath } from "../format";
import { localizeNativeError, t } from "../i18n";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import {
  dualPaneEnabled,
  isNonDirectoryPath,
  refreshChangedPaths,
  type PaneId,
} from "./tabs";
import { migrateMovedTags, retainedSourceTags } from "./tags";
import {
  askConflictResolution,
  captureActionOrigin,
  clipboardForPaste,
  refreshSystemClipboard,
  finishCut,
  showCleanupWarnings,
  showNotice,
  type ActionOrigin,
} from "./actionsCore";
import { historyRecord, pushUndo, reversiblePairs } from "./actionsHistory";
import { extractSelectedArchiveItems } from "./actionsArchive";
import { externalDropMode } from "./dropMode";
import { isRecentExternalDragPath, waitForExternalDragIfActive } from "./dragDrop";

export interface TransferBatchOutcome {
  completed: TransferPair[];
  processedCount: number;
  skippedSources: string[];
  cancelled: boolean;
  error: string | null;
}

function normalizeDirKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isSameOrAncestor(sourcePath: string, destDir: string): boolean {
  const src = sourcePath.replace(/[\\/]+$/, "").toLowerCase();
  const dst = destDir.replace(/[\\/]+$/, "").toLowerCase();
  if (!src || !dst) return false;
  return src === dst || dst.startsWith(`${src}\\`) || dst.startsWith(`${src}/`);
}

export async function transferEntries(
  kind: TransferKind,
  paths: string[],
  dest: string,
  origin: ActionOrigin = captureActionOrigin(),
): Promise<TransferBatchOutcome> {
  if (!paths.length || !dest || isNonDirectoryPath(dest)) {
    return { completed: [], processedCount: 0, skippedSources: [], cancelled: false, error: null };
  }
  if (origin.ui.conflictPrompt()) {
    showNotice(t("actions.finishConflictFirst"), true, origin.ui);
    return { completed: [], processedCount: 0, skippedSources: [], cancelled: false, error: null };
  }

  const destKey = normalizeDirKey(dest);
  const probePaths = new Set<string>();
  const expectedDestByIndex: (string | null)[] = paths.map((src) => {
    probePaths.add(src);
    const parent = FileSystem.parentDir(src) ?? "";
    if (normalizeDirKey(parent) === destKey) return null;
    const dstPath = childPath(dest, folderTitleFromPath(src));
    probePaths.add(dstPath);
    return dstPath;
  });

  const outputs = expectedDestByIndex.filter((p): p is string => p !== null);
  const release = reservePaths({
    read: kind === "copy" ? paths : [],
    write: kind === "move" ? [...paths, ...outputs] : outputs,
    numbered: paths.map((src, i) => copyVariant(expectedDestByIndex[i] ?? src)),
  });
  if (typeof release === "string") {
    showNotice(release, true, origin.ui);
    return {
      completed: [],
      processedCount: 0,
      skippedSources: [],
      cancelled: false,
      error: release,
    };
  }
  try {
    let stats: FileEntry[];
    try {
      stats = await FileSystem.statEntries(Array.from(probePaths));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      showNotice(error, true, origin.ui);
      return { completed: [], processedCount: 0, skippedSources: [], cancelled: false, error };
    }
    return await executeTransfer(kind, paths, dest, origin, expectedDestByIndex, stats);
  } finally {
    release();
  }
}

async function resolveLinkIssue(
  jobId: number,
  issue: TransferLinkIssue,
  origin: ActionOrigin,
  cancelTask: () => void,
) {
  let skip = false;
  try {
    const { action } = await AlertDialog.show({
      title: t("actions.linkFailed"),
      description: t(issue.skipItem ? "actions.skipLinkItem" : "actions.skipLinkOnly", {
        path: issue.path,
        item: issue.skipItem ?? "",
        error: localizeNativeError(issue.error),
      }),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "skip", label: t("conflict.skip") },
      ],
    });
    skip = action === "skip";
  } catch (err) {
    // Keep polling until native rollback is complete and path reservations can be released.
    showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
  } finally {
    // Closing the dialog must also unblock the worker, including on window teardown.
    if (skip) FileSystem.skipTransferLink(jobId);
    else cancelTask();
  }
}

async function executeTransfer(
  kind: TransferKind,
  paths: string[],
  dest: string,
  origin: ActionOrigin,
  expectedDestByIndex: (string | null)[],
  stats: FileEntry[],
): Promise<TransferBatchOutcome> {
  const statByPath = new Map<string, FileEntry>();
  for (const entry of stats) {
    statByPath.set(entry.path.toLowerCase(), entry);
  }

  let totalConflicts = 0;
  for (let i = 0; i < paths.length; i++) {
    const dstPath = expectedDestByIndex[i];
    if (!dstPath) continue;
    if (statByPath.has(paths[i].toLowerCase()) && statByPath.has(dstPath.toLowerCase())) {
      totalConflicts += 1;
    }
  }

  // Stage 1: Resolve all conflict choices before launching background I/O.
  const plan: TransferPlanItem[] = [];
  let applyAllPolicy: ConflictPolicy | null = null;
  let seenConflicts = 0;

  for (let i = 0; i < paths.length; i++) {
    const src = paths[i];
    const dstPath = expectedDestByIndex[i];
    const sameDir = dstPath === null;

    if (sameDir && kind === "move") {
      plan.push({ source: src, policy: "skip" });
      continue;
    }

    let policy: ConflictPolicy = "keepBoth";
    if (!sameDir && dstPath) {
      const srcEntry = statByPath.get(src.toLowerCase());
      const existingEntry = statByPath.get(dstPath.toLowerCase());
      if (srcEntry && existingEntry) {
        seenConflicts += 1;
        if (applyAllPolicy) {
          policy = applyAllPolicy;
        } else {
          const res = await askConflictResolution(
            {
              kind,
              destDir: dest,
              source: srcEntry,
              existing: existingEntry,
              conflictIndex: seenConflicts,
              totalConflicts,
            },
            origin.ui,
          );
          if (res.choice === "cancel") {
            showNotice(t("actions.transferCancelled"), false, origin.ui, { tone: "info" });
            return { completed: [], processedCount: 0, skippedSources: [], cancelled: true, error: null };
          }
          policy = res.choice;
          if (res.applyAll) {
            applyAllPolicy = policy;
          }
        }
      }
    }
    plan.push({ source: src, policy });
  }

  // Stage 2: Execute chunked copy/move in background thread and stream progress.
  let finalSnap: ReturnType<typeof FileSystem.pollTransferJob>;
  try {
    finalSnap = await runFileJob({
      kind,
      start: () => FileSystem.startTransferJob(plan, dest, kind, true),
      windowId: origin.windowId,
      destDir: dest,
      label: paths.length === 1 ? paths[0] : dest,
      poll: (id) => FileSystem.pollTransferJob(id),
      bytes: (snap) => snap.transferredBytes,
      onProgress: (snap, id, cancel) =>
        snap.linkIssue ? resolveLinkIssue(id, snap.linkIssue, origin, cancel) : undefined,
      failed: (snap) => snap.completed.some((pair) => !!pair.cleanup),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showNotice(msg, true, origin.ui);
    return { completed: [], processedCount: 0, skippedSources: [], cancelled: false, error: msg };
  }

  if (!finalSnap) {
    showNotice(t("actions.transferCancelled"), false, origin.ui, { tone: "info" });
    return { completed: [], processedCount: 0, skippedSources: [], cancelled: true, error: null };
  }

  const completed = finalSnap.completed;
  const overwrittenSet = new Set(
    finalSnap.overwrittenDestinations.map((p) => p.toLowerCase()),
  );
  const warnings = completed.filter((pair) => pair.cleanup);
  const partialMoves = warnings.filter((pair) => pair.cleanup?.stage === "source");
  const overwrittenCount = finalSnap.overwrittenDestinations.length;
  const skippedCount = finalSnap.skippedCount;
  const processedCount = finalSnap.processedItems;
  const cancelled = finalSnap.state === "cancelled";
  const error = finalSnap.error ? localizeNativeError(finalSnap.error) : null;

  const affectedPaths =
    kind === "move"
      ? completed.flatMap((pair) => [pair.from, pair.to])
      : completed.map((pair) => pair.to);
  if (error) {
    // A failed rollback may also leave a destination outside the completed pairs.
    expectedDestByIndex.forEach((target, i) => affectedPaths.push(target ?? paths[i]));
  }
  if (affectedPaths.length) invalidateFolderSizesForPaths(affectedPaths);

  if (completed.length > 0) {
    const undoablePairs = reversiblePairs(
      kind,
      completed.filter((pair) => !overwrittenSet.has(pair.to.toLowerCase())),
      origin.ui,
    );
    const retained = partialMoves.length ? await retainedSourceTags(partialMoves) : undefined;
    batch(() => {
      if (kind === "move") {
        migrateMovedTags(completed, retained);
        origin.tabs.removePathsFromSelection(
          completed.filter((pair) => pair.cleanup?.stage !== "source").map((pair) => pair.from),
        );
      }
      pushUndo(undoablePairs.length ? historyRecord(kind, undoablePairs) : null);
      refreshChangedPaths(affectedPaths);
    });
  }

  if (warnings.length) {
    const extra = [];
    if (error) extra.push(error);
    if (cancelled) extra.push(t("actions.transferCancelled"));
    showCleanupWarnings(warnings, completed.length, paths.length, origin.ui, extra);
  } else if (error) {
    if (completed.length === 0) refreshChangedPaths(affectedPaths);
    showNotice(
      kind === "copy"
        ? t("actions.copiedPartialError", {
            done: completed.length,
            total: paths.length,
            error,
          })
        : t("actions.movedPartialError", {
            done: completed.length,
            total: paths.length,
            error,
          }),
      true,
      origin.ui,
    );
  } else if (cancelled) {
    if (completed.length === 0) {
      showNotice(t("actions.transferCancelled"), false, origin.ui, { tone: "info" });
    } else if (kind === "copy") {
      showNotice(
        completed.length === 1
          ? t("actions.copiedBeforeCancelOne")
          : t("actions.copiedBeforeCancelMany", { count: completed.length }),
        false,
        origin.ui,
      );
    } else {
      showNotice(
        completed.length === 1
          ? t("actions.movedBeforeCancelOne")
          : t("actions.movedBeforeCancelMany", { count: completed.length }),
        false,
        origin.ui,
      );
    }
  } else if (completed.length === 0 && skippedCount > 0) {
    showNotice(
      skippedCount === 1
        ? t("actions.skippedOne")
        : t("actions.skippedMany", { count: skippedCount }),
      false,
      origin.ui,
    );
  } else if (completed.length > 0) {
    const details: string[] = [];
    if (overwrittenCount > 0) details.push(t("actions.replacedDetail", { count: overwrittenCount }));
    if (skippedCount > 0) details.push(t("actions.skippedDetail", { count: skippedCount }));
    if (finalSnap.skippedLinks > 0) {
      details.push(t("actions.skippedLinks", { count: finalSnap.skippedLinks }));
    }
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    const destName = folderTitleFromPath(dest);
    if (kind === "copy") {
      showNotice(
        completed.length === 1
          ? t("actions.copiedToOne", { dest: destName, suffix })
          : t("actions.copiedToMany", { count: completed.length, dest: destName, suffix }),
        false,
        origin.ui,
      );
    } else {
      showNotice(
        completed.length === 1
          ? t("actions.movedToOne", { dest: destName, suffix })
          : t("actions.movedToMany", { count: completed.length, dest: destName, suffix }),
        false,
        origin.ui,
      );
    }
  }

  return { completed, processedCount, skippedSources: finalSnap.skippedSources, cancelled, error };
}

export async function pasteHere(targetPane?: PaneId) {
  const origin = captureActionOrigin();
  const dest = origin.tabs.paneState(targetPane ?? origin.tabs.activePane()).path;
  if (!dest || isNonDirectoryPath(dest)) return;
  const clip = clipboardForPaste();
  if (!clip) {
    await transferEntries("copy", await refreshSystemClipboard(), dest, origin);
    return;
  }
  const kind = clip.mode === "cut" ? "move" : "copy";
  const result = await transferEntries(kind, clip.paths, dest, origin);
  if (clip.mode === "cut" && result.processedCount > 0) {
    finishCut(clip, [...result.completed.map((pair) => pair.from), ...result.skippedSources]);
  }
}

function transferToOtherPane(kind: TransferKind, sourcePane: PaneId, paths: string[]) {
  if (!dualPaneEnabled()) return;
  const origin = captureActionOrigin();
  const dest = origin.tabs.paneState(sourcePane === "left" ? "right" : "left").path;
  void transferEntries(kind, paths, dest, origin);
}

export function copyToOtherPane(sourcePane: PaneId, paths: string[]) {
  transferToOtherPane("copy", sourcePane, paths);
}

export function moveToOtherPane(sourcePane: PaneId, paths: string[]) {
  transferToOtherPane("move", sourcePane, paths);
}

/** Drops internally dragged local or virtual-archive items (`dragDrop`) onto `destDir`. */
export function dropEntriesToFolder(
  kind: TransferKind,
  paths: string[],
  destDir: string,
  origin: ActionOrigin = captureActionOrigin(),
) {
  if (!destDir || isNonDirectoryPath(destDir) || paths.length === 0) return;

  if (paths.every((p) => isArchiveView(p))) {
    void extractSelectedArchiveItems(paths, destDir);
    return;
  }

  const validPaths = paths.filter((p) => !isArchiveView(p) && !isSameOrAncestor(p, destDir));
  if (validPaths.length > 0) {
    void transferEntries(kind, validPaths, destDir, origin);
  }
}

/** External drops default to copy unless the native target negotiated Shift-move. */
export function importDroppedFiles(uris: readonly string[], destDir: string, types?: readonly string[]) {
  if (!destDir || isNonDirectoryPath(destDir)) return;
  const origin = captureActionOrigin();
  const destKey = normalizeDirKey(destDir);
  const paths = fileUrlsToPaths(uris).filter((p) => {
    if (isSameOrAncestor(p, destDir)) return false;
    // Ignore dropping an outbound VeloFiles OLE drag back onto its own source directory.
    if (isRecentExternalDragPath(p)) {
      const parent = FileSystem.parentDir(p) ?? "";
      if (normalizeDirKey(parent) === destKey) return false;
    }
    return true;
  });
  const mode = externalDropMode(types);
  if (!paths.length) return;
  const pendingDrag = waitForExternalDragIfActive(paths);
  if (pendingDrag) {
    void pendingDrag.then(() => transferEntries(mode, paths, destDir, origin));
    return;
  }
  void transferEntries(mode, paths, destDir, origin);
}
