import { Overlay, View } from "nsh";
import { t } from "../i18n";
import {
  activeFileDrag,
  activePaneDrag,
  activeTabDrag,
  fileDragCursor,
  hoveredDropTarget,
  hoveredPaneDropTarget,
  hoveredTabDropTarget,
  isArchiveView,
} from "../store";
import { Badge, Icon, Text } from "../ui";

/** Floating ghost pill that follows the pointer while dragging file(s), folder(s), or tabs. */
export function FileDragGhost() {
  return (
    <>
      <If when={activeFileDrag()}>
        {(drag) => {
          const fromArchive = () => drag().paths.every((p) => isArchiveView(p));
          const label = () =>
            drag().paths.length === 1
              ? drag().primaryName
              : t("statusBar.countMany", { count: drag().paths.length });
          const actionBadge = () => {
            const target = hoveredDropTarget();
            if (!target) return null;
            if (target.kind === "shelf") return t("dragGhost.addToShelf");
            if (target.kind === "favorites") return t("dragGhost.pinToFavorites");
            if (target.kind === "tab-bar") return t("dragGhost.openInNewTab");
            if (target.kind === "tag") return t("dragGhost.addTag", { label: target.label });
            if (target.kind === "tags-tab") return t("dragGhost.dropOnTag");
            if (fromArchive()) return t("dragGhost.extractTo", { label: target.label });
            return fileDragCursor() === "copy"
              ? t("dragGhost.copyTo", { label: target.label })
              : t("dragGhost.moveTo", { label: target.label });
          };
          const dragIcon = () => {
            const kind = hoveredDropTarget()?.kind;
            if (kind === "shelf") return "inbox";
            if (kind === "favorites") return "pin";
            if (kind === "tab-bar") return "plus";
            if (kind === "tag" || kind === "tags-tab") return "tag";
            if (fromArchive()) return "folder-plus";
            if (drag().fromSidebarShortcut && !kind) return "folder";
            return fileDragCursor() === "copy" ? "copy" : "file";
          };

          return (
            <Overlay
              anchor={{ x: drag().x + 14, y: drag().y + 14 }}
              placement="bottom"
              align="start"
            >
              <View
                testID="file-drag-ghost"
                class="pointer-events-none flex-row items-center gap-2 rounded-lg border border-primary/60 bg-popover px-2.5 py-1.5 shadow-lg"
              >
                <Icon
                  name={dragIcon()}
                  size={14}
                  tone="primary"
                />
                <Text class="text-xs font-medium text-popover-foreground">{label()}</Text>
                <If when={actionBadge()}>
                  {(badge) => <Badge label={badge()} />}
                </If>
              </View>
            </Overlay>
          );
        }}
      </If>

      <If when={activeTabDrag()}>
        {(drag) => {
          const target = () => hoveredTabDropTarget();
          const showGhost = () => {
            const t = target();
            if (!t) return drag().y > 58;
            return t.kind !== "reorder";
          };
          const actionBadge = () => {
            const t = target();
            if (!t || t.kind === "reorder") return null;
            return t.label || null;
          };
          const tabGhostIcon = () => {
            const kind = target()?.kind;
            if (kind === "other-window") return "app-window";
            if (kind === "detach-window") return "external-link";
            return "columns-2";
          };

          return (
            <If when={showGhost()}>
              <Overlay
                anchor={{ x: drag().x + 14, y: drag().y + 14 }}
                placement="bottom"
                align="start"
              >
                <View
                  testID="tab-drag-ghost"
                  class="pointer-events-none flex-row items-center gap-2 rounded-lg border border-primary/60 bg-popover px-2.5 py-1.5 shadow-lg"
                >
                  <Icon name={tabGhostIcon()} size={14} tone="primary" />
                  <Text class="text-xs font-medium text-popover-foreground">{drag().title}</Text>
                  <If when={actionBadge()}>
                    {(badge) => <Badge label={badge()} />}
                  </If>
                </View>
              </Overlay>
            </If>
          );
        }}
      </If>

      <If when={activePaneDrag()}>
        {(drag) => {
          const actionBadge = () => hoveredPaneDropTarget()?.label ?? null;

          return (
            <Overlay
              anchor={{ x: drag().x + 14, y: drag().y + 14 }}
              placement="bottom"
              align="start"
            >
              <View
                testID="pane-drag-ghost"
                class="pointer-events-none flex-row items-center gap-2 rounded-lg border border-primary/60 bg-popover px-2.5 py-1.5 shadow-lg"
              >
                <Icon name="columns-2" size={14} tone="primary" />
                <Text class="text-xs font-medium text-popover-foreground">{drag().title}</Text>
                <If when={actionBadge()}>
                  {(badge) => <Badge label={badge()} />}
                </If>
              </View>
            </Overlay>
          );
        }}
      </If>
    </>
  );
}
