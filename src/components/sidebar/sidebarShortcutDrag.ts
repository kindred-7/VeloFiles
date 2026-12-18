// Drag-and-drop reorder controller shared between Sidebar Quick Access Grid and Favorites.
import type { GestureResponderEvent, ViewRef } from "nsh";
import { signal } from "nsh";
import { folderTitleFromPath } from "../../format";
import { localizedQuickAccessLabel } from "../../i18n";
import {
  activePane,
  cancelFileDrag,
  customFavorites,
  finishFileDrag,
  hoveredDropTarget,
  moveSidebarShortcut,
  quickGridItems,
  registerDropTarget,
  startFileDrag,
  unregisterDropTarget,
  updateFileDrag,
  type FavoriteFolder,
  type ShortcutZone,
} from "../../store";
import {
  normalizeSidebarPath,
  pointInRect,
  sidebarShortcutRefKey,
  type ActiveDrag,
  type DropTarget,
  type MeasuredItemRect,
  type MeasuredRect,
} from "./sidebarShared";

export interface SidebarShortcutDragController {
  dragState: () => ActiveDrag | null;
  dropTarget: () => DropTarget | null;
  setGridZoneRef: (ref: ViewRef | undefined) => void;
  setFavZoneRef: (ref: ViewRef | undefined) => void;
  getFavZoneRef: () => ViewRef | undefined;
  setItemRef: (zone: ShortcutZone, path: string, ref: ViewRef | undefined) => void;
  startDrag: (
    zone: ShortcutZone,
    item: FavoriteFolder,
    pageX: number,
    pageY: number,
    copyMode?: boolean,
  ) => void;
  updateDrag: (pageX: number, pageY: number, copyMode?: boolean, shift?: boolean) => void;
  finishDrag: (event?: GestureResponderEvent) => void;
  cancelDrag: () => void;
  isDraggingItem: (zone: ShortcutZone, path: string) => boolean;
  isDropSlot: (zone: ShortcutZone, index: number) => boolean;
}

