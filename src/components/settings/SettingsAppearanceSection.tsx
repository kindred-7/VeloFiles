// Appearance settings section (language, theme, accent color, window backdrop, typography, file icons).
import { colorScheme, computed, List, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { localizedAccentLabel, t, type LanguagePreference } from "../../i18n";
import {
  accentColor,
  BUNDLED_FONT_FAMILY,
  DEFAULT_FONT_SIZE,
  FONT_SIZE_PRESETS,
  fontFamilyPref,
  fontSizePref,
  iconStyle,
  languagePref,
  loadSystemFonts,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  resetTypographyPreferences,
  setAccentColor,
  setFontFamilyPreference,
  setFontSizePreference,
  setIconStyle,
  setLanguagePreference,
  setSidebarSyncMode,
  setThemePreference,
  setWindowBackdrop,
  sidebarSyncMode,
  systemFonts,
  systemFontsLoading,
  themePref,
  windowBackdrop,
  type IconStyle,
  type SidebarSyncMode,
  type ThemePreference,
  type WindowBackdropPreference,
} from "../../store";
import {
  ACCENT_PRESETS,
  Badge,
  Button,
  Icon,
  IconButton,
  Input,
  MOTION_CLASSES,
  quoteFontFamily,
  Separator,
  Text,
  type IconName,
} from "../../ui";
import { OptionChip, SettingCard, SETTINGS_KEYWORDS, type ShowCardFn } from "./settingsShared";

const LANGUAGE_OPTIONS: {
  id: LanguagePreference;
  label: () => string;
  a11y: () => string;
  testID: string;
}[] = [
  {
    id: "system",
    label: () => t("settings.language.system"),
    a11y: () => t("settings.language.systemA11y"),
    testID: "lang-option-system",
  },
  {
    id: "en",
    label: () => t("settings.language.en"),
    a11y: () => t("settings.language.enA11y"),
    testID: "lang-option-en",
  },
  {
    id: "zh-CN",
    label: () => t("settings.language.zhCN"),
    a11y: () => t("settings.language.zhCNA11y"),
    testID: "lang-option-zh-CN",
  },
];

const APPEARANCE_OPTIONS: {
  id: ThemePreference;
  label: () => string;
  a11y: () => string;
  icon: IconName;
}[] = [
  { id: "system", label: () => t("settings.theme.system"), a11y: () => t("settings.theme.systemA11y"), icon: "monitor" },
  { id: "light", label: () => t("settings.theme.light"), a11y: () => t("settings.theme.lightA11y"), icon: "sun" },
  { id: "dark", label: () => t("settings.theme.dark"), a11y: () => t("settings.theme.darkA11y"), icon: "moon" },
  { id: "dark-gray", label: () => t("settings.theme.darkGray"), a11y: () => t("settings.theme.darkGrayA11y"), icon: "contrast" },
];

const BACKDROP_OPTIONS: { id: WindowBackdropPreference; label: () => string; a11y: () => string }[] = [
  { id: "window", label: () => t("settings.backdrop.mica"), a11y: () => t("settings.backdrop.micaA11y") },
  { id: "sidebar", label: () => t("settings.backdrop.micaAlt"), a11y: () => t("settings.backdrop.micaAltA11y") },
  { id: "none", label: () => t("settings.backdrop.solid"), a11y: () => t("settings.backdrop.solidA11y") },
];

const SIDEBAR_SYNC_OPTIONS: {
  id: SidebarSyncMode;
  label: () => string;
  a11y: () => string;
}[] = [
  {
    id: "all",
    label: () => t("settings.sidebar.syncAll"),
    a11y: () => t("settings.sidebar.syncAllA11y"),
  },
  {
    id: "window",
    label: () => t("settings.sidebar.perWindow"),
    a11y: () => t("settings.sidebar.perWindowA11y"),
  },
];

export function SettingsAppearanceSection(props: { showCard: ShowCardFn }) {
  const isDark = () => colorScheme() === "dark";
  const fontPickerOpen = signal(false);
  const fontSearchQuery = signal("");
  const isCustomSystemFont = () =>
    fontFamilyPref() !== "bundled" && fontFamilyPref() !== "system";
  const filteredSystemFonts = computed<string[]>(() => {
    const q = fontSearchQuery().trim().toLowerCase();
    const list = systemFonts();
    if (!q) return list;
    return list.filter((f) => f.toLowerCase().includes(q));
  });
  const toggleFontPicker = () => {
    const next = !fontPickerOpen();
    fontPickerOpen.set(next);
    if (next) {
      void loadSystemFonts();
    }
  };
  const pickIcons = (style: IconStyle) => setIconStyle(style);

  return (
    <>
      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.language)}>
        <SettingCard
          title={t("settings.language.title")}
          description={t("settings.language.desc")}
        >
          <View testID="language-selector" class="flex-row gap-2">
            <Each of={LANGUAGE_OPTIONS} key={(opt) => opt.id}>
              {(opt) => (
                <OptionChip
                  label={opt().label()}
                  a11y={opt().a11y()}
                  testID={opt().testID}
                  selected={languagePref() === opt().id}
                  onPress={() => setLanguagePreference(opt().id)}
                />
              )}
            </Each>
          </View>
        </SettingCard>
      </If>

      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.theme)}>
        <SettingCard
          title={t("settings.theme.title")}
          description={t("settings.theme.desc")}
        >
          <View class="flex-row gap-2">
            <Each of={APPEARANCE_OPTIONS} key={(opt) => opt.id}>
              {(opt) => (
                <OptionChip
                  label={opt().label()}
                  a11y={opt().a11y()}
                  icon={opt().icon}
                  selected={themePref() === opt().id}
                  onPress={() => setThemePreference(opt().id)}
                />
              )}
            </Each>
          </View>
        </SettingCard>
      </If>

      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.accent)}>
        <SettingCard
          title={t("settings.accent.title")}
          description={t("settings.accent.desc")}
        >
          <View class="flex-row flex-wrap gap-2">
            <Each of={ACCENT_PRESETS} key={(p) => p.id}>
              {(preset) => {
                const selected = () => accentColor() === preset().id;
                const label = () => localizedAccentLabel(preset().id);
                return (
                  <BaseButton
                    selected={selected()}
                    accessibilityLabel={t("settings.accent.optionA11y", { label: label() })}
                    onPress={() => setAccentColor(preset().id)}
                    class={`h-9 min-w-[30%] flex-1 flex-row items-center gap-2 rounded-(--radius) border px-3 focus-visible:outline-2 focus-visible:outline-ring ${
                      selected()
                        ? "border-primary bg-accent"
                        : "border-border bg-card hover:bg-muted"
                    } ${MOTION_CLASSES.hoverWash}`}
                  >
                    <View
                      class="size-3.5 shrink-0 rounded-full border border-border/60"
                      style={{
                        backgroundColor: isDark()
                          ? preset().swatchDark
                          : preset().swatchLight,
                      }}
                    />
                    <Text
                      class={`flex-1 truncate text-xs ${
                        selected() ? "font-semibold text-foreground" : "text-muted-foreground"
                      }`}
                    >
                      {label()}
                    </Text>
                    <If when={selected()}>
                      <Icon name="check" size={12} tone="primary" />
                    </If>
                  </BaseButton>
                );
              }}
            </Each>
          </View>
        </SettingCard>
      </If>

      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.backdrop)}>
        <SettingCard
          title={t("settings.backdrop.title")}
          description={t("settings.backdrop.desc")}
        >
          <View class="flex-row gap-2">
            <Each of={BACKDROP_OPTIONS} key={(opt) => opt.id}>
              {(opt) => (
                <OptionChip
                  label={opt().label()}
                  a11y={opt().a11y()}
                  selected={windowBackdrop() === opt().id}
                  onPress={() => setWindowBackdrop(opt().id)}
                />
              )}
            </Each>
          </View>
        </SettingCard>
      </If>

      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.sidebar)}>
        <SettingCard title={t("settings.sidebar.title")}>
          <View class="flex-row gap-2">
            <Each of={SIDEBAR_SYNC_OPTIONS} key={(opt) => opt.id}>
              {(opt) => (
                <OptionChip
                  label={opt().label()}
                  a11y={opt().a11y()}
                  selected={sidebarSyncMode() === opt().id}
                  onPress={() => setSidebarSyncMode(opt().id)}
                />
              )}
            </Each>
          </View>
        </SettingCard>
      </If>

      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.typography)}>
        <SettingCard
          title={t("settings.typography.title")}
          description={t("settings.typography.desc")}
          right={
            <Button
              label={t("settings.typography.reset")}
              variant="ghost"
              size="xs"
              testID="typography-reset-btn"
              disabled={
                fontFamilyPref() === "bundled" && fontSizePref() === DEFAULT_FONT_SIZE
              }
              onPress={resetTypographyPreferences}
            />
          }
        >
          <View class="gap-3">
            {/* Font Family selector */}
            <View class="gap-2">
              <Text class="text-xs font-medium text-muted-foreground">
                {t("settings.typography.fontFamily")}
              </Text>
              <View testID="font-family-selector" class="flex-row gap-2">
                <OptionChip
                  label={t("settings.typography.bundled")}
                  a11y={t("settings.typography.bundledA11y")}
                  testID="font-option-bundled"
                  selected={fontFamilyPref() === "bundled"}
                  onPress={() => setFontFamilyPreference("bundled")}
                />
                <OptionChip
                  label={t("settings.typography.systemDefault")}
                  a11y={t("settings.typography.systemDefaultA11y")}
                  testID="font-option-system"
                  selected={fontFamilyPref() === "system"}
                  onPress={() => setFontFamilyPreference("system")}
                />
                <OptionChip
                  label={
                    isCustomSystemFont()
                      ? fontFamilyPref()
                      : t("settings.typography.browseSystemFonts")
                  }
                  a11y={t("settings.typography.browseSystemFontsA11y")}
                  icon={fontPickerOpen() ? "chevron-down" : "chevron-right"}
                  testID="font-picker-toggle"
                  selected={isCustomSystemFont()}
                  onPress={toggleFontPicker}
                />
              </View>

              {/* Expandable System Installed Fonts Picker */}
              <If when={fontPickerOpen()}>
                <View
                  testID="system-fonts-panel"
                  class="gap-2 rounded-lg border border-border bg-card p-2.5"
                >
                  <View class="flex-row items-center gap-2">
                    <View class="flex-1">
                      <Input
                        value={fontSearchQuery()}
                        onChange={(v) => fontSearchQuery.set(v)}
                        placeholder={t("settings.typography.searchPlaceholder")}
                        testID="system-font-search"
                        class="h-7 text-xs"
                      />
                    </View>
                    <If when={systemFonts().length > 0}>
                      <Badge
                        label={t("settings.typography.fontCount", {
                          count: filteredSystemFonts().length,
                        })}
                      />
                    </If>
                    <IconButton
                      icon="refresh-cw"
                      size="xs"
                      tooltip={t("settings.typography.refreshFonts")}
                      accessibilityLabel={t("settings.typography.refreshFonts")}
                      disabled={systemFontsLoading()}
                      onPress={() => void loadSystemFonts(true)}
                    />
                  </View>
                  <If
                    when={systemFontsLoading() && systemFonts().length === 0}
                    else={
                      <If
                        when={filteredSystemFonts().length > 0}
                        else={
                          <View class="h-16 items-center justify-center">
                            <Text class="text-xs text-muted-foreground">
                              {t("settings.typography.noMatchingFonts", {
                                query: fontSearchQuery().trim(),
                              })}
                            </Text>
                          </View>
                        }
                      >
                        <List
                          each={filteredSystemFonts()}
                          keyExtractor={(f) => f}
                          estimatedItemSize={32}
                          class="h-44 rounded-(--radius) border border-border/60 bg-background/40"
                          contentClass="p-1 gap-0.5"
                        >
                          {(font) => {
                            const selected = () =>
                              fontFamilyPref().toLowerCase() === font().toLowerCase();
                            const previewFamily = () =>
                              `${quoteFontFamily(font())}, ${quoteFontFamily(BUNDLED_FONT_FAMILY)}, sans-serif`;
                            return (
                              <BaseButton
                                selected={selected()}
                                accessibilityLabel={font()}
                                onPress={() => setFontFamilyPreference(font())}
                                class={`h-7 flex-row items-center justify-between gap-2 rounded-(--radius) px-2.5 focus-visible:outline-none ${
                                  selected()
                                    ? "bg-accent"
                                    : "hover:bg-muted active:bg-accent"
                                } ${MOTION_CLASSES.hoverWash}`}
                              >
                                <Text
                                  style={{ fontFamily: previewFamily() }}
                                  class={`flex-1 truncate text-xs ${
                                    selected()
                                      ? "font-semibold text-foreground"
                                      : "text-foreground"
                                  }`}
                                >
                                  {font()}
                                </Text>
                                <Text
                                  style={{ fontFamily: previewFamily() }}
                                  class="shrink-0 text-xs text-muted-foreground"
                                >
                                  Aa 中文
                                </Text>
                                <If when={selected()}>
                                  <Icon name="check" size={12} tone="primary" />
                                </If>
                              </BaseButton>
                            );
                          }}
                        </List>
                      </If>
                    }
                  >
                    <View class="h-16 items-center justify-center">
                      <Text class="text-xs text-muted-foreground">
                        {t("settings.typography.loadingFonts")}
                      </Text>
                    </View>
                  </If>
                </View>
              </If>
            </View>

            <Separator class="my-0" />

            {/* Font Size selector + fine stepper */}
            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("settings.typography.fontSize")}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <IconButton
                    icon="minus"
                    size="xs"
                    testID="font-size-dec"
                    tooltip={t("settings.typography.decreaseSize")}
                    accessibilityLabel={t("settings.typography.decreaseSize")}
                    disabled={fontSizePref() <= MIN_FONT_SIZE}
                    onPress={() => setFontSizePreference(fontSizePref() - 1)}
                  />
                  <Badge
                    label={
                      fontSizePref() === DEFAULT_FONT_SIZE
                        ? `${fontSizePref()}px · ${t("settings.typography.sizeDefaultBadge")}`
                        : `${fontSizePref()}px`
                    }
                  />
                  <IconButton
                    icon="plus"
                    size="xs"
                    testID="font-size-inc"
                    tooltip={t("settings.typography.increaseSize")}
                    accessibilityLabel={t("settings.typography.increaseSize")}
                    disabled={fontSizePref() >= MAX_FONT_SIZE}
                    onPress={() => setFontSizePreference(fontSizePref() + 1)}
                  />
                </View>
              </View>
              <View testID="font-size-selector" class="flex-row gap-1.5">
                <Each of={FONT_SIZE_PRESETS} key={(s) => String(s)}>
                  {(size) => (
                    <OptionChip
                      label={`${size()}px`}
                      a11y={t("settings.typography.sizePresetA11y", { size: size() })}
                      testID={`font-size-option-${size()}`}
                      selected={fontSizePref() === size()}
                      onPress={() => setFontSizePreference(size())}
                    />
                  )}
                </Each>
              </View>
            </View>

            {/* Live Typography Preview */}
            <View
              testID="typography-preview"
              class="gap-0.5 rounded-lg border border-border/80 bg-card px-3 py-2"
            >
              <Text class="text-sm font-semibold text-foreground">
                {t("settings.typography.previewHeading")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("settings.typography.previewSample")}
              </Text>
            </View>
          </View>
        </SettingCard>
      </If>

      <If when={props.showCard("appearance", SETTINGS_KEYWORDS.icons)}>
        <SettingCard
          title={t("settings.icons.title")}
          description={t("settings.icons.desc")}
        >
          <View class="flex-row gap-2">
            <OptionChip
              label={t("settings.icons.system")}
              selected={iconStyle() === "system"}
              onPress={() => pickIcons("system")}
            />
            <OptionChip
              label={t("settings.icons.lucide")}
              selected={iconStyle() === "lucide"}
              onPress={() => pickIcons("lucide")}
            />
          </View>
        </SettingCard>
      </If>
    </>
  );
}
