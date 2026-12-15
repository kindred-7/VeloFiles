// Customizable keyboard shortcut registry, validation, conflict detection, and NSH Storage persistence.
import type { KeyEvent, Modifiers } from "nsh";
import { keymap, platform, signal, Storage } from "nsh";
import type { t } from "../i18n";
import type { IconName } from "../ui";

export type ShortcutTranslationKey = Parameters<typeof t>[0];

export type ShortcutGroupId = "navigation" | "files" | "workspace";

export type ShortcutActionId =
  // Navigation & Tabs
  | "goBack"
  | "goForward"
  | "goUp"
  | "refresh"
  | "newTab"
  | "closeTab"
  | "reopenTab"
  | "newWindow"
  | "editAddress"
  | "focusFilter"
  // File Operations
  | "newFolder"
  | "rename"
  | "copy"
  | "cut"
  | "paste"
  | "copyPath"
  | "selectAll"
  | "deleteToTrash"
  | "permanentDelete"
  | "undo"
  | "redo"
  // View & Workspace
  | "quickLook"
  | "properties"
  | "dualPane"
  | "fileShelf"
  | "fullDiskSearch"
  | "openTerminal"
  | "openSettings";

export interface ShortcutDefinition {
  id: ShortcutActionId;
  group: ShortcutGroupId;
  defaultKey: string;
  /** Secondary default alias active only when this action uses its default key and the alias is unused. */
  fallbackAlias?: string;
  icon: IconName;
  labelKey: ShortcutTranslationKey;
  descKey: ShortcutTranslationKey;
}

