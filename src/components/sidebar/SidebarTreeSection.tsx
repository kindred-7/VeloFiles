// This PC (user home + drives) expandable folder tree section in the Sidebar.
import { batch, cleanup, computed, effect, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FileSystem } from "explorer-fs";
import type { DriveInfo } from "os-shell";
import { formatBytes } from "../../format";
import { localizedDriveLabel, t } from "../../i18n";
import {
  currentPath,
  diskTreeEnabled,
  drives,
  HOME_VIEW_PATH,
  importDroppedFiles,
  isDropTargetHovered,
  keyboardZone,
  navigate,
  openDiskTree,
  openNewTab,
  registerDropTarget,
  setKeyboardZone,
  showHidden,
  unregisterDropTarget,
} from "../../store";
import {
  ContextMenu,
  Icon,
  MenuItem,
  MOTION_CLASSES,
  ProgressBar,
  Text,
  TooltipBubble,
  TruncatedText,
} from "../../ui";
import {
  LOADING_SUFFIX,
  normalizeSidebarPath,
  SectionHeader,
  SidebarTreeKeymap,
  type VisibleTreeRow,
} from "./sidebarShared";

export function SidebarTreeSection(props: { overlaysIdle: () => boolean }) {
  const drivesOpen = signal(true);
  const subdirsByPath = signal<Record<string, { name: string; path: string }[]>>({});
  const expandedIds = signal<string[]>([]);
  const treeSelectedId = signal<string>(currentPath());
  const extDropFolder = signal<string | null>(null);
  const loadingPaths = new Set<string>();

  // Keep This PC tree selection aligned with currentPath when navigating from outside the tree.
  effect(() => {
    const path = currentPath();
    if (keyboardZone() !== "sidebar-tree") {
      treeSelectedId.set(path);
    }
  });

  const driveByPath = computed<Record<string, DriveInfo>>(() => {
    const map: Record<string, DriveInfo> = {};
    for (const d of drives()) {
      map[d.path] = d;
    }
    return map;
  });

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

  const visibleTreeRows = computed<VisibleTreeRow[]>(() => {
    const expandedSet = new Set(expandedIds());
    const subdirs = subdirsByPath();
    const out: VisibleTreeRow[] = [];

    const visit = (path: string, label: string, depth: number, parentId: string | null) => {
      const loaded = subdirs[path];
      const hasChildren = depth < 8 && (loaded === undefined || loaded.length > 0);
      out.push({ id: path, label, depth, parentId, folder: hasChildren });
      if (!hasChildren || !expandedSet.has(path)) return;
      if (loaded === undefined) {
        out.push({
          id: `${path}${LOADING_SUFFIX}`,
          label: t("common.loading"),
          depth: depth + 1,
          parentId: path,
          folder: false,
          disabled: true,
        });
        return;
      }
      for (const child of loaded) {
        visit(child.path, child.name, depth + 1, path);
      }
    };

    const home = FileSystem.homeDir();
    const homeName = home.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || t("common.home");
    visit(home, homeName, 0, null);
    for (const d of drives()) {
      visit(d.path, localizedDriveLabel(d.label), 0, null);
    }
    return out;
  });

  const sidebarTreeEnterActive = () =>
    props.overlaysIdle() && keyboardZone() === "sidebar-tree";

  return (
    <>
      <If when={sidebarTreeEnterActive()}>
        <SidebarTreeKeymap
          rows={() => visibleTreeRows()}
          getSelected={() => treeSelectedId()}
          setSelected={(id) => treeSelectedId.set(id)}
          isExpanded={(id) => expandedIds().includes(id)}
          setExpanded={setExpanded}
        />
      </If>

      <View class="flex-row items-center">
        <SectionHeader
          title={t("common.thisPc")}
          expanded={drivesOpen()}
          onToggle={() => drivesOpen.update((v) => !v)}
          onPressTitle={() => navigate(HOME_VIEW_PATH)}
          toggleTestID="sidebar-this-pc-toggle"
          titleTestID="sidebar-this-pc-header"
        />
      </View>

      <If when={drivesOpen()}>
        <View testID="sidebar-this-pc" class="gap-0.5 pt-0.5">
          <Each of={visibleTreeRows()} key={(row) => row.id}>
            {(row) => {
              const drive = () => (row().depth === 0 ? driveByPath()[row().id] : undefined);
              const isExpanded = () => expandedIds().includes(row().id);
              const active = () =>
                normalizeSidebarPath(currentPath()) === normalizeSidebarPath(row().id);
              const cursor = () =>
                keyboardZone() === "sidebar-tree" &&
                normalizeSidebarPath(treeSelectedId()) === normalizeSidebarPath(row().id);
              const usedRatio = () => {
                const d = drive();
                if (!d || d.totalBytes <= 0) return 0;
                return Math.max(0, Math.min(1, (d.totalBytes - d.freeBytes) / d.totalBytes));
              };
              const treeDropId = `sidebar-tree:${normalizeSidebarPath(row().id)}`;
              cleanup(() => unregisterDropTarget(treeDropId));
              const treeDropHovered = () => isDropTargetHovered(treeDropId);
              const selectRow = () => {
                batch(() => {
                  treeSelectedId.set(row().id);
                  setKeyboardZone("sidebar-tree");
                  navigate(row().id, undefined, { keepZone: true });
                });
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
                            id: treeDropId,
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
                          extDropFolder() === row().id || treeDropHovered()
                            ? "border-primary bg-accent/60"
                            : active()
                              ? cursor()
                                ? "border-primary/70 bg-accent"
                                : "border-transparent bg-accent"
                              : cursor()
                                ? "border-primary/70 bg-sidebar-accent"
                                : "border-transparent hover:bg-sidebar-accent active:bg-accent"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <If when={row().depth > 0}>
                          <View
                            onPress={selectRow}
                            style={{ width: row().depth * 14 }}
                            class="shrink-0"
                          />
                        </If>
                        <View class="w-6 shrink-0 flex-col items-stretch">
                          <If
                            when={row().folder}
                            else={<View onPress={selectRow} class="flex-1" />}
                          >
                            <BaseButton
                              accessibilityLabel={
                                isExpanded()
                                  ? t("sidebar.collapseNamed", { label: row().label })
                                  : t("sidebar.expandNamed", { label: row().label })
                              }
                              onPress={() => toggleExpand(row().id)}
                              class="h-6 w-6 items-center justify-center ps-1 pt-0.5 focus-visible:outline-none"
                            >
                              <View class="size-4 items-center justify-center rounded-sm hover:bg-muted">
                                <Icon
                                  name={isExpanded() ? "chevron-down" : "chevron-right"}
                                  size={12}
                                  tone="muted"
                                />
                              </View>
                            </BaseButton>
                            <View onPress={selectRow} class="flex-1" />
                          </If>
                        </View>
                        <BaseButton
                          selected={active()}
                          accessibilityLabel={row().label}
                          tooltip={
                            drive() && (drive()?.totalBytes ?? 0) > 0 ? (
                              <TooltipBubble
                                label={t("home.freeOf", {
                                  free: formatBytes(drive()!.freeBytes),
                                  total: formatBytes(drive()!.totalBytes),
                                })}
                              />
                            ) : undefined
                          }
                          onPress={selectRow}
                          class="flex-1 min-w-0 min-h-7 justify-center gap-1 ps-0.5 pe-1.5 py-1 focus-visible:outline-none"
                        >
                          <View class="flex-row items-center gap-1.5">
                            <Icon
                              name={drive() ? "hard-drive" : "folder"}
                              size={14}
                              tone={drive() ? "primary" : "folder"}
                            />
                            <TruncatedText
                              text={row().label}
                              disabled={Boolean(drive() && (drive()?.totalBytes ?? 0) > 0)}
                              class="flex-1 truncate text-[13px] text-sidebar-foreground"
                            />
                            <If when={drive() && (drive()?.totalBytes ?? 0) > 0}>
                              <Text class="text-xs text-muted-foreground tabular-nums">
                                {formatBytes(drive()!.freeBytes)}
                              </Text>
                            </If>
                          </View>
                          <If when={drive() && (drive()?.totalBytes ?? 0) > 0}>
                            <View class="pe-0.5">
                              <ProgressBar
                                value={usedRatio()}
                                tone={usedRatio() >= 0.9 ? "destructive" : "primary"}
                                class="h-1"
                              />
                            </View>
                          </If>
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
                    <If when={diskTreeEnabled()}>
                      <MenuItem
                        label={t("commandBar.analyzeSpaceTooltip")}
                        icon="chart-pie"
                        onSelect={() => openDiskTree(row().id)}
                      />
                    </If>
                    <If when={row().folder}>
                      <MenuItem
                        label={isExpanded() ? t("sidebar.collapse") : t("sidebar.expand")}
                        icon={isExpanded() ? "chevron-down" : "chevron-right"}
                        onSelect={() => toggleExpand(row().id)}
                      />
                    </If>
                  </ContextMenu>
                </If>
              );
            }}
          </Each>
        </View>
      </If>
    </>
  );
}
