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
  cancelDeleteTidyRule,
  closeTidyRuleDialog,
  createDefaultCondition,
  createTidyRule,
  defaultOpForField,
  deleteTidyRule,
  getTidyRule,
  normalizePathKey,
  normalizeSmartCategory,
  pendingDeleteTidyRule,
  removeSmartQuickFolder,
  resolveTidyDestDir,
  resolveTidyRenameTarget,
  smartQuickFolders,
  sortConditionsSelectedFirst,
  TAG_COLORS,
  tidyAutoWatchEnabled,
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
const MOVE_TEMPLATE_PRESETS = [
  { tpl: "{category}", labelKey: "tidyRules.editor.tplCategory" },
  { tpl: "{year}-{month}", labelKey: "tidyRules.editor.tplYearMonth" },
  { tpl: "{category}\\{year}-{month}", labelKey: "tidyRules.editor.tplCategoryYearMonth" },
  { tpl: "{ext}", labelKey: "tidyRules.editor.tplExt" },
] as const;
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
    modifiedMs: Date.now(),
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
  const actionKind = signal<TidyActionKind>("move");
  const destTemplate = signal("{category}");
  const conflictPolicy = signal<ConflictPolicy>("keepBoth");
  const tagColor = signal<TagColor>("blue");
  const renameTemplate = signal("{year}-{month}_{name}");
  const extractDestTemplate = signal("{name}");
  const trashArchiveAfter = signal(false);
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
      actionKind.set(existing.action.kind);
      if (existing.action.kind === "move") {
        destTemplate.set(existing.action.destTemplate);
        conflictPolicy.set(existing.action.conflictPolicy);
      } else if (existing.action.kind === "tag") {
        tagColor.set(existing.action.color);
      } else if (existing.action.kind === "rename") {
        renameTemplate.set(existing.action.nameTemplate);
      } else if (existing.action.kind === "extract") {
        extractDestTemplate.set(existing.action.destTemplate);
        trashArchiveAfter.set(existing.action.trashArchiveAfter);
      }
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
      actionKind.set("move");
      destTemplate.set("{category}");
      conflictPolicy.set("keepBoth");
      tagColor.set("blue");
      renameTemplate.set("{year}-{month}_{name}");
      extractDestTemplate.set("{name}");
      trashArchiveAfter.set(false);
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

  const pickDestFolder = async () => {
    if (pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const picked = await OsShell.pickFolder(
        targetFolder().trim() || FileSystem.homeDir(),
        t("tidyRules.editor.pickDestFolderTitle"),
      );
      if (picked) {
        destTemplate.set(picked);
        if (error()) error.set(null);
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      pickingFolder.set(false);
    }
  };

  const movePreviewText = () => {
    const sample = sampleDocumentEntry();
    const base = targetFolder().trim() || FileSystem.homeDir();
    const dir = resolveTidyDestDir(destTemplate() || "{category}", sample, base);
    return `${sample.name} → ${formatPreviewDest(dir, base, sample.name)}`;
  };

  const renamePreviewText = () => {
    const sample = sampleDocumentEntry();
    const renamed = resolveTidyRenameTarget(renameTemplate() || "{name}", sample);
    return `${sample.name} → ${renamed}`;
  };

  const extractPreviewText = () => {
    const sample = sampleArchiveEntry();
    const base = targetFolder().trim() || FileSystem.homeDir();
    const dir = resolveTidyDestDir(extractDestTemplate() || "{name}", sample, base);
    return `${sample.name} → ${formatPreviewDest(dir, base)}`;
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

  const buildAction = (): TidyAction => {
    switch (actionKind()) {
      case "move":
        return {
          kind: "move",
          destTemplate: destTemplate().trim(),
          conflictPolicy: conflictPolicy(),
        };
      case "tag":
        return { kind: "tag", color: tagColor() };
      case "rename":
        return { kind: "rename", nameTemplate: renameTemplate().trim() };
      case "extract":
        return {
          kind: "extract",
          destTemplate: extractDestTemplate().trim() || "{name}",
          trashArchiveAfter: trashArchiveAfter(),
        };
      case "trash":
        return { kind: "trash" };
    }
  };

  const handleSave = () => {
    const dlg = tidyRuleDialog();
    if (!dlg) return;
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
      action: buildAction(),
    };
    const validationErr = validateTidyRuleDraft(draft);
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

        {/* 4. Action */}
        <View class="gap-2.5 rounded-lg border border-border bg-background/50 p-3">
          <Text class="text-xs font-semibold text-foreground">
            {t("tidyRules.editor.actionTitle")}
          </Text>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={ACTION_KINDS} key={(k) => k}>
              {(k) => {
                const selected = () => actionKind() === k();
                return (
                  <BaseButton
                    testID={`tidy-action-kind-${k()}`}
                    selected={selected()}
                    accessibilityLabel={t(`tidyRules.actionKinds.${k()}`)}
                    onPress={() => actionKind.set(k())}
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

          <If when={actionKind() === "move"}>
            <View class="gap-2">
              <View class="gap-0.5">
                <Text class="text-xs font-medium text-foreground">
                  {t("tidyRules.editor.destTemplateLabel")}
                </Text>
                <Text class="text-[11px] text-muted-foreground">
                  {t("tidyRules.editor.destTemplateHint")}
                </Text>
              </View>
              <View class="flex-row items-center gap-2">
                <Input
                  testID="tidy-action-dest-input"
                  value={destTemplate()}
                  onChange={(val) => destTemplate.set(val)}
                  placeholder={t("tidyRules.editor.destTemplatePlaceholder")}
                  accessibilityLabel={t("tidyRules.editor.destTemplateLabel")}
                  class="h-8 flex-1 text-xs"
                />
                <Button
                  label={t("tidyRules.editor.browse")}
                  icon="folder-open"
                  variant="outline"
                  size="xs"
                  disabled={pickingFolder()}
                  onPress={() => void pickDestFolder()}
                />
              </View>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-[11px] text-muted-foreground">
                  {t("tidyRules.editor.templatesLabel")}:
                </Text>
                <Each of={MOVE_TEMPLATE_PRESETS} key={(p) => p.tpl}>
                  {(preset) => {
                    const active = () => destTemplate().trim() === preset().tpl;
                    return (
                      <BaseButton
                        selected={active()}
                        accessibilityLabel={t(preset().labelKey)}
                        tooltip={<TooltipBubble label={preset().tpl} />}
                        onPress={() => destTemplate.set(preset().tpl)}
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
              <View class="flex-row items-center gap-1.5 rounded-(--radius) bg-muted/60 px-2.5 py-1.5">
                <Icon name="eye" size={12} tone="primary" class="shrink-0" />
                <Text class="shrink-0 text-[11px] text-muted-foreground">
                  {t("tidyRules.editor.previewExample")}:
                </Text>
                <TruncatedText
                  text={movePreviewText()}
                  class="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground"
                />
              </View>
              <View class="flex-row items-center gap-2 pt-0.5">
                <Text class="text-[11px] text-muted-foreground">
                  {t("tidyRules.editor.conflictLabel")}:
                </Text>
                <Each of={CONFLICT_POLICIES} key={(cp) => cp}>
                  {(cp) => (
                    <BaseButton
                      selected={conflictPolicy() === cp()}
                      accessibilityLabel={t(`tidyRules.conflict.${cp()}`)}
                      onPress={() => conflictPolicy.set(cp())}
                      class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                        conflictPolicy() === cp()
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

          <If when={actionKind() === "tag"}>
            <View class="flex-row items-center gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("tidyRules.editor.pickTagColor")}:
              </Text>
              <Each of={TAG_COLORS} key={(tc) => tc.id}>
                {(tc) => (
                  <BaseButton
                    selected={tagColor() === tc().id}
                    accessibilityLabel={t(`tags.${tc().id}`)}
                    onPress={() => tagColor.set(tc().id)}
                    class={`size-7 items-center justify-center rounded-full border ${
                      tagColor() === tc().id
                        ? "border-primary bg-accent"
                        : "border-transparent hover:bg-muted"
                    }`}
                  >
                    <View style={{ backgroundColor: tc().hex }} class="size-3.5 rounded-full" />
                  </BaseButton>
                )}
              </Each>
            </View>
          </If>

          <If when={actionKind() === "rename"}>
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
                value={renameTemplate()}
                onChange={(val) => renameTemplate.set(val)}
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
                    const active = () => renameTemplate().trim() === preset().tpl;
                    return (
                      <BaseButton
                        selected={active()}
                        accessibilityLabel={t(preset().labelKey)}
                        tooltip={<TooltipBubble label={preset().tpl} />}
                        onPress={() => renameTemplate.set(preset().tpl)}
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
              <View class="flex-row items-center gap-1.5 rounded-(--radius) bg-muted/60 px-2.5 py-1.5">
                <Icon name="eye" size={12} tone="primary" class="shrink-0" />
                <Text class="shrink-0 text-[11px] text-muted-foreground">
                  {t("tidyRules.editor.previewExample")}:
                </Text>
                <TruncatedText
                  text={renamePreviewText()}
                  class="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground"
                />
              </View>
            </View>
          </If>

          <If when={actionKind() === "extract"}>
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
                value={extractDestTemplate()}
                onChange={(val) => extractDestTemplate.set(val)}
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
                    const active = () => extractDestTemplate().trim() === preset().tpl;
                    return (
                      <BaseButton
                        selected={active()}
                        accessibilityLabel={t(preset().labelKey)}
                        tooltip={<TooltipBubble label={preset().tpl} />}
                        onPress={() => extractDestTemplate.set(preset().tpl)}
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
              <View class="flex-row items-center gap-1.5 rounded-(--radius) bg-muted/60 px-2.5 py-1.5">
                <Icon name="eye" size={12} tone="primary" class="shrink-0" />
                <Text class="shrink-0 text-[11px] text-muted-foreground">
                  {t("tidyRules.editor.previewExample")}:
                </Text>
                <TruncatedText
                  text={extractPreviewText()}
                  class="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground"
                />
              </View>
              <View class="flex-row items-center gap-2">
                <Switch
                  checked={trashArchiveAfter()}
                  onChange={({ checked }) => trashArchiveAfter.set(checked)}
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

          <If when={actionKind() === "trash"}>
            <Text class="text-xs text-muted-foreground">
              {t("tidyRules.editor.trashSafetyNote")}
            </Text>
          </If>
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
