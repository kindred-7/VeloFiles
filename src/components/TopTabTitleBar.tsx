import type { PressEvent, ScrollRef, WheelEvent } from "nsh";
import { cleanup, computed, effect, reduceMotion, Scroll, signal, View } from "nsh";
import { TitleBar } from "nsh/base";
import { t } from "../i18n";
import {
  activePaneDrag,
  activeTab,
  activeTabId,
  cancelTabDrag,
  canReopenClosedTab,
  canTabAcceptSplit,
  canTabMergeIntoDualPane,
  closeOtherTabs,
  closeTab,
  closeTabsToLeft,
  closeTabsToRight,
  currentWindowId,
  duplicateTab,
  finishTabDrag,
  HOME_VIEW_PATH,
  importDroppedFiles,
  isArchiveView,
  isCrossWindowTabDropHovered,
  isDiskTreeView,
  isDraggingFolders,
  isDropTargetHovered,
  isHomeView,
  isLinuxView,
  isNonDirectoryPath,
  isSettingsView,
  isTabBarDetachHovered,
  isTabBeingDragged,
  isTabSplitDropHovered,
  isTrashView,
  mergeTabIntoDualPane,
  moveTabToNewWindow,
  openDroppedFoldersInTabs,
  openNewTab,
  openWindowCount,
  registerDropTarget,
  registerTabBarDropRef,
  registerTabElement,
  reopenClosedTab,
  selectTab,
  shortcutLabel,
  sidebarOpen,
  splitPaneToNewTab,
  startTabDrag,
  TAB_BAR_DROP_SENTINEL,
  tabReorderIndicator,
  tabs,
  tabTitle,
  togglePinTab,
  toggleSidebar,
  unregisterDropTarget,
  unregisterTabElement,
  updateTabDrag,
  windowBackdrop,
} from "../store";
import {
  ContextMenu,
  Icon,
  IconButton,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Text,
  TooltipBubble,
} from "../ui";
import {
  adjacentTabId,
  createTabDoubleClickDetector,
  createTabWheelStepper,
  shouldMiddleClickCloseTab,
} from "./tabBarInteractions";

const TAB_BAR_DROP_ID = "tabbar:new-tab";
const TAB_MAX_W = 196;
const TAB_MIN_W = 96;
const TAB_GAP = 4;
const NEW_TAB_BTN_RESERVE = 30;
const DRAG_HANDLE_RESERVE = 36;
const DROP_INDICATOR_RESERVE = 116;
const SCROLL_BTNS_RESERVE = 56;

