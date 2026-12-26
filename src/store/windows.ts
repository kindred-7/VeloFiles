// Multi-window Explorer window registry, focus tracking, and cascading placement.
import { batch, context, signal } from "nsh";
import { Window } from "nsh/desktop";
import type { Point } from "nsh";
import type { ExplorerTab } from "./tabs";

export interface ExplorerWindowSpec {
  id: string;
  initialPath?: string;
  selectPath?: string;
  initialTab?: ExplorerTab;
  isPrimary?: boolean;
  skipSessionRestore?: boolean;
  defaultPosition?: Point | "center";
}

const _openWindows = signal<ExplorerWindowSpec[]>([{ id: "main", isPrimary: true }]);
const _focusedWindowId = signal<string>("main");
const _silentTrayActive = signal(false);
const _windowIdCtx = context<string | null>(null);

export const WindowIdProvider = _windowIdCtx.Provider;

let nextWindowSeq = 2;

export const openWindows = () => _openWindows();
export const openWindowCount = () => _openWindows().length;
export const focusedWindowId = () => _focusedWindowId();
export const silentTrayActive = () => _silentTrayActive();

/** Starts the app without opening any Explorer window so it stays resident in the system tray. */
export function enterSilentBackgroundStartup() {
  batch(() => {
    _openWindows.set([]);
    _silentTrayActive.set(true);
  });
}

/** Returns the current window's ID from reactive context, falling back to the most recently focused window. */
export function currentWindowId(): string {
  const fromCtx = _windowIdCtx();
  if (fromCtx) return fromCtx;
  const focused = _focusedWindowId();
  const list = _openWindows();
  if (list.some((w) => w.id === focused)) return focused;
  return list[0]?.id ?? "main";
}

// Work outlives its originating window. Route its controls and results to the
// first remaining window when the original one has closed.
export function tasksForWindow<T extends { windowId: string }>(
  items: readonly T[],
  windowId = currentWindowId(),
): T[] {
  if (!items.length) return [];
  const windows = openWindows();
  const liveIds = new Set(windows.map((w) => w.id));
  const fallback = windows[0]?.id ?? "main";
  return items.filter(
    (item) => (liveIds.has(item.windowId) ? item.windowId : fallback) === windowId,
  );
}

export function setFocusedWindowId(id: string) {
  if (_focusedWindowId() === id) return;
  if (_openWindows().some((w) => w.id === id)) {
    _focusedWindowId.set(id);
  }
}

/** Prevents saved tab-session hydration from overwriting an explicit cold-start CLI launch target. */
export function markPrimaryWindowSkipSessionRestore() {
  _openWindows.update((list) =>
    list.map((w) => (w.isPrimary ? { ...w, skipSessionRestore: true } : w)),
  );
}

export function focusExplorerWindow(id?: string): string {
  const targetId = id ?? currentWindowId();
  if (!_openWindows().some((w) => w.id === targetId)) {
    return openExplorerWindow();
  }
  batch(() => {
    _focusedWindowId.set(targetId);
    _silentTrayActive.set(false);
  });
  Window.get(targetId)?.focus();
  return targetId;
}

export function openExplorerWindow(options?: {
  initialPath?: string;
  selectPath?: string;
  initialTab?: ExplorerTab;
  position?: Point;
}): string {
  const list = _openWindows();
  const reuseMain = list.length === 0;
  const id = reuseMain ? "main" : `win-${nextWindowSeq++}`;

  // Cascade slightly from the currently focused window when another window is already visible.
  let defaultPosition: Point | "center" = options?.position ?? "center";
  if (!options?.position && !reuseMain) {
    const activeRef = Window.get(currentWindowId());
    const bounds = activeRef?.state()?.bounds;
    if (bounds) {
      defaultPosition = {
        x: Math.round(bounds.origin.x + 28),
        y: Math.round(bounds.origin.y + 28),
      };
    }
  }

  const spec: ExplorerWindowSpec = {
    id,
    initialPath: options?.initialPath,
    selectPath: options?.selectPath,
    initialTab: options?.initialTab,
    isPrimary: reuseMain,
    defaultPosition,
  };

  batch(() => {
    _openWindows.update((cur) => [...cur, spec]);
    _focusedWindowId.set(id);
    _silentTrayActive.set(false);
  });
  return id;
}

export function hasVisibleExplorerWindow(): boolean {
  return _openWindows().some((w) => Boolean(Window.get(w.id)?.state()?.visible));
}

