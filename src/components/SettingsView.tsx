// Full-page Arke-style Settings tab (`settings://`) with left category navigation and live search.
import type { ScrollRef } from "nsh";
import { cleanup, effect, Scroll, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { DiskTree } from "disk-tree";
import { t } from "../i18n";
import { activeTabId, currentWindowId } from "../store";
import { Icon, IconButton, Input, MOTION_CLASSES, Text } from "../ui";
import {
  ABOUT_KEYWORDS,
  AUTO_TIDY_KEYWORDS,
  clearRequestedSettingsSection,
  DISK_TREE_KEYWORDS,
  getSettingsTabState,
  GIT_KEYWORDS,
  matchesFilter,
  PREVIEW_KEYWORDS,
  requestedSettingsSection,
  saveSettingsTabState,
  SECTIONS,
  SETTINGS_KEYWORDS,
  SMART_COLLECTIONS_KEYWORDS,
  STARTUP_GROUP_KEYWORDS,
  type SettingsSectionId,
  type ShowCardFn,
} from "./settings/settingsShared";
import { SettingsAboutSection } from "./settings/SettingsAboutSection";
import { SettingsAppearanceSection } from "./settings/SettingsAppearanceSection";
import { SettingsFilesSection } from "./settings/SettingsFilesSection";
import { SettingsGeneralSection } from "./settings/SettingsGeneralSection";
import { SettingsGitSection } from "./settings/SettingsGitSection";
import { SettingsPreviewSection } from "./settings/SettingsPreviewSection";
import { SettingsShortcutsSection } from "./settings/SettingsShortcutsSection";
import { SettingsSmartSection } from "./settings/SettingsSmartSection";
import { SettingsTidySection } from "./settings/SettingsTidySection";
import { SettingsToolsSection } from "./settings/SettingsToolsSection";

export function SettingsView() {
  const initialKey = `${currentWindowId()}:${activeTabId()}`;
  const initialSaved = getSettingsTabState(initialKey);
  const activeSection = signal<SettingsSectionId>(initialSaved?.section ?? "general");
  const filterQuery = signal(initialSaved?.query ?? "");
  const cpuCount = DiskTree.cpuCount();
  let scrollRef: ScrollRef | undefined;
  let scrollY = initialSaved?.scrollY ?? 0;
  let scrollRestoreLockUntil = scrollY > 0 ? Date.now() + 140 : 0;
  let scrollTimer1: ReturnType<typeof setTimeout> | undefined;
  let scrollTimer2: ReturnType<typeof setTimeout> | undefined;

  const persistCurrentState = () => {
    saveSettingsTabState(`${currentWindowId()}:${activeTabId()}`, {
      section: activeSection(),
      query: filterQuery(),
      scrollY,
    });
  };

  cleanup(() => {
    if (scrollTimer1 !== undefined) clearTimeout(scrollTimer1);
    if (scrollTimer2 !== undefined) clearTimeout(scrollTimer2);
  });

  effect(() => {
    persistCurrentState();
  });

  effect(() => {
    const requested = requestedSettingsSection();
    if (requested) {
      filterQuery.set("");
      activeSection.set(requested);
      scrollY = 0;
      scrollRef?.scrollTo({ y: 0, animated: false });
      clearRequestedSettingsSection();
    }
  });
  const isSearching = () => filterQuery().trim().length > 0;
  const currentSectionMeta = () =>
    SECTIONS.find((s) => s.id === activeSection()) ?? SECTIONS[0];

  const showCard: ShowCardFn = (section, keywords) => {
    if (isSearching()) return matchesFilter(filterQuery(), keywords);
    return activeSection() === section;
  };

  const anyVisibleCard = () =>
    showCard("general", STARTUP_GROUP_KEYWORDS) ||
    showCard("appearance", SETTINGS_KEYWORDS.language) ||
    showCard("appearance", SETTINGS_KEYWORDS.theme) ||
    showCard("appearance", SETTINGS_KEYWORDS.accent) ||
    showCard("appearance", SETTINGS_KEYWORDS.backdrop) ||
    showCard("appearance", SETTINGS_KEYWORDS.typography) ||
    showCard("appearance", SETTINGS_KEYWORDS.icons) ||
    showCard("files", SETTINGS_KEYWORDS.folderView) ||
    showCard("files", SETTINGS_KEYWORDS.hidden) ||
    showCard("files", SETTINGS_KEYWORDS.fileTags) ||
    showCard("files", SETTINGS_KEYWORDS.folderSizes) ||
    showCard("files", SETTINGS_KEYWORDS.quickAccess) ||
    showCard("files", SETTINGS_KEYWORDS.pinnedMenu) ||
    showCard("preview", PREVIEW_KEYWORDS) ||
    showCard("shortcuts", SETTINGS_KEYWORDS.shortcuts) ||
    showCard("launcher", SETTINGS_KEYWORDS.launcher) ||
    showCard("disktree", DISK_TREE_KEYWORDS) ||
    showCard("smart", SMART_COLLECTIONS_KEYWORDS) ||
    showCard("tidy", AUTO_TIDY_KEYWORDS) ||
    showCard("git", GIT_KEYWORDS) ||
    showCard("about", ABOUT_KEYWORDS);

  return (
    <View testID="settings-view" class="flex-1 min-h-0 bg-card">
      {/* Top Settings Header with Arke-style "Find a setting" search */}
      <View class="h-12 shrink-0 flex-row items-center justify-between gap-4 border-b border-border bg-card px-5">
        <View class="flex-row items-center gap-2">
          <Icon name="settings" size={16} tone="primary" />
          <Text class="text-sm font-semibold text-foreground">{t("common.settings")}</Text>
        </View>

        <View class="h-8 w-64 flex-row items-center gap-1.5 rounded-full border border-input bg-background px-3">
          <Icon name="search" size={13} tone="muted" />
          <Input
            value={filterQuery()}
            onChange={filterQuery.set}
            placeholder={t("settings.findSetting")}
            accessibilityLabel={t("settings.findSetting")}
            returnKeyType="search"
            testID="settings-search-input"
            class="h-6 flex-1 border-0 bg-transparent px-0 text-xs"
          />
          <If when={filterQuery().length > 0}>
            <IconButton
              icon="x"
              size="xs"
              accessibilityLabel={t("settings.clearSearch")}
              onPress={() => filterQuery.set("")}
              class="size-4 rounded-full"
            />
          </If>
        </View>
      </View>

      {/* Arke Two-Column Split: Left Category Nav | Right Settings Content */}
      <View class="flex-1 min-h-0 flex-row">
        {/* Left Category Navigation */}
        <View class="w-52 shrink-0 gap-1 border-r border-border bg-background/50 p-2.5">
          <Each of={SECTIONS} key={(s) => s.id}>
            {(sec) => {
              const selected = () => !isSearching() && activeSection() === sec().id;
              return (
                <BaseButton
                  selected={selected()}
                  testID={`settings-nav-${sec().id}`}
                  accessibilityLabel={t("settings.sectionA11y", { label: sec().label() })}
                  onPress={() => {
                    filterQuery.set("");
                    activeSection.set(sec().id);
                    scrollY = 0;
                    scrollRef?.scrollTo({ y: 0, animated: false });
                    persistCurrentState();
                  }}
                  class={`h-8 flex-row items-center gap-2.5 rounded-lg px-3 focus-visible:outline-2 focus-visible:outline-ring ${
                    selected()
                      ? "bg-accent"
                      : "bg-transparent hover:bg-muted/70"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Icon
                    name={sec().icon}
                    size={14}
                    tone={selected() ? "primary" : "muted"}
                  />
                  <Text
                    class={`flex-1 truncate text-[13px] ${
                      selected()
                        ? "font-semibold text-foreground"
                        : "font-medium text-muted-foreground"
                    }`}
                  >
                    {sec().label()}
                  </Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>

        {/* Right Scrollable Settings Canvas */}
        <Scroll
          ref={(r) => {
            scrollRef = r;
            const targetY = scrollY;
            if (targetY > 0) {
              scrollRestoreLockUntil = Date.now() + 140;
              r.scrollTo({ y: targetY, animated: false });
              if (scrollTimer1 !== undefined) clearTimeout(scrollTimer1);
              if (scrollTimer2 !== undefined) clearTimeout(scrollTimer2);
              scrollTimer1 = setTimeout(() => {
                scrollTimer1 = undefined;
                scrollRef?.scrollTo({ y: targetY, animated: false });
              }, 0);
              scrollTimer2 = setTimeout(() => {
                scrollTimer2 = undefined;
                scrollRef?.scrollTo({ y: targetY, animated: false });
              }, 50);
            }
          }}
          onScroll={(e) => {
            if (Date.now() < scrollRestoreLockUntil) return;
            scrollY = Math.max(0, Math.round(e.offset.y));
            persistCurrentState();
          }}
          class="flex-1 min-w-0"
        >
          <View class="w-full max-w-[740px] gap-5 px-8 py-6">
            {/* Page Heading */}
            <View class="gap-1">
              <Text role="header" class="text-lg font-semibold text-foreground">
                {isSearching() ? t("settings.searchResults") : currentSectionMeta().label()}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {isSearching()
                  ? t("settings.showingMatching", { query: filterQuery().trim() })
                  : currentSectionMeta().description()}
              </Text>
            </View>

            <SettingsGeneralSection showCard={showCard} />
            <SettingsAppearanceSection showCard={showCard} />
            <SettingsFilesSection showCard={showCard} />
            <SettingsPreviewSection showCard={showCard} />
            <SettingsShortcutsSection showCard={showCard} />
            <SettingsToolsSection showCard={showCard} cpuCount={cpuCount} />
            <SettingsSmartSection showCard={showCard} />
            <SettingsTidySection showCard={showCard} />
            <SettingsGitSection showCard={showCard} />
            <SettingsAboutSection showCard={showCard} cpuCount={cpuCount} />

            {/* Empty Search State */}
            <If when={!anyVisibleCard()}>
              <View class="items-center justify-center gap-2 rounded-xl border border-border bg-background/40 py-12 px-4">
                <Icon name="search" size={20} tone="muted" />
                <Text class="text-sm font-medium text-foreground">{t("settings.noMatchingTitle")}</Text>
                <Text class="text-xs text-muted-foreground">
                  {t("settings.noMatchingDesc")}
                </Text>
              </View>
            </If>
          </View>
        </Scroll>
      </View>
    </View>
  );
}