export const SHORTCUT_GROUPS: readonly {
  id: ShortcutGroupId;
  titleKey: ShortcutTranslationKey;
}[] = [
  { id: "navigation", titleKey: "settings.shortcuts.groupNavigation" },
  { id: "files", titleKey: "settings.shortcuts.groupFiles" },
  { id: "workspace", titleKey: "settings.shortcuts.groupWorkspace" },
];

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  // Navigation & Tabs
  {
    id: "goBack",
    group: "navigation",
    defaultKey: "alt+left",
    icon: "arrow-left",
    labelKey: "settings.shortcuts.actions.goBack",
    descKey: "settings.shortcuts.actions.goBackDesc",
  },
  {
    id: "goForward",
    group: "navigation",
    defaultKey: "alt+right",
    icon: "arrow-right",
    labelKey: "settings.shortcuts.actions.goForward",
    descKey: "settings.shortcuts.actions.goForwardDesc",
  },
  {
    id: "goUp",
    group: "navigation",
    defaultKey: "alt+up",
    icon: "arrow-up",
    labelKey: "settings.shortcuts.actions.goUp",
    descKey: "settings.shortcuts.actions.goUpDesc",
  },
  {
    id: "refresh",
    group: "navigation",
    defaultKey: "f5",
    fallbackAlias: "mod+r",
    icon: "refresh-cw",
    labelKey: "settings.shortcuts.actions.refresh",
    descKey: "settings.shortcuts.actions.refreshDesc",
  },
  {
    id: "newTab",
    group: "navigation",
    defaultKey: "mod+t",
    icon: "plus",
    labelKey: "settings.shortcuts.actions.newTab",
    descKey: "settings.shortcuts.actions.newTabDesc",
  },
  {
    id: "closeTab",
    group: "navigation",
    defaultKey: "mod+w",
    icon: "x",
    labelKey: "settings.shortcuts.actions.closeTab",
    descKey: "settings.shortcuts.actions.closeTabDesc",
  },
  {
    id: "reopenTab",
    group: "navigation",
    defaultKey: "mod+shift+t",
    icon: "rotate-ccw",
    labelKey: "settings.shortcuts.actions.reopenTab",
    descKey: "settings.shortcuts.actions.reopenTabDesc",
  },
  {
    id: "newWindow",
    group: "navigation",
    defaultKey: "mod+n",
    icon: "app-window",
    labelKey: "settings.shortcuts.actions.newWindow",
    descKey: "settings.shortcuts.actions.newWindowDesc",
  },
  {
    id: "editAddress",
    group: "navigation",
    defaultKey: "mod+l",
    icon: "folder-open",
    labelKey: "settings.shortcuts.actions.editAddress",
    descKey: "settings.shortcuts.actions.editAddressDesc",
  },
  {
    id: "focusFilter",
    group: "navigation",
    defaultKey: "mod+f",
    icon: "search",
    labelKey: "settings.shortcuts.actions.focusFilter",
    descKey: "settings.shortcuts.actions.focusFilterDesc",
  },

  // File Operations
  {
    id: "newFolder",
    group: "files",
    defaultKey: "mod+shift+n",
    icon: "folder-plus",
    labelKey: "settings.shortcuts.actions.newFolder",
    descKey: "settings.shortcuts.actions.newFolderDesc",
  },
  {
    id: "rename",
    group: "files",
    defaultKey: "f2",
    icon: "pencil",
    labelKey: "settings.shortcuts.actions.rename",
    descKey: "settings.shortcuts.actions.renameDesc",
  },
  {
    id: "copy",
    group: "files",
    defaultKey: "mod+c",
    icon: "copy",
    labelKey: "settings.shortcuts.actions.copy",
    descKey: "settings.shortcuts.actions.copyDesc",
  },
  {
    id: "cut",
    group: "files",
    defaultKey: "mod+x",
    icon: "scissors",
    labelKey: "settings.shortcuts.actions.cut",
    descKey: "settings.shortcuts.actions.cutDesc",
  },
  {
    id: "paste",
    group: "files",
    defaultKey: "mod+v",
    icon: "clipboard-paste",
    labelKey: "settings.shortcuts.actions.paste",
    descKey: "settings.shortcuts.actions.pasteDesc",
  },
  {
    id: "copyPath",
    group: "files",
    defaultKey: "mod+shift+c",
    icon: "link-2",
    labelKey: "settings.shortcuts.actions.copyPath",
    descKey: "settings.shortcuts.actions.copyPathDesc",
  },
  {
    id: "selectAll",
    group: "files",
    defaultKey: "mod+a",
    icon: "check",
    labelKey: "settings.shortcuts.actions.selectAll",
    descKey: "settings.shortcuts.actions.selectAllDesc",
  },
  {
    id: "deleteToTrash",
    group: "files",
    defaultKey: "delete",
    fallbackAlias: "mod+d",
    icon: "trash-2",
    labelKey: "settings.shortcuts.actions.deleteToTrash",
    descKey: "settings.shortcuts.actions.deleteToTrashDesc",
  },
  {
    id: "permanentDelete",
    group: "files",
    defaultKey: "shift+delete",
    icon: "trash-2",
    labelKey: "settings.shortcuts.actions.permanentDelete",
    descKey: "settings.shortcuts.actions.permanentDeleteDesc",
  },
  {
    id: "undo",
    group: "files",
    defaultKey: "mod+z",
    icon: "undo-2",
    labelKey: "settings.shortcuts.actions.undo",
    descKey: "settings.shortcuts.actions.undoDesc",
  },
  {
    id: "redo",
    group: "files",
    defaultKey: "mod+y",
    fallbackAlias: "mod+shift+z",
    icon: "redo-2",
    labelKey: "settings.shortcuts.actions.redo",
    descKey: "settings.shortcuts.actions.redoDesc",
  },

  // View & Workspace
  {
    id: "quickLook",
    group: "workspace",
    defaultKey: "space",
    icon: "eye",
    labelKey: "settings.shortcuts.actions.quickLook",
    descKey: "settings.shortcuts.actions.quickLookDesc",
  },
  {
    id: "properties",
    group: "workspace",
    defaultKey: "alt+enter",
    icon: "info",
    labelKey: "settings.shortcuts.actions.properties",
    descKey: "settings.shortcuts.actions.propertiesDesc",
  },
  {
    id: "dualPane",
    group: "workspace",
    defaultKey: "alt+shift+p",
    icon: "columns-2",
    labelKey: "settings.shortcuts.actions.dualPane",
    descKey: "settings.shortcuts.actions.dualPaneDesc",
  },
  {
    id: "fileShelf",
    group: "workspace",
    defaultKey: "alt+shift+s",
    icon: "inbox",
    labelKey: "settings.shortcuts.actions.fileShelf",
    descKey: "settings.shortcuts.actions.fileShelfDesc",
  },
  {
    id: "fullDiskSearch",
    group: "workspace",
    defaultKey: "mod+k",
    icon: "search",
    labelKey: "settings.shortcuts.actions.fullDiskSearch",
    descKey: "settings.shortcuts.actions.fullDiskSearchDesc",
  },
  {
    id: "openTerminal",
    group: "workspace",
    defaultKey: "mod+`",
    icon: "terminal",
    labelKey: "settings.shortcuts.actions.openTerminal",
    descKey: "settings.shortcuts.actions.openTerminalDesc",
  },
  {
    id: "openSettings",
    group: "workspace",
    defaultKey: "mod+,",
    icon: "settings",
    labelKey: "settings.shortcuts.actions.openSettings",
    descKey: "settings.shortcuts.actions.openSettingsDesc",
  },
];

