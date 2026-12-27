import type { InputRef } from "nsh";
import { cleanup, computed, keymap, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { FileEntry } from "explorer-fs";
import { folderTitleFromPath, type SortKey } from "../../format";
import { t } from "../../i18n";
import {
  activePane,
  archiveViewPath,
  cancelPaneDrag,
  finishPaneDrag,
  goBack,
  goUp,
  HOME_VIEW_PATH,
  isArchiveView,
  isBrowsableArchivePath,
  isHomeView,
  isLinuxView,
  isPaneBeingDragged,
  isVirtualView,
  navigate,
  paneCanGoBack,
  paneCanGoUp,
  panePathSegments,
  paneSortDir,
  paneSortKey,
  paneState,
  paneViewMode,
  parseArchiveViewPath,
  resetDetailsColumnWidth,
  setActivePane,
  setDetailsColumnWidth,
  setSort,
  setViewMode,
  splitPaneToNewTab,
  startPaneDrag,
  swapDualPanes,
  syncPaneToOther,
  toggleDualPane,
  updatePaneDrag,
  type DetailsColumnKey,
  type GridIconSize,
  type PaneId,
} from "../../store";
import { ContextMenu, Icon, IconButton, Input, MenuItem, MOTION_CLASSES, Text, TruncatedText } from "../../ui";
import { computeBreadcrumbLayout } from "../AddressBar";

function ColumnResizeHandle(props: {
  col: DetailsColumnKey;
  label: string;
  getWidth: () => number;
}) {
  const dragging = signal(false);
  let startX = 0;
  let startW = 0;
  let moved = false;
  let lastClickAt = 0;

  return (
    <View
      testID={`col-resize-${props.col}`}
      accessibilityLabel={t("fileList.resizeColumn", { label: props.label })}
      style={{
        position: "absolute",
        right: -4,
        top: 0,
        bottom: 0,
        width: 9,
        cursor: "col-resize",
        zIndex: 2,
      }}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        startX = e.pageX;
        startW = props.getWidth();
        moved = false;
        dragging.set(true);
        return true;
      }}
      onResponderMove={(e) => {
        const dx = e.pageX - startX;
        if (!moved && Math.abs(dx) < 2) return;
        moved = true;
        setDetailsColumnWidth(props.col, startW + dx, false);
      }}
      onResponderRelease={(e) => {
        dragging.set(false);
        const dx = e.pageX - startX;
        if (!moved && Math.abs(dx) < 3) {
          const now = Date.now();
          if (now - lastClickAt < 380) {
            lastClickAt = 0;
            resetDetailsColumnWidth(props.col);
            return;
          }
          lastClickAt = now;
          return;
        }
        lastClickAt = 0;
        setDetailsColumnWidth(props.col, startW + dx, true);
      }}
      onResponderTerminate={() => {
        dragging.set(false);
        if (moved) setDetailsColumnWidth(props.col, props.getWidth(), true);
      }}
      class="group items-center justify-center"
    >
      <View
        class={
          dragging()
            ? "h-full w-0.5 bg-primary"
            : "h-3.5 w-px bg-border/80 group-hover:h-full group-hover:w-0.5 group-hover:bg-primary/70"
        }
      />
    </View>
  );
}

export function ColumnHeader(props: {
  pane: PaneId;
  label: string;
  sortBy: SortKey;
  col: DetailsColumnKey;
  width: () => number;
  alignEnd?: boolean;
}) {
  const active = () => paneSortKey(props.pane) === props.sortBy;
  return (
    <View
      style={{ width: props.width() }}
      class="relative shrink-0"
    >
      <BaseButton
        accessibilityLabel={t("fileList.sortByColumn", { label: props.label })}
        onPress={() => setSort(props.sortBy, props.pane)}
        class={`h-7 w-full flex-row items-center gap-1 px-2 hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring ${
          props.alignEnd ? "justify-end" : "justify-start"
        } ${MOTION_CLASSES.hoverWash}`}
      >
        <Text class="truncate text-xs font-medium text-muted-foreground">{props.label}</Text>
        <If when={active()}>
          <Icon
            name={paneSortDir(props.pane) === "asc" ? "chevron-up" : "chevron-down"}
            size={12}
            tone="muted"
          />
        </If>
      </BaseButton>
      <ColumnResizeHandle col={props.col} label={props.label} getWidth={props.width} />
    </View>
  );
}

