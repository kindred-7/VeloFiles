// Navigation sidebar composing Quick Access, Favorites/Tags, Cloud Drives, This PC tree, WSL, Trash, and Settings footer.
import { Scroll, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "../i18n";
import {
  activeDialog,
  currentPath,
  HOME_VIEW_PATH,
  isHomeView,
  isTrashView,
  keyboardZone,
  launcherOpen,
  navigate,
  openNewTab,
  openTrash,
  propertiesEntry,
  quickLookEntry,
  settingsOpen,
  smartCollectionDialog,
  smartRulesTransferDialog,
  tidyDryRunDialog,
  tidyRuleDialog,
  TRASH_VIEW_PATH,
  windowBackdrop,
} from "../store";
import { ContextMenu, Icon, MenuItem, MOTION_CLASSES, Separator, Text } from "../ui";
import { SidebarCloudSection } from "./sidebar/SidebarCloudSection";
import { SidebarFavoritesSection } from "./sidebar/SidebarFavoritesSection";
import { SidebarFooter } from "./sidebar/SidebarFooter";
import { SidebarQuickGrid } from "./sidebar/SidebarQuickGrid";
import { SidebarSmartSection } from "./sidebar/SidebarSmartSection";
import {
  normalizeSidebarPath,
  SidebarShortcutsKeymap,
} from "./sidebar/sidebarShared";
import { createSidebarShortcutDragController } from "./sidebar/sidebarShortcutDrag";
import { SidebarTreeSection } from "./sidebar/SidebarTreeSection";
import { SidebarWslSection } from "./sidebar/SidebarWslSection";

export function Sidebar() {
  const favoritesOpen = signal(true);
  const focusedShortcutPath = signal<string | null>(null);
  const extDragOverSidebar = signal(false);

  const drag = createSidebarShortcutDragController({
    ensureFavoritesOpen: () => {
      if (!favoritesOpen()) favoritesOpen.set(true);
    },
  });

  const sidebarOverlaysIdle = () =>
    !activeDialog() &&
    !smartCollectionDialog() &&
    !smartRulesTransferDialog() &&
    !tidyDryRunDialog() &&
    !tidyRuleDialog() &&
    !settingsOpen() &&
    !quickLookEntry() &&
    !propertiesEntry() &&
    !launcherOpen();

  const sidebarShortcutKeysActive = () =>
    sidebarOverlaysIdle() &&
    (keyboardZone() === "sidebar-favorites" || keyboardZone() === "sidebar-grid");

  const isShortcutCursor = (zone: "sidebar-favorites" | "sidebar-grid", path: string) =>
    keyboardZone() === zone &&
    focusedShortcutPath() !== null &&
    normalizeSidebarPath(focusedShortcutPath()!) === normalizeSidebarPath(path);

  return (
    <View
      onFileDragEnter={() => extDragOverSidebar.set(true)}
      onFileDragLeave={() => extDragOverSidebar.set(false)}
      onFileDrop={() => extDragOverSidebar.set(false)}
      class={windowBackdrop() !== "none" ? "flex-1 bg-sidebar/45" : "flex-1 bg-sidebar"}
    >
      <If when={sidebarShortcutKeysActive()}>
        <SidebarShortcutsKeymap
          focusedPath={() => focusedShortcutPath()}
          setFocusedPath={(p) => focusedShortcutPath.set(p)}
        />
      </If>

      <Scroll class="flex-1" contentClass="p-2 gap-2.5">
        {/* Arke-style Home pill button */}
        <BaseButton
          selected={isHomeView(currentPath())}
          accessibilityLabel={t("common.home")}
          onPress={() => navigate(HOME_VIEW_PATH)}
          class={`h-8 flex-row items-center gap-2.5 rounded-lg px-3 hover:bg-sidebar-accent active:bg-accent selected:bg-sidebar-accent focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
        >
          <Icon
            name="home"
            size={15}
            tone={isHomeView(currentPath()) ? "primary" : "folder"}
          />
          <Text
            class={`text-[13px] ${
              isHomeView(currentPath())
                ? "font-semibold text-foreground"
                : "text-sidebar-foreground"
            }`}
          >
            {t("common.home")}
          </Text>
        </BaseButton>

        {/* Draggable Quick Access Icon Grid (3 per row, interoperable with Favorites below) */}
        <SidebarQuickGrid
          drag={drag}
          isShortcutCursor={isShortcutCursor}
          onFocusShortcut={(p) => focusedShortcutPath.set(p)}
        />

        <Separator class="my-0" />

        {/* Draggable Favorites / Tags Tabbed Section */}
        <SidebarFavoritesSection
          drag={drag}
          favoritesOpen={() => favoritesOpen()}
          setFavoritesOpen={(open) => favoritesOpen.set(open)}
          toggleFavoritesOpen={() => favoritesOpen.update((v) => !v)}
          isExternalDragOver={() => extDragOverSidebar()}
          isShortcutCursor={isShortcutCursor}
          onFocusShortcut={(p) => focusedShortcutPath.set(p)}
        />

        {/* Opt-in Dynamic Smart Collections Section */}
        <SidebarSmartSection />

        {/* Cloud Drives (OneDrive, iCloud, Dropbox, Google Drive, Nutstore, etc.) */}
        <SidebarCloudSection />

        {/* This PC, Linux (WSL), and Recycle Bin (matching Windows 11 File Explorer) */}
        <View class="gap-0.5">
          <SidebarTreeSection overlaysIdle={sidebarOverlaysIdle} />
          <SidebarWslSection />

          {/* Recycle Bin inside scrollable navigation below system roots */}
          <View class="pt-1">
            <ContextMenu
              trigger={
                <BaseButton
                  selected={isTrashView(currentPath())}
                  accessibilityLabel={t("common.recycleBin")}
                  onPress={openTrash}
                  class={`h-7 flex-row items-center gap-2 rounded-(--radius) px-2 focus-visible:outline-none ${
                    isTrashView(currentPath())
                      ? "bg-accent"
                      : "hover:bg-sidebar-accent active:bg-accent"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Icon
                    name="trash-2"
                    size={14}
                    tone={isTrashView(currentPath()) ? "primary" : "muted"}
                  />
                  <Text
                    class={`flex-1 truncate text-[13px] ${
                      isTrashView(currentPath())
                        ? "font-semibold text-foreground"
                        : "text-sidebar-foreground"
                    }`}
                  >
                    {t("common.recycleBin")}
                  </Text>
                </BaseButton>
              }
            >
              <MenuItem label={t("common.open")} icon="trash-2" onSelect={openTrash} />
              <MenuItem
                label={t("common.openInNewTab")}
                icon="plus"
                onSelect={() => openNewTab(TRASH_VIEW_PATH)}
              />
            </ContextMenu>
          </View>
        </View>
      </Scroll>

      {/* Drag preview is rendered by the unified FileDragGhost overlay */}

      {/* Bottom Settings Footer aligned with StatusBar (h-8) and quiet update pill */}
      <SidebarFooter />
    </View>
  );
}
