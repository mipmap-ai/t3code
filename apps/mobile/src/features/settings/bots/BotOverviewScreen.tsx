import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  botCloudModeLabels,
  needsBotHostUpdate,
  readBotCloudMode,
} from "@t3tools/client-runtime/bot-editor";
import type {
  BotInstallationHealth,
  LogicalBotHealth,
} from "@t3tools/client-runtime/bot-fleet-health";
import {
  botRunLiveState,
  botRunShellOf,
  botRunThreadsKey,
  botWaitingRunTarget,
  type BotWaitingRunTarget,
} from "@t3tools/client-runtime/bot-run-live";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotCommand, BotRun, ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  useFocusEffect,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../../components/ui/Dialog";
import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RowPressable } from "../../../components/ui/RowPressable";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { useNowMinuteMs } from "../../../lib/clock";
import {
  botFleetCatalogsAtom,
  botRunShellsAtom,
  refreshBotFleet,
  useBotThreadPrefetch,
} from "../../../state/bot-fleet";
import { useEnvironments } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { formatNextScheduledTaskRun } from "../scheduledTaskPresentation";
import {
  botCatalogsPending,
  botCompletionPercent,
  botDisplayName,
  botDisplayStatus,
  botFleetChartBuckets,
  botFleetWindowLabels,
  botInstallationActions,
  botIssueSummary,
  botRunOutcomeLabels,
  botRunsPending,
  botRunTarget,
  botRunTargets,
  isProblemOutcome,
  loadingHosts,
  primaryIssue,
  type BotRunTarget,
} from "./botFleetPresentation";
import { BotMark, BotStatusLabel, useBotPalette, type BotPalette } from "./BotFleetVisuals";
import { useOpenBotConfigure } from "./botConfigureSession";
import { useBotEditorLaunch, type BotEditorHost } from "./useBotEditorLaunch";
import { useBotRemoval } from "./useBotRemoval";
import { useOpenBotRunThread } from "./useOpenBotRunThread";
import { useBotFleet } from "./useBotFleet";

export type SettingsBotOverviewParams = {
  readonly logicalBotId: string;
  /** Opened from a Fleet Retry: Run once starts open, and the user still sends the run. */
  readonly runOnce?: boolean;
};

type OverviewRoutes = {
  SettingsBotHistory: { readonly environmentId: string; readonly botId: string };
};

/**
 * One logical Bot: its health with the reason, run reliability for the Bots window, and each
 * installation with its triggers and the existing per-host actions. Edits open the exact host.
 */
