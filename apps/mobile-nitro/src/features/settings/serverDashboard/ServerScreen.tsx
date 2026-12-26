import { pressureLabel } from "./pressureLabel.ts";
import { Pressable } from "../../../ui/Pressable.tsx";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  nearestReading,
  sampleValue,
  historyTrace,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, part, plural } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { type MessageResolver, useMessages } from "../../../i18n/messages.ts";
import { useSecondClock } from "../../../lib/useSecondClock.ts";
import { layer as cryptoLayer } from "../../../platform/crypto.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import {
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../../state/server.ts";
import { useNowAfter } from "../../../state/threadList.ts";
import { environmentThreadShells } from "../../../state/threads.ts";
import { ultraDashboard } from "../../../state/ultraDashboard.ts";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { SegmentedControl } from "../../../ui/SegmentedControl.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { confirmAlert, shareFile } from "../../../ui/uikit.ts";
import { hostPressureAgentUsage } from "../../home/hostPressureAgentUsage.ts";
import { ActionRow, ChoiceRow, Note, SettingsPage, TextBlock } from "../controls.tsx";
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
} from "./serverDashboard.logic.ts";
import { useIsFocused, useServerDashboardData, useServerHistory } from "./serverDashboardSource.ts";
import { loadManagementProofKey, useServerRecovery } from "./useServerRecovery.ts";

const BAR_COUNT = 30;
const AUTOPILOT_MODES: readonly UltraAutopilotMode[] = [
  "balanced",
  "performance",
  "conservative",
  "off",
];
const METRIC_COLOR: Record<ServerDashboardMetric, string> = {
  cpu: "#3b82f6",
  memory: "#0ea5e9",
  swap: "#8b5cf6",
  disk: "#f59e0b",
};
const GOOD = "#10b981";
const WARN = "#f59e0b";
const NO_THREAD = Atom.make(null).pipe(Atom.withLabel("nitro:server-dashboard:no-thread"));

type Recovery = ReturnType<typeof useServerRecovery>;

/** apps/mobile's SettingsServerRouteScreen: one host's health, history, restart and updates. */
export function ServerScreen() {
  const { environmentId } = useRoute().params as SettingsRoutes["Server"];
  return <ServerPage key={environmentId} environmentId={environmentId} />;
}

function ServerPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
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
      <SettingsPage>
        <Note>{m(msg("This environment is no longer saved on this device."))}</Note>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      <StatusHeader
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
        <Note>
          {m(
            msg(
              "This connection can't read server diagnostics, so only basic machine readings are shown.",
            ),
          )}
        </Note>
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
    </SettingsPage>
  );
}

type Level = "ok" | "degraded" | "down" | "unknown" | "offline";

