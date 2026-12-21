// Recycle Bin and permanent delete background job workflows.
import { pathConflict, withPaths } from "./pathConflicts";
import { runFileJob } from "./fileJobs";
import { batch } from "nsh";
import { AlertDialog } from "nsh/base";
import { FileSystem, type FileEntry } from "explorer-fs";
import { Git } from "git";
import { OsShell } from "os-shell";
import { isArchiveView } from "../archivePath";
import { formatBytes } from "../format";
import { t } from "../i18n";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import { clearTagsUnderPaths } from "./tags";
import { bumpTrashVersion, refreshChangedPaths } from "./tabs";
import { beginOperation, captureActionOrigin, showNotice, type ActionOrigin } from "./actionsCore";

export type RecycleFallbackReason =
  | { kind: "tooLarge"; limitBytes: number }
  | { kind: "unavailable" };

export function parseRecycleFallbackError(err: unknown): RecycleFallbackReason | null {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const tooLarge = /RECYCLE_TOO_LARGE:(\d+)/.exec(msg);
  if (tooLarge) {
    return { kind: "tooLarge", limitBytes: Number(tooLarge[1]) || 0 };
  }
  if (msg.includes("RECYCLE_UNAVAILABLE:")) {
    return { kind: "unavailable" };
  }
  return null;
}

export async function promptPermanentDeleteFallback(
  reason: RecycleFallbackReason,
  singleName: string | undefined,
  count: number,
): Promise<boolean> {
  const isSingle = count === 1 && Boolean(singleName);
  let title: string;
  let description: string;
  if (reason.kind === "tooLarge") {
    title = t("actions.recycleTooLargeTitle");
    if (reason.limitBytes > 0) {
      const limit = formatBytes(reason.limitBytes);
      description = isSingle
        ? t("actions.recycleTooLargeOneDesc", { name: singleName!, limit })
        : t("actions.recycleTooLargeManyDesc", { count, limit });
    } else {
      description = isSingle
        ? t("actions.recycleTooLargeUnknownOneDesc", { name: singleName! })
        : t("actions.recycleTooLargeUnknownManyDesc", { count });
    }
  } else {
    title = t("actions.recycleUnavailableTitle");
    description = isSingle
      ? t("actions.recycleUnavailableOneDesc", { name: singleName! })
      : t("actions.recycleUnavailableManyDesc", { count });
  }
  const { action } = await AlertDialog.show({
    title,
    description,
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "delete", label: t("common.deletePermanently"), role: "destructive" },
    ],
  });
  return action === "delete";
}

export interface DeleteJobOutcome {
  cancelled: boolean;
  removedTopLevel: string[];
  failedTopLevel: string[];
  error: string | null;
}

export async function runPermanentDeleteJob(
  paths: string[],
  targetLabel: string | undefined,
  origin: ActionOrigin = captureActionOrigin(),
): Promise<DeleteJobOutcome> {
  const finalSnap = await withPaths({ write: paths }, () =>
    runFileJob({
      kind: "delete",
      label: targetLabel ?? paths[0],
      start: () => {
        try {
          Git.unwatchUnder(paths);
        } catch {
          // The Git extension is optional.
        }
        return FileSystem.startDeleteJob(paths);
      },
      windowId: origin.windowId,
      destDir: "",
      targetLabel,
      poll: (id) => FileSystem.pollDeleteJob(id),
      bytes: (snap) => snap.deletedBytes,
    }),
  );
  if (!finalSnap) {
    return { cancelled: true, removedTopLevel: [], failedTopLevel: [], error: null };
  }
  const removedTopLevel = finalSnap.removedTopLevel;
  return {
    cancelled: finalSnap.state === "cancelled",
    removedTopLevel,
    failedTopLevel:
      finalSnap.state === "cancelled"
        ? []
        : paths.filter((p) => !removedTopLevel.includes(p)),
    error: finalSnap.error ?? null,
  };
}

export interface TrashJobOutcome {
  cancelled: boolean;
  removedTopLevel: string[];
  failedTopLevel: string[];
  error: string | null;
}

async function confirmedTrashedPaths(paths: string[]): Promise<string[]> {
  if (!paths.length || typeof FileSystem.confirmedMissingPaths !== "function") return [];
  try {
    return await FileSystem.confirmedMissingPaths(paths);
  } catch {
    return [];
  }
}

export async function runTrashJob(
  paths: string[],
  targetLabel: string | undefined,
  origin: ActionOrigin = captureActionOrigin(),
): Promise<TrashJobOutcome> {
  const finalSnap = await withPaths({ write: paths, trash: "add" }, () =>
    runFileJob({
      kind: "trash",
      label: targetLabel ?? paths[0],
      start: () => {
        try {
          Git.unwatchUnder(paths);
        } catch {
          // The Git extension is optional.
        }
        return OsShell.startTrashJob(paths);
      },
      windowId: origin.windowId,
      destDir: "",
      targetLabel,
      poll: (id) => OsShell.pollTrashJob(id),
      bytes: (snap) => snap.processedBytes,
    }),
  );
  if (!finalSnap) {
    return { cancelled: true, removedTopLevel: [], failedTopLevel: [], error: null };
  }
  const cancelled = finalSnap.state === "cancelled";
  const error = finalSnap.error ?? null;
  const failedTopLevel = cancelled || error ? [] : (finalSnap.failedItems ?? []);
  const removedTopLevel =
    cancelled || error
      ? await confirmedTrashedPaths(paths)
      : paths.filter((p) => !failedTopLevel.includes(p));
  return { cancelled, removedTopLevel, failedTopLevel, error };
}

