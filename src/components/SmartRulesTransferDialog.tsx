// Modal dialog for exporting (single / selected / all) and importing Smart Collections & Auto-Tidy Rules.
import { Clipboard, effect, Scroll, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FileSystem } from "explorer-fs";
import { t } from "../i18n";
import {
  closeSmartRulesTransferDialog,
  exportSmartRulesJson,
  formatSmartCollectionSummary,
  formatTidyActionSummary,
  importSmartRulesJson,
  previewImportAutoWatchConflicts,
  previewSmartRulesJson,
  showNotice,
  smartCollectionDisplayName,
  smartCollections,
  smartRulesTransferDialog,
  tidyRuleDisplayName,
  tidyRules,
  type SmartRulesTransferScope,
} from "../store";
import { Badge, Button, Dialog, Icon, Input, MOTION_CLASSES, Text, TruncatedText } from "../ui";

interface ExportSelectableItem {
  key: string;
  kind: "smart" | "tidy";
  id: string;
  name: string;
  subtitle: string;
}

export function SmartRulesTransferDialog() {
  const tab = signal<"export" | "import">("export");
  const scope = signal<SmartRulesTransferScope>("all");
  const selectedKeys = signal<Set<string>>(new Set());
  const importText = signal("");
  const importMode = signal<"merge" | "replace">("merge");
  const copied = signal(false);
  const importError = signal<string | null>(null);

  const exportableItems = (): ExportSelectableItem[] => {
    const s = scope();
    const list: ExportSelectableItem[] = [];
    if (s === "smart" || s === "all") {
      for (const col of smartCollections()) {
        list.push({
          key: `smart:${col.id}`,
          kind: "smart",
          id: col.id,
          name: smartCollectionDisplayName(col),
          subtitle: formatSmartCollectionSummary(col),
        });
      }
    }
    if (s === "tidy" || s === "all") {
      for (const rule of tidyRules()) {
        list.push({
          key: `tidy:${rule.id}`,
          kind: "tidy",
          id: rule.id,
          name: tidyRuleDisplayName(rule),
          subtitle: formatTidyActionSummary(rule.action),
        });
      }
    }
    return list;
  };

  effect(() => {
    const dlg = smartRulesTransferDialog();
    if (!dlg) return;
    tab.set(dlg.tab);
    scope.set(dlg.scope);
    importText.set("");
    importMode.set("merge");
    copied.set(false);
    importError.set(null);

    const items = exportableItems();
    if (dlg.initialSelectedIds && dlg.initialSelectedIds.length > 0) {
      const wanted = new Set(dlg.initialSelectedIds);
      selectedKeys.set(new Set(items.filter((it) => wanted.has(it.id)).map((it) => it.key)));
    } else {
      selectedKeys.set(new Set(items.map((it) => it.key)));
    }
  });

  const toggleExportItem = (key: string) => {
    selectedKeys.update((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAllExport = () => {
    selectedKeys.set(new Set(exportableItems().map((it) => it.key)));
  };

  const clearAllExport = () => {
    selectedKeys.set(new Set());
  };

  const selectedExportCount = () => {
    const keys = selectedKeys();
    return exportableItems().filter((it) => keys.has(it.key)).length;
  };

  const buildSelectedExportText = (): string => {
    const keys = selectedKeys();
    const items = exportableItems().filter((it) => keys.has(it.key));
    const collectionIds = items.filter((it) => it.kind === "smart").map((it) => it.id);
    const tidyRuleIds = items.filter((it) => it.kind === "tidy").map((it) => it.id);
    return exportSmartRulesJson({ collectionIds, tidyRuleIds });
  };

  const preview = () => previewSmartRulesJson(importText());

  const handleCopy = () => {
    if (selectedExportCount() === 0) return;
    void Clipboard.writeText(buildSelectedExportText());
    copied.set(true);
    setTimeout(() => copied.set(false), 1800);
  };

  const handleSaveToDownloads = () => {
    if (selectedExportCount() === 0) return;
    try {
      const downloads =
        FileSystem.quickAccess().find((q) => q.id === "downloads")?.path ?? FileSystem.homeDir();
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = `${downloads.replace(/\\+$/, "")}\\velofiles-rules-${stamp}.json`;
      FileSystem.writeTextFile(dest, buildSelectedExportText());
      showNotice(t("tidyRules.transfer.savedFile", { path: dest }), false, undefined, {
        tone: "success",
      });
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const clip = await Clipboard.readText();
      if (clip) {
        importText.set(clip);
        importError.set(null);
      }
    } catch {
      // Clipboard may be empty or non-text
    }
  };

  const importAutoWatchConflicts = () => {
    const dlg = smartRulesTransferDialog();
    const p = preview();
    if (!dlg || !p.valid || p.tidyRules.length === 0) return [];
    return previewImportAutoWatchConflicts(p.tidyRules, importMode(), dlg.scope);
  };

  const handleImport = () => {
    const dlg = smartRulesTransferDialog();
    const p = preview();
    if (!dlg || !p.valid) {
      importError.set(p.error ?? t("tidyRules.transfer.invalidJson"));
      return;
    }
    try {
      const res = importSmartRulesJson(importText(), importMode(), dlg.scope);
      closeSmartRulesTransferDialog();
      if (res.autoWatchDisabledCount > 0) {
        showNotice(
          t("tidyRules.transfer.importSuccessAutoPaused", {
            collections: res.collectionsImported,
            rules: res.rulesImported,
            paused: res.autoWatchDisabledCount,
            names: res.autoWatchDisabledNames.join("、"),
          }),
          false,
          undefined,
          { tone: "warning", durationMs: 8000 },
        );
      } else {
        showNotice(
          t("tidyRules.transfer.importSuccess", {
            collections: res.collectionsImported,
            rules: res.rulesImported,
          }),
          false,
          undefined,
          { tone: "success" },
        );
      }
    } catch (err) {
      importError.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog
      open={Boolean(smartRulesTransferDialog())}
      onOpenChange={(open) => {
        if (!open) closeSmartRulesTransferDialog();
      }}
      title={t("tidyRules.transfer.title")}
      description={t("tidyRules.transfer.desc")}
      class="w-[600px]"
      testID="smart-rules-transfer-dialog"
      footer={
        <>
          <Button
            label={t("common.close")}
            variant="ghost"
            size="sm"
            onPress={closeSmartRulesTransferDialog}
          />
          <If when={tab() === "export"}>
            <Button
              testID="rules-export-save-btn"
              label={t("tidyRules.transfer.saveToDownloads")}
              icon="download"
              variant="outline"
              size="sm"
              disabled={selectedExportCount() === 0}
              onPress={handleSaveToDownloads}
            />
            <Button
              testID="rules-export-copy-btn"
              label={copied() ? t("common.copied") : t("tidyRules.transfer.copyJson")}
              icon={copied() ? "check" : "copy"}
              variant="primary"
              size="sm"
              disabled={selectedExportCount() === 0}
              onPress={handleCopy}
            />
          </If>
          <If when={tab() === "import"}>
            <Button
              testID="rules-import-commit-btn"
              label={t("tidyRules.transfer.importAction")}
              icon="check"
              variant="primary"
              size="sm"
              disabled={!preview().valid}
              onPress={handleImport}
            />
          </If>
        </>
      }
    >
      <View class="gap-3">
        {/* Mode Switcher Tabs */}
        <View class="flex-row items-center gap-1 rounded-(--radius) border border-border bg-background/60 p-1">
          <BaseButton
            testID="rules-tab-export"
            selected={tab() === "export"}
            accessibilityLabel={t("tidyRules.transfer.exportTab")}
            onPress={() => tab.set("export")}
            class={`h-7 flex-1 items-center justify-center rounded-sm ${
              tab() === "export" ? "bg-accent" : "hover:bg-muted"
            } ${MOTION_CLASSES.hoverWash}`}
          >
            <Text
              class={`text-xs ${
                tab() === "export" ? "font-semibold text-foreground" : "text-muted-foreground"
              }`}
            >
              {t("tidyRules.transfer.exportTab")}
            </Text>
          </BaseButton>
          <BaseButton
            testID="rules-tab-import"
            selected={tab() === "import"}
            accessibilityLabel={t("tidyRules.transfer.importTab")}
            onPress={() => tab.set("import")}
            class={`h-7 flex-1 items-center justify-center rounded-sm ${
              tab() === "import" ? "bg-accent" : "hover:bg-muted"
            } ${MOTION_CLASSES.hoverWash}`}
          >
            <Text
              class={`text-xs ${
                tab() === "import" ? "font-semibold text-foreground" : "text-muted-foreground"
              }`}
            >
              {t("tidyRules.transfer.importTab")}
            </Text>
          </BaseButton>
        </View>

        {/* Export Tab: Selectable rule checklist (single / multi / all) */}
        <If when={tab() === "export"}>
          <View class="gap-2">
            <View class="flex-row items-center justify-between gap-2 rounded-(--radius) border border-border bg-background/60 px-3 py-1.5">
              <Text class="text-xs text-muted-foreground tabular-nums">
                {t("tidyRules.transfer.exportSelectedSummary", {
                  selected: selectedExportCount(),
                  total: exportableItems().length,
                })}
              </Text>
              <View class="flex-row items-center gap-1">
                <Button
                  testID="rules-export-select-all-btn"
                  label={t("tidyRules.dryRun.selectAll")}
                  variant="ghost"
                  size="xs"
                  onPress={selectAllExport}
                />
                <Button
                  testID="rules-export-clear-all-btn"
                  label={t("tidyRules.dryRun.deselectAll")}
                  variant="ghost"
                  size="xs"
                  onPress={clearAllExport}
                />
              </View>
            </View>

            <If
              when={exportableItems().length > 0}
              else={
                <Text class="py-6 text-center text-xs text-muted-foreground">
                  {t("tidyRules.transfer.noExportItems")}
                </Text>
              }
            >
              <Scroll class="max-h-[320px]" contentClass="gap-1.5 pr-1">
                <Each of={exportableItems()} key={(it) => it.key}>
                  {(item) => {
                    const checked = () => selectedKeys().has(item().key);
                    return (
                      <BaseButton
                        testID={`rules-export-row-${item().id}`}
                        selected={checked()}
                        accessibilityLabel={item().name}
                        onPress={() => toggleExportItem(item().key)}
                        class={`flex-row items-center gap-2.5 rounded-(--radius) border px-2.5 py-2 focus-visible:outline-2 focus-visible:outline-ring ${
                          checked()
                            ? "border-border bg-card hover:bg-muted/60"
                            : "border-transparent bg-background/40 opacity-65 hover:bg-muted/50"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <View
                          class={`size-4 shrink-0 items-center justify-center rounded-sm border ${
                            checked()
                              ? "border-primary bg-primary"
                              : "border-input bg-background"
                          }`}
                        >
                          <If when={checked()}>
                            <Icon name="check" size={11} tone="primary-foreground" />
                          </If>
                        </View>
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="min-w-0 flex-row items-center gap-1.5">
                            <TruncatedText
                              text={item().name}
                              class="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                            />
                            <If when={scope() === "all"}>
                              <Badge
                                label={
                                  item().kind === "smart"
                                    ? t("settings.sections.smart")
                                    : t("settings.sections.tidy")
                                }
                                class="shrink-0"
                              />
                            </If>
                          </View>
                          <TruncatedText
                            text={item().subtitle}
                            class="truncate text-[11px] text-muted-foreground"
                          />
                        </View>
                      </BaseButton>
                    );
                  }}
                </Each>
              </Scroll>
            </If>
          </View>
        </If>

        {/* Import Tab */}
        <If when={tab() === "import"}>
          <View class="gap-2.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("tidyRules.transfer.pasteHint")}
              </Text>
              <Button
                label={t("tidyRules.transfer.pasteClipboard")}
                icon="clipboard-paste"
                variant="outline"
                size="xs"
                onPress={() => void handlePasteClipboard()}
              />
            </View>

            <Input
              testID="rules-import-input"
              multiline
              value={importText()}
              onChange={(val) => {
                importText.set(val);
                importError.set(null);
              }}
              placeholder={t("tidyRules.transfer.jsonPlaceholder")}
              accessibilityLabel={t("tidyRules.transfer.importTab")}
              class="h-32 text-xs"
            />

            <View class="flex-row items-center gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("tidyRules.transfer.importModeLabel")}:
              </Text>
              <View class="flex-row items-center gap-1.5">
                <BaseButton
                  testID="rules-import-merge-btn"
                  selected={importMode() === "merge"}
                  accessibilityLabel={t("tidyRules.transfer.modeMerge")}
                  onPress={() => importMode.set("merge")}
                  class={`h-7 rounded-(--radius) border px-2.5 items-center justify-center ${
                    importMode() === "merge"
                      ? "border-primary bg-accent"
                      : "border-border bg-card hover:bg-muted"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text class="text-xs text-foreground">
                    {t("tidyRules.transfer.modeMerge")}
                  </Text>
                </BaseButton>
                <BaseButton
                  testID="rules-import-replace-btn"
                  selected={importMode() === "replace"}
                  accessibilityLabel={t("tidyRules.transfer.modeReplace")}
                  onPress={() => importMode.set("replace")}
                  class={`h-7 rounded-(--radius) border px-2.5 items-center justify-center ${
                    importMode() === "replace"
                      ? "border-primary bg-accent"
                      : "border-border bg-card hover:bg-muted"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text class="text-xs text-foreground">
                    {t("tidyRules.transfer.modeReplace")}
                  </Text>
                </BaseButton>
              </View>
            </View>

            <If when={preview().valid}>
              <View class="gap-1.5 rounded-(--radius) border border-border bg-background/60 p-2.5">
                <View class="flex-row items-center gap-1.5">
                  <Icon name="check" size={13} tone="primary" />
                  <Text class="text-xs font-medium text-foreground">
                    {t("tidyRules.transfer.detectedSummary", {
                      collections: preview().collectionsCount,
                      rules: preview().tidyRulesCount,
                    })}
                  </Text>
                </View>
                <View class="flex-row flex-wrap gap-1">
                  <Each of={preview().collections} key={(c) => `c:${c.id}`}>
                    {(col) => <Badge label={smartCollectionDisplayName(col())} />}
                  </Each>
                  <Each of={preview().tidyRules} key={(r) => `r:${r.id}`}>
                    {(rule) => <Badge label={tidyRuleDisplayName(rule())} />}
                  </Each>
                </View>
                <If when={importAutoWatchConflicts().length > 0}>
                  <View class="mt-1 flex-row items-start gap-1.5 rounded-sm bg-muted/70 px-2 py-1.5">
                    <Icon name="alert-circle" size={13} tone="muted" class="mt-0.5 shrink-0" />
                    <Text class="flex-1 text-[11px] text-muted-foreground">
                      {t("tidyRules.transfer.importAutoWatchWarning", {
                        count: importAutoWatchConflicts().length,
                        names: importAutoWatchConflicts().join("、"),
                      })}
                    </Text>
                  </View>
                </If>
              </View>
            </If>

            <If when={importError() || preview().error}>
              <View class="flex-row items-center gap-2 rounded-(--radius) border border-destructive/40 bg-destructive/10 px-3 py-2">
                <Icon name="alert-circle" size={14} tone="destructive" />
                <Text class="flex-1 text-xs text-destructive">
                  {importError() ?? preview().error}
                </Text>
              </View>
            </If>
          </View>
        </If>
      </View>
    </Dialog>
  );
}