const SHORTCUT_DEF_MAP = new Map<ShortcutActionId, ShortcutDefinition>(
  SHORTCUT_DEFINITIONS.map((def) => [def.id, def]),
);

const SHORTCUTS_STORAGE_KEY = "explorer.shortcuts.v1";

type ShortcutOverrides = Partial<Record<ShortcutActionId, string | null>>;

const _shortcutOverrides = signal<ShortcutOverrides>({});
const _shortcutRecording = signal<ShortcutActionId | null>(null);

const STANDALONE_KEYS = new Set<string>([
  "space",
  "delete",
  "backspace",
  "insert",
  "home",
  "end",
  "pageup",
  "pagedown",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
  "f13",
  "f14",
  "f15",
  "f16",
  "f17",
  "f18",
  "f19",
  "f20",
  "f21",
  "f22",
  "f23",
  "f24",
]);

const MODIFIER_ONLY_KEYS = new Set<string>([
  "control",
  "shift",
  "alt",
  "meta",
  "os",
  "altgraph",
  "capslock",
  "numlock",
  "scrolllock",
]);

const CODE_TO_KEY: Record<string, string> = {
  Space: "space",
  Enter: "enter",
  NumpadEnter: "enter",
  Escape: "escape",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  Backquote: "`",
  Minus: "minus",
  Equal: "plus",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
};

const KEY_TO_CANONICAL: Record<string, string> = {
  " ": "space",
  space: "space",
  spacebar: "space",
  enter: "enter",
  return: "enter",
  escape: "escape",
  esc: "escape",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
  del: "delete",
  insert: "insert",
  ins: "insert",
  arrowup: "up",
  up: "up",
  arrowdown: "down",
  down: "down",
  arrowleft: "left",
  left: "left",
  arrowright: "right",
  right: "right",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
  "=": "plus",
  "+": "plus",
  plus: "plus",
  "-": "minus",
  minus: "minus",
};

const VALID_PUNCTUATION = new Set<string>([
  "`",
  "[",
  "]",
  "\\",
  ";",
  "'",
  ",",
  ".",
  "/",
  "plus",
  "minus",
]);

function isMacPlatform(): boolean {
  return platform.os === "macos";
}

/** Platform-reserved keystrokes rejected by `keymap.bind`. */
export function isReservedKeystroke(keystroke: string): boolean {
  const norm = normalizeKeystroke(keystroke);
  if (!norm) return true;
  if (isMacPlatform()) {
    return (
      norm === "mod+q" ||
      norm === "mod+h" ||
      norm === "mod+m" ||
      norm === "mod+ctrl+f" ||
      norm === "ctrl+mod+f"
    );
  }
  return norm === "mod+q" || norm === "ctrl+q" || norm === "alt+f4" || norm === "f11";
}

