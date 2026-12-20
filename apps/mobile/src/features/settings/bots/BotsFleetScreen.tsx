import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import { BOT_MUTATION_VERSION } from "@t3tools/contracts";
import type { LogicalBotHealth } from "@t3tools/client-runtime/bot-fleet-health";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import { RowPressable } from "../../../components/ui/RowPressable";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { useNowMinuteMs } from "../../../lib/clock";
import { relativeTime } from "../../../lib/time";
import { useSettingsEnvironmentMenu } from "../components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { formatNextScheduledTaskRun } from "../scheduledTaskPresentation";
import {
  BOT_DISPLAY_STATUSES,
  BOT_FLEET_WINDOWS,
  botCatalogsPending,
  botCompletionPercent,
  botDisplayName,
  botDisplayStatus,
  botDisplayStatusLabels,
  botFleetChartBuckets,
  botFleetCoverageNotes,
  botFleetRecentResults,
  botFleetSchedule,
  botFleetWindowLabels,
  botIssueSummary,
  botRunOutcomeLabels,
  botRunsPending,
  botStatusCounts,
  botsNeedingAttention,
  formatBotFleetBucket,
  isProblemOutcome,
  loadingHosts,
  primaryIssue,
  type BotDisplayStatus,
} from "./botFleetPresentation";
import {
  BotFleetChart,
  BotFleetChartPlaceholder,
  BotHealthRing,
  BotHostName,
  BotMark,
  BotStatusLabel,
  useBotPalette,
} from "./BotFleetVisuals";
import { BotMutationsPendingSection } from "./BotMutationsPendingSection";
import { useOpenNewBot } from "./BotNewScreen";
import { useBotEditorLaunch, type BotEditorHost } from "./useBotEditorLaunch";
import { useBotFleet } from "./useBotFleet";

export type BotsRoutes = {
  SettingsBotsManage: undefined;
  SettingsBotOverview: { readonly logicalBotId: string };
  SettingsBotsByHost: undefined;
};

const COLLAPSED_ROWS = 3;

/**
 * The create menu: one entry per connected host in scope that allows Bot commands. Outdated hosts
 * stay listed and say why they can't.
 */
export function useCreateBotMenu(
  fleet: ReturnType<typeof useBotFleet>,
  onCreate: (host: BotEditorHost) => void,
  onOpen?: () => void,
): AppBarMenu | null {
  const gt = useGT();
  const openNewBot = useOpenNewBot();
  if (fleet.creatableHosts.length === 0) return null;
  // Reviewed multi-environment creates need hosts that serve `bots.mutate`; the per-host
  // entries below keep the exact-host editor for every other host.
  const reviewed = fleet.creatableHosts.some(
    (host) =>
      (fleet.catalogs.get(host.environmentId)?.botFeatures?.mutationVersion ?? 0) >=
      BOT_MUTATION_VERSION,
  );
  return {
    title: gt`New Bot`,
    icon: "plus",
    items: [
      ...(reviewed
        ? [
            {
              id: "create:reviewed",
              title: gt`On one or more environments…`,
              icon: "server.rack",
              subtitle: gt`Choose environments, settings and triggers, then review`,
              onPress: () => {
                onOpen?.();
                openNewBot();
              },
            },
          ]
        : []),
      ...fleet.creatableHosts.map((host) => {
        const outdated = needsBotHostUpdate(host.serverConfig?.environment.databaseMigration);
        return {
          id: `create:${host.environmentId}`,
          title: host.label,
          icon: ENVIRONMENT_MACHINE_SYMBOLS[fleet.hostKind(host.environmentId)],
          subtitle: outdated ? gt`Update this environment to create Bots` : undefined,
          disabled: outdated,
          onPress: () => onCreate(host),
        };
      }),
    ],
  };
}

/**
 * The Bots home: run activity for the chosen window, compact health with the Bots that need
 * attention, what runs next and the latest results. Every count is one logical Bot.
 */
