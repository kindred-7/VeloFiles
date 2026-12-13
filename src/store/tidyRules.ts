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
import { smartCollectionsMaxResults } from "./prefs";
import {
  nextConditionId,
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
  targetFolder: string;
  recursive: boolean;
  maxDepth: number;
  matchMode: SmartMatchMode;
  conditions: SmartCondition[];
  action: TidyAction;
  builtIn?: boolean;
}

export interface TidyRuleDraft {
  name: string;
  enabled: boolean;
  targetFolder: string;
  recursive: boolean;
  maxDepth: number;
  matchMode: SmartMatchMode;
  conditions: SmartCondition[];
  action: TidyAction;
}

export interface TidyPlanItem {
  id: string;
  ruleId: string;
  ruleName: string;
  entry: FileEntry;
  action: TidyAction;
  destDir?: string;
  destPath?: string;
  newName?: string;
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

export interface TidyExecutionResult {
  appliedCount: number;
  movedCount: number;
  renamedCount: number;
  taggedCount: number;
  extractedCount: number;
  trashedCount: number;
  skippedCount: number;
  undoable: boolean;
  errors: string[];
}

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
  const date = entry.modifiedMs > 0 ? new Date(entry.modifiedMs) : new Date();
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const { stem, ext } = splitFileStemAndExt(entry);
  const category = CATEGORY_FOLDER_NAME[entry.kind] ?? "Other";

  return template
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
  const hasExtToken = /\{ext\}|\{filename\}/i.test(rawTemplate);
  const expanded = expandTemplateTokens(rawTemplate, entry);
  let clean = sanitizeSegment(expanded.replace(/[\\/]/g, "_"));
  if (!clean) return entry.name;
  const { ext } = splitFileStemAndExt(entry);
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
  const action = sanitizeAction(obj.action);
  if (!action) return null;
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
    targetFolder: obj.targetFolder.trim(),
    recursive: typeof obj.recursive === "boolean" ? obj.recursive : false,
    maxDepth:
      typeof obj.maxDepth === "number" && Number.isFinite(obj.maxDepth)
        ? Math.max(1, Math.min(8, Math.round(obj.maxDepth)))
        : 1,
    matchMode: obj.matchMode === "any" ? "any" : "all",
    conditions: conditions.map((c) => ({ ...c, id: c.id || nextConditionId() })),
    action,
    builtIn: typeof obj.builtIn === "boolean" ? obj.builtIn : undefined,
  };
}

const _tidyRules = signal<TidyRule[]>(buildDefaultTidyRules());
const _tidyRulesVersion = signal(0);
const _dryRunDialog = signal<TidyDryRunDialogState>(null);
const _ruleDialog = signal<TidyRuleDialogState>(null);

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

