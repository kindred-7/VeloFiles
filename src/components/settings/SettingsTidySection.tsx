// Opt-in Folder Auto-Tidy Rules, Background Auto-Watch, Audit Log, and JSON I/O settings section.
import { signal, View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import { folderTitleFromPath, formatDate } from "../../format";
import { t } from "../../i18n";
import {
  clearTidyAuditLog,
  formatTidyRuleActionsSummary,
  openCreateTidyRuleDialog,
  openEditTidyRuleDialog,
  openSmartRulesTransferDialog,
  openTidyDryRunForRule,
  reorderTidyRule,
  requestDeleteTidyRule,
  rollbackTidyAuditEntry,
  setTidyAutoWatchDebounceSec,
  setTidyAutoWatchEnabled,
  setTidyAutoWatchNotify,
  setTidyBannerEnabled,
  setTidyEnabled,
  stopTidyAutoWatch,
  tidyAuditLog,
  tidyAutoWatchDebounceSec,
  tidyAutoWatchEnabled,
  tidyAutoWatchNotify,
  tidyBannerEnabled,
  tidyEnabled,
  tidyRuleDisplayName,
  tidyRules,
  toggleTidyRuleAutoWatch,
  toggleTidyRuleEnabled,
} from "../../store";
import { Badge, Button, Icon, IconButton, MOTION_CLASSES, Text, TooltipBubble, TruncatedText } from "../../ui";
import {
  AUTO_TIDY_KEYWORDS,
  OptionChip,
  SettingCard,
  type ShowCardFn,
} from "./settingsShared";

const DEBOUNCE_PRESETS = [2, 4, 6, 10] as const;
const RULE_ROW_PITCH = 62; // h-14 (56px) + gap-1.5 (6px)

export function SettingsTidySection(props: { showCard: ShowCardFn }) {
  const draggingRuleId = signal<string | null>(null);
  const draggingRuleOffsetY = signal(0);
  let dragStartPageY = 0;
  let dragOriginIdx = 0;

  return (
    <If when={props.showCard("tidy", AUTO_TIDY_KEYWORDS)}>
      <View class="gap-4">
        <SettingCard
          title={t("settings.tidy.title")}
          description={t("settings.tidy.desc")}
          right={
            <Switch
              testID="settings-tidy-toggle"
              checked={tidyEnabled()}
              onChange={({ checked }) => {
                setTidyEnabled(checked);
                if (!checked) {
                  stopTidyAutoWatch();
                }
              }}
              accessibilityLabel={t("settings.tidy.enableA11y")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />

        <If when={tidyEnabled()}>
          <SettingCard
            title={t("settings.smart.tidyBannerTitle")}
            description={t("settings.smart.tidyBannerDesc")}
            right={
              <Switch
                testID="settings-tidy-banner-toggle"
                checked={tidyBannerEnabled()}
                onChange={({ checked }) => setTidyBannerEnabled(checked)}
                accessibilityLabel={t("settings.smart.tidyBannerA11y")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            }
          />

          <SettingCard
            title={t("settings.smart.autoWatchTitle")}
            description={t("settings.smart.autoWatchDesc")}
            right={
              <Switch
                testID="settings-tidy-autowatch-toggle"
                checked={tidyAutoWatchEnabled()}
                onChange={({ checked }) => {
                  setTidyAutoWatchEnabled(checked);
                  if (!checked) stopTidyAutoWatch();
                }}
                accessibilityLabel={t("settings.smart.autoWatchA11y")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            }
          >
            <If when={tidyAutoWatchEnabled()}>
              <View class="gap-2 border-t border-border pt-3">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("settings.smart.autoWatchDebounceLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={DEBOUNCE_PRESETS} key={(sec) => sec}>
                    {(sec) => (
                      <OptionChip
                        label={t("settings.smart.secondsOption", { secs: sec() })}
                        a11y={t("settings.smart.secondsOption", { secs: sec() })}
                        selected={tidyAutoWatchDebounceSec() === sec()}
                        onPress={() => setTidyAutoWatchDebounceSec(sec())}
                      />
                    )}
                  </Each>
                </View>
                <Text class="text-[11px] text-muted-foreground">
                  {t("settings.smart.autoWatchSafetyHint")}
                </Text>
                <View class="flex-row items-center justify-between gap-3 border-t border-border/60 pt-2.5">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("settings.smart.autoWatchNotifyLabel")}
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {t("settings.smart.autoWatchNotifyHint")}
                    </Text>
                  </View>
                  <Switch
                    testID="settings-tidy-autowatch-notify-toggle"
                    checked={tidyAutoWatchNotify()}
                    onChange={({ checked }) => setTidyAutoWatchNotify(checked)}
                    accessibilityLabel={t("settings.smart.autoWatchNotifyLabel")}
                    trackClass="w-9 rounded-full bg-muted p-0.5 checked:bg-primary"
                    thumbClass="size-3.5 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4"
                  />
                </View>
              </View>
            </If>
          </SettingCard>

          <SettingCard
            title={t("settings.smart.tidyRulesTitle")}
            description={t("settings.smart.tidyRulesDesc")}
            right={
              <Button
                testID="settings-tidy-new-btn"
                label={t("tidyRules.newRule")}
                icon="plus"
                variant="outline"
                size="sm"
                onPress={() => openCreateTidyRuleDialog()}
              />
            }
          >
            <View class="gap-3">
              <If
                when={tidyRules().length > 0}
                else={
                  <Text class="text-xs text-muted-foreground">
                    {t("settings.smart.tidyRulesEmpty")}
                  </Text>
                }
              >
                <View class="gap-1.5">
                  <Each of={tidyRules()} key={(r) => r.id}>
                    {(rule) => {
                      const isDragging = () => draggingRuleId() === rule().id;
                      const isMulti = () => tidyRules().length > 1;
                      return (
                        <View
                          testID={`settings-tidy-rule-${rule().id}`}
                          style={{
                            zIndex: isDragging() ? 10 : 0,
                            transform: isDragging()
                              ? [{ translateY: draggingRuleOffsetY() }]
                              : undefined,
                          }}
                          class={`h-14 flex-row items-center gap-2 rounded-(--radius) border px-2.5 ${
                            isDragging()
                              ? "border-primary bg-accent shadow-md"
                              : "border-border bg-background/60"
                          }`}
                        >
                          <If when={isMulti()}>
                            <View
                              testID={`settings-tidy-drag-${rule().id}`}
                              focusable
                              accessibilityLabel={t("tidyRules.dragRuleA11y", {
                                name: tidyRuleDisplayName(rule()),
                              })}
                              style={{ cursor: isDragging() ? "grabbing" : "grab" }}
                              onStartShouldSetResponder={() => tidyRules().length > 1}
                              onMoveShouldSetResponder={() => tidyRules().length > 1}
                              onResponderTerminationRequest={() => false}
                              onResponderGrant={(e) => {
                                dragStartPageY = e.pageY;
                                dragOriginIdx = tidyRules().findIndex((r) => r.id === rule().id);
                                draggingRuleId.set(rule().id);
                                draggingRuleOffsetY.set(0);
                                return true;
                              }}
                              onResponderMove={(e) => {
                                const list = tidyRules();
                                if (list.length <= 1) return;
                                const dy = e.pageY - dragStartPageY;
                                const targetIdx = Math.max(
                                  0,
                                  Math.min(
                                    list.length - 1,
                                    dragOriginIdx + Math.round(dy / RULE_ROW_PITCH),
                                  ),
                                );
                                reorderTidyRule(rule().id, targetIdx);
                                const residual = dy - (targetIdx - dragOriginIdx) * RULE_ROW_PITCH;
                                draggingRuleOffsetY.set(
                                  Math.max(
                                    -RULE_ROW_PITCH * 0.6,
                                    Math.min(RULE_ROW_PITCH * 0.6, residual),
                                  ),
                                );
                              }}
                              onResponderRelease={() => {
                                draggingRuleId.set(null);
                                draggingRuleOffsetY.set(0);
                              }}
                              onResponderTerminate={() => {
                                draggingRuleId.set(null);
                                draggingRuleOffsetY.set(0);
                              }}
                              onKeyDown={(e) => {
                                const curIdx = tidyRules().findIndex((r) => r.id === rule().id);
                                if (curIdx < 0) return;
                                if (e.key === "ArrowUp") {
                                  reorderTidyRule(rule().id, curIdx - 1);
                                } else if (e.key === "ArrowDown") {
                                  reorderTidyRule(rule().id, curIdx + 1);
                                }
                              }}
                              class="h-full w-5 shrink-0 items-center justify-center opacity-55 hover:opacity-100 focus-visible:outline-none"
                            >
                              <Icon name="grip-vertical" size={14} tone="muted" />
                            </View>
                          </If>
                          <Switch
                            checked={rule().enabled}
                            onChange={({ checked }) => toggleTidyRuleEnabled(rule().id, checked)}
                            accessibilityLabel={tidyRuleDisplayName(rule())}
                            trackClass="w-8 rounded-full bg-muted p-0.5 checked:bg-primary"
                            thumbClass="size-3 rounded-full bg-card shadow-xs transition-transform checked:translate-x-4"
                          />
                          <View class="flex-1 min-w-0 gap-0.5">
                            <View class="min-w-0 flex-row items-center gap-1.5">
                              <TruncatedText
                                text={tidyRuleDisplayName(rule())}
                                class={`min-w-0 shrink truncate text-xs font-medium ${
                                  rule().enabled ? "text-foreground" : "text-muted-foreground"
                                }`}
                              />
                              <Badge
                                label={folderTitleFromPath(rule().targetFolder)}
                                class="shrink-0"
                              />
                              <If when={tidyAutoWatchEnabled() && rule().autoWatch}>
                                <Badge
                                  label={t("tidyRules.autoWatchBadge")}
                                  class="shrink-0"
                                />
                              </If>
                            </View>
                            <TruncatedText
                              text={formatTidyRuleActionsSummary(rule())}
                              class="truncate text-[11px] text-muted-foreground"
                            />
                          </View>
                          <View class="shrink-0 flex-row items-center gap-1">
                            <If when={tidyAutoWatchEnabled()}>
                              <BaseButton
                                testID={`settings-tidy-autowatch-rule-${rule().id}`}
                                selected={Boolean(rule().autoWatch)}
                                tooltip={
                                  <TooltipBubble
                                    label={
                                      rule().autoWatch
                                        ? t("tidyRules.disableRuleAutoWatch")
                                        : t("tidyRules.enableRuleAutoWatch")
                                    }
                                  />
                                }
                                accessibilityLabel={
                                  rule().autoWatch
                                    ? t("tidyRules.disableRuleAutoWatch")
                                    : t("tidyRules.enableRuleAutoWatch")
                                }
                                onPress={() => toggleTidyRuleAutoWatch(rule().id, !rule().autoWatch)}
                                class={`size-6 items-center justify-center rounded-(--radius) focus-visible:outline-2 focus-visible:outline-ring ${
                                  rule().autoWatch
                                    ? "bg-primary/15 hover:bg-primary/25"
                                    : "hover:bg-muted active:bg-accent"
                                } ${MOTION_CLASSES.hoverWash}`}
                              >
                                <Icon
                                  name="zap"
                                  size={13}
                                  tone={rule().autoWatch ? "primary" : "muted"}
                                />
                              </BaseButton>
                            </If>
                            <IconButton
                              icon="eye"
                              size="xs"
                              tooltip={t("tidyRules.previewPlan")}
                              accessibilityLabel={t("tidyRules.previewPlan")}
                              onPress={() => void openTidyDryRunForRule(rule().id)}
                            />
                            <IconButton
                              icon="pencil"
                              size="xs"
                              tooltip={t("tidyRules.editRule")}
                              accessibilityLabel={t("tidyRules.editRule")}
                              onPress={() => openEditTidyRuleDialog(rule().id)}
                            />
                            <IconButton
                              testID={`settings-tidy-del-${rule().id}`}
                              icon="trash-2"
                              size="xs"
                              tooltip={t("common.delete")}
                              accessibilityLabel={t("common.delete")}
                              onPress={() => requestDeleteTidyRule(rule().id)}
                            />
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
                <If when={tidyRules().length > 1}>
                  <Text class="text-[11px] text-muted-foreground">
                    {t("settings.smart.tidyRulesOrderHint")}
                  </Text>
                </If>
              </If>

              <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
                <View class="flex-row flex-wrap items-center gap-2">
                  <Button
                    testID="settings-rules-export-btn"
                    label={t("tidyRules.transfer.exportBtn")}
                    icon="external-link"
                    variant="outline"
                    size="sm"
                    onPress={() => openSmartRulesTransferDialog("export", { scope: "tidy" })}
                  />
                  <Button
                    testID="settings-rules-import-btn"
                    label={t("tidyRules.transfer.importBtn")}
                    icon="folder-input"
                    variant="outline"
                    size="sm"
                    onPress={() => openSmartRulesTransferDialog("import", { scope: "tidy" })}
                  />
                </View>
                <Badge
                  label={t("settings.smart.tidyRulesCount", {
                    count: tidyRules().length,
                  })}
                />
              </View>
            </View>
          </SettingCard>

          <SettingCard
            title={t("settings.smart.auditTitle")}
            description={t("settings.smart.auditDesc")}
            right={
              tidyAuditLog().length > 0 ? (
                <Button
                  testID="settings-tidy-clear-audit-btn"
                  label={t("common.clearAll")}
                  variant="ghost"
                  size="xs"
                  onPress={clearTidyAuditLog}
                />
              ) : undefined
            }
          >
            <If
              when={tidyAuditLog().length > 0}
              else={
                <Text class="text-xs text-muted-foreground">
                  {t("settings.smart.auditEmpty")}
                </Text>
              }
            >
              <View class="gap-1.5">
                <Each of={tidyAuditLog().slice(0, 10)} key={(log) => log.id}>
                  {(log) => {
                    const canRollback = () =>
                      !log().rolledBack &&
                      (log().pairs.length > 0 || (log().tagOps?.length ?? 0) > 0);
                    return (
                      <View
                        testID={`settings-audit-row-${log().id}`}
                        class="flex-row items-center justify-between gap-2 rounded-(--radius) border border-border bg-background/60 px-3 py-2"
                      >
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="min-w-0 flex-row items-center gap-1.5">
                            <Badge
                              label={
                                log().trigger === "auto"
                                  ? t("tidyRules.triggerAuto")
                                  : t("tidyRules.triggerManual")
                              }
                              class="shrink-0"
                            />
                            <TruncatedText
                              text={t("tidyRules.auditRowSummary", {
                                count: log().appliedCount,
                                folder: folderTitleFromPath(log().folderPath),
                              })}
                              class="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                            />
                          </View>
                          <Text class="truncate text-[11px] text-muted-foreground tabular-nums">
                            {formatDate(log().timestampMs)}
                            {log().ruleNames.length > 0 ? ` · ${log().ruleNames.join(", ")}` : ""}
                          </Text>
                        </View>
                        <If
                          when={canRollback()}
                          else={
                            <If when={log().rolledBack}>
                              <Badge label={t("tidyRules.rolledBackBadge")} class="shrink-0" />
                            </If>
                          }
                        >
                          <Button
                            testID={`settings-audit-rollback-${log().id}`}
                            label={t("tidyRules.rollbackBtn")}
                            icon="undo-2"
                            variant="outline"
                            size="xs"
                            onPress={() => void rollbackTidyAuditEntry(log().id)}
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </SettingCard>
        </If>
      </View>
    </If>
  );
}
