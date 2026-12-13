// Floating bottom-right Toast notification stack for file operation & app feedback.
// Supports up to 3 stacked toasts per window, semantic icons, pause-on-hover, and 1-click error copy.
import { cleanup, Clipboard, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "../i18n";
import {
  activeTransfers,
  dismissToast,
  indexStatus,
  pauseToastTimer,
  quickSearchEnabled,
  resumeToastTimer,
  serviceUpdateDismissed,
  shelfOpen,
  toasts,
  type ToastItem,
  type ToastTone,
} from "../store";
import { Icon, IconButton, MOTION_CLASSES, Text, type IconName, type IconTone } from "../ui";

const TONE_BADGE_BG: Record<ToastTone, string> = {
  success: "bg-success/15",
  info: "bg-primary/15",
  warning: "bg-warning/15",
  error: "bg-destructive/15",
};

const TONE_BORDER: Record<ToastTone, string> = {
  success: "border-success/35",
  info: "border-border",
  warning: "border-warning/40",
  error: "border-destructive/45",
};

const TONE_ICON_NAME: Record<ToastTone, IconName> = {
  success: "check",
  info: "info",
  warning: "alert-circle",
  error: "alert-circle",
};

const TONE_ICON_TONE: Record<ToastTone, IconTone> = {
  success: "success",
  info: "primary",
  warning: "warning",
  error: "destructive",
};

function ToastCard(props: { item: ToastItem }) {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer !== null) clearTimeout(copyTimer);
  });

  const copyMessage = () => {
    void Clipboard.writeText(props.item.message);
    copied.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.set(false);
      copyTimer = null;
    }, 1500);
  };

  return (
    <View
      testID={`toast-item-${props.item.tone}`}
      onMouseEnter={() => pauseToastTimer(props.item.id)}
      onMouseLeave={() => resumeToastTimer(props.item.id)}
      class={`flex-row items-start gap-2.5 rounded-xl border bg-popover px-3 py-2.5 shadow-lg ${TONE_BORDER[props.item.tone]}`}
    >
      <View
        class={`mt-0.5 size-5 shrink-0 items-center justify-center rounded-full ${TONE_BADGE_BG[props.item.tone]}`}
      >
        <Icon
          name={TONE_ICON_NAME[props.item.tone]}
          size={12}
          tone={TONE_ICON_TONE[props.item.tone]}
        />
      </View>

      <Text
        class={`flex-1 min-w-0 select-text line-clamp-4 text-xs leading-5 ${
          props.item.tone === "error" ? "text-foreground" : "text-popover-foreground"
        }`}
      >
        {props.item.message}
      </Text>

      <View class="shrink-0 flex-row items-center gap-1">
        <If when={props.item.action}>
          {(act) => (
            <BaseButton
              testID={`toast-action-${props.item.id}`}
              accessibilityLabel={act().label}
              onPress={() => {
                dismissToast(props.item.id);
                act().onPress();
              }}
              class={`h-6 items-center justify-center rounded-(--radius) border border-primary/40 bg-primary/12 px-2 hover:bg-primary/20 active:bg-primary/25 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
            >
              <Text class="text-[11px] font-semibold text-primary">{act().label}</Text>
            </BaseButton>
          )}
        </If>
        <If when={props.item.tone === "error"}>
          <IconButton
            icon={copied() ? "check" : "copy"}
            size="xs"
            tooltip={copied() ? t("toast.copied") : t("toast.copyError")}
            accessibilityLabel={t("toast.copyError")}
            testID={`toast-copy-${props.item.id}`}
            onPress={copyMessage}
            class="size-5"
          />
        </If>
        <IconButton
          icon="x"
          size="xs"
          tooltip={t("toast.dismiss")}
          accessibilityLabel={t("toast.dismiss")}
          testID={`toast-dismiss-${props.item.id}`}
          onPress={() => dismissToast(props.item.id)}
          class="size-5"
        />
      </View>
    </View>
  );
}

/** Floating bottom-right toast stack mounted once inside each Explorer window. */
export function ToastStack() {
  // Keep toasts cleanly above StatusBar, TransferProgressBanner(s), ServiceUpdateBanner, and ShelfPanel when visible.
  const bottomOffset = () => {
    let offset = 42;
    const txCount = activeTransfers().length;
    if (txCount > 0) offset += txCount * 54;
    if (
      quickSearchEnabled() &&
      indexStatus().serviceInstalled &&
      indexStatus().serviceUpdateAvailable &&
      !serviceUpdateDismissed()
    ) {
      offset += 42;
    }
    if (shelfOpen()) offset += 92;
    return offset;
  };

  return (
    <If when={toasts().length > 0}>
      <View
        testID="toast-stack"
        style={{
          bottom: bottomOffset(),
          pointerEvents: "box-none",
        }}
        class="absolute right-3.5 z-30 w-[348px] max-w-[90%] gap-2"
      >
        <Each of={toasts()} key={(item) => item.id}>
          {(item) => <ToastCard item={item()} />}
        </Each>
      </View>
    </If>
  );
}
