// Opt-in dynamic Smart Collections (`smart://`) settings section with unified CRUD management.
import { View } from "nsh";
import { Switch } from "nsh/base";
import { folderTitleFromPath } from "../../format";
import { t } from "../../i18n";
import {
  activeSmartConditions,
  closeAllSmartTabs,
  duplicateSmartCollection,
  formatSmartConditionSummary,
  openCreateSmartCollectionDialog,
  openEditSmartCollectionDialog,
  openSmartRulesTransferDialog,
  requestDeleteSmartCollection,
  setSmartCollectionsDefaultRecursive,
  setSmartCollectionsEnabled,
  setSmartCollectionsMaxDepth,
  smartCollectionDisplayName,
  smartCollections,
  smartCollectionsDefaultRecursive,
  smartCollectionsEnabled,
  smartCollectionsMaxDepth,
  type SmartCollection,
} from "../../store";
import { Badge, Button, Icon, IconButton, Text, TruncatedText } from "../../ui";
import {
  OptionChip,
  SettingCard,
  SMART_COLLECTIONS_KEYWORDS,
  type ShowCardFn,
} from "./settingsShared";

const DEPTH_PRESETS = [1, 2, 3, 4] as const;

function formatCollectionScopeBadge(col: SmartCollection): string {
  const names = col.roots.map((r) => folderTitleFromPath(r)).filter(Boolean);
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  return `${names[0]} +${names.length - 1}`;
}

function formatCollectionConditionsLine(col: SmartCollection): string {
  const active = activeSmartConditions(col.conditions, col.selectConditions);
  if (active.length === 0) return t("smartCollections.allItems");
  const joiner = col.matchMode === "all" ? " · " : " / ";
  const head = active.slice(0, 2).map(formatSmartConditionSummary).join(joiner);
  return active.length > 2 ? `${head} +${active.length - 2}` : head;
}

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
            title={t("settings.smart.defaultRecursiveTitle")}
            description={t("settings.smart.defaultRecursiveDesc")}
            right={
              <Switch
                testID="settings-smart-recursive-toggle"
                checked={smartCollectionsDefaultRecursive()}
                onChange={({ checked }) => setSmartCollectionsDefaultRecursive(checked)}
                accessibilityLabel={t("settings.smart.defaultRecursiveA11y")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            }
          >
            <If when={smartCollectionsDefaultRecursive()}>
              <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("settings.smart.defaultDepthLabel")}
                </Text>
                <View class="flex-row items-center gap-1.5">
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
            </If>
          </SettingCard>

          <SettingCard
            title={t("settings.smart.manageTitle")}
            description={t("settings.smart.manageDesc")}
            right={
              <Button
                testID="settings-smart-new-btn"
                label={t("smartCollections.newCollection")}
                icon="plus"
                variant="outline"
                size="sm"
                onPress={() => openCreateSmartCollectionDialog()}
              />
            }
          >
            <View class="gap-3">
              <If
                when={smartCollections().length > 0}
                else={
                  <Text class="text-xs text-muted-foreground">
                    {t("smartCollections.sidebarEmpty")}
                  </Text>
                }
              >
                <View class="gap-1.5">
                  <Each of={smartCollections()} key={(c) => c.id}>
                    {(col) => {
                      const scopeLabel = () => formatCollectionScopeBadge(col());
                      return (
                        <View
                          testID={`settings-smart-col-${col().id}`}
                          class="flex-row items-center gap-2.5 rounded-(--radius) border border-border bg-background/60 px-3 py-2"
                        >
                          <View class="size-7 shrink-0 items-center justify-center rounded-(--radius) bg-primary/10">
                            <Icon name={col().icon} size={14} tone="primary" />
                          </View>
                          <View class="flex-1 min-w-0 gap-0.5">
                            <View class="min-w-0 flex-row items-center gap-1.5">
                              <TruncatedText
                                text={smartCollectionDisplayName(col())}
                                class="min-w-0 shrink truncate text-xs font-medium text-foreground"
                              />
                              <If when={scopeLabel().length > 0}>
                                <Badge label={scopeLabel()} class="shrink-0" />
                              </If>
                            </View>
                            <TruncatedText
                              text={formatCollectionConditionsLine(col())}
                              class="truncate text-[11px] text-muted-foreground"
                            />
                          </View>
                          <View class="shrink-0 flex-row items-center gap-1">
                            <IconButton
                              testID={`settings-smart-dup-${col().id}`}
                              icon="copy"
                              size="xs"
                              tooltip={t("smartCollections.duplicate")}
                              accessibilityLabel={t("smartCollections.duplicate")}
                              onPress={() => duplicateSmartCollection(col().id)}
                            />
                            <IconButton
                              testID={`settings-smart-edit-${col().id}`}
                              icon="pencil"
                              size="xs"
                              tooltip={t("smartCollections.editRules")}
                              accessibilityLabel={t("smartCollections.editRules")}
                              onPress={() => openEditSmartCollectionDialog(col().id)}
                            />
                            <IconButton
                              testID={`settings-smart-del-${col().id}`}
                              icon="trash-2"
                              size="xs"
                              tooltip={t("common.delete")}
                              accessibilityLabel={t("common.delete")}
                              onPress={() => requestDeleteSmartCollection(col().id)}
                            />
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
                <View class="flex-row flex-wrap items-center gap-2">
                  <Button
                    testID="settings-smart-export-btn"
                    label={t("tidyRules.transfer.exportBtn")}
                    icon="external-link"
                    variant="outline"
                    size="sm"
                    onPress={() => openSmartRulesTransferDialog("export", { scope: "smart" })}
                  />
                  <Button
                    testID="settings-smart-import-btn"
                    label={t("tidyRules.transfer.importBtn")}
                    icon="folder-input"
                    variant="outline"
                    size="sm"
                    onPress={() => openSmartRulesTransferDialog("import", { scope: "smart" })}
                  />
                </View>
                <Badge
                  label={t("settings.smart.countBadge", {
                    count: smartCollections().length,
                  })}
                />
              </View>
            </View>
          </SettingCard>
        </If>
      </View>
    </If>
  );
}
