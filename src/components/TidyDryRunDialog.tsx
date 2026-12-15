// Dry-Run preview dialog showing every planned Auto-Tidy action before applying with atomic Ctrl+Z undo.
import { effect, Scroll, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { folderTitleFromPath } from "../format";
import { t } from "../i18n";
import {
  closeTidyDryRunDialog,
  commitTidyDryRunDialog,
  normalizePathKey,
  tagDef,
  tidyDryRunDialog,
  type TidyPlanItem,
} from "../store";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Icon,
  MOTION_CLASSES,
  Text,
  TruncatedText,
} from "../ui";

function formatRelativeTarget(destPath: string, folderPath: string): string {
  const normDest = destPath.replace(/\//g, "\\");
  const normBase = folderPath.replace(/\//g, "\\").replace(/\\+$/, "");
  if (normalizePathKey(normDest).startsWith(`${normalizePathKey(normBase)}\\`)) {
    return normDest.slice(normBase.length + 1);
  }
  return normDest;
}

function describeTarget(item: TidyPlanItem, folderPath: string): string {
  const parts: string[] = [];
  if (item.extractDestDir) {
    parts.push(formatRelativeTarget(item.extractDestDir, folderPath));
  } else if (item.destPath) {
    parts.push(formatRelativeTarget(item.destPath, folderPath));
  } else if (item.newName) {
    parts.push(item.newName);
  }
  if (item.tagColors && item.tagColors.length > 0 && !item.willTrash) {
    parts.push(item.tagColors.map((c) => `+${t(`tags.${c}`)}`).join(" "));
  }
  if (item.willTrash) {
    parts.push(t("common.recycleBin"));
  }
  return parts.length > 0 ? `→ ${parts.join(" · ")}` : "";
}

export function TidyDryRunDialog() {
  const selectedIds = signal<Set<string>>(new Set());

  effect(() => {
    const dlg = tidyDryRunDialog();
    const plan = dlg?.plan;
    if (!plan) {
      selectedIds.set(new Set());
      return;
    }
    selectedIds.set(new Set(plan.items.filter((i) => !i.willSkip).map((i) => i.id)));
  });

  const dlg = () => tidyDryRunDialog();
  const plan = () => dlg()?.plan ?? null;
  const items = () => plan()?.items ?? [];
  const selectedCount = () => selectedIds().size;
  const executing = () => Boolean(dlg()?.executing);

  const toggleItem = (id: string) => {
    selectedIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAll = () => {
    selectedIds.set(new Set(items().map((i) => i.id)));
  };

  const deselectAll = () => {
    selectedIds.set(new Set());
  };

  return (
    <Dialog
      open={Boolean(dlg())}
      onOpenChange={(open) => {
        if (!open) closeTidyDryRunDialog();
      }}
      title={t("tidyRules.dryRun.title", {
        folder: dlg()?.folderPath ? folderTitleFromPath(dlg()!.folderPath) : "",
      })}
      description={t("tidyRules.dryRun.desc")}
      class="w-[680px]"
      testID="tidy-dryrun-dialog"
      footer={
        <>
          <Button
            label={t("common.cancel")}
            variant="ghost"
            size="sm"
            disabled={executing()}
            onPress={closeTidyDryRunDialog}
          />
          <Button
            testID="tidy-dryrun-apply-btn"
            label={
              executing()
                ? t("common.working")
                : t("tidyRules.dryRun.applyBtn", { count: selectedCount() })
            }
            icon="sparkles"
            variant="primary"
            size="sm"
            disabled={executing() || Boolean(dlg()?.loading) || selectedCount() === 0}
            onPress={() => void commitTidyDryRunDialog(selectedIds())}
          />
        </>
      }
    >
      <View class="gap-3">
        <If when={dlg()?.loading}>
          <View class="items-center justify-center gap-2 py-10">
            <Icon name="loader-circle" size={18} tone="primary" class="animate-spin" />
            <Text class="text-xs text-muted-foreground">{t("tidyRules.dryRun.scanning")}</Text>
          </View>
        </If>

        <If when={dlg()?.error}>
          {(err) => (
            <View class="flex-row items-center gap-2 rounded-(--radius) border border-destructive/40 bg-destructive/10 px-3 py-2">
              <Icon name="alert-circle" size={14} tone="destructive" class="shrink-0" />
              <Text class="flex-1 text-xs text-destructive">{err()}</Text>
            </View>
          )}
        </If>

        <If when={!dlg()?.loading ? plan() : null}>
          {(p) => (
            <If
              when={p().items.length > 0}
              else={
                <View class="py-6">
                  <EmptyState
                    icon="sparkles"
                    title={t("tidyRules.dryRun.emptyTitle")}
                    description={t("tidyRules.dryRun.emptyDesc")}
                  />
                </View>
              }
            >
              <>
                {/* Top selection summary bar */}
                <View class="flex-row items-center justify-between gap-2 rounded-(--radius) border border-border bg-background/60 px-3 py-1.5">
                  <Text class="text-xs text-muted-foreground tabular-nums">
                    {t("tidyRules.dryRun.summary", {
                      selected: selectedCount(),
                      total: p().items.length,
                    })}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <Button
                      label={t("tidyRules.dryRun.selectAll")}
                      variant="ghost"
                      size="xs"
                      onPress={selectAll}
                    />
                    <Button
                      label={t("tidyRules.dryRun.deselectAll")}
                      variant="ghost"
                      size="xs"
                      onPress={deselectAll}
                    />
                  </View>
                </View>

                {/* Scrollable preview rows */}
                <Scroll class="max-h-[400px]" contentClass="gap-1 pr-1">
                  <Each of={p().items} key={(item) => item.id}>
                    {(item) => {
                      const checked = () => selectedIds().has(item().id);
                      const targetText = () => describeTarget(item(), p().folderPath);
                      return (
                        <BaseButton
                          testID={`tidy-plan-row-${item().entry.name}`}
                          selected={checked()}
                          accessibilityLabel={`${item().entry.name} ${targetText()}`}
                          onPress={() => toggleItem(item().id)}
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

                          <Icon
                            name={item().entry.isDir ? "folder" : "file"}
                            size={14}
                            tone={item().entry.isDir ? "folder" : "muted"}
                            class="shrink-0"
                          />

                          <View class="flex-1 min-w-0 gap-0.5">
                            <View class="min-w-0 flex-row items-center gap-2">
                              <TruncatedText
                                text={item().entry.name}
                                class="min-w-0 shrink truncate text-xs font-medium text-foreground"
                              />
                              <Each of={item().actions} key={(a, i) => `${a.kind}-${i}`}>
                                {(act) => (
                                  <Badge
                                    label={t(`tidyRules.actionKinds.${act().kind}`)}
                                    class="shrink-0"
                                  />
                                )}
                              </Each>
                              <If when={(item().tagColors?.length ?? 0) > 0}>
                                <Each of={item().tagColors ?? []} key={(c) => c}>
                                  {(color) => (
                                    <View
                                      style={{ backgroundColor: tagDef(color()).hex }}
                                      class="size-2.5 shrink-0 rounded-full"
                                    />
                                  )}
                                </Each>
                              </If>
                              <If when={item().conflict}>
                                <Text class="shrink-0 rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                                  {item().willSkip
                                    ? t("tidyRules.dryRun.conflictSkip")
                                    : t("tidyRules.dryRun.conflictExists")}
                                </Text>
                              </If>
                            </View>
                            <View class="min-w-0 flex-row items-center gap-2">
                              <TruncatedText
                                text={targetText()}
                                class="min-w-0 flex-1 truncate text-[11px] text-primary"
                              />
                              <Text class="shrink-0 text-[10px] text-muted-foreground">
                                {item().ruleName}
                              </Text>
                            </View>
                          </View>
                        </BaseButton>
                      );
                    }}
                  </Each>
                </Scroll>

                <Text class="text-[11px] text-muted-foreground">
                  {t("tidyRules.dryRun.undoHint")}
                </Text>
              </>
            </If>
          )}
        </If>
      </View>
    </Dialog>
  );
}