export interface GridSizeMetrics {
  cellWidth: number;
  iconSize: number;
  thumbClass: string;
  iconBoxClass: string;
  rowHeight: number;
  compactRowHeight: number;
}

export const GRID_SIZE_METRICS: Record<GridIconSize, GridSizeMetrics> = {
  xl: {
    cellWidth: 192,
    iconSize: 96,
    thumbClass: "h-28 w-full",
    iconBoxClass: "h-28 w-full",
    rowHeight: 196,
    compactRowHeight: 184,
  },
  lg: {
    cellWidth: 152,
    iconSize: 68,
    thumbClass: "h-20 w-full",
    iconBoxClass: "h-20 w-full",
    rowHeight: 164,
    compactRowHeight: 152,
  },
  md: {
    cellWidth: 120,
    iconSize: 48,
    thumbClass: "h-16 w-full",
    iconBoxClass: "h-16 w-full",
    rowHeight: 144,
    compactRowHeight: 132,
  },
  sm: {
    cellWidth: 92,
    iconSize: 32,
    thumbClass: "h-11 w-full",
    iconBoxClass: "h-11 w-full",
    rowHeight: 112,
    compactRowHeight: 100,
  },
};

export type DetailsListRow =
  | { kind: "group"; id: string; groupId: string; label: string; count: number; collapsed: boolean }
  | { kind: "entry"; id: string; entry: FileEntry };

export type GridListRow =
  | { kind: "group"; id: string; groupId: string; label: string; count: number; collapsed: boolean }
  | { kind: "items"; id: string; items: FileEntry[] };

