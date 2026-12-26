import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, type StaticScreenProps } from "@react-navigation/native";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  connectionRoutes,
  routeHttpBaseUrl,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ultraFreshness,
  ultraHealthSummary,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import {
  createUltraEnrollmentProof,
  ultraSupervisorUrl,
} from "@t3tools/client-runtime/ultra-management";
import { AuthAccessReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  hostPressureRanking,
  type HostPressureAgent,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import type {
  UltraAutopilotMode,
  UltraDashboardSnapshot,
  UltraDiagnosticEvent,
} from "@t3tools/contracts/ultraServerDashboard";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState, useSyncExternalStore } from "react";
import { Platform, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { cn } from "../../../lib/cn";
import { appAtomRegistry } from "../../../state/atom-registry";
import { useQuietThreadShell } from "../../../state/entities";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../../state/session";
import { ultraDashboard } from "../../../state/ultra-dashboard";
import { useAtomCommand } from "../../../state/use-atom-command";
import { hostPressureAgentUsage } from "../../home/hostPressureAgentUsage";
import { layer as cryptoLayer } from "../../cloud/dpop";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import {
  historyTrace,
  nearestReading,
  sampleValue,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import { usePressureLabel, ServerHistoryChart } from "./ServerHistoryChart";
import { useServerDashboardData, useServerHistory } from "./server-dashboard-source";
import {
  diagnosticsFileName,
  formatDuration,
  rangeWindowMs,
  redactDiagnostics,
  sampleFromHostResources,
  SERVER_DASHBOARD_METRICS,
  SERVER_DASHBOARD_RANGES,
  shortRevision,
  type ServerDashboardMetric,
  type ServerDashboardRange,
} from "./server-dashboard.logic";
import { loadManagementProofKey, useServerRecovery } from "./useServerRecovery";

const AUTOPILOT_MODES: readonly UltraAutopilotMode[] = [
  "balanced",
  "performance",
  "conservative",
  "off",
];
const METRIC_COLOR = { cpu: "#3888ed", memory: "#12a77c", swap: "#9870da", disk: "#d68b1d" };
const holdTick = () => () => undefined;

export function SettingsServerRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  return <ServerPage key={route.params.environmentId} environmentId={route.params.environmentId} />;
}

function ServerPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const connected =
    presentation?.entry.enabled === true && presentation.connection.phase === "connected";
  const data = useServerDashboardData(environmentId, focused);
  const snapshot = data.snapshot.state === "ready" ? data.snapshot.value : null;
  const fallback = data.fallback.state === "ready" ? data.fallback.value : null;
  const baseUrl =
    presentation === null
      ? null
      : (connectionRoutes(presentation.entry)
          .map(routeHttpBaseUrl)
          .find((url) => url !== null) ?? null);
  const enrolled = snapshot?.management.callerEnrolled ?? null;
  const stale = data.snapshot.state === "ready" && data.snapshot.refreshFailed;
  // A hung server can keep its socket open without answering, so a missing or stale reading
  // asks the supervisor too. Enrolled devices always read it: it owns a supervised host's restarts.
  const silent =
    !connected ||
    snapshot === null ||
    stale ||
    snapshot.management.lastReport?.backend.state === "unresponsive";
  const recovery = useServerRecovery({
    environmentId,
    baseUrl,
    active: focused && baseUrl !== null && (enrolled === true || silent),
    enrolled,
  });

  if (presentation === null) {
    return (
      <SettingsScreen title={gt`Server`}>
        <View className="px-5 pt-4">
          <Text className="text-base text-foreground-muted">
            {gt`This environment is no longer saved on this device.`}
          </Text>
        </View>
      </SettingsScreen>
    );
  }

  return (
    <SettingsScreen title={presentation.entry.target.label}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <StatusHeader
          environmentId={environmentId}
          connected={connected}
          phase={presentation.connection.phase}
          focused={focused}
          snapshot={snapshot}
          snapshotReceivedAt={data.snapshot.state === "ready" ? data.snapshot.receivedAt : null}
          fallbackReceivedAt={data.fallback.state === "ready" ? data.fallback.receivedAt : null}
          supervisorState={recovery.status?.backend.state ?? null}
          serverVersion={presentation.serverConfig?.environment.serverVersion ?? null}
        />
        {data.restricted ? (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`This connection can't read server diagnostics, so only basic machine readings are shown.`}
          </Text>
        ) : null}
        <HistorySection
          environmentId={environmentId}
          live={focused && snapshot !== null}
          snapshot={snapshot}
          fallback={fallback}
        />
        <AutopilotSection environmentId={environmentId} connected={connected} snapshot={snapshot} />
        <RestartSection
          environmentId={environmentId}
          connected={connected}
          snapshot={snapshot}
          stale={stale}
          recovery={recovery}
          relayOnly={baseUrl === null}
        />
        <UpdatesSection snapshot={snapshot} recovery={recovery} />
        {connected && snapshot !== null ? (
          <RecoveryEnrollmentSection
            environmentId={environmentId}
            snapshot={snapshot}
            stale={stale}
            baseUrl={baseUrl}
          />
        ) : null}
        <DiagnosticsSection
          environmentId={environmentId}
          connected={connected}
          restricted={data.restricted}
          events={
            snapshot?.management.lastReport?.recentEvents ?? recovery.status?.recentEvents ?? []
          }
        />
      </ScreenScrollView>
    </SettingsScreen>
  );
}

