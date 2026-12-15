// Visual rule editor dialog for creating and editing Folder Auto-Tidy rules.
import type { InputRef } from "nsh";
import { effect, Scroll, signal, View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import {
  FileSystem,
  type ConflictPolicy,
  type FileEntry,
  type SmartConditionField,
  type SmartConditionOp,
  type SmartMatchMode,
} from "explorer-fs";
import { OsShell } from "os-shell";
import { folderTitleFromPath } from "../format";
import { t } from "../i18n";
import {
  addSmartQuickFolder,
  addTidyDestQuickFolder,
  cancelDeleteTidyRule,
  closeTidyRuleDialog,
  createDefaultCondition,
  createTidyRule,
  defaultOpForField,
  deleteTidyRule,
  getTidyRule,
  getTidyRuleActions,
  normalizePathKey,
  normalizeSmartCategory,
  pendingDeleteTidyRule,
  removeSmartQuickFolder,
  removeTidyDestQuickFolder,
  resolveTidyDestDir,
  resolveTidyRenameTarget,
  smartQuickFolders,
  sortConditionsSelectedFirst,
  TAG_COLORS,
  tagDef,
  tidyAutoWatchEnabled,
  tidyDestQuickFolders,
  tidyRuleDialog,
  tidyRuleDisplayName,
  updateTidyRule,
  validateTidyRuleDraft,
  type SmartCondition,
  type TagColor,
  type TidyAction,
  type TidyActionKind,
  type TidyRuleDraft,
} from "../store";
import {
  Badge,
  Button,
  Dialog,
  Field,
  Icon,
  IconButton,
  Input,
  Menu,
  MenuItem,
  MOTION_CLASSES,
  Text,
  TooltipBubble,
  TruncatedText,
} from "../ui";

const FIELD_OPTIONS: readonly SmartConditionField[] = [
  "name",
  "extension",
  "category",
  "size",
  "modified",
  "entryType",
  "tag",
];

const OPS_BY_FIELD: Record<SmartConditionField, readonly SmartConditionOp[]> = {
  name: ["contains", "notContains", "startsWith", "endsWith", "equals", "glob", "regex"],
  extension: ["in", "notIn"],
  category: ["is", "isNot"],
  size: ["gte", "gt", "lte", "lt"],
  modified: ["withinDays", "olderThanDays"],
  entryType: ["is", "isNot"],
  tag: ["hasAny", "hasColor", "untagged"],
};

const CATEGORY_OPTIONS = [
  "image",
  "video",
  "audio",
  "document",
  "archive",
  "code",
  "executable",
  "folder",
  "file",
] as const;

const ACTION_KINDS: readonly TidyActionKind[] = ["move", "tag", "rename", "extract", "trash"];
const CONFLICT_POLICIES: readonly ConflictPolicy[] = ["keepBoth", "skip", "overwrite"];

type MoveSubfolderMode = "none" | "custom" | "date" | "ext";
type MoveDateSource = "now" | "modified";
type MoveDateFormat = "ym" | "ymd";

const MOVE_SUBFOLDER_OPTIONS = [
  { id: "none", labelKey: "tidyRules.editor.subModeNone", requireBase: true },
  { id: "custom", labelKey: "tidyRules.editor.subModeCustom", requireBase: false },
  { id: "date", labelKey: "tidyRules.editor.subModeDate", requireBase: false },
  { id: "ext", labelKey: "tidyRules.editor.tplExt", requireBase: false },
] as const;

const DYNAMIC_SUBFOLDER_SUFFIXES: readonly {
  mode: MoveSubfolderMode;
  token: string;
  dateSource?: MoveDateSource;
  dateFormat?: MoveDateFormat;
}[] = [
  { mode: "date", token: "{nowYear}-{nowMonth}-{nowDay}", dateSource: "now", dateFormat: "ymd" },
  { mode: "date", token: "{nowYear}-{nowMonth}", dateSource: "now", dateFormat: "ym" },
  { mode: "date", token: "{year}-{month}-{day}", dateSource: "modified", dateFormat: "ymd" },
  { mode: "date", token: "{year}-{month}", dateSource: "modified", dateFormat: "ym" },
  { mode: "ext", token: "{ext}" },
];

function isAbsoluteDestPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function parseMoveDestTemplate(raw: string): {
  baseDir: string;
  subMode: MoveSubfolderMode;
  dateSource: MoveDateSource;
  dateFormat: MoveDateFormat;
  customSubfolder: string;
} {
  const s = raw.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  if (!s) {
    return {
      baseDir: "",
      subMode: "custom",
      dateSource: "now",
      dateFormat: "ym",
      customSubfolder: "",
    };
  }
  for (const spec of DYNAMIC_SUBFOLDER_SUFFIXES) {
    const dateSource = spec.dateSource ?? "now";
    const dateFormat = spec.dateFormat ?? "ym";
    if (s === spec.token) {
      return { baseDir: "", subMode: spec.mode, dateSource, dateFormat, customSubfolder: "" };
    }
    const suffix = `\\${spec.token}`;
    if (s.endsWith(suffix)) {
      const prefix = s.slice(0, -suffix.length);
      if (isAbsoluteDestPath(prefix)) {
        return {
          baseDir: prefix,
          subMode: spec.mode,
          dateSource,
          dateFormat,
          customSubfolder: "",
        };
      }
      return {
        baseDir: "",
        subMode: "custom",
        dateSource: "now",
        dateFormat: "ym",
        customSubfolder: s,
      };
    }
  }
  if (isAbsoluteDestPath(s)) {
    return {
      baseDir: s,
      subMode: "none",
      dateSource: "now",
      dateFormat: "ym",
      customSubfolder: "",
    };
  }
  return {
    baseDir: "",
    subMode: "custom",
    dateSource: "now",
    dateFormat: "ym",
    customSubfolder: s,
  };
}

function composeMoveDestTemplate(
  baseDir: string,
  subMode: MoveSubfolderMode,
  dateSource: MoveDateSource,
  dateFormat: MoveDateFormat,
  customSubfolder: string,
): string {
  const base = baseDir.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  let sub = "";
  switch (subMode) {
    case "none":
      sub = "";
      break;
    case "date":
      if (dateSource === "now") {
        sub = dateFormat === "ymd" ? "{nowYear}-{nowMonth}-{nowDay}" : "{nowYear}-{nowMonth}";
      } else {
        sub = dateFormat === "ymd" ? "{year}-{month}-{day}" : "{year}-{month}";
      }
      break;
    case "ext":
      sub = "{ext}";
      break;
    case "custom":
      sub = customSubfolder.trim().replace(/\//g, "\\").replace(/^\\+|\\+$/g, "");
      break;
  }
  if (base && sub) return `${base}\\${sub}`;
  if (base) return base;
  return sub;
}
const RENAME_TEMPLATE_PRESETS = [
  { tpl: "{year}-{month}_{name}", labelKey: "tidyRules.editor.tplRenameYearMonth" },
  { tpl: "{year}-{month}-{day}_{name}", labelKey: "tidyRules.editor.tplRenameDate" },
  { tpl: "{category}_{name}", labelKey: "tidyRules.editor.tplRenameCategory" },
] as const;
const EXTRACT_TEMPLATE_PRESETS = [
  { tpl: "{name}", labelKey: "tidyRules.editor.tplExtractSameName" },
  { tpl: "{category}\\{name}", labelKey: "tidyRules.editor.tplExtractCategory" },
] as const;
const DEPTH_CHOICES = [1, 2, 3, 4] as const;

function sampleDocumentEntry(): FileEntry {
  return {
    name: "invoice.pdf",
    path: "C:\\Downloads\\invoice.pdf",
    isDir: false,
    isHidden: false,
    size: 2048,
    modifiedMs: Date.now() - 45 * 86_400_000,
    extension: "pdf",
    kind: "document",
  };
}

function sampleArchiveEntry(): FileEntry {
  return {
    name: "report.zip",
    path: "C:\\Downloads\\report.zip",
    isDir: false,
    isHidden: false,
    size: 4096,
    modifiedMs: Date.now(),
    extension: "zip",
    kind: "archive",
  };
}

function formatPreviewDest(resolvedDir: string, baseFolder: string, fileName?: string): string {
  const normDir = resolvedDir.replace(/\//g, "\\").replace(/\\+$/, "");
  const normBase = baseFolder.replace(/\//g, "\\").replace(/\\+$/, "");
  const baseLabel = normBase ? folderTitleFromPath(normBase) : "Folder";
  let displayDir = normDir;
  if (normBase && normalizePathKey(normDir) === normalizePathKey(normBase)) {
    displayDir = baseLabel;
  } else if (normBase && normalizePathKey(normDir).startsWith(`${normalizePathKey(normBase)}\\`)) {
    displayDir = `${baseLabel}\\${normDir.slice(normBase.length + 1)}`;
  }
  return fileName ? `${displayDir}\\${fileName}` : `${displayDir}\\`;
}

type SizeUnit = "KB" | "MB" | "GB";
const SIZE_UNIT_MULTIPLIER: Record<SizeUnit, number> = {
  KB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
};

function decomposeBytes(bytes: number): { amount: string; unit: SizeUnit } {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe >= SIZE_UNIT_MULTIPLIER.GB && safe % SIZE_UNIT_MULTIPLIER.GB === 0) {
    return { amount: String(safe / SIZE_UNIT_MULTIPLIER.GB), unit: "GB" };
  }
  if (safe >= SIZE_UNIT_MULTIPLIER.MB && safe % SIZE_UNIT_MULTIPLIER.MB === 0) {
    return { amount: String(safe / SIZE_UNIT_MULTIPLIER.MB), unit: "MB" };
  }
  if (safe >= SIZE_UNIT_MULTIPLIER.KB && safe % SIZE_UNIT_MULTIPLIER.KB === 0) {
    return { amount: String(safe / SIZE_UNIT_MULTIPLIER.KB), unit: "KB" };
  }
  if (safe >= SIZE_UNIT_MULTIPLIER.MB) {
    return { amount: (safe / SIZE_UNIT_MULTIPLIER.MB).toFixed(1), unit: "MB" };
  }
  return { amount: String(Math.max(1, Math.round(safe / SIZE_UNIT_MULTIPLIER.KB))), unit: "KB" };
}

const MAX_ACTION_STEPS = 5;
const ACTION_ROW_PITCH = 42; // h-9 (36px) + gap-1.5 (6px)

let actionStepSeq = 0;
function nextActionStepId(): string {
  actionStepSeq += 1;
  return `step-${Date.now().toString(36)}-${actionStepSeq}`;
}

interface ActionStepDraft {
  id: string;
  kind: TidyActionKind;
  moveBaseDir: string;
  moveSubMode: MoveSubfolderMode;
  moveDateSource: MoveDateSource;
  moveDateFormat: MoveDateFormat;
  moveCustomSubfolder: string;
  conflictPolicy: ConflictPolicy;
  tagColor: TagColor;
  renameTemplate: string;
  extractDestTemplate: string;
  trashArchiveAfter: boolean;
}

function createDefaultActionStep(kind: TidyActionKind = "move"): ActionStepDraft {
  return {
    id: nextActionStepId(),
    kind,
    moveBaseDir: "",
    moveSubMode: "custom",
    moveDateSource: "now",
    moveDateFormat: "ym",
    moveCustomSubfolder: "",
    conflictPolicy: "keepBoth",
    tagColor: "blue",
    renameTemplate: "{year}-{month}_{name}",
    extractDestTemplate: "{name}",
    trashArchiveAfter: false,
  };
}

function actionToStepDraft(act: TidyAction): ActionStepDraft {
  const base = createDefaultActionStep(act.kind);
  if (act.kind === "move") {
    const parsed = parseMoveDestTemplate(act.destTemplate);
    return {
      ...base,
      moveBaseDir: parsed.baseDir,
      moveSubMode: parsed.subMode,
      moveDateSource: parsed.dateSource,
      moveDateFormat: parsed.dateFormat,
      moveCustomSubfolder: parsed.customSubfolder,
      conflictPolicy: act.conflictPolicy,
    };
  }
  if (act.kind === "tag") {
    return { ...base, tagColor: act.color };
  }
  if (act.kind === "rename") {
    return { ...base, renameTemplate: act.nameTemplate };
  }
  if (act.kind === "extract") {
    return {
      ...base,
      extractDestTemplate: act.destTemplate,
      trashArchiveAfter: act.trashArchiveAfter,
    };
  }
  return base;
}

function stepDraftToAction(step: ActionStepDraft): TidyAction {
  switch (step.kind) {
    case "move":
      return {
        kind: "move",
        destTemplate: composeMoveDestTemplate(
          step.moveBaseDir,
          step.moveSubMode,
          step.moveDateSource,
          step.moveDateFormat,
          step.moveCustomSubfolder,
        ),
        conflictPolicy: step.conflictPolicy,
      };
    case "tag":
      return { kind: "tag", color: step.tagColor };
    case "rename":
      return { kind: "rename", nameTemplate: step.renameTemplate.trim() };
    case "extract":
      return {
        kind: "extract",
        destTemplate: step.extractDestTemplate.trim() || "{name}",
        trashArchiveAfter: step.trashArchiveAfter,
      };
    case "trash":
      return { kind: "trash" };
  }
}

function moveHintKeyForStep(step: ActionStepDraft): string {
  if (step.moveSubMode === "date") {
    if (step.moveDateSource === "now") {
      return step.moveDateFormat === "ymd"
        ? t("tidyRules.editor.subModeHint.dateNowYmd")
        : t("tidyRules.editor.subModeHint.dateNowYm");
    }
    return step.moveDateFormat === "ymd"
      ? t("tidyRules.editor.subModeHint.dateModYmd")
      : t("tidyRules.editor.subModeHint.dateModYm");
  }
  return t(`tidyRules.editor.subModeHint.${step.moveSubMode}`);
}

function formatActionStepSummary(step: ActionStepDraft): string {
  switch (step.kind) {
    case "move": {
      const baseLabel = step.moveBaseDir.trim()
        ? step.moveBaseDir.trim()
        : t("tidyRules.editor.currentFolderShort");
      let subLabel = "";
      if (step.moveSubMode === "custom") {
        subLabel = step.moveCustomSubfolder.trim() || t("tidyRules.editor.unsetSubfolder");
      } else if (step.moveSubMode === "date") {
        const src = t(
          step.moveDateSource === "now"
            ? "tidyRules.editor.dateSourceNow"
            : "tidyRules.editor.dateSourceModified",
        );
        const fmt = t(
          step.moveDateFormat === "ymd"
            ? "tidyRules.editor.dateFormatYmd"
            : "tidyRules.editor.dateFormatYm",
        );
        subLabel = `${src} ${fmt}`;
      } else if (step.moveSubMode === "ext") {
        subLabel = t("tidyRules.editor.tplExt");
      }
      return subLabel ? `${baseLabel} · ${subLabel}` : baseLabel;
    }
    case "tag":
      return t("tidyRules.actionSummary.tag", { color: t(`tags.${step.tagColor}`) });
    case "rename":
      return step.renameTemplate.trim() || t("tidyRules.editor.unsetTemplate");
    case "extract": {
      const rawDest = step.extractDestTemplate.trim() || "{name}";
      const destLabel =
        rawDest === "{name}"
          ? t("tidyRules.editor.tplExtractSameName")
          : rawDest === "{category}\\{name}"
            ? t("tidyRules.editor.tplExtractCategory")
            : rawDest;
      return step.trashArchiveAfter
        ? `${destLabel} · ${t("tidyRules.editor.extractTrashShort")}`
        : destLabel;
    }
    case "trash":
      return t("tidyRules.actionSummary.trash");
  }
}

function validateActionStepDraft(step: ActionStepDraft): string | null {
  const act = stepDraftToAction(step);
  if (act.kind === "move" && !act.destTemplate.trim()) {
    return t("tidyRules.errors.destRequired");
  }
  if (act.kind === "rename" && !act.nameTemplate.trim()) {
    return t("tidyRules.errors.renameTemplateRequired");
  }
  return null;
}

type StepEditorModalState = {
  mode: "add" | "edit";
  stepIndex: number;
  draft: ActionStepDraft;
  error: string | null;
} | null;

export function TidyRuleDialog() {
  const name = signal("");
  const enabled = signal(true);
  const autoWatch = signal(false);
  const targetFolder = signal("");
  const recursive = signal(false);
  const maxDepth = signal(2);
  const matchMode = signal<SmartMatchMode>("all");
  const selectConditions = signal(false);
  const conditions = signal<SmartCondition[]>([]);
  const actionSteps = signal<ActionStepDraft[]>([createDefaultActionStep("move")]);
  const stepEditor = signal<StepEditorModalState>(null);
  const draggingStepId = signal<string | null>(null);
  const draggingStepOffsetY = signal(0);
  const error = signal<string | null>(null);
  const pickingFolder = signal(false);
  let nameInput: InputRef | undefined;

  const quickFolders = () => {
    const allowed = new Set(["downloads", "desktop", "documents"]);
    return FileSystem.quickAccess().filter((item) => allowed.has(item.id));
  };

  const customQuickFolders = () => {
    const builtinKeys = new Set(quickFolders().map((q) => normalizePathKey(q.path)));
    return smartQuickFolders()
      .filter((p) => !builtinKeys.has(normalizePathKey(p)))
      .map((path) => ({ path, label: folderTitleFromPath(path) || path }));
  };

  const customDestQuickFolders = () =>
    tidyDestQuickFolders().map((path) => ({ path, label: folderTitleFromPath(path) || path }));

  const pickCustomQuickFolder = async () => {
    if (pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const picked = await OsShell.pickFolder(
        targetFolder().trim() || FileSystem.homeDir(),
        t("smartCollections.editor.pickQuickFolderTitle"),
      );
      if (picked) {
        addSmartQuickFolder(picked);
        targetFolder.set(picked);
        if (error()) error.set(null);
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      pickingFolder.set(false);
    }
  };

  effect(() => {
    const dlg = tidyRuleDialog();
    error.set(null);
    stepEditor.set(null);
    draggingStepId.set(null);
    draggingStepOffsetY.set(0);
    pickingFolder.set(false);
    if (!dlg) return;

    if (dlg.mode === "edit") {
      const existing = getTidyRule(dlg.ruleId);
      if (!existing) {
        closeTidyRuleDialog();
        return;
      }
      name.set(tidyRuleDisplayName(existing));
      enabled.set(existing.enabled);
      autoWatch.set(Boolean(existing.autoWatch));
      targetFolder.set(existing.targetFolder);
      recursive.set(existing.recursive);
      maxDepth.set(existing.maxDepth);
      matchMode.set(existing.matchMode);
      selectConditions.set(Boolean(existing.selectConditions));
      const loaded =
        existing.conditions.length > 0
          ? existing.conditions.map((c) => ({ ...c }))
          : [createDefaultCondition("extension")];
      conditions.set(existing.selectConditions ? sortConditionsSelectedFirst(loaded) : loaded);
      actionSteps.set(getTidyRuleActions(existing).map(actionToStepDraft));
    } else {
      const defaultDir =
        dlg.initialFolder ??
        FileSystem.quickAccess().find((q) => q.id === "downloads")?.path ??
        FileSystem.homeDir();
      name.set("");
      enabled.set(true);
      autoWatch.set(false);
      targetFolder.set(defaultDir);
      recursive.set(false);
      maxDepth.set(2);
      matchMode.set("all");
      selectConditions.set(false);
      conditions.set([createDefaultCondition("extension")]);
      actionSteps.set([createDefaultActionStep("move")]);
    }
    setTimeout(() => nameInput?.focus(), 0);
  });

  const isEdit = () => tidyRuleDialog()?.mode === "edit";

  const pickTargetFolder = async () => {
    if (pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const picked = await OsShell.pickFolder(
        targetFolder().trim() || FileSystem.homeDir(),
        t("tidyRules.editor.pickFolderTitle"),
      );
      if (picked) {
        targetFolder.set(picked);
        if (error()) error.set(null);
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      pickingFolder.set(false);
    }
  };

  const openAddActionStepModal = () => {
    const cur = actionSteps();
    if (cur.length >= MAX_ACTION_STEPS) return;
    if (cur[cur.length - 1]?.kind === "trash") return;
    const used = new Set(cur.map((s) => s.kind));
    const nextKind: TidyActionKind = !used.has("tag")
      ? "tag"
      : !used.has("move")
        ? "move"
        : !used.has("rename")
          ? "rename"
          : "tag";
    stepEditor.set({
      mode: "add",
      stepIndex: cur.length,
      draft: createDefaultActionStep(nextKind),
      error: null,
    });
  };

  const openEditActionStepModal = (index: number) => {
    const target = actionSteps()[index];
    if (!target) return;
    stepEditor.set({
      mode: "edit",
      stepIndex: index,
      draft: { ...target },
      error: null,
    });
  };

  const closeStepEditorModal = () => {
    stepEditor.set(null);
  };

  const patchEditingStep = (patch: Partial<ActionStepDraft>) => {
    stepEditor.update((cur) => {
      if (!cur) return cur;
      return { ...cur, draft: { ...cur.draft, ...patch }, error: null };
    });
  };

  const updateEditingStepMoveBaseDir = (val: string) => {
    stepEditor.update((cur) => {
      if (!cur) return cur;
      const nextMode =
        !val.trim() && cur.draft.moveSubMode === "none" ? "custom" : cur.draft.moveSubMode;
      return {
        ...cur,
        draft: { ...cur.draft, moveBaseDir: val, moveSubMode: nextMode },
        error: null,
      };
    });
  };

  const commitStepEditorModal = () => {
    const cur = stepEditor();
    if (!cur) return;
    const err = validateActionStepDraft(cur.draft);
    if (err) {
      stepEditor.set({ ...cur, error: err });
      return;
    }
    if (cur.draft.kind === "move") {
      const otherHasMove = actionSteps().some(
        (s, idx) => s.kind === "move" && (cur.mode === "add" || idx !== cur.stepIndex),
      );
      if (otherHasMove) {
        stepEditor.set({ ...cur, error: t("tidyRules.errors.multipleMoveSteps") });
        return;
      }
    }
    if (cur.mode === "add") {
      actionSteps.update((list) => [...list, { ...cur.draft }]);
    } else {
      actionSteps.update((list) =>
        list.map((s, idx) => (idx === cur.stepIndex ? { ...cur.draft } : s)),
      );
    }
    stepEditor.set(null);
    if (error()) error.set(null);
  };

  const removeActionStep = (id: string) => {
    actionSteps.update((list) => (list.length <= 1 ? list : list.filter((s) => s.id !== id)));
    if (error()) error.set(null);
  };

  const reorderActionStep = (stepId: string, targetIndex: number) => {
    actionSteps.update((list) => {
      const from = list.findIndex((s) => s.id === stepId);
      if (from < 0) return list;
      const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
      if (from === clamped) return list;
      const copy = [...list];
      const [moved] = copy.splice(from, 1);
      copy.splice(clamped, 0, moved);
      return copy;
    });
    if (error()) error.set(null);
  };

  const moveActionStep = (index: number, delta: -1 | 1) => {
    const target = actionSteps()[index];
    if (!target) return;
    reorderActionStep(target.id, index + delta);
  };

  const pickDestFolderForEditingStep = async () => {
    const cur = stepEditor();
    if (!cur || pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const picked = await OsShell.pickFolder(
        cur.draft.moveBaseDir.trim() || targetFolder().trim() || FileSystem.homeDir(),
        t("tidyRules.editor.pickDestFolderTitle"),
      );
      if (picked) {
        updateEditingStepMoveBaseDir(picked);
      }
    } catch (err) {
      stepEditor.update((s) =>
        s ? { ...s, error: err instanceof Error ? err.message : String(err) } : s,
      );
    } finally {
      pickingFolder.set(false);
    }
  };

  const pickCustomDestQuickFolderForEditingStep = async () => {
    const cur = stepEditor();
    if (!cur || pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const picked = await OsShell.pickFolder(
        cur.draft.moveBaseDir.trim() || targetFolder().trim() || FileSystem.homeDir(),
        t("smartCollections.editor.pickQuickFolderTitle"),
      );
      if (picked) {
        addTidyDestQuickFolder(picked);
        updateEditingStepMoveBaseDir(picked);
      }
    } catch (err) {
      stepEditor.update((s) =>
        s ? { ...s, error: err instanceof Error ? err.message : String(err) } : s,
      );
    } finally {
      pickingFolder.set(false);
    }
  };

  const previewPipelineSteps = (steps: readonly ActionStepDraft[]) => {
    const hasExtract = steps.some((s) => s.kind === "extract");
    const initial = hasExtract ? sampleArchiveEntry() : sampleDocumentEntry();
    const base = targetFolder().trim() || FileSystem.homeDir();
    let curEntry: FileEntry = initial;
    let curDir = base;
    let curName = initial.name;
    const segments: string[] = [initial.name];

    for (const step of steps) {
      const act = stepDraftToAction(step);
      if (act.kind === "move") {
        const destDir = act.destTemplate
          ? resolveTidyDestDir(act.destTemplate, curEntry, base)
          : base;
        curDir = destDir;
        curEntry = { ...curEntry, path: `${destDir}\\${curName}` };
        segments.push(formatPreviewDest(curDir, base, curName));
      } else if (act.kind === "rename") {
        const renamed = resolveTidyRenameTarget(act.nameTemplate || "{name}", curEntry);
        if (renamed) {
          curName = renamed;
          curEntry = { ...curEntry, name: curName, path: `${curDir}\\${curName}` };
          segments.push(
            segments.length > 1 ? formatPreviewDest(curDir, base, curName) : curName,
          );
        }
      } else if (act.kind === "tag") {
        segments.push(`+${t(`tags.${act.color}`)}`);
      } else if (act.kind === "extract") {
        const extractedDir = resolveTidyDestDir(act.destTemplate || "{name}", curEntry, curDir);
        segments.push(
          t("tidyRules.editor.previewExtractTo", {
            dest: formatPreviewDest(extractedDir, base),
          }),
        );
        if (act.trashArchiveAfter) {
          segments.push(t("tidyRules.editor.previewTrashSource"));
          break;
        }
      } else if (act.kind === "trash") {
        segments.push(t("common.recycleBin"));
        break;
      }
    }

    return segments.join(" → ");
  };

  const pipelinePreviewText = () => previewPipelineSteps(actionSteps());

  const editingStepPreviewText = () => {
    const cur = stepEditor();
    if (!cur) return "";
    return previewPipelineSteps([cur.draft]);
  };

  const updateCondition = (id: string, patch: Partial<SmartCondition>) => {
    conditions.update((list) => list.map((c) => (c.id === id ? { ...c, ...patch } : c)));
    if (error()) error.set(null);
  };

  const changeConditionField = (id: string, nextField: SmartConditionField) => {
    const fresh = createDefaultCondition(nextField);
    updateCondition(id, {
      field: nextField,
      op: defaultOpForField(nextField),
      value: fresh.value,
      numberValue: fresh.numberValue,
      caseSensitive: fresh.caseSensitive,
    });
  };

  const removeCondition = (id: string) => {
    conditions.update((list) => list.filter((c) => c.id !== id));
    if (error()) error.set(null);
  };

  const addCondition = () => {
    const fresh: SmartCondition = { ...createDefaultCondition("name"), enabled: true };
    conditions.update((list) =>
      selectConditions() ? sortConditionsSelectedFirst([...list, fresh]) : [...list, fresh],
    );
  };

  const toggleSelectConditions = () => {
    const next = !selectConditions();
    selectConditions.set(next);
    if (next) {
      conditions.update(sortConditionsSelectedFirst);
    }
    if (error()) error.set(null);
  };

  const toggleConditionSelected = (id: string) => {
    conditions.update((list) => {
      const toggled = list.map((c) =>
        c.id === id ? { ...c, enabled: c.enabled === false ? true : false } : c,
      );
      return sortConditionsSelectedFirst(toggled);
    });
    if (error()) error.set(null);
  };

  const selectedConditionCount = () =>
    conditions().filter((c) => c.enabled !== false).length;

  const handleSave = () => {
    const dlg = tidyRuleDialog();
    if (!dlg) return;
    const actions = actionSteps().map(stepDraftToAction);
    const draft: TidyRuleDraft = {
      name: name(),
      enabled: enabled(),
      autoWatch: autoWatch(),
      targetFolder: targetFolder(),
      recursive: recursive(),
      maxDepth: maxDepth(),
      matchMode: matchMode(),
      selectConditions: selectConditions(),
      conditions: conditions(),
      action: actions[0],
      actions,
    };
    const validationErr = validateTidyRuleDraft(
      draft,
      dlg.mode === "edit" ? dlg.ruleId : undefined,
    );
    if (validationErr) {
      error.set(validationErr);
      return;
    }
    if (dlg.mode === "edit") {
      updateTidyRule(dlg.ruleId, draft);
    } else {
      createTidyRule(draft);
    }
    closeTidyRuleDialog();
  };

  const confirmDeleteRule = () => {
    const rule = pendingDeleteTidyRule();
    if (!rule) return;
    cancelDeleteTidyRule();
    deleteTidyRule(rule.id);
  };

  return (
    <>
    <Dialog
      open={Boolean(tidyRuleDialog())}
      onOpenChange={(open) => {
        if (!open) closeTidyRuleDialog();
      }}
      title={
        isEdit() ? t("tidyRules.editor.editTitle") : t("tidyRules.editor.createTitle")
      }
      description={t("tidyRules.editor.description")}
      class="w-[660px]"
      testID="tidy-rule-dialog"
      footer={
        <>
          <Button
            label={t("common.cancel")}
            variant="ghost"
            size="sm"
            onPress={closeTidyRuleDialog}
          />
          <Button
            testID="tidy-rule-save-btn"
            label={isEdit() ? t("common.save") : t("common.create")}
            variant="primary"
            size="sm"
            onPress={handleSave}
          />
        </>
      }
    >
      <Scroll class="max-h-[480px]" contentClass="gap-4 pr-1">
        {/* 1. Name & Enabled */}
        <View class="flex-row items-end gap-3">
          <View class="flex-1 min-w-0">
            <Field
              label={t("tidyRules.editor.nameLabel")}
              ref={(r) => {
                nameInput = r;
              }}
              testID="tidy-rule-name-input"
              value={name()}
              onChange={(val) => {
                name.set(val);
                if (error()) error.set(null);
              }}
              onSubmit={handleSave}
              placeholder={t("tidyRules.editor.namePlaceholder")}
            />
          </View>
          <View class="h-8 flex-row items-center gap-2 pb-1">
            <Switch
              checked={enabled()}
              onChange={({ checked }) => enabled.set(checked)}
              accessibilityLabel={t("tidyRules.editor.enabledLabel")}
              trackClass="w-9 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-3.5 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4"
            />
            <Text class="text-xs text-foreground">{t("tidyRules.editor.enabledLabel")}</Text>
          </View>
        </View>

        {/* 2. Target Folder */}
        <View class="gap-2 rounded-lg border border-border bg-background/50 p-3">
          <Text class="text-xs font-semibold text-foreground">
            {t("tidyRules.editor.targetFolderTitle")}
          </Text>
          <View class="flex-row items-center gap-2">
            <Input
              testID="tidy-rule-folder-input"
              value={targetFolder()}
              onChange={(val) => {
                targetFolder.set(val);
                if (error()) error.set(null);
              }}
              placeholder="C:\Users\...\Downloads"
              accessibilityLabel={t("tidyRules.editor.targetFolderTitle")}
              class="h-8 flex-1 text-xs"
            />
            <Button
              label={t("tidyRules.editor.browse")}
              icon="folder-open"
              variant="outline"
              size="xs"
              disabled={pickingFolder()}
              onPress={() => void pickTargetFolder()}
            />
          </View>
          <View class="gap-1.5">
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-[11px] text-muted-foreground">
                {t("smartCollections.editor.quickAdd")}:
              </Text>
              <Each of={quickFolders()} key={(q) => q.id}>
                {(q) => (
                  <BaseButton
                    accessibilityLabel={q().label}
                    onPress={() => targetFolder.set(q().path)}
                    class={`h-6 flex-row items-center gap-1 rounded-full border border-border bg-card px-2 hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Text class="text-[11px] text-foreground">{q().label}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-[11px] text-muted-foreground">
                {t("smartCollections.editor.savedQuickAdd")}:
              </Text>
              <Each of={customQuickFolders()} key={(q) => q.path}>
                {(q) => (
                  <View class="h-6 flex-row items-center rounded-full border border-border bg-card pl-2 pr-1">
                    <BaseButton
                      tooltip={<TooltipBubble label={q().path} />}
                      accessibilityLabel={q().label}
                      onPress={() => targetFolder.set(q().path)}
                      class={`h-full flex-row items-center gap-1 pr-1 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Text class="max-w-[120px] truncate text-[11px] text-foreground">
                        {q().label}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      tooltip={
                        <TooltipBubble
                          label={t("smartCollections.editor.removeQuickFolder", { name: q().label })}
                        />
                      }
                      accessibilityLabel={t("smartCollections.editor.removeQuickFolder", {
                        name: q().label,
                      })}
                      onPress={() => removeSmartQuickFolder(q().path)}
                      class={`size-4 items-center justify-center rounded-full hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Icon name="x" size={9} tone="muted" />
                    </BaseButton>
                  </View>
                )}
              </Each>
              <BaseButton
                testID="tidy-quick-add-custom-btn"
                disabled={pickingFolder()}
                accessibilityLabel={t("smartCollections.editor.pickQuickFolderTitle")}
                onPress={() => void pickCustomQuickFolder()}
                class={`h-6 flex-row items-center gap-1 rounded-full border border-dashed border-border bg-transparent px-2 hover:border-primary/60 hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
              >
                <Icon name="folder-plus" size={10} tone="muted" />
                <Text class="text-[11px] text-muted-foreground">
                  {t("smartCollections.editor.addQuickFolder")}
                </Text>
              </BaseButton>
            </View>
          </View>
          <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
            <View class="flex-row items-center gap-2">
              <Switch
                checked={recursive()}
                onChange={({ checked }) => recursive.set(checked)}
                accessibilityLabel={t("smartCollections.editor.includeSubfolders")}
                trackClass="w-9 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-3.5 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4"
              />
              <Text class="text-xs text-foreground">
                {t("smartCollections.editor.includeSubfolders")}
              </Text>
            </View>
            <If when={recursive()}>
              <View class="flex-row items-center gap-1">
                <Text class="text-[11px] text-muted-foreground">
                  {t("smartCollections.editor.maxDepth")}:
                </Text>
                <Each of={DEPTH_CHOICES} key={(d) => d}>
                  {(d) => (
                    <BaseButton
                      selected={maxDepth() === d()}
                      accessibilityLabel={String(d())}
                      onPress={() => maxDepth.set(d())}
                      class={`h-6 min-w-6 items-center justify-center rounded-(--radius) border px-1.5 ${
                        maxDepth() === d()
                          ? "border-primary bg-accent"
                          : "border-border bg-card hover:bg-muted"
                      } ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Text class="text-[11px] text-foreground tabular-nums">{d()}</Text>
                    </BaseButton>
                  )}
                </Each>
              </View>
            </If>
          </View>
          <If when={tidyAutoWatchEnabled()}>
            <View class="gap-1 border-t border-border pt-2">
              <View class="flex-row items-center gap-2">
                <Switch
                  testID="tidy-rule-autowatch-switch"
                  checked={autoWatch()}
                  onChange={({ checked }) => autoWatch.set(checked)}
                  accessibilityLabel={t("tidyRules.editor.autoWatchLabel")}
                  trackClass="w-9 rounded-full bg-muted p-0.5 checked:bg-primary"
                  thumbClass="size-3.5 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4"
                />
                <Text class="text-xs text-foreground">
                  {t("tidyRules.editor.autoWatchLabel")}
                </Text>
              </View>
              <Text class="text-[11px] text-muted-foreground">
                {t("tidyRules.editor.autoWatchHint")}
              </Text>
            </View>
          </If>
        </View>

        {/* 3. Conditions */}
        <View class="gap-2 rounded-lg border border-border bg-background/50 p-3">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-xs font-semibold text-foreground">
                {t("smartCollections.editor.rulesTitle")}
              </Text>
              <View class="flex-row items-center rounded-(--radius) border border-border bg-card p-0.5">
                <BaseButton
                  selected={matchMode() === "all"}
                  accessibilityLabel={t("smartCollections.editor.matchAll")}
                  onPress={() => matchMode.set("all")}
                  class={`h-6 rounded-sm px-2 items-center justify-center ${
                    matchMode() === "all" ? "bg-accent" : "hover:bg-muted"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text
                    class={`text-[11px] ${
                      matchMode() === "all"
                        ? "font-semibold text-foreground"
                        : "text-muted-foreground"
                    }`}
                  >
                    {t("smartCollections.editor.matchAll")}
                  </Text>
                </BaseButton>
                <BaseButton
                  selected={matchMode() === "any"}
                  accessibilityLabel={t("smartCollections.editor.matchAny")}
                  onPress={() => matchMode.set("any")}
                  class={`h-6 rounded-sm px-2 items-center justify-center ${
                    matchMode() === "any" ? "bg-accent" : "hover:bg-muted"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text
                    class={`text-[11px] ${
                      matchMode() === "any"
                        ? "font-semibold text-foreground"
                        : "text-muted-foreground"
                    }`}
                  >
                    {t("smartCollections.editor.matchAny")}
                  </Text>
                </BaseButton>
              </View>
              <BaseButton
                testID="tidy-select-conditions-btn"
                selected={selectConditions()}
                accessibilityLabel={t("smartCollections.editor.selectConditionsA11y")}
                onPress={toggleSelectConditions}
                class={`h-7 flex-row items-center gap-1 rounded-(--radius) border px-2 focus-visible:outline-2 focus-visible:outline-ring ${
                  selectConditions()
                    ? "border-primary bg-accent"
                    : "border-border bg-card hover:bg-muted"
                } ${MOTION_CLASSES.hoverWash}`}
              >
                <If when={selectConditions()}>
                  <Icon name="check" size={11} tone="primary" />
                </If>
                <Text
                  class={`text-[11px] tabular-nums ${
                    selectConditions()
                      ? "font-semibold text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  {selectConditions() && conditions().length > 0
                    ? `${t("smartCollections.editor.selectConditions")} (${selectedConditionCount()}/${conditions().length})`
                    : t("smartCollections.editor.selectConditions")}
                </Text>
              </BaseButton>
            </View>
            <Button
              label={t("smartCollections.editor.addCondition")}
              icon="plus"
              variant="outline"
              size="xs"
              onPress={addCondition}
            />
          </View>

          <View class="gap-1.5">
            <Each of={conditions()} key={(c) => c.id}>
              {(cond) => {
                const opsForRow = () => OPS_BY_FIELD[cond().field];
                const sizeParts = () => decomposeBytes(cond().numberValue ?? 100 * 1024 * 1024);
                const isRowSelected = () => cond().enabled !== false;
                return (
                  <View
                    testID={`tidy-cond-row-${cond().id}`}
                    class={`flex-row items-center gap-1.5 rounded-(--radius) border p-1.5 ${
                      selectConditions() && !isRowSelected()
                        ? "border-border/60 bg-background/40 opacity-65"
                        : "border-border bg-card"
                    }`}
                  >
                    <If when={selectConditions()}>
                      <BaseButton
                        testID={`tidy-cond-check-${cond().id}`}
                        selected={isRowSelected()}
                        accessibilityLabel={t("smartCollections.editor.toggleConditionA11y")}
                        onPress={() => toggleConditionSelected(cond().id)}
                        class={`size-4 shrink-0 items-center justify-center rounded-sm border focus-visible:outline-2 focus-visible:outline-ring ${
                          isRowSelected()
                            ? "border-primary bg-primary"
                            : "border-input bg-background hover:border-primary/60"
                        }`}
                      >
                        <If when={isRowSelected()}>
                          <Icon name="check" size={11} tone="primary-foreground" />
                        </If>
                      </BaseButton>
                    </If>
                    <Menu
                      trigger={
                        <BaseButton
                          accessibilityLabel={t("smartCollections.editor.fieldA11y")}
                          class={`h-7 w-24 shrink-0 flex-row items-center justify-between gap-1 rounded-(--radius) border border-input bg-background px-2 hover:bg-muted ${MOTION_CLASSES.hoverWash}`}
                        >
                          <Text class="truncate text-xs text-foreground">
                            {t(`smartCollections.fields.${cond().field}`)}
                          </Text>
                          <Icon name="chevron-down" size={11} tone="muted" class="shrink-0" />
                        </BaseButton>
                      }
                    >
                      <Each of={FIELD_OPTIONS} key={(f) => f}>
                        {(f) => (
                          <MenuItem
                            label={t(`smartCollections.fields.${f()}`)}
                            onSelect={() => changeConditionField(cond().id, f())}
                          />
                        )}
                      </Each>
                    </Menu>

                    <Menu
                      trigger={
                        <BaseButton
                          accessibilityLabel={t("smartCollections.editor.operatorA11y")}
                          class={`h-7 w-28 shrink-0 flex-row items-center justify-between gap-1 rounded-(--radius) border border-input bg-background px-2 hover:bg-muted ${MOTION_CLASSES.hoverWash}`}
                        >
                          <Text class="truncate text-xs text-foreground">
                            {t(`smartCollections.ops.${cond().op}`)}
                          </Text>
                          <Icon name="chevron-down" size={11} tone="muted" class="shrink-0" />
                        </BaseButton>
                      }
                    >
                      <Each of={opsForRow()} key={(op) => op}>
                        {(op) => (
                          <MenuItem
                            label={t(`smartCollections.ops.${op()}`)}
                            onSelect={() => updateCondition(cond().id, { op: op() })}
                          />
                        )}
                      </Each>
                    </Menu>

                    <View class="flex-1 min-w-0 flex-row items-center gap-1">
                      <If when={cond().field === "name"}>
                        <Input
                          value={cond().value}
                          onChange={(val) => updateCondition(cond().id, { value: val })}
                          placeholder={cond().op === "regex" ? "^invoice_\\d+\\.pdf$" : "*.pdf"}
                          accessibilityLabel={t("smartCollections.editor.valueA11y")}
                          class="h-7 flex-1 text-xs"
                        />
                      </If>
                      <If when={cond().field === "extension"}>
                        <Input
                          value={cond().value}
                          onChange={(val) => updateCondition(cond().id, { value: val })}
                          placeholder="exe, msi, pdf"
                          accessibilityLabel={t("smartCollections.editor.valueA11y")}
                          class="h-7 flex-1 text-xs"
                        />
                      </If>
                      <If when={cond().field === "category"}>
                        <Menu
                          trigger={
                            <BaseButton
                              accessibilityLabel={t("smartCollections.editor.valueA11y")}
                              class={`h-7 flex-1 flex-row items-center justify-between gap-1 rounded-(--radius) border border-input bg-background px-2 hover:bg-muted ${MOTION_CLASSES.hoverWash}`}
                            >
                              <Text class="truncate text-xs text-foreground">
                                {t(`smartCollections.categories.${normalizeSmartCategory(cond().value)}`)}
                              </Text>
                              <Icon name="chevron-down" size={11} tone="muted" class="shrink-0" />
                            </BaseButton>
                          }
                        >
                          <Each of={CATEGORY_OPTIONS} key={(cat) => cat}>
                            {(cat) => (
                              <MenuItem
                                label={t(`smartCollections.categories.${cat()}`)}
                                onSelect={() => updateCondition(cond().id, { value: cat() })}
                              />
                            )}
                          </Each>
                        </Menu>
                      </If>
                      <If when={cond().field === "size"}>
                        <Input
                          value={sizeParts().amount}
                          onChange={(val) => {
                            const parsed = Number.parseFloat(val);
                            const mult = SIZE_UNIT_MULTIPLIER[sizeParts().unit];
                            updateCondition(cond().id, {
                              numberValue: Number.isFinite(parsed) && parsed >= 0 ? parsed * mult : 0,
                            });
                          }}
                          placeholder="100"
                          accessibilityLabel={t("smartCollections.editor.sizeAmountA11y")}
                          class="h-7 flex-1 text-xs tabular-nums"
                        />
                        <Each of={["KB", "MB", "GB"] as const} key={(u) => u}>
                          {(u) => (
                            <BaseButton
                              selected={sizeParts().unit === u()}
                              accessibilityLabel={u()}
                              onPress={() => {
                                const cur = Number.parseFloat(sizeParts().amount);
                                updateCondition(cond().id, {
                                  numberValue: (Number.isFinite(cur) && cur >= 0 ? cur : 1) * SIZE_UNIT_MULTIPLIER[u()],
                                });
                              }}
                              class={`h-7 px-1.5 items-center justify-center rounded-(--radius) border ${
                                sizeParts().unit === u()
                                  ? "border-primary bg-accent"
                                  : "border-border bg-background hover:bg-muted"
                              }`}
                            >
                              <Text class="text-[11px] text-foreground">{u()}</Text>
                            </BaseButton>
                          )}
                        </Each>
                      </If>
                      <If when={cond().field === "modified"}>
                        <Input
                          value={String(Math.round(cond().numberValue ?? 7))}
                          onChange={(val) => {
                            const parsed = Number.parseInt(val, 10);
                            updateCondition(cond().id, {
                              numberValue: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0,
                            });
                          }}
                          accessibilityLabel={t("smartCollections.editor.daysA11y")}
                          class="h-7 w-20 text-xs tabular-nums"
                        />
                        <Text class="text-xs text-muted-foreground">
                          {t("smartCollections.editor.daysUnit")}
                        </Text>
                      </If>
                      <If when={cond().field === "entryType"}>
                        <Each of={["file", "folder"] as const} key={(et) => et}>
                          {(et) => (
                            <BaseButton
                              selected={(cond().value || "file") === et()}
                              accessibilityLabel={t(`smartCollections.entryTypes.${et()}`)}
                              onPress={() => updateCondition(cond().id, { value: et() })}
                              class={`h-7 flex-1 items-center justify-center rounded-(--radius) border ${
                                (cond().value || "file") === et()
                                  ? "border-primary bg-accent"
                                  : "border-border bg-background hover:bg-muted"
                              }`}
                            >
                              <Text class="text-xs text-foreground">
                                {t(`smartCollections.entryTypes.${et()}`)}
                              </Text>
                            </BaseButton>
                          )}
                        </Each>
                      </If>
                      <If when={cond().field === "tag"}>
                        <If
                          when={cond().op === "hasColor"}
                          else={
                            <Text class="px-1 text-xs text-muted-foreground">
                              {t("smartCollections.editor.noValueNeeded")}
                            </Text>
                          }
                        >
                          <View class="flex-row items-center gap-1 px-1">
                            <Each of={TAG_COLORS} key={(tc) => tc.id}>
                              {(tc) => (
                                <BaseButton
                                  selected={cond().value === tc().id}
                                  accessibilityLabel={t(`tags.${tc().id}`)}
                                  onPress={() => updateCondition(cond().id, { value: tc().id })}
                                  class={`size-6 items-center justify-center rounded-full border ${
                                    cond().value === tc().id
                                      ? "border-primary bg-accent"
                                      : "border-transparent hover:bg-muted"
                                  }`}
                                >
                                  <View
                                    style={{ backgroundColor: tc().hex }}
                                    class="size-3 rounded-full"
                                  />
                                </BaseButton>
                              )}
                            </Each>
                          </View>
                        </If>
                      </If>
                    </View>

                    <IconButton
                      icon="x"
                      size="xs"
                      accessibilityLabel={t("smartCollections.editor.removeCondition")}
                      onPress={() => removeCondition(cond().id)}
                      class="size-6 shrink-0"
                    />
                  </View>
                );
              }}
            </Each>
          </View>
        </View>

        {/* 4. Multi-step Action Summary List (compact rows + sub-dialog detail editor) */}
        <View class="gap-2.5 rounded-lg border border-border bg-background/50 p-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <Text class="text-xs font-semibold text-foreground">
                {t("tidyRules.editor.actionTitle")}
              </Text>
              <If when={actionSteps().length > 1}>
                <Badge
                  label={t("tidyRules.editor.stepCountBadge", { count: actionSteps().length })}
                />
              </If>
            </View>
            <Button
              testID="tidy-add-action-btn"
              label={t("tidyRules.editor.addAction")}
              icon="plus"
              variant="outline"
              size="xs"
              disabled={
                actionSteps().length >= MAX_ACTION_STEPS ||
                actionSteps()[actionSteps().length - 1]?.kind === "trash"
              }
              onPress={openAddActionStepModal}
            />
          </View>

          <View class="gap-1.5">
            <Each of={actionSteps()} key={(s) => s.id}>
              {(step, idx) => {
                let dragStartPageY = 0;
                let dragOriginIdx = 0;
                const isMulti = () => actionSteps().length > 1;
                const isDragging = () => draggingStepId() === step().id;
                return (
                  <View
                    testID={`tidy-action-step-${idx()}`}
                    style={{
                      zIndex: isDragging() ? 10 : 0,
                      transform: isDragging()
                        ? [{ translateY: draggingStepOffsetY() }]
                        : undefined,
                    }}
                    class={`h-9 flex-row items-center gap-2 rounded-(--radius) border px-2 ${
                      isDragging()
                        ? "border-primary bg-accent shadow-md"
                        : "border-border bg-card hover:bg-muted/60"
                    }`}
                  >
                    <If when={isMulti()}>
                      <View
                        testID={`tidy-drag-step-${idx()}`}
                        focusable
                        accessibilityLabel={t("tidyRules.editor.dragStepA11y", {
                          index: idx() + 1,
                        })}
                        style={{ cursor: isDragging() ? "grabbing" : "grab" }}
                        onStartShouldSetResponder={() => actionSteps().length > 1}
                        onMoveShouldSetResponder={() => actionSteps().length > 1}
                        onResponderTerminationRequest={() => false}
                        onResponderGrant={(e) => {
                          dragStartPageY = e.pageY;
                          dragOriginIdx = actionSteps().findIndex((s) => s.id === step().id);
                          draggingStepId.set(step().id);
                          draggingStepOffsetY.set(0);
                          return true;
                        }}
                        onResponderMove={(e) => {
                          const list = actionSteps();
                          if (list.length <= 1) return;
                          const dy = e.pageY - dragStartPageY;
                          const targetIdx = Math.max(
                            0,
                            Math.min(
                              list.length - 1,
                              dragOriginIdx + Math.round(dy / ACTION_ROW_PITCH),
                            ),
                          );
                          reorderActionStep(step().id, targetIdx);
                          const residual = dy - (targetIdx - dragOriginIdx) * ACTION_ROW_PITCH;
                          draggingStepOffsetY.set(
                            Math.max(
                              -ACTION_ROW_PITCH * 0.6,
                              Math.min(ACTION_ROW_PITCH * 0.6, residual),
                            ),
                          );
                        }}
                        onResponderRelease={() => {
                          draggingStepId.set(null);
                          draggingStepOffsetY.set(0);
                        }}
                        onResponderTerminate={() => {
                          draggingStepId.set(null);
                          draggingStepOffsetY.set(0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowUp") {
                            moveActionStep(idx(), -1);
                          } else if (e.key === "ArrowDown") {
                            moveActionStep(idx(), 1);
                          }
                        }}
                        class="h-full w-5 shrink-0 items-center justify-center opacity-60 hover:opacity-100 focus-visible:outline-none"
                      >
                        <Icon name="grip-vertical" size={14} tone="muted" />
                      </View>
                    </If>

                    <BaseButton
                      testID={`tidy-edit-step-row-${idx()}`}
                      accessibilityLabel={t("tidyRules.editor.editStepA11y", { index: idx() + 1 })}
                      onPress={() => openEditActionStepModal(idx())}
                      class={`h-full flex-1 min-w-0 flex-row items-center gap-2 rounded-sm hover:opacity-85 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                    >
                      <View class="size-5 shrink-0 items-center justify-center rounded-full bg-primary/12">
                        <Text class="text-[11px] font-semibold text-primary tabular-nums">
                          {idx() + 1}
                        </Text>
                      </View>
                      <Badge
                        label={t(`tidyRules.actionKinds.${step().kind}`)}
                        class="shrink-0"
                      />
                      <If when={step().kind === "tag"}>
                        <View
                          style={{ backgroundColor: tagDef(step().tagColor).hex }}
                          class="size-2.5 shrink-0 rounded-full"
                        />
                      </If>
                      <TruncatedText
                        text={formatActionStepSummary(step())}
                        class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                      />
                    </BaseButton>

                    <View class="shrink-0 flex-row items-center gap-0.5">
                      <IconButton
                        testID={`tidy-edit-step-btn-${idx()}`}
                        icon="pencil"
                        size="xs"
                        tooltip={t("tidyRules.editor.configureStep")}
                        accessibilityLabel={t("tidyRules.editor.configureStep")}
                        onPress={() => openEditActionStepModal(idx())}
                      />
                      <If when={isMulti()}>
                        <IconButton
                          testID={`tidy-remove-step-${idx()}`}
                          icon="x"
                          size="xs"
                          tooltip={t("common.delete")}
                          accessibilityLabel={t("common.delete")}
                          onPress={() => removeActionStep(step().id)}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>

          {/* Unified end-to-end pipeline example preview */}
          <View class="flex-row items-start gap-1.5 rounded-(--radius) bg-muted/60 px-2.5 py-2">
            <Icon name="eye" size={12} tone="primary" class="mt-0.5 shrink-0" />
            <Text class="shrink-0 text-[11px] leading-4 text-muted-foreground">
              {t("tidyRules.editor.previewExample")}:
            </Text>
            <Text class="min-w-0 flex-1 text-[11px] leading-4 font-medium text-foreground">
              {pipelinePreviewText()}
            </Text>
          </View>
        </View>

        <If when={error()}>
          {(msg) => (
            <View
              testID="tidy-rule-dialog-error"
              class="flex-row items-center gap-2 rounded-(--radius) border border-destructive/40 bg-destructive/10 px-3 py-2"
            >
              <Icon name="alert-circle" size={14} tone="destructive" class="shrink-0" />
              <Text class="flex-1 text-xs text-destructive">{msg()}</Text>
            </View>
          )}
        </If>
      </Scroll>
    </Dialog>

    {/* Sub-dialog: Focused action step detail editor */}
    <Dialog
      open={Boolean(stepEditor())}
      onOpenChange={(open) => {
        if (!open) closeStepEditorModal();
      }}
      title={
        stepEditor()?.mode === "add"
          ? t("tidyRules.editor.addActionTitle")
          : t("tidyRules.editor.editActionTitle", {
              index: (stepEditor()?.stepIndex ?? 0) + 1,
            })
      }
      class="w-[580px]"
      testID="tidy-step-editor-dialog"
      footer={
        <>
          <Button
            label={t("common.cancel")}
            variant="ghost"
            size="sm"
            onPress={closeStepEditorModal}
          />
          <Button
            testID="tidy-step-editor-save-btn"
            label={
              stepEditor()?.mode === "add" ? t("tidyRules.editor.addAction") : t("common.save")
            }
            variant="primary"
            size="sm"
            onPress={commitStepEditorModal}
          />
        </>
      }
    >
      <If when={stepEditor()}>
        {(cur) => {
          const step = () => cur().draft;
          return (
            <View class="gap-3">
              {/* Action Kind Selector */}
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={ACTION_KINDS} key={(k) => k}>
                  {(k) => {
                    const selected = () => step().kind === k();
                    return (
                      <BaseButton
                        testID={`tidy-action-kind-${k()}`}
                        selected={selected()}
                        accessibilityLabel={t(`tidyRules.actionKinds.${k()}`)}
                        onPress={() => patchEditingStep({ kind: k() })}
                        class={`h-7 flex-1 min-w-20 items-center justify-center rounded-(--radius) border px-2 focus-visible:outline-2 focus-visible:outline-ring ${
                          selected()
                            ? "border-primary bg-accent"
                            : "border-border bg-card hover:bg-muted"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <Text
                          class={`text-xs ${
                            selected() ? "font-semibold text-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {t(`tidyRules.actionKinds.${k()}`)}
                        </Text>
                      </BaseButton>
                    );
                  }}
                </Each>
              </View>

              <If when={step().kind === "move"}>
                <View class="gap-2.5">
                  <View class="gap-1">
                    <Text class="text-xs font-medium text-foreground">
                      {t("tidyRules.editor.destBaseLabel")}
                    </Text>
                    <View class="flex-row items-center gap-2">
                      <Input
                        testID="tidy-action-dest-input"
                        value={step().moveBaseDir}
                        onChange={updateEditingStepMoveBaseDir}
                        placeholder={t("tidyRules.editor.destBasePlaceholder")}
                        accessibilityLabel={t("tidyRules.editor.destBaseLabel")}
                        class="h-8 flex-1 text-xs"
                      />
                      <If when={step().moveBaseDir.trim().length > 0}>
                        <IconButton
                          icon="x"
                          size="xs"
                          tooltip={t("tidyRules.editor.useCurrentFolder")}
                          accessibilityLabel={t("tidyRules.editor.useCurrentFolder")}
                          onPress={() => updateEditingStepMoveBaseDir("")}
                        />
                      </If>
                      <Button
                        label={t("tidyRules.editor.browse")}
                        icon="folder-open"
                        variant="outline"
                        size="xs"
                        disabled={pickingFolder()}
                        onPress={() => void pickDestFolderForEditingStep()}
                      />
                    </View>
                    <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                      <Text class="text-[11px] text-muted-foreground">
                        {t("smartCollections.editor.savedQuickAdd")}:
                      </Text>
                      <Each of={customDestQuickFolders()} key={(q) => q.path}>
                        {(q) => (
                          <View class="h-6 flex-row items-center rounded-full border border-border bg-card pl-2 pr-1">
                            <BaseButton
                              tooltip={<TooltipBubble label={q().path} />}
                              accessibilityLabel={q().label}
                              onPress={() => updateEditingStepMoveBaseDir(q().path)}
                              class={`h-full flex-row items-center gap-1 pr-1 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                            >
                              <Text class="max-w-[120px] truncate text-[11px] text-foreground">
                                {q().label}
                              </Text>
                            </BaseButton>
                            <BaseButton
                              tooltip={
                                <TooltipBubble
                                  label={t("smartCollections.editor.removeQuickFolder", {
                                    name: q().label,
                                  })}
                                />
                              }
                              accessibilityLabel={t("smartCollections.editor.removeQuickFolder", {
                                name: q().label,
                              })}
                              onPress={() => removeTidyDestQuickFolder(q().path)}
                              class={`size-4 items-center justify-center rounded-full hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                            >
                              <Icon name="x" size={9} tone="muted" />
                            </BaseButton>
                          </View>
                        )}
                      </Each>
                      <BaseButton
                        testID="tidy-dest-quick-add-custom-btn"
                        disabled={pickingFolder()}
                        accessibilityLabel={t("smartCollections.editor.pickQuickFolderTitle")}
                        onPress={() => void pickCustomDestQuickFolderForEditingStep()}
                        class={`h-6 flex-row items-center gap-1 rounded-full border border-dashed border-border bg-transparent px-2 hover:border-primary/60 hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                      >
                        <Icon name="folder-plus" size={10} tone="muted" />
                        <Text class="text-[11px] text-muted-foreground">
                          {t("smartCollections.editor.addQuickFolder")}
                        </Text>
                      </BaseButton>
                    </View>
                  </View>

                  <View class="gap-1.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("tidyRules.editor.subfolderModeLabel")}
                    </Text>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Each of={MOVE_SUBFOLDER_OPTIONS} key={(opt) => opt.id}>
                        {(opt) => {
                          const visible = () =>
                            !opt().requireBase || step().moveBaseDir.trim().length > 0;
                          const active = () => step().moveSubMode === opt().id;
                          return (
                            <If when={visible()}>
                              <BaseButton
                                testID={`tidy-submode-${opt().id}`}
                                selected={active()}
                                accessibilityLabel={t(opt().labelKey)}
                                onPress={() => patchEditingStep({ moveSubMode: opt().id })}
                                class={`h-6 rounded-full border px-2.5 items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
                                  active()
                                    ? "border-primary bg-accent"
                                    : "border-border bg-card hover:bg-muted"
                                } ${MOTION_CLASSES.hoverWash}`}
                              >
                                <Text
                                  class={`text-[11px] ${
                                    active()
                                      ? "font-medium text-foreground"
                                      : "text-muted-foreground"
                                  }`}
                                >
                                  {t(opt().labelKey)}
                                </Text>
                              </BaseButton>
                            </If>
                          );
                        }}
                      </Each>
                    </View>

                    <If when={step().moveSubMode === "date"}>
                      <View class="flex-row flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5">
                        <View class="flex-row items-center gap-1.5">
                          <Text class="text-[11px] text-muted-foreground">
                            {t("tidyRules.editor.dateSourceLabel")}:
                          </Text>
                          <BaseButton
                            testID="tidy-date-src-now"
                            selected={step().moveDateSource === "now"}
                            accessibilityLabel={t("tidyRules.editor.dateSourceNow")}
                            onPress={() => patchEditingStep({ moveDateSource: "now" })}
                            class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                              step().moveDateSource === "now"
                                ? "border-primary bg-accent"
                                : "border-border bg-card hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] ${
                                step().moveDateSource === "now"
                                  ? "font-medium text-foreground"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {t("tidyRules.editor.dateSourceNow")}
                            </Text>
                          </BaseButton>
                          <BaseButton
                            testID="tidy-date-src-modified"
                            selected={step().moveDateSource === "modified"}
                            accessibilityLabel={t("tidyRules.editor.dateSourceModified")}
                            onPress={() => patchEditingStep({ moveDateSource: "modified" })}
                            class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                              step().moveDateSource === "modified"
                                ? "border-primary bg-accent"
                                : "border-border bg-card hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] ${
                                step().moveDateSource === "modified"
                                  ? "font-medium text-foreground"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {t("tidyRules.editor.dateSourceModified")}
                            </Text>
                          </BaseButton>
                        </View>

                        <View class="flex-row items-center gap-1.5">
                          <Text class="text-[11px] text-muted-foreground">
                            {t("tidyRules.editor.dateFormatLabel")}:
                          </Text>
                          <BaseButton
                            testID="tidy-date-fmt-ym"
                            selected={step().moveDateFormat === "ym"}
                            accessibilityLabel={t("tidyRules.editor.dateFormatYm")}
                            onPress={() => patchEditingStep({ moveDateFormat: "ym" })}
                            class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                              step().moveDateFormat === "ym"
                                ? "border-primary bg-accent"
                                : "border-border bg-card hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] ${
                                step().moveDateFormat === "ym"
                                  ? "font-medium text-foreground"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {t("tidyRules.editor.dateFormatYm")}
                            </Text>
                          </BaseButton>
                          <BaseButton
                            testID="tidy-date-fmt-ymd"
                            selected={step().moveDateFormat === "ymd"}
                            accessibilityLabel={t("tidyRules.editor.dateFormatYmd")}
                            onPress={() => patchEditingStep({ moveDateFormat: "ymd" })}
                            class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                              step().moveDateFormat === "ymd"
                                ? "border-primary bg-accent"
                                : "border-border bg-card hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] ${
                                step().moveDateFormat === "ymd"
                                  ? "font-medium text-foreground"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {t("tidyRules.editor.dateFormatYmd")}
                            </Text>
                          </BaseButton>
                        </View>
                      </View>
                    </If>

                    <If when={step().moveSubMode === "custom"}>
                      <Input
                        testID="tidy-action-custom-subfolder-input"
                        value={step().moveCustomSubfolder}
                        onChange={(val) => patchEditingStep({ moveCustomSubfolder: val })}
                        placeholder={t("tidyRules.editor.customSubfolderPlaceholder")}
                        accessibilityLabel={t("tidyRules.editor.subModeCustom")}
                        class="h-8 text-xs"
                      />
                    </If>

                    <Text class="text-[11px] text-muted-foreground">
                      {moveHintKeyForStep(step())}
                    </Text>
                  </View>

                  <View class="flex-row items-center gap-2">
                    <Text class="text-[11px] text-muted-foreground">
                      {t("tidyRules.editor.conflictLabel")}:
                    </Text>
                    <Each of={CONFLICT_POLICIES} key={(cp) => cp}>
                      {(cp) => (
                        <BaseButton
                          selected={step().conflictPolicy === cp()}
                          accessibilityLabel={t(`tidyRules.conflict.${cp()}`)}
                          onPress={() => patchEditingStep({ conflictPolicy: cp() })}
                          class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                            step().conflictPolicy === cp()
                              ? "border-primary bg-accent"
                              : "border-border bg-card hover:bg-muted"
                          } ${MOTION_CLASSES.hoverWash}`}
                        >
                          <Text class="text-[11px] text-foreground">
                            {t(`tidyRules.conflict.${cp()}`)}
                          </Text>
                        </BaseButton>
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={step().kind === "tag"}>
                <View class="flex-row items-center gap-2 py-1">
                  <Text class="text-xs text-muted-foreground">
                    {t("tidyRules.editor.pickTagColor")}:
                  </Text>
                  <Each of={TAG_COLORS} key={(tc) => tc.id}>
                    {(tc) => (
                      <BaseButton
                        selected={step().tagColor === tc().id}
                        accessibilityLabel={t(`tags.${tc().id}`)}
                        onPress={() => patchEditingStep({ tagColor: tc().id })}
                        class={`size-7 items-center justify-center rounded-full border ${
                          step().tagColor === tc().id
                            ? "border-primary bg-accent"
                            : "border-transparent hover:bg-muted"
                        }`}
                      >
                        <View
                          style={{ backgroundColor: tc().hex }}
                          class="size-3.5 rounded-full"
                        />
                      </BaseButton>
                    )}
                  </Each>
                </View>
              </If>

              <If when={step().kind === "rename"}>
                <View class="gap-2">
                  <View class="gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("tidyRules.editor.renameTemplateLabel")}
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {t("tidyRules.editor.renameTemplateHint")}
                    </Text>
                  </View>
                  <Input
                    value={step().renameTemplate}
                    onChange={(val) => patchEditingStep({ renameTemplate: val })}
                    placeholder="{year}-{month}_{name}"
                    accessibilityLabel={t("tidyRules.editor.renameTemplateLabel")}
                    class="h-8 text-xs"
                  />
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Text class="text-[11px] text-muted-foreground">
                      {t("tidyRules.editor.templatesLabel")}:
                    </Text>
                    <Each of={RENAME_TEMPLATE_PRESETS} key={(p) => p.tpl}>
                      {(preset) => {
                        const active = () => step().renameTemplate.trim() === preset().tpl;
                        return (
                          <BaseButton
                            selected={active()}
                            accessibilityLabel={t(preset().labelKey)}
                            tooltip={<TooltipBubble label={preset().tpl} />}
                            onPress={() => patchEditingStep({ renameTemplate: preset().tpl })}
                            class={`h-6 rounded-full border px-2.5 items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
                              active()
                                ? "border-primary bg-accent"
                                : "border-border bg-card hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] ${
                                active() ? "font-medium text-foreground" : "text-muted-foreground"
                              }`}
                            >
                              {t(preset().labelKey)}
                            </Text>
                          </BaseButton>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={step().kind === "extract"}>
                <View class="gap-2">
                  <View class="gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("tidyRules.editor.extractDestLabel")}
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {t("tidyRules.editor.extractDestHint")}
                    </Text>
                  </View>
                  <Input
                    value={step().extractDestTemplate}
                    onChange={(val) => patchEditingStep({ extractDestTemplate: val })}
                    placeholder="{name}"
                    accessibilityLabel={t("tidyRules.editor.extractDestLabel")}
                    class="h-8 text-xs"
                  />
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Text class="text-[11px] text-muted-foreground">
                      {t("tidyRules.editor.templatesLabel")}:
                    </Text>
                    <Each of={EXTRACT_TEMPLATE_PRESETS} key={(p) => p.tpl}>
                      {(preset) => {
                        const active = () => step().extractDestTemplate.trim() === preset().tpl;
                        return (
                          <BaseButton
                            selected={active()}
                            accessibilityLabel={t(preset().labelKey)}
                            tooltip={<TooltipBubble label={preset().tpl} />}
                            onPress={() => patchEditingStep({ extractDestTemplate: preset().tpl })}
                            class={`h-6 rounded-full border px-2.5 items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
                              active()
                                ? "border-primary bg-accent"
                                : "border-border bg-card hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] ${
                                active() ? "font-medium text-foreground" : "text-muted-foreground"
                              }`}
                            >
                              {t(preset().labelKey)}
                            </Text>
                          </BaseButton>
                        );
                      }}
                    </Each>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <Switch
                      checked={step().trashArchiveAfter}
                      onChange={({ checked }) =>
                        patchEditingStep({ trashArchiveAfter: checked })
                      }
                      accessibilityLabel={t("tidyRules.editor.trashArchiveAfter")}
                      trackClass="w-9 rounded-full bg-muted p-0.5 checked:bg-primary"
                      thumbClass="size-3.5 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4"
                    />
                    <Text class="text-xs text-foreground">
                      {t("tidyRules.editor.trashArchiveAfter")}
                    </Text>
                  </View>
                </View>
              </If>

              <If when={step().kind === "trash"}>
                <Text class="text-xs text-muted-foreground">
                  {t("tidyRules.editor.trashSafetyNote")}
                </Text>
              </If>

              {/* Step-level live example preview */}
              <View class="flex-row items-start gap-1.5 rounded-(--radius) bg-muted/60 px-2.5 py-2">
                <Icon name="eye" size={12} tone="primary" class="mt-0.5 shrink-0" />
                <Text class="shrink-0 text-[11px] leading-4 text-muted-foreground">
                  {t("tidyRules.editor.previewExample")}:
                </Text>
                <Text class="min-w-0 flex-1 text-[11px] leading-4 font-medium text-foreground">
                  {editingStepPreviewText()}
                </Text>
              </View>

              <If when={cur().error}>
                {(msg) => (
                  <View class="flex-row items-center gap-2 rounded-(--radius) border border-destructive/40 bg-destructive/10 px-3 py-2">
                    <Icon name="alert-circle" size={14} tone="destructive" class="shrink-0" />
                    <Text class="flex-1 text-xs text-destructive">{msg()}</Text>
                  </View>
                )}
              </If>
            </View>
          );
        }}
      </If>
    </Dialog>

    <Dialog
      open={Boolean(pendingDeleteTidyRule())}
      onOpenChange={(open) => {
        if (!open) cancelDeleteTidyRule();
      }}
      title={t("tidyRules.deleteConfirmTitle")}
      description={
        pendingDeleteTidyRule()
          ? t("tidyRules.deleteConfirmDesc", {
              name: tidyRuleDisplayName(pendingDeleteTidyRule()!),
            })
          : ""
      }
      class="w-[420px]"
      testID="tidy-delete-confirm-dialog"
      footer={
        <>
          <Button
            label={t("common.cancel")}
            variant="ghost"
            size="sm"
            onPress={cancelDeleteTidyRule}
          />
          <Button
            testID="tidy-delete-confirm-btn"
            label={t("common.delete")}
            variant="danger"
            size="sm"
            onPress={confirmDeleteRule}
          />
        </>
      }
    />
    </>
  );
}