export function BotsFleetScreen(props: {
  readonly targetBanner?: ReactNode;
  readonly onUserOpenEditor?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const now = useNowMinuteMs(focused);
  const navigation = useNavigation<NativeStackNavigationProp<BotsRoutes>>();
  const fleet = useBotFleet();
  const { view } = fleet;
  const palette = useBotPalette();
  const environmentMenu = useSettingsEnvironmentMenu();
  const editor = useBotEditorLaunch(props.onUserOpenEditor);
  const createMenu = useCreateBotMenu(
    fleet,
    (host) => editor.createBot(host),
    props.onUserOpenEditor,
  );
  const emptyCreateMenu = fleet.canCreateBot ? createMenu : null;
  const [selected, setSelected] = useState<{ window: string; index: number } | null>(null);
  const [filter, setFilter] = useState<BotDisplayStatus | null>(null);
  const [allSchedule, setAllSchedule] = useState(false);
  const [allResults, setAllResults] = useState(false);

  const loading = loadingHosts(view);
  const catalogsPending = botCatalogsPending(view);
  const openBot = (bot: LogicalBotHealth) =>
    navigation.navigate("SettingsBotOverview", { logicalBotId: bot.logicalBotId });
  const counts = botStatusCounts(view);
  const attention =
    filter === null
      ? botsNeedingAttention(view)
      : view.bots.filter((bot) => botDisplayStatus(bot, loading) === filter);
  const notes = botFleetCoverageNotes(view, fleet.hostLabel, m);
  const schedule = botFleetSchedule(view, fleet.catalogs);
  const results = botFleetRecentResults(view);
  const botById = new Map(view.bots.map((bot) => [bot.logicalBotId, bot]));

  const runs = view.totals.runs;
  const buckets = botFleetChartBuckets(view.timeline, runs);
  const chartPending = botRunsPending(view);
  const selectedIndex =
    selected !== null && selected.window === fleet.window ? selected.index : null;
  const selectedBucket = selectedIndex === null ? null : buckets[selectedIndex];
  const percent = botCompletionPercent(runs);
  const problems = runs.failed + runs.timedOut + runs.neverStarted;

  const content =
    view.hosts.length === 0 ? (
      <SettingsSection title={gt`Bots`}>
        <Text className="px-4 py-4 text-base text-foreground-muted">
          {gt`Connect an environment to view and create Bots.`}
        </Text>
      </SettingsSection>
    ) : view.bots.length === 0 && !catalogsPending ? (
      <SettingsSection title={fleet.canCreateBot ? gt`No Bots yet` : gt`Bots`}>
        <View className="gap-3 px-4 py-4">
          <Text className="text-base text-foreground-muted">
            {fleet.canCreateBot
              ? gt`Create a Bot on one of your environments. Run activity appears after its first run.`
              : gt`No Bots yet.`}
          </Text>
          {notes.map((note) => (
            <Text key={note} textRole="footnote" className="text-foreground-muted">
              {note}
            </Text>
          ))}
          {emptyCreateMenu &&
          emptyCreateMenu.items.length === 1 &&
          "onPress" in emptyCreateMenu.items[0]! ? (
            <Button
              tone="primary"
              icon="plus"
              label={gt`Create Bot`}
              disabled={emptyCreateMenu.items[0].disabled}
              onPress={emptyCreateMenu.items[0].onPress}
            />
          ) : emptyCreateMenu ? (
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={gt`Create Bot`}
              actions={emptyCreateMenu.items.map((item) => ({
                id: item.id,
                title: item.title ?? "",
                ...("disabled" in item && item.disabled ? { attributes: { disabled: true } } : {}),
              }))}
              onPressAction={({ nativeEvent }) => {
                const item = emptyCreateMenu.items.find((entry) => entry.id === nativeEvent.event);
                if (item && "onPress" in item) item.onPress();
              }}
            >
              <View
                accessible={false}
                importantForAccessibility="no-hide-descendants"
                className="min-h-11 flex-row items-center justify-center gap-2 rounded-full bg-primary px-4"
              >
                <SymbolView
                  name="plus"
                  size={16}
                  tintColorClassName="accent-primary-foreground"
                  type="monochrome"
                />
                <Text textRole="body" className="font-t3-medium text-primary-foreground">
                  {gt`Create Bot`}
                </Text>
              </View>
            </Menu>
          ) : null}
        </View>
      </SettingsSection>
    ) : (
      <>
        <SettingsSection
          title={gt`Run activity`}
          footer={notes.length > 0 ? notes.join(" ") : undefined}
        >
          <View className="gap-3 px-4 py-3">
            <SegmentedControl
              variant="card"
              size="compact"
              options={BOT_FLEET_WINDOWS.map((value) => ({
                value,
                label: m(botFleetWindowLabels[value]),
              }))}
              selected={fleet.window}
              onSelect={(value) => {
                setSelected(null);
                fleet.setWindow(value);
              }}
            />
            {chartPending ? (
              <BotFleetChartPlaceholder palette={palette} />
            ) : (
              <>
                <View className="flex-row flex-wrap items-baseline gap-x-3 gap-y-1">
                  <Text className="font-t3-medium text-3xl text-foreground">
                    {selectedBucket ? selectedBucket.total : runs.total}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt({ context: "unit after a count of Bot runs" })`runs`}
                  </Text>
                  {selectedBucket ? null : percent !== null ? (
                    <Text textRole="footnote" style={{ color: palette.status.healthy }}>
                      {gt`${{ percent: percent.toFixed(1) }}% completed`}
                    </Text>
                  ) : runs.total > 0 ? (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {gt`Partial counts`}
                    </Text>
                  ) : null}
                </View>
                {buckets.length > 0 ? (
                  <BotFleetChart
                    buckets={buckets}
                    window={fleet.window}
                    timeZone={view.timeline?.timeZone ?? "UTC"}
                    selected={selectedIndex}
                    onSelect={(index) =>
                      setSelected(index === null ? null : { window: fleet.window, index })
                    }
                    palette={palette}
                  />
                ) : (
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`No host has reported runs for this window yet.`}
                  </Text>
                )}
                <Text textRole="footnote" className="text-foreground-muted">
                  {selectedBucket && view.timeline
                    ? gt`${{
                        time: formatBotFleetBucket(
                          selectedBucket.start,
                          fleet.window,
                          view.timeline.timeZone,
                          locale,
                        ),
                      }} · ${{ completed: selectedBucket.completed }} completed · ${{
                        problems: selectedBucket.problems,
                      }} failed or timed out`
                    : gt`${{ problems }} failed or timed out · ${{ active: runs.active }} running now`}
                </Text>
              </>
            )}
          </View>
        </SettingsSection>

        <SettingsSection title={gt`Bot health`}>
          <View className="flex-row items-center gap-5 px-4 py-4">
            <BotHealthRing counts={counts} total={view.totals.bots} palette={palette} />
            <View className="min-w-0 flex-1">
              {BOT_DISPLAY_STATUSES.map((status) =>
                counts[status] === 0 && (status === "paused" || status === "loading") ? null : (
                  <RowPressable
                    key={status}
                    accessibilityRole="button"
                    accessibilityState={{ selected: filter === status }}
                    accessibilityLabel={`${m(botDisplayStatusLabels[status])}, ${counts[status]}`}
                    onPress={() => setFilter(filter === status ? null : status)}
                    className="min-h-[34px] flex-row items-center gap-2 rounded-lg px-1"
                  >
                    <View
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: palette.status[status] }}
                    />
                    <Text
                      textRole="footnote"
                      className={
                        filter === status ? "flex-1 text-primary-text" : "flex-1 text-foreground"
                      }
                    >
                      {m(botDisplayStatusLabels[status])}
                    </Text>
                    <Text textRole="footnote" className="font-t3-medium text-foreground">
                      {counts[status]}
                    </Text>
                  </RowPressable>
                ),
              )}
            </View>
          </View>
          <Text textRole="caption" className="px-4 pb-3 text-foreground-muted">
            {view.totals.complete
              ? gt`${{ live: view.hosts.filter((host) => host.reach === "live").length }} of ${{
                  total: view.hosts.length,
                }} hosts connected · each Bot counts once`
              : gt`${{ live: view.hosts.filter((host) => host.reach === "live").length }} of ${{
                  total: view.hosts.length,
                }} hosts connected · counts may be incomplete`}
          </Text>
        </SettingsSection>

        <SettingsSection
          title={filter === null ? gt`Needs attention` : m(botDisplayStatusLabels[filter])}
          trailing={
            filter === null ? undefined : (
              <Button
                tone="text"
                size="compact"
                label={gt`Clear filter`}
                onPress={() => setFilter(null)}
              />
            )
          }
        >
          {attention.length === 0 ? (
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {filter === null
                ? loading.size > 0
                  ? gt`Checking your Bots…`
                  : gt`No Bots need attention.`
                : gt`No Bots in this group.`}
            </Text>
          ) : (
            attention.map((bot, index) => {
              const status = botDisplayStatus(bot, loading);
              const issue = primaryIssue(bot, loading);
              return (
                <BotRow
                  key={bot.logicalBotId}
                  first={index === 0}
                  botId={bot.installations[0]?.botId ?? bot.logicalBotId}
                  name={botDisplayName(bot, view)}
                  status={status}
                  detail={issue ? botIssueSummary(issue, fleet.hostLabel, m) : null}
                  palette={palette}
                  onPress={() => openBot(bot)}
                />
              );
            })
          )}
        </SettingsSection>

        {schedule.length > 0 ? (
          <SettingsSection title={gt`Now & next`}>
            {(allSchedule ? schedule : schedule.slice(0, COLLAPSED_ROWS)).map((entry, index) => {
              const bot = botById.get(entry.logicalBotId);
              if (!bot) return null;
              return (
                <ActivityRow
                  key={`${entry.logicalBotId}:${entry.kind}`}
                  first={index === 0}
                  botId={bot.installations[0]?.botId ?? bot.logicalBotId}
                  title={botDisplayName(bot, view)}
                  host={{
                    kind: fleet.hostKind(entry.environmentId),
                    label: fleet.hostLabel(entry.environmentId),
                  }}
                  detail={
                    entry.kind === "running"
                      ? gt`Running now`
                      : formatNextScheduledTaskRun(entry.at!, now, m)
                  }
                  tone={entry.kind === "running" ? palette.completed : undefined}
                  onPress={() => openBot(bot)}
                />
              );
            })}
            {schedule.length > COLLAPSED_ROWS ? (
              <ShowMore expanded={allSchedule} onToggle={() => setAllSchedule(!allSchedule)} />
            ) : null}
          </SettingsSection>
        ) : null}

        {results.length > 0 ? (
          <SettingsSection title={gt`Recent results`}>
            {(allResults ? results : results.slice(0, COLLAPSED_ROWS)).map((entry, index) => (
              <ActivityRow
                key={entry.bot.logicalBotId}
                first={index === 0}
                botId={entry.bot.installations[0]?.botId ?? entry.bot.logicalBotId}
                title={botDisplayName(entry.bot, view)}
                host={{
                  kind: fleet.hostKind(entry.evidence.environmentId),
                  label: fleet.hostLabel(entry.evidence.environmentId),
                }}
                detail={`${m(botRunOutcomeLabels[entry.evidence.outcome])} · ${relativeTime(
                  entry.evidence.occurredAt,
                  now,
                  m,
                )}`}
                tone={isProblemOutcome(entry.evidence.outcome) ? palette.problem : undefined}
                onPress={() => openBot(entry.bot)}
              />
            ))}
            {results.length > COLLAPSED_ROWS ? (
              <ShowMore expanded={allResults} onToggle={() => setAllResults(!allResults)} />
            ) : null}
          </SettingsSection>
        ) : null}
      </>
    );

  return (
    <SettingsScreen
      title={gt`Bots`}
      menus={[environmentMenu, ...(createMenu ? [createMenu] : [])]}
      actions={[
        {
          accessibilityLabel: gt`Manage Bots`,
          icon: "line.3.horizontal",
          onPress: () => navigation.navigate("SettingsBotsManage"),
        },
      ]}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.targetBanner}
        {content}
        <BotMutationsPendingSection />
        <SettingsSection>
          <NavRow
            first
            icon="line.3.horizontal"
            label={gt`Manage Bots`}
            onPress={() => navigation.navigate("SettingsBotsManage")}
          />
          <NavRow
            icon="server.rack"
            label={gt`Bots by environment`}
            onPress={() => navigation.navigate("SettingsBotsByHost")}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