export function createSidebarShortcutDragController(options: {
  ensureFavoritesOpen: () => void;
}): SidebarShortcutDragController {
  const dragState = signal<ActiveDrag | null>(null);
  const dropTarget = signal<DropTarget | null>(null);
  const itemRefs = new Map<string, ViewRef>();
  let gridZoneRef: ViewRef | undefined;
  let favZoneRef: ViewRef | undefined;
  let measuredItems: MeasuredItemRect[] = [];
  let measuredGridZone: MeasuredRect | null = null;
  let measuredFavZone: MeasuredRect | null = null;

  const setItemRef = (zone: ShortcutZone, path: string, ref: ViewRef | undefined) => {
    const key = sidebarShortcutRefKey(zone, path);
    const dropId = `sidebar-${key}`;
    if (ref) {
      itemRefs.set(key, ref);
      registerDropTarget({
        id: dropId,
        kind: "sidebar",
        priority: 20,
        ref,
        getDestPath: () => path,
        getLabel: () => folderTitleFromPath(path),
      });
    } else {
      itemRefs.delete(key);
      unregisterDropTarget(dropId);
    }
  };

  const captureMeasurements = async () => {
    const gridList = quickGridItems();
    const favList = customFavorites();
    const nextItems: MeasuredItemRect[] = [];

    const jobs: Promise<void>[] = [];
    if (gridZoneRef) {
      jobs.push(
        gridZoneRef
          .measure()
          .then((m) => {
            measuredGridZone = m
              ? {
                  x: m.pagePosition.x,
                  y: m.pagePosition.y,
                  w: m.bounds.size.width,
                  h: m.bounds.size.height,
                }
              : null;
          })
          .catch(() => {}),
      );
    } else {
      measuredGridZone = null;
    }

    if (favZoneRef) {
      jobs.push(
        favZoneRef
          .measure()
          .then((m) => {
            measuredFavZone = m
              ? {
                  x: m.pagePosition.x,
                  y: m.pagePosition.y,
                  w: m.bounds.size.width,
                  h: m.bounds.size.height,
                }
              : null;
          })
          .catch(() => {}),
      );
    } else {
      measuredFavZone = null;
    }

    gridList.forEach((item, index) => {
      const r = itemRefs.get(sidebarShortcutRefKey("grid", item.path));
      if (!r) return;
      jobs.push(
        r
          .measure()
          .then((m) => {
            if (m) {
              nextItems.push({
                zone: "grid",
                index,
                path: item.path,
                x: m.pagePosition.x,
                y: m.pagePosition.y,
                w: m.bounds.size.width,
                h: m.bounds.size.height,
              });
            }
          })
          .catch(() => {}),
      );
    });

    favList.forEach((item, index) => {
      const r = itemRefs.get(sidebarShortcutRefKey("favorites", item.path));
      if (!r) return;
      jobs.push(
        r
          .measure()
          .then((m) => {
            if (m) {
              nextItems.push({
                zone: "favorites",
                index,
                path: item.path,
                x: m.pagePosition.x,
                y: m.pagePosition.y,
                w: m.bounds.size.width,
                h: m.bounds.size.height,
              });
            }
          })
          .catch(() => {}),
      );
    });

    await Promise.all(jobs);
    measuredItems = nextItems;
  };

  const computeDropTarget = (x: number, y: number): DropTarget | null => {
    for (const rect of measuredItems) {
      if (pointInRect(x, y, rect)) {
        return { zone: rect.zone, index: rect.index };
      }
    }
    if (measuredGridZone && pointInRect(x, y, measuredGridZone)) {
      return { zone: "grid", index: quickGridItems().length };
    }
    if (measuredFavZone && pointInRect(x, y, measuredFavZone)) {
      return { zone: "favorites", index: customFavorites().length };
    }
    return null;
  };

  const startDrag = (
    zone: ShortcutZone,
    item: FavoriteFolder,
    pageX: number,
    pageY: number,
    copyMode = false,
  ) => {
    options.ensureFavoritesOpen();
    dragState.set({ zone, item, x: pageX, y: pageY });
    dropTarget.set(null);
    startFileDrag(
      [item.path],
      localizedQuickAccessLabel(item.id, item.label),
      activePane(),
      pageX,
      pageY,
      copyMode,
      [item.path],
      { fromSidebarShortcut: true },
    );
    // Defer one tick so empty drop zones mount before measuring
    setTimeout(() => {
      void captureMeasurements();
    }, 0);
  };

  const updateDrag = (pageX: number, pageY: number, copyMode = false, shift = false) => {
    const cur = dragState();
    if (!cur) return;
    dragState.set({ ...cur, x: pageX, y: pageY });
    updateFileDrag(pageX, pageY, copyMode, shift);
    const hoveredKind = hoveredDropTarget()?.kind;
    if (hoveredKind === "tag" || hoveredKind === "tags-tab") {
      dropTarget.set(null);
    } else {
      dropTarget.set(computeDropTarget(pageX, pageY));
    }
  };

  const finishDrag = (event?: GestureResponderEvent) => {
    const cur = dragState();
    const sidebarTarget = dropTarget();
    const globalTarget = hoveredDropTarget();
    dragState.set(null);
    dropTarget.set(null);
    measuredItems = [];
    if (
      globalTarget &&
      globalTarget.kind !== "favorites" &&
      globalTarget.kind !== "sidebar" &&
      globalTarget.kind !== "tags-tab"
    ) {
      finishFileDrag(event);
      return;
    }
    if (cur && sidebarTarget) {
      cancelFileDrag();
      moveSidebarShortcut(cur.zone, cur.item.path, sidebarTarget.zone, sidebarTarget.index);
      return;
    }
    finishFileDrag(event);
  };

  const cancelDrag = () => {
    dragState.set(null);
    dropTarget.set(null);
    measuredItems = [];
    cancelFileDrag();
  };

  const isDraggingItem = (zone: ShortcutZone, path: string) => {
    const cur = dragState();
    return (
      cur !== null &&
      cur.zone === zone &&
      normalizeSidebarPath(cur.item.path) === normalizeSidebarPath(path)
    );
  };

  const isDropSlot = (zone: ShortcutZone, index: number) => {
    const target = dropTarget();
    return target !== null && target.zone === zone && target.index === index;
  };

  return {
    dragState: () => dragState(),
    dropTarget: () => dropTarget(),
    setGridZoneRef: (ref) => {
      gridZoneRef = ref;
    },
    setFavZoneRef: (ref) => {
      favZoneRef = ref;
    },
    getFavZoneRef: () => favZoneRef,
    setItemRef,
    startDrag,
    updateDrag,
    finishDrag,
    cancelDrag,
    isDraggingItem,
    isDropSlot,
  };
}
