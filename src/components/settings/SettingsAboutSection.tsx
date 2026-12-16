// About section (application metadata, whole-app updater, and environment diagnostics).
import { cleanup, Clipboard, Image, signal, View } from "nsh";
import { Switch } from "nsh/base";
import { OsShell } from "os-shell";
import appIcon from "../../../assets/icon.png";
import nshManifest from "../../../nsh.json";
import { formatBytes } from "../../format";
import { t } from "../../i18n";
import { getLogDirPath } from "../../logger";
import {
  applyUpdateNow,
  applyUpdateOnQuit,
  autoDownloadUpdates,
  availableUpdate,
  cancelUpdateDownload,
  checkUpdatesManually,
  downloadAvailableUpdate,
  indexStatus,
  installIndexService,
  installQueuedOnQuit,
  openAvailableReleaseNotes,
  openCurrentReleaseNotes,
  openNewTab,
  openUpdateDownloadPage,
  serviceUpdating,
  setAutoDownloadUpdates,
  updateCancelling,
  updateError,
  updateProgress,
  updateProgressPercent,
  updateStatus,
} from "../../store";
import { Badge, Button, Icon, Text } from "../../ui";
import {
  ABOUT_KEYWORDS,
  formatIndexSummary,
  formatPlatformName,
  SettingCard,
  type ShowCardFn,
} from "./settingsShared";

const GITHUB_REPO_URL = "https://github.com/kindred-7/VeloFiles";