type Level = "ok" | "degraded" | "down" | "unknown" | "offline";

function StatusHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly phase: EnvironmentConnectionPhase;
  readonly focused: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly snapshotReceivedAt: number | null;
  readonly fallbackReceivedAt: number | null;
  readonly supervisorState: string | null;
  readonly serverVersion: string | null;
}) {
  const gt = useGT();
  const now = useSyncExternalStore(
    props.focused ? secondTick.subscribe : holdTick,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const freshness = ultraFreshness({
    receivedAt: props.snapshotReceivedAt ?? props.fallbackReceivedAt,
    now,
    connected: props.connected,
  });
  const supervisorDown =
    props.supervisorState === "unresponsive" || props.supervisorState === "stopped";
  const level: Level = supervisorDown
    ? "down"
    : props.snapshot !== null
      ? ultraHealthSummary(props.snapshot, freshness).level
      : !props.connected
        ? "offline"
        : props.fallbackReceivedAt !== null
          ? freshness.state === "live"
            ? "ok"
            : "degraded"
          : "unknown";
  const label = {
    ok: gt({ context: "server health" })`Healthy`,
    degraded: gt({ context: "server health" })`Degraded`,
    down: gt({ context: "server health" })`Not responding`,
    unknown: gt({ context: "server health" })`Unknown`,
    offline: gt({ context: "server health" })`Offline`,
  }[level];
  const dot = {
    ok: "bg-adaptive-emerald-600-400",
    degraded: "bg-adaptive-amber-700-400",
    down: "bg-danger-foreground",
    unknown: "bg-icon-subtle",
    offline: "bg-icon-subtle",
  }[level];
  const server = props.snapshot?.server;
  const uptime =
    server && props.snapshot ? formatDuration(props.snapshot.readAt - server.startedAt) : null;
  const lag = server?.eventLoopLagMs ?? null;
  const connection = {
    connected: gt({ context: "connection state" })`Connected`,
    connecting: gt({ context: "connection state" })`Connecting`,
    reconnecting: gt({ context: "connection state" })`Reconnecting`,
    offline: gt({ context: "connection state" })`Offline`,
    available: gt({ context: "connection state" })`Not connected`,
    error: gt({ context: "connection state" })`Connection failed`,
    unsupported: gt({ context: "connection state" })`Unsupported`,
  }[props.phase];
  const heartbeat =
    freshness.ageMs === null
      ? gt`No reading yet`
      : freshness.ageMs < 5_000
        ? gt`Updated just now`
        : gt`Updated ${{ age: formatDuration(freshness.ageMs) }} ago`;
  const unknown = gt({ context: "value the server did not report" })`Not reported`;
  const rows: readonly (readonly [string, string])[] = [
    [gt`Uptime`, uptime ?? unknown],
    [gt`Response time`, lag === null ? unknown : `${Math.round(lag)} ms`],
    [gt`Connection`, connection],
    [gt`Heartbeat`, heartbeat],
    [gt`Version`, server?.version ?? props.serverVersion ?? unknown],
  ];
  return (
    <View
      className={cn(
        "gap-3 rounded-3xl bg-grouped-card p-4",
        freshness.state === "stale" && "opacity-80",
      )}
    >
      <View
        accessible
        accessibilityRole="header"
        accessibilityLabel={gt`Backend service: ${{ status: label }}`}
        className="flex-row items-center justify-between gap-3"
      >
        <Text className="font-t3-bold text-xl text-foreground">{gt`Backend service`}</Text>
        <View className="flex-row items-center gap-2">
          <View className={cn("size-2.5 rounded-full", dot)} />
          <Text className="font-t3-medium text-sm text-foreground">{label}</Text>
        </View>
      </View>
      <View className="gap-1.5">
        {rows.map(([name, value]) => (
          <View key={name} className="flex-row justify-between gap-3">
            <Text className="text-sm text-foreground-muted">{name}</Text>
            <Text selectable numberOfLines={1} className="shrink text-sm text-foreground">
              {value}
            </Text>
          </View>
        ))}
      </View>
      {freshness.state === "stale" ? (
        <Text className="text-sm text-warning-foreground">
          {gt`These readings are out of date. The server hasn't answered recently.`}
        </Text>
      ) : null}
    </View>
  );
}

function HistorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly live: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly fallback: HostResourcesSnapshot | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [range, setRange] = useState<ServerDashboardRange>("1h");
  const windowMs = rangeWindowMs(range);
  const history = useServerHistory(props.environmentId, windowMs, props.live);
  const samples =
    history.state === "ready"
      ? history.value.samples
      : props.fallback !== null
        ? [sampleFromHostResources(props.fallback)]
        : [];
  const end = history.state === "ready" ? history.value.readAt : (samples.at(-1)?.sampledAt ?? 0);
  const hasHistory = history.state === "ready";
  const [picked, setPicked] = useState<number | null>(null);
  const cause = usePressureLabel(props.live ? (props.snapshot?.pressure ?? null) : null, true);
  const visible = samples.filter((s) => s.sampledAt >= end - windowMs && s.sampledAt <= end);
  const selected = visible.find((s) => s.sampledAt === picked) ?? visible.at(-1);
  const since = visible[0]?.sampledAt ?? null;
  const titles: Record<ServerDashboardMetric, string> = {
    cpu: gt`CPU`,
    memory: gt`Memory`,
    swap: gt`Swap`,
    disk: gt`Disk free`,
  };
  const clock = (at: number) =>
    new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const unreported = gt({ context: "metric not reported by the host" })`Not reported`;
  return (
    <SettingsSection title={gt`Machine history`}>
      <View className="gap-3 bg-grouped-card p-3">
        {props.snapshot !== null ? (
          <SegmentedControl
            size="compact"
            variant="card"
            selected={range}
            onSelect={(value) => {
              setPicked(null);
              setRange(value);
            }}
            options={SERVER_DASHBOARD_RANGES.map((entry) => ({
              value: entry.key,
              label: {
                "15m": gt({ context: "time range, 15 minutes" })`15m`,
                "1h": gt({ context: "time range, 1 hour" })`1h`,
                "6h": gt({ context: "time range, 6 hours" })`6h`,
                "24h": gt({ context: "time range, 24 hours" })`24h`,
              }[entry.key],
              accessibilityLabel: {
                "15m": gt`Last 15 minutes`,
                "1h": gt`Last hour`,
                "6h": gt`Last 6 hours`,
                "24h": gt`Last 24 hours`,
              }[entry.key],
            }))}
          />
        ) : null}
        {cause && <Text className="text-sm text-warning-foreground">{cause}</Text>}
        {hasHistory && selected && (
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">{gt`Tap or drag to compare readings`}</Text>
            <View className="flex-row justify-between">
              <Text className="text-xs text-foreground-muted">{clock(end - windowMs)}</Text>
              <Text className="text-xs text-foreground">{clock(selected.sampledAt)}</Text>
              <Text
                accessibilityRole="button"
                onPress={() => setPicked(null)}
                className="text-xs text-foreground"
              >
                {gt`Latest`} · {clock(end)}
              </Text>
            </View>
          </View>
        )}
        {SERVER_DASHBOARD_METRICS.map((metric) => {
          const key = metric === "disk" ? "diskFree" : metric;
          const trace = historyTrace(
            visible,
            key,
            hasHistory ? history.value.sampleIntervalMs : 0,
            end,
            windowMs,
          );
          const format = (v: number) =>
            metric === "disk" || metric === "swap" ? formatBytes(v) : Math.round(v) + "%";
          const value =
            metric === "swap" && !hasHistory && props.snapshot?.swap
              ? props.snapshot.swap.usedBytes
              : selected
                ? sampleValue(selected, key)
                : null;
          const latest = value === null ? unreported : format(value);
          const detail =
            hasHistory && trace.summary
              ? gt`Low ${{ low: format(trace.summary.low) }} · High ${{ high: format(trace.summary.high) }}`
              : null;
          return (
            <ServerHistoryChart
              key={metric}
              label={titles[metric]}
              value={latest}
              detail={detail}
              trace={hasHistory ? trace : null}
              color={METRIC_COLOR[metric]}
              cursor={selected ? (selected.sampledAt - end + windowMs) / windowMs : 1}
              fraction={value === null || !trace.summary ? null : value / trace.max}
              onPick={(fraction) =>
                setPicked(
                  nearestReading(visible, end - windowMs + fraction * windowMs)?.sampledAt ?? null,
                )
              }
              accessibilityLabel={[
                titles[metric],
                latest,
                detail,
                selected ? clock(selected.sampledAt) : null,
              ]
                .filter(Boolean)
                .join(", ")}
            />
          );
        })}
      </View>
      <Text className="px-2 text-xs text-foreground-muted">
        {!hasHistory
          ? props.snapshot === null && props.fallback !== null
            ? gt`This server doesn't keep machine history. Update it to see charts and controls.`
            : props.snapshot === null
              ? gt`No machine readings yet.`
              : gt`Loading history…`
          : since !== null && since > end - windowMs + 2 * history.value.sampleIntervalMs
            ? gt`History starts ${{ time: formatCompactRelativeTime(new Date(since).toISOString(), messages, end) }}, when the server started. Peak of each one-minute sample.`
            : gt`Peak of each one-minute sample.`}
      </Text>
    </SettingsSection>
  );
}

function AutopilotSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canWrite = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "autopilot mode update",
    reportFailure: true,
  });
  const [saving, setSaving] = useState<UltraAutopilotMode | null>(null);
  const autopilot = props.snapshot?.autopilot ?? null;
  const fallbackLoad = props.snapshot === null ? null : props.snapshot.resources.autopilot;
  const mode = autopilot?.mode ?? config?.settings.autopilotMode ?? null;
  const load = autopilot ?? fallbackLoad ?? null;
  const pressure = props.snapshot?.pressure ?? config?.hostPressure ?? null;
  const agents = pressure?.heaviestAgents ?? [];
  const rankedBy = pressure ? hostPressureRanking(pressure) : "memory";
  const labels: Record<UltraAutopilotMode, string> = {
    balanced: gt({ context: "autopilot mode" })`Balanced`,
    performance: gt({ context: "autopilot mode" })`Performance`,
    conservative: gt({ context: "autopilot mode" })`Conservative`,
    off: gt({ context: "autopilot mode" })`Off`,
  };
  const descriptions: Record<UltraAutopilotMode, string> = {
    balanced: gt`Holds new turns when the machine is busy and resumes them as it frees up.`,
    performance: gt`Starts turns sooner and holds them only under heavy load.`,
    conservative: gt`Keeps more headroom and holds new turns earlier.`,
    off: gt`Starts every turn right away.`,
  };
  const choose = async (next: UltraAutopilotMode) => {
    if (!canWrite || !props.connected || saving !== null || next === mode) return;
    setSaving(next);
    await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { autopilotMode: next } },
    });
    setSaving(null);
  };
  return (
    <SettingsSection
      title={gt`Autopilot`}
      footer={
        !props.connected
          ? gt`Connect this environment to change scheduling.`
          : !canWrite
            ? gt`This connection can't change scheduling.`
            : undefined
      }
    >
      {load ? (
        <View className="gap-1 bg-grouped-card p-4">
          <Text className="text-base text-foreground">
            {gt`${{ running: load.running }} active · ${{ parked: load.parked }} parked · room for ${{ capacity: load.capacity }}`}
          </Text>
          {load.critical ? (
            <Text className="text-sm text-danger-foreground">
              {gt`New turns start slowly until the machine recovers.`}
            </Text>
          ) : load.constrained ? (
            <Text className="text-sm text-warning-foreground">
              {gt`Holding new turns while the machine is busy.`}
            </Text>
          ) : null}
        </View>
      ) : (
        <View className="bg-grouped-card p-4">
          <Text className="text-sm text-foreground-muted">
            {gt`This server doesn't report active and parked turns.`}
          </Text>
        </View>
      )}
      {mode === null
        ? null
        : AUTOPILOT_MODES.map((option) => (
            <ListChoiceRow
              key={option}
              label={labels[option]}
              description={descriptions[option]}
              selected={(saving ?? mode) === option}
              disabled={!canWrite || !props.connected || saving !== null}
              onPress={() => void choose(option)}
            />
          ))}
      {agents.length > 0 ? (
        <View className="gap-2 bg-grouped-card p-4">
          <Text className="font-t3-medium text-sm text-foreground">
            {rankedBy === "memory" ? gt`Heaviest threads by memory` : gt`Heaviest threads by CPU`}
          </Text>
          {agents.map((agent) => (
            <AgentUsageRow
              key={`${agent.agent}:${agent.threadId ?? "shared"}:${agent.memoryBytes}`}
              environmentId={props.environmentId}
              agent={agent}
            />
          ))}
          <Text className="text-xs text-foreground-muted">
            {gt`Only threads with a running agent are measured. Per-thread spending isn't reported by this host.`}
          </Text>
        </View>
      ) : null}
    </SettingsSection>
  );
}

function AgentUsageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
}) {
  const gt = useGT();
  const threadId = props.agent.threadId;
  const thread = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(props.environmentId, threadId),
  );
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  const memory = formatBytes(props.agent.memoryBytes);
  const cpu = props.agent.cpuCores === null ? null : hostPressureAgentUsage(gt, props.agent, "cpu");
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
        {name}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {cpu === null ? memory : `${memory} · ${cpu}`}
      </Text>
    </View>
  );
}

type Recovery = ReturnType<typeof useServerRecovery>;

function RestartSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly stale: boolean;
  readonly recovery: Recovery;
  readonly relayOnly: boolean;
}) {
  const gt = useGT();
  const scheduleRestart = useAtomCommand(ultraDashboard.scheduleRestart, {
    label: "server restart",
    reportFailure: true,
  });
  const cancelRestart = useAtomCommand(ultraDashboard.cancelRestart, {
    label: "server restart cancel",
    reportFailure: true,
  });
  const permitted = useAtomValue(
    ultraDashboard.scheduleRestart.permissionAtom(props.environmentId),
  );
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const restart = props.snapshot?.restart ?? null;
  const supervisor = props.recovery.status;
  const viaSupervisor = supervisor !== null;
  // A supervised host restarts only through its supervisor, healthy or not, so the two never race.
  const supervised = viaSupervisor || props.snapshot?.management.supervised === true;
  const hung =
    !props.connected ||
    props.stale ||
    props.snapshot === null ||
    supervisor?.backend.state === "unresponsive" ||
    supervisor?.backend.state === "stopped";
  const rpcUsable =
    !supervised &&
    props.connected &&
    !props.stale &&
    restart !== null &&
    restart.status !== "unavailable" &&
    permitted;
  // Unknown is not zero: a hung server or an old reading can't say what is running.
  const activeRuns = hung ? null : (restart?.activeRuns ?? null);

  const run = async (label: string, action: () => Promise<unknown>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    await action();
    pendingRef.current = false;
    setPending(null);
  };

  const confirmNow = () => {
    Dialog.confirm({
      title: gt`Restart the server now?`,
      message:
        activeRuns === null
          ? gt`Current activity is unknown. Restarting can interrupt running turns and briefly disconnect every device.`
          : activeRuns === 0
            ? gt`No turns are running. Every device will briefly disconnect.`
            : gt`${plural(
                { count: activeRuns },
                {
                  one: part`${{ count: activeRuns }} running turn may be interrupted, and every device will briefly disconnect.`,
                  other: part`${{ count: activeRuns }} running turns may be interrupted, and every device will briefly disconnect.`,
                },
              )}`,
      confirmText: gt`Restart server`,
      cancelText: gt`Cancel`,
      destructive: true,
      onConfirm: () =>
        void run("now", () =>
          viaSupervisor
            ? props.recovery.restart("now")
            : scheduleRestart({
                environmentId: props.environmentId,
                input: { mode: "now", confirmation: "restart-now" },
              }),
        ),
    });
  };

  const waiting =
    (viaSupervisor ? supervisor?.restart.status : restart?.status) === "waiting-for-idle";
  const restarting =
    (viaSupervisor ? supervisor?.restart.status : restart?.status) === "restarting";
  const unavailable = !supervised && restart?.status === "unavailable";
  const status = restarting
    ? gt`Restarting…`
    : waiting
      ? activeRuns !== null && activeRuns > 0
        ? gt`${plural(
            { count: activeRuns },
            {
              one: part`Restart queued. Waiting for ${{ count: activeRuns }} running turn to finish.`,
              other: part`Restart queued. Waiting for ${{ count: activeRuns }} running turns to finish.`,
            },
          )}`
        : gt`Restart queued. Waiting for work to finish.`
      : unavailable
        ? gt`Nothing on this host would start the server again, so restarting from here is off.`
        : viaSupervisor
          ? hung
            ? gt`The server isn't answering. The host's recovery service can restart it.`
            : gt`The host's recovery service restarts this server. Restarting when idle protects running turns.`
          : rpcUsable
            ? gt`Restarting when idle protects running turns.`
            : recoveryHint(gt, { ...props, supervised, hung });
  const canAct = rpcUsable || viaSupervisor;
  return (
    <SettingsSection title={gt`Restart server`}>
      <View className="bg-grouped-card p-4">
        <Text className="text-sm text-foreground-muted">{status}</Text>
        {viaSupervisor && props.recovery.failure !== null ? (
          <Text className="text-sm text-danger-foreground">
            {gt`The recovery service didn't accept the last request.`}
          </Text>
        ) : null}
      </View>
      {canAct && !restarting ? (
        waiting ? (
          <ListActionRow
            icon="xmark.circle"
            label={gt`Cancel restart`}
            loading={pending === "cancel"}
            onPress={() =>
              void run("cancel", () =>
                viaSupervisor
                  ? props.recovery.cancelRestart()
                  : cancelRestart({ environmentId: props.environmentId, input: {} }),
              )
            }
          />
        ) : (
          <>
            {viaSupervisor && supervisor?.backend.state === "unresponsive" ? null : (
              <ListActionRow
                icon="calendar.badge.clock"
                label={gt`Restart when idle`}
                description={gt`Waits until no turns are running.`}
                loading={pending === "idle"}
                onPress={() =>
                  void run("idle", () =>
                    viaSupervisor
                      ? props.recovery.restart("when-idle")
                      : scheduleRestart({
                          environmentId: props.environmentId,
                          input: { mode: "when-idle" },
                        }),
                  )
                }
              />
            )}
            <ListActionRow
              icon="arrow.clockwise"
              tone="danger"
              label={viaSupervisor ? gt`Restart now with recovery service…` : gt`Restart now…`}
              loading={pending === "now"}
              onPress={confirmNow}
            />
          </>
        )
      ) : null}
    </SettingsSection>
  );
}