export function BotOverviewScreen(props: StaticScreenProps<SettingsBotOverviewParams>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const now = useNowMinuteMs(focused);
  const fleet = useBotFleet();
  const { view } = fleet;
  const palette = useBotPalette();
  const bot = view.bots.find((entry) => entry.logicalBotId === props.route.params.logicalBotId);
  const loading = loadingHosts(view);
  const catalogsPending = botCatalogsPending(view);
  const name = bot ? botDisplayName(bot, view) : gt`Bot`;

  return (
    <SettingsScreen title={name}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {bot === undefined ? (
          <SettingsSection>
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {catalogsPending
                ? gt`Loading Bot…`
                : gt`This Bot is no longer available in the environments you can see.`}
            </Text>
          </SettingsSection>
        ) : (
          <>
            <HealthCard
              fleet={fleet}
              bot={bot}
              name={name}
              palette={palette}
              loading={loading}
              initialRunOpen={props.route.params.runOnce === true}
            />
            <ReliabilitySection fleet={fleet} bot={bot} palette={palette} now={now} />
            {bot.installations.map((installation) => (
              <InstallationSection
                key={installation.environmentId}
                logicalBotId={bot.logicalBotId}
                installation={installation}
                host={{
                  environmentId: installation.environmentId,
                  label: fleet.hostLabel(installation.environmentId),
                }}
                connected={fleet.hostConnected(installation.environmentId)}
                canCommand={fleet.canCommandBots(installation.environmentId)}
                palette={palette}
                status={botDisplayStatus(
                  {
                    ...bot,
                    state: installation.state,
                    paused: installation.paused,
                    issues: installation.issues,
                  },
                  loading,
                )}
                now={now}
              />
            ))}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

type Fleet = ReturnType<typeof useBotFleet>;

/**
 * The run a Bot waits on. A host that names its one waiting run is used as is; otherwise (older
 * hosts, several waiting) reads one history page from each waiting host, once per set of hosts,
 * and picks the newest run whose live thread is waiting.
 */
function useWaitingBotRun(bot: LogicalBotHealth): {
  readonly waiting: BotWaitingRunTarget | undefined;
  readonly resolving: boolean;
} {
  const named = botWaitingRunTarget(bot);
  const awaiting =
    named === null ? bot.installations.filter((entry) => entry.runs.awaitingInput > 0) : [];
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const hostsKey = JSON.stringify(awaiting.map((entry) => [entry.environmentId, entry.botId]));
  const [read, setRead] = useState<{
    readonly key: string;
    readonly runs: readonly { readonly environmentId: EnvironmentId; readonly run: BotRun }[];
  } | null>(null);
  const runs = read?.key === hostsKey ? read.runs : [];
  const shells = useAtomValue(
    botRunShellsAtom(
      botRunThreadsKey(
        runs.map((entry) => ({ environmentId: entry.environmentId, threadId: entry.run.threadId })),
      ),
    ),
  );
  const resolving = awaiting.length > 0 && read?.key !== hostsKey;
  const load = async (key: string) => {
    const pages = await Promise.all(
      awaiting.map(async (entry) => {
        const result = await command({
          environmentId: entry.environmentId,
          input: { type: "history", id: entry.botId, offset: 0 },
        });
        return result._tag === "Success"
          ? result.value.runs.map((run) => ({ environmentId: entry.environmentId, run }))
          : [];
      }),
    );
    const merged = pages.flat().sort((a, b) => b.run.requestedAt.localeCompare(a.run.requestedAt));
    setRead({ key, runs: merged });
  };
  const requested = useRef<string | null>(null);
  useFocusEffect(() => {
    if (!resolving || requested.current === hostsKey) return;
    requested.current = hostsKey;
    void load(hostsKey);
  });
  const waiting = runs
    .map((entry) => ({
      ...entry,
      state: botRunLiveState(
        entry.run,
        botRunShellOf(shells, { ...entry, threadId: entry.run.threadId }),
      ),
    }))
    .find((entry) => entry.state.phase === "needs_input");
  if (named !== null) return { waiting: named, resolving: false };
  return {
    waiting: waiting && {
      environmentId: waiting.environmentId,
      threadId: waiting.run.threadId,
      messageId: waiting.run.messageId,
      request: waiting.state.request ?? "approval",
    },
    resolving,
  };
}

/** A trigger's bound thread is the Bot's ongoing conversation. */
function useBotConversation(bot: LogicalBotHealth) {
  const catalogs = useAtomValue(
    botFleetCatalogsAtom(
      [...new Set(bot.installations.map((entry) => entry.environmentId))].sort().join(","),
    ),
  );
  for (const installation of bot.installations)
    for (const task of catalogs.get(installation.environmentId)?.tasks ?? [])
      if (task.botId === installation.botId && task.threadId !== null)
        return { environmentId: installation.environmentId, threadId: task.threadId };
  return null;
}

function HealthCard(props: {
  readonly fleet: Fleet;
  readonly bot: LogicalBotHealth;
  readonly name: string;
  readonly palette: BotPalette;
  readonly loading: ReadonlySet<EnvironmentId>;
  readonly initialRunOpen: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<OverviewRoutes>>();
  const { fleet, bot } = props;
  const status = botDisplayStatus(bot, props.loading);
  const issue = primaryIssue(bot, props.loading);
  const issues = bot.issues.filter(
    (entry) => !(entry.state === "unknown" && props.loading.has(entry.environmentId)),
  );
  const [expanded, setExpanded] = useState(false);
  const running = bot.installations.find((entry) => entry.runs.active > 0);
  // A run asked for but not yet started is still activity; it used to read as Idle.
  const starting = bot.installations.find((entry) => entry.runs.queued > 0);
  const awaiting = bot.installations.find((entry) => entry.runs.awaitingInput > 0);
  const { waiting, resolving } = useWaitingBotRun(bot);
  const conversation = useBotConversation(bot);
  useBotThreadPrefetch([...(waiting ? [waiting] : []), ...(conversation ? [conversation] : [])]);
  const openRunThread = useOpenBotRunThread();
  const activity = awaiting
    ? waiting?.request === "input"
      ? `${gt`Waiting for input`} · ${fleet.hostLabel(awaiting.environmentId)}`
      : gt`Waiting for approval on ${{ host: fleet.hostLabel(awaiting.environmentId) }}`
    : running
      ? gt`Running on ${{ host: fleet.hostLabel(running.environmentId) }}`
      : starting
        ? gt`Starting on ${{ host: fleet.hostLabel(starting.environmentId) }}`
        : bot.paused
          ? gt`Paused`
          : gt`Idle`;
  const runnable = botRunTargets(bot.installations, {
    connected: fleet.hostConnected,
    outdated: fleet.hostOutdated,
    canCommand: fleet.canCommandBots,
  });
  const [runOpen, setRunOpen] = useState(props.initialRunOpen);
  const openConfigure = useOpenBotConfigure();
  const removal = useBotRemoval();
  const removeEverywhere = () => {
    const hosts = bot.installations.map((entry) => fleet.hostLabel(entry.environmentId));
    const targets = bot.installations.map((entry) =>
      removal.target(entry.environmentId, entry.botId),
    );
    const blocked = bot.installations.filter((_, index) => targets[index] === null);
    if (blocked.length > 0) {
      Dialog.alert(
        gt`Cannot remove everywhere right now`,
        gt`${{ hosts: blocked.map((entry) => fleet.hostLabel(entry.environmentId)).join(", ") }} cannot take this change now: it is offline, needs an update, or you lack permission. Remove the Bot from each environment below instead.`,
      );
      return;
    }
    Dialog.alert(
      gt`Remove ${{ name: props.name }} from ${{ count: hosts.length }} environments?`,
      gt`This removes the Bot and its triggers on ${{ hosts: hosts.join(", ") }}. Environments outside the current filter keep theirs.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove from all`,
          style: "destructive",
          onPress: () =>
            removal.start(
              bot.logicalBotId,
              targets.filter((target) => target !== null),
            ),
        },
      ],
    );
  };
  return (
    <SettingsSection>
      <View className="gap-3 px-4 py-4">
        <View className="flex-row items-center gap-3">
          <BotMark botId={bot.installations[0]?.botId ?? bot.logicalBotId} size={44} />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="headline" className="font-t3-medium text-foreground" numberOfLines={2}>
              {props.name}
            </Text>
            <View className="flex-row flex-wrap items-center gap-x-1.5">
              {running || starting || status !== "paused" ? (
                <Text textRole="footnote" className="text-foreground-muted">
                  {activity} ·
                </Text>
              ) : null}
              <BotStatusLabel status={status} palette={props.palette} />
            </View>
          </View>
        </View>
        {bot.paused ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`The Bot is paused, so its triggers start no runs, even triggers that are on. Run once still works.`}
          </Text>
        ) : null}
        {issue ? (
          <RowPressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="rounded-xl"
          >
            <View className="flex-row items-start gap-2 py-1">
              <SymbolView
                name="exclamationmark.triangle"
                size={15}
                tintColor={props.palette.status[status]}
                type="monochrome"
              />
              <Text textRole="footnote" className="flex-1 text-foreground">
                {botIssueSummary(issue, fleet.hostLabel, m)}
                {issues.length > 1 ? ` · ${gt`${{ count: issues.length - 1 }} more`}` : ""}
              </Text>
              <SymbolView
                name={expanded ? "chevron.up" : "chevron.down"}
                size={13}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </View>
          </RowPressable>
        ) : null}
        {expanded
          ? issues.map((entry) => (
              <Text
                key={`${entry.environmentId}:${entry.cause}:${entry.taskId ?? ""}`}
                textRole="footnote"
                className="pl-6 text-foreground-muted"
              >
                {botIssueSummary(entry, fleet.hostLabel, m)}
              </Text>
            ))
          : null}
        {expanded && issue ? (
          <Text textRole="caption" className="pl-6 text-foreground-muted">
            {gt`Blocked means a scheduled job cannot run anywhere. Degraded means a recent failure or reduced capacity. Unknown means a host has not reported enough to tell.`}
          </Text>
        ) : null}
        {awaiting || (runnable.length > 0 && !runOpen) || bot.installations.length > 1 ? (
          <View className="flex-row flex-wrap gap-2">
            {waiting ? (
              <Button
                tone="secondary"
                size="compact"
                icon={waiting.request === "input" ? "questionmark.bubble" : "checkmark.circle"}
                label={waiting.request === "input" ? gt`Open request` : gt`Open approval`}
                onPress={() => openRunThread(waiting)}
              />
            ) : awaiting && !resolving ? (
              // History could not name the run (older page, no access); the host's history can.
              <Button
                tone="secondary"
                size="compact"
                icon="clock"
                label={gt`Find the waiting run`}
                onPress={() =>
                  navigation.navigate("SettingsBotHistory", {
                    environmentId: awaiting.environmentId,
                    botId: awaiting.botId,
                  })
                }
              />
            ) : null}
            {runnable.length > 0 && !runOpen ? (
              <Button
                tone="secondary"
                size="compact"
                icon="play.fill"
                label={gt`Run once`}
                onPress={() => setRunOpen(true)}
              />
            ) : null}
            {bot.installations.length > 1 ? (
              <Button
                tone="secondary"
                size="compact"
                icon="slider.horizontal.3"
                label={gt`Configure environments`}
                accessibilityHint={gt`Edit shared settings on several environments at once`}
                onPress={() => openConfigure(bot, fleet.view.hosts)}
              />
            ) : null}
            {bot.installations.length > 1 ? (
              <Button
                tone="danger"
                size="compact"
                label={gt`Remove from all`}
                accessibilityHint={gt`Remove this Bot from every environment in view`}
                disabled={running !== undefined}
                onPress={removeEverywhere}
              />
            ) : null}
          </View>
        ) : null}
        {runOpen ? (
          <RunOnce
            installations={runnable}
            hostLabel={fleet.hostLabel}
            onDone={() => setRunOpen(false)}
          />
        ) : null}
      </View>
    </SettingsSection>
  );
}

/**
 * Runs the Bot once on the exact installation picked when this opened. If that installation stops
 * being runnable, Run stays off and says so until the user picks another; it never moves on its own.
 */
function RunOnce(props: {
  readonly installations: readonly BotInstallationHealth[];
  readonly hostLabel: (environmentId: EnvironmentId) => string;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const [pinned, setPinned] = useState<BotRunTarget | null>(() => {
    const first = props.installations[0];
    return first ? { environmentId: first.environmentId, botId: first.botId } : null;
  });
  const [assignment, setAssignment] = useState("");
  const [busy, setBusy] = useState(false);
  const target = botRunTarget(props.installations, pinned);
  const allowed = useAtomValue(
    serverEnvironment.botCommand.permissionAtom(target?.environmentId ?? null),
  );
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const run = async () => {
    if (target === undefined) return;
    setBusy(true);
    const result = await command({
      environmentId: target.environmentId,
      input: { type: "run", id: target.botId, assignment },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        Dialog.alert(gt`Could not run Bot`, String(squashAtomCommandFailure(result)));
      return;
    }
    setAssignment("");
    refreshBotFleet([target.environmentId]);
    props.onDone();
  };
  const choosing = props.installations.length > 1 || target === undefined;
  return (
    <View className="gap-3 rounded-xl border border-border-subtle p-3">
      {target === undefined ? (
        <Text textRole="footnote" className="text-warning-foreground">
          {pinned === null
            ? gt`No environment can run this Bot right now.`
            : props.installations.length > 0
              ? gt`${{ host: props.hostLabel(pinned.environmentId) }} can no longer run this Bot. Choose another environment.`
              : gt`${{ host: props.hostLabel(pinned.environmentId) }} can no longer run this Bot.`}
        </Text>
      ) : null}
      {choosing && props.installations.length > 0 ? (
        <SegmentedControl
          variant="card"
          size="compact"
          options={props.installations.map((entry, index) => ({
            value: index,
            label: props.hostLabel(entry.environmentId),
          }))}
          selected={target === undefined ? -1 : props.installations.indexOf(target)}
          onSelect={(index) => {
            const entry = props.installations[index];
            if (entry) setPinned({ environmentId: entry.environmentId, botId: entry.botId });
          }}
        />
      ) : target !== undefined ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Runs on ${{ host: props.hostLabel(target.environmentId) }}`}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel={gt`Optional assignment and context`}
        placeholder={gt`Optional assignment and context`}
        value={assignment}
        readOnly={busy}
        onChangeText={setAssignment}
        multiline
        placeholderTextColorClassName="accent-foreground-muted"
        className="min-h-10 font-sans text-base text-foreground"
      />
      <View className="flex-row gap-2">
        <Button
          tone="secondary"
          size="compact"
          label={gt`Cancel`}
          disabled={busy}
          onPress={props.onDone}
        />
        <Button
          tone="primary"
          size="compact"
          icon="play.fill"
          label={gt`Run now`}
          loading={busy}
          disabled={target === undefined || !allowed || busy}
          onPress={() => void run()}
        />
      </View>
    </View>
  );
}

function ReliabilitySection(props: {
  readonly fleet: Fleet;
  readonly bot: LogicalBotHealth;
  readonly palette: BotPalette;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { fleet } = props;
  const { runs, evidence } = props.bot;
  const buckets = botFleetChartBuckets(fleet.view.timeline, runs);
  const decided = runs.completed + runs.failed + runs.timedOut;
  const percent = botCompletionPercent(runs);
  const latest = evidence.latest;
  const pending = botRunsPending(fleet.view, props.bot);
  return (
    <SettingsSection
      title={gt`Run reliability · ${{ window: m(botFleetWindowLabels[fleet.window]) }}`}
      footer={
        pending || runs.complete
          ? undefined
          : gt`Some hosts have not reported every run, so these counts are partial.`
      }
    >
      <View className="gap-3 px-4 py-3">
        {pending ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`Checking runs…`}
          </Text>
        ) : decided === 0 ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {runs.total === 0
              ? gt`No runs in this window. Reliability appears after the next run.`
              : gt`No finished runs to rate in this window.`}
          </Text>
        ) : (
          <View className="flex-row flex-wrap items-baseline gap-x-2">
            <Text className="font-t3-medium text-2xl text-foreground">
              {percent !== null ? `${Math.round(percent)}%` : gt`Partial`}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`${{ completed: runs.completed }} of ${{ decided }} runs completed`}
            </Text>
          </View>
        )}
        {!pending && buckets.length > 0 ? (
          <View
            className="flex-row gap-[3px]"
            accessibilityLabel={gt`Runs per period, oldest first`}
          >
            {buckets.map((bucket) => (
              <View
                key={bucket.index}
                className="h-2.5 flex-1 rounded-sm"
                style={{
                  backgroundColor:
                    bucket.problems > 0
                      ? props.palette.problem
                      : bucket.completed > 0
                        ? props.palette.status.healthy
                        : bucket.stopped > 0
                          ? props.palette.stopped
                          : props.palette.track,
                }}
              />
            ))}
          </View>
        ) : null}
        {latest ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`Latest · ${{ outcome: m(botRunOutcomeLabels[latest.outcome]) }} on ${{
              host: fleet.hostLabel(latest.environmentId),
            }} · ${{ time: formatCompactRelativeTime(latest.occurredAt, m, props.now) }}`}
          </Text>
        ) : null}
        {evidence.lastProblem &&
        evidence.lastProblem !== latest &&
        isProblemOutcome(evidence.lastProblem.outcome) ? (
          <Text textRole="footnote" style={{ color: props.palette.problem }}>
            {gt`Last problem · ${{ outcome: m(botRunOutcomeLabels[evidence.lastProblem.outcome]) }} on ${{
              host: fleet.hostLabel(evidence.lastProblem.environmentId),
            }} · ${{ time: formatCompactRelativeTime(evidence.lastProblem.occurredAt, m, props.now) }}`}
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function triggerDetail(
  task: ScheduledTask,
  botEnabled: boolean,
  now: number,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
) {
  if (!task.enabled) return gt`Trigger off`;
  if (!botEnabled) return gt`Trigger on · waits until the Bot is enabled`;
  if (task.schedule.type === "webhook") return gt`When a request arrives`;
  if (task.schedule.type === "event") return gt`When an event happens`;
  if (task.nextRunAt !== null) return formatNextScheduledTaskRun(task.nextRunAt, now, m);
  return task.schedule.type === "once" ? gt`Already ran` : gt`No upcoming run`;
}

/** One host's installation, with the per-host actions the Bots list has always offered. */
function InstallationSection(props: {
  readonly logicalBotId: string;
  readonly installation: BotInstallationHealth;
  readonly host: BotEditorHost;
  readonly connected: boolean;
  readonly canCommand: boolean;
  readonly palette: BotPalette;
  readonly status: ReturnType<typeof botDisplayStatus>;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<OverviewRoutes>>();
  const { installation, host } = props;
  const { presentationById } = useEnvironments();
  const serverConfig = presentationById.get(host.environmentId)?.serverConfig ?? null;
  const outdated = needsBotHostUpdate(serverConfig?.environment);
  const catalog = useEnvironmentQuery(
    props.connected
      ? serverEnvironment.scheduledTasksLive({ environmentId: host.environmentId, input: {} })
      : null,
  );
  const triggers = (catalog.data?.tasks ?? []).filter((task) => task.botId === installation.botId);
  const liveBot =
    catalog.data?.bots?.find((entry) => entry.id === installation.botId) ?? installation.bot;
  const canEditTriggers = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(host.environmentId),
  );
  const actions = botInstallationActions({
    connected: props.connected,
    outdated,
    canCommand: props.canCommand,
    canEditTriggers,
  });
  const editor = useBotEditorLaunch();
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const [busy, setBusy] = useState(false);
  const act = async (input: BotCommand, failureTitle: string) => {
    setBusy(true);
    const result = await command({ environmentId: host.environmentId, input });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      Dialog.alert(failureTitle, String(squashAtomCommandFailure(result)));
  };
  const cloudMode = readBotCloudMode(liveBot);
  const summary = [
    liveBot.modelSelection.model,
    ...(cloudMode ? [m(botCloudModeLabels[cloudMode])] : []),
  ].join(" · ");
  const removal = useBotRemoval();
  const removalTarget = removal.target(host.environmentId, liveBot.id);
  const legacyRemoval = removal.legacy(host.environmentId);
  const removeBot = () =>
    Dialog.alert(
      gt`Remove ${{ name: liveBot.name }} from ${{ host: host.label }}?`,
      gt`This removes the Bot and its triggers on this environment only. Other environments keep theirs.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            if (removalTarget !== null) {
              removal.start(props.logicalBotId, [removalTarget]);
            } else if (legacyRemoval) {
              void act({ type: "delete", id: liveBot.id }, gt`Could not remove Bot`);
            }
          },
        },
      ],
    );

  return (
    <SettingsSection
      title={host.label}
      titleIcon={
        <EnvironmentMachineSymbol
          kind={resolveEnvironmentMachineKind(serverConfig)}
          size={16}
          tintColorClassName={
            Platform.OS === "android" ? "accent-primary" : "accent-foreground-muted"
          }
        />
      }
      trailing={<BotStatusLabel status={props.status} palette={props.palette} />}
    >
      <View className="gap-1 px-4 py-3">
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {liveBot.name}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {summary}
        </Text>
        {actions.notice === "offline" ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`Not connected · showing the last known settings. Reconnect to edit or run.`}
          </Text>
        ) : actions.notice === "outdated" ? (
          <Text textRole="footnote" className="text-warning-foreground">
            {gt`Update this environment to edit its Bots.`}
          </Text>
        ) : actions.notice === "denied" ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`You do not have permission to change Bots here.`}
          </Text>
        ) : null}
      </View>
      {triggers.map((task) => (
        <RowPressable
          key={task.id}
          accessibilityRole="button"
          accessibilityLabel={gt`Edit trigger ${{ title: task.title }}`}
          disabled={!actions.editTriggers}
          onPress={() => editor.editTrigger(host, task)}
          className="border-t border-border-subtle bg-grouped-card"
        >
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-2.5">
            <SymbolView
              name={task.schedule.type === "webhook" ? "link" : "calendar.badge.clock"}
              size={18}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="body" className="text-foreground" numberOfLines={1}>
                {task.title}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                {triggerDetail(task, liveBot.enabled, props.now, gt, m)}
              </Text>
              {task.blockedByPolicy ? (
                <Text textRole="footnote" className="text-warning-foreground" numberOfLines={2}>
                  {task.blockedByPolicy}
                </Text>
              ) : null}
              {task.lastRunError ? (
                <Text textRole="footnote" className="text-danger-foreground" numberOfLines={2}>
                  {gt`Last run failed: ${{ error: task.lastRunError }}`}
                </Text>
              ) : null}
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
      ))}
      <View className="flex-row flex-wrap gap-2 border-t border-border-subtle px-4 py-3">
        <Button
          size="compact"
          tone="secondary"
          icon="slider.horizontal.3"
          label={gt`Configure`}
          accessibilityLabel={gt`Configure ${{ name: liveBot.name }} on ${{ host: host.label }}`}
          disabled={!actions.changeBot || busy}
          onPress={() => editor.editBot(host, liveBot, triggers)}
        />
        <Button
          size="compact"
          tone="secondary"
          icon="plus"
          label={gt`Add trigger`}
          accessibilityLabel={gt`Add trigger for ${{ name: liveBot.name }} on ${{ host: host.label }}`}
          disabled={!actions.editTriggers || busy}
          onPress={() => editor.addTrigger(host, liveBot)}
        />
        <Button
          size="compact"
          tone="secondary"
          icon="clock"
          label={gt`History`}
          accessibilityLabel={gt`Run history for ${{ name: liveBot.name }} on ${{ host: host.label }}`}
          disabled={!actions.history}
          onPress={() =>
            navigation.navigate("SettingsBotHistory", {
              environmentId: host.environmentId,
              botId: installation.botId,
            })
          }
        />
        <Button
          size="compact"
          tone="secondary"
          icon={liveBot.enabled ? "pause.fill" : "play.fill"}
          label={liveBot.enabled ? gt`Pause` : gt`Resume`}
          accessibilityLabel={
            liveBot.enabled
              ? gt`Pause ${{ name: liveBot.name }} on ${{ host: host.label }}`
              : gt`Resume ${{ name: liveBot.name }} on ${{ host: host.label }}`
          }
          disabled={!actions.changeBot || busy}
          onPress={() =>
            void act(
              { type: "setEnabled", id: liveBot.id, enabled: !liveBot.enabled },
              gt`Could not update Bot`,
            )
          }
        />
        <Button
          size="compact"
          tone="danger"
          label={gt`Remove`}
          accessibilityLabel={gt`Remove ${{ name: liveBot.name }} from ${{ host: host.label }}`}
          disabled={
            !actions.changeBot ||
            busy ||
            installation.runs.active > 0 ||
            (removalTarget === null && !legacyRemoval)
          }
          onPress={removeBot}
        />
      </View>
    </SettingsSection>
  );
}
