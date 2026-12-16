// Files & Folders settings section (hidden items, tags, auto folder sizes, Quick Access sync, pinned shell verbs).
import { Image, signal, View } from "nsh";
import { Switch } from "nsh/base";
import { t } from "../../i18n";
import {
  autoCalculateFolderSizes,
  clearPinnedShellVerbs,
  fileTagsEnabled,
  movePinnedShellVerb,
  newFolderDialog,
  pinnedShellVerbs,
  quickAccessSyncing,
  quickAccessSyncStatus,
  rememberFolderView,
  reorderPinnedShellVerb,
  setAutoCalculateFolderSizes,
  setFileTagsEnabled,
  setNewFolderDialog,
  setRememberFolderView,
  showHidden,
  syncWindowsQuickAccessNow,
  togglePinnedShellVerb,
  toggleShowHidden,
} from "../../store";
import { Badge, Button, Icon, IconButton, Text } from "../../ui";
import { SettingCard, SETTINGS_KEYWORDS, type ShowCardFn } from "./settingsShared";

const PINNED_ROW_PITCH = 42; // h-9 (36px) + gap-1.5 (6px)

export function SettingsFilesSection(props: { showCard: ShowCardFn }) {
  const draggingVerbKey = signal<string | null>(null);
  const draggingVerbOffsetY = signal(0);

  return (
    <>
      <If when={props.showCard("files", SETTINGS_KEYWORDS.folderView)}>
        <SettingCard
          title={t("settings.rememberFolderView.title")}
          description={t("settings.rememberFolderView.desc")}
          right={
            <Switch
              checked={rememberFolderView()}
              onChange={({ checked }) => setRememberFolderView(checked)}
              accessibilityLabel={t("settings.rememberFolderView.title")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />
      </If>

      <If when={props.showCard("files", SETTINGS_KEYWORDS.hidden)}>
        <SettingCard
          title={t("settings.hidden.title")}
          description={t("settings.hidden.desc")}
          right={
            <Switch
              checked={showHidden()}
              onChange={() => toggleShowHidden()}
              accessibilityLabel={t("settings.hidden.title")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />
      </If>

      <If when={props.showCard("files", SETTINGS_KEYWORDS.newFolderDialog)}>
        <SettingCard
          title={t("settings.newFolderDialog.title")}
          description={t("settings.newFolderDialog.desc")}
          right={
            <Switch
              checked={newFolderDialog()}
              onChange={({ checked }) => setNewFolderDialog(checked)}
              accessibilityLabel={t("settings.newFolderDialog.title")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />
      </If>

      <If when={props.showCard("files", SETTINGS_KEYWORDS.fileTags)}>
        <SettingCard
          title={t("settings.fileTags.title")}
          description={t("settings.fileTags.desc")}
          right={
            <Switch
              checked={fileTagsEnabled()}
              onChange={({ checked }) => setFileTagsEnabled(checked)}
              accessibilityLabel={t("settings.fileTags.a11y")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />
      </If>

      <If when={props.showCard("files", SETTINGS_KEYWORDS.folderSizes)}>
        <SettingCard
          title={t("settings.folderSizes.title")}
          description={t("settings.folderSizes.desc")}
          right={
            <Switch
              checked={autoCalculateFolderSizes()}
              onChange={({ checked }) => setAutoCalculateFolderSizes(checked)}
              accessibilityLabel={t("settings.folderSizes.title")}
              trackClass="w-10 rounded-full bg-muted p-0.5 checked:bg-primary"
              thumbClass="size-4 rounded-full bg-card shadow-xs transition-transform checked:translate-x-5"
            />
          }
        />
      </If>

      <If when={props.showCard("files", SETTINGS_KEYWORDS.quickAccess)}>
        <SettingCard
          title={t("settings.quickAccess.title")}
          description={t("settings.quickAccess.desc")}
          right={
            <View class="flex-row items-center gap-2">
              <If when={quickAccessSyncStatus().length > 0}>
                <Badge label={quickAccessSyncStatus()} />
              </If>
              <Button
                label={
                  quickAccessSyncing()
                    ? t("settings.quickAccess.syncing")
                    : t("settings.quickAccess.syncNow")
                }
                icon="refresh-cw"
                variant="outline"
                size="sm"
                disabled={quickAccessSyncing()}
                accessibilityLabel={t("settings.quickAccess.a11y")}
                onPress={() => void syncWindowsQuickAccessNow()}
              />
            </View>
          }
        />
      </If>

      <If when={props.showCard("files", SETTINGS_KEYWORDS.pinnedMenu)}>
        <SettingCard
          title={t("settings.pinnedMenu.title")}
          description={t("settings.pinnedMenu.desc")}
          right={
            <If when={pinnedShellVerbs().length > 0}>
              <View class="flex-row items-center gap-2">
                <Badge label={`${pinnedShellVerbs().length}`} />
                <Button
                  label={t("common.clearAll")}
                  variant="ghost"
                  size="xs"
                  accessibilityLabel={t("settings.pinnedMenu.clearAllA11y")}
                  onPress={clearPinnedShellVerbs}
                />
              </View>
            </If>
          }
        >
          <If
            when={pinnedShellVerbs().length > 0}
            else={
              <Text class="text-xs text-muted-foreground">
                {t("settings.pinnedMenu.empty")}
              </Text>
            }
          >
            <View class="gap-1.5 border-t border-border pt-3">
              <Each of={pinnedShellVerbs()} key={(v) => v.key}>
                {(verb) => {
                  let dragStartPageY = 0;
                  let dragOriginIdx = 0;
                  const isDragging = () => draggingVerbKey() === verb().key;
                  return (
                    <View
                      testID={`pinned-verb-row-${verb().key}`}
                      style={{
                        zIndex: isDragging() ? 10 : 0,
                        transform: isDragging()
                          ? [{ translateY: draggingVerbOffsetY() }]
                          : undefined,
                      }}
                      class={`h-9 flex-row items-center gap-2 rounded-(--radius) border px-2 ${
                        isDragging()
                          ? "border-primary bg-accent shadow-md"
                          : "border-border bg-card hover:bg-muted/60"
                      }`}
                    >
                      <View
                        testID={`pinned-verb-drag-${verb().key}`}
                        focusable
                        accessibilityLabel={t("settings.pinnedMenu.dragA11y", { label: verb().label })}
                        style={{ cursor: isDragging() ? "grabbing" : "grab" }}
                        onStartShouldSetResponder={() => pinnedShellVerbs().length > 1}
                        onMoveShouldSetResponder={() => pinnedShellVerbs().length > 1}
                        onResponderTerminationRequest={() => false}
                        onResponderGrant={(e) => {
                          dragStartPageY = e.pageY;
                          dragOriginIdx = pinnedShellVerbs().findIndex(
                            (v) => v.key === verb().key,
                          );
                          draggingVerbKey.set(verb().key);
                          draggingVerbOffsetY.set(0);
                          return true;
                        }}
                        onResponderMove={(e) => {
                          const list = pinnedShellVerbs();
                          if (list.length <= 1) return;
                          const dy = e.pageY - dragStartPageY;
                          const targetIdx = Math.max(
                            0,
                            Math.min(
                              list.length - 1,
                              dragOriginIdx + Math.round(dy / PINNED_ROW_PITCH),
                            ),
                          );
                          reorderPinnedShellVerb(verb().key, targetIdx, false);
                          const residual = dy - (targetIdx - dragOriginIdx) * PINNED_ROW_PITCH;
                          draggingVerbOffsetY.set(
                            Math.max(-PINNED_ROW_PITCH * 0.6, Math.min(PINNED_ROW_PITCH * 0.6, residual)),
                          );
                        }}
                        onResponderRelease={() => {
                          const idx = pinnedShellVerbs().findIndex(
                            (v) => v.key === verb().key,
                          );
                          draggingVerbKey.set(null);
                          draggingVerbOffsetY.set(0);
                          if (idx >= 0) {
                            reorderPinnedShellVerb(verb().key, idx, true);
                          }
                        }}
                        onResponderTerminate={() => {
                          draggingVerbKey.set(null);
                          draggingVerbOffsetY.set(0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowUp") {
                            movePinnedShellVerb(verb().key, "up");
                          } else if (e.key === "ArrowDown") {
                            movePinnedShellVerb(verb().key, "down");
                          }
                        }}
                        class="flex-1 min-w-0 h-full flex-row items-center gap-2 focus-visible:outline-none"
                      >
                        <View class="w-4 items-center justify-center opacity-60">
                          <Icon name="grip-vertical" size={14} tone="muted" />
                        </View>
                        <View class="w-4 items-center justify-center">
                          <If
                            when={verb().iconUri}
                            else={<Icon name="pin" size={13} tone="muted" />}
                          >
                            {(uri) => (
                              <Image
                                src={uri()}
                                accessibilityElementsHidden
                                class="object-contain"
                                style={{ width: 14, height: 14 }}
                              />
                            )}
                          </If>
                        </View>
                        <Text class="flex-1 truncate text-xs font-medium text-foreground">
                          {verb().label}
                        </Text>
                        <If when={verb().hasSubmenu}>
                          <Badge label={t("settings.pinnedMenu.submenu")} />
                        </If>
                      </View>
                      <IconButton
                        icon="pin-off"
                        size="xs"
                        accessibilityLabel={t("settings.pinnedMenu.unpinA11y", { label: verb().label })}
                        tooltip={t("settings.pinnedMenu.unpin")}
                        onPress={() => togglePinnedShellVerb(verb().key, verb().label)}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </SettingCard>
      </If>
    </>
  );
}