function canonicalMainKey(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (KEY_TO_CANONICAL[lower]) return KEY_TO_CANONICAL[lower];
  if (/^[a-z0-9]$/.test(lower)) return lower;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower;
  if (VALID_PUNCTUATION.has(lower)) return lower;
  return null;
}

/** Canonicalizes a keystroke string (e.g. "Ctrl+Shift+C" -> "mod+shift+c"). */
export function normalizeKeystroke(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) return null;

  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let mainKey: string | null = null;

  for (const part of parts) {
    if (part === "mod" || part === "cmdorctrl") {
      mod = true;
    } else if (part === "ctrl" || part === "control") {
      if (isMacPlatform()) ctrl = true;
      else mod = true;
    } else if (part === "cmd" || part === "command" || part === "meta" || part === "super" || part === "win") {
      if (isMacPlatform()) mod = true;
      else return null; // Win/Meta shortcuts are reserved by Windows Shell
    } else if (part === "alt" || part === "option" || part === "opt") {
      alt = true;
    } else if (part === "shift") {
      shift = true;
    } else {
      if (mainKey !== null) return null;
      const parsed = canonicalMainKey(part);
      if (!parsed) return null;
      mainKey = parsed;
    }
  }

  if (!mainKey) return null;
  const out: string[] = [];
  if (mod) out.push("mod");
  if (ctrl) out.push("ctrl");
  if (alt) out.push("alt");
  if (shift) out.push("shift");
  out.push(mainKey);
  return out.join("+");
}

function isBindableKeystroke(keystroke: string): boolean {
  const norm = normalizeKeystroke(keystroke);
  if (!norm || isReservedKeystroke(norm)) return false;
  try {
    keymap.label(norm);
    return true;
  } catch {
    return false;
  }
}

export function formatShortcutLabel(keystroke: string): string {
  const norm = normalizeKeystroke(keystroke) ?? keystroke;
  try {
    return keymap.label(norm);
  } catch {
    return norm
      .split("+")
      .map((part) => {
        if (part === "mod") return isMacPlatform() ? "⌘" : "Ctrl";
        if (part === "ctrl") return "Ctrl";
        if (part === "alt") return isMacPlatform() ? "⌥" : "Alt";
        if (part === "shift") return "Shift";
        if (part === "plus") return "+";
        if (part === "minus") return "-";
        if (part.length === 1) return part.toUpperCase();
        return part[0].toUpperCase() + part.slice(1);
      })
      .join("+");
  }
}

export function formatModifierPreview(modifiers: Modifiers): string {
  const parts: string[] = [];
  if (isMacPlatform()) {
    if (modifiers.platform) parts.push("⌘");
    if (modifiers.control) parts.push("Ctrl");
    if (modifiers.alt) parts.push("⌥");
    if (modifiers.shift) parts.push("Shift");
  } else {
    if (modifiers.control) parts.push("Ctrl");
    if (modifiers.alt) parts.push("Alt");
    if (modifiers.shift) parts.push("Shift");
  }
  return parts.join("+");
}

function extractMainKeyFromEvent(e: KeyEvent): string | null {
  const code = e.code || "";
  if (code) {
    if (/^Key([A-Z])$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit([0-9])$/.test(code)) return code.slice(5);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code.toLowerCase();
    if (CODE_TO_KEY[code]) return CODE_TO_KEY[code];
  }
  return canonicalMainKey(e.key || "");
}

export type RecordedKeyResult =
  | { kind: "cancel" }
  | { kind: "modifier-only"; preview: string }
  | { kind: "reserved"; label: string }
  | { kind: "needs-modifier"; keyLabel: string }
  | { kind: "unsupported" }
  | { kind: "ok"; keystroke: string; label: string };

