// General & Startup settings section (tray, tab restore, Windows shell integration, window mode, default location).
import { platform, signal, View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import { isAvailable as desktopAvailable } from "nsh/desktop";
import { OsShell } from "os-shell";
import { t } from "../../i18n";
import {
  autostartOpenWindow,
  defaultOpenLocation,
  flushTabSession,
  launchAtLogin,
  launchAtLoginBusy,
  minimizeToTray,
  refreshLaunchAtLogin,
  restoreTabsOnStartup,
  setAutostartOpenWindow,
  setDefaultOpenLocation,
  setLaunchAtLogin,
  setMinimizeToTray,
  setRestoreTabsOnStartup,
  setSingleWindowMode,
  singleWindowMode,
  type DefaultOpenLocation,
} from "../../store";
import { Icon, Menu, MenuItem, MOTION_CLASSES, Text, type IconName } from "../../ui";
import { SettingGroupRow, STARTUP_GROUP_KEYWORDS, type ShowCardFn } from "./settingsShared";

const DEFAULT_OPEN_LOCATION_OPTIONS: {
  id: DefaultOpenLocation;
  label: () => string;
  icon: IconName;
}[] = [
  { id: "home", label: () => t("settings.launcher.openLocHome"), icon: "home" },
  { id: "desktop", label: () => t("settings.launcher.openLocDesktop"), icon: "monitor" },
  { id: "downloads", label: () => t("settings.launcher.openLocDownloads"), icon: "download" },
  { id: "documents", label: () => t("settings.launcher.openLocDocuments"), icon: "file-text" },
  { id: "user", label: () => t("settings.launcher.openLocUser"), icon: "folder" },
];

export function SettingsGeneralSection(props: { showCard: ShowCardFn }) {
  const launchAtLoginNote = signal<string | null>(null);
  const initialShellStatus = OsShell.shellIntegrationStatus();
  const defaultFolderHandler = signal(initialShellStatus.defaultFolderHandler);
  const defaultFolderNote = signal<string | null>(null);
  const winEHandler = signal(initialShellStatus.winEHandler);
  const winENote = signal<string | null>(null);
  const thisPcHandler = signal(initialShellStatus.thisPcHandler);
  const thisPcNote = signal<string | null>(null);

  if (desktopAvailable) {
    void refreshLaunchAtLogin();
  }

  const toggleDefaultFolderHandler = (next: boolean) => {
    defaultFolderNote.set(null);
    try {
      const applied = OsShell.setDefaultFolderHandler(next);
      defaultFolderHandler.set(applied);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      defaultFolderNote.set(
        msg.includes("UNAVAILABLE") || msg.includes("unavailable")
          ? t("settings.launcher.shellIntegrationUnavailable")
          : msg,
      );
    }
  };

  const toggleWinEHandler = (next: boolean) => {
    winENote.set(null);
    try {
      const applied = OsShell.setWinEHandler(next);
      winEHandler.set(applied);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      winENote.set(
        msg.includes("UNAVAILABLE") || msg.includes("unavailable")
          ? t("settings.launcher.shellIntegrationUnavailable")
          : msg,
      );
    }
  };

  const toggleThisPcHandler = (next: boolean) => {
    thisPcNote.set(null);
    try {
      const applied = OsShell.setThisPcHandler(next);
      thisPcHandler.set(applied);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      thisPcNote.set(
        msg.includes("UNAVAILABLE") || msg.includes("unavailable")
          ? t("settings.launcher.shellIntegrationUnavailable")
          : msg,
      );
    }
  };

  const defaultOpenLocationLabel = () => {
    const cur = defaultOpenLocation();
    return (
      DEFAULT_OPEN_LOCATION_OPTIONS.find((opt) => opt.id === cur)?.label() ??
      t("settings.launcher.openLocHome")
    );
  };

  const toggleLaunchAtLogin = async (next: boolean) => {
    if (launchAtLoginBusy()) return;
    launchAtLoginNote.set(null);
    try {
      await setLaunchAtLogin(next);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      launchAtLoginNote.set(
        msg.includes("UNAVAILABLE") || msg.includes("unavailable")
          ? t("settings.launcher.loginUnavailable")
          : msg,
      );
    }
  };

  return (
    <If when={props.showCard("general", STARTUP_GROUP_KEYWORDS)}>
      <View class="gap-2.5">
        <Text class="text-sm font-semibold text-foreground">
          {t("settings.launcher.startupSectionTitle")}
        </Text>
        <View
          testID="startup-settings-group"
          class="overflow-hidden rounded-xl border border-border bg-background/50"
        >
          <SettingGroupRow
            icon="app-window"
            title={t("settings.launcher.trayTitle")}
            description={t("settings.launcher.trayDesc")}
            right={
              <Switch
                checked={minimizeToTray()}
                onChange={(e) => setMinimizeToTray(e.checked)}
                accessibilityLabel={t("settings.launcher.trayA11y")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            }
          />

          <SettingGroupRow
            icon="rotate-ccw"
            title={t("settings.restoreTabs.title")}
            description={t("settings.restoreTabs.desc")}
            right={
              <Switch
                checked={restoreTabsOnStartup()}
                onChange={({ checked }) => {
                  setRestoreTabsOnStartup(checked);
                  flushTabSession();
                }}
                accessibilityLabel={t("settings.restoreTabs.title")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            }
          />

          <If when={platform.os === "windows"}>
            <SettingGroupRow
              icon="folder-open"
              title={t("settings.launcher.defaultFolderTitle")}
              description={t("settings.launcher.defaultFolderDesc")}
              note={defaultFolderNote()}
              right={
                <Switch
                  checked={defaultFolderHandler()}
                  onChange={(e) => toggleDefaultFolderHandler(e.checked)}
                  accessibilityLabel={t("settings.launcher.defaultFolderA11y")}
                  trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                  thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
                />
              }
            />

            <SettingGroupRow
              icon="monitor"
              title={t("settings.launcher.winETitle")}
              description={t("settings.launcher.winEDesc")}
              note={winENote()}
              right={
                <Switch
                  checked={winEHandler()}
                  onChange={(e) => toggleWinEHandler(e.checked)}
                  accessibilityLabel={t("settings.launcher.winEA11y")}
                  trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                  thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
                />
              }
            />

            <SettingGroupRow
              icon="hard-drive"
              title={t("settings.launcher.thisPcTitle")}
              description={t("settings.launcher.thisPcDesc")}
              note={thisPcNote()}
              right={
                <Switch
                  checked={thisPcHandler()}
                  onChange={(e) => toggleThisPcHandler(e.checked)}
                  accessibilityLabel={t("settings.launcher.thisPcA11y")}
                  trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                  thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
                />
              }
            />
          </If>

          <SettingGroupRow
            icon="columns-2"
            title={t("settings.launcher.singleWindowTitle")}
            description={t("settings.launcher.singleWindowDesc")}
            right={
              <Switch
                checked={singleWindowMode()}
                onChange={(e) => setSingleWindowMode(e.checked)}
                accessibilityLabel={t("settings.launcher.singleWindowA11y")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            }
          />

          <If when={desktopAvailable}>
            <SettingGroupRow
              icon="zap"
              title={t("settings.launcher.loginTitle")}
              description={t("settings.launcher.loginDesc")}
              note={launchAtLoginNote()}
              right={
                <If
                  when={launchAtLogin() !== null}
                  else={<View class="h-5 w-10 rounded-full bg-muted p-0.5 opacity-60" />}
                >
                  <Switch
                    testID="launch-at-login-switch"
                    checked={launchAtLogin() === true}
                    disabled={launchAtLoginBusy()}
                    onChange={(e) => void toggleLaunchAtLogin(e.checked)}
                    accessibilityLabel={t("settings.launcher.loginA11y")}
                    trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                    thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
                  />
                </If>
              }
            />

            <If when={launchAtLogin() === true}>
              <SettingGroupRow
                icon="app-window"
                title={t("settings.launcher.autostartOpenWindowTitle")}
                description={t("settings.launcher.autostartOpenWindowDesc")}
                right={
                  <Switch
                    testID="autostart-open-window-switch"
                    checked={autostartOpenWindow()}
                    onChange={(e) => setAutostartOpenWindow(e.checked)}
                    accessibilityLabel={t("settings.launcher.autostartOpenWindowA11y")}
                    trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                    thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
                  />
                }
              />
            </If>
          </If>

          <SettingGroupRow
            icon="home"
            title={t("settings.launcher.defaultOpenLocationTitle")}
            description={t("settings.launcher.defaultOpenLocationDesc")}
            last
            right={
              <Menu
                align="end"
                trigger={
                  <BaseButton
                    testID="default-open-location-trigger"
                    accessibilityLabel={t("settings.launcher.defaultOpenLocationA11y")}
                    class={`h-8 min-w-[132px] flex-row items-center justify-between gap-2 rounded-(--radius) border border-border bg-card px-3 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Text class="truncate text-xs font-medium text-foreground">
                      {defaultOpenLocationLabel()}
                    </Text>
                    <Icon name="chevron-down" size={13} tone="muted" />
                  </BaseButton>
                }
              >
                <Each of={DEFAULT_OPEN_LOCATION_OPTIONS} key={(opt) => opt.id}>
                  {(opt) => (
                    <MenuItem
                      label={opt().label()}
                      icon={defaultOpenLocation() === opt().id ? "check" : opt().icon}
                      onSelect={() => setDefaultOpenLocation(opt().id)}
                    />
                  )}
                </Each>
              </Menu>
            }
          />
        </View>
      </View>
    </If>
  );
}
