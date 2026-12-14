import type { InputRef, ViewRef } from "nsh";
import { cleanup, computed, effect, keymap, Overlay, signal, View } from "nsh";
import { Button as BaseButton, Toolbar } from "nsh/base";
import { FileSystem, type FileEntry, type PathSegment } from "explorer-fs";
import { localizedTagLabel, t } from "../i18n";
import {
  archiveViewPath,
  canGoBack,
  canGoForward,
  canGoUp,
  currentPath,
  detailsOpen,
  diskTreeTargetFromPath,
  drives,
  dualPaneEnabled,
  editingPath,
  goBack,
  goForward,
  goUp,
  HOME_VIEW_PATH,
  isArchiveView,
  isBrowsableArchivePath,
  isHomeView,
  isLinuxView,
  isNonDirectoryPath,
  isSettingsView,
  isSmartView,
  isTagView,
  isTrashView,
  isVirtualView,
  moveSelection,
  navigate,
  nextConditionId,
  openCreateSmartCollectionDialog,
  parseArchiveViewPath,
  pathSegments,
  primarySelectedEntry,
  quickSearchEnabled,
  smartCollectionDisplayName,
  smartCollectionForPath,
  smartCollectionsDefaultRecursive,
  smartCollectionsEnabled,
  smartCollectionsMaxDepth,
  recentPaths,
  refresh,
  requestPaneFocus,
  searchQuery,
  searchScope,
  selectEdge,
  setEditingPath,
  setKeyboardZone,
  setSearchQuery,
  setSearchScope,
  shortcutLabel,
  showHidden,
  tagColorFromPath,
  tagDef,
  toggleDetailsPane,
  toggleDualPane,
  toggleSearchScope,
} from "../store";
import {
  computeTabCompletion,
  filterDirSuggestions,
  filterDriveAndRecentSuggestions,
  parsePathDraft,
  type PathSuggestion,
} from "../pathAutocomplete";
import {
  Icon,
  IconButton,
  Input,
  Menu,
  MenuItem,
  MOTION_CLASSES,
  Text,
  TooltipBubble,
  TruncatedText,
} from "../ui";
import { estimateRenderedTextWidth } from "../ui/Primitives";

export interface VisibleBreadcrumbSegment {
  segment: PathSegment;
  maxTextWidth: number;
  isCurrent: boolean;
}

export interface BreadcrumbLayoutResult {
  hidden: PathSegment[];
  visible: VisibleBreadcrumbSegment[];
}

const BREADCRUMB_CHEVRON_W = 16;
const BREADCRUMB_BTN_PAD_W = 18;
const BREADCRUMB_OVERFLOW_BTN_W = 36;
const BREADCRUMB_EDIT_RESERVE_W = 36;

/**
 * Windows Explorer-style breadcrumb layout: caps overly long folder names with ellipsis and
 * collapses leading ancestor segments into an overflow dropdown when the path exceeds width.
 */