/** Returns true when CLI arguments include the login auto-start flag (`--autostart` / `/autostart`). */
export function isAutostartLaunchArgs(args: readonly string[]): boolean {
  return args.some((raw) => {
    const cleaned = stripSurroundingQuotes(raw).toLowerCase();
    return cleaned === "--autostart" || cleaned === "/autostart" || cleaned === "-autostart";
  });
}

/** CLI flag written by the desktop "This PC" shell verb registered by `OsShell.setThisPcHandler`. */
const THIS_PC_LAUNCH_FLAG = "--this-pc";
/** Windows "This PC" shell namespace CLSID, passed by `Folder\shell\open\command` launches. */
const THIS_PC_SHELL_CLSID = "::{20D04FE0-3AEA-1069-A2D8-08002B30309D}";

/** Returns true when `rawArg` names the Windows "This PC" namespace item. */
function isThisPcShellArg(rawArg: string): boolean {
  const cleaned = stripSurroundingQuotes(rawArg);
  return (
    cleaned.toLowerCase() === THIS_PC_LAUNCH_FLAG ||
    cleaned.toUpperCase() === THIS_PC_SHELL_CLSID
  );
}

/**
 * Returns true when Windows launched VeloFiles for the desktop "This PC" icon, either through the
 * registered shell verb (`--this-pc`) or with the This PC namespace CLSID. Either way the Home view
 * must open instead of forwarding the target to Windows Explorer.
 */
export function isThisPcLaunchArgs(args: readonly string[]): boolean {
  return args.some(isThisPcShellArg);
}

export interface LaunchTarget {
  path: string;
  /** True when `/select` or `--select` was passed, so even a directory should be selected inside its parent. */
  select: boolean;
}

const SHELL_GUID_SEGMENT_RE =
  /^::\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}(?:[\\/].*)?$/;
const SHELL_URI_RE = /^(?:shell|search-ms|search-home):/i;
const SHELL_JUNCTION_SUFFIX_RE =
  /\.\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;

function stripSurroundingQuotes(rawArg: string): string {
  return rawArg.trim().replace(/^"(.*)"$/, "$1").trim();
}

/**
 * Returns true when `rawArg` refers to a Windows virtual Shell namespace (such as Control Panel
 * `::{26EE0668-A00A-44D7-9371-BEB064C98683}`, its sub-applets, `shell:...`, `search-ms:...`, or
 * a `.{CLSID}` shell folder junction) that must be opened by native Windows Explorer instead of
 * VeloFiles.
 */
export function isWindowsShellNamespacePath(rawArg: string): boolean {
  const cleaned = stripSurroundingQuotes(rawArg);
  if (!cleaned) return false;
  return (
    SHELL_GUID_SEGMENT_RE.test(cleaned) ||
    SHELL_URI_RE.test(cleaned) ||
    SHELL_JUNCTION_SUFFIX_RE.test(cleaned)
  );
}

/**
 * Extracts a Windows virtual Shell namespace target from CLI launch arguments (passed via
 * `Folder\shell\open\command`), or `null` for ordinary filesystem paths / empty launches.
 */
export function parseVirtualShellNamespaceArg(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]?.trim() ?? "";
    if (!arg) continue;
    const lower = arg.toLowerCase();
    if (
      lower === "/select" ||
      lower === "--select" ||
      lower === "-select"
    ) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-") || arg.startsWith("/")) continue;
    const cleaned = stripSurroundingQuotes(arg);
    // "This PC" opens as the VeloFiles Home view, so it is never forwarded to Windows Explorer.
    if (isThisPcShellArg(cleaned)) return null;
    if (isWindowsShellNamespacePath(cleaned)) {
      return cleaned;
    }
    return null;
  }
  return null;
}

function resolveLaunchPath(rawArg: string, cwd: string): string {
  let trimmed = stripSurroundingQuotes(rawArg);
  // Shell can quote a drive root even for an unquoted %1. The final
  // backslash escapes the closing quote in argv, leaving e.g. D:".
  if (/^[a-z]:"$/i.test(trimmed)) return trimmed.slice(0, 2) + "\\";
  if (!trimmed) return "";
  if (isWindowsShellNamespacePath(trimmed)) return trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      trimmed = decodeURIComponent(trimmed.replace(/^file:\/+/i, ""));
      if (/^[a-zA-Z]:/.test(trimmed)) {
        trimmed = trimmed.replace(/\//g, "\\");
      } else {
        trimmed = `\\\\${trimmed.replace(/\//g, "\\")}`;
      }
    } catch {
      // keep raw trimmed value on malformed percent-encoding
    }
  }
  if (/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(trimmed)) return trimmed;
  if (!cwd) return trimmed;
  return `${cwd.replace(/[\\/]+$/, "")}\\${trimmed}`;
}

