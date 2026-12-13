// Opt-in Smart Collections & Folder Auto-Tidy Rules settings section.
import { View } from "nsh";
import { Switch } from "nsh/base";
import { folderTitleFromPath } from "../../format";
import { t } from "../../i18n";
import {
  closeAllSmartTabs,
  deleteTidyRule,
  formatTidyActionSummary,
  openCreateSmartCollectionDialog,
  openCreateTidyRuleDialog,
  openEditTidyRuleDialog,
  openTidyDryRunForRule,
  resetDefaultSmartCollections,
  resetDefaultTidyRules,
  setSmartCollectionsEnabled,
  setSmartCollectionsMaxDepth,
  setSmartCollectionsMaxResults,
  setTidyBannerEnabled,
  smartCollections,
  smartCollectionsEnabled,
  smartCollectionsMaxDepth,
  smartCollectionsMaxResults,
  tidyBannerEnabled,
  tidyRuleDisplayName,
  tidyRules,
  toggleTidyRuleEnabled,
} from "../../store";
import { Badge, Button, IconButton, Text, TruncatedText } from "../../ui";
import {
  OptionChip,
  SettingCard,
  SMART_COLLECTIONS_KEYWORDS,
  type ShowCardFn,
} from "./settingsShared";

const DEPTH_PRESETS = [2, 3, 4, 6, 8] as const;
const LIMIT_PRESETS = [500, 1000, 2000, 5000] as const;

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
                if (!checked) closeAllSmartTabs();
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
                          <View class="min-w-0 flex-row items-center gap-2">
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
                          </View>
                          <TruncatedText
                            text={formatTidyActionSummary(rule().action)}
                            class="truncate text-[11px] text-muted-foreground"
                          />
                        </View>
                        <View class="shrink-0 flex-row items-center gap-1">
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
