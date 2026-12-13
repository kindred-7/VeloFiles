// Tab session serialization, debounced persistence, and disk-validated startup hydration.
import { Storage } from "nsh";
import { FileSystem } from "explorer-fs";
import { logWarn } from "../logger";
import { prefsHydrated, restoreTabsOnStartup, smartCollectionsEnabled } from "./prefs";
import { isSmartView } from "./smartCollections";
import {
  HOME_VIEW_PATH,
  isNonDirectoryPath,
  isTransientPath,
  makePane,
  nextTabId,
  snapshotTab,
  TAB_SESSION_KEY,
  type ExplorerTab,
  type SavedTabSession,
  type SavedTabSnapshot,
} from "./tabsHelpers";

export function buildSavedSessionPayload(
  list: ExplorerTab[],
  curId: string,
): SavedTabSession | null {
  const kept: SavedTabSnapshot[] = [];
  let activeIndex = 0;

  for (const tab of list) {
    const activePath = tab.dualPane ? tab[tab.activePane].path : tab.left.path;
    if (isTransientPath(activePath)) continue;
    if (tab.id === curId) activeIndex = kept.length;
    const snap = snapshotTab(tab);
    kept.push({
      ...snap,
      leftPath: isTransientPath(snap.leftPath) ? HOME_VIEW_PATH : snap.leftPath,
      rightPath: isTransientPath(snap.rightPath) ? HOME_VIEW_PATH : snap.rightPath,
    });
  }

  if (kept.length === 0) return null;
  return { activeIndex, tabs: kept };
}

export async function loadValidatedSavedTabs(
  canCommit: () => boolean,
): Promise<{ tabs: ExplorerTab[]; activeIndex: number } | null> {
  try {
    const [, raw] = await Promise.all([prefsHydrated, Storage.getItem(TAB_SESSION_KEY)]);
    if (!canCommit() || !raw || !restoreTabsOnStartup()) return null;
    const parsed = JSON.parse(raw) as Partial<SavedTabSession>;
    if (!Array.isArray(parsed?.tabs) || parsed.tabs.length === 0) return null;

    const realPathSet = new Set<string>();
    for (const snap of parsed.tabs) {
      if (
        typeof snap?.leftPath === "string" &&
        snap.leftPath.trim() &&
        !isNonDirectoryPath(snap.leftPath)
      ) {
        realPathSet.add(snap.leftPath);
      }
      if (
        snap?.dualPane &&
        typeof snap.rightPath === "string" &&
        snap.rightPath.trim() &&
        !isNonDirectoryPath(snap.rightPath)
      ) {
        realPathSet.add(snap.rightPath);
      }
    }

    const validDirs = new Set<string>();
    if (realPathSet.size > 0) {
      const existing = await FileSystem.statEntries(Array.from(realPathSet));
      for (const entry of existing) {
        if (entry.isDir) validDirs.add(entry.path.toLowerCase());
      }
    }

    if (!canCommit() || !restoreTabsOnStartup()) return null;

    const resolveValidPath = (rawPath: unknown): string => {
      if (typeof rawPath !== "string" || !rawPath.trim()) return HOME_VIEW_PATH;
      if (isTransientPath(rawPath)) return HOME_VIEW_PATH;
      if (isSmartView(rawPath) && !smartCollectionsEnabled()) return HOME_VIEW_PATH;
      if (isNonDirectoryPath(rawPath)) return rawPath;
      return validDirs.has(rawPath.toLowerCase()) ? rawPath : HOME_VIEW_PATH;
    };

    const restored: ExplorerTab[] = parsed.tabs.slice(0, 24).map((snap) => {
      const leftPath = resolveValidPath(snap?.leftPath);
      const dualPane = Boolean(snap?.dualPane);
      const rightPath = dualPane ? resolveValidPath(snap?.rightPath) : FileSystem.homeDir();
      return {
        id: nextTabId(),
        pinned: Boolean(snap?.pinned),
        dualPane,
        activePane: dualPane && snap?.activePane === "right" ? "right" : "left",
        left: makePane(leftPath),
        right: makePane(rightPath),
      };
    });

    if (restored.length === 0) return null;
    const activeIndex =
      typeof parsed.activeIndex === "number"
        ? Math.max(0, Math.min(restored.length - 1, Math.floor(parsed.activeIndex)))
        : 0;
    return { tabs: restored, activeIndex };
  } catch (err) {
    logWarn("session", "Failed to restore saved tab session", err);
    return null;
  }
}