function StatusHeader(props: {
  readonly connected: boolean;
  readonly phase: EnvironmentConnectionPhase;
  readonly focused: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly snapshotReceivedAt: number | null;
  readonly fallbackReceivedAt: number | null;
  readonly supervisorState: string | null;
  readonly serverVersion: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const now = useSecondClock(props.focused);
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
  const label = m(
    {
      ok: msg({ context: "server health" })`Healthy`,
      degraded: msg({ context: "server health" })`Degraded`,
      down: msg({ context: "server health" })`Not responding`,
      unknown: msg({ context: "server health" })`Unknown`,
      offline: msg({ context: "server health" })`Offline`,
    }[level],
  );
  const dot = {
    ok: GOOD,
    degraded: WARN,
    down: theme.danger,
    unknown: theme.tertiary,
    offline: theme.tertiary,
  }[level];
  const server = props.snapshot?.server;
  const uptime =
    server && props.snapshot ? formatDuration(props.snapshot.readAt - server.startedAt) : null;
  const lag = server?.eventLoopLagMs ?? null;
  const connection = m(
    {
      connected: msg({ context: "connection state" })`Connected`,
      connecting: msg({ context: "connection state" })`Connecting`,
      reconnecting: msg({ context: "connection state" })`Reconnecting`,
      offline: msg({ context: "connection state" })`Offline`,
      available: msg({ context: "connection state" })`Not connected`,
      error: msg({ context: "connection state" })`Connection failed`,
      unsupported: msg({ context: "connection state" })`Unsupported`,
    }[props.phase],
  );
  const heartbeat =
    freshness.ageMs === null
      ? m(msg("No reading yet"))
      : freshness.ageMs < 5_000
        ? m(msg("Updated just now"))
        : m(msg`Updated ${{ age: formatDuration(freshness.ageMs) }} ago`);
  const unknown = m(msg({ context: "value the server did not report" })`Not reported`);
  const rows: readonly (readonly [string, string])[] = [
    [m(msg("Uptime")), uptime ?? unknown],
    [m(msg("Response time")), lag === null ? unknown : `${Math.round(lag)} ms`],
    [m(msg("Connection")), connection],
    [m(msg("Heartbeat")), heartbeat],
    [m(msg("Version")), server?.version ?? props.serverVersion ?? unknown],
  ];
  return (
    <View
      layout={{ gap: 12, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16 }}
      style={{
        background: theme.groupedCard,
        cornerRadius: 24,
        opacity: freshness.state === "stale" ? 0.8 : 1,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
          {m(msg("Backend service"))}
        </Text>
        <View layout={{ width: 10, height: 10 }} style={{ background: dot, cornerRadius: 5 }} />
        <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
          {label}
        </Text>
      </View>
      <View layout={{ gap: 6 }}>
        {rows.map(([name, value]) => (
          <View key={name} layout={{ flexDirection: "row", gap: 12 }}>
            <Text fontSize={15} color={theme.secondary} layout={{ flex: 1 }}>
              {name}
            </Text>
            <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
              {value}
            </Text>
          </View>
        ))}
      </View>
      {freshness.state === "stale" ? (
        <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
          {m(msg("These readings are out of date. The server hasn't answered recently."))}
        </Text>
      ) : null}
    </View>
  );
}

function HistoryTile(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
  readonly bars: readonly (number | null)[];
  readonly selected: number;
  readonly onPick: (slot: number) => void;
  readonly color: string;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        gap: 4,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 12,
        paddingBottom: 12,
      }}
      style={{ background: theme.subtle, cornerRadius: 16 }}
    >
      <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
        {props.label}
      </Text>
      <Text fontSize={20} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
        {props.value}
      </Text>
      {props.bars.length > 0 && (
        <View layout={{ height: 48, flexDirection: "row" }}>
          {props.bars.map((bar, slot) => (
            <Pressable
              // oxlint-disable-next-line react/no-array-index-key -- fixed time slots
              key={slot}
              onPress={() => props.onPick(slot)}
              layout={{ flex: 1, height: 48, justifyContent: "flex-end", paddingRight: 1 }}
              style={{ background: props.selected === slot ? theme.secondary : "transparent" }}
            >
              <View
                layout={{ height: bar === null ? 0 : Math.max(2, Math.round(bar * 48)) }}
                style={{ background: props.color, cornerRadius: 2 }}
              />
            </Pressable>
          ))}
        </View>
      )}
      {props.detail === null ? null : (
        <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
          {props.detail}
        </Text>
      )}
    </View>
  );
}

function HistorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly live: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly fallback: HostResourcesSnapshot | null;
}) {
  const m = useMessages();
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
  const titles: Record<ServerDashboardMetric, string> = {
    cpu: m(msg("CPU")),
    memory: m(msg("Memory")),
    swap: m(msg("Swap")),
    disk: m(msg("Disk free")),
  };
  const [picked, setPicked] = useState<number | null>(null);
  const theme = useTheme();
  const cause = props.live ? pressureLabel(m, props.snapshot?.pressure, true) : null;
  const start = end - windowMs;
  const visible = samples.filter((s) => s.sampledAt >= start && s.sampledAt <= end);
  const selected = visible.find((s) => s.sampledAt === picked) ?? visible.at(-1);
  const since = visible[0]?.sampledAt ?? null;
  const slot = (at: number) =>
    Math.min(BAR_COUNT - 1, Math.floor(((at - start) * BAR_COUNT) / windowMs));
  const clock = (at: number) =>
    new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const unreported = m(msg({ context: "metric not reported by the host" })`Not reported`);
  const footer = !hasHistory
    ? props.snapshot === null && props.fallback !== null
      ? m(msg("This server doesn't keep machine history. Update it to see charts and controls."))
      : props.snapshot === null
        ? m(msg("No machine readings yet."))
        : m(msg("Loading history…"))
    : since !== null && since > end - windowMs + 2 * history.value.sampleIntervalMs
      ? m(
          msg`History starts ${{ time: formatCompactRelativeTime(new Date(since).toISOString(), m, end) }}, when the server started. Peak of each one-minute sample.`,
        )
      : m(msg("Peak of each one-minute sample."));
  return (
    <GroupedSection title={m(msg("Machine history"))} footer={footer}>
      <View
        layout={{ gap: 12, paddingLeft: 12, paddingRight: 12, paddingTop: 12, paddingBottom: 12 }}
      >
        {props.snapshot !== null ? (
          <SegmentedControl
            compact
            selected={range}
            onSelect={(value) => {
              setPicked(null);
              setRange(value);
            }}
            options={SERVER_DASHBOARD_RANGES.map((entry) => ({
              value: entry.key,
              label: m(
                {
                  "15m": msg({ context: "time range, 15 minutes" })`15m`,
                  "1h": msg({ context: "time range, 1 hour" })`1h`,
                  "6h": msg({ context: "time range, 6 hours" })`6h`,
                  "24h": msg({ context: "time range, 24 hours" })`24h`,
                }[entry.key],
              ),
            }))}
          />
        ) : null}
        {cause && (
          <Text fontSize={14} color={theme.warningForeground}>
            {cause}
          </Text>
        )}
        {hasHistory && selected && (
          <Pressable onPress={() => setPicked(null)}>
            <Text fontSize={13} color={theme.secondary}>
              {clock(start)} · {clock(selected.sampledAt)} · {m(msg("Latest"))} {clock(end)}
            </Text>
          </Pressable>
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
          const bars = Array<number | null>(hasHistory ? BAR_COUNT : 0).fill(null);
          if (hasHistory && trace.summary)
            for (const reading of visible) {
              const v = sampleValue(reading, key);
              const i = slot(reading.sampledAt);
              if (v !== null) bars[i] = Math.max(bars[i] ?? 0, v / trace.max);
            }
          return (
            <HistoryTile
              key={metric}
              label={titles[metric]}
              value={value === null ? unreported : format(value)}
              detail={
                hasHistory && trace.summary
                  ? m(
                      msg`Low ${{ low: format(trace.summary.low) }} · High ${{ high: format(trace.summary.high) }}`,
                    )
                  : null
              }
              bars={bars}
              color={METRIC_COLOR[metric]}
              selected={selected ? slot(selected.sampledAt) : -1}
              onPick={(i) =>
                setPicked(
                  nearestReading(visible, start + ((i + 0.5) * windowMs) / BAR_COUNT)?.sampledAt ??
                    null,
                )
              }
            />
          );
        })}
      </View>
    </GroupedSection>
  );
}

function AutopilotSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canWrite = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const [saving, setSaving] = useState<UltraAutopilotMode | null>(null);
  const autopilot = props.snapshot?.autopilot ?? null;
  const mode = autopilot?.mode ?? config?.settings.autopilotMode ?? null;
  const load = autopilot ?? props.snapshot?.resources.autopilot ?? null;
  const pressure = props.snapshot?.pressure ?? config?.hostPressure ?? null;
  const agents = pressure?.heaviestAgents ?? [];
  const rankedBy = pressure ? hostPressureRanking(pressure) : "memory";
  const labels: Record<UltraAutopilotMode, string> = {
    balanced: m(msg({ context: "autopilot mode" })`Balanced`),
    performance: m(msg({ context: "autopilot mode" })`Performance`),
    conservative: m(msg({ context: "autopilot mode" })`Conservative`),
    off: m(msg({ context: "autopilot mode" })`Off`),
  };
  const descriptions: Record<UltraAutopilotMode, string> = {
    balanced: m(msg("Holds new turns when the machine is busy and resumes them as it frees up.")),
    performance: m(msg("Starts turns sooner and holds them only under heavy load.")),
    conservative: m(msg("Keeps more headroom and holds new turns earlier.")),
    off: m(msg("Starts every turn right away.")),
  };
  const choose = async (next: UltraAutopilotMode) => {
    if (!canWrite || !props.connected || saving !== null || next === mode) return;
    setSaving(next);
    await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: props.environmentId,
      input: { patch: { autopilotMode: next } },
    });
    setSaving(null);
  };
  const footer = !props.connected
    ? m(msg("Connect this environment to change scheduling."))
    : !canWrite
      ? m(msg("This connection can't change scheduling."))
      : undefined;
  return (
    <GroupedSection title={m(msg("Autopilot"))} {...(footer === undefined ? {} : { footer })}>
      {load ? (
        <TextBlock
          title={m(
            msg`${{ running: load.running }} active · ${{ parked: load.parked }} parked · room for ${{ capacity: load.capacity }}`,
          )}
          lines={[
            load.critical
              ? m(msg("New turns start slowly until the machine recovers."))
              : load.constrained
                ? m(msg("Holding new turns while the machine is busy."))
                : null,
          ]}
          {...(load.critical ? { tone: "danger" as const } : {})}
        />
      ) : (
        <TextBlock lines={[m(msg("This server doesn't report active and parked turns."))]} />
      )}
      {mode === null
        ? null
        : AUTOPILOT_MODES.map((option) => (
            <ChoiceRow
              key={option}
              title={labels[option]}
              description={descriptions[option]}
              selected={(saving ?? mode) === option}
              disabled={!canWrite || !props.connected || saving !== null}
              onPress={() => void choose(option)}
            />
          ))}
      {agents.length > 0 ? (
        <View
          layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}
        >
          <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
            {rankedBy === "memory"
              ? m(msg("Heaviest threads by memory"))
              : m(msg("Heaviest threads by CPU"))}
          </Text>
          {agents.map((agent) => (
            <AgentUsageRow
              key={`${agent.agent}:${agent.threadId ?? "shared"}:${agent.memoryBytes}`}
              environmentId={props.environmentId}
              agent={agent}
            />
          ))}
          <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
            {m(
              msg(
                "Only threads with a running agent are measured. Per-thread spending isn't reported by this host.",
              ),
            )}
          </Text>
        </View>
      ) : null}
    </GroupedSection>
  );
}

function AgentUsageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
}) {
  const theme = useTheme();
  const m = useMessages();
  const threadId = props.agent.threadId;
  const thread = useAtomValue(
    threadId === null
      ? NO_THREAD
      : environmentThreadShells.quietThreadShellAtom(scopeThreadRef(props.environmentId, threadId)),
  );
  const name =
    thread?.title ??
    (threadId === null ? m(msg`${{ agent: props.agent.agent }} (shared)`) : props.agent.agent);
  const memory = formatBytes(props.agent.memoryBytes);
  const cpu = props.agent.cpuCores === null ? null : hostPressureAgentUsage(m, props.agent, "cpu");
  return (
    <View layout={{ flexDirection: "row", gap: 12 }}>
      <Text fontSize={15} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
        {name}
      </Text>
      <Text fontSize={15} color={theme.secondary}>
        {cpu === null ? memory : `${memory} · ${cpu}`}
      </Text>
    </View>
  );
}

function RestartSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly stale: boolean;
  readonly recovery: Recovery;
  readonly relayOnly: boolean;
}) {
  const m = useMessages();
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
  const schedule = (mode: "when-idle" | "now") =>
    viaSupervisor
      ? props.recovery.restart(mode)
      : runAtomCommand(appAtomRegistry, ultraDashboard.scheduleRestart, {
          environmentId: props.environmentId,
          input: mode === "now" ? { mode, confirmation: "restart-now" } : { mode },
        });

  const confirmNow = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Restart the server now?")),
      message:
        activeRuns === null
          ? m(
              msg(
                "Current activity is unknown. Restarting can interrupt running turns and briefly disconnect every device.",
              ),
            )
          : activeRuns === 0
            ? m(msg("No turns are running. Every device will briefly disconnect."))
            : m(
                msg`${plural(
                  { count: activeRuns },
                  {
                    one: part`${{ count: activeRuns }} running turn may be interrupted, and every device will briefly disconnect.`,
                    other: part`${{ count: activeRuns }} running turns may be interrupted, and every device will briefly disconnect.`,
                  },
                )}`,
              ),
      confirmTitle: m(msg("Restart server")),
      destructive: true,
    });
    if (confirmed) await run("now", () => schedule("now"));
  };

  const state = viaSupervisor ? supervisor?.restart.status : restart?.status;
  const waiting = state === "waiting-for-idle";
  const restarting = state === "restarting";
  const unavailable = !supervised && restart?.status === "unavailable";
  const status = restarting
    ? m(msg("Restarting…"))
    : waiting
      ? activeRuns !== null && activeRuns > 0
        ? m(
            msg`${plural(
              { count: activeRuns },
              {
                one: part`Restart queued. Waiting for ${{ count: activeRuns }} running turn to finish.`,
                other: part`Restart queued. Waiting for ${{ count: activeRuns }} running turns to finish.`,
              },
            )}`,
          )
        : m(msg("Restart queued. Waiting for work to finish."))
      : unavailable
        ? m(
            msg(
              "Nothing on this host would start the server again, so restarting from here is off.",
            ),
          )
        : viaSupervisor
          ? hung
            ? m(msg("The server isn't answering. The host's recovery service can restart it."))
            : m(
                msg(
                  "The host's recovery service restarts this server. Restarting when idle protects running turns.",
                ),
              )
          : rpcUsable
            ? m(msg("Restarting when idle protects running turns."))
            : recoveryHint(m, { ...props, supervised, hung });
  const canAct = rpcUsable || viaSupervisor;
  return (
    <GroupedSection title={m(msg("Restart server"))}>
      <TextBlock
        lines={
          viaSupervisor && props.recovery.failure !== null
            ? [status, m(msg("The recovery service didn't accept the last request."))]
            : [status]
        }
      />
      {canAct && !restarting ? (
        waiting ? (
          <ActionRow
            icon="xmark.circle"
            title={m(msg("Cancel restart"))}
            busy={pending === "cancel"}
            onPress={() =>
              void run("cancel", () =>
                viaSupervisor
                  ? props.recovery.cancelRestart()
                  : runAtomCommand(appAtomRegistry, ultraDashboard.cancelRestart, {
                      environmentId: props.environmentId,
                      input: {},
                    }),
              )
            }
          />
        ) : (
          <>
            {viaSupervisor && supervisor?.backend.state === "unresponsive" ? null : (
              <ActionRow
                icon="calendar.badge.clock"
                title={m(msg("Restart when idle"))}
                busy={pending === "idle"}
                onPress={() => void run("idle", () => schedule("when-idle"))}
              />
            )}
            <ActionRow
              icon="arrow.clockwise"
              title={
                viaSupervisor
                  ? m(msg("Restart now with recovery service…"))
                  : m(msg("Restart now…"))
              }
              busy={pending === "now"}
              onPress={() => void confirmNow()}
            />
          </>
        )
      ) : null}
    </GroupedSection>
  );
}