export function SettingsAboutSection(props: { showCard: ShowCardFn; cpuCount: number }) {
  const copiedAboutInfo = signal(false);
  let copiedInfoTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copiedInfoTimer !== null) clearTimeout(copiedInfoTimer);
  });

  const copyAboutInfo = () => {
    const logDir = getLogDirPath();
    const lines = [
      `${nshManifest.name} v${nshManifest.version}`,
      `App ID: ${nshManifest.id}`,
      `Platform: ${formatPlatformName()}`,
      `CPU: ${props.cpuCount} logical cores`,
      `Search Index: ${formatIndexSummary()}`,
      ...(logDir ? [`Logs: ${logDir}`] : []),
    ].join("\n");
    void Clipboard.writeText(lines);
    copiedAboutInfo.set(true);
    if (copiedInfoTimer !== null) clearTimeout(copiedInfoTimer);
    copiedInfoTimer = setTimeout(() => {
      copiedAboutInfo.set(false);
      copiedInfoTimer = null;
    }, 2000);
  };

  const isBusyCheckingOrDownloading = () =>
    updateStatus() === "checking" || updateStatus() === "downloading";

  const checkButtonLabel = () => {
    const st = updateStatus();
    if (st === "checking") return t("settings.about.updateChecking");
    if (st === "downloading") return t("settings.about.updateDownloading");
    return t("settings.about.updateCheckBtn");
  };

  const downloadProgressText = () => {
    const prog = updateProgress();
    if (!prog) return t("settings.about.updateDownloading");
    const pct = updateProgressPercent();
    if (prog.total && prog.total > 0 && pct !== null) {
      return `${formatBytes(prog.received)} / ${formatBytes(prog.total)} (${pct}%)`;
    }
    return formatBytes(prog.received);
  };

  return (
    <If when={props.showCard("about", ABOUT_KEYWORDS)}>
      <View testID="settings-about-section" class="gap-4">
        <View
          testID="about-hero-card"
          class="gap-4 rounded-xl border border-border bg-background/50 p-5"
        >
          <View class="flex-row items-center gap-4">
            <View class="size-14 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border/70 bg-card p-1.5">
              <Image
                src={appIcon}
                accessibilityElementsHidden
                class="size-full object-contain"
              />
            </View>
            <View class="flex-1 min-w-0 gap-1">
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="text-lg font-semibold text-foreground">
                  {nshManifest.name}
                </Text>
                <Badge label={`v${nshManifest.version}`} />
              </View>
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.tagline")}
              </Text>
            </View>
          </View>

          <View class="flex-row flex-wrap gap-2 border-t border-border pt-3">
            <Button
              label={
                copiedAboutInfo()
                  ? t("settings.about.copied")
                  : t("settings.about.copyInfo")
              }
              icon={copiedAboutInfo() ? "check" : "copy"}
              variant="outline"
              size="sm"
              testID="about-copy-info-btn"
              onPress={copyAboutInfo}
            />
            <Button
              label={t("settings.about.changelog")}
              icon="book-open"
              variant="outline"
              size="sm"
              testID="about-changelog-btn"
              onPress={openCurrentReleaseNotes}
            />
            <Button
              label={t("settings.about.openLogs")}
              icon="folder-open"
              variant="outline"
              size="sm"
              testID="about-open-logs-btn"
              onPress={() => {
                const dir = getLogDirPath();
                if (dir) openNewTab(dir);
              }}
            />
            <Button
              label={t("settings.about.openGithub")}
              icon="external-link"
              variant="ghost"
              size="sm"
              testID="about-github-btn"
              onPress={() => OsShell.openExternal(GITHUB_REPO_URL)}
            />
          </View>
        </View>

        <SettingCard
          title={t("settings.about.updateTitle")}
          description={t("settings.about.updateDesc")}
          right={
            <Button
              label={checkButtonLabel()}
              icon="refresh-cw"
              variant="outline"
              size="sm"
              disabled={isBusyCheckingOrDownloading()}
              testID="about-check-updates-btn"
              onPress={() => void checkUpdatesManually()}
            />
          }
        >
          <View class="gap-3 border-t border-border pt-3">
            <View class="flex-row items-center justify-between gap-4">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-xs font-medium text-foreground">
                  {t("settings.about.updateAutoDownloadTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("settings.about.updateAutoDownloadDesc")}
                </Text>
              </View>
              <Switch
                checked={autoDownloadUpdates()}
                onChange={(e) => {
                  setAutoDownloadUpdates(e.checked);
                  if (e.checked && updateStatus() === "available" && availableUpdate()?.canInstall) {
                    void downloadAvailableUpdate({ autoQueueOnQuit: true });
                  }
                }}
                testID="about-auto-download-switch"
                accessibilityLabel={t("settings.about.updateAutoDownloadTitle")}
                trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
                thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
              />
            </View>

            <If when={updateStatus() !== "idle"}>
              <View
                testID="about-update-status"
                class="gap-2.5 rounded-lg border border-border/80 bg-card px-3.5 py-3"
              >
                <If when={updateStatus() === "checking"}>
                  <View class="flex-row items-center gap-2">
                    <Icon name="refresh-cw" size={14} tone="primary" />
                    <Text class="text-xs text-muted-foreground">
                      {t("settings.about.updateChecking")}
                    </Text>
                  </View>
                </If>

                <If when={updateStatus() === "up-to-date"}>
                  <View class="flex-row items-center gap-2">
                    <Icon name="check" size={14} tone="primary" />
                    <Text class="text-xs font-medium text-foreground">
                      {t("settings.about.updateUpToDate", { version: nshManifest.version })}
                    </Text>
                  </View>
                </If>

                <If when={updateStatus() === "dev"}>
                  <View class="flex-row items-center gap-2">
                    <Icon name="info" size={14} tone="muted" />
                    <Text class="flex-1 text-xs text-muted-foreground">
                      {t("settings.about.updateDevNotice")}
                    </Text>
                  </View>
                </If>

                <If when={updateStatus() === "error"}>
                  <View class="flex-row items-start gap-2">
                    <Icon name="alert-circle" size={14} tone="destructive" />
                    <Text class="flex-1 text-xs text-destructive">
                      {t("settings.about.updateError", {
                        error: updateError() ?? t("common.unknownError"),
                      })}
                    </Text>
                  </View>
                </If>

                <If when={updateStatus() === "available" ? availableUpdate() : null}>
                  {(upd) => (
                    <View class="gap-2.5">
                      <View class="flex-row flex-wrap items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2">
                          <Icon name="download" size={14} tone="primary" />
                          <Text class="text-xs font-semibold text-foreground">
                            {t("settings.about.updateAvailable", { version: upd().version })}
                          </Text>
                        </View>
                        <View class="flex-row flex-wrap items-center gap-2">
                          <If when={Boolean(upd().notes && upd().notes!.trim().length > 0)}>
                            <Button
                              label={t("settings.about.viewReleaseNotes")}
                              icon="book-open"
                              variant="outline"
                              size="sm"
                              testID="about-view-release-notes-btn"
                              onPress={openAvailableReleaseNotes}
                            />
                          </If>
                          <If
                            when={upd().canInstall}
                            else={
                              <Button
                                label={t("settings.about.updateOpenDownload")}
                                icon="external-link"
                                variant="primary"
                                size="sm"
                                testID="about-open-download-btn"
                                onPress={openUpdateDownloadPage}
                              />
                            }
                          >
                            <Button
                              label={t("settings.about.updateDownloadBtn")}
                              icon="download"
                              variant="primary"
                              size="sm"
                              testID="about-download-update-btn"
                              onPress={() => void downloadAvailableUpdate({ autoQueueOnQuit: true })}
                            />
                          </If>
                        </View>
                      </View>
                    </View>
                  )}
                </If>

                <If when={updateStatus() === "downloading"}>
                  <View class="gap-2">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-medium text-foreground">
                        {t("settings.about.updateDownloadingVersion", {
                          version: availableUpdate()?.version ?? "",
                        })}
                      </Text>
                      <View class="flex-row items-center gap-2">
                        <Text class="font-mono text-xs text-muted-foreground tabular-nums">
                          {downloadProgressText()}
                        </Text>
                        <Button
                          label={
                            updateCancelling()
                              ? t("settings.about.updateCancelling")
                              : t("common.cancel")
                          }
                          variant="outline"
                          size="xs"
                          disabled={updateCancelling()}
                          testID="about-cancel-download-btn"
                          onPress={cancelUpdateDownload}
                        />
                      </View>
                    </View>
                    <View class="h-1.5 overflow-hidden rounded-full bg-muted">
                      <View
                        class="h-full rounded-full bg-primary"
                        style={{
                          width: `${updateProgressPercent() ?? 20}%`,
                        }}
                      />
                    </View>
                  </View>
                </If>

                <If when={updateStatus() === "ready"}>
                  <View class="gap-2.5">
                    <View class="flex-row items-center gap-2">
                      <Icon name="check" size={14} tone="primary" />
                      <Text class="flex-1 text-xs font-medium text-foreground">
                        {installQueuedOnQuit()
                          ? t("settings.about.updateQueuedOnQuit", {
                              version: availableUpdate()?.version ?? "",
                            })
                          : t("settings.about.updateReady", {
                              version: availableUpdate()?.version ?? "",
                            })}
                      </Text>
                    </View>
                    <View class="flex-row flex-wrap gap-2">
                      <Button
                        label={t("settings.about.updateInstallNow")}
                        icon="refresh-cw"
                        variant="primary"
                        size="sm"
                        testID="about-install-now-btn"
                        onPress={() => void applyUpdateNow()}
                      />
                      <If when={!installQueuedOnQuit()}>
                        <Button
                          label={t("settings.about.updateInstallOnQuit")}
                          variant="outline"
                          size="sm"
                          testID="about-install-quit-btn"
                          onPress={() => void applyUpdateOnQuit()}
                        />
                      </If>
                      <Button
                        label={t("settings.about.viewReleaseNotes")}
                        icon="book-open"
                        variant="ghost"
                        size="sm"
                        testID="about-ready-release-notes-btn"
                        onPress={openAvailableReleaseNotes}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </If>

            <If when={indexStatus().serviceInstalled && indexStatus().serviceUpdateAvailable}>
              <View
                testID="about-service-update-notice"
                class="flex-row flex-wrap items-center justify-between gap-2.5 rounded-lg border border-primary/30 bg-accent/60 px-3.5 py-2.5"
              >
                <View class="flex-1 min-w-[180px] flex-row items-center gap-2">
                  <Icon name="shield" size={14} tone="primary" />
                  <Text class="flex-1 text-xs text-foreground">
                    {t("launcher.updateServiceHint")}
                  </Text>
                </View>
                <Button
                  label={
                    serviceUpdating()
                      ? t("launcher.updatingServiceBtn")
                      : t("launcher.updateService")
                  }
                  icon="download"
                  variant="primary"
                  size="sm"
                  disabled={serviceUpdating()}
                  testID="about-update-service-btn"
                  onPress={installIndexService}
                />
              </View>
            </If>
          </View>
        </SettingCard>

        <SettingCard
          title={t("settings.about.envTitle")}
          description={t("settings.about.envDesc")}
        >
          <View class="gap-2 border-t border-border pt-3">
            <View class="flex-row items-center justify-between gap-4 border-b border-border/50 pb-2">
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.versionLabel")}
              </Text>
              <Text class="font-mono text-xs font-medium text-foreground">
                {`v${nshManifest.version}`}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4 border-b border-border/50 pb-2">
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.appIdLabel")}
              </Text>
              <Text class="font-mono text-xs text-foreground">
                {nshManifest.id}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4 border-b border-border/50 pb-2">
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.platformLabel")}
              </Text>
              <Text class="text-xs text-foreground">
                {formatPlatformName()}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4 border-b border-border/50 pb-2">
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.cpuLabel")}
              </Text>
              <Text class="text-xs text-foreground">
                {t("settings.about.cpuValue", { count: props.cpuCount })}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4 border-b border-border/50 pb-2">
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.searchEngineLabel")}
              </Text>
              <Text class="flex-1 text-right text-xs text-foreground">
                {formatIndexSummary()}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-muted-foreground">
                {t("settings.about.stackLabel")}
              </Text>
              <Text class="text-xs text-foreground">
                {t("settings.about.stackValue")}
              </Text>
            </View>
          </View>
        </SettingCard>
      </View>
    </If>
  );
}