export function GroupSectionHeader(props: {
  groupId: string;
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  onCollapseAll?: () => void;
  onExpandAll?: () => void;
}) {
  return (
    <View testID="group-section-header" class="px-0.5 pt-1.5 pb-0.5">
      <ContextMenu
        trigger={
          <BaseButton
            testID={`group-section-header-${props.groupId}`}
            accessibilityLabel={t("fileList.toggleGroupA11y", { label: props.label })}
            onPress={props.onToggle}
            class={`w-full flex-row items-center gap-1.5 rounded-(--radius) px-1.5 py-1 hover:bg-muted/60 active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
          >
            <Icon
              name={props.collapsed ? "chevron-right" : "chevron-down"}
              size={13}
              tone="muted"
            />
            <Text class="text-xs font-semibold text-primary">{props.label}</Text>
            <Text class="text-xs text-muted-foreground tabular-nums">({props.count})</Text>
            <View class="ms-1 h-px flex-1 bg-border" />
          </BaseButton>
        }
      >
        <MenuItem
          label={props.collapsed ? t("fileList.expandGroup") : t("fileList.collapseGroup")}
          icon={props.collapsed ? "chevron-down" : "chevron-right"}
          onSelect={props.onToggle}
        />
        <If when={props.onCollapseAll}>
          <MenuItem
            label={t("fileList.collapseAllGroups")}
            icon="chevron-right"
            onSelect={() => props.onCollapseAll?.()}
          />
        </If>
        <If when={props.onExpandAll}>
          <MenuItem
            label={t("fileList.expandAllGroups")}
            icon="chevron-down"
            onSelect={() => props.onExpandAll?.()}
          />
        </If>
      </ContextMenu>
    </View>
  );
}

function PanePathEscapeKey(props: { onEscape: () => void }) {
  keymap.bind("escape", () => props.onEscape(), { when: "always", forFocus: true, overFocused: true });
  return null;
}

/** Independent per-pane navigation strip shown in Dual Pane mode. */
export function DualPaneHeader(props: { pane: PaneId }) {
  const pane = () => props.pane;
  const isActive = () => activePane() === pane();
  const path = () => paneState(pane()).path;
  const editing = signal(false);
  const draft = signal("");
  let inputRef: InputRef | undefined;
  let selectTimers: ReturnType<typeof setTimeout>[] = [];
  let didSelectInitial = false;
  let userEdited = false;

  const clearSelectTimers = () => {
    for (const id of selectTimers) clearTimeout(id);
    selectTimers = [];
  };
  cleanup(clearSelectTimers);

  const selectAll = () => {
    if (!inputRef || !editing()) return;
    const len = draft().length;
    inputRef.focus();
    if (len > 0) inputRef.setSelection(0, len);
  };

  const scheduleSelectAll = () => {
    clearSelectTimers();
    for (const delay of [0, 32]) {
      const id = setTimeout(() => {
        selectTimers = selectTimers.filter((t) => t !== id);
        if (!userEdited && editing()) selectAll();
      }, delay);
      selectTimers.push(id);
    }
  };

  const startEdit = () => {
    setActivePane(pane());
    const cur = path();
    draft.set(
      isVirtualView(cur) || isLinuxView(cur) ? "" : (parseArchiveViewPath(cur)?.archivePath ?? cur),
    );
    didSelectInitial = false;
    userEdited = false;
    editing.set(true);
  };

  const cancelEdit = () => {
    clearSelectTimers();
    editing.set(false);
  };

  const commitEdit = () => {
    clearSelectTimers();
    const raw = draft().trim();
    const picked =
      raw && !isArchiveView(raw) && isBrowsableArchivePath(raw) ? archiveViewPath(raw) : raw;
    editing.set(false);
    if (picked && picked !== path()) {
      navigate(picked, pane());
    }
  };

  const allSegs = () => panePathSegments(pane());
  const pillWidth = signal(0);
  const crumbLayout = computed(() => computeBreadcrumbLayout(allSegs(), pillWidth()));
  const hiddenParentPath = () => {
    const hidden = crumbLayout().hidden;
    return hidden.length > 0 ? hidden[hidden.length - 1].path : null;
  };
  const isGrid = () => paneViewMode(pane()) === "grid";

  return (
    <View
      testID={`pane-${pane()}-header`}
      onMoveShouldSetResponder={(_e, g) => !editing() && Math.hypot(g.dx, g.dy) > 8}
      onResponderGrant={(e) => {
        const title = isHomeView(path())
          ? t("common.home")
          : isLinuxView(path())
            ? t("sidebar.wsl")
            : folderTitleFromPath(path());
        startPaneDrag(pane(), title, e.pageX, e.pageY);
        return true;
      }}
      onResponderMove={(e) => updatePaneDrag(e.pageX, e.pageY)}
      onResponderRelease={finishPaneDrag}
      onResponderTerminate={cancelPaneDrag}
      onResponderTerminationRequest={() => false}
      class={`h-9 flex-row items-center gap-1 border-t-2 border-b border-b-border px-1.5 ${
        isActive()
          ? "border-t-primary bg-accent/55"
          : "border-t-transparent bg-background/80"
      } ${isPaneBeingDragged(pane()) ? "opacity-50" : ""} ${MOTION_CLASSES.hoverWash}`}
    >
      <View class="flex-row items-center gap-0.5 shrink-0">
        <IconButton
          icon="arrow-left"
          size="xs"
          accessibilityLabel={t("fileList.paneBack", { pane: pane() })}
          tooltip={t("addressBar.back")}
          disabled={!paneCanGoBack(pane())}
          onPress={() => goBack(pane())}
          class="size-6"
        />
        <IconButton
          icon="arrow-up"
          size="xs"
          accessibilityLabel={t("fileList.paneUp", { pane: pane() })}
          tooltip={t("addressBar.upToParent")}
          disabled={!paneCanGoUp(pane())}
          onPress={() => goUp(pane())}
          class="size-6"
        />
        <IconButton
          icon="home"
          size="xs"
          iconTone={isHomeView(path()) ? "primary" : "muted"}
          accessibilityLabel={t("fileList.paneHome", { pane: pane() })}
          tooltip={t("common.home")}
          onPress={() => navigate(HOME_VIEW_PATH, pane())}
          class="size-6"
        />
      </View>

      <View class="flex-1 min-w-0">
        <If
          when={editing()}
          else={
            <View
              onLayout={(e) => {
                const w = Math.round(e.bounds.size.width);
                if (w > 0 && Math.abs(w - pillWidth()) >= 2) {
                  pillWidth.set(w);
                }
              }}
              class="h-6 flex-row items-center overflow-hidden rounded-md border border-border/70 bg-card/80 px-1.5"
            >
              <If
                when={allSegs().length > 0}
                else={
                  <Text
                    class={`truncate text-xs ${
                      isActive() ? "font-semibold text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {isHomeView(path())
                      ? t("common.home")
                      : isLinuxView(path())
                        ? t("sidebar.wsl")
                        : folderTitleFromPath(path())}
                  </Text>
                }
              >
                <View class="min-w-0 shrink flex-row items-center overflow-hidden">
                  <If when={hiddenParentPath()}>
                    {(parentPath) => (
                      <View class="flex-row items-center shrink-0">
                        <BaseButton
                          accessibilityLabel={t("fileList.navigatePaneUp", { pane: pane() })}
                          onPress={() => navigate(parentPath(), pane())}
                          class="h-6 items-center justify-center rounded px-1 hover:bg-muted"
                        >
                          <Text class="text-xs text-muted-foreground">…</Text>
                        </BaseButton>
                        <Icon name="chevron-right" size={11} tone="muted" />
                      </View>
                    )}
                  </If>
                  <Each of={crumbLayout().visible} key={(item) => item.segment.path}>
                    {(item, idx) => (
                      <View class="shrink min-w-0 flex-row items-center">
                        <If when={idx() > 0}>
                          <Icon name="chevron-right" size={11} tone="muted" />
                        </If>
                        <BaseButton
                          accessibilityLabel={t("fileList.paneSegment", {
                            pane: pane(),
                            label: item().segment.label,
                          })}
                          onPress={() => navigate(item().segment.path, pane())}
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            maxWidth: item().maxTextWidth + 10,
                          }}
                          class="h-6 min-w-0 flex-row items-center justify-center overflow-hidden rounded px-1 hover:bg-muted active:bg-accent"
                        >
                          <TruncatedText
                            text={item().segment.label}
                            class={`min-w-0 flex-1 truncate text-xs ${
                              item().isCurrent && isActive()
                                ? "font-semibold text-foreground"
                                : "text-muted-foreground"
                            }`}
                          />
                        </BaseButton>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <BaseButton
                accessibilityLabel={t("fileList.editPanePath", { pane: pane() })}
                tooltip={t("fileList.clickToEditPath")}
                onPress={startEdit}
                class="flex-1 shrink-0 h-full min-w-6"
              />
            </View>
          }
        >
          <Input
            ref={(r) => {
              inputRef = r;
              scheduleSelectAll();
            }}
            value={draft()}
            onChange={(v) => {
              userEdited = true;
              clearSelectTimers();
              draft.set(v);
            }}
            onFocus={() => {
              if (!didSelectInitial && !userEdited) {
                didSelectInitial = true;
                scheduleSelectAll();
              }
            }}
            onSubmit={commitEdit}
            onBlur={cancelEdit}
            autoFocus
            selectTextOnFocus
            placeholder={t("addressBar.enterFolderPath")}
            accessibilityLabel={t("fileList.panePathInput", { pane: pane() })}
            returnKeyType="done"
            testID={`pane-${pane()}-path-input`}
            class="h-6 rounded-md px-1.5 text-xs"
          />
          <PanePathEscapeKey onEscape={cancelEdit} />
        </If>
      </View>

      <View class="flex-row items-center gap-0.5 shrink-0">
        <If when={!isVirtualView(path())}>
          <IconButton
            icon={isGrid() ? "list" : "layout-grid"}
            size="xs"
            accessibilityLabel={t("fileList.togglePaneView", { pane: pane() })}
            tooltip={isGrid() ? t("fileList.switchPaneDetails") : t("fileList.switchPaneGrid")}
            onPress={() => {
              setActivePane(pane());
              setViewMode(isGrid() ? "details" : "grid", pane());
            }}
            class="size-6"
          />
        </If>
        <IconButton
          icon={pane() === "left" ? "arrow-right" : "arrow-left"}
          size="xs"
          accessibilityLabel={
            pane() === "left" ? t("fileList.syncLeftToRight") : t("fileList.syncRightToLeft")
          }
          tooltip={
            pane() === "left" ? t("fileList.openInRightPane") : t("fileList.openInLeftPane")
          }
          onPress={() => syncPaneToOther(pane())}
          class="size-6"
        />
        <If when={pane() === "right"}>
          <IconButton
            icon="arrow-left-right"
            size="xs"
            accessibilityLabel={t("fileList.swapPanes")}
            tooltip={t("fileList.swapPanesTooltip")}
            onPress={swapDualPanes}
            class="size-6"
          />
          <IconButton
            icon="external-link"
            size="xs"
            accessibilityLabel={t("fileList.detachRightPane")}
            tooltip={t("fileList.detachRightPaneTooltip")}
            onPress={() => splitPaneToNewTab("right")}
            class="size-6"
          />
          <IconButton
            icon="x"
            size="xs"
            accessibilityLabel={t("fileList.closeSecondPane")}
            tooltip={t("fileList.closeSecondPane")}
            onPress={toggleDualPane}
            class="size-6"
          />
        </If>
      </View>
    </View>
  );
}