function recoveryHint(
  gt: ReturnType<typeof useGT>,
  props: {
    readonly connected: boolean;
    readonly relayOnly: boolean;
    readonly recovery: Recovery;
    readonly snapshot: UltraDashboardSnapshot | null;
    readonly supervised: boolean;
    readonly hung: boolean;
  },
) {
  if (!props.supervised && !props.hung) return gt`This connection can't restart the server.`;
  if (props.relayOnly) return gt`Recovery needs a direct or Tailscale connection to this host.`;
  const needsEnrollment = gt`This host restarts through its recovery service. Turn on remote recovery for this device to restart it from here.`;
  switch (props.recovery.failure) {
    case "not-configured":
      return gt`Recovery isn't set up on this host.`;
    case "unauthorized":
    case "forbidden":
      return props.hung
        ? gt`Turn on remote recovery while the server is healthy to restart it from here.`
        : needsEnrollment;
    case "unreachable":
      return gt`The host can't be reached. Check its power and network.`;
    case null:
      if (props.snapshot?.management.callerEnrolled === false && !props.hung) {
        return needsEnrollment;
      }
      return props.connected
        ? gt`Checking the host's recovery service…`
        : gt`Connect this environment to restart its server.`;
    default:
      return gt`The recovery service didn't accept the last request.`;
  }
}

