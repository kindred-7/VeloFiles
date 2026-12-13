// Modal dialog for exporting and importing Smart Collections & Folder Auto-Tidy Rules as JSON.
import { Clipboard, effect, Scroll, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FileSystem } from "explorer-fs";
import { t } from "../i18n";
import {
  closeSmartRulesTransferDialog,
  exportSmartRulesJson,
  importSmartRulesJson,
  previewSmartRulesJson,
  showNotice,
  smartRulesTransferDialog,
} from "../store";
import { Button, Dialog, Icon, Input, MOTION_CLASSES, Text } from "../ui";

export function SmartRulesTransferDialog() {
  const tab = signal<"export" | "import">("export");
  const exportText = signal("");
  const importText = signal("");
  const importMode = signal<"merge" | "replace">("merge");
  const copied = signal(false);
  const importError = signal<string | null>(null);

  effect(() => {
    const dlg = smartRulesTransferDialog();
    if (!dlg) return;
    tab.set(dlg);
    exportText.set(exportSmartRulesJson());
    importText.set("");
    importMode.set("merge");
    copied.set(false);
    importError.set(null);
  });

  const preview = () => previewSmartRulesJson(importText());

  const handleCopy = () => {
    void Clipboard.writeText(exportText());
    copied.set(true);
    setTimeout(() => copied.set(false), 1800);
  };

  const handleSaveToDownloads = () => {
    try {
      const downloads =
        FileSystem.quickAccess().find((q) => q.id === "downloads")?.path ?? FileSystem.homeDir();
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = `${downloads.replace(/\\+$/, "")}\\velofiles-rules-${stamp}.json`;
      FileSystem.writeTextFile(dest, exportText());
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

  const handleImport = () => {
    const p = preview();
    if (!p.valid) {
      importError.set(p.error ?? t("tidyRules.transfer.invalidJson"));
      return;
    }
    try {
      const res = importSmartRulesJson(importText(), importMode());
      closeSmartRulesTransferDialog();
      showNotice(
        t("tidyRules.transfer.importSuccess", {
          collections: res.collectionsImported,
          rules: res.rulesImported,
        }),
        false,
        undefined,
        { tone: "success" },
      );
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
      class="w-[620px]"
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
              onPress={handleSaveToDownloads}
            />
            <Button
              testID="rules-export-copy-btn"
              label={copied() ? t("common.copied") : t("tidyRules.transfer.copyJson")}
              icon={copied() ? "check" : "copy"}
              variant="primary"
              size="sm"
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
            onPress={() => {
              tab.set("export");
              exportText.set(exportSmartRulesJson());
            }}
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

        <If when={tab() === "export"}>
          <Scroll class="max-h-[300px] rounded-(--radius) border border-border bg-background/70 p-3">
            <Text class="select-text font-mono text-[11px] leading-4 text-foreground">
              {exportText()}
            </Text>
          </Scroll>
        </If>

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
              value={importText()}
              onChange={(val) => {
                importText.set(val);
                importError.set(null);
              }}
              multiline
              placeholder={t("tidyRules.transfer.jsonPlaceholder")}
              accessibilityLabel={t("tidyRules.transfer.importTab")}
              class="h-44 font-mono text-[11px]"
            />

            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <Text class="text-xs text-muted-foreground">
                  {t("tidyRules.transfer.importModeLabel")}:
                </Text>
                <BaseButton
                  testID="rules-import-mode-merge"
                  selected={importMode() === "merge"}
                  accessibilityLabel={t("tidyRules.transfer.modeMerge")}
                  onPress={() => importMode.set("merge")}
                  class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                    importMode() === "merge"
                      ? "border-primary bg-accent"
                      : "border-border bg-card hover:bg-muted"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text class="text-[11px] text-foreground">
                    {t("tidyRules.transfer.modeMerge")}
                  </Text>
                </BaseButton>
                <BaseButton
                  testID="rules-import-mode-replace"
                  selected={importMode() === "replace"}
                  accessibilityLabel={t("tidyRules.transfer.modeReplace")}
                  onPress={() => importMode.set("replace")}
                  class={`h-6 rounded-(--radius) border px-2 items-center justify-center ${
                    importMode() === "replace"
                      ? "border-primary bg-accent"
                      : "border-border bg-card hover:bg-muted"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text class="text-[11px] text-foreground">
                    {t("tidyRules.transfer.modeReplace")}
                  </Text>
                </BaseButton>
              </View>

              <If when={preview().valid}>
                <Text class="text-xs font-medium text-success">
                  {t("tidyRules.transfer.detectedSummary", {
                    collections: preview().collectionsCount,
                    rules: preview().tidyRulesCount,
                  })}
                </Text>
              </If>
            </View>

            <If when={importError() || preview().error}>
              {(msg) => (
                <View class="flex-row items-center gap-2 rounded-(--radius) border border-destructive/40 bg-destructive/10 px-3 py-2">
                  <Icon name="alert-circle" size={14} tone="destructive" class="shrink-0" />
                  <Text class="flex-1 text-xs text-destructive">{msg()}</Text>
                </View>
              )}
            </If>
          </View>
        </If>
      </View>
    </Dialog>
  );
}
