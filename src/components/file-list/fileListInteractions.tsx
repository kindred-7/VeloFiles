// Shared row interaction helpers, tag dot badges, and thumbnail failure cache for FileListView modes.
import type { PressEvent } from "nsh";
import { signal, View } from "nsh";
import type { FileEntry } from "explorer-fs";
import {
  fileTagsEnabled,
  importDroppedFiles,
  isNonDirectoryPath,
  openEntry,
  requestPaneFocus,
  selectOnly,
  selectRange,
  tagDef,
  tagsForPath,
  toggleSelect,
  type PaneId,
} from "../../store";

// NSH dispatches an OS file drop to the nearest listening view. Resolve the
// destination again on release, since virtualized rows can be reused.
export function createExternalDrop(currentPath: () => string) {
  const target = signal("");
  const destination = (entry?: FileEntry) => {
    const path = entry?.isDir ? entry.path : currentPath();
    return isNonDirectoryPath(path) ? "" : path;
  };
  return {
    target,
    enter: (entry?: FileEntry) => target.set(destination(entry)),
    leave: () => target.set(""),
    hovered: (entry: FileEntry) => entry.isDir && target() === entry.path,
    drop(uris: string[], entry?: FileEntry) {
      target.set("");
      const dest = destination(entry);
      if (dest) importDroppedFiles(uris, dest);
    },
  };
}

export type ExternalDrop = ReturnType<typeof createExternalDrop>;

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

export function handleItemPress(pane: PaneId, entry: FileEntry, e?: PressEvent) {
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
    selectOnly(entry.path, pane);
    requestPaneFocus();
  }
}