function UpdatesSection(props: {
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly recovery: Recovery;
}) {
  const gt = useGT();
  const supervisor = props.recovery.status?.updates ?? null;
  const updates = supervisor ?? props.snapshot?.updates ?? null;
  if (updates === null) return null;
  const controllable = supervisor !== null;
  const unmanaged = supervisor === null && props.snapshot?.updates.source === "none";
  const paused = updates.paused;
  const current = shortRevision(updates.currentRevision);
  const pendingRev = shortRevision(updates.pendingRevision);
  const previous = shortRevision(updates.previousRevision);
  const blocked = updates.blockedReason;
  const statusText = unmanaged
    ? gt`This host doesn't update itself automatically.`
    : paused === null
      ? gt`Update status is unknown.`
      : paused
        ? gt`Automatic updates are paused.`
        : gt`Automatic updates are on.`;
  const confirmRollback = () => {
    const target = updates.previousRevision;
    if (target === null || previous === null) return;
    Dialog.confirm({
      title: gt`Roll back to ${{ revision: previous }}?`,
      message: gt`The host installs ${{ revision: previous }} once no turns are running, then restarts the server.`,
      confirmText: gt`Roll back`,
      cancelText: gt`Cancel`,
      destructive: true,
      onConfirm: () => void props.recovery.rollback(target),
    });
  };
  return (
    <SettingsSection
      title={gt`Automatic updates`}
      footer={
        unmanaged || controllable
          ? undefined
          : gt`Pausing and rolling back go through the host's recovery service. Turn on remote recovery to use them.`
      }
    >
      <View className="gap-1 bg-grouped-card p-4">
        <Text className="text-base text-foreground">{statusText}</Text>
        {current === null ? null : (
          <Text selectable className="text-sm text-foreground-muted">
            {gt`Running ${{ revision: current }}`}
          </Text>
        )}
        {pendingRev === null ? null : (
          <Text selectable className="text-sm text-foreground-muted">
            {blocked === "compatibility-review"
              ? gt`${{ revision: pendingRev }} is waiting for a compatibility review.`
              : blocked === "failed"
                ? gt`Installing ${{ revision: pendingRev }} failed.`
                : blocked === "hold"
                  ? gt`${{ revision: pendingRev }} is held while updates are paused.`
                  : gt`${{ revision: pendingRev }} installs when the server is idle.`}
          </Text>
        )}
        {props.recovery.failure !== null && controllable ? (
          <Text className="text-sm text-danger-foreground">
            {gt`The recovery service didn't accept the last request.`}
          </Text>
        ) : null}
      </View>
      {controllable && paused !== null ? (
        <ListActionRow
          icon={paused ? "play.fill" : "pause.fill"}
          label={paused ? gt`Resume automatic updates` : gt`Pause automatic updates`}
          loading={props.recovery.pending === "pause" || props.recovery.pending === "resume"}
          onPress={() => void props.recovery.setUpdatesPaused(!paused)}
        />
      ) : null}
      {controllable && previous !== null && updates.rollbackCompatible === true ? (
        <ListActionRow
          icon="arrow.uturn.backward"
          tone="danger"
          label={gt`Roll back to ${{ revision: previous }}…`}
          loading={props.recovery.pending === "rollback"}
          onPress={confirmRollback}
        />
      ) : null}
      {controllable && previous !== null && updates.rollbackCompatible === false ? (
        <View className="bg-grouped-card px-4 pb-4">
          <Text className="text-sm text-foreground-muted">
            {gt`Rolling back to ${{ revision: previous }} isn't possible because its data format differs.`}
          </Text>
        </View>
      ) : null}
    </SettingsSection>
  );
}

function RecoveryEnrollmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UltraDashboardSnapshot;
  readonly stale: boolean;
  readonly baseUrl: string | null;
}) {
  const gt = useGT();
  const management = props.snapshot.management;
  const relayOnly = props.baseUrl === null;
  const direct = props.baseUrl !== null && ultraSupervisorUrl(props.baseUrl, "/status") !== null;
  // Enrolling only helps when this device can reach a supervisor the host has just vouched for.
  const ready = direct && management.supervised && !props.stale;
  const enroll = useAtomCommand(ultraDashboard.enroll, {
    label: "recovery enroll",
    reportFailure: true,
  });
  const revoke = useAtomCommand(ultraDashboard.revokeEnrollment, { label: "recovery revoke" });
  const canEnroll = useAtomValue(ultraDashboard.enroll.permissionAtom(props.environmentId));
  const canRevoke = useAtomValue(
    ultraDashboard.revokeEnrollment.permissionAtom(props.environmentId),
  );
  const canListEnrollments = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const listingDenied = useEnvironmentScopeDenied(props.environmentId, AuthAccessReadScope);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enrollmentsAtom = ultraDashboard.enrollments({
    environmentId: props.environmentId,
    input: {},
  });
  const refreshManagement = () => {
    appAtomRegistry.refresh(
      ultraDashboard.snapshot({ environmentId: props.environmentId, input: {} }),
    );
    appAtomRegistry.refresh(enrollmentsAtom);
  };

  const turnOn = async () => {
    if (pending || !canEnroll || !ready) return;
    setPending(true);
    setError(null);
    const proof = await Effect.runPromiseExit(
      loadManagementProofKey(props.environmentId).pipe(
        Effect.flatMap((key) =>
          createUltraEnrollmentProof({ key, environmentId: props.environmentId }).pipe(
            Effect.map((jwt) => ({ jwt, publicJwk: key.publicJwk })),
          ),
        ),
        Effect.provide(cryptoLayer),
      ),
    );
    if (Exit.isFailure(proof)) {
      setError(gt`This device couldn't create its recovery key.`);
    } else {
      const result = await enroll({
        environmentId: props.environmentId,
        input: {
          // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the host as a device label, not shown in this app
          label: Platform.OS === "ios" ? "Ultra on iOS" : "Ultra on Android",
          publicJwk: proof.value.publicJwk,
          proof: proof.value.jwt,
        },
      });
      if (AsyncResult.isFailure(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(
          cause instanceof Error ? cause.message : gt`Remote recovery couldn't be turned on.`,
        );
      } else {
        refreshManagement();
      }
    }
    setPending(false);
  };

  const revokeAll = async () => {
    setPending(true);
    setError(null);
    const listed = await executeAtomQuery(appAtomRegistry, enrollmentsAtom, { refresh: true });
    // A session can hold several enrollments; leaving any behind keeps recovery on.
    const current =
      listed._tag === "Success"
        ? listed.value.enrollments.filter((enrollment) => enrollment.current)
        : [];
    if (listed._tag !== "Success") {
      setError(gt`Couldn't read this host's enrolled devices.`);
    } else if (current.length === 0) {
      setError(gt`The host has no enrollment for this device.`);
    } else {
      const results = await Promise.all(
        current.map((enrollment) =>
          revoke({
            environmentId: props.environmentId,
            input: { enrollmentId: enrollment.enrollmentId },
          }),
        ),
      );
      if (results.some((result) => !AsyncResult.isSuccess(result))) {
        setError(gt`The host didn't remove every enrollment for this device. Try again.`);
      }
    }
    refreshManagement();
    setPending(false);
  };
  const turnOff = () => {
    if (pending || !canRevoke || !canListEnrollments) return;
    Dialog.confirm({
      title: gt`Turn off remote recovery?`,
      message: gt`This device won't be able to restart the server when it stops responding.`,
      confirmText: gt`Turn off`,
      cancelText: gt`Cancel`,
      destructive: true,
      onConfirm: () => void revokeAll(),
    });
  };

  return (
    <SettingsSection
      title={gt`Remote recovery`}
      footer={
        relayOnly
          ? gt`This device reaches the host only through T3 Connect, which stops when the server hangs. Add a direct or Tailscale route to recover it from here.`
          : management.supervised
            ? undefined
            : gt`The host's recovery service isn't running, so restarts and update controls are limited.`
      }
    >
      <View className="gap-1 bg-grouped-card p-4">
        <Text className="text-base text-foreground">
          {!ready
            ? props.stale
              ? gt`Checking the host's recovery service…`
              : direct
                ? gt`Recovery isn't set up on this host.`
                : gt`Recovery needs a direct or Tailscale connection to this host.`
            : management.callerEnrolled
              ? gt`This device can restart the server even when it stops responding.`
              : gt`Let this device restart the server when it stops responding.`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {gt`${plural(
            { count: management.enrolledDevices },
            {
              "=0": "No devices can recover this host yet.",
              one: part`${{ count: management.enrolledDevices }} device can recover this host.`,
              other: part`${{ count: management.enrolledDevices }} devices can recover this host.`,
            },
          )}`}
        </Text>
        {management.callerEnrolled && canRevoke && listingDenied ? (
          <Text className="text-sm text-foreground-muted">
            {gt`This connection can't list enrolled devices, so it can't turn off remote recovery.`}
          </Text>
        ) : null}
        {error === null ? null : (
          <Text selectable className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
      </View>
      {management.callerEnrolled ? (
        canRevoke && canListEnrollments ? (
          <ListActionRow
            icon="slash.circle"
            tone="danger"
            label={gt`Turn off remote recovery`}
            loading={pending}
            onPress={turnOff}
          />
        ) : null
      ) : canEnroll && ready ? (
        <ListActionRow
          icon="exclamationmark.shield"
          label={gt`Turn on remote recovery`}
          loading={pending}
          onPress={() => void turnOn()}
        />
      ) : null}
    </SettingsSection>
  );
}

function DiagnosticsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly restricted: boolean;
  readonly events: readonly UltraDiagnosticEvent[];
}) {
  const gt = useGT();
  const messages = useMessages();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const now = useSyncExternalStore(holdTick, secondTick.getSnapshot, secondTick.getSnapshot);
  const share = async () => {
    if (pending) return;
    setPending(true);
    setFailed(false);
    const exit = await Effect.runPromiseExit(
      AtomRegistry.getResult(
        appAtomRegistry,
        ultraDashboard.exportDiagnostics({ environmentId: props.environmentId, input: {} }),
      ),
    );
    if (Exit.isSuccess(exit)) {
      const text = redactDiagnostics(JSON.stringify(exit.value, null, 2));
      await Share.share({
        message: text,
        title: diagnosticsFileName(exit.value.generatedAt),
      }).catch(() => undefined);
    } else {
      setFailed(true);
    }
    setPending(false);
  };
  const kindLabel = (kind: string) =>
    ({
      crash: gt({ context: "diagnostic event kind" })`Crash`,
      error: gt({ context: "diagnostic event kind" })`Error`,
      restart: gt({ context: "diagnostic event kind" })`Restart`,
      update: gt({ context: "diagnostic event kind" })`Update`,
      rollback: gt({ context: "diagnostic event kind" })`Rollback`,
    })[kind] ?? gt({ context: "diagnostic event kind" })`Event`;
  const events = [...props.events].sort((left, right) => right.at - left.at).slice(0, 10);
  return (
    <SettingsSection
      title={gt`Diagnostics`}
      footer={gt`Exports leave out thread contents and hide tokens, keys and personal paths.`}
    >
      {events.length === 0 ? (
        <View className="bg-grouped-card p-4">
          <Text className="text-sm text-foreground-muted">
            {gt`No crashes, restarts or updates recorded.`}
          </Text>
        </View>
      ) : (
        <View className="gap-3 bg-grouped-card p-4">
          {events.map((event) => (
            <View key={`${event.at}:${event.kind}:${event.summary}`} className="gap-0.5">
              <View className="flex-row justify-between gap-3">
                <Text className="font-t3-medium text-sm text-foreground">
                  {kindLabel(event.kind)}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {formatCompactRelativeTime(new Date(event.at).toISOString(), messages, now)}
                </Text>
              </View>
              <Text selectable numberOfLines={3} className="text-sm text-foreground-muted">
                {event.summary}
              </Text>
            </View>
          ))}
        </View>
      )}
      {failed ? (
        <View className="bg-grouped-card px-4 pb-4">
          <Text className="text-sm text-danger-foreground">
            {gt`Diagnostics couldn't be exported. Try again.`}
          </Text>
        </View>
      ) : null}
      {props.connected && !props.restricted ? (
        <ListActionRow
          icon="square.and.arrow.up"
          label={gt`Share diagnostics`}
          description={gt`Recent errors, restarts, update state and the last hour of readings.`}
          loading={pending}
          onPress={() => void share()}
        />
      ) : null}
    </SettingsSection>
  );
}
