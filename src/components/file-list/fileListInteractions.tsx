// Shared row interaction helpers, tag dot badges, hover infotips, and thumbnail failure cache.
import type { PressEvent } from "nsh";
import { signal, View } from "nsh";
import { Tooltip } from "nsh/base";
import type { FileEntry } from "explorer-fs";
import { formatBytes, formatDate, kindLabel } from "../../format";
import { t } from "../../i18n";
import {
  currentWindowId,
  fileTagsEnabled,
  importDroppedFiles,
  isArchiveView,
  isNonDirectoryPath,
  openEntry,
  paneState,
  requestPaneFocus,
  selectOnly,
  selectRange,
  startInlineRename,
  tagDef,
  tagsForPath,
  toggleSelect,
  type PaneId,
} from "../../store";
import { externalDropMode } from "../../store/dropMode";
import { Text } from "../../ui";
import {
  fileInfoTipCacheKey,
  fileInfoTipCacheVersion,
  getCachedFileInfoTip,
  requestFileInfoTip,
} from "./shellThumbnailCache";

// NSH dispatches an OS file drop to the nearest listening view. Resolve the
// destination again on release, since virtualized rows can be reused.
export function createExternalDrop(currentPath: () => string) {
  const target = signal("");
  const moving = signal(false);
  const destination = (entry?: FileEntry) => {
    const path = entry?.isDir ? entry.path : currentPath();
    return isNonDirectoryPath(path) ? "" : path;
  };
  return {
    target,
    moving,
    enter(entry?: FileEntry, types?: readonly string[]) {
      moving.set(externalDropMode(types) === "move");
      target.set(destination(entry));
    },
    leave: () => target.set(""),
    hovered: (entry: FileEntry) => entry.isDir && target() === entry.path,
    drop(uris: string[], entry?: FileEntry, types?: readonly string[]) {
      target.set("");
      const dest = destination(entry);
      if (dest) importDroppedFiles(uris, dest, types);
    },
  };
}

export type ExternalDrop = ReturnType<typeof createExternalDrop>;

/**
 * Explorer-style hover tooltip showing Windows Shell's localized multi-line InfoTip
 * (type, size, video/audio duration, image dimensions, file version, etc.), lazily fetched
 * only when the user hovers an item and backed by an instant local fallback.
 */
export function FileEntryTooltip(props: { entry: FileEntry }) {
  const triggerFetch = () => {
    const e = props.entry;
    if (!e || isArchiveView(e.path) || isNonDirectoryPath(e.path)) return;
    requestFileInfoTip(e.path, e.modifiedMs, e.size);
  };

  const lines = (): string[] => {
    const e = props.entry;
    void fileInfoTipCacheVersion();
    if (!isArchiveView(e.path) && !isNonDirectoryPath(e.path)) {
      const key = fileInfoTipCacheKey(e.path, e.modifiedMs, e.size);
      const cached = getCachedFileInfoTip(key);
      if (cached && cached.length > 0) return cached;
    }
    const fallback: string[] = [`${t("common.type")}: ${kindLabel(e)}`];
    if (!e.isDir) {
      fallback.push(`${t("common.size")}: ${formatBytes(e.size)}`);
    }
    if (e.modifiedMs > 0) {
      fallback.push(`${t("common.dateModified")}: ${formatDate(e.modifiedMs)}`);
    }
    return fallback;
  };

  return (
    <Tooltip
      placement="bottom"
      offset={6}
      delay={550}
      onOpen={triggerFetch}
      class="max-w-72 rounded-(--radius) border border-border bg-popover px-2.5 py-2 shadow-md"
      startingClass="opacity-0 scale-95"
      endingClass="opacity-0 scale-95"
    >
      <View testID="file-entry-tooltip" class="gap-0.5">
        <Each of={lines()} key={(_, idx) => `${idx}`}>
          {(line) => (
            <Text class="text-xs leading-4 text-popover-foreground">{line()}</Text>
          )}
        </Each>
      </View>
    </Tooltip>
  );
}

