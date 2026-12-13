// Opt-in Smart Collections & Automation settings section (mirrors DiskTree & Git opt-in toggles).
import { View } from "nsh";
import { Switch } from "nsh/base";
import { t } from "../../i18n";
import {
  closeAllSmartTabs,
  openCreateSmartCollectionDialog,
  resetDefaultSmartCollections,
  setSmartCollectionsEnabled,
  setSmartCollectionsMaxDepth,
  setSmartCollectionsMaxResults,
  smartCollections,
  smartCollectionsEnabled,
  smartCollectionsMaxDepth,
  smartCollectionsMaxResults,
} from "../../store";
import { Badge, Button, Text } from "../../ui";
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
