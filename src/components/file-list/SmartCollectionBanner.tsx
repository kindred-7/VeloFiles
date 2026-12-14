// Header banner shown at the top of a `smart://` dynamic Smart Collection view.
import { View } from "nsh";
import { folderTitleFromPath } from "../../format";
import { t } from "../../i18n";
import {
  activeSmartConditions,
  bumpRefreshTick,
  formatSmartConditionSummary,
  openEditSmartCollectionDialog,
  smartCollectionDisplayName,
  smartCollectionForPath,
  smartIdFromPath,
  smartQueryMetaFor,
  type PaneId,
} from "../../store";
import { Badge, Button, Icon, Text, TruncatedText } from "../../ui";

export function SmartCollectionBanner(props: { path: string; pane: PaneId }) {
  const collection = () => smartCollectionForPath(props.path);
  const collectionId = () => smartIdFromPath(props.path);
  const meta = () => smartQueryMetaFor(collectionId());

  const title = () => {
    const col = collection();
    return col ? smartCollectionDisplayName(col) : t("smartCollections.missingTitle");
  };

  const summary = () => {
    const col = collection();
    if (!col) return t("smartCollections.missingDesc");
    const active = activeSmartConditions(col.conditions, col.selectConditions);
    if (active.length === 0) return t("smartCollections.allItems");
    const joiner = col.matchMode === "all" ? " · " : " / ";
    return active.map(formatSmartConditionSummary).join(joiner);
  };

  const scopeChip = () => {
    const col = collection();
    if (!col || col.roots.length === 0) return "";
    const first = folderTitleFromPath(col.roots[0]);
    if (col.roots.length === 1) return first;
    return `${first} +${col.roots.length - 1}`;
  };

  const statusText = () => {
    const m = meta();
    if (!m) return "";
    if (m.truncated) {
      return t("smartCollections.bannerTruncated", {
        count: m.matchCount,
        scanned: m.scannedCount,
      });
    }
    return t("smartCollections.bannerStats", {
      count: m.matchCount,
      scanned: m.scannedCount,
      ms: Math.max(1, Math.round(m.elapsedMs)),
    });
  };

  return (
    <View
      testID="smart-collection-banner"
      class="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-background/60 px-3 py-2"
    >
      <View class="flex-1 min-w-52 overflow-hidden flex-row items-center gap-2.5">
        <View class="size-7 shrink-0 items-center justify-center rounded-(--radius) bg-primary/12">
          <Icon name={collection()?.icon ?? "sparkles"} size={15} tone="primary" />
        </View>
        <View class="flex-1 min-w-0 overflow-hidden gap-0.5">
          <View class="min-w-0 flex-row items-center gap-2">
            <TruncatedText
              text={title()}
              class="min-w-0 shrink truncate text-xs font-semibold text-foreground"
            />
            <If when={scopeChip().length > 0}>
              <Badge label={scopeChip()} class="shrink-0" />
            </If>
            <If when={statusText().length > 0}>
              <Text class="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                {statusText()}
              </Text>
            </If>
          </View>
          <TruncatedText
            text={summary()}
            class="truncate text-[11px] text-muted-foreground"
          />
          <If when={(meta()?.missingRoots.length ?? 0) > 0}>
            <Text class="truncate text-[11px] text-warning">
              {t("smartCollections.missingRootsWarn", {
                count: meta()!.missingRoots.length,
              })}
            </Text>
          </If>
        </View>
      </View>

      <View class="shrink-0 flex-row items-center gap-1.5">
        <Button
          testID="smart-banner-refresh-btn"
          label={t("common.refresh")}
          icon="refresh-cw"
          variant="ghost"
          size="xs"
          onPress={() => bumpRefreshTick(props.pane)}
        />
        <If when={collection()}>
          {(col) => (
            <Button
              testID="smart-banner-edit-btn"
              label={t("smartCollections.editRules")}
              icon="sliders-horizontal"
              variant="outline"
              size="xs"
              onPress={() => openEditSmartCollectionDialog(col().id)}
            />
          )}
        </If>
      </View>
    </View>
  );
}