export interface DetailsColumnLayout {
  name: number;
  location: number;
  modified: number;
  kind: number;
  size: number;
  actions: number;
  rowWidth: number;
}

export function TagDots(props: { path: string }) {
  const colors = () => (fileTagsEnabled() ? tagsForPath(props.path) : []);
  return (
    <If when={colors().length > 0}>
      <View class="shrink-0 flex-row items-center gap-1">
        <Each of={colors()} key={(c) => c}>
          {(color) => (
            <View
              style={{ backgroundColor: tagDef(color()).hex }}
              class="size-2 rounded-full"
            />
          )}
        </Each>
      </View>
    </If>
  );
}

// Lightweight double-press tracker (module-scoped, never per-row signal).
let lastPress = { pane: "" as string, path: "", at: 0 };

// Tracks image paths that failed thumbnail decode, keyed by path so recycled List cells stay accurate.
export const failedThumbnails = signal<Record<string, boolean>>({});
export function markThumbnailFailed(path: string) {
  if (failedThumbnails()[path]) return;
  failedThumbnails.update((m) => ({ ...m, [path]: true }));
}

let nextDropSlot = 1;
export function allocateDropSlotId(pane: PaneId, mode: "grid" | "list"): string {
  return `folder:${pane}:${mode}:${nextDropSlot++}`;
}

// Pending "click an already-selected entry again" rename, delayed past the double-press
// window so a double-click still opens (Explorer's slow-second-click behavior).
let pendingRenameTimer: ReturnType<typeof setTimeout> | null = null;

/** Cancels a pending click-to-rename; every new press supersedes it. */
export function cancelPendingRename() {
  if (pendingRenameTimer !== null) {
    clearTimeout(pendingRenameTimer);
    pendingRenameTimer = null;
  }
}

/**
 * Schedules an inline rename when `entry` is pressed while it is already the sole selection:
 * the rename starts after the double-press window, and only while `entry` is still the sole
 * selection of the same folder in the same window.
 */
export function scheduleRenameOnSelectedClick(pane: PaneId, entry: FileEntry) {
  cancelPendingRename();
  const before = paneState(pane);
  if (before.selectedPaths.length !== 1 || before.selectedPaths[0] !== entry.path) return;
  const windowId = currentWindowId();
  const pathAtPress = before.path;
  pendingRenameTimer = setTimeout(() => {
    pendingRenameTimer = null;
    if (currentWindowId() !== windowId) return;
    const cur = paneState(pane);
    if (cur.path !== pathAtPress) return;
    if (cur.selectedPaths.length !== 1 || cur.selectedPaths[0] !== entry.path) return;
    startInlineRename(entry, pane);
  }, 450);
}

export function handleItemPress(pane: PaneId, entry: FileEntry, e?: PressEvent) {
  cancelPendingRename();
  const mods = e?.modifiers;
  const isCtrl = Boolean(mods?.control || mods?.platform);
  const isShift = Boolean(mods?.shift);

  if (isShift) {
    lastPress = { pane: "", path: "", at: 0 };
    selectRange(entry.path, pane, isCtrl);
    requestPaneFocus();
    return;
  }

  if (isCtrl) {
    lastPress = { pane: "", path: "", at: 0 };
    toggleSelect(entry.path, pane);
    requestPaneFocus();
    return;
  }

  const now = Date.now();
  const sameItem = lastPress.pane === pane && lastPress.path === entry.path;
  const isDoubleClick =
    sameItem && ((e?.clickCount ?? 0) >= 2 || now - lastPress.at < 420);

  if (isDoubleClick) {
    lastPress = { pane: "", path: "", at: 0 };
    openEntry(entry, pane);
  } else {
    lastPress = { pane, path: entry.path, at: now };
    scheduleRenameOnSelectedClick(pane, entry);
    selectOnly(entry.path, pane);
    requestPaneFocus();
  }
}