/** Parses Explorer-style CLI launch arguments (`/select,"path"`, `--select path`, or bare path). */
export function parseLaunchTarget(args: readonly string[], cwd: string): LaunchTarget | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]?.trim() ?? "";
    if (!arg) continue;
    const lower = arg.toLowerCase();
    for (const prefix of ["/select,", "/select=", "/select:", "--select=", "-select,"]) {
      if (lower.startsWith(prefix)) {
        const resolved = resolveLaunchPath(arg.slice(prefix.length), cwd);
        if (resolved) return { path: resolved, select: true };
        break;
      }
    }
    if (lower === "/select" || lower === "--select" || lower === "-select") {
      const next = args[i + 1];
      if (next) {
        const resolved = resolveLaunchPath(next, cwd);
        if (resolved) return { path: resolved, select: true };
      }
      continue;
    }
    if (arg.startsWith("-") || arg.startsWith("/")) continue;
    const resolved = resolveLaunchPath(arg, cwd);
    if (resolved) return { path: resolved, select: false };
  }
  return null;
}

export interface RelaunchCoordinatorDeps<T = string> {
  hasVisibleWindow: () => boolean;
  isSingleWindowMode: () => boolean;
  showActiveWindow: () => void;
  openNewTab: (path?: string) => void;
  openNewWindow: (options?: { initialPath?: string; selectPath?: string }) => void;
  openTargetInActiveWindow: (candidate: T) => void;
  openTargetInNewWindow: (candidate: T) => void;
  deferReopenMs?: number;
  now?: () => number;
}

/**
 * Coordinates desktop `reopen` and `secondInstance` events so re-launching VeloFiles while
 * hidden in the system tray restores the existing hidden window instead of popping up BOTH
 * the hidden window (via `reopen`) AND a second Explorer window (via `secondInstance`).
 */
export function createRelaunchCoordinator<T = string>(deps: RelaunchCoordinatorDeps<T>) {
  const deferMs = deps.deferReopenMs ?? 50;
  const getNow = deps.now ?? (() => Date.now());
  let pendingReopenTimer: ReturnType<typeof setTimeout> | null = null;
  let reopenSnapshotHadVisible = false;
  let reopenSnapshotAt = -Infinity;
  let lastSecondInstanceAt = -Infinity;

  const clearPendingReopen = () => {
    if (pendingReopenTimer !== null) {
      clearTimeout(pendingReopenTimer);
      pendingReopenTimer = null;
    }
  };

  return {
    handleReopen() {
      const now = getNow();
      if (now - lastSecondInstanceAt < 250) return;
      if (pendingReopenTimer === null) {
        reopenSnapshotHadVisible = deps.hasVisibleWindow();
        reopenSnapshotAt = now;
      }
      clearPendingReopen();
      pendingReopenTimer = setTimeout(() => {
        pendingReopenTimer = null;
        deps.showActiveWindow();
      }, deferMs);
    },

    /** Cancels any pending/imminent `reopen` focus when a second-instance launch was handled externally. */
    suppressNextReopen() {
      lastSecondInstanceAt = getNow();
      clearPendingReopen();
    },

    handleSecondInstance(candidate: T | null | "") {
      const now = getNow();
      lastSecondInstanceAt = now;
      const hadPendingReopen = pendingReopenTimer !== null;
      clearPendingReopen();

      // Use the pre-reopen visibility snapshot so an already-fired `reopen` cannot make
      // a hidden tray window look like it was already visible on screen.
      const hadVisibleWindow = hadPendingReopen
        ? reopenSnapshotHadVisible
        : now - reopenSnapshotAt < 500
          ? reopenSnapshotHadVisible
          : deps.hasVisibleWindow();

      const singleWin = deps.isSingleWindowMode();

      if (!candidate) {
        if (!hadVisibleWindow) {
          deps.showActiveWindow();
        } else if (singleWin) {
          deps.showActiveWindow();
          deps.openNewTab();
        } else {
          deps.openNewWindow();
        }
        return;
      }

      if (singleWin || !hadVisibleWindow) {
        deps.openTargetInActiveWindow(candidate);
      } else {
        deps.openTargetInNewWindow(candidate);
      }
    },

    dispose() {
      clearPendingReopen();
    },
  };
}

export function removeExplorerWindow(id: string) {
  const remaining = _openWindows().filter((w) => w.id !== id);
  batch(() => {
    _openWindows.set(remaining);
    if (_focusedWindowId() === id) {
      const next = remaining[remaining.length - 1]?.id ?? "main";
      _focusedWindowId.set(next);
    }
  });
}