export function BotRow(props: {
  readonly first: boolean;
  readonly botId: string;
  readonly name: string;
  readonly status: BotDisplayStatus;
  readonly detail: string | null;
  readonly meta?: ReactNode;
  readonly palette: ReturnType<typeof useBotPalette>;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.name, m(botDisplayStatusLabels[props.status]), props.detail]
        .filter(Boolean)
        .join(", ")}
      onPress={props.onPress}
      className={props.first ? "bg-grouped-card" : "border-t border-border-subtle bg-grouped-card"}
    >
      <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
        <BotMark botId={props.botId} size={34} />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {props.name}
          </Text>
          <View className="flex-row flex-wrap items-center gap-x-1.5">
            <BotStatusLabel status={props.status} palette={props.palette} />
            {props.detail ? (
              <Text textRole="footnote" className="shrink text-foreground-muted" numberOfLines={2}>
                · {props.detail}
              </Text>
            ) : null}
          </View>
          {props.meta}
        </View>
        <SymbolView
          name="chevron.right"
          size={15}
          tintColorClassName="accent-chevron"
          type="monochrome"
          weight="semibold"
        />
      </View>
    </RowPressable>
  );
}

function ActivityRow(props: {
  readonly first: boolean;
  readonly botId: string;
  readonly title: string;
  readonly host: {
    readonly kind: Parameters<typeof BotHostName>[0]["kind"];
    readonly label: string;
  };
  readonly detail: string;
  readonly tone?: string;
  readonly onPress: () => void;
}) {
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={`${props.title}, ${props.host.label}, ${props.detail}`}
      onPress={props.onPress}
      className={props.first ? "bg-grouped-card" : "border-t border-border-subtle bg-grouped-card"}
    >
      <View className="min-h-14 flex-row items-center gap-3 px-4 py-2.5">
        <BotMark botId={props.botId} size={28} />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {props.title}
          </Text>
          <View className="flex-row flex-wrap items-center gap-x-1.5">
            <BotHostName kind={props.host.kind} label={props.host.label} />
            <Text
              textRole="footnote"
              className={props.tone ? undefined : "text-foreground-muted"}
              style={props.tone ? { color: props.tone } : undefined}
              numberOfLines={1}
            >
              · {props.detail}
            </Text>
          </View>
        </View>
      </View>
    </RowPressable>
  );
}

