// Visual editor dialog for creating and editing multi-directory Smart Collections (`smart://`).
import type { InputRef } from "nsh";
import { effect, Scroll, signal, View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import {
  FileSystem,
  type SmartConditionField,
  type SmartConditionOp,
  type SmartMatchMode,
} from "explorer-fs";
import { OsShell } from "os-shell";
import { folderTitleFromPath } from "../format";
import { t } from "../i18n";
import {
  addSmartQuickFolder,
  cancelDeleteSmartCollection,
  closeSmartCollectionDialog,
  createDefaultCondition,
  createSmartCollection,
  currentPath,
  defaultOpForField,
  deleteSmartCollection,
  getSmartCollection,
  HOME_VIEW_PATH,
  navigate,
  nextConditionId,
  normalizeSmartCategory,
  pendingDeleteSmartCollection,
  removeSmartQuickFolder,
  SMART_COLLECTION_ICONS,
  smartCollectionDialog,
  smartCollectionDisplayName,
  smartCollectionsDefaultRecursive,
  smartCollectionsMaxDepth,
  smartQuickFolders,
  smartViewPath,
  sortConditionsSelectedFirst,
  TAG_COLORS,
  updateSmartCollection,
  validateSmartCollectionDraft,
  type SmartCollectionDraft,
  type SmartCollectionIcon,
  type SmartCondition,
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
  if (safe >= SIZE_UNIT_MULTIPLIER.GB) {
    return { amount: (safe / SIZE_UNIT_MULTIPLIER.GB).toFixed(1), unit: "GB" };
  }
  if (safe >= SIZE_UNIT_MULTIPLIER.MB) {
    return { amount: (safe / SIZE_UNIT_MULTIPLIER.MB).toFixed(1), unit: "MB" };
  }
  return { amount: String(Math.max(1, Math.round(safe / SIZE_UNIT_MULTIPLIER.KB))), unit: "KB" };
}

const DEPTH_CHOICES = [1, 2, 3, 4] as const;

export function SmartCollectionDialog() {
  const name = signal("");
  const icon = signal<SmartCollectionIcon>("sparkles");
  const roots = signal<string[]>([]);
  const recursive = signal(true);
  const maxDepth = signal(4);
  const matchMode = signal<SmartMatchMode>("all");
  const selectConditions = signal(false);
  const conditions = signal<SmartCondition[]>([]);
  const error = signal<string | null>(null);
  const pickingFolder = signal(false);
  let nameInput: InputRef | undefined;

  const quickFolders = () => {
    const allowed = new Set(["downloads", "desktop", "documents", "pictures", "videos"]);
    return FileSystem.quickAccess().filter((item) => allowed.has(item.id));
  };

  const customQuickFolders = () => {
    const norm = (p: string) => p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    const builtinKeys = new Set(quickFolders().map((q) => norm(q.path)));
    return smartQuickFolders()
      .filter((p) => !builtinKeys.has(norm(p)))
      .map((path) => ({ path, label: folderTitleFromPath(path) || path }));
  };

  effect(() => {
    const dlg = smartCollectionDialog();
    error.set(null);
    pickingFolder.set(false);
    if (!dlg) return;

    if (dlg.mode === "edit") {
      const existing = getSmartCollection(dlg.collectionId);
      if (!existing) {
        closeSmartCollectionDialog();
        return;
      }
      name.set(smartCollectionDisplayName(existing));
      icon.set(existing.icon);
      roots.set([...existing.roots]);
      recursive.set(existing.recursive);
      maxDepth.set(Math.min(4, Math.max(1, existing.maxDepth)));
      matchMode.set(existing.matchMode);
      selectConditions.set(Boolean(existing.selectConditions));
      const loaded =
        existing.conditions.length > 0
          ? existing.conditions.map((c) => ({ ...c }))
          : [createDefaultCondition("name")];
      conditions.set(existing.selectConditions ? sortConditionsSelectedFirst(loaded) : loaded);
    } else {
      const init = dlg.initial;
      const defaultDownloads =
        FileSystem.quickAccess().find((q) => q.id === "downloads")?.path ?? FileSystem.homeDir();
      name.set(init?.name ?? "");
      icon.set(init?.icon ?? "sparkles");
      roots.set(init?.roots && init.roots.length > 0 ? [...init.roots] : [defaultDownloads]);
      recursive.set(init?.recursive ?? smartCollectionsDefaultRecursive());
      maxDepth.set(Math.min(4, Math.max(1, init?.maxDepth ?? smartCollectionsMaxDepth())));
      matchMode.set(init?.matchMode ?? "all");
      selectConditions.set(Boolean(init?.selectConditions));
      const initialConds =
        init?.conditions && init.conditions.length > 0
          ? init.conditions.map((c) => ({ ...c, id: c.id || nextConditionId() }))
          : [createDefaultCondition("name")];
      conditions.set(
        init?.selectConditions ? sortConditionsSelectedFirst(initialConds) : initialConds,
      );
    }
    setTimeout(() => nameInput?.focus(), 0);
  });

  const isEdit = () => smartCollectionDialog()?.mode === "edit";

  const addRootPath = (dir: string) => {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const norm = trimmed.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    const exists = roots().some(
      (r) => r.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase() === norm,
    );
    if (!exists) {
      roots.update((list) => [...list, trimmed]);
      if (error()) error.set(null);
    }
  };

  const removeRootPath = (dir: string) => {
    roots.update((list) => list.filter((r) => r !== dir));
  };

  const pickRootFolder = async () => {
    if (pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const initialDir = roots()[roots().length - 1] ?? FileSystem.homeDir();
      const picked = await OsShell.pickFolder(initialDir, t("smartCollections.editor.pickFolderTitle"));
      if (picked) addRootPath(picked);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      pickingFolder.set(false);
    }
  };

  const pickCustomQuickFolder = async () => {
    if (pickingFolder()) return;
    pickingFolder.set(true);
    try {
      const initialDir = roots()[roots().length - 1] ?? FileSystem.homeDir();
      const picked = await OsShell.pickFolder(
        initialDir,
        t("smartCollections.editor.pickQuickFolderTitle"),
      );
      if (picked) {
        addSmartQuickFolder(picked);
        addRootPath(picked);
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      pickingFolder.set(false);
    }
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
    const dlg = smartCollectionDialog();
    if (!dlg) return;
    const draft: SmartCollectionDraft = {
      name: name(),
      icon: icon(),
      roots: roots(),
      recursive: recursive(),
      maxDepth: maxDepth(),
      matchMode: matchMode(),
      selectConditions: selectConditions(),
      conditions: conditions(),
    };
    const validationErr = validateSmartCollectionDraft(draft);
    if (validationErr) {
      error.set(validationErr);
      return;
    }
    if (dlg.mode === "edit") {
      updateSmartCollection(dlg.collectionId, draft);
      closeSmartCollectionDialog();
    } else {
      const created = createSmartCollection(draft);
      closeSmartCollectionDialog();
      navigate(smartViewPath(created.id));
    }
  };

  const confirmDeleteCollection = () => {
    const col = pendingDeleteSmartCollection();
    if (!col) return;
    const targetPath = smartViewPath(col.id);
    const wasActive = currentPath() === targetPath;
    cancelDeleteSmartCollection();
    deleteSmartCollection(col.id);
    if (wasActive) navigate(HOME_VIEW_PATH);
  };

  return (
    <>
    <Dialog
      open={Boolean(smartCollectionDialog())}
      onOpenChange={(open) => {
        if (!open) closeSmartCollectionDialog();
      }}
      title={
        isEdit()
          ? t("smartCollections.editor.editTitle")
          : t("smartCollections.editor.createTitle")
      }
      description={t("smartCollections.editor.description")}
      class="w-[640px]"
      testID="smart-collection-dialog"
      footer={
        <>
          <Button
            label={t("common.cancel")}
            variant="ghost"
            size="sm"
            onPress={closeSmartCollectionDialog}
          />
          <Button
            testID="smart-dialog-save-btn"
            label={isEdit() ? t("common.save") : t("common.create")}
            variant="primary"
            size="sm"
            onPress={handleSave}
          />
        </>
      }
    >
      <Scroll class="max-h-[480px]" contentClass="gap-4 pr-1">
        {/* 1. Name & Icon */}
        <View class="gap-2.5">
          <Field
            label={t("smartCollections.editor.nameLabel")}
            ref={(r) => {
              nameInput = r;
            }}
            testID="smart-dialog-name-input"
            value={name()}
            onChange={(val) => {
              name.set(val);
              if (error()) error.set(null);
            }}
            onSubmit={handleSave}
            placeholder={t("smartCollections.editor.namePlaceholder")}
          />

          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              {t("smartCollections.editor.iconLabel")}
            </Text>
            <View class="flex-row flex-wrap gap-1">
              <Each of={SMART_COLLECTION_ICONS} key={(ic) => ic}>
                {(ic) => {
                  const selected = () => icon() === ic();
                  return (
                    <BaseButton
                      selected={selected()}
                      accessibilityLabel={ic()}
                      onPress={() => icon.set(ic())}
                      class={`size-7 items-center justify-center rounded-(--radius) border focus-visible:outline-2 focus-visible:outline-ring ${
                        selected()
                          ? "border-primary bg-accent"
                          : "border-transparent bg-card hover:border-border hover:bg-muted"
                      } ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Icon name={ic()} size={14} tone={selected() ? "primary" : "muted"} />
                    </BaseButton>
                  );
                }}
              </Each>
            </View>
          </View>
        </View>

        {/* 2. Search Scopes (Directories) */}
        <View class="gap-2 rounded-lg border border-border bg-background/50 p-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-semibold text-foreground">
              {t("smartCollections.editor.scopesTitle")}
            </Text>
            <Button
              testID="smart-dialog-add-folder-btn"
              label={t("smartCollections.editor.addFolder")}
              icon="folder-plus"
              variant="outline"
              size="xs"
              disabled={pickingFolder()}
              onPress={() => void pickRootFolder()}
            />
          </View>

          <If
            when={roots().length > 0}
            else={
              <Text class="text-xs text-muted-foreground">
                {t("smartCollections.editor.noScopes")}
              </Text>
            }
          >
            <View class="gap-1">
              <Each of={roots()} key={(r) => r}>
                {(dir) => (
                  <View class="h-7 flex-row items-center gap-2 rounded-(--radius) border border-border bg-card px-2">
                    <Icon name="folder" size={13} tone="folder" class="shrink-0" />
                    <TruncatedText
                      text={dir()}
                      class="flex-1 min-w-0 truncate text-xs text-foreground"
                    />
                    <IconButton
                      icon="x"
                      size="xs"
                      accessibilityLabel={t("smartCollections.editor.removeFolder", {
                        name: folderTitleFromPath(dir()),
                      })}
                      onPress={() => removeRootPath(dir())}
                      class="size-5 shrink-0"
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Quick-add built-in folders (row 1) & user-saved custom folders (row 2) */}
          <View class="gap-1.5 pt-0.5">
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-[11px] text-muted-foreground">
                {t("smartCollections.editor.quickAdd")}:
              </Text>
              <Each of={quickFolders()} key={(q) => q.id}>
                {(q) => (
                  <BaseButton
                    accessibilityLabel={q().label}
                    onPress={() => addRootPath(q().path)}
                    class={`h-6 flex-row items-center gap-1 rounded-full border border-border bg-card px-2 hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Icon name="plus" size={10} tone="muted" />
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
                      onPress={() => addRootPath(q().path)}
                      class={`h-full flex-row items-center gap-1 pr-1 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Icon name="plus" size={10} tone="primary" />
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
                testID="smart-quick-add-custom-btn"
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

          {/* Subfolder recursion & depth */}
          <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
            <View class="flex-row items-center gap-2">
              <Switch
                testID="smart-dialog-recursive-switch"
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
                  {(d) => {
                    const selected = () => maxDepth() === d();
                    return (
                      <BaseButton
                        selected={selected()}
                        accessibilityLabel={String(d())}
                        onPress={() => maxDepth.set(d())}
                        class={`h-6 min-w-6 items-center justify-center rounded-(--radius) border px-1.5 focus-visible:outline-2 focus-visible:outline-ring ${
                          selected()
                            ? "border-primary bg-accent"
                            : "border-border bg-card hover:bg-muted"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <Text
                          class={`text-[11px] tabular-nums ${
                            selected() ? "font-semibold text-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {d()}
                        </Text>
                      </BaseButton>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>
        </View>

        {/* 3. Match Mode & Dynamic Conditions */}
        <View class="gap-2 rounded-lg border border-border bg-background/50 p-3">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-xs font-semibold text-foreground">
                {t("smartCollections.editor.rulesTitle")}
              </Text>
              <View class="flex-row items-center rounded-(--radius) border border-border bg-card p-0.5">
                <BaseButton
                  testID="smart-match-all-btn"
                  selected={matchMode() === "all"}
                  accessibilityLabel={t("smartCollections.editor.matchAll")}
                  onPress={() => matchMode.set("all")}
                  class={`h-6 rounded-sm px-2 items-center justify-center focus-visible:outline-none ${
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
                  testID="smart-match-any-btn"
                  selected={matchMode() === "any"}
                  accessibilityLabel={t("smartCollections.editor.matchAny")}
                  onPress={() => matchMode.set("any")}
                  class={`h-6 rounded-sm px-2 items-center justify-center focus-visible:outline-none ${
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
                testID="smart-select-conditions-btn"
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
              testID="smart-dialog-add-cond-btn"
              label={t("smartCollections.editor.addCondition")}
              icon="plus"
              variant="outline"
              size="xs"
              onPress={addCondition}
            />
          </View>

          <If
            when={conditions().length > 0}
            else={
              <Text class="text-xs text-muted-foreground">
                {t("smartCollections.editor.noConditionsHint")}
              </Text>
            }
          >
            <View class="gap-1.5">
              <Each of={conditions()} key={(c) => c.id}>
                {(cond) => {
                  const opsForRow = () => OPS_BY_FIELD[cond().field];
                  const sizeParts = () => decomposeBytes(cond().numberValue ?? 100 * 1024 * 1024);
                  const isRowSelected = () => cond().enabled !== false;

                  return (
                    <View
                      testID={`smart-cond-row-${cond().id}`}
                      class={`flex-row items-center gap-1.5 rounded-(--radius) border p-1.5 ${
                        selectConditions() && !isRowSelected()
                          ? "border-border/60 bg-background/40 opacity-65"
                          : "border-border bg-card"
                      }`}
                    >
                      <If when={selectConditions()}>
                        <BaseButton
                          testID={`smart-cond-check-${cond().id}`}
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
                      {/* Field Picker */}
                      <Menu
                        trigger={
                          <BaseButton
                            accessibilityLabel={t("smartCollections.editor.fieldA11y")}
                            class={`h-7 w-24 shrink-0 flex-row items-center justify-between gap-1 rounded-(--radius) border border-input bg-background px-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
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

                      {/* Operator Picker */}
                      <Menu
                        trigger={
                          <BaseButton
                            accessibilityLabel={t("smartCollections.editor.operatorA11y")}
                            class={`h-7 w-28 shrink-0 flex-row items-center justify-between gap-1 rounded-(--radius) border border-input bg-background px-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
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

                      {/* Value Editor adapted by field */}
                      <View class="flex-1 min-w-0 flex-row items-center gap-1">
                        <If when={cond().field === "name"}>
                          <Input
                            value={cond().value}
                            onChange={(val) => updateCondition(cond().id, { value: val })}
                            placeholder={
                              cond().op === "regex"
                                ? "^invoice_\\d{4}\\.pdf$"
                                : cond().op === "glob"
                                  ? "*.pdf"
                                  : t("smartCollections.editor.nameValuePlaceholder")
                            }
                            accessibilityLabel={t("smartCollections.editor.valueA11y")}
                            class="h-7 flex-1 text-xs"
                          />
                          <BaseButton
                            selected={Boolean(cond().caseSensitive)}
                            accessibilityLabel={t("smartCollections.editor.caseSensitive")}
                            onPress={() =>
                              updateCondition(cond().id, {
                                caseSensitive: !cond().caseSensitive,
                              })
                            }
                            class={`h-7 px-1.5 shrink-0 items-center justify-center rounded-(--radius) border focus-visible:outline-2 focus-visible:outline-ring ${
                              cond().caseSensitive
                                ? "border-primary bg-accent"
                                : "border-border bg-background hover:bg-muted"
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <Text
                              class={`text-[11px] font-medium ${
                                cond().caseSensitive ? "text-primary" : "text-muted-foreground"
                              }`}
                            >
                              Aa
                            </Text>
                          </BaseButton>
                        </If>

                        <If when={cond().field === "extension"}>
                          <Input
                            value={cond().value}
                            onChange={(val) => updateCondition(cond().id, { value: val })}
                            placeholder="stl, obj, glb, 3mf"
                            accessibilityLabel={t("smartCollections.editor.valueA11y")}
                            class="h-7 flex-1 text-xs"
                          />
                        </If>

                        <If when={cond().field === "category"}>
                          <Menu
                            trigger={
                              <BaseButton
                                accessibilityLabel={t("smartCollections.editor.valueA11y")}
                                class={`h-7 flex-1 flex-row items-center justify-between gap-1 rounded-(--radius) border border-input bg-background px-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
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
                          <View class="flex-row items-center gap-0.5 shrink-0">
                            <Each of={["KB", "MB", "GB"] as const} key={(u) => u}>
                              {(u) => {
                                const selected = () => sizeParts().unit === u();
                                return (
                                  <BaseButton
                                    selected={selected()}
                                    accessibilityLabel={u()}
                                    onPress={() => {
                                      const curVal = Number.parseFloat(sizeParts().amount);
                                      const num = Number.isFinite(curVal) && curVal >= 0 ? curVal : 1;
                                      updateCondition(cond().id, {
                                        numberValue: num * SIZE_UNIT_MULTIPLIER[u()],
                                      });
                                    }}
                                    class={`h-7 px-1.5 items-center justify-center rounded-(--radius) border focus-visible:outline-none ${
                                      selected()
                                        ? "border-primary bg-accent"
                                        : "border-border bg-background hover:bg-muted"
                                    } ${MOTION_CLASSES.hoverWash}`}
                                  >
                                    <Text
                                      class={`text-[11px] ${
                                        selected()
                                          ? "font-semibold text-foreground"
                                          : "text-muted-foreground"
                                      }`}
                                    >
                                      {u()}
                                    </Text>
                                  </BaseButton>
                                );
                              }}
                            </Each>
                          </View>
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
                            placeholder="7"
                            accessibilityLabel={t("smartCollections.editor.daysA11y")}
                            class="h-7 w-20 text-xs tabular-nums"
                          />
                          <Text class="text-xs text-muted-foreground">
                            {t("smartCollections.editor.daysUnit")}
                          </Text>
                        </If>

                        <If when={cond().field === "entryType"}>
                          <View class="flex-1 flex-row items-center gap-1">
                            <Each of={["file", "folder"] as const} key={(et) => et}>
                              {(et) => {
                                const selected = () => (cond().value || "file") === et();
                                return (
                                  <BaseButton
                                    selected={selected()}
                                    accessibilityLabel={t(`smartCollections.entryTypes.${et()}`)}
                                    onPress={() => updateCondition(cond().id, { value: et() })}
                                    class={`h-7 flex-1 items-center justify-center rounded-(--radius) border focus-visible:outline-none ${
                                      selected()
                                        ? "border-primary bg-accent"
                                        : "border-border bg-background hover:bg-muted"
                                    } ${MOTION_CLASSES.hoverWash}`}
                                  >
                                    <Text
                                      class={`text-xs ${
                                        selected()
                                          ? "font-semibold text-foreground"
                                          : "text-muted-foreground"
                                      }`}
                                    >
                                      {t(`smartCollections.entryTypes.${et()}`)}
                                    </Text>
                                  </BaseButton>
                                );
                              }}
                            </Each>
                          </View>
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
                            <View class="flex-row items-center gap-1.5 px-1">
                              <Each of={TAG_COLORS} key={(tc) => tc.id}>
                                {(tc) => {
                                  const selected = () => cond().value === tc().id;
                                  return (
                                    <BaseButton
                                      selected={selected()}
                                      accessibilityLabel={t(`tags.${tc().id}`)}
                                      onPress={() => updateCondition(cond().id, { value: tc().id })}
                                      class={`size-6 items-center justify-center rounded-full border ${
                                        selected()
                                          ? "border-primary bg-accent"
                                          : "border-transparent hover:bg-muted"
                                      }`}
                                    >
                                      <View
                                        style={{ backgroundColor: tc().hex }}
                                        class="size-3 rounded-full"
                                      />
                                    </BaseButton>
                                  );
                                }}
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
          </If>
        </View>

        <If when={error()}>
          {(msg) => (
            <View
              testID="smart-dialog-error"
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
      open={Boolean(pendingDeleteSmartCollection())}
      onOpenChange={(open) => {
        if (!open) cancelDeleteSmartCollection();
      }}
      title={t("smartCollections.deleteConfirmTitle")}
      description={
        pendingDeleteSmartCollection()
          ? t("smartCollections.deleteConfirmDesc", {
              name: smartCollectionDisplayName(pendingDeleteSmartCollection()!),
            })
          : ""
      }
      class="w-[420px]"
      testID="smart-delete-confirm-dialog"
      footer={
        <>
          <Button
            label={t("common.cancel")}
            variant="ghost"
            size="sm"
            onPress={cancelDeleteSmartCollection}
          />
          <Button
            testID="smart-delete-confirm-btn"
            label={t("common.delete")}
            variant="danger"
            size="sm"
            onPress={confirmDeleteCollection}
          />
        </>
      }
    />
    </>
  );
}