/** Row 1: Custom TitleBar with Sidebar toggle + Responsive/Scrollable Tabs + pinned New Tab button. */
export function TopTabTitleBar(props: { onCloseLastTab?: () => void }) {
  const extDropTabBar = signal(false);
  const tabBarWidth = signal(0);
  const scrollX = signal(0);
  let currentScrollX = 0;
  let tabScrollRef: ScrollRef | null = null;
  const doubleClickDetector = createTabDoubleClickDetector();
  const wheelStepper = createTabWheelStepper();
  const windowId = currentWindowId();
  const sidebarVisible = () => sidebarOpen(windowId);

  const handleCloseTab = (tabId: string) => {
    doubleClickDetector.reset();
    if (tabs().length > 1) {
      closeTab(tabId);
    } else {
      props.onCloseLastTab?.();
    }
  };

  const handleTabBarWheel = (e: WheelEvent) => {
    const step = wheelStepper.step(e);
    if (step === 0) return;
    const list = tabs();
    const targetId = adjacentTabId(
      list.map((item) => item.id),
      activeTabId(),
      step,
    );
    if (targetId && targetId !== activeTabId()) {
      doubleClickDetector.reset();
      selectTab(targetId);
    }
  };

  const handleTabPress = (tabId: string, pinned: boolean, e: PressEvent) => {
    const hasModifier = Boolean(
      e.modifiers.control || e.modifiers.shift || e.modifiers.alt || e.modifiers.platform,
    );
    const action = doubleClickDetector.recordPress({
      tabId,
      clickCount: e.clickCount,
      hasModifier,
      pinned,
    });
    if (action === "close") {
      handleCloseTab(tabId);
    } else {
      selectTab(tabId);
    }
  };

  const draggingFolders = () => isDraggingFolders();
  const tabBarFolderDropHovered = () =>
    isDropTargetHovered(TAB_BAR_DROP_ID) || extDropTabBar();
  const hasDropIndicator = () =>
    Boolean(
      activePaneDrag() ||
        draggingFolders() ||
        extDropTabBar() ||
        isCrossWindowTabDropHovered(),
    );

  const tabLayout = computed(() => {
    const count = tabs().length;
    const totalW = tabBarWidth();
    const totalGap = Math.max(0, count - 1) * TAB_GAP;
    if (totalW <= 0 || count === 0) {
      return {
        measured: false,
        overflows: false,
        tabWidth: 168,
        stripWidth: 0,
        maxScrollX: 0,
      };
    }

    const baseReserved =
      NEW_TAB_BTN_RESERVE +
      DRAG_HANDLE_RESERVE +
      (hasDropIndicator() ? DROP_INDICATOR_RESERVE : 0);
    const availNormal = Math.max(TAB_MIN_W, totalW - baseReserved);

    if (count * TAB_MIN_W + totalGap <= availNormal) {
      const tabWidth = Math.min(
        TAB_MAX_W,
        Math.max(TAB_MIN_W, Math.floor((availNormal - totalGap) / count)),
      );
      return {
        measured: true,
        overflows: false,
        tabWidth,
        stripWidth: count * tabWidth + totalGap,
        maxScrollX: 0,
      };
    }

    const stripWidth = Math.max(TAB_MIN_W, availNormal - SCROLL_BTNS_RESERVE);
    const contentWidth = count * TAB_MIN_W + totalGap;
    return {
      measured: true,
      overflows: true,
      tabWidth: TAB_MIN_W,
      stripWidth,
      maxScrollX: Math.max(0, contentWidth - stripWidth),
    };
  });

  const canScrollLeft = () => tabLayout().overflows && scrollX() > 2;
  const canScrollRight = () =>
    tabLayout().overflows && scrollX() < tabLayout().maxScrollX - 2;

  const scrollTabsBy = (delta: number) => {
    const layout = tabLayout();
    if (!tabScrollRef || !layout.overflows) return;
    const clamped = Math.max(0, Math.min(layout.maxScrollX, currentScrollX + delta));
    currentScrollX = clamped;
    scrollX.set(clamped);
    tabScrollRef.scrollTo({ x: clamped, animated: !reduceMotion() });
  };

  // Keep the active tab scrolled cleanly into view whenever tabs open, close, resize, or switch.
  // Reads `currentScrollX` (non-reactive) so manual left/right scrolling never snaps back.
  effect(() => {
    const id = activeTabId();
    const list = tabs();
    const layout = tabLayout();
    if (!tabScrollRef) return;
    if (!layout.overflows) {
      if (currentScrollX !== 0) {
        currentScrollX = 0;
        scrollX.set(0);
        tabScrollRef.scrollTo({ x: 0, animated: false });
      }
      return;
    }

    const curX = Math.max(0, Math.min(layout.maxScrollX, currentScrollX));
    const idx = list.findIndex((item) => item.id === id);
    let nextX = curX;
    if (idx >= 0) {
      const tabStart = idx * (layout.tabWidth + TAB_GAP);
      const tabEnd = tabStart + layout.tabWidth;
      if (tabStart < curX) {
        nextX = tabStart;
      } else if (tabEnd > curX + layout.stripWidth) {
        nextX = tabEnd - layout.stripWidth;
      }
    }
    const clamped = Math.max(0, Math.min(layout.maxScrollX, nextX));
    if (clamped !== currentScrollX) {
      currentScrollX = clamped;
      scrollX.set(clamped);
      tabScrollRef.scrollTo({ x: clamped, animated: !reduceMotion() });
    }
  });

  cleanup(() => {
    tabScrollRef = null;
    registerTabBarDropRef(null);
    unregisterDropTarget(TAB_BAR_DROP_ID);
  });

  return (
    <TitleBar class={windowBackdrop() !== "none" ? "h-10 bg-transparent" : "h-10 bg-background"}>
      {/* Inner container keeps min-w-0 so TitleBar's native window-control inset stays intact */}
      <View class="flex-1 min-w-0 flex-row items-end gap-1.5 px-2 pt-1.5">
        <View class="shrink-0 pb-1">
          <IconButton
            icon="panel-left"
            accessibilityLabel={sidebarVisible() ? t("tabs.hideSidebar") : t("tabs.showSidebar")}
            selected={sidebarVisible()}
            onPress={() => toggleSidebar(windowId)}
          />
        </View>

        <View
          testID="top-tab-bar"
          onLayout={(e) => {
            const w = Math.floor(e.bounds.size.width);
            if (w > 0 && w !== tabBarWidth()) tabBarWidth.set(w);
          }}
          ref={(r) => {
            registerTabBarDropRef(r);
            registerDropTarget({
              id: TAB_BAR_DROP_ID,
              kind: "tab-bar",
              priority: 18,
              ref: r,
              getDestPath: () => TAB_BAR_DROP_SENTINEL,
              getLabel: () => t("tabs.newTab"),
            });
          }}
          onFileDragEnter={() => extDropTabBar.set(true)}
          onFileDragLeave={() => extDropTabBar.set(false)}
          onFileDrop={(e) => {
            extDropTabBar.set(false);
            void openDroppedFoldersInTabs(e.uris);
          }}
          onWheel={handleTabBarWheel}
          class={`flex-1 min-w-0 flex-row items-end gap-1 rounded-t-lg ${
            isTabBarDetachHovered() || tabBarFolderDropHovered() || isCrossWindowTabDropHovered()
              ? "bg-primary/10"
              : ""
          }`}
        >
          <If when={tabLayout().overflows}>
            <View class="shrink-0 pb-1">
              <IconButton
                icon="chevron-left"
                size="xs"
                testID="tabbar-scroll-left"
                accessibilityLabel={t("tabs.scrollTabsLeft")}
                disabled={!canScrollLeft()}
                onPress={() =>
                  scrollTabsBy(-Math.max(TAB_MIN_W * 2, Math.floor(tabLayout().stripWidth * 0.65)))
                }
              />
            </View>
          </If>

          <Scroll
            horizontal
            scrollbar={false}
            scrollable={tabLayout().overflows}
            ref={(r) => {
              tabScrollRef = r;
            }}
            onScroll={(e) => {
              const x = Math.max(0, Math.round(e.offset.x));
              currentScrollX = x;
              if (x !== scrollX()) scrollX.set(x);
            }}
            style={tabLayout().measured ? { width: tabLayout().stripWidth } : undefined}
            class="min-w-0 shrink-0"
            contentClass="flex-row items-end gap-1"
          >
            <Each of={tabs()} key={(t) => t.id}>
              {(tab) => {
                const isActive = () => tab().id === activeTabId();
                const title = () => tabTitle(tab());
                const activePath = () =>
                  tab().dualPane ? tab()[tab().activePane].path : tab().left.path;
                const tabTooltip = () => {
                  if (tab().dualPane) {
                    const l = tab().left.path;
                    const r = tab().right.path;
                    if (!isNonDirectoryPath(l) && !isNonDirectoryPath(r)) {
                      return `${l}  |  ${r}`;
                    }
                    return title();
                  }
                  const p = activePath();
                  return !isNonDirectoryPath(p) && p ? p : title();
                };
                const onHome = () => isHomeView(activePath());
                const onSettings = () => isSettingsView(activePath());
                const onTrash = () => isTrashView(activePath());
                const onLinux = () => isLinuxView(activePath());
                const onDiskTree = () => isDiskTreeView(activePath());
                const onArchive = () => isArchiveView(activePath());
                const externalDrop = signal(false);
                const dropId = `tab:${tab().id}`;
                cleanup(() => {
                  unregisterDropTarget(dropId);
                  unregisterTabElement(tab().id);
                });
                const dropHovered = () =>
                  externalDrop() || isDropTargetHovered(dropId) || isTabSplitDropHovered(tab().id);
                const reorderSide = () => tabReorderIndicator(tab().id);
                const draggingTab = () => isTabBeingDragged(tab().id);
                const canDragTab = () => tabs().length > 1 || openWindowCount() > 1;
                const canCloseOthers = () =>
                  tabs().some((other) => other.id !== tab().id && !other.pinned);
                const canCloseLeft = () => {
                  const list = tabs();
                  const idx = list.findIndex((item) => item.id === tab().id);
                  return idx > 0 && list.slice(0, idx).some((item) => !item.pinned);
                };
                const canCloseRight = () => {
                  const list = tabs();
                  const idx = list.findIndex((item) => item.id === tab().id);
                  return idx >= 0 && list.slice(idx + 1).some((item) => !item.pinned);
                };
                const canSplitIntoCurrent = () =>
                  !isActive() &&
                  canTabMergeIntoDualPane(tab()) &&
                  canTabAcceptSplit(activeTab());

                return (
                  <View
                    onWheel={handleTabBarWheel}
                    onMoveShouldSetResponder={(_e, g) =>
                      canDragTab() && Math.hypot(g.dx, g.dy) > 8
                    }
                    onResponderGrant={(e) => {
                      startTabDrag(tab().id, title(), e.pageX, e.pageY, Boolean(e.modifiers.shift));
                      return true;
                    }}
                    onResponderMove={(e) =>
                      updateTabDrag(e.pageX, e.pageY, Boolean(e.modifiers.shift))
                    }
                    onResponderRelease={finishTabDrag}
                    onResponderTerminate={cancelTabDrag}
                    onResponderTerminationRequest={() => false}
                    class={`relative shrink-0 ${draggingTab() ? "opacity-45" : ""}`}
                  >
                    <If when={reorderSide() === "left"}>
                      <View
                        testID="tab-reorder-indicator-left"
                        style={{ pointerEvents: "none" }}
                        class="absolute left-0 top-1 bottom-1 z-20 w-[3px] rounded-full bg-primary"
                      />
                    </If>
                    <If when={reorderSide() === "right"}>
                      <View
                        testID="tab-reorder-indicator-right"
                        style={{ pointerEvents: "none" }}
                        class="absolute right-0 top-1 bottom-1 z-20 w-[3px] rounded-full bg-primary"
                      />
                    </If>
                    <ContextMenu
                      trigger={
                        <View
                          ref={(r) => {
                            registerTabElement(tab().id, r);
                            registerDropTarget({
                              id: dropId,
                              kind: "tab",
                              priority: 25,
                              ref: r,
                              getDestPath: () =>
                                isNonDirectoryPath(activePath()) ? "" : activePath(),
                              getLabel: () => title(),
                            });
                          }}
                          testID={isNonDirectoryPath(activePath()) ? undefined : "vf-drop-tab"}
                          onFileDragEnter={() => externalDrop.set(!isNonDirectoryPath(activePath()))}
                          onFileDragLeave={() => externalDrop.set(false)}
                          onFileDrop={(e) => {
                            externalDrop.set(false);
                            if (isNonDirectoryPath(activePath())) {
                              void openDroppedFoldersInTabs(e.uris);
                            } else {
                              importDroppedFiles(e.uris, activePath(), e.mimeTypes);
                            }
                          }}
                          onMouseUp={(e) => {
                            if (shouldMiddleClickCloseTab(e.button, Boolean(tab().pinned))) {
                              handleCloseTab(tab().id);
                            }
                          }}
                          style={{ width: tabLayout().tabWidth }}
                          class={`h-8 flex-row items-center rounded-t-lg border-x border-t px-2 gap-1 ${
                            dropHovered()
                              ? "border-primary bg-primary/15"
                              : isActive()
                                ? "border-border bg-card shadow-xs"
                                : "border-transparent bg-transparent hover:bg-muted/70"
                          } ${MOTION_CLASSES.hoverWash}`}
                        >
                          <View
                            accessible
                            focusable
                            role="tab"
                            accessibilityLabel={title()}
                            accessibilityState={{ selected: isActive() }}
                            tooltip={<TooltipBubble label={tabTooltip()} />}
                            onPress={(e) => handleTabPress(tab().id, Boolean(tab().pinned), e)}
                            class="flex-1 min-w-0 flex-row items-center gap-1.5 py-1 focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <Icon
                              name={
                                onSettings()
                                  ? "settings"
                                  : onTrash()
                                    ? "trash-2"
                                    : onLinux()
                                      ? "linux"
                                      : onDiskTree()
                                        ? "chart-pie"
                                        : onArchive()
                                          ? "file-archive"
                                          : tab().dualPane
                                            ? "columns-2"
                                            : onHome()
                                              ? "home"
                                              : "folder"
                              }
                              size={14}
                              tone={
                                isActive()
                                  ? onArchive()
                                    ? "archive"
                                    : onHome() || onSettings() || onTrash() || onLinux() || onDiskTree()
                                      ? "primary"
                                      : "folder"
                                  : "muted"
                              }
                            />
                            <Text
                              class={`flex-1 truncate text-xs ${
                                isActive()
                                  ? "font-medium text-foreground"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {title()}
                            </Text>
                          </View>
                          <If when={tab().pinned}>
                            <IconButton
                              icon="pin"
                              size="xs"
                              iconTone="primary"
                              accessibilityLabel={t("tabs.unpinNamedTab", { title: title() })}
                              tooltip={t("tabs.unpinTab")}
                              onPress={() => togglePinTab(tab().id)}
                              class="size-5 shrink-0"
                            />
                          </If>
                          <If when={!tab().pinned}>
                            <IconButton
                              icon="x"
                              size="xs"
                              accessibilityLabel={t("tabs.closeNamedTab", { title: title() })}
                              tooltip={t("tabs.closeTab")}
                              onPress={() => handleCloseTab(tab().id)}
                              class="size-5 shrink-0"
                            />
                          </If>
                        </View>
                      }
                    >
                      <If when={canSplitIntoCurrent()}>
                        <MenuItem
                          label={t("tabs.splitIntoCurrent")}
                          icon="columns-2"
                          onSelect={() => mergeTabIntoDualPane(tab().id, activeTabId(), "right")}
                        />
                      </If>
                      <If when={tab().dualPane}>
                        <MenuItem
                          label={t("tabs.splitIntoSeparate")}
                          icon="columns-2"
                          onSelect={() => splitPaneToNewTab("right", tab().id)}
                        />
                      </If>
                      <MenuItem
                        label={tab().pinned ? t("tabs.unpinTab") : t("tabs.pinTab")}
                        icon={tab().pinned ? "pin-off" : "pin"}
                        onSelect={() => togglePinTab(tab().id)}
                      />
                      <MenuItem
                        label={t("tabs.duplicateTab")}
                        icon="copy"
                        onSelect={() => duplicateTab(tab().id)}
                      />
                      <If when={tabs().length > 1}>
                        <MenuItem
                          label={t("tabs.moveToNewWindow")}
                          icon="external-link"
                          onSelect={() => moveTabToNewWindow(tab().id)}
                        />
                      </If>
                      <MenuItem
                        label={t("tabs.reopenClosedTab")}
                        icon="rotate-ccw"
                        shortcut={shortcutLabel("reopenTab")}
                        disabled={!canReopenClosedTab()}
                        onSelect={() => reopenClosedTab()}
                      />
                      <MenuSeparator />
                      <MenuItem
                        label={t("tabs.closeTab")}
                        icon="x"
                        shortcut={shortcutLabel("closeTab")}
                        onSelect={() => handleCloseTab(tab().id)}
                      />
                      <MenuItem
                        label={t("tabs.closeOtherTabs")}
                        disabled={!canCloseOthers()}
                        onSelect={() => closeOtherTabs(tab().id)}
                      />
                      <MenuItem
                        label={t("tabs.closeTabsToLeft")}
                        disabled={!canCloseLeft()}
                        onSelect={() => closeTabsToLeft(tab().id)}
                      />
                      <MenuItem
                        label={t("tabs.closeTabsToRight")}
                        disabled={!canCloseRight()}
                        onSelect={() => closeTabsToRight(tab().id)}
                      />
                    </ContextMenu>
                  </View>
                );
              }}
            </Each>
          </Scroll>

          <If when={tabLayout().overflows}>
            <View class="shrink-0 pb-1">
              <IconButton
                icon="chevron-right"
                size="xs"
                testID="tabbar-scroll-right"
                accessibilityLabel={t("tabs.scrollTabsRight")}
                disabled={!canScrollRight()}
                onPress={() =>
                  scrollTabsBy(Math.max(TAB_MIN_W * 2, Math.floor(tabLayout().stripWidth * 0.65)))
                }
              />
            </View>
          </If>

          <If when={hasDropIndicator()}>
            <View
              testID={
                isCrossWindowTabDropHovered()
                  ? "tabbar-cross-window-drop-indicator"
                  : activePaneDrag()
                    ? "tabbar-detach-indicator"
                    : "tabbar-drop-folder-indicator"
              }
              class={`h-8 min-w-28 shrink-0 flex-row items-center justify-center gap-1.5 rounded-t-lg border-x border-t border-dashed px-2.5 ${
                isTabBarDetachHovered() ||
                tabBarFolderDropHovered() ||
                isCrossWindowTabDropHovered()
                  ? "border-primary bg-primary/15"
                  : "border-primary/45 bg-primary/5"
              }`}
            >
              <Icon
                name={isCrossWindowTabDropHovered() ? "app-window" : "plus"}
                size={12}
                tone="primary"
              />
              <Text class="text-xs font-medium text-primary">
                {isCrossWindowTabDropHovered()
                  ? t("tabs.dropMoveToWindow")
                  : activePaneDrag()
                    ? isTabBarDetachHovered()
                      ? t("tabs.dropDetachTab")
                      : t("tabs.dropNewTab")
                    : t("tabs.dropNewTab")}
              </Text>
            </View>
          </If>

          <View class="shrink-0 pb-1 ps-0.5">
            <IconButton
              icon="plus"
              size="xs"
              variant="outline"
              accessibilityLabel={t("tabs.newTab")}
              tooltip={t("tabs.newTab")}
              shortcut={shortcutLabel("newTab")}
              onPress={() => openNewTab()}
              class="size-6 rounded-full"
            />
          </View>

          {/* Guaranteed trailing TitleBar grab region so the window remains draggable even when tabs overflow */}
          <View class="h-full min-w-8 flex-1" />
        </View>
      </View>
    </TitleBar>
  );
}
