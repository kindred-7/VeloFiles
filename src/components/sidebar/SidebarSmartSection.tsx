// Standalone collapsible Smart Collections (`smart://`) section in the Sidebar (opt-in via Settings).
import { signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "../../i18n";
import {
  currentPath,
  deleteSmartCollection,
  duplicateSmartCollection,
  formatSmartCollectionSummary,
  HOME_VIEW_PATH,
  navigate,
  openCreateSmartCollectionDialog,
  openEditSmartCollectionDialog,
  openExplorerWindow,
  openNewTab,
  resetDefaultSmartCollections,
  smartCollectionDisplayName,
  smartCollections,
  smartCollectionsEnabled,
  smartViewPath,
} from "../../store";
import {
  ContextMenu,
  Icon,
  IconButton,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Separator,
  Text,
  TooltipBubble,
  TruncatedText,
} from "../../ui";
import { SectionHeader } from "./sidebarShared";

export function SidebarSmartSection() {
  const sectionOpen = signal(true);

  return (
    <If when={smartCollectionsEnabled()}>
      <View testID="sidebar-smart-section" class="gap-0.5">
        <View class="flex-row items-center">
          <SectionHeader
            title={t("sidebar.smartCollections")}
            expanded={sectionOpen()}
            onToggle={() => sectionOpen.update((v) => !v)}
          />
          <IconButton
            testID="sidebar-smart-add-btn"
            icon="plus"
            size="xs"
            tooltip={t("smartCollections.newCollection")}
            accessibilityLabel={t("smartCollections.newCollection")}
            onPress={() => openCreateSmartCollectionDialog()}
            class="size-6 shrink-0"
          />
        </View>

        <If when={sectionOpen()}>
          <View class="gap-0.5 pt-0.5">
            <If
              when={smartCollections().length > 0}
              else={
                <View class="gap-1 px-2 py-1">
                  <Text class="text-[11px] text-muted-foreground">
                    {t("smartCollections.sidebarEmpty")}
                  </Text>
                  <BaseButton
                    testID="sidebar-smart-reset-btn"
                    accessibilityLabel={t("smartCollections.resetDefaults")}
                    onPress={resetDefaultSmartCollections}
                    class={`h-6 self-start flex-row items-center gap-1 rounded-(--radius) px-1.5 hover:bg-sidebar-accent active:bg-accent focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Icon name="rotate-ccw" size={11} tone="primary" />
                    <Text class="text-[11px] font-medium text-primary">
                      {t("smartCollections.resetDefaults")}
                    </Text>
                  </BaseButton>
                </View>
              }
            >
              <Each of={smartCollections()} key={(col) => col.id}>
                {(col) => {
                  const targetPath = () => smartViewPath(col().id);
                  const active = () => currentPath() === targetPath();
                  const label = () => smartCollectionDisplayName(col());
                  const tip = () => formatSmartCollectionSummary(col());
                  return (
                    <ContextMenu
                      trigger={
                        <BaseButton
                          selected={active()}
                          accessibilityLabel={label()}
                          testID={`sidebar-smart-${col().id}`}
                          onPress={() => navigate(targetPath())}
                          class={`h-7 flex-row items-center gap-2 rounded-(--radius) px-2 focus-visible:outline-none ${
                            active()
                              ? "bg-accent"
                              : "hover:bg-sidebar-accent active:bg-accent"
                          } ${MOTION_CLASSES.hoverWash}`}
                        >
                          <Icon
                            name={col().icon}
                            size={14}
                            tone={active() ? "primary" : "muted"}
                          />
                          <TruncatedText
                            text={label()}
                            class={`flex-1 truncate text-[13px] ${
                              active()
                                ? "font-semibold text-foreground"
                                : "text-sidebar-foreground"
                            }`}
                          />
                          <TooltipBubble label={tip()} />
                        </BaseButton>
                      }
                    >
                      <MenuItem
                        label={t("common.open")}
                        icon="folder-open"
                        onSelect={() => navigate(targetPath())}
                      />
                      <MenuItem
                        label={t("common.openInNewTab")}
                        icon="plus"
                        onSelect={() => openNewTab(targetPath())}
                      />
                      <MenuItem
                        label={t("common.openInNewWindow")}
                        icon="app-window"
                        onSelect={() => openExplorerWindow({ initialPath: targetPath() })}
                      />
                      <MenuSeparator />
                      <MenuItem
                        label={t("smartCollections.editRules")}
                        icon="sliders-horizontal"
                        onSelect={() => openEditSmartCollectionDialog(col().id)}
                      />
                      <MenuItem
                        label={t("smartCollections.duplicate")}
                        icon="copy"
                        onSelect={() => {
                          const copy = duplicateSmartCollection(col().id);
                          if (copy) navigate(smartViewPath(copy.id));
                        }}
                      />
                      <MenuSeparator />
                      <MenuItem
                        label={t("common.delete")}
                        icon="trash-2"
                        destructive
                        onSelect={() => {
                          const wasActive = currentPath() === targetPath();
                          deleteSmartCollection(col().id);
                          if (wasActive) navigate(HOME_VIEW_PATH);
                        }}
                      />
                    </ContextMenu>
                  );
                }}
              </Each>
            </If>
          </View>
        </If>
      </View>
      <Separator class="my-0" />
    </If>
  );
}
