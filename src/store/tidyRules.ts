// Folder Auto-Tidy Rules store, dynamic path/name template resolver, Dry-Run planner, and atomic batch executor.
import { batch, signal, Storage } from "nsh";
import {
  FileSystem,
  type ConflictPolicy,
  type FileEntry,
  type FileKind,
  type SmartConditionInput,
  type SmartMatchMode,
  type TransferPair,
} from "explorer-fs";
import { OsShell } from "os-shell";
import { archiveStemName } from "../archivePath";
import { folderTitleFromPath } from "../format";
import { t } from "../i18n";
import {
  beginBackgroundTask,
  endBackgroundTask,
  showNotice,
  type TidyTagUndoOp,
} from "./actionsCore";
import { pushUndo } from "./actionsHistory";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import { smartCollectionsMaxResults, tidyAutoWatchNotify } from "./prefs";
import {
  activeSmartConditions,
  importSmartCollectionsData,
  nextConditionId,
  sanitizeSmartCollection,
  smartCollections,
  sortConditionsSelectedFirst,
  type SmartCollection,
  type SmartCondition,
} from "./smartCollections";
import {
  bumpRefreshTickAllWindows,
  bumpTrashVersion,
  normalizePathKey,
  refreshGlobalDrives,
} from "./tabs";
import {
  addTagToPaths,
  allTaggedRecords,
  hasTag,
  isTagColor,
  migrateMovedTags,
  removeTagFromPaths,
  type TagColor,
} from "./tags";

export type TidyPresetNameKey =
  | "tidyRules.presets.downloadsInstallers"
  | "tidyRules.presets.downloadsArchives"
  | "tidyRules.presets.downloadsImages"
  | "tidyRules.presets.downloadsDocs"
  | "tidyRules.presets.downloads3d";

const VALID_TIDY_PRESET_KEYS = new Set<string>([
  "tidyRules.presets.downloadsInstallers",
  "tidyRules.presets.downloadsArchives",
  "tidyRules.presets.downloadsImages",
  "tidyRules.presets.downloadsDocs",
  "tidyRules.presets.downloads3d",
]);

function isTidyPresetNameKey(v: string): v is TidyPresetNameKey {
  return VALID_TIDY_PRESET_KEYS.has(v);
}

export type TidyActionKind = "move" | "tag" | "rename" | "extract" | "trash";

export type TidyAction =
  | {
      kind: "move";
      destTemplate: string;
      conflictPolicy: ConflictPolicy;
    }
  | {
      kind: "tag";
      color: TagColor;
    }
  | {
      kind: "rename";
      nameTemplate: string;
    }
  | {
      kind: "extract";
      destTemplate: string;
      trashArchiveAfter: boolean;
    }
  | {
      kind: "trash";
    };

export interface TidyRule {
  id: string;
  name: string;
  presetNameKey?: TidyPresetNameKey;
  enabled: boolean;
  /** Opt-in Hazel-style background auto-watch when global `tidyAutoWatchEnabled` is also ON. */
  autoWatch?: boolean;
  targetFolder: string;
  recursive: boolean;
  maxDepth: number;
  matchMode: SmartMatchMode;
  /** When true, only checked conditions (`enabled !== false`) participate in matching. */
  selectConditions?: boolean;
  conditions: SmartCondition[];
  action: TidyAction;
  /** Optional ordered multi-step action pipeline (when length > 1, runs sequentially; `action` mirrors `actions[0]`). */
  actions?: TidyAction[];
  builtIn?: boolean;
}

export interface TidyRuleDraft {
  name: string;
  enabled: boolean;
  autoWatch?: boolean;
  targetFolder: string;
  recursive: boolean;
  maxDepth: number;
  matchMode: SmartMatchMode;
  selectConditions?: boolean;
  conditions: SmartCondition[];
  action: TidyAction;
  actions?: TidyAction[];
}

export interface TidyPlanItem {
  id: string;
  ruleId: string;
  ruleName: string;
  entry: FileEntry;
  action: TidyAction;
  /** Effective ordered action steps planned for this item. */
  actions: TidyAction[];
  destDir?: string;
  destPath?: string;
  newName?: string;
  tagColors?: TagColor[];
  extractDestDir?: string;
  willTrash?: boolean;
  moveConflictPolicy?: ConflictPolicy;
  conflict: boolean;
  willSkip: boolean;
}

export interface TidyPlan {
  folderPath: string;
  items: TidyPlanItem[];
  matchedRuleNames: string[];
  skippedTempCount: number;
  elapsedMs: number;
}

export interface TidyExecutionOptions {
  trigger?: "manual" | "auto";
  checkWritable?: boolean;
}

export interface TidyExecutionResult {
  appliedCount: number;
  movedCount: number;
  renamedCount: number;
  taggedCount: number;
  extractedCount: number;
  trashedCount: number;
  skippedCount: number;
  deferredLockedCount: number;
  undoable: boolean;
  auditLogId?: string;
  touchedDestDirs?: string[];
  processedFingerprints?: string[];
  errors: string[];
}

export interface TidyRunLogEntry {
  id: string;
  timestampMs: number;
  trigger: "manual" | "auto";
  folderPath: string;
  appliedCount: number;
  ruleNames: string[];
  pairs: TransferPair[];
  tagOps?: TidyTagUndoOp[];
  createdDirs?: string[];
  rolledBack?: boolean;
}

export interface SmartRulesBundle {
  version: 1;
  exportedAt: string;
  collections: SmartCollection[];
  tidyRules: TidyRule[];
}

export interface SmartRulesImportPreview {
  valid: boolean;
  collectionsCount: number;
  tidyRulesCount: number;
  collections: SmartCollection[];
  tidyRules: TidyRule[];
  error: string | null;
}

export type SmartRulesTransferScope = "smart" | "tidy" | "all";

export type SmartRulesTransferDialogState = {
  tab: "export" | "import";
  scope: SmartRulesTransferScope;
  /** When set, pre-selects only these item IDs in the export checklist; otherwise selects all in scope. */
  initialSelectedIds?: string[];
} | null;

export type TidyDryRunDialogState = {
  folderPath: string;
  ruleId?: string;
  plan: TidyPlan | null;
  loading: boolean;
  executing: boolean;
  error: string | null;
} | null;

export type TidyRuleDialogState =
  | { mode: "create"; initialFolder?: string }
  | { mode: "edit"; ruleId: string }
  | null;

const TIDY_STORAGE_KEY = "explorer.tidyRules.v1";
const TIDY_AUDIT_STORAGE_KEY = "explorer.tidyAudit.v1";
const MAX_AUDIT_LOG_ENTRIES = 30;

const TEMP_DOWNLOAD_EXTS = new Set<string>([
  "crdownload",
  "part",
  "tmp",
  "download",
  "!qb",
  "opdownload",
  "partial",
  "aria2",
]);

const CATEGORY_FOLDER_NAME: Record<FileKind, string> = {
  folder: "Folders",
  image: "Images",
  code: "Code",
  document: "Documents",
  archive: "Archives",
  audio: "Audio",
  video: "Videos",
  executable: "Installers",
  file: "Other",
};