export function computeBreadcrumbLayout(
  segments: PathSegment[],
  containerWidth: number,
): BreadcrumbLayoutResult {
  if (segments.length === 0) {
    return { hidden: [], visible: [] };
  }

  const budget = Math.max(
    120,
    (containerWidth > 0 ? containerWidth : 520) - BREADCRUMB_EDIT_RESERVE_W,
  );
  const ancestorMaxText = Math.min(148, Math.max(64, Math.floor(budget * 0.34)));
  const currentMaxText = Math.min(220, Math.max(88, Math.floor(budget * 0.52)));

  const naturalWidths = segments.map((s) =>
    Math.ceil(estimateRenderedTextWidth(s.label, "text-xs font-medium")),
  );
  const cappedTextWidths = segments.map((_, idx) => {
    const cap = idx === segments.length - 1 ? currentMaxText : ancestorMaxText;
    return Math.min(naturalWidths[idx], cap);
  });
  const segmentCost = (idx: number) =>
    BREADCRUMB_CHEVRON_W + BREADCRUMB_BTN_PAD_W + cappedTextWidths[idx];

  // Always keep the deepest (current) folder visible, then pack ancestors right-to-left.
  let firstVisibleIdx = segments.length - 1;
  let usedWidth = segmentCost(firstVisibleIdx);

  for (let i = segments.length - 2; i >= 0; i--) {
    const cost = segmentCost(i);
    const reserveOverflow = i > 0 ? BREADCRUMB_OVERFLOW_BTN_W : 0;
    if (usedWidth + cost + reserveOverflow <= budget) {
      usedWidth += cost;
      firstVisibleIdx = i;
    } else {
      break;
    }
  }

  const hidden = segments.slice(0, firstVisibleIdx);
  const visibleSlice = segments.slice(firstVisibleIdx);
  const lastIdx = segments.length - 1;
  const nonCurrentUsed =
    (hidden.length > 0 ? BREADCRUMB_OVERFLOW_BTN_W : 0) +
    (usedWidth - cappedTextWidths[lastIdx]);
  const remainingForCurrent = Math.max(64, budget - nonCurrentUsed);

  const visible: VisibleBreadcrumbSegment[] = visibleSlice.map((segment, relIdx) => {
    const origIdx = firstVisibleIdx + relIdx;
    const isCurrent = origIdx === lastIdx;
    return {
      segment,
      maxTextWidth: isCurrent ? Math.min(Math.max(currentMaxText, remainingForCurrent), remainingForCurrent) : ancestorMaxText,
      isCurrent,
    };
  });

  return { hidden, visible };
}

/** Active while editing the address bar path so Tab, arrows, and Escape drive autocomplete cleanly. */
function PathAutocompleteKeys(props: {
  onStep: (delta: -1 | 1) => void;
  onTab: () => void;
  onEscape: () => void;
  onSelectAll: () => void;
}) {
  keymap.bind(
    {
      up: () => props.onStep(-1),
      down: () => props.onStep(1),
    },
    { when: "always", repeat: true, forFocus: true, overFocused: true },
  );
  keymap.bind(
    {
      tab: () => props.onTab(),
      escape: () => props.onEscape(),
      "mod+l": () => props.onSelectAll(),
    },
    { when: "always", forFocus: true, overFocused: true },
  );
  return null;
}

/** Active while the address bar search box has focus so ArrowDown moves cleanly into the result list. */
function SearchInputKeys(props: {
  onArrowDown: () => void;
  onEscape: () => void;
}) {
  keymap.bind(
    {
      down: () => props.onArrowDown(),
      escape: () => props.onEscape(),
    },
    { when: "always", forFocus: true, overFocused: true },
  );
  return null;
}

