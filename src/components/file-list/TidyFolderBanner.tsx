// Non-intrusive top banner shown inside folders that have matching Auto-Tidy rules.
import { computed, resource, signal, View } from "nsh";
import { t } from "../../i18n";
import {
  executeTidyPlan,
  getTidyRuleActions,
  isNonDirectoryPath,
  openSettings,
  openTidyDryRunForFolder,
  planFolderTidy,
  tagsVersion,
  tidyBannerEnabled,
  tidyEnabled,
  tidyRulesForFolder,
  tidyRulesVersion,
} from "../../store";
import { requestSettingsSection } from "../settings/settingsShared";
import { Badge, Button, Icon, Text, TruncatedText } from "../../ui";

export function TidyFolderBanner(props: { path: string; entryKey: string }) {
  const runningNow = signal(false);

  const matchingRules = computed(() => {
    if (!tidyEnabled() || !tidyBannerEnabled()) return [];
    if (!props.path || isNonDirectoryPath(props.path)) return [];
    void tidyRulesVersion();
    return tidyRulesForFolder(props.path);
  });

  const planKey = computed<string | undefined>(() => {
    const rules = matchingRules();
    if (rules.length === 0) return undefined;
    const usesTags = rules.some(
      (r) =>
        r.conditions.some((c) => c.field === "tag") ||
        getTidyRuleActions(r).some((a) => a.kind === "tag"),
    );
    const tv = usesTags ? tagsVersion() : 0;
    return `${props.path}\0${tidyRulesVersion()}\0${props.entryKey}\0${tv}`;
  });

  const planRes = resource(
    () => planKey(),
    async (key) => {
      const [dir] = key.split("\0");
      return planFolderTidy(dir);
    },
  );

  const activePlan = () => {
    const p = planRes();
    if (!p || p.items.length === 0) return null;
    return p;
  };

  const ruleSummary = () => {
    const p = activePlan();
    if (!p) return "";
    if (p.matchedRuleNames.length <= 2) return p.matchedRuleNames.join(" · ");
    return `${p.matchedRuleNames.slice(0, 2).join(" · ")} +${p.matchedRuleNames.length - 2}`;
  };

  const actionableCount = () => {
    const p = activePlan();
    if (!p) return 0;
    return p.items.filter((i) => !i.willSkip).length;
  };

  const handleTidyNow = async () => {
    const p = activePlan();
    if (!p || runningNow()) return;
    runningNow.set(true);
    try {
      await executeTidyPlan(p);
    } finally {
      runningNow.set(false);
    }
  };

  return (
    <If when={activePlan()}>
      {(plan) => (
        <View
          testID="tidy-folder-banner"
          class="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-accent/45 px-3 py-1.5"
        >
          <View class="flex-1 min-w-52 overflow-hidden flex-row items-center gap-2">
            <View class="size-6 shrink-0 items-center justify-center rounded-(--radius) bg-primary/15">
              <Icon name="sparkles" size={13} tone="primary" />
            </View>
            <View class="flex-1 min-w-0 overflow-hidden flex-row items-center gap-2">
              <Text class="shrink-0 text-xs font-semibold text-foreground">
                {t("tidyRules.bannerMatches", { count: plan().items.length })}
              </Text>
              <If when={ruleSummary().length > 0}>
                <TruncatedText
                  text={ruleSummary()}
                  class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
                />
              </If>
              <If when={plan().skippedTempCount > 0}>
                <Badge
                  label={t("tidyRules.tempSkippedBadge", { count: plan().skippedTempCount })}
                  class="shrink-0"
                />
              </If>
            </View>
          </View>

          <View class="shrink-0 flex-row items-center gap-1.5">
            <Button
              testID="tidy-banner-preview-btn"
              label={t("tidyRules.previewPlan")}
              icon="eye"
              variant="outline"
              size="xs"
              disabled={runningNow()}
              onPress={() => void openTidyDryRunForFolder(props.path, plan())}
            />
            <If when={actionableCount() > 0}>
              <Button
                testID="tidy-banner-run-btn"
                label={runningNow() ? t("common.working") : t("tidyRules.tidyNow")}
                icon="sparkles"
                variant="primary"
                size="xs"
                disabled={runningNow()}
                onPress={() => void handleTidyNow()}
              />
            </If>
            <Button
              testID="tidy-banner-rules-btn"
              label={t("tidyRules.manageRulesShort")}
              icon="sliders-horizontal"
              variant="ghost"
              size="xs"
              onPress={() => {
                requestSettingsSection("tidy");
                openSettings();
              }}
            />
          </View>
        </View>
      )}
    </If>
  );
}