function sanitizeSegment(raw: string): string {
  return raw
    .replace(/[<>:"|?*]/g, "_")
    .replace(/[\r\n\t]/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
}

function splitFileStemAndExt(entry: FileEntry): { stem: string; ext: string } {
  if (entry.isDir) return { stem: entry.name, ext: "" };
  const idx = entry.name.lastIndexOf(".");
  if (idx <= 0) return { stem: entry.name, ext: "" };
  return {
    stem: entry.name.slice(0, idx),
    ext: entry.name.slice(idx + 1).toLowerCase(),
  };
}

function expandTemplateTokens(template: string, entry: FileEntry): string {
  const now = new Date();
  const nowYear = String(now.getFullYear());
  const nowMonth = String(now.getMonth() + 1).padStart(2, "0");
  const nowDay = String(now.getDate()).padStart(2, "0");
  const date = entry.modifiedMs > 0 ? new Date(entry.modifiedMs) : now;
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const { stem, ext } = splitFileStemAndExt(entry);
  const category = CATEGORY_FOLDER_NAME[entry.kind] ?? "Other";

  return template
    .replace(/\{nowYear\}/gi, nowYear)
    .replace(/\{nowMonth\}/gi, nowMonth)
    .replace(/\{nowDay\}/gi, nowDay)
    .replace(/\{year\}/gi, year)
    .replace(/\{month\}/gi, month)
    .replace(/\{day\}/gi, day)
    .replace(/\{category\}/gi, category)
    .replace(/\{ext\}/gi, ext || "no-ext")
    .replace(/\{name\}/gi, stem)
    .replace(/\{filename\}/gi, entry.name);
}

function isAbsoluteWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function joinPath(base: string, rel: string): string {
  const cleanBase = base.replace(/\//g, "\\").replace(/\\+$/, "");
  const cleanRel = rel.replace(/\//g, "\\").replace(/^\\+/, "");
  if (!cleanRel) return cleanBase;
  return `${cleanBase}\\${cleanRel}`;
}

export function resolveTidyDestDir(template: string, entry: FileEntry, baseDir: string): string {
  const expanded = expandTemplateTokens(template.trim(), entry);
  if (!expanded) return baseDir.replace(/\//g, "\\").replace(/\\+$/, "");

  if (isAbsoluteWindowsPath(expanded)) {
    const normalized = expanded.replace(/\//g, "\\");
    const isUnc = normalized.startsWith("\\\\");
    const prefix = isUnc ? "\\\\" : normalized.slice(0, 3);
    const rest = isUnc ? normalized.slice(2) : normalized.slice(3);
    const cleanParts = rest
      .split("\\")
      .map(sanitizeSegment)
      .filter((s) => s.length > 0 && s !== "." && s !== "..");
    return cleanParts.length > 0
      ? `${prefix.replace(/\\+$/, "")}\\${cleanParts.join("\\")}`
      : prefix;
  }

  const parts = expanded
    .replace(/\//g, "\\")
    .split("\\")
    .map(sanitizeSegment)
    .filter((s) => s.length > 0 && s !== "." && s !== "..");
  if (parts.length === 0) return baseDir.replace(/\//g, "\\").replace(/\\+$/, "");
  return joinPath(baseDir, parts.join("\\"));
}

export function resolveTidyRenameTarget(nameTemplate: string, entry: FileEntry): string {
  const rawTemplate = nameTemplate.trim();
  if (!rawTemplate) return entry.name;
  const { stem, ext } = splitFileStemAndExt(entry);

  // Idempotency guard: if the template wraps `{name}` with a fixed prefix/suffix
  // (e.g. `{year}-{month}_{name}` or `done_{name}`) and the file already matches it,
  // skip re-applying so repeated or auto-watch runs never stack prefixes endlessly.
  const nameTokenMatches = rawTemplate.match(/\{name\}/gi);
  if (nameTokenMatches && nameTokenMatches.length === 1) {
    const tokenIdx = rawTemplate.toLowerCase().indexOf("{name}");
    const rawPrefix = rawTemplate.slice(0, tokenIdx);
    const rawSuffix = rawTemplate.slice(tokenIdx + "{name}".length);
    const resolvedPrefix = sanitizeSegment(
      expandTemplateTokens(rawPrefix, entry).replace(/[\\/]/g, "_"),
    );
    const resolvedSuffix = sanitizeSegment(
      expandTemplateTokens(rawSuffix, entry).replace(/[\\/]/g, "_"),
    );
    const lowerStem = stem.toLowerCase();
    const hasPrefix = !resolvedPrefix || lowerStem.startsWith(resolvedPrefix.toLowerCase());
    const hasSuffix = !resolvedSuffix || lowerStem.endsWith(resolvedSuffix.toLowerCase());
    if ((resolvedPrefix || resolvedSuffix) && hasPrefix && hasSuffix) {
      return entry.name;
    }
  }

  const hasExtToken = /\{ext\}|\{filename\}/i.test(rawTemplate);
  const expanded = expandTemplateTokens(rawTemplate, entry);
  let clean = sanitizeSegment(expanded.replace(/[\\/]/g, "_"));
  if (!clean) return entry.name;
  if (!entry.isDir && ext && !hasExtToken && !clean.toLowerCase().endsWith(`.${ext}`)) {
    clean = `${clean}.${ext}`;
  }
  return clean;
}

export function isTempDownloadEntry(entry: FileEntry): boolean {
  if (entry.isDir) return false;
  if (TEMP_DOWNLOAD_EXTS.has(entry.extension.toLowerCase())) return true;
  const lower = entry.name.toLowerCase();
  return lower.endsWith(".crdownload") || lower.endsWith(".!qb") || lower.endsWith(".part");
}

function resolveDownloadsFolder(): string {
  const quick = FileSystem.quickAccess();
  return quick.find((q) => q.id === "downloads")?.path ?? FileSystem.homeDir();
}

export function buildDefaultTidyRules(): TidyRule[] {
  const downloads = resolveDownloadsFolder();
  return [
    {
      id: "preset-tidy-downloads-installers",
      name: "Sort Download Installers",
      presetNameKey: "tidyRules.presets.downloadsInstallers",
      enabled: true,
      targetFolder: downloads,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [
        { id: "tr-in-1", field: "entryType", op: "is", value: "file" },
        { id: "tr-in-2", field: "extension", op: "in", value: "exe, msi, msix, msp" },
      ],
      action: { kind: "move", destTemplate: "Installers", conflictPolicy: "keepBoth" },
      builtIn: true,
    },
    {
      id: "preset-tidy-downloads-archives",
      name: "Sort Download Archives",
      presetNameKey: "tidyRules.presets.downloadsArchives",
      enabled: true,
      targetFolder: downloads,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [
        { id: "tr-ar-1", field: "category", op: "is", value: "archive" },
      ],
      action: { kind: "move", destTemplate: "Archives", conflictPolicy: "keepBoth" },
      builtIn: true,
    },
    {
      id: "preset-tidy-downloads-images",
      name: "Sort Download Images",
      presetNameKey: "tidyRules.presets.downloadsImages",
      enabled: true,
      targetFolder: downloads,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [
        { id: "tr-im-1", field: "category", op: "is", value: "image" },
      ],
      action: { kind: "move", destTemplate: "Images", conflictPolicy: "keepBoth" },
      builtIn: true,
    },
    {
      id: "preset-tidy-downloads-docs",
      name: "Sort Download Documents",
      presetNameKey: "tidyRules.presets.downloadsDocs",
      enabled: true,
      targetFolder: downloads,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [
        {
          id: "tr-dc-1",
          field: "extension",
          op: "in",
          value: "pdf, doc, docx, xls, xlsx, ppt, pptx, txt, md",
        },
      ],
      action: { kind: "move", destTemplate: "Documents", conflictPolicy: "keepBoth" },
      builtIn: true,
    },
    {
      id: "preset-tidy-downloads-3d",
      name: "Sort 3D Models",
      presetNameKey: "tidyRules.presets.downloads3d",
      enabled: true,
      targetFolder: downloads,
      recursive: false,
      maxDepth: 1,
      matchMode: "all",
      conditions: [
        { id: "tr-3d-1", field: "extension", op: "in", value: "stl, obj, glb, gltf, 3mf" },
      ],
      action: { kind: "move", destTemplate: "3D Models", conflictPolicy: "keepBoth" },
      builtIn: true,
    },
  ];
}

function sanitizeAction(raw: unknown): TidyAction | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  switch (obj.kind) {
    case "move": {
      const destTemplate = typeof obj.destTemplate === "string" ? obj.destTemplate.trim() : "";
      const policy: ConflictPolicy =
        obj.conflictPolicy === "skip" || obj.conflictPolicy === "overwrite"
          ? obj.conflictPolicy
          : "keepBoth";
      return { kind: "move", destTemplate: destTemplate || "{category}", conflictPolicy: policy };
    }
    case "tag": {
      const color = typeof obj.color === "string" && isTagColor(obj.color) ? obj.color : "blue";
      return { kind: "tag", color };
    }
    case "rename": {
      const nameTemplate = typeof obj.nameTemplate === "string" ? obj.nameTemplate.trim() : "";
      return { kind: "rename", nameTemplate: nameTemplate || "{year}-{month}_{name}" };
    }
    case "extract": {
      const destTemplate = typeof obj.destTemplate === "string" ? obj.destTemplate.trim() : "";
      return {
        kind: "extract",
        destTemplate: destTemplate || "{name}",
        trashArchiveAfter: Boolean(obj.trashArchiveAfter),
      };
    }
    case "trash":
      return { kind: "trash" };
    default:
      return null;
  }
}

function sanitizeTidyRule(raw: unknown): TidyRule | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.name !== "string" || !obj.name.trim()) return null;
  if (typeof obj.targetFolder !== "string" || !obj.targetFolder.trim()) return null;
  const sanitizedActions: TidyAction[] = [];
  if (Array.isArray(obj.actions)) {
    for (const rawAct of obj.actions) {
      const a = sanitizeAction(rawAct);
      if (a) sanitizedActions.push(a);
    }
  }
  if (sanitizedActions.length === 0) {
    const single = sanitizeAction(obj.action);
    if (!single) return null;
    sanitizedActions.push(single);
  }
  const action = sanitizedActions[0];
  const conditions = Array.isArray(obj.conditions)
    ? (obj.conditions as SmartCondition[]).filter(
        (c) => c && typeof c.field === "string" && typeof c.op === "string",
      )
    : [];
  const presetNameKey =
    typeof obj.presetNameKey === "string" && isTidyPresetNameKey(obj.presetNameKey)
      ? obj.presetNameKey
      : undefined;
  return {
    id: obj.id.trim(),
    name: obj.name.trim(),
    presetNameKey,
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    autoWatch: typeof obj.autoWatch === "boolean" ? obj.autoWatch : false,
    targetFolder: obj.targetFolder.trim(),
    recursive: typeof obj.recursive === "boolean" ? obj.recursive : false,
    maxDepth:
      typeof obj.maxDepth === "number" && Number.isFinite(obj.maxDepth)
        ? Math.max(1, Math.min(8, Math.round(obj.maxDepth)))
        : 1,
    matchMode: obj.matchMode === "any" ? "any" : "all",
    selectConditions: typeof obj.selectConditions === "boolean" ? obj.selectConditions : undefined,
    conditions: conditions.map((c) => ({ ...c, id: c.id || nextConditionId() })),
    action,
    actions: sanitizedActions.length > 1 ? sanitizedActions : undefined,
    builtIn: typeof obj.builtIn === "boolean" ? obj.builtIn : undefined,
  };
}

const _tidyRules = signal<TidyRule[]>(buildDefaultTidyRules());
const _tidyRulesVersion = signal(0);
const _dryRunDialog = signal<TidyDryRunDialogState>(null);
const _ruleDialog = signal<TidyRuleDialogState>(null);
const _pendingDeleteRuleId = signal<string | null>(null);
const _auditLog = signal<TidyRunLogEntry[]>([]);
const _transferDialog = signal<SmartRulesTransferDialogState>(null);

function persistAuditLog(list: TidyRunLogEntry[]) {
  void Storage.setItem(TIDY_AUDIT_STORAGE_KEY, JSON.stringify(list)).catch(() => {});
}

void Storage.getItem(TIDY_AUDIT_STORAGE_KEY)
  .then((raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const clean = parsed.filter(
      (item): item is TidyRunLogEntry =>
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.folderPath === "string" &&
        Array.isArray(item.pairs),
    );
    _auditLog.set(clean.slice(0, MAX_AUDIT_LOG_ENTRIES));
  })
  .catch(() => {});

function persistTidyRules(list: TidyRule[]) {
  void Storage.setItem(TIDY_STORAGE_KEY, JSON.stringify(list)).catch(() => {});
}

void Storage.getItem(TIDY_STORAGE_KEY)
  .then((raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const clean = parsed
      .map(sanitizeTidyRule)
      .filter((r): r is TidyRule => r !== null);
    batch(() => {
      _tidyRules.set(clean);
      _tidyRulesVersion.update((v) => v + 1);
    });
  })
  .catch(() => {});

export const tidyRules = () => _tidyRules();
export const tidyRulesVersion = () => _tidyRulesVersion();
export const tidyDryRunDialog = () => _dryRunDialog();
export const tidyRuleDialog = () => _ruleDialog();
export const tidyAuditLog = () => _auditLog();
export const smartRulesTransferDialog = () => _transferDialog();

export function openSmartRulesTransferDialog(
  tab: "export" | "import" = "export",
  options?: {
    scope?: SmartRulesTransferScope;
    initialSelectedIds?: string[];
  },
) {
  _transferDialog.set({
    tab,
    scope: options?.scope ?? "all",
    initialSelectedIds: options?.initialSelectedIds,
  });
}

export function closeSmartRulesTransferDialog() {
  _transferDialog.set(null);
}

export const pendingDeleteTidyRule = () => {
  const id = _pendingDeleteRuleId();
  return id ? getTidyRule(id) ?? null : null;
};

export function requestDeleteTidyRule(id: string) {
  if (!getTidyRule(id)) return;
  _pendingDeleteRuleId.set(id);
}

export function cancelDeleteTidyRule() {
  _pendingDeleteRuleId.set(null);
}

export function getTidyRule(id: string | null | undefined): TidyRule | undefined {
  if (!id) return undefined;
  return _tidyRules().find((r) => r.id === id);
}

export function tidyRuleDisplayName(rule: TidyRule): string {
  return rule.presetNameKey ? t(rule.presetNameKey) : rule.name;
}

export function tidyRulesForFolder(folderPath: string): TidyRule[] {
  const key = normalizePathKey(folderPath);
  if (!key) return [];
  return _tidyRules().filter((r) => r.enabled && normalizePathKey(r.targetFolder) === key);
}

export function autoWatchTidyRulesForFolder(folderPath: string): TidyRule[] {
  const key = normalizePathKey(folderPath);
  if (!key) return [];
  return _tidyRules().filter(
    (r) => r.enabled && Boolean(r.autoWatch) && normalizePathKey(r.targetFolder) === key,
  );
}

export interface AutoWatchTarget {
  path: string;
  recursive: boolean;
}

export function autoWatchTargets(): AutoWatchTarget[] {
  const byKey = new Map<string, AutoWatchTarget>();
  for (const rule of _tidyRules()) {
    if (!rule.enabled || !rule.autoWatch || !rule.targetFolder.trim()) continue;
    const k = normalizePathKey(rule.targetFolder);
    if (!k) continue;
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, { path: rule.targetFolder, recursive: Boolean(rule.recursive) });
    } else if (rule.recursive && !prev.recursive) {
      prev.recursive = true;
    }
  }
  return Array.from(byKey.values());
}

export function autoWatchTargetFolders(): string[] {
  return autoWatchTargets().map((target) => target.path);
}

export function getTidyRuleActions(rule: Pick<TidyRule, "action" | "actions">): TidyAction[] {
  if (rule.actions && rule.actions.length > 0) return rule.actions;
  return [rule.action];
}

export function formatTidyActionSummary(action: TidyAction): string {
  switch (action.kind) {
    case "move":
      return t("tidyRules.actionSummary.move", { dest: action.destTemplate });
    case "tag":
      return t("tidyRules.actionSummary.tag", { color: t(`tags.${action.color}`) });
    case "rename":
      return t("tidyRules.actionSummary.rename", { template: action.nameTemplate });
    case "extract":
      return action.trashArchiveAfter
        ? t("tidyRules.actionSummary.extractAndTrash", { dest: action.destTemplate })
        : t("tidyRules.actionSummary.extract", { dest: action.destTemplate });
    case "trash":
      return t("tidyRules.actionSummary.trash");
  }
}

export function formatTidyRuleActionsSummary(rule: Pick<TidyRule, "action" | "actions">): string {
  return getTidyRuleActions(rule).map(formatTidyActionSummary).join(" → ");
}

function isDescendantKey(childKey: string, parentKey: string): boolean {
  if (!childKey || !parentKey || childKey === parentKey) return false;
  const prefix = parentKey.endsWith("\\") ? parentKey : `${parentKey}\\`;
  return childKey.startsWith(prefix);
}

interface StaticMoveDest {
  baseKey: string;
  landsInSubdir: boolean;
}

function resolveStaticMoveDest(
  destTemplate: string,
  sourceFolder: string,
): StaticMoveDest | null {
  const raw = destTemplate.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  if (!raw) return null;
  const hasToken = raw.includes("{");
  if (!hasToken) {
    const abs = isAbsoluteWindowsPath(raw) ? raw : joinPath(sourceFolder, raw);
    const key = normalizePathKey(abs);
    return key ? { baseKey: key, landsInSubdir: false } : null;
  }

  // Strip from the first dynamic `{...}` segment onward to find the concrete base directory.
  const firstTokenIdx = raw.indexOf("{");
  const staticHead = raw.slice(0, firstTokenIdx).replace(/\\+$/, "");
  if (!staticHead) {
    const srcKey = normalizePathKey(sourceFolder);
    return srcKey ? { baseKey: srcKey, landsInSubdir: true } : null;
  }
  const abs = isAbsoluteWindowsPath(staticHead)
    ? staticHead
    : joinPath(sourceFolder, staticHead);
  const key = normalizePathKey(abs);
  return key ? { baseKey: key, landsInSubdir: true } : null;
}

interface CycleGraphNode {
  id: string;
  displayName: string;
  srcKey: string;
  recursive: boolean;
  moveDest: StaticMoveDest | null;
}

function canRuleOutputFeedRule(u: CycleGraphNode, v: CycleGraphNode): boolean {
  if (u.id === v.id || !u.moveDest || !v.srcKey) return false;
  const { baseKey, landsInSubdir } = u.moveDest;
  if (!landsInSubdir) {
    if (baseKey === v.srcKey) return true;
    return v.recursive && isDescendantKey(baseKey, v.srcKey);
  }
  // Files land inside a dynamic subfolder under `baseKey`.
  if (v.recursive && (baseKey === v.srcKey || isDescendantKey(baseKey, v.srcKey))) {
    return true;
  }
  return isDescendantKey(v.srcKey, baseKey);
}

function detectTidyRuleCycleAgainst(
  candidate: Pick<
    TidyRuleDraft,
    "name" | "enabled" | "autoWatch" | "targetFolder" | "recursive" | "action" | "actions"
  >,
  existingRules: readonly TidyRule[],
  editingRuleId?: string,
): string[] | null {
  if (!candidate.enabled || !candidate.autoWatch) return null;

  const toNode = (
    id: string,
    displayName: string,
    rule: Pick<TidyRuleDraft, "targetFolder" | "recursive" | "action" | "actions">,
  ): CycleGraphNode => {
    const moveActs = getTidyRuleActions(rule).filter((a) => a.kind === "move");
    const lastMove = moveActs.length > 0 ? moveActs[moveActs.length - 1] : undefined;
    return {
      id,
      displayName,
      srcKey: normalizePathKey(rule.targetFolder),
      recursive: rule.recursive,
      moveDest: lastMove ? resolveStaticMoveDest(lastMove.destTemplate, rule.targetFolder) : null,
    };
  };

  const candId = editingRuleId ?? "__candidate__";
  const candNode = toNode(candId, candidate.name.trim() || "Rule", candidate);
  if (!candNode.moveDest && !candNode.srcKey) return null;

  const nodes: CycleGraphNode[] = [candNode];
  for (const r of existingRules) {
    if (!r.enabled || !r.autoWatch || r.id === editingRuleId) continue;
    nodes.push(toNode(r.id, tidyRuleDisplayName(r), r));
  }

  // DFS from `candNode` looking for a path of length >= 2 back to `candNode`.
  const visited = new Set<string>();
  const pathNames: string[] = [candNode.displayName];

  const dfs = (current: CycleGraphNode): string[] | null => {
    for (const next of nodes) {
      if (!canRuleOutputFeedRule(current, next)) continue;
      if (next.id === candNode.id) {
        return [...pathNames, candNode.displayName];
      }
      if (visited.has(next.id)) continue;
      visited.add(next.id);
      pathNames.push(next.displayName);
      const found = dfs(next);
      if (found) return found;
      pathNames.pop();
    }
    return null;
  };

  return dfs(candNode);
}

/**
 * Checks whether enabling/saving an Auto-Watch `candidate` would create a cross-rule move cycle
 * (`A → B → ... → A`) with existing enabled Auto-Watch rules. Manual rules (`!autoWatch`) are
 * never blocked because they only run on explicit user action. Returns the ordered rule names
 * forming the cycle, or `null` when acyclic.
 */
export function detectTidyRuleCycle(
  candidate: Pick<
    TidyRuleDraft,
    "name" | "enabled" | "autoWatch" | "targetFolder" | "recursive" | "action" | "actions"
  >,
  editingRuleId?: string,
): string[] | null {
  return detectTidyRuleCycleAgainst(candidate, _tidyRules(), editingRuleId);
}

function validateAutoWatchLoopSafetyAgainst(
  candidate: Pick<
    TidyRuleDraft,
    "name" | "enabled" | "autoWatch" | "targetFolder" | "recursive" | "action" | "actions"
  >,
  existingRules: readonly TidyRule[],
  editingRuleId?: string,
): string | null {
  if (!candidate.enabled || !candidate.autoWatch) return null;
  const actions = getTidyRuleActions(candidate);
  const srcKey = normalizePathKey(candidate.targetFolder);
  const visitedKeys = new Set<string>(srcKey ? [srcKey] : []);
  let curKey = srcKey;
  for (const act of actions) {
    if (act.kind !== "move") continue;
    const staticDest = resolveStaticMoveDest(act.destTemplate, candidate.targetFolder);
    if (!staticDest) {
      curKey = "";
      continue;
    }
    if (!staticDest.landsInSubdir) {
      if (curKey && staticDest.baseKey === curKey) {
        return t("tidyRules.errors.moveSameFolder");
      }
      if (visitedKeys.has(staticDest.baseKey)) {
        return t("tidyRules.errors.moveBounceBack");
      }
      visitedKeys.add(staticDest.baseKey);
      curKey = staticDest.baseKey;
    } else {
      curKey = "";
    }
  }
  const cycle = detectTidyRuleCycleAgainst(candidate, existingRules, editingRuleId);
  if (cycle) {
    return t("tidyRules.errors.crossRuleCycle", { cycle: cycle.join(" → ") });
  }
  return null;
}

function validateAutoWatchLoopSafety(
  candidate: Pick<
    TidyRuleDraft,
    "name" | "enabled" | "autoWatch" | "targetFolder" | "recursive" | "action" | "actions"
  >,
  editingRuleId?: string,
): string | null {
  return validateAutoWatchLoopSafetyAgainst(candidate, _tidyRules(), editingRuleId);
}

export function validateTidyRuleDraft(
  draft: TidyRuleDraft,
  editingRuleId?: string,
): string | null {
  if (!draft.name.trim()) return t("tidyRules.errors.nameRequired");
  if (!draft.targetFolder.trim()) return t("tidyRules.errors.folderRequired");
  const active = activeSmartConditions(draft.conditions, draft.selectConditions);
  if (draft.selectConditions && draft.conditions.length > 0 && active.length === 0) {
    return t("smartCollections.errors.noSelectedConditions");
  }
  for (const cond of active) {
    if (cond.field === "name" && cond.op === "regex") {
      const pattern = cond.value.trim();
      if (!pattern) return t("smartCollections.errors.regexEmpty");
      const err = FileSystem.validateSmartRegex(pattern, Boolean(cond.caseSensitive));
      if (err) return t("smartCollections.errors.regexInvalid", { detail: err });
    }
    if (cond.field === "extension" && !cond.value.trim()) {
      return t("smartCollections.errors.extensionEmpty");
    }
  }
  const actions = getTidyRuleActions(draft);
  if (actions.length === 0) return t("tidyRules.errors.actionsRequired");
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    if (act.kind === "move" && !act.destTemplate.trim()) {
      return t("tidyRules.errors.destRequired");
    }
    if (act.kind === "rename" && !act.nameTemplate.trim()) {
      return t("tidyRules.errors.renameTemplateRequired");
    }
    if (act.kind === "trash" && i < actions.length - 1) {
      return t("tidyRules.errors.trashMustBeLast");
    }
  }
  return validateAutoWatchLoopSafety(draft, editingRuleId);
}

function generateTidyRuleId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const suffix = Math.random().toString(36).slice(2, 7);
  return slug ? `tidy-${slug}-${suffix}` : `tidy-${Date.now().toString(36)}-${suffix}`;
}

export function createTidyRule(draft: TidyRuleDraft): TidyRule {
  const actionList = getTidyRuleActions(draft).map((a) => ({ ...a }));
  const created: TidyRule = {
    id: generateTidyRuleId(draft.name),
    name: draft.name.trim(),
    enabled: draft.enabled,
    autoWatch: Boolean(draft.autoWatch),
    targetFolder: draft.targetFolder.trim(),
    recursive: draft.recursive,
    maxDepth: Math.max(1, Math.min(8, Math.round(draft.maxDepth || 1))),
    matchMode: draft.matchMode,
    selectConditions: draft.selectConditions ? true : undefined,
    conditions: (draft.selectConditions
      ? sortConditionsSelectedFirst(draft.conditions)
      : draft.conditions
    ).map((c) => ({ ...c })),
    action: actionList[0],
    actions: actionList.length > 1 ? actionList : undefined,
  };
  const next = [..._tidyRules(), created];
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
  return created;
}

export function updateTidyRule(id: string, draft: TidyRuleDraft): TidyRule | undefined {
  const existing = getTidyRule(id);
  if (!existing) return undefined;
  const trimmedName = draft.name.trim();
  const keepPresetKey =
    existing.presetNameKey && trimmedName === tidyRuleDisplayName(existing)
      ? existing.presetNameKey
      : undefined;
  const actionList = getTidyRuleActions(draft).map((a) => ({ ...a }));
  const updated: TidyRule = {
    id: existing.id,
    name: trimmedName,
    presetNameKey: keepPresetKey,
    enabled: draft.enabled,
    autoWatch: Boolean(draft.autoWatch),
    targetFolder: draft.targetFolder.trim(),
    recursive: draft.recursive,
    maxDepth: Math.max(1, Math.min(8, Math.round(draft.maxDepth || 1))),
    matchMode: draft.matchMode,
    selectConditions: draft.selectConditions ? true : undefined,
    conditions: (draft.selectConditions
      ? sortConditionsSelectedFirst(draft.conditions)
      : draft.conditions
    ).map((c) => ({ ...c })),
    action: actionList[0],
    actions: actionList.length > 1 ? actionList : undefined,
    builtIn: existing.builtIn,
  };
  const next = _tidyRules().map((r) => (r.id === id ? updated : r));
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
  return updated;
}

export function toggleTidyRuleEnabled(id: string, enabled: boolean): boolean {
  if (enabled) {
    const existing = getTidyRule(id);
    if (existing) {
      const err = validateAutoWatchLoopSafety({ ...existing, enabled: true }, id);
      if (err) {
        showNotice(err, true);
        return false;
      }
    }
  }
  const next = _tidyRules().map((r) => (r.id === id ? { ...r, enabled } : r));
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
  return true;
}

export function toggleTidyRuleAutoWatch(id: string, autoWatch: boolean): boolean {
  if (autoWatch) {
    const existing = getTidyRule(id);
    if (existing) {
      const err = validateAutoWatchLoopSafety({ ...existing, autoWatch: true }, id);
      if (err) {
        showNotice(err, true);
        return false;
      }
    }
  }
  const next = _tidyRules().map((r) => (r.id === id ? { ...r, autoWatch } : r));
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
  return true;
}

export function deleteTidyRule(id: string): boolean {
  const cur = _tidyRules();
  const next = cur.filter((r) => r.id !== id);
  if (next.length === cur.length) return false;
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
  return true;
}

export function reorderTidyRule(id: string, targetIndex: number): void {
  const cur = _tidyRules();
  const from = cur.findIndex((r) => r.id === id);
  if (from < 0 || cur.length <= 1) return;
  const clamped = Math.max(0, Math.min(cur.length - 1, targetIndex));
  if (from === clamped) return;
  const next = [...cur];
  const [moved] = next.splice(from, 1);
  next.splice(clamped, 0, moved);
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
}

export function resetDefaultTidyRules(): void {
  const defaults = buildDefaultTidyRules();
  batch(() => {
    _tidyRules.set(defaults);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(defaults);
}

/** Replaces the tidy rules list (for deterministic tests). */
export function setTidyRulesForTest(list: TidyRule[]): void {
  batch(() => {
    _tidyRules.set(list);
    _tidyRulesVersion.update((v) => v + 1);
  });
}

export function openCreateTidyRuleDialog(initialFolder?: string) {
  _ruleDialog.set({ mode: "create", initialFolder });
}

export function openEditTidyRuleDialog(ruleId: string) {
  if (!getTidyRule(ruleId)) return;
  _ruleDialog.set({ mode: "edit", ruleId });
}

export function closeTidyRuleDialog() {
  _ruleDialog.set(null);
}

export function closeTidyDryRunDialog() {
  if (_dryRunDialog()?.executing) return;
  _dryRunDialog.set(null);
}

function toRustCondition(cond: SmartCondition): SmartConditionInput {
  return {
    field: cond.field,
    op: cond.op,
    value: cond.value,
    numberValue: cond.numberValue,
    caseSensitive: cond.caseSensitive,
  };
}

async function planRulesOnFolder(folderPath: string, rules: TidyRule[]): Promise<TidyPlan> {
  const started = Date.now();
  if (rules.length === 0) {
    return {
      folderPath,
      items: [],
      matchedRuleNames: [],
      skippedTempCount: 0,
      elapsedMs: 0,
    };
  }

  const claimedPaths = new Set<string>();
  const rawItems: Omit<TidyPlanItem, "conflict" | "willSkip">[] = [];
  const matchedRuleNames: string[] = [];
  let skippedTempCount = 0;

  const needTags = rules.some((r) =>
    activeSmartConditions(r.conditions, r.selectConditions).some((c) => c.field === "tag"),
  );
  const taggedEntries = needTags
    ? allTaggedRecords().map((r) => ({ path: r.path, tags: r.tags }))
    : [];

  for (const rule of rules) {
    const res = await FileSystem.querySmartCollection({
      roots: [rule.targetFolder],
      recursive: rule.recursive,
      maxDepth: rule.recursive ? rule.maxDepth : 1,
      includeHidden: false,
      matchMode: rule.matchMode,
      conditions: activeSmartConditions(rule.conditions, rule.selectConditions).map(toRustCondition),
      maxResults: smartCollectionsMaxResults(),
      taggedEntries,
    });

    const ruleDisplay = tidyRuleDisplayName(rule);
    let ruleMatchedAny = false;

    for (const entry of res.entries) {
      const entryKey = normalizePathKey(entry.path);
      if (claimedPaths.has(entryKey)) continue;
      if (isTempDownloadEntry(entry)) {
        skippedTempCount += 1;
        continue;
      }

      const ruleActions = getTidyRuleActions(rule);
      const effectiveActions: TidyAction[] = [];
      let curParent = FileSystem.parentDir(entry.path) ?? rule.targetFolder;
      let curName = entry.name;
      let curPath = entry.path;
      let curEntry: FileEntry = entry;
      let pathChanged = false;
      let renamedName: string | undefined;
      let movedDestDir: string | undefined;
      let moveConflictPolicy: ConflictPolicy | undefined;
      let extractDestDir: string | undefined;
      let willTrash = false;
      const plannedTags: TagColor[] = [];

      for (const act of ruleActions) {
        if (act.kind === "move") {
          const destDir = resolveTidyDestDir(act.destTemplate, curEntry, rule.targetFolder);
          const nextPath = joinPath(destDir, curName);
          if (
            normalizePathKey(nextPath) === normalizePathKey(curPath) ||
            normalizePathKey(destDir) === normalizePathKey(curParent)
          ) {
            continue;
          }
          if (
            curEntry.isDir &&
            (normalizePathKey(destDir) === normalizePathKey(curPath) ||
              normalizePathKey(destDir).startsWith(`${normalizePathKey(curPath)}\\`))
          ) {
            continue;
          }
          curParent = destDir;
          curPath = nextPath;
          curEntry = { ...curEntry, path: curPath };
          pathChanged = true;
          movedDestDir = destDir;
          moveConflictPolicy = act.conflictPolicy;
          effectiveActions.push(act);
        } else if (act.kind === "rename") {
          const newName = resolveTidyRenameTarget(act.nameTemplate, curEntry);
          if (!newName || newName === curName) continue;
          curName = newName;
          curPath = joinPath(curParent, curName);
          curEntry = { ...curEntry, name: curName, path: curPath };
          pathChanged = true;
          renamedName = curName;
          effectiveActions.push(act);
        } else if (act.kind === "tag") {
          if (hasTag(entry.path, act.color) || plannedTags.includes(act.color)) continue;
          plannedTags.push(act.color);
          effectiveActions.push(act);
        } else if (act.kind === "extract") {
          if (curEntry.isDir || !FileSystem.isSupportedArchive(entry.path)) continue;
          const tpl = act.destTemplate.trim() || archiveStemName(curName);
          const destDir = resolveTidyDestDir(tpl, curEntry, curParent);
          extractDestDir = destDir;
          if (act.trashArchiveAfter) willTrash = true;
          effectiveActions.push(act);
        } else if (act.kind === "trash") {
          willTrash = true;
          effectiveActions.push(act);
          break;
        }
      }

      if (effectiveActions.length === 0) continue;

      claimedPaths.add(entryKey);
      ruleMatchedAny = true;
      rawItems.push({
        id: `${rule.id}::${entryKey}`,
        ruleId: rule.id,
        ruleName: ruleDisplay,
        entry,
        action: effectiveActions[0],
        actions: effectiveActions,
        destDir: movedDestDir ?? (renamedName ? curParent : extractDestDir),
        destPath: pathChanged ? curPath : extractDestDir,
        newName: renamedName,
        tagColors: plannedTags.length > 0 ? plannedTags : undefined,
        extractDestDir,
        willTrash: willTrash || undefined,
        moveConflictPolicy,
      });
    }

    if (ruleMatchedAny) {
      matchedRuleNames.push(ruleDisplay);
    }
  }

  // Batch check existing destination paths for accurate conflict badges.
  const checkPaths = rawItems
    .map((item) => item.destPath)
    .filter((p): p is string => typeof p === "string" && p.length > 0);
  const existingKeys = new Set<string>();
  if (checkPaths.length > 0) {
    const existing = await FileSystem.statEntries(checkPaths);
    for (const e of existing) {
      existingKeys.add(normalizePathKey(e.path));
    }
  }

  // Also detect intra-batch target collisions (two planned items targeting the same destPath)
  const plannedDestCounts = new Map<string, number>();
  for (const item of rawItems) {
    if (!item.destPath || (item.extractDestDir && item.destPath === item.extractDestDir)) continue;
    const k = normalizePathKey(item.destPath);
    plannedDestCounts.set(k, (plannedDestCounts.get(k) ?? 0) + 1);
  }

  const items: TidyPlanItem[] = rawItems.map((item) => {
    const key = item.destPath ? normalizePathKey(item.destPath) : "";
    const isExtractOnly = Boolean(item.extractDestDir && item.destPath === item.extractDestDir);
    const diskConflict = key.length > 0 && existingKeys.has(key);
    const batchConflict =
      key.length > 0 && !isExtractOnly && (plannedDestCounts.get(key) ?? 0) > 1;
    const conflict = diskConflict || batchConflict;
    const willSkip = conflict && item.moveConflictPolicy === "skip";
    return {
      ...item,
      conflict,
      willSkip,
    };
  });

  return {
    folderPath,
    items,
    matchedRuleNames,
    skippedTempCount,
    elapsedMs: Date.now() - started,
  };
}

export async function planFolderTidy(folderPath: string): Promise<TidyPlan> {
  const rules = tidyRulesForFolder(folderPath);
  return planRulesOnFolder(folderPath, rules);
}

export async function planAutoWatchFolderTidy(folderPath: string): Promise<TidyPlan> {
  const rules = autoWatchTidyRulesForFolder(folderPath);
  return planRulesOnFolder(folderPath, rules);
}

export async function planSingleRuleTidy(ruleId: string): Promise<TidyPlan | null> {
  const rule = getTidyRule(ruleId);
  if (!rule) return null;
  return planRulesOnFolder(rule.targetFolder, [rule]);
}

async function ensureDirTracked(dirPath: string, createdDirs: Set<string>): Promise<void> {
  const existing = await FileSystem.statEntries([dirPath]);
  if (existing.length > 0 && existing[0].isDir) return;
  const missingChain: string[] = [];
  let cur: string | null = dirPath;
  while (cur) {
    const found = await FileSystem.statEntries([cur]);
    if (found.length > 0 && found[0].isDir) break;
    missingChain.push(cur);
    cur = FileSystem.parentDir(cur);
  }
  for (let i = missingChain.length - 1; i >= 0; i--) {
    const target = missingChain[i];
    const parent = FileSystem.parentDir(target);
    if (!parent) continue;
    const created = FileSystem.createDir(parent, folderTitleFromPath(target));
    createdDirs.add(created);
  }
}

export async function executeTidyPlan(
  plan: TidyPlan,
  selectedIds?: ReadonlySet<string>,
  options?: TidyExecutionOptions,
): Promise<TidyExecutionResult> {
  const trigger = options?.trigger ?? "manual";
  const checkWritable = Boolean(options?.checkWritable);
  const targets = plan.items.filter((item) => {
    if (selectedIds) return selectedIds.has(item.id);
    return !item.willSkip;
  });

  if (targets.length === 0) {
    return {
      appliedCount: 0,
      movedCount: 0,
      renamedCount: 0,
      taggedCount: 0,
      extractedCount: 0,
      trashedCount: 0,
      skippedCount: plan.items.length,
      deferredLockedCount: 0,
      undoable: false,
      errors: [],
    };
  }

  beginBackgroundTask();
  const movedPairs: TransferPair[] = [];
  const tagOps: TidyTagUndoOp[] = [];
  const createdDirs = new Set<string>();
  const touchedDestDirs = new Set<string>();
  const processedFingerprints: string[] = [];
  const errors: string[] = [];
  const trashQueue: string[] = [];
  let movedCount = 0;
  let renamedCount = 0;
  let taggedCount = 0;
  let extractedCount = 0;
  let trashedCount = 0;
  let skippedCount = plan.items.length - targets.length;
  let deferredLockedCount = 0;

  try {
    for (const item of targets) {
      const steps = item.actions && item.actions.length > 0 ? item.actions : [item.action];
      const needsWriteLockCheck = steps.some((a) => a.kind !== "tag");
      if (checkWritable && needsWriteLockCheck) {
        if (!FileSystem.isFileWritable(item.entry.path)) {
          deferredLockedCount += 1;
          continue;
        }
      }
      try {
        const origPath = item.entry.path;
        let curPath = origPath;
        let curEntry: FileEntry = item.entry;
        let stepApplied = false;
        let skippedByConflict = false;
        const pendingTagsForItem: TagColor[] = [];
        let queuedForTrash = false;

        for (const step of steps) {
          if (step.kind === "move") {
            const destDir = resolveTidyDestDir(step.destTemplate, curEntry, plan.folderPath);
            const curParent = FileSystem.parentDir(curPath) ?? "";
            if (normalizePathKey(destDir) === normalizePathKey(curParent)) continue;
            await ensureDirTracked(destDir, createdDirs);
            const pair = FileSystem.transferEntryWithPolicy(
              curPath,
              destDir,
              "move",
              step.conflictPolicy,
            );
            if (pair) {
              touchedDestDirs.add(destDir);
              curPath = pair.to;
              curEntry = {
                ...curEntry,
                path: curPath,
                name: folderTitleFromPath(curPath) || curEntry.name,
              };
              movedCount += 1;
              stepApplied = true;
            } else {
              skippedByConflict = true;
              break;
            }
          } else if (step.kind === "rename") {
            const newName = resolveTidyRenameTarget(step.nameTemplate, curEntry);
            if (!newName || newName === curEntry.name) continue;
            const finalPath = FileSystem.renameEntry(curPath, newName);
            curPath = finalPath;
            curEntry = {
              ...curEntry,
              path: curPath,
              name: folderTitleFromPath(curPath) || newName,
            };
            renamedCount += 1;
            stepApplied = true;
          } else if (step.kind === "tag") {
            if (!pendingTagsForItem.includes(step.color)) {
              pendingTagsForItem.push(step.color);
            }
          } else if (step.kind === "extract") {
            if (curEntry.isDir || !FileSystem.isSupportedArchive(curPath)) continue;
            const parent = FileSystem.parentDir(curPath) ?? plan.folderPath;
            const tpl = step.destTemplate.trim() || archiveStemName(curEntry.name);
            const destDir = resolveTidyDestDir(tpl, curEntry, parent);
            await ensureDirTracked(destDir, createdDirs);
            await FileSystem.extractArchive(curPath, destDir, false);
            extractedCount += 1;
            stepApplied = true;
            if (step.trashArchiveAfter) {
              trashQueue.push(curPath);
              queuedForTrash = true;
              break;
            }
          } else if (step.kind === "trash") {
            trashQueue.push(curPath);
            queuedForTrash = true;
            stepApplied = true;
            break;
          }
        }

        const pathMoved = normalizePathKey(curPath) !== normalizePathKey(origPath);
        if (pathMoved) {
          movedPairs.push({ from: origPath, to: curPath });
          const destParent = FileSystem.parentDir(curPath);
          if (destParent) touchedDestDirs.add(destParent);
        }

        // Apply any queued tag actions onto the final path (unless item was trashed or skipped)
        if (!queuedForTrash && !skippedByConflict && pendingTagsForItem.length > 0) {
          for (const color of pendingTagsForItem) {
            const added = addTagToPaths([curPath], color);
            if (added > 0) {
              tagOps.push({ path: curPath, color, added: true });
              taggedCount += 1;
              stepApplied = true;
            }
          }
        }

        if (stepApplied) {
          processedFingerprints.push(
            `${(folderTitleFromPath(curPath) || item.entry.name).toLowerCase()}|${item.entry.size}`,
          );
        } else if (!queuedForTrash) {
          skippedCount += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${item.entry.name}: ${msg}`);
      }
    }

    if (trashQueue.length > 0) {
      try {
        trashedCount = await OsShell.trashEntries(trashQueue);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
      }
    }
  } finally {
    endBackgroundTask(errors.length > 0);
  }

  const appliedCount = movedCount + renamedCount + taggedCount + extractedCount + trashedCount;
  const undoable = movedPairs.length > 0 || tagOps.length > 0;
  let auditLogId: string | undefined;

  if (movedPairs.length > 0) {
    migrateMovedTags(movedPairs);
    invalidateFolderSizesForPaths(movedPairs.flatMap((p) => [p.from, p.to]));
  }
  if (appliedCount > 0) {
    const entry: TidyRunLogEntry = {
      id: `audit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      timestampMs: Date.now(),
      trigger,
      folderPath: plan.folderPath,
      appliedCount,
      ruleNames: [...plan.matchedRuleNames],
      pairs: movedPairs,
      tagOps: tagOps.length > 0 ? tagOps : undefined,
      createdDirs: createdDirs.size > 0 ? Array.from(createdDirs) : undefined,
      rolledBack: false,
    };
    auditLogId = entry.id;
    const nextLog = [entry, ..._auditLog()].slice(0, MAX_AUDIT_LOG_ENTRIES);
    _auditLog.set(nextLog);
    persistAuditLog(nextLog);
  }
  if (undoable) {
    const folderLabel = folderTitleFromPath(plan.folderPath);
    const undoCount = movedPairs.length + tagOps.length;
    pushUndo({
      kind: "tidy",
      pairs: movedPairs,
      tagOps: tagOps.length > 0 ? tagOps : undefined,
      createdDirs: createdDirs.size > 0 ? Array.from(createdDirs) : undefined,
      label: t("tidyRules.histBatch", { count: undoCount, folder: folderLabel }),
    });
  }
  if (trashedCount > 0) {
    bumpTrashVersion();
    refreshGlobalDrives();
  }
  if (appliedCount > 0) {
    bumpRefreshTickAllWindows();
  }

  const undoAction =
    undoable && auditLogId
      ? {
          label: t("common.undo"),
          onPress: () => {
            void rollbackTidyAuditEntry(auditLogId!);
          },
        }
      : undefined;

  if (errors.length > 0 && appliedCount === 0) {
    showNotice(t("tidyRules.execFailed", { error: errors[0] }), true);
  } else if (errors.length > 0) {
    showNotice(
      t("tidyRules.execPartial", { count: appliedCount, failed: errors.length }),
      false,
      undefined,
      { tone: "warning", action: undoAction, durationMs: 6500 },
    );
  } else if (appliedCount > 0 && (trigger !== "auto" || tidyAutoWatchNotify())) {
    const folderLabel = folderTitleFromPath(plan.folderPath);
    const msg =
      trigger === "auto"
        ? t("tidyRules.autoExecSuccess", { count: appliedCount, folder: folderLabel })
        : undoable
          ? t("tidyRules.execSuccessUndoable", { count: appliedCount })
          : t("tidyRules.execSuccess", { count: appliedCount });
    showNotice(msg, false, undefined, {
      tone: "success",
      action: undoAction,
      durationMs: trigger === "auto" ? 7000 : 5000,
    });
  }

  return {
    appliedCount,
    movedCount,
    renamedCount,
    taggedCount,
    extractedCount,
    trashedCount,
    skippedCount,
    deferredLockedCount,
    undoable,
    auditLogId,
    touchedDestDirs: touchedDestDirs.size > 0 ? Array.from(touchedDestDirs) : undefined,
    processedFingerprints: processedFingerprints.length > 0 ? processedFingerprints : undefined,
    errors,
  };
}

export async function rollbackTidyAuditEntry(logId: string): Promise<boolean> {
  const entry = _auditLog().find((e) => e.id === logId);
  if (!entry || entry.rolledBack) return false;
  const hasPairs = entry.pairs.length > 0;
  const hasTags = Boolean(entry.tagOps && entry.tagOps.length > 0);
  if (!hasPairs && !hasTags) return false;

  beginBackgroundTask();
  const restored: TransferPair[] = [];
  let failure: string | null = null;
  try {
    for (let i = entry.pairs.length - 1; i >= 0; i--) {
      const pair = entry.pairs[i];
      try {
        await FileSystem.moveExactAsync(pair.to, pair.from);
        restored.push(pair);
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
    }
    if (entry.tagOps) {
      for (const op of entry.tagOps) {
        if (op.added) removeTagFromPaths([op.path], op.color);
        else addTagToPaths([op.path], op.color);
      }
    }
    if (entry.createdDirs && entry.createdDirs.length > 0) {
      const sortedDirs = entry.createdDirs.slice().sort((a, b) => b.length - a.length);
      for (const dir of sortedDirs) {
        try {
          const listing = await FileSystem.listDir(dir, true);
          if (listing.entries.length === 0) {
            await FileSystem.deleteEntriesAsync([dir]);
          }
        } catch {
          // Ignore non-empty or already deleted folders
        }
      }
    }
  } finally {
    endBackgroundTask(failure !== null);
  }

  if (restored.length > 0) {
    migrateMovedTags(restored.map(({ from, to }) => ({ from: to, to: from })));
    invalidateFolderSizesForPaths(restored.flatMap((p) => [p.from, p.to]));
  }
  const nextLog = _auditLog().map((e) => (e.id === logId ? { ...e, rolledBack: true } : e));
  _auditLog.set(nextLog);
  persistAuditLog(nextLog);
  bumpRefreshTickAllWindows();

  if (failure) {
    showNotice(t("tidyRules.rollbackPartial", { error: failure }), false, undefined, {
      tone: "warning",
    });
  } else {
    showNotice(
      t("tidyRules.rollbackSuccess", {
        count: restored.length + (entry.tagOps?.length ?? 0),
        folder: folderTitleFromPath(entry.folderPath),
      }),
      false,
      undefined,
      { tone: "info" },
    );
  }
  return failure === null;
}

export function clearTidyAuditLog(): void {
  _auditLog.set([]);
  persistAuditLog([]);
}

export function exportSmartRulesJson(options?: {
  collectionIds?: readonly string[];
  tidyRuleIds?: readonly string[];
}): string {
  const cols =
    options?.collectionIds !== undefined
      ? smartCollections().filter((c) => options.collectionIds!.includes(c.id))
      : smartCollections();
  const rules =
    options?.tidyRuleIds !== undefined
      ? _tidyRules().filter((r) => options.tidyRuleIds!.includes(r.id))
      : _tidyRules();
  const bundle: SmartRulesBundle = {
    version: 1,
    exportedAt: new Date().toISOString(),
    collections: cols,
    tidyRules: rules,
  };
  return JSON.stringify(bundle, null, 2);
}

function extractImportArrays(parsed: unknown): {
  collections: SmartCollection[];
  tidyRules: TidyRule[];
} {
  if (!parsed || typeof parsed !== "object") {
    return { collections: [], tidyRules: [] };
  }
  const obj = parsed as Record<string, unknown>;
  const collections: SmartCollection[] = [];
  const tidyRules: TidyRule[] = [];

  if (Array.isArray(obj.collections)) {
    for (const item of obj.collections) {
      const clean = sanitizeSmartCollection(item);
      if (clean) collections.push(clean);
    }
  }
  if (Array.isArray(obj.tidyRules)) {
    for (const item of obj.tidyRules) {
      const clean = sanitizeTidyRule(item);
      if (clean) tidyRules.push(clean);
    }
  }

  // Also accept a single standalone SmartCollection or TidyRule object for convenience.
  if (collections.length === 0 && tidyRules.length === 0) {
    const asRule = sanitizeTidyRule(obj);
    if (asRule) {
      tidyRules.push(asRule);
    } else {
      const asCol = sanitizeSmartCollection(obj);
      if (asCol) collections.push(asCol);
    }
  }
  return { collections, tidyRules };
}

export function previewSmartRulesJson(raw: string): SmartRulesImportPreview {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      collectionsCount: 0,
      tidyRulesCount: 0,
      collections: [],
      tidyRules: [],
      error: null,
    };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") {
      return {
        valid: false,
        collectionsCount: 0,
        tidyRulesCount: 0,
        collections: [],
        tidyRules: [],
        error: t("tidyRules.transfer.invalidJson"),
      };
    }
    const { collections, tidyRules } = extractImportArrays(parsed);
    if (collections.length === 0 && tidyRules.length === 0) {
      return {
        valid: false,
        collectionsCount: 0,
        tidyRulesCount: 0,
        collections: [],
        tidyRules: [],
        error: t("tidyRules.transfer.emptyBundle"),
      };
    }
    return {
      valid: true,
      collectionsCount: collections.length,
      tidyRulesCount: tidyRules.length,
      collections,
      tidyRules,
      error: null,
    };
  } catch {
    return {
      valid: false,
      collectionsCount: 0,
      tidyRulesCount: 0,
      collections: [],
      tidyRules: [],
      error: t("tidyRules.transfer.invalidJson"),
    };
  }
}

function sanitizeImportedAutoWatchRules(
  incoming: readonly TidyRule[],
  baseExisting: readonly TidyRule[],
  dedupeIds: boolean,
): { finalRules: TidyRule[]; autoWatchDisabledNames: string[] } {
  const existingIds = new Set(baseExisting.map((r) => r.id));
  const accepted: TidyRule[] = [...baseExisting];
  const autoWatchDisabledNames: string[] = [];

  for (const rule of incoming) {
    const id =
      dedupeIds && existingIds.has(rule.id) ? generateTidyRuleId(rule.name) : rule.id;
    existingIds.add(id);
    let candidate: TidyRule = { ...rule, id };
    if (candidate.enabled && candidate.autoWatch) {
      const loopErr = validateAutoWatchLoopSafetyAgainst(candidate, accepted);
      if (loopErr) {
        candidate = { ...candidate, autoWatch: false };
        autoWatchDisabledNames.push(tidyRuleDisplayName(candidate));
      }
    }
    accepted.push(candidate);
  }
  return { finalRules: accepted, autoWatchDisabledNames };
}

/**
 * Dry-runs Auto-Watch loop safety for a list of rules about to be imported, returning
 * the display names of any rules whose `autoWatch` will be automatically turned off.
 */
export function previewImportAutoWatchConflicts(
  incoming: readonly TidyRule[],
  mode: "merge" | "replace",
  scope: SmartRulesTransferScope = "all",
): string[] {
  if (incoming.length === 0) return [];
  const shouldReplaceRules = mode === "replace" && (scope === "tidy" || scope === "all");
  const baseExisting = shouldReplaceRules ? [] : _tidyRules();
  return sanitizeImportedAutoWatchRules(incoming, baseExisting, !shouldReplaceRules)
    .autoWatchDisabledNames;
}

export function importSmartRulesJson(
  raw: string,
  mode: "merge" | "replace",
  scope: SmartRulesTransferScope = "all",
): {
  collectionsImported: number;
  rulesImported: number;
  autoWatchDisabledCount: number;
  autoWatchDisabledNames: string[];
} {
  const parsed = JSON.parse(raw.trim());
  if (!parsed || typeof parsed !== "object") {
    throw new Error(t("tidyRules.transfer.invalidJson"));
  }
  const { collections: cleanCols, tidyRules: cleanRules } = extractImportArrays(parsed);

  const shouldReplaceCols = mode === "replace" && (scope === "smart" || scope === "all");
  const shouldReplaceRules = mode === "replace" && (scope === "tidy" || scope === "all");

  const collectionsImported =
    cleanCols.length > 0 || shouldReplaceCols
      ? importSmartCollectionsData(cleanCols, shouldReplaceCols ? "replace" : "merge")
      : 0;

  let rulesImported = 0;
  let autoWatchDisabledNames: string[] = [];
  if (shouldReplaceRules) {
    const { finalRules, autoWatchDisabledNames: disabled } = sanitizeImportedAutoWatchRules(
      cleanRules,
      [],
      false,
    );
    autoWatchDisabledNames = disabled;
    batch(() => {
      _tidyRules.set(finalRules);
      _tidyRulesVersion.update((v) => v + 1);
    });
    persistTidyRules(finalRules);
    rulesImported = finalRules.length;
  } else if (cleanRules.length > 0) {
    const { finalRules, autoWatchDisabledNames: disabled } = sanitizeImportedAutoWatchRules(
      cleanRules,
      _tidyRules(),
      true,
    );
    autoWatchDisabledNames = disabled;
    batch(() => {
      _tidyRules.set(finalRules);
      _tidyRulesVersion.update((v) => v + 1);
    });
    persistTidyRules(finalRules);
    rulesImported = cleanRules.length;
  }
  return {
    collectionsImported,
    rulesImported,
    autoWatchDisabledCount: autoWatchDisabledNames.length,
    autoWatchDisabledNames,
  };
}

export async function openTidyDryRunForFolder(folderPath: string, precomputed?: TidyPlan) {
  if (precomputed) {
    _dryRunDialog.set({
      folderPath,
      plan: precomputed,
      loading: false,
      executing: false,
      error: null,
    });
    return;
  }
  _dryRunDialog.set({
    folderPath,
    plan: null,
    loading: true,
    executing: false,
    error: null,
  });
  try {
    const plan = await planFolderTidy(folderPath);
    if (_dryRunDialog()?.folderPath !== folderPath) return;
    _dryRunDialog.set({
      folderPath,
      plan,
      loading: false,
      executing: false,
      error: null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    _dryRunDialog.set({
      folderPath,
      plan: null,
      loading: false,
      executing: false,
      error: msg,
    });
  }
}

export async function openTidyDryRunForRule(ruleId: string) {
  const rule = getTidyRule(ruleId);
  if (!rule) return;
  _dryRunDialog.set({
    folderPath: rule.targetFolder,
    ruleId,
    plan: null,
    loading: true,
    executing: false,
    error: null,
  });
  try {
    const plan = await planSingleRuleTidy(ruleId);
    if (_dryRunDialog()?.ruleId !== ruleId) return;
    _dryRunDialog.set({
      folderPath: rule.targetFolder,
      ruleId,
      plan,
      loading: false,
      executing: false,
      error: null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    _dryRunDialog.set({
      folderPath: rule.targetFolder,
      ruleId,
      plan: null,
      loading: false,
      executing: false,
      error: msg,
    });
  }
}

export async function commitTidyDryRunDialog(selectedIds: ReadonlySet<string>): Promise<void> {
  const cur = _dryRunDialog();
  if (!cur || !cur.plan || cur.executing) return;
  _dryRunDialog.set({ ...cur, executing: true, error: null });
  try {
    await executeTidyPlan(cur.plan, selectedIds);
    _dryRunDialog.set(null);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    _dryRunDialog.set({ ...cur, executing: false, error: msg });
  }
}