/** Row 2: Back/Forward/Up/Refresh + Full-width Pill Breadcrumb/Search Bar + Pane Toggles. */
export function AddressBar(props: {
  onPathInputRef?: (ref: InputRef) => void;
  onSearchInputRef?: (ref: InputRef) => void;
}) {
  const pathDraft = signal(currentPath());
  const searchFocused = signal(false);
  const breadcrumbWidth = signal(0);
  const breadcrumbLayout = computed(() =>
    computeBreadcrumbLayout(pathSegments(), breadcrumbWidth()),
  );
  let localSearchInputRef: InputRef | undefined;

  const focusResultsFromSearch = () => {
    localSearchInputRef?.blur();
    searchFocused.set(false);
    setKeyboardZone("files");
    requestPaneFocus();
    if (primarySelectedEntry() === null) {
      selectEdge("first", false);
    } else {
      moveSelection(1, false);
    }
  };

  const escapeSearchInput = () => {
    if (searchQuery().length > 0) {
      setSearchQuery("");
      return;
    }
    localSearchInputRef?.blur();
    searchFocused.set(false);
    setKeyboardZone("files");
    requestPaneFocus();
  };
  const suggestions = signal<PathSuggestion[]>([]);
  const selectedIdx = signal(-1);
  const popupAnchor = signal<{ x: number; y: number; width: number } | null>(null);
  let pathInput: InputRef | undefined;
  let omnibarRef: ViewRef | undefined;
  let cachedDirKey = "";
  let cachedEntries: FileEntry[] = [];
  let fetchSeq = 0;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;
  let selectTimers: ReturnType<typeof setTimeout>[] = [];
  let didSelectInitial = false;
  let userEdited = false;

  const clearBlurTimer = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const clearSelectionTimers = () => {
    for (const id of selectTimers) clearTimeout(id);
    selectTimers = [];
  };

  const selectAllPathText = () => {
    if (!pathInput || !editingPath()) return;
    const len = pathDraft().length;
    pathInput.focus();
    if (len > 0) {
      pathInput.setSelection(0, len);
    }
  };

  const scheduleInitialSelectAll = () => {
    clearSelectionTimers();
    for (const delay of [0, 32]) {
      const id = setTimeout(() => {
        selectTimers = selectTimers.filter((t) => t !== id);
        if (!userEdited && editingPath()) {
          selectAllPathText();
        }
      }, delay);
      selectTimers.push(id);
    }
  };

  cleanup(() => {
    clearBlurTimer();
    clearSelectionTimers();
  });

  effect(() => {
    const p = currentPath();
    if (!editingPath()) {
      pathDraft.set(
        isVirtualView(p) || isLinuxView(p) || isSmartView(p)
          ? ""
          : (parseArchiveViewPath(p)?.archivePath ?? p),
      );
    }
  });

  effect(() => {
    const isEditing = editingPath();
    clearBlurTimer();
    clearSelectionTimers();
    didSelectInitial = false;
    userEdited = false;
    if (!isEditing) {
      fetchSeq += 1;
      cachedDirKey = "";
      cachedEntries = [];
      suggestions.set([]);
      selectedIdx.set(-1);
      popupAnchor.set(null);
      return;
    }
    if (omnibarRef) {
      void omnibarRef
        .measure()
        .then((m) => {
          if (!m || !editingPath()) return;
          popupAnchor.set({
            x: m.pagePosition.x,
            y: m.pagePosition.y + m.bounds.size.height + 4,
            width: m.bounds.size.width,
          });
        })
        .catch(() => {});
    }
  });

  effect(() => {
    if (!editingPath()) return;
    const draft = pathDraft();
    const mountDrives = drives();
    const recents = recentPaths();
    const hidden = showHidden();

    const parsed = parsePathDraft(draft);
    if (parsed.kind === "drives") {
      fetchSeq += 1;
      suggestions.set(filterDriveAndRecentSuggestions(mountDrives, recents, parsed.prefix));
      selectedIdx.set(-1);
      return;
    }

    const dirKey = `${parsed.dir.toLowerCase()}::${hidden ? "1" : "0"}`;
    if (dirKey === cachedDirKey) {
      fetchSeq += 1;
      suggestions.set(filterDirSuggestions(cachedEntries, parsed.prefix));
      selectedIdx.set(-1);
      return;
    }

    const seq = ++fetchSeq;
    void FileSystem.listDir(parsed.dir, hidden)
      .then((listing) => {
        if (seq !== fetchSeq || !editingPath()) return;
        cachedDirKey = dirKey;
        cachedEntries = listing.entries;
        suggestions.set(filterDirSuggestions(listing.entries, parsed.prefix));
        selectedIdx.set(-1);
      })
      .catch(() => {
        if (seq !== fetchSeq) return;
        suggestions.set([]);
        selectedIdx.set(-1);
      });
  });

  const startPathEdit = () => {
    clearBlurTimer();
    const cur = currentPath();
    pathDraft.set(
      isVirtualView(cur) || isLinuxView(cur) || isSmartView(cur)
        ? ""
        : (parseArchiveViewPath(cur)?.archivePath ?? cur),
    );
    setEditingPath(true);
  };

  const cancelPathEdit = () => {
    clearBlurTimer();
    setEditingPath(false);
  };

  const commitSuggestion = (targetPath: string) => {
    clearBlurTimer();
    setEditingPath(false);
    navigate(targetPath);
  };

  const commitPathEdit = () => {
    clearBlurTimer();
    const idx = selectedIdx();
    const list = suggestions();
    const rawPicked = idx >= 0 && idx < list.length ? list[idx].path : pathDraft().trim();
    const picked =
      rawPicked && !isArchiveView(rawPicked) && isBrowsableArchivePath(rawPicked)
        ? archiveViewPath(rawPicked)
        : rawPicked;
    setEditingPath(false);
    if (picked && picked !== currentPath()) {
      navigate(picked);
    }
  };

  const stepSuggestion = (delta: -1 | 1) => {
    const list = suggestions();
    if (list.length === 0) return;
    const cur = selectedIdx();
    if (cur < 0) {
      selectedIdx.set(delta > 0 ? 0 : list.length - 1);
    } else {
      selectedIdx.set((cur + delta + list.length) % list.length);
    }
  };

  const applyTabCompletion = () => {
    clearBlurTimer();
    const next = computeTabCompletion(pathDraft(), suggestions(), selectedIdx());
    if (next) {
      pathDraft.set(next);
      selectedIdx.set(-1);
    }
  };

  const handlePathBlur = () => {
    clearBlurTimer();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      setEditingPath(false);
    }, 140);
  };

  return (
    <View class="h-11 flex-row items-center gap-2 border-b border-border bg-card px-2.5">
      <Toolbar accessibilityLabel={t("addressBar.navigation")} class="flex-row items-center gap-0.5">
        <IconButton
          icon="arrow-left"
          accessibilityLabel={t("addressBar.back")}
          shortcut={shortcutLabel("goBack")}
          disabled={!canGoBack()}
          onPress={goBack}
        />
        <IconButton
          icon="arrow-right"
          accessibilityLabel={t("addressBar.forward")}
          shortcut={shortcutLabel("goForward")}
          disabled={!canGoForward()}
          onPress={goForward}
        />
        <IconButton
          icon="arrow-up"
          accessibilityLabel={t("addressBar.upToParent")}
          shortcut={shortcutLabel("goUp")}
          disabled={!canGoUp()}
          onPress={goUp}
        />
        <IconButton
          icon="refresh-cw"
          accessibilityLabel={t("common.refresh")}
          shortcut={shortcutLabel("refresh")}
          onPress={refresh}
        />
      </Toolbar>

      {/* Full-width Pill Omnibar: Home + Breadcrumb Path | Inline Filter/Search */}
      <View
        ref={(r) => (omnibarRef = r)}
        class="flex-1 min-w-0 h-8 flex-row items-center rounded-full border border-input bg-background px-2.5 gap-1.5"
      >
        <IconButton
          icon="home"
          size="xs"
          iconTone={isHomeView(currentPath()) ? "primary" : "muted"}
          accessibilityLabel={t("addressBar.goToHome")}
          tooltip={t("common.home")}
          onPress={() => navigate(HOME_VIEW_PATH)}
          class="size-6 rounded-full"
        />

        <View class="flex-1 min-w-0">
          <If
            when={editingPath()}
            else={
              <View
                onLayout={(e) => {
                  const w = Math.round(e.bounds.size.width);
                  if (w > 0 && Math.abs(w - breadcrumbWidth()) >= 2) {
                    breadcrumbWidth.set(w);
                  }
                }}
                class="h-7 flex-row items-center overflow-hidden"
              >
                <If
                  when={
                    isVirtualView(currentPath()) ||
                    isTagView(currentPath()) ||
                    isLinuxView(currentPath()) ||
                    isSmartView(currentPath())
                  }
                  else={
                    <View class="flex-row items-center gap-0.5 overflow-hidden">
                      <If when={breadcrumbLayout().hidden.length > 0}>
                        <View class="flex-row items-center shrink-0">
                          <View class="px-0.5">
                            <Icon name="chevron-right" size={12} tone="muted" />
                          </View>
                          <Menu
                            trigger={
                              <BaseButton
                                testID="addressbar-overflow-btn"
                                accessibilityLabel={t("addressBar.hiddenFolders")}
                                tooltip={<TooltipBubble label={t("addressBar.hiddenFolders")} />}
                                class={`h-6 w-6 items-center justify-center rounded-full hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                              >
                                <Icon name="more-horizontal" size={13} tone="muted" />
                              </BaseButton>
                            }
                          >
                            <Each of={breadcrumbLayout().hidden} key={(seg) => seg.path}>
                              {(seg) => (
                                <MenuItem
                                  label={seg().label}
                                  icon={/^[A-Za-z]:\\?$/.test(seg().path) ? "hard-drive" : "folder"}
                                  onSelect={() => navigate(seg().path)}
                                />
                              )}
                            </Each>
                          </Menu>
                        </View>
                      </If>
                      <Each of={breadcrumbLayout().visible} key={(item) => item.segment.path}>
                        {(item) => (
                          <View class="flex-row items-center min-w-0">
                            <View class="px-0.5 shrink-0">
                              <Icon name="chevron-right" size={12} tone="muted" />
                            </View>
                            <BaseButton
                              accessibilityLabel={t("addressBar.navigateTo", {
                                label: item().segment.label,
                              })}
                              onPress={() => navigate(item().segment.path)}
                              style={{ maxWidth: item().maxTextWidth + 18 }}
                              class={`h-6 min-w-0 items-center justify-center rounded-full px-2 hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                            >
                              <TruncatedText
                                text={item().segment.label}
                                knownWidth={item().maxTextWidth}
                                class={`truncate text-xs font-medium ${
                                  item().isCurrent ? "text-foreground" : "text-foreground"
                                }`}
                              />
                            </BaseButton>
                          </View>
                        )}
                      </Each>
                    </View>
                  }
                >
                  <If
                    when={isSmartView(currentPath())}
                    else={
                      <If
                        when={tagColorFromPath(currentPath())}
                    else={
                      <If
                        when={diskTreeTargetFromPath(currentPath())}
                        else={
                          <If
                            when={isTrashView(currentPath())}
                            else={
                              <If
                                when={isLinuxView(currentPath())}
                                else={
                                  <Text class="px-1 text-xs font-medium text-muted-foreground">
                                    {isSettingsView(currentPath())
                                      ? t("common.settings")
                                      : t("common.home")}
                                  </Text>
                                }
                              >
                                <View class="flex-row items-center gap-1.5 px-1.5">
                                  <Icon name="linux" size={13} tone="primary" />
                                  <Text class="text-xs font-medium text-foreground">
                                    {t("sidebar.wsl")}
                                  </Text>
                                </View>
                              </If>
                            }
                          >
                            <View class="flex-row items-center gap-1.5 px-1.5">
                              <Icon name="trash-2" size={12} tone="primary" />
                              <Text class="text-xs font-medium text-foreground">
                                {t("common.recycleBin")}
                              </Text>
                            </View>
                          </If>
                        }
                      >
                        {(dtRoot) => (
                          <View class="flex-row items-center gap-1.5 px-1.5 min-w-0">
                            <Icon name="chart-pie" size={12} tone="primary" />
                            <Text class="truncate text-xs font-medium text-foreground">
                              {t("tabs.diskTreePrefix", { name: dtRoot() })}
                            </Text>
                          </View>
                        )}
                      </If>
                    }
                  >
                    {(color) => (
                      <View class="flex-row items-center gap-1.5 px-1.5">
                        <View
                          style={{ backgroundColor: tagDef(color()).hex }}
                          class="size-2.5 rounded-full"
                        />
                        <Text class="text-xs font-medium text-foreground">
                          {t("tags.tagTitle", { label: localizedTagLabel(tagDef(color()).id) })}
                        </Text>
                      </View>
                    )}
                  </If>
                    }
                  >
                    <View class="flex-row items-center gap-1.5 px-1.5 min-w-0">
                      <Icon
                        name={smartCollectionForPath(currentPath())?.icon ?? "sparkles"}
                        size={12}
                        tone="primary"
                      />
                      <Text class="truncate text-xs font-medium text-foreground">
                        {smartCollectionForPath(currentPath())
                          ? smartCollectionDisplayName(smartCollectionForPath(currentPath())!)
                          : t("smartCollections.title")}
                      </Text>
                    </View>
                  </If>
                </If>
                <BaseButton
                  accessibilityLabel={t("addressBar.editPath")}
                  onPress={startPathEdit}
                  class="flex-1 h-full min-w-8"
                />
              </View>
            }
          >
            <Input
              ref={(r) => {
                pathInput = r;
                props.onPathInputRef?.(r);
                scheduleInitialSelectAll();
              }}
              value={pathDraft()}
              onChange={(v) => {
                userEdited = true;
                clearSelectionTimers();
                pathDraft.set(v);
              }}
              onFocus={() => {
                clearBlurTimer();
                if (!didSelectInitial && !userEdited) {
                  didSelectInitial = true;
                  scheduleInitialSelectAll();
                }
              }}
              onSubmit={commitPathEdit}
              onBlur={handlePathBlur}
              autoFocus
              selectTextOnFocus
              placeholder={t("addressBar.enterFolderPath")}
              accessibilityLabel={t("addressBar.folderPath")}
              returnKeyType="done"
              testID="path-input"
              class="h-6 border-0 bg-transparent px-1 text-xs"
            />
            <PathAutocompleteKeys
              onStep={stepSuggestion}
              onTab={applyTabCompletion}
              onEscape={cancelPathEdit}
              onSelectAll={selectAllPathText}
            />
          </If>
        </View>

        <If
          when={
            !isSettingsView(currentPath()) &&
            !isTrashView(currentPath()) &&
            !diskTreeTargetFromPath(currentPath()) &&
            (!isHomeView(currentPath()) || quickSearchEnabled())
          }
        >
          <View class="h-4 w-px bg-border" />
          <View
            class={`${
              quickSearchEnabled() ? "w-64" : "w-44"
            } flex-row items-center gap-1.5 ps-1`}
          >
            <Icon
              name={
                isHomeView(currentPath()) || searchScope() === "global"
                  ? "hard-drive"
                  : "search"
              }
              size={13}
              tone={
                isHomeView(currentPath()) || searchScope() === "global"
                  ? "primary"
                  : "muted"
              }
            />
            <Input
              ref={(r) => {
                localSearchInputRef = r;
                props.onSearchInputRef?.(r);
              }}
              value={searchQuery()}
              onChange={(val) => {
                if (isHomeView(currentPath()) && quickSearchEnabled() && searchScope() !== "global") {
                  setSearchScope("global");
                }
                setSearchQuery(val);
              }}
              onFocus={() => searchFocused.set(true)}
              onBlur={() => searchFocused.set(false)}
              onSubmit={focusResultsFromSearch}
              placeholder={
                isHomeView(currentPath()) || searchScope() === "global"
                  ? t("addressBar.searchAllDisks")
                  : t("addressBar.filterFolder")
              }
              accessibilityLabel={
                isHomeView(currentPath()) || searchScope() === "global"
                  ? t("addressBar.searchAllDisks")
                  : t("addressBar.filterCurrentFolder")
              }
              returnKeyType="search"
              testID="search-input"
              class="h-6 flex-1 border-0 bg-transparent px-0 text-xs"
            />
            <If when={searchFocused()}>
              <SearchInputKeys
                onArrowDown={focusResultsFromSearch}
                onEscape={escapeSearchInput}
              />
            </If>
            <If
              when={
                smartCollectionsEnabled() &&
                searchQuery().trim().length > 0 &&
                searchScope() === "folder" &&
                !isNonDirectoryPath(currentPath())
              }
            >
              <IconButton
                testID="save-filter-smart-btn"
                icon="sparkles"
                size="xs"
                tooltip={t("smartCollections.saveFilterTooltip")}
                accessibilityLabel={t("smartCollections.saveFilterTooltip")}
                onPress={() => {
                  const q = searchQuery().trim();
                  const dir = currentPath();
                  openCreateSmartCollectionDialog({
                    name: q,
                    icon: "sparkles",
                    roots: [dir],
                    recursive: smartCollectionsDefaultRecursive(),
                    maxDepth: smartCollectionsMaxDepth(),
                    matchMode: "all",
                    conditions: [
                      {
                        id: nextConditionId(),
                        field: "name",
                        op: "contains",
                        value: q,
                        caseSensitive: false,
                      },
                    ],
                  });
                }}
                class="size-5 rounded-full"
              />
            </If>
            <If when={searchQuery().length > 0}>
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel={t("common.clearFilter")}
                onPress={() => setSearchQuery("")}
                class="size-4 rounded-full"
              />
            </If>
            <If when={quickSearchEnabled() && !isHomeView(currentPath())}>
              <BaseButton
                testID="search-scope-toggle"
                accessibilityLabel={
                  searchScope() === "global"
                    ? t("addressBar.switchToFolderSearch")
                    : t("addressBar.switchToGlobalSearch")
                }
                tooltip={
                  <TooltipBubble
                    label={
                      searchScope() === "global"
                        ? t("addressBar.switchToFolderSearch")
                        : t("addressBar.switchToGlobalSearch")
                    }
                    shortcut={shortcutLabel("fullDiskSearch")}
                  />
                }
                onPress={() => toggleSearchScope()}
                class={`min-h-6 shrink-0 flex-row items-center rounded-full px-2 py-0.5 focus-visible:outline-none ${
                  searchScope() === "global"
                    ? "bg-primary/15"
                    : "bg-muted/80 hover:bg-muted"
                }`}
              >
                <Text
                  class={`text-[11px] font-medium ${
                    searchScope() === "global" ? "text-primary" : "text-muted-foreground"
                  }`}
                >
                  {searchScope() === "global"
                    ? t("addressBar.scopeGlobalShort")
                    : t("addressBar.scopeFolderShort")}
                </Text>
              </BaseButton>
            </If>
          </View>
        </If>
      </View>

      <View class="flex-row items-center gap-0.5">
        <IconButton
          icon="columns-2"
          accessibilityLabel={t("addressBar.dualPane")}
          tooltip={dualPaneEnabled() ? t("addressBar.closeDualPane") : t("addressBar.dualPane")}
          shortcut={shortcutLabel("dualPane")}
          selected={dualPaneEnabled()}
          onPress={toggleDualPane}
        />
        <IconButton
          icon="panel-right"
          accessibilityLabel={
            detailsOpen() ? t("addressBar.hideDetailsPane") : t("addressBar.showDetailsPane")
          }
          selected={detailsOpen()}
          onPress={toggleDetailsPane}
        />
      </View>
      <If when={editingPath() && suggestions().length > 0 && popupAnchor()}>
        {() => {
          const anchor = () => popupAnchor()!;
          const indexed = () =>
            suggestions().map((item, idx) => ({ item, idx }));
          return (
            <Overlay
              anchor={{ x: anchor().x, y: anchor().y }}
              placement="bottom"
              align="start"
            >
              <View
                testID="path-autocomplete-popup"
                style={{ width: Math.max(320, Math.min(680, anchor().width)) }}
                class="rounded-xl border border-border bg-popover p-1.5 shadow-xl gap-0.5"
              >
                <View class="flex-row items-center justify-between px-2 py-1">
                  <Text class="text-[11px] font-medium text-muted-foreground">
                    {t("addressBar.foldersAndDrives")}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {t("addressBar.autocompleteHint")}
                  </Text>
                </View>
                <Each of={indexed()} key={(row) => `${row.item.kind}:${row.item.path}`}>
                  {(row) => {
                    const active = () => row().idx === selectedIdx();
                    const iconName = () =>
                      row().item.kind === "drive"
                        ? "hard-drive"
                        : row().item.kind === "recent"
                          ? "folder-open"
                          : "folder";
                    return (
                      <BaseButton
                        selected={active()}
                        accessibilityLabel={t("addressBar.autocompleteLabel", { label: row().item.label })}
                        onPress={() => commitSuggestion(row().item.path)}
                        class={`h-7 flex-row items-center gap-2 rounded-(--radius) px-2 ${
                          active()
                            ? "bg-accent"
                            : "hover:bg-muted active:bg-accent"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <Icon
                          name={iconName()}
                          size={14}
                          tone={row().item.kind === "folder" ? "folder" : "primary"}
                        />
                        <Text
                          class={`flex-1 truncate text-xs ${
                            active() ? "font-semibold text-foreground" : "text-foreground"
                          }`}
                        >
                          {row().item.label}
                        </Text>
                        <If when={row().item.detail}>
                          {(detail) => (
                            <Text class="max-w-[50%] truncate text-[11px] text-muted-foreground">
                              {detail()}
                            </Text>
                          )}
                        </If>
                      </BaseButton>
                    );
                  }}
                </Each>
              </View>
            </Overlay>
          );
        }}
      </If>
    </View>
  );
}
