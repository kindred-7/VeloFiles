// Opt-in Smart Collections, Folder Auto-Tidy Rules, Background Auto-Watch, Audit Log, and JSON I/O settings.
import { View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import { folderTitleFromPath, formatDate } from "../../format";
import { t } from "../../i18n";
import {
  clearTidyAuditLog,
  closeAllSmartTabs,
  deleteTidyRule,
  formatTidyActionSummary,
  openCreateSmartCollectionDialog,
  openCreateTidyRuleDialog,
  openEditTidyRuleDialog,
  openSmartRulesTransferDialog,
  openTidyDryRunForRule,
  resetDefaultSmartCollections,
  resetDefaultTidyRules,
  rollbackTidyAuditEntry,
  setSmartCollectionsEnabled,
  setSmartCollectionsMaxDepth,
  setSmartCollectionsMaxResults,
  setTidyAutoWatchDebounceSec,
  setTidyAutoWatchEnabled,
  setTidyBannerEnabled,
  smartCollections,
  smartCollectionsEnabled,
  smartCollectionsMaxDepth,
  smartCollectionsMaxResults,
  stopTidyAutoWatch,
  tidyAuditLog,
  tidyAutoWatchDebounceSec,
  tidyAutoWatchEnabled,
  tidyBannerEnabled,
  tidyRuleDisplayName,
  tidyRules,
  toggleTidyRuleAutoWatch,
  toggleTidyRuleEnabled,
} from "../../store";
import { Badge, Button, Icon, IconButton, MOTION_CLASSES, Text, TooltipBubble, TruncatedText } from "../../ui";
import {
  OptionChip,
  SettingCard,
  SMART_COLLECTIONS_KEYWORDS,
  type ShowCardFn,
} from "./settingsShared";

const DEPTH_PRESETS = [2, 3, 4, 6, 8] as const;
const LIMIT_PRESETS = [500, 1000, 2000, 5000] as const;
const DEBOUNCE_PRESETS = [2, 4, 6, 10] as const;

export function SettingsSmartSection(props: { showCard: ShowCardFn }) {
  return (
    <If when={props.showCard("smart", SMART_COLLECTIONS_KEYWORDS)}>
      <View class="gap-4">
        <SettingCard
          title={t("settings.smart.title")}
          description={t("settings.smart.desc")}
          right={
            <Switch
              testID="settings-smart-toggle"
              checked={smartCollectionsEnabled()}
              onChange={({ checked }) => {
                setSmartCollectionsEnabled(checked);
                if (!checked) {
                  stopTidyAutoWatch();
                  closeAllSmartTabs();
                }
              }}
              accessibilityLabel={t("settings.smart.enableA11y")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />

        <If when={smartCollectionsEnabled()}>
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

          {/* Phase 3: Opt-in Hazel-style Background Auto-Watch */}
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
              </View>
            </If>
          </SettingCard>

          <SettingCard
            title={t("settings.smart.tidyRulesTitle")}
            description={t("settings.smart.tidyRulesDesc")}
            right={
              <Badge
                label={t("settings.smart.tidyRulesCount", {
                  count: tidyRules().length,
                })}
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
                    {(rule) => (
                      <View
                        testID={`settings-tidy-rule-${rule().id}`}
                        class="flex-row items-center gap-2.5 rounded-(--radius) border border-border bg-background/60 px-3 py-2"
                      >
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
                            text={formatTidyActionSummary(rule().action)}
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
                            icon="trash-2"
                            size="xs"
                            tooltip={t("common.delete")}
                            accessibilityLabel={t("common.delete")}
                            onPress={() => deleteTidyRule(rule().id)}
                          />
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              <View class="flex-row flex-wrap gap-2">
                <Button
                  testID="settings-tidy-new-btn"
                  label={t("tidyRules.newRule")}
                  icon="plus"
                  variant="outline"
                  size="sm"
                  onPress={() => openCreateTidyRuleDialog()}
                />
                <Button
                  testID="settings-tidy-reset-btn"
                  label={t("tidyRules.resetDefaults")}
                  icon="rotate-ccw"
                  variant="ghost"
                  size="sm"
                  onPress={resetDefaultTidyRules}
                />
              </View>
            </View>
          </SettingCard>

          {/* Phase 3: Execution Audit Log & One-Click Rollback */}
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

          <SettingCard
            title={t("settings.smart.scanDefaultsTitle")}
            description={t("settings.smart.scanDefaultsDesc")}
          >
            <View class="gap-3">
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("settings.smart.maxDepthLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={DEPTH_PRESETS} key={(d) => d}>
                    {(d) => (
                      <OptionChip
                        label={t("settings.smart.depthOption", { depth: d() })}
                        a11y={t("settings.smart.depthOption", { depth: d() })}
                        selected={smartCollectionsMaxDepth() === d()}
                        onPress={() => setSmartCollectionsMaxDepth(d())}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("settings.smart.maxResultsLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={LIMIT_PRESETS} key={(n) => n}>
                    {(n) => (
                      <OptionChip
                        label={String(n())}
                        a11y={t("settings.smart.maxResultsA11y", { count: n() })}
                        selected={smartCollectionsMaxResults() === n()}
                        onPress={() => setSmartCollectionsMaxResults(n())}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </View>
          </SettingCard>

          <SettingCard
            title={t("settings.smart.manageTitle")}
            description={t("settings.smart.manageDesc")}
            right={
              <Badge
                label={t("settings.smart.countBadge", {
                  count: smartCollections().length,
                })}
              />
            }
          >
            <View class="flex-row flex-wrap gap-2">
              <Button
                testID="settings-smart-new-btn"
                label={t("smartCollections.newCollection")}
                icon="plus"
                variant="outline"
                size="sm"
                onPress={() => openCreateSmartCollectionDialog()}
              />
              <Button
                testID="settings-rules-export-btn"
                label={t("tidyRules.transfer.exportBtn")}
                icon="external-link"
                variant="outline"
                size="sm"
                onPress={() => openSmartRulesTransferDialog("export")}
              />
              <Button
                testID="settings-rules-import-btn"
                label={t("tidyRules.transfer.importBtn")}
                icon="folder-input"
                variant="outline"
                size="sm"
                onPress={() => openSmartRulesTransferDialog("import")}
              />
              <Button
                testID="settings-smart-reset-btn"
                label={t("smartCollections.resetDefaults")}
                icon="rotate-ccw"
                variant="ghost"
                size="sm"
                onPress={resetDefaultSmartCollections}
              />
            </View>
          </SettingCard>
        </If>
      </View>
    </If>
  );
}