/** Converts a hardware `KeyEvent` into a validated canonical NSH keystroke or structured feedback. */
export function parseKeyEventToShortcut(e: KeyEvent): RecordedKeyResult {
  const keyLower = (e.key || "").trim().toLowerCase();
  const codeLower = (e.code || "").trim().toLowerCase();
  const mods = e.modifiers;

  if (
    MODIFIER_ONLY_KEYS.has(keyLower) ||
    codeLower.startsWith("control") ||
    codeLower.startsWith("shift") ||
    codeLower.startsWith("alt") ||
    codeLower.startsWith("meta") ||
    codeLower.startsWith("os")
  ) {
    return { kind: "modifier-only", preview: formatModifierPreview(mods) };
  }

  // Plain Escape cancels shortcut recording.
  if (
    (keyLower === "escape" || keyLower === "esc" || e.code === "Escape") &&
    !mods.control &&
    !mods.alt &&
    !mods.shift &&
    !mods.platform
  ) {
    return { kind: "cancel" };
  }

  // Reject AltGr text-entry chords and Windows/Super key combinations on non-macOS.
  if (mods.altGraph) return { kind: "unsupported" };
  if (!isMacPlatform() && mods.platform) return { kind: "unsupported" };

  const mainKey = extractMainKeyFromEvent(e);
  if (!mainKey || mainKey === "escape") {
    return { kind: "unsupported" };
  }

  const hasPrimaryModifier = isMacPlatform()
    ? mods.platform || mods.control || mods.alt
    : mods.control || mods.alt;

  if (!hasPrimaryModifier && !STANDALONE_KEYS.has(mainKey)) {
    return { kind: "needs-modifier", keyLabel: formatShortcutLabel(mainKey) };
  }

  const parts: string[] = [];
  if (isMacPlatform()) {
    if (mods.platform) parts.push("mod");
    if (mods.control) parts.push("ctrl");
  } else if (mods.control) {
    parts.push("mod");
  }
  if (mods.alt) parts.push("alt");
  if (mods.shift) parts.push("shift");
  parts.push(mainKey);

  const stroke = parts.join("+");
  const label = formatShortcutLabel(stroke);
  if (isReservedKeystroke(stroke)) {
    return { kind: "reserved", label };
  }
  if (!isBindableKeystroke(stroke)) {
    return { kind: "unsupported" };
  }

  return { kind: "ok", keystroke: stroke, label };
}

let cachedRecordableKeystrokes: readonly string[] | null = null;

/**
 * Returns the cached list of all valid, non-reserved canonical NSH keystrokes
 * suitable for `keymap.bind` capture while the user is recording a shortcut.
 */
export function getRecordableKeystrokes(): readonly string[] {
  if (cachedRecordableKeystrokes) return cachedRecordableKeystrokes;

  const fnKeys = ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"];
  const standaloneKeys = [
    ...fnKeys,
    "space",
    "delete",
    "backspace",
    "insert",
    "home",
    "end",
    "pageup",
    "pagedown",
  ];
  const letters = "abcdefghijklmnopqrstuvwxyz".split("");
  const digits = "0123456789".split("");
  const punctuation = ["`", "minus", "plus", "[", "]", "\\", ";", "'", ",", ".", "/"];
  const navAndEdit = ["enter", "tab", "up", "down", "left", "right"];
  const comboMains = [...letters, ...digits, ...punctuation, ...standaloneKeys, ...navAndEdit];
  const modifierPrefixes = ["mod", "alt", "mod+shift", "alt+shift", "mod+alt", "mod+alt+shift"];

  const candidates: string[] = [];
  for (const key of standaloneKeys) {
    candidates.push(key);
    candidates.push(`shift+${key}`);
  }
  for (const prefix of modifierPrefixes) {
    for (const key of comboMains) {
      candidates.push(`${prefix}+${key}`);
    }
  }

  const valid: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const norm = normalizeKeystroke(raw);
    if (!norm || seen.has(norm) || !isBindableKeystroke(norm)) continue;
    seen.add(norm);
    valid.push(norm);
  }
  cachedRecordableKeystrokes = valid;
  return valid;
}

function persistOverrides(overrides: ShortcutOverrides) {
  void Storage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(overrides)).catch(() => {});
}

