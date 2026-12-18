// Cloud Drives section (OneDrive, iCloud, Dropbox, Google Drive, Nutstore, etc.) in the Sidebar.
import { cleanup, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "../../i18n";
import {
  cloudDrives,
  currentPath,
  diskTreeEnabled,
  importDroppedFiles,
  isDropTargetHovered,
  isFavorite,
  navigate,
  openDiskTree,
  openExplorerWindow,
  openNewTab,
  registerDropTarget,
  toggleFavorite,
  unregisterDropTarget,
} from "../../store";
import {
  ContextMenu,
  Icon,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Separator,
  TooltipBubble,
  TruncatedText,
} from "../../ui";
import { cloudTone, normalizeSidebarPath, SectionHeader } from "./sidebarShared";

export function SidebarCloudSection() {
  const cloudOpen = signal(true);

  return (
    <If when={cloudDrives().length > 0}>
      <View testID="sidebar-cloud-section" class="gap-0.5">
        <View class="flex-row items-center">
          <SectionHeader
            title={t("sidebar.cloudDrives")}
            expanded={cloudOpen()}
            onToggle={() => cloudOpen.update((v) => !v)}
          />
        </View>
        <If when={cloudOpen()}>
          <View class="gap-0.5 pt-0.5">
            <Each of={cloudDrives()} key={(item) => item.path.toLowerCase()}>
              {(item) => {
                const active = () =>
                  normalizeSidebarPath(currentPath()) === normalizeSidebarPath(item().path);
                const dropId = `sidebar-cloud:${item().path.toLowerCase()}`;
                cleanup(() => unregisterDropTarget(dropId));
                const external = signal(false);
                const dropHovered = () => external() || isDropTargetHovered(dropId);
                return (
                  <ContextMenu
                    trigger={
                      <View
                        testID="vf-drop-cloud"
                        onFileDragEnter={() => external.set(true)}
                        onFileDragLeave={() => external.set(false)}
                        onFileDrop={(e) => {
                          external.set(false);
                          importDroppedFiles(e.uris, item().path, e.mimeTypes);
                        }}
                      >
                        <BaseButton
                          ref={(r) =>
                            registerDropTarget({
                              id: dropId,
                              kind: "sidebar",
                              priority: 20,
                              ref: r,
                              getDestPath: () => item().path,
                              getLabel: () => item().label,
                            })
                          }
                          selected={active()}
                          accessibilityLabel={item().label}
                          testID={`sidebar-cloud-${item().provider}`}
                          onPress={() => navigate(item().path)}
                          class={`h-7 flex-row items-center gap-2 rounded-(--radius) px-2 focus-visible:outline-none ${
                            dropHovered()
                              ? "bg-primary/20 outline-1 outline-primary"
                              : active()
                                ? "bg-accent"
                                : "hover:bg-sidebar-accent active:bg-accent"
                          } ${MOTION_CLASSES.hoverWash}`}
                        >
                          <Icon
                            name="cloud"
                            size={14}
                            tone={active() ? "primary" : cloudTone(item().provider)}
                          />
                          <TruncatedText
                            text={item().label}
                            class={`flex-1 truncate text-[13px] ${
                              active()
                                ? "font-semibold text-foreground"
                                : "text-sidebar-foreground"
                            }`}
                          />
                          <TooltipBubble label={item().path} />
                        </BaseButton>
                      </View>
                    }
                  >
                    <MenuItem
                      label={t("common.open")}
                      icon="folder"
                      onSelect={() => navigate(item().path)}
                    />
                    <MenuItem
                      label={t("common.openInNewTab")}
                      icon="plus"
                      onSelect={() => openNewTab(item().path)}
                    />
                    <MenuItem
                      label={t("common.openInNewWindow")}
                      icon="app-window"
                      onSelect={() => openExplorerWindow({ initialPath: item().path })}
                    />
                    <If when={diskTreeEnabled()}>
                      <MenuItem
                        label={t("commandBar.analyzeSpaceTooltip")}
                        icon="chart-pie"
                        onSelect={() => openDiskTree(item().path)}
                      />
                    </If>
                    <MenuSeparator />
                    <MenuItem
                      label={
                        isFavorite(item().path)
                          ? t("commandBar.unpinFromFavorites")
                          : t("commandBar.pinToFavorites")
                      }
                      icon={isFavorite(item().path) ? "pin-off" : "pin"}
                      onSelect={() => toggleFavorite(item().path)}
                    />
                  </ContextMenu>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
      <Separator class="my-0" />
    </If>
  );
}