export function validateTidyRuleDraft(draft: TidyRuleDraft): string | null {
  if (!draft.name.trim()) return t("tidyRules.errors.nameRequired");
  if (!draft.targetFolder.trim()) return t("tidyRules.errors.folderRequired");
  for (const cond of draft.conditions) {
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
  if (draft.action.kind === "move" && !draft.action.destTemplate.trim()) {
    return t("tidyRules.errors.destRequired");
  }
  if (draft.action.kind === "rename" && !draft.action.nameTemplate.trim()) {
    return t("tidyRules.errors.renameTemplateRequired");
  }
  return null;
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
  const created: TidyRule = {
    id: generateTidyRuleId(draft.name),
    name: draft.name.trim(),
    enabled: draft.enabled,
    targetFolder: draft.targetFolder.trim(),
    recursive: draft.recursive,
    maxDepth: Math.max(1, Math.min(8, Math.round(draft.maxDepth || 1))),
    matchMode: draft.matchMode,
    conditions: draft.conditions.map((c) => ({ ...c })),
    action: { ...draft.action },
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
  const updated: TidyRule = {
    id: existing.id,
    name: trimmedName,
    presetNameKey: keepPresetKey,
    enabled: draft.enabled,
    targetFolder: draft.targetFolder.trim(),
    recursive: draft.recursive,
    maxDepth: Math.max(1, Math.min(8, Math.round(draft.maxDepth || 1))),
    matchMode: draft.matchMode,
    conditions: draft.conditions.map((c) => ({ ...c })),
    action: { ...draft.action },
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

export function toggleTidyRuleEnabled(id: string, enabled: boolean): void {
  const next = _tidyRules().map((r) => (r.id === id ? { ...r, enabled } : r));
  batch(() => {
    _tidyRules.set(next);
    _tidyRulesVersion.update((v) => v + 1);
  });
  persistTidyRules(next);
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

  const needTags = rules.some((r) => r.conditions.some((c) => c.field === "tag"));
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
      conditions: rule.conditions.map(toRustCondition),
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

      const action = rule.action;
      if (action.kind === "move") {
        const destDir = resolveTidyDestDir(action.destTemplate, entry, rule.targetFolder);
        const destPath = joinPath(destDir, entry.name);
        const curParent = FileSystem.parentDir(entry.path) ?? "";
        if (
          normalizePathKey(destPath) === entryKey ||
          normalizePathKey(destDir) === normalizePathKey(curParent)
        ) {
          continue;
        }
        // Never move a directory into itself or its own descendant
        if (
          entry.isDir &&
          (normalizePathKey(destDir) === entryKey ||
            normalizePathKey(destDir).startsWith(`${entryKey}\\`))
        ) {
          continue;
        }
        claimedPaths.add(entryKey);
        ruleMatchedAny = true;
        rawItems.push({
          id: `${rule.id}::${entryKey}`,
          ruleId: rule.id,
          ruleName: ruleDisplay,
          entry,
          action,
          destDir,
          destPath,
        });
      } else if (action.kind === "tag") {
        if (hasTag(entry.path, action.color)) continue;
        claimedPaths.add(entryKey);
        ruleMatchedAny = true;
        rawItems.push({
          id: `${rule.id}::${entryKey}`,
          ruleId: rule.id,
          ruleName: ruleDisplay,
          entry,
          action,
        });
      } else if (action.kind === "rename") {
        const newName = resolveTidyRenameTarget(action.nameTemplate, entry);
        if (!newName || newName === entry.name) continue;
        const parent = FileSystem.parentDir(entry.path) ?? rule.targetFolder;
        const destPath = joinPath(parent, newName);
        claimedPaths.add(entryKey);
        ruleMatchedAny = true;
        rawItems.push({
          id: `${rule.id}::${entryKey}`,
          ruleId: rule.id,
          ruleName: ruleDisplay,
          entry,
          action,
          destDir: parent,
          destPath,
          newName,
        });
      } else if (action.kind === "extract") {
        if (entry.isDir || !FileSystem.isSupportedArchive(entry.path)) continue;
        const parent = FileSystem.parentDir(entry.path) ?? rule.targetFolder;
        const tpl = action.destTemplate.trim() || archiveStemName(entry.name);
        const destDir = resolveTidyDestDir(tpl, entry, parent);
        claimedPaths.add(entryKey);
        ruleMatchedAny = true;
        rawItems.push({
          id: `${rule.id}::${entryKey}`,
          ruleId: rule.id,
          ruleName: ruleDisplay,
          entry,
          action,
          destDir,
          destPath: destDir,
        });
      } else if (action.kind === "trash") {
        claimedPaths.add(entryKey);
        ruleMatchedAny = true;
        rawItems.push({
          id: `${rule.id}::${entryKey}`,
          ruleId: rule.id,
          ruleName: ruleDisplay,
          entry,
          action,
        });
      }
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
    if (!item.destPath || item.action.kind === "extract") continue;
    const k = normalizePathKey(item.destPath);
    plannedDestCounts.set(k, (plannedDestCounts.get(k) ?? 0) + 1);
  }

  const items: TidyPlanItem[] = rawItems.map((item) => {
    const key = item.destPath ? normalizePathKey(item.destPath) : "";
    const diskConflict = key.length > 0 && existingKeys.has(key);
    const batchConflict =
      key.length > 0 && item.action.kind !== "extract" && (plannedDestCounts.get(key) ?? 0) > 1;
    const conflict = diskConflict || batchConflict;
    const willSkip =
      conflict && item.action.kind === "move" && item.action.conflictPolicy === "skip";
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
): Promise<TidyExecutionResult> {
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
      undoable: false,
      errors: [],
    };
  }

  beginBackgroundTask();
  const movedPairs: TransferPair[] = [];
  const tagOps: TidyTagUndoOp[] = [];
  const createdDirs = new Set<string>();
  const errors: string[] = [];
  const trashQueue: string[] = [];
  let movedCount = 0;
  let renamedCount = 0;
  let taggedCount = 0;
  let extractedCount = 0;
  let trashedCount = 0;
  let skippedCount = plan.items.length - targets.length;

  try {
    for (const item of targets) {
      try {
        if (item.action.kind === "move" && item.destDir) {
          await ensureDirTracked(item.destDir, createdDirs);
          const pair = FileSystem.transferEntryWithPolicy(
            item.entry.path,
            item.destDir,
            "move",
            item.action.conflictPolicy,
          );
          if (pair) {
            movedPairs.push(pair);
            movedCount += 1;
          } else {
            skippedCount += 1;
          }
        } else if (item.action.kind === "rename" && item.newName) {
          const finalPath = FileSystem.renameEntry(item.entry.path, item.newName);
          movedPairs.push({ from: item.entry.path, to: finalPath });
          renamedCount += 1;
        } else if (item.action.kind === "tag") {
          const added = addTagToPaths([item.entry.path], item.action.color);
          if (added > 0) {
            tagOps.push({ path: item.entry.path, color: item.action.color, added: true });
            taggedCount += 1;
          } else {
            skippedCount += 1;
          }
        } else if (item.action.kind === "extract" && item.destDir) {
          await ensureDirTracked(item.destDir, createdDirs);
          await FileSystem.extractArchive(item.entry.path, item.destDir, false);
          extractedCount += 1;
          if (item.action.trashArchiveAfter) {
            trashQueue.push(item.entry.path);
          }
        } else if (item.action.kind === "trash") {
          trashQueue.push(item.entry.path);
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

  if (movedPairs.length > 0) {
    migrateMovedTags(movedPairs);
    invalidateFolderSizesForPaths(movedPairs.flatMap((p) => [p.from, p.to]));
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

  if (errors.length > 0 && appliedCount === 0) {
    showNotice(t("tidyRules.execFailed", { error: errors[0] }), true);
  } else if (errors.length > 0) {
    showNotice(
      t("tidyRules.execPartial", { count: appliedCount, failed: errors.length }),
      false,
      undefined,
      { tone: "warning" },
    );
  } else if (appliedCount > 0) {
    showNotice(
      undoable
        ? t("tidyRules.execSuccessUndoable", { count: appliedCount })
        : t("tidyRules.execSuccess", { count: appliedCount }),
      false,
      undefined,
      { tone: "success" },
    );
  }

  return {
    appliedCount,
    movedCount,
    renamedCount,
    taggedCount,
    extractedCount,
    trashedCount,
    skippedCount,
    undoable,
    errors,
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