function recoveryHint(
  m: MessageResolver,
  props: {
    readonly connected: boolean;
    readonly relayOnly: boolean;
    readonly recovery: Recovery;
    readonly snapshot: UltraDashboardSnapshot | null;
    readonly supervised: boolean;
    readonly hung: boolean;
  },
) {
  if (!props.supervised && !props.hung) return m(msg("This connection can't restart the server."));
  if (props.relayOnly)
    return m(msg("Recovery needs a direct or Tailscale connection to this host."));
  const needsEnrollment = m(
    msg(
      "This host restarts through its recovery service. Turn on remote recovery for this device to restart it from here.",
    ),
  );
  switch (props.recovery.failure) {
    case "not-configured":
      return m(msg("Recovery isn't set up on this host."));
    case "unauthorized":
    case "forbidden":
      return props.hung
        ? m(msg("Turn on remote recovery while the server is healthy to restart it from here."))
        : needsEnrollment;
    case "unreachable":
      return m(msg("The host can't be reached. Check its power and network."));
    case null:
      if (props.snapshot?.management.callerEnrolled === false && !props.hung) {
        return needsEnrollment;
      }
      return props.connected
        ? m(msg("Checking the host's recovery service…"))
        : m(msg("Connect this environment to restart its server."));
    default:
      return m(msg("The recovery service didn't accept the last request."));
  }
}

function UpdatesSection(props: {
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly recovery: Recovery;
}) {
  const m = useMessages();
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
    ? m(msg("This host doesn't update itself automatically."))
    : paused === null
      ? m(msg("Update status is unknown."))
      : paused
        ? m(msg("Automatic updates are paused."))
        : m(msg("Automatic updates are on."));
  const pendingText =
    pendingRev === null
      ? null
      : blocked === "compatibility-review"
        ? m(msg`${{ revision: pendingRev }} is waiting for a compatibility review.`)
        : blocked === "failed"
          ? m(msg`Installing ${{ revision: pendingRev }} failed.`)
          : blocked === "hold"
            ? m(msg`${{ revision: pendingRev }} is held while updates are paused.`)
            : m(msg`${{ revision: pendingRev }} installs when the server is idle.`);
  const confirmRollback = async () => {
    const target = updates.previousRevision;
    if (target === null || previous === null) return;
    const confirmed = await confirmAlert({
      title: m(msg`Roll back to ${{ revision: previous }}?`),
      message: m(
        msg`The host installs ${{ revision: previous }} once no turns are running, then restarts the server.`,
      ),
      confirmTitle: m(msg("Roll back")),
      destructive: true,
    });
    if (confirmed) await props.recovery.rollback(target);
  };
  const footer =
    unmanaged || controllable
      ? undefined
      : m(
          msg(
            "Pausing and rolling back go through the host's recovery service. Turn on remote recovery to use them.",
          ),
        );
  return (
    <GroupedSection
      title={m(msg("Automatic updates"))}
      {...(footer === undefined ? {} : { footer })}
    >
      <TextBlock
        title={statusText}
        lines={[
          current === null ? null : m(msg`Running ${{ revision: current }}`),
          pendingText,
          props.recovery.failure !== null && controllable
            ? m(msg("The recovery service didn't accept the last request."))
            : null,
          controllable && previous !== null && updates.rollbackCompatible === false
            ? m(
                msg`Rolling back to ${{ revision: previous }} isn't possible because its data format differs.`,
              )
            : null,
        ]}
      />
      {controllable && paused !== null ? (
        <ActionRow
          icon={paused ? "play" : "pause"}
          title={paused ? m(msg("Resume automatic updates")) : m(msg("Pause automatic updates"))}
          busy={props.recovery.pending === "pause" || props.recovery.pending === "resume"}
          onPress={() => void props.recovery.setUpdatesPaused(!paused)}
        />
      ) : null}
      {controllable && previous !== null && updates.rollbackCompatible === true ? (
        <ActionRow
          icon="arrow.uturn.backward"
          title={m(msg`Roll back to ${{ revision: previous }}…`)}
          busy={props.recovery.pending === "rollback"}
          onPress={() => void confirmRollback()}
        />
      ) : null}
    </GroupedSection>
  );
}

function RecoveryEnrollmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UltraDashboardSnapshot;
  readonly stale: boolean;
  readonly baseUrl: string | null;
}) {
  const m = useMessages();
  const management = props.snapshot.management;
  const relayOnly = props.baseUrl === null;
  const direct = props.baseUrl !== null && ultraSupervisorUrl(props.baseUrl, "/status") !== null;
  // Enrolling only helps when this device can reach a supervisor the host has just vouched for.
  const ready = direct && management.supervised && !props.stale;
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
      setError(m(msg("This device couldn't create its recovery key.")));
    } else {
      const result = await runAtomCommand(appAtomRegistry, ultraDashboard.enroll, {
        environmentId: props.environmentId,
        input: {
          // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the host as a device label, not shown in this app
          label: Platform.OS === "ios" ? "Ultra on iOS" : "Ultra on Android",
          publicJwk: proof.value.publicJwk,
          proof: proof.value.jwt,
        },
      });
      if (AsyncResult.isFailure(result)) {
        setError(m(msg("Remote recovery couldn't be turned on.")));
      } else {
        refreshManagement();
      }
    }
    setPending(false);
  };

  const turnOff = async () => {
    if (pending || !canRevoke || !canListEnrollments) return;
    const confirmed = await confirmAlert({
      title: m(msg("Turn off remote recovery?")),
      message: m(msg("This device won't be able to restart the server when it stops responding.")),
      confirmTitle: m(msg("Turn off")),
      destructive: true,
    });
    if (!confirmed) return;
    setPending(true);
    setError(null);
    const listed = await executeAtomQuery(appAtomRegistry, enrollmentsAtom, { refresh: true });
    // A session can hold several enrollments; leaving any behind keeps recovery on.
    const current =
      listed._tag === "Success"
        ? listed.value.enrollments.filter((enrollment) => enrollment.current)
        : [];
    if (listed._tag !== "Success") {
      setError(m(msg("Couldn't read this host's enrolled devices.")));
    } else if (current.length === 0) {
      setError(m(msg("The host has no enrollment for this device.")));
    } else {
      const results = await Promise.all(
        current.map((enrollment) =>
          runAtomCommand(appAtomRegistry, ultraDashboard.revokeEnrollment, {
            environmentId: props.environmentId,
            input: { enrollmentId: enrollment.enrollmentId },
          }),
        ),
      );
      if (results.some((result) => !AsyncResult.isSuccess(result))) {
        setError(m(msg("The host didn't remove every enrollment for this device. Try again.")));
      }
    }
    refreshManagement();
    setPending(false);
  };
  const footer = relayOnly
    ? m(
        msg(
          "This device reaches the host only through T3 Connect, which stops when the server hangs. Add a direct or Tailscale route to recover it from here.",
        ),
      )
    : management.supervised
      ? undefined
      : m(
          msg(
            "The host's recovery service isn't running, so restarts and update controls are limited.",
          ),
        );
  return (
    <GroupedSection title={m(msg("Remote recovery"))} {...(footer === undefined ? {} : { footer })}>
      <TextBlock
        title={
          !ready
            ? props.stale
              ? m(msg("Checking the host's recovery service…"))
              : direct
                ? m(msg("Recovery isn't set up on this host."))
                : m(msg("Recovery needs a direct or Tailscale connection to this host."))
            : management.callerEnrolled
              ? m(msg("This device can restart the server even when it stops responding."))
              : m(msg("Let this device restart the server when it stops responding."))
        }
        lines={[
          m(
            msg`${plural(
              { count: management.enrolledDevices },
              {
                "=0": "No devices can recover this host yet.",
                one: part`${{ count: management.enrolledDevices }} device can recover this host.`,
                other: part`${{ count: management.enrolledDevices }} devices can recover this host.`,
              },
            )}`,
          ),
        ]}
      />
      {management.callerEnrolled && canRevoke && listingDenied ? (
        <TextBlock
          lines={[
            m(
              msg(
                "This connection can't list enrolled devices, so it can't turn off remote recovery.",
              ),
            ),
          ]}
        />
      ) : null}
      {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
      {management.callerEnrolled ? (
        canRevoke && canListEnrollments ? (
          <ActionRow
            icon="slash.circle"
            title={m(msg("Turn off remote recovery"))}
            busy={pending}
            onPress={() => void turnOff()}
          />
        ) : null
      ) : canEnroll && ready ? (
        <ActionRow
          icon="exclamationmark.shield"
          title={m(msg("Turn on remote recovery"))}
          busy={pending}
          onPress={() => void turnOn()}
        />
      ) : null}
    </GroupedSection>
  );
}

function DiagnosticsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly restricted: boolean;
  readonly events: readonly UltraDiagnosticEvent[];
}) {
  const theme = useTheme();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const now = useNowAfter(null);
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
      await shareFile(new TextEncoder().encode(text), diagnosticsFileName(exit.value.generatedAt));
    } else {
      setFailed(true);
    }
    setPending(false);
  };
  const kindLabel = (kind: string) =>
    m(
      {
        crash: msg({ context: "diagnostic event kind" })`Crash`,
        error: msg({ context: "diagnostic event kind" })`Error`,
        restart: msg({ context: "diagnostic event kind" })`Restart`,
        update: msg({ context: "diagnostic event kind" })`Update`,
        rollback: msg({ context: "diagnostic event kind" })`Rollback`,
      }[kind] ?? msg({ context: "diagnostic event kind" })`Event`,
    );
  const events = [...props.events].sort((left, right) => right.at - left.at).slice(0, 10);
  return (
    <GroupedSection
      title={m(msg("Diagnostics"))}
      footer={m(msg("Exports leave out thread contents and hide tokens, keys and personal paths."))}
    >
      {events.length === 0 ? (
        <TextBlock lines={[m(msg("No crashes, restarts or updates recorded."))]} />
      ) : (
        <View
          layout={{
            gap: 12,
            paddingLeft: 18,
            paddingRight: 18,
            paddingTop: 14,
            paddingBottom: 14,
          }}
        >
          {events.map((event) => (
            <View key={`${event.at}:${event.kind}:${event.summary}`} layout={{ gap: 2 }}>
              <View layout={{ flexDirection: "row", gap: 12 }}>
                <Text
                  fontSize={15}
                  fontWeight="semibold"
                  color={theme.foreground}
                  layout={{ flex: 1 }}
                >
                  {kindLabel(event.kind)}
                </Text>
                <Text fontSize={13} color={theme.secondary}>
                  {formatCompactRelativeTime(new Date(event.at).toISOString(), m, now)}
                </Text>
              </View>
              <Text fontSize={14} color={theme.secondary} numberOfLines={3}>
                {event.summary}
              </Text>
            </View>
          ))}
        </View>
      )}
      {failed ? (
        <TextBlock lines={[m(msg("Diagnostics couldn't be exported. Try again."))]} tone="danger" />
      ) : null}
      {props.connected && !props.restricted ? (
        <ActionRow
          icon="square.and.arrow.up"
          title={m(msg("Share diagnostics"))}
          busy={pending}
          onPress={() => void share()}
        />
      ) : null}
    </GroupedSection>
  );
}