function ShowMore(props: { readonly expanded: boolean; readonly onToggle: () => void }) {
  const gt = useGT();
  return (
    <RowPressable
      accessibilityRole="button"
      onPress={props.onToggle}
      className="border-t border-border-subtle bg-grouped-card"
    >
      <Text textRole="footnote" className="px-4 py-3 text-primary-text">
        {props.expanded ? gt`Show less` : gt`Show more`}
      </Text>
    </RowPressable>
  );
}

export function NavRow(props: {
  readonly first?: boolean;
  readonly icon:
    | "line.3.horizontal"
    | "server.rack"
    | "clock"
    | "calendar.badge.clock"
    | "slider.horizontal.3";
  readonly label: string;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.detail].filter(Boolean).join(", ")}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={props.first ? "bg-grouped-card" : "border-t border-border-subtle bg-grouped-card"}
    >
      <View
        className={
          props.disabled
            ? "min-h-14 flex-row items-center gap-3 px-4 py-3 opacity-45"
            : "min-h-14 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <SymbolView
          name={props.icon}
          size={20}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
        <Text textRole="body" className="flex-1 text-foreground">
          {props.label}
        </Text>
        {props.detail ? (
          <Text
            textRole="footnote"
            className="max-w-[45%] text-right text-foreground-muted"
            numberOfLines={1}
          >
            {props.detail}
          </Text>
        ) : null}
        <SymbolView
          name="chevron.right"
          size={15}
          tintColorClassName="accent-chevron"
          type="monochrome"
          weight="semibold"
        />
      </View>
    </RowPressable>
  );
}