// Hydrate custom shortcuts from NSH Storage on startup.
export const shortcutsHydrated: Promise<void> = Storage.getItem(SHORTCUTS_STORAGE_KEY)
  .then((raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return;
    const clean: ShortcutOverrides = {};
    for (const def of SHORTCUT_DEFINITIONS) {
      if (!(def.id in parsed)) continue;
      const value = parsed[def.id];
      if (value === null) {
        clean[def.id] = null;
      } else if (typeof value === "string") {
        const norm = normalizeKeystroke(value);
        if (norm && norm !== def.defaultKey && isBindableKeystroke(norm)) {
          clean[def.id] = norm;
        }
      }
    }
    _shortcutOverrides.set(clean);
  })
  .catch(() => {});

export const shortcutRecording = () => _shortcutRecording();

export function setShortcutRecording(id: ShortcutActionId | null) {
  _shortcutRecording.set(id);
}

export function getShortcutDefinition(id: ShortcutActionId): ShortcutDefinition {
  return SHORTCUT_DEF_MAP.get(id) ?? SHORTCUT_DEFINITIONS[0];
}

/** Effective canonical keystroke for `id`, or `null` when explicitly disabled/cleared. */
export function shortcutKey(id: ShortcutActionId): string | null {
  const overrides = _shortcutOverrides();
  if (Object.prototype.hasOwnProperty.call(overrides, id)) {
    return overrides[id] ?? null;
  }
  return getShortcutDefinition(id).defaultKey;
}

/** Human-readable shortcut label for menus, tooltips, and Settings, or `undefined` when unbound. */
export function shortcutLabel(id: ShortcutActionId): string | undefined {
  const stroke = shortcutKey(id);
  return stroke ? formatShortcutLabel(stroke) : undefined;
}

export function isShortcutCustomized(id: ShortcutActionId): boolean {
  const overrides = _shortcutOverrides();
  return Object.prototype.hasOwnProperty.call(overrides, id);
}

export function customizedShortcutCount(): number {
  return Object.keys(_shortcutOverrides()).length;
}

/** Finds another action currently bound to `keystroke`, if any. */
export function findShortcutConflict(
  keystroke: string,
  excludeId?: ShortcutActionId,
): ShortcutActionId | null {
  const norm = normalizeKeystroke(keystroke);
  if (!norm) return null;
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === excludeId) continue;
    if (shortcutKey(def.id) === norm) {
      return def.id;
    }
  }
  return null;
}

/** Returns true if any action currently claims `keystroke` as its primary binding. */
export function isKeystrokeBound(keystroke: string): boolean {
  return findShortcutConflict(keystroke) !== null;
}

/**
 * Updates a shortcut binding and persists overrides to `storage.json`.
 * Returns `{ ok: false, conflictId }` when another action already uses `keystroke`
 * unless `options.replaceConflict` is true (in which case the conflicting action is cleared).
 */
export function setShortcutKey(
  id: ShortcutActionId,
  keystroke: string | null,
  options?: { replaceConflict?: boolean },
): { ok: true } | { ok: false; conflictId: ShortcutActionId } {
  const def = getShortcutDefinition(id);
  const nextStroke = keystroke === null ? null : normalizeKeystroke(keystroke);
  if (keystroke !== null && (!nextStroke || !isBindableKeystroke(nextStroke))) {
    return { ok: true };
  }

  let conflictId: ShortcutActionId | null = null;
  if (nextStroke !== null) {
    conflictId = findShortcutConflict(nextStroke, id);
    if (conflictId && !options?.replaceConflict) {
      return { ok: false, conflictId };
    }
  }

  _shortcutOverrides.update((prev) => {
    const next: ShortcutOverrides = { ...prev };
    if (conflictId) {
      next[conflictId] = null;
    }
    if (nextStroke === def.defaultKey) {
      delete next[id];
    } else {
      next[id] = nextStroke;
    }
    persistOverrides(next);
    return next;
  });
  return { ok: true };
}

export function resetShortcut(id: ShortcutActionId): { ok: true } | { ok: false; conflictId: ShortcutActionId } {
  const def = getShortcutDefinition(id);
  return setShortcutKey(id, def.defaultKey, { replaceConflict: true });
}

export function resetAllShortcuts() {
  _shortcutOverrides.set({});
  persistOverrides({});
}
