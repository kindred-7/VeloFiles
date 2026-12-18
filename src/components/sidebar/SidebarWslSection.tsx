// Windows 11 File Explorer-aligned Linux (WSL) top-level tree node with lazy distro & folder expansion.
import { cleanup, computed, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FileSystem } from "explorer-fs";
import type { WslDistroItem } from "os-shell";
import { t } from "../../i18n";
import {
  currentPath,
  importDroppedFiles,
  isDropTargetHovered,
  isFavorite,
  isLinuxView,
  LINUX_VIEW_PATH,
  navigate,
  openExplorerWindow,
  openInTerminal,
  openNewTab,
  registerDropTarget,
  showHidden,
  toggleFavorite,
  unregisterDropTarget,
  wslDistros,
} from "../../store";
import {
  ContextMenu,
  Icon,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Text,
  TooltipBubble,
  TruncatedText,
} from "../../ui";
import { LOADING_SUFFIX, normalizeSidebarPath } from "./sidebarShared";

interface WslTreeRow {
  id: string;
  label: string;
  depth: number;
  folder: boolean;
  disabled?: boolean;
  distro?: WslDistroItem;
}

export function SidebarWslSection() {
  // Collapsed by default like Windows 11 File Explorer; expanding reveals distros and their directory trees.
  const linuxOpen = signal(false);
  const expandedIds = signal<string[]>([]);
  const subdirsByPath = signal<Record<string, { name: string; path: string }[]>>({});
  const extDropFolder = signal<string | null>(null);
  const loadingPaths = new Set<string>();

  const loadChildren = async (dirPath: string) => {
    if (dirPath.endsWith(LOADING_SUFFIX)) return;
    if (subdirsByPath()[dirPath] !== undefined || loadingPaths.has(dirPath)) return;
    loadingPaths.add(dirPath);
    try {
      const listing = await FileSystem.listDir(dirPath, showHidden());
      const dirs = listing.entries
        .filter((e) => e.isDir)
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
        )
        .map((e) => ({ name: e.name, path: e.path }));
      subdirsByPath.update((map) => ({ ...map, [dirPath]: dirs }));
    } catch {
      subdirsByPath.update((map) => ({ ...map, [dirPath]: [] }));
    } finally {
      loadingPaths.delete(dirPath);
    }
  };

  const setExpanded = (dirPath: string, open: boolean) => {
    const currentlyOpen = expandedIds().includes(dirPath);
    if (open && !currentlyOpen) {
      expandedIds.update((list) => [...list, dirPath]);
      void loadChildren(dirPath);
    } else if (!open && currentlyOpen) {
      expandedIds.update((list) => list.filter((id) => id !== dirPath));
    }
  };

  const toggleExpand = (dirPath: string) => {
    setExpanded(dirPath, !expandedIds().includes(dirPath));
  };

  const visibleRows = computed<WslTreeRow[]>(() => {
    if (!linuxOpen()) return [];
    const expandedSet = new Set(expandedIds());
    const subdirs = subdirsByPath();
    const out: WslTreeRow[] = [];

    const visit = (path: string, label: string, depth: number, distro?: WslDistroItem) => {
      const loaded = subdirs[path];
      const hasChildren = depth < 8 && (loaded === undefined || loaded.length > 0);
      out.push({ id: path, label, depth, folder: hasChildren, distro });
      if (!hasChildren || !expandedSet.has(path)) return;
      if (loaded === undefined) {
        out.push({
          id: `${path}${LOADING_SUFFIX}`,
          label: t("common.loading"),
          depth: depth + 1,
          folder: false,
          disabled: true,
        });
        return;
      }
      for (const child of loaded) {
        visit(child.path, child.name, depth + 1);
      }
    };

    for (const d of wslDistros()) {
      visit(d.path, d.name, 1, d);
    }
    return out;
  });

  const rootActive = () => isLinuxView(currentPath());

  return (
    <If when={wslDistros().length > 0}>
      <View testID="sidebar-wsl-section" class="gap-0.5 pt-0.5">
        {/* Top-level Linux tree node matching Windows 11 File Explorer */}
        <ContextMenu
          trigger={
            <View
              class={`min-h-7 flex-row items-stretch rounded-(--radius) border ${
                rootActive()
                  ? "border-transparent bg-accent"
                  : "border-transparent hover:bg-sidebar-accent active:bg-accent"
              } ${MOTION_CLASSES.hoverWash}`}
            >
              <View class="w-6 shrink-0 flex-col items-stretch">
                <BaseButton
                  testID="sidebar-linux-toggle"
                  accessibilityLabel={
                    linuxOpen()
                      ? t("sidebar.collapseNamed", { label: t("sidebar.wsl") })
                      : t("sidebar.expandNamed", { label: t("sidebar.wsl") })
                  }
                  onPress={() => linuxOpen.update((v) => !v)}
                  class="h-7 w-6 items-center justify-center ps-1 focus-visible:outline-none"
                >
                  <View class="size-4 items-center justify-center rounded-sm hover:bg-muted">
                    <Icon
                      name={linuxOpen() ? "chevron-down" : "chevron-right"}
                      size={12}
                      tone="muted"
                    />
                  </View>
                </BaseButton>
              </View>
              <BaseButton
                testID="sidebar-linux-root"
                selected={rootActive()}
                accessibilityLabel={t("sidebar.wsl")}
                onPress={() => navigate(LINUX_VIEW_PATH)}
                class="flex-1 min-w-0 min-h-7 flex-row items-center gap-1.5 ps-0.5 pe-2 focus-visible:outline-none"
              >
                <Icon
                  name="linux"
                  size={14}
                  tone={rootActive() ? "primary" : "default"}
                />
                <TruncatedText
                  text={t("sidebar.wsl")}
                  class={`flex-1 truncate text-[13px] ${
                    rootActive()
                      ? "font-semibold text-foreground"
                      : "text-sidebar-foreground"
                  }`}
                />
              </BaseButton>
            </View>
          }
        >
          <MenuItem
            label={t("common.open")}
            icon="linux"
            onSelect={() => navigate(LINUX_VIEW_PATH)}
          />
          <MenuItem
            label={t("common.openInNewTab")}
            icon="plus"
            onSelect={() => openNewTab(LINUX_VIEW_PATH)}
          />
          <MenuSeparator />
          <MenuItem
            label={linuxOpen() ? t("sidebar.collapse") : t("sidebar.expand")}
            icon={linuxOpen() ? "chevron-down" : "chevron-right"}
            onSelect={() => linuxOpen.update((v) => !v)}
          />
        </ContextMenu>

        {/* Expanded WSL distros & lazy-loaded Linux directory tree */}
        <If when={linuxOpen()}>
          <View class="gap-0.5">
            <Each of={visibleRows()} key={(row) => row.id}>
              {(row) => {
                const isExpanded = () => expandedIds().includes(row().id);
                const active = () =>
                  normalizeSidebarPath(currentPath()) === normalizeSidebarPath(row().id);
                const dropId = `sidebar-wsl:${normalizeSidebarPath(row().id)}`;
                cleanup(() => unregisterDropTarget(dropId));
                const dropHovered = () => isDropTargetHovered(dropId);
                const distroTooltip = () => {
                  const d = row().distro;
                  if (!d) return undefined;
                  return d.isDefault
                    ? t("sidebar.wslDefaultTooltip", { name: d.name, version: d.version })
                    : t("sidebar.wslTooltip", { name: d.name, version: d.version });
                };

                return (
                  <If
                    when={!row().disabled}
                    else={
                      <View
                        style={{ paddingLeft: row().depth * 14 + 26 }}
                        class="h-6 flex-row items-center px-1.5"
                      >
                        <Text class="truncate text-xs text-muted-foreground">{row().label}</Text>
                      </View>
                    }
                  >
                    <ContextMenu
                      trigger={
                        <View
                          ref={(r) =>
                            registerDropTarget({
                              id: dropId,
                              kind: "sidebar",
                              priority: 20,
                              ref: r,
                              getDestPath: () => row().id,
                              getLabel: () => row().label,
                            })
                          }
                          onFileDragEnter={() => extDropFolder.set(row().id)}
                          onFileDragLeave={() => {
                            if (extDropFolder() === row().id) extDropFolder.set(null);
                          }}
                          testID="vf-drop-sidebar"
                          onFileDrop={(e) => {
                            extDropFolder.set(null);
                            importDroppedFiles(e.uris, row().id, e.mimeTypes);
                          }}
                          class={`min-h-7 flex-row items-stretch rounded-(--radius) border ${
                            extDropFolder() === row().id || dropHovered()
                              ? "border-primary bg-accent/60"
                              : active()
                                ? "border-transparent bg-accent"
                                : "border-transparent hover:bg-sidebar-accent active:bg-accent"
                          } ${MOTION_CLASSES.hoverWash}`}
                        >
                          <View
                            onPress={() => navigate(row().id)}
                            style={{ width: row().depth * 14 }}
                            class="shrink-0"
                          />
                          <View class="w-6 shrink-0 flex-col items-stretch">
                            <If
                              when={row().folder}
                              else={<View onPress={() => navigate(row().id)} class="flex-1" />}
                            >
                              <BaseButton
                                testID={
                                  row().distro
                                    ? `sidebar-wsl-toggle-${row().distro!.name}`
                                    : undefined
                                }
                                accessibilityLabel={
                                  isExpanded()
                                    ? t("sidebar.collapseNamed", { label: row().label })
                                    : t("sidebar.expandNamed", { label: row().label })
                                }
                                onPress={() => toggleExpand(row().id)}
                                class="h-7 w-6 items-center justify-center ps-1 focus-visible:outline-none"
                              >
                                <View class="size-4 items-center justify-center rounded-sm hover:bg-muted">
                                  <Icon
                                    name={isExpanded() ? "chevron-down" : "chevron-right"}
                                    size={12}
                                    tone="muted"
                                  />
                                </View>
                              </BaseButton>
                            </If>
                          </View>
                          <BaseButton
                            testID={row().distro ? `sidebar-wsl-${row().distro!.name}` : undefined}
                            selected={active()}
                            accessibilityLabel={row().label}
                            tooltip={
                              distroTooltip() ? (
                                <TooltipBubble label={distroTooltip()!} />
                              ) : undefined
                            }
                            onPress={() => navigate(row().id)}
                            class="flex-1 min-w-0 min-h-7 flex-row items-center gap-1.5 ps-0.5 pe-2 focus-visible:outline-none"
                          >
                            <Icon
                              name={row().distro ? "terminal" : "folder"}
                              size={14}
                              tone={
                                active()
                                  ? "primary"
                                  : row().distro
                                    ? "code"
                                    : "folder"
                              }
                            />
                            <TruncatedText
                              text={row().label}
                              disabled={Boolean(distroTooltip())}
                              class={`flex-1 truncate text-[13px] ${
                                active()
                                  ? "font-semibold text-foreground"
                                  : "text-sidebar-foreground"
                              }`}
                            />
                          </BaseButton>
                        </View>
                      }
                    >
                      <MenuItem
                        label={t("common.open")}
                        icon="folder"
                        onSelect={() => navigate(row().id)}
                      />
                      <MenuItem
                        label={t("common.openInNewTab")}
                        icon="plus"
                        onSelect={() => openNewTab(row().id)}
                      />
                      <MenuItem
                        label={t("common.openInNewWindow")}
                        icon="app-window"
                        onSelect={() => openExplorerWindow({ initialPath: row().id })}
                      />
                      <MenuItem
                        label={t("sidebar.openInTerminal")}
                        icon="terminal"
                        onSelect={() => openInTerminal(row().id)}
                      />
                      <If when={row().folder}>
                        <MenuItem
                          label={isExpanded() ? t("sidebar.collapse") : t("sidebar.expand")}
                          icon={isExpanded() ? "chevron-down" : "chevron-right"}
                          onSelect={() => toggleExpand(row().id)}
                        />
                      </If>
                      <MenuSeparator />
                      <MenuItem
                        label={
                          isFavorite(row().id)
                            ? t("commandBar.unpinFromFavorites")
                            : t("commandBar.pinToFavorites")
                        }
                        icon={isFavorite(row().id) ? "pin-off" : "pin"}
                        onSelect={() => toggleFavorite(row().id)}
                      />
                    </ContextMenu>
                  </If>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}
