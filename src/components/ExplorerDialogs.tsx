import type { InputRef } from "nsh";
import { effect, signal, View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import type { ArchiveFormat } from "explorer-fs";
import { OsShell } from "os-shell";
import { t } from "../i18n";
import {
  activeDialog,
  closeDialog,
  compressEntries,
  createFile,
  createFolder,
  extractArchiveEntry,
  resolveArchivePasswordPrompt,
} from "../store";
import { Button, Dialog, Field, Input, MOTION_CLASSES, Text } from "../ui";

const ARCHIVE_FORMATS: { id: ArchiveFormat; label: string; ext: string }[] = [
  { id: "zip", label: "ZIP", ext: ".zip" },
  { id: "sevenZ", label: "7z", ext: ".7z" },
  { id: "tarGz", label: "TAR.GZ", ext: ".tar.gz" },
  { id: "tarXz", label: "TAR.XZ", ext: ".tar.xz" },
  { id: "tar", label: "TAR", ext: ".tar" },
];

export function ExplorerDialogs() {
  const name = signal("");
  const password = signal("");
  const format = signal<ArchiveFormat>("zip");
  const showExtractedFiles = signal(true);
  const browsingFolder = signal(false);
  const error = signal<string | null>(null);
  let nameInput: InputRef | undefined;
  let passwordInput: InputRef | undefined;

  const singleDialog = () => {
    const dlg = activeDialog();
    return dlg && dlg.kind !== "batchRename" ? dlg : null;
  };

  effect(() => {
    const dlg = singleDialog();
    error.set(null);
    password.set("");
    browsingFolder.set(false);
    if (!dlg) {
      name.set("");
      return;
    }
    if (dlg.kind === "archivePassword") {
      name.set("");
      if (dlg.invalidAttempt) {
        error.set(t("dialogs.wrongPassword"));
      }
      setTimeout(() => passwordInput?.focus(), 0);
      return;
    }
    if (dlg.kind === "extract") {
      name.set(dlg.defaultDestDir);
      showExtractedFiles.set(true);
      setTimeout(() => nameInput?.focus(), 0);
      return;
    }
    if (dlg.kind === "compress") {
      name.set(dlg.defaultName);
      format.set("zip");
    } else if (dlg.kind === "newFolder") {
      name.set(t("dialogs.newFolderDefault"));
    } else {
      name.set("untitled.txt");
    }
    setTimeout(() => nameInput?.focus(), 0);
  });

  const title = () => {
    const dlg = singleDialog();
    if (!dlg) return "";
    if (dlg.kind === "newFolder") return t("dialogs.newFolderTitle");
    if (dlg.kind === "newFile") return t("dialogs.newFileTitle");
    if (dlg.kind === "extract") return t("dialogs.extractTitle");
    if (dlg.kind === "archivePassword") return t("dialogs.archivePasswordTitle");
    return t("dialogs.compressTitle");
  };

  const commitLabel = () => {
    const dlg = singleDialog();
    if (!dlg) return t("common.create");
    if (dlg.kind === "compress") return t("dialogs.compressAction");
    if (dlg.kind === "extract") return t("dialogs.extractAction");
    if (dlg.kind === "archivePassword") return t("dialogs.unlockAction");
    return t("common.create");
  };

  const supportsCompressPassword = () => format() === "zip" || format() === "sevenZ";

  const browseExtractDest = async () => {
    if (browsingFolder()) return;
    browsingFolder.set(true);
    try {
      const picked = await OsShell.pickFolder(name().trim(), t("dialogs.extractBrowseTitle"));
      if (picked) {
        name.set(picked);
        if (error()) error.set(null);
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      browsingFolder.set(false);
    }
  };

  const submit = () => {
    const dlg = singleDialog();
    if (!dlg) return;
    if (dlg.kind === "archivePassword") {
      const pw = password();
      if (!pw) {
        error.set(t("dialogs.enterPassword"));
        return;
      }
      resolveArchivePasswordPrompt(pw);
      return;
    }
    const trimmed = name().trim();
    if (dlg.kind === "extract") {
      if (!trimmed) {
        error.set(t("dialogs.enterDestPath"));
        return;
      }
      const openAfter = showExtractedFiles();
      closeDialog();
      void extractArchiveEntry(dlg.entry, false, dlg.pane, trimmed, {
        showWhenComplete: openAfter,
      });
      return;
    }
    if (!trimmed) {
      error.set(t("dialogs.enterName"));
      return;
    }
    if (dlg.kind === "compress") {
      const fmt = format();
      const pw = supportsCompressPassword() ? password() : "";
      closeDialog();
      void compressEntries(fmt, dlg.paths, trimmed, dlg.pane, pw || undefined);
      return;
    }
    const err = dlg.kind === "newFolder" ? createFolder(trimmed) : createFile(trimmed);
    if (err) {
      error.set(err);
    }
  };

  return (
    <Dialog
      open={singleDialog() !== null}
      onOpenChange={(open) => {
        if (!open) closeDialog();
      }}
      title={title()}
      footer={
        <>
          <Button label={t("common.cancel")} variant="secondary" size="md" onPress={closeDialog} />
          <Button
            label={commitLabel()}
            variant="primary"
            size="md"
            testID="dialog-submit"
            onPress={submit}
          />
        </>
      }
    >
      <View class="gap-3">
        <If
          when={singleDialog()?.kind === "archivePassword"}
          else={
            <If
              when={singleDialog()?.kind === "extract"}
              else={
                <>
                  <Field
                    ref={(r) => (nameInput = r)}
                    label={singleDialog()?.kind === "compress" ? t("dialogs.archiveName") : t("common.name")}
                    value={name()}
                    onChange={(v) => {
                      name.set(v);
                      if (error()) error.set(null);
                    }}
                    error={error()}
                    returnKeyType="done"
                    onSubmit={submit}
                    selectTextOnFocus={
                      singleDialog()?.kind === "newFolder" && name() === t("dialogs.newFolderDefault")
                    }
                    testID="dialog-name-input"
                  />

                  <If when={singleDialog()?.kind === "compress"}>
                    <View class="gap-1.5">
                      <Text class="text-xs font-medium text-muted-foreground">{t("dialogs.format")}</Text>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={ARCHIVE_FORMATS} key={(f) => f.id}>
                          {(fmt) => {
                            const selected = () => format() === fmt().id;
                            return (
                              <BaseButton
                                selected={selected()}
                                accessibilityLabel={t("dialogs.formatLabel", { label: fmt().label })}
                                onPress={() => format.set(fmt().id)}
                                class={`h-8 flex-1 min-w-[18%] items-center justify-center rounded-(--radius) border px-2 focus-visible:outline-2 focus-visible:outline-ring ${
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
                                  {fmt().label}
                                </Text>
                              </BaseButton>
                            );
                          }}
                        </Each>
                      </View>
                    </View>

                    <If when={supportsCompressPassword()}>
                      <Field
                        label={t("dialogs.compressPassword")}
                        placeholder={t("dialogs.compressPasswordPlaceholder")}
                        value={password()}
                        onChange={(v) => password.set(v)}
                        masked
                        returnKeyType="done"
                        onSubmit={submit}
                        testID="dialog-compress-password-input"
                      />
                    </If>
                  </If>
                </>
              }
            >
              <View class="gap-3">
                <Text class="truncate text-xs text-muted-foreground">
                  {(() => {
                    const dlg = singleDialog();
                    return dlg?.kind === "extract" ? dlg.entry.name : "";
                  })()}
                </Text>
                <View class="gap-1.5">
                  <Text class="text-xs font-medium text-muted-foreground">
                    {t("dialogs.extractDestLabel")}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Input
                      ref={(r) => (nameInput = r)}
                      value={name()}
                      placeholder={t("dialogs.extractDestPlaceholder")}
                      onChange={(v) => {
                        name.set(v);
                        if (error()) error.set(null);
                      }}
                      returnKeyType="done"
                      onSubmit={submit}
                      testID="dialog-extract-dest-input"
                      class="flex-1 min-w-0"
                    />
                    <Button
                      label={t("dialogs.extractBrowse")}
                      icon="folder-open"
                      variant="outline"
                      size="md"
                      disabled={browsingFolder()}
                      testID="dialog-extract-browse-btn"
                      onPress={() => void browseExtractDest()}
                      class="shrink-0"
                    />
                  </View>
                  <If when={error()}>
                    {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                  </If>
                </View>
                <View class="flex-row items-center gap-2.5 pt-0.5">
                  <Switch
                    checked={showExtractedFiles()}
                    onChange={({ checked }) => showExtractedFiles.set(checked)}
                    accessibilityLabel={t("dialogs.extractShowFiles")}
                    testID="dialog-extract-show-switch"
                    trackClass="w-9 rounded-full bg-muted p-0.5 transition-colors checked:bg-primary"
                    thumbClass="size-3.5 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4.5"
                  />
                  <Text class="text-xs text-foreground">{t("dialogs.extractShowFiles")}</Text>
                </View>
              </View>
            </If>
          }
        >
          <View class="gap-2">
            <Text class="text-xs text-muted-foreground">
              {(() => {
                const dlg = singleDialog();
                return dlg?.kind === "archivePassword" ? dlg.archiveName : "";
              })()}
            </Text>
            <Field
              ref={(r) => (passwordInput = r)}
              label={t("dialogs.passwordLabel")}
              placeholder={t("dialogs.passwordPlaceholder")}
              value={password()}
              onChange={(v) => {
                password.set(v);
                if (error()) error.set(null);
              }}
              error={error()}
              masked
              returnKeyType="done"
              onSubmit={submit}
              testID="dialog-password-input"
            />
          </View>
        </If>
      </View>
    </Dialog>
  );
}