export async function confirmDelete(overrideEntries?: FileEntry[], permanent = false) {
  const origin = captureActionOrigin();
  const targets = overrideEntries ?? origin.tabs.selectedEntries();
  if (targets.length === 0) return;
  if (targets.some((e) => isArchiveView(e.path))) return;

  const paths = targets.map((e) => e.path);
  const conflict = pathConflict({ write: paths, trash: permanent ? undefined : "add" });
  if (conflict) {
    showNotice(conflict, true, origin.ui);
    return;
  }
  const isSingle = targets.length === 1;
  const targetLabel = isSingle ? targets[0].name : undefined;

  // Move to Recycle Bin is reversible and runs immediately (matching Windows 11 Explorer);
  // permanent deletion (Shift+Delete) always requires explicit confirmation.
  if (permanent) {
    const title = isSingle
      ? t("actions.deletePermOneTitle", { name: targets[0].name })
      : t("actions.deletePermManyTitle", { count: targets.length });
    const { action } = await AlertDialog.show({
      title,
      description: t("actions.deletePermDesc"),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "delete", label: t("common.deletePermanently"), role: "destructive" },
      ],
    });
    if (action !== "delete") return;
  }
  let failed = false;
  let deletedPermanently = permanent;
  let cancelled = false;
  let removedPaths: string[] = [];
  let failedPaths: string[] = [];
  let deleteErr: string | null = null;
  const operation = beginOperation(permanent ? "delete" : "trash", { hidden: true });
  try {
    if (permanent) {
      const res = await runPermanentDeleteJob(paths, targetLabel, origin);
      cancelled = res.cancelled;
      removedPaths = res.removedTopLevel;
      failedPaths = res.failedTopLevel;
      deleteErr = res.error;
    } else {
      const trashRes = await runTrashJob(paths, targetLabel, origin);
      cancelled = trashRes.cancelled;
      removedPaths = trashRes.removedTopLevel;
      failedPaths = trashRes.failedTopLevel;
      if (trashRes.error) {
        const fallback = parseRecycleFallbackError(trashRes.error);
        if (!fallback) {
          deleteErr = trashRes.error;
        } else {
          const allowPerm = await promptPermanentDeleteFallback(
            fallback,
            targetLabel,
            targets.length,
          );
          if (!allowPerm) {
            cancelled = true;
            return;
          }
          const permRes = await runPermanentDeleteJob(paths, targetLabel, origin);
          cancelled = permRes.cancelled;
          removedPaths = permRes.removedTopLevel;
          failedPaths = permRes.failedTopLevel;
          deletedPermanently = true;
          deleteErr = permRes.error;
        }
      }
    }
    if (removedPaths.length > 0 || failedPaths.length > 0 || cancelled || deleteErr) {
      invalidateFolderSizesForPaths(removedPaths.length > 0 ? removedPaths : paths);
      batch(() => {
        if (removedPaths.length > 0) {
          origin.tabs.removePathsFromSelection(removedPaths);
          if (deletedPermanently) {
            clearTagsUnderPaths(removedPaths);
          }
        }
        refreshChangedPaths(
          cancelled || deleteErr || failedPaths.length > 0 ? paths : removedPaths,
        );
        if (!deletedPermanently && removedPaths.length > 0) bumpTrashVersion();
      });
    }
    if (deleteErr) throw new Error(deleteErr);
    if (cancelled) {
      showNotice(
        deletedPermanently ? t("actions.deleteCancelled") : t("actions.trashCancelled"),
        false,
        origin.ui,
      );
      return;
    }
    if (failedPaths.length > 0) {
      showNotice(
        deletedPermanently
          ? t("actions.deletedPermPartial", {
              ok: removedPaths.length,
              fail: failedPaths.length,
            })
          : t("actions.trashedPartial", {
              ok: removedPaths.length,
              fail: failedPaths.length,
            }),
        false,
        origin.ui,
      );
    } else {
      showNotice(
        deletedPermanently
          ? targets.length === 1
            ? t("actions.deletedPermOne")
            : t("actions.deletedPermMany", { count: targets.length })
          : targets.length === 1
            ? t("actions.trashedOne")
            : t("actions.trashedMany", { count: targets.length }),
        false,
        origin.ui,
      );
    }
  } catch (err) {
    failed = true;
    showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
  } finally {
    operation.finish(failed ? "failed" : cancelled ? "cancelled" : "completed");
  }
}
