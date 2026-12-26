import { PressureDetails } from "./PressureDetails";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { useSearch } from "@tanstack/react-router";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  ULTRA_RESTART_NOW_CONFIRMATION,
  type UltraDashboardSnapshot,
  type UltraAutopilotMode,
  type UltraDiagnosticEvent,
  type UltraSupervisorStatus,
} from "@t3tools/contracts/ultraServerDashboard";
import { DownloadIcon } from "lucide-react";
import { T, useGT, plural, part } from "gt-react";
import { useContext, useState } from "react";

import { useNowSecond } from "~/hooks/useNowSecond";
import { useClientSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { formatBytes } from "~/lib/formatBytes";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { ultraDashboard } from "~/state/ultraDashboard";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Spinner } from "../../ui/spinner";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { EnvironmentTransportLabel } from "../EnvironmentRow";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settingsLayout";
import { settingsScopeEnvironmentLabel } from "../settingsScopeAxis";
import {
  dashboardUnsupported,
  diagnosticsFileName,
  pressureLevel,
  readingFreshness,
  resolveReading,
  resolveRestartRoute,
  resolveServerHealth,
  type ServerHealth,
} from "./serverDashboard.logic";
import {
  SERVER_DASHBOARD_RANGES,
  type ServerDashboardRange,
  supervisorStatusAtom,
  useServerDashboard,
  useServerResourceHistory,
  useSupervisorStatus,
} from "./serverDashboardSource";
import {
  canReachSupervisor,
  enrollmentRequest,
  supervisor,
  type SupervisorOutcome,
} from "./supervisorRecovery";
import {
  formatPercent,
  MetricTile,
  ServerHistoryCharts,
  UnknownValue,
  useMetricTitle,
} from "./ServerHistoryCharts";
import { ServerHealthBadge, useDurationLabel } from "./ServerHealthBadge";

/** Settings → Environments → Server: one machine's health, load and maintenance. */
export function ServerSettingsPanel() {
  const gt = useGT();
  const linked = useSearch({
    strict: false,
    select: (search) =>
      typeof search.machine === "string" ? EnvironmentId.make(search.machine) : null,
  });
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const candidates = environments.filter(
    (environment) =>
      environment.environmentId === primaryEnvironmentId ||
      environment.environmentId === linked ||
      environment.entry.enabled,
  );
  const [selected, setSelected] = useState(linked);
  const environment =
    candidates.find((candidate) => candidate.environmentId === selected) ??
    candidates.find((candidate) => candidate.environmentId === primaryEnvironmentId) ??
    candidates[0] ??
    null;

  return (
    <SettingsPageContainer>
      {candidates.length > 1 && environment ? (
        <div className="flex min-w-0 items-center gap-1.5 px-3 text-sm text-muted-foreground sm:px-4">
          <span className="shrink-0">
            <T>Server on</T>
          </span>
          <Select
            value={environment.environmentId}
            onValueChange={(next) => {
              if (next !== null) setSelected(next);
            }}
          >
            <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
              <SelectValue>
                {(value: EnvironmentId) => {
                  const match = candidates.find((candidate) => candidate.environmentId === value);
                  return match ? settingsScopeEnvironmentLabel(match, candidates) : null;
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {candidates.map((candidate) => (
                <SelectItem
                  hideIndicator
                  key={candidate.environmentId}
                  value={candidate.environmentId}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={resolveEnvironmentMachineKind(candidate.serverConfig)}
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 truncate">
                      {settingsScopeEnvironmentLabel(candidate, candidates)}
                    </span>
                    {candidate.connection.phase !== "connected" ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        <T>Offline</T>
                      </span>
                    ) : null}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      {environment ? (
        <ServerDashboard key={environment.environmentId} environment={environment} />
      ) : (
        <SettingsSection id="server" title={gt`Server`}>
          <SettingsRow
            title={gt`No environment selected`}
            description={gt`Connect an environment to see its server.`}
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function ServerDashboard({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const now = useNowSecond();
  const duration = useDurationLabel();
  const environmentId = environment.environmentId;
  const connected = environment.connection.phase === "connected";
  const data = useServerDashboard(environmentId, connected);
  const snapshot = data.snapshot.state === "ready" ? data.snapshot.value : null;
  const reading = resolveReading({ snapshot: data.snapshot, fallback: data.fallbackResources });
  const { resources, receivedAt } = reading;
  const freshness = readingFreshness({ receivedAt, now, polling: data.polling });
  const reachable = canReachSupervisor(environmentId);
  // A server that never answered its first snapshot may be hung; ask its supervisor right away.
  const silent =
    !connected || reading.firstLoadFailed || (reading.state === "failed" && freshness !== "live");
  const supervised = snapshot?.management.supervised ?? null;
  const callerEnrolled = snapshot?.management.callerEnrolled ?? null;
  // Enrolled devices read a supervised host's supervisor even while healthy: it owns restarts.
  const liveSupervisor = useSupervisorStatus(
    environmentId,
    reachable &&
      (silent ||
        (supervised === true && callerEnrolled === true) ||
        snapshot?.management.lastReport?.backend.state === "unresponsive"),
  );
  const supervisorReport =
    (liveSupervisor?.ok ? liveSupervisor.value : null) ?? snapshot?.management.lastReport ?? null;
  const health = resolveServerHealth({
    enabled:
      environment.entry.enabled || environment.entry.target._tag === "PrimaryConnectionTarget",
    phase: environment.connection.phase,
    freshness,
    reading: reading.state,
    pressure: pressureLevel(snapshot?.pressure ?? data.configPressure, resources),
    supervisorBackendState: supervisorReport?.backend.state ?? null,
    eventLoopLagMs: snapshot?.server.eventLoopLagMs ?? null,
  });
  const unsupported = dashboardUnsupported({
    access: data.access,
    snapshot: data.snapshot,
    fallback: data.fallbackResources,
  });
  const serverVersion =
    snapshot?.server.version ?? environment.serverConfig?.environment.serverVersion ?? null;
  // Kept readings are shown but never acted on: actions need a current answer.
  const stale = freshness !== "live" || !connected;
  const hung = health === "unresponsive" || health === "offline" || silent;

  return (
    <>
      <SettingsSection
        id="server"
        title={environment.label}
        icon={
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            className="size-4"
          />
        }
        headerAction={<ServerHealthBadge health={health} />}
      >
        <div className="grid grid-cols-2 gap-2.5 px-3 py-3 sm:grid-cols-4 sm:px-4">
          <MetricTile
            title={gt`Uptime`}
            value={
              snapshot ? duration(snapshot.readAt - snapshot.server.startedAt) : <UnknownValue />
            }
            muted={stale}
          />
          <MetricTile
            title={gt`Response`}
            value={
              supervisorReport?.backend.probeLatencyMs != null ? (
                gt`${{ ms: supervisorReport.backend.probeLatencyMs }} ms`
              ) : snapshot?.server.eventLoopLagMs != null ? (
                gt`${{ ms: Math.round(snapshot.server.eventLoopLagMs) }} ms lag`
              ) : (
                <UnknownValue />
              )
            }
            muted={stale}
          />
          <MetricTile
            title={gt`Last heartbeat`}
            value={
              receivedAt === null ? (
                <UnknownValue />
              ) : (
                gt`${{ age: duration(now - receivedAt) }} ago`
              )
            }
          />
          <MetricTile
            title={gt`Version`}
            value={serverVersion ?? <UnknownValue />}
            muted={!connected}
          />
        </div>
        <SettingsRow
          title={gt`Connection`}
          description={<EnvironmentTransportLabel environment={environment} />}
          status={<ConnectionPhaseLabel phase={environment.connection.phase} />}
        />
        {connected && (snapshot?.pressure ?? data.configPressure) && (
          <div className="px-4 empty:hidden pb-3">
            <PressureDetails
              detail
              pressure={snapshot?.pressure ?? data.configPressure ?? null}
              level={pressureLevel(snapshot?.pressure ?? data.configPressure, resources)}
            />
          </div>
        )}
        <DashboardNotice
          health={health}
          access={data.access}
          unsupported={unsupported}
          stale={freshness === "stale" && connected}
          supervised={liveSupervisor?.ok === true || (snapshot?.management.supervised ?? false)}
        />
      </SettingsSection>

      <MachineHistorySection
        environmentId={environmentId}
        snapshot={snapshot}
        resources={resources}
        muted={stale}
      />
      <AutopilotSection
        environmentId={environmentId}
        snapshot={snapshot}
        resources={resources}
        configuredMode={environment.serverConfig?.settings.autopilotMode ?? null}
        connected={connected}
        muted={stale}
      />
      {snapshot || liveSupervisor !== null || hung ? (
        <RestartSection
          environment={environment}
          snapshot={snapshot}
          liveSupervisor={liveSupervisor}
          hung={hung}
          reachable={reachable}
          stale={stale}
        />
      ) : null}
      {snapshot || liveSupervisor?.ok ? (
        <UpdatesSection
          environment={environment}
          updates={liveSupervisor?.ok ? null : (snapshot?.updates ?? null)}
          liveUpdates={liveSupervisor?.ok ? liveSupervisor.value.updates : null}
          enrolled={callerEnrolled === true || liveSupervisor?.ok === true}
          reachable={reachable}
          stale={stale}
        />
      ) : null}
      {snapshot ? (
        <DiagnosticsSection
          environmentId={environmentId}
          snapshot={snapshot}
          liveEvents={liveSupervisor?.ok ? liveSupervisor.value.recentEvents : null}
          connected={connected}
        />
      ) : null}
    </>
  );
}

function ConnectionPhaseLabel({ phase }: { readonly phase: string }) {
  const gt = useGT();
  const label =
    phase === "connected"
      ? gt({ context: "connection state" })`Connected`
      : phase === "connecting"
        ? gt({ context: "connection state" })`Connecting…`
        : gt({ context: "connection state" })`Offline`;
  return <span className="text-xs text-muted-foreground">{label}</span>;
}

function DashboardNotice({
  health,
  access,
  unsupported,
  stale,
  supervised,
}: {
  readonly health: ServerHealth;
  readonly access: "full" | "restricted";
  readonly unsupported: boolean;
  readonly stale: boolean;
  readonly supervised: boolean;
}) {
  const gt = useGT();
  const message =
    health === "disabled"
      ? gt`This environment is turned off. Turn it on in Environments to see its server.`
      : health === "offline"
        ? gt`Can't reach this server. Showing the last readings received; nothing here is current.`
        : health === "unresponsive"
          ? supervised
            ? gt`The server isn't answering. Its recovery service is still running, so it can be restarted below.`
            : gt`The server isn't answering. Restarting needs a recovery service on the host, which isn't set up.`
          : access === "restricted"
            ? gt`This device can't read server diagnostics. Health, history and maintenance need diagnostics access, which the host can grant in Sharing & access.`
            : unsupported
              ? gt`This server doesn't publish the server dashboard. Update it to see history, restarts and updates. Current load is shown below.`
              : stale
                ? gt`Readings are delayed. The values below may be out of date.`
                : null;
  if (message === null) return null;
  return <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">{message}</p>;
}

function MachineHistorySection({
  environmentId,
  snapshot,
  resources,
  muted,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly resources: HostResourcesSnapshot | null;
  readonly muted: boolean;
}) {
  const gt = useGT();
  const [range, setRange] = useState<ServerDashboardRange>(SERVER_DASHBOARD_RANGES[1]);
  const history = useServerResourceHistory(environmentId, range, snapshot !== null);
  const rangeLabel = (id: ServerDashboardRange["id"]) => {
    switch (id) {
      case "15m":
        return gt({ context: "time range, 15 minutes" })`15m`;
      case "1h":
        return gt({ context: "time range, 1 hour" })`1h`;
      case "6h":
        return gt({ context: "time range, 6 hours" })`6h`;
      case "24h":
        return gt({ context: "time range, 24 hours" })`24h`;
    }
  };
  return (
    <SettingsSection
      id="machine-history"
      title={gt`Machine history`}
      headerAction={
        snapshot ? (
          <ToggleGroup
            aria-label={gt`Time range`}
            variant="segmented"
            value={[range.id]}
            onValueChange={(next) => {
              const match = SERVER_DASHBOARD_RANGES.find((option) => option.id === next[0]);
              if (match) setRange(match);
            }}
          >
            {SERVER_DASHBOARD_RANGES.map((option) => (
              <Toggle key={option.id} value={option.id}>
                {rangeLabel(option.id)}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : null
      }
    >
      {history.state === "ready" ? (
        <>
          <ServerHistoryCharts history={history.value} windowMs={range.windowMs} muted={muted} />
          <HistoryFootnote
            firstSampleAt={history.value.samples[0]?.sampledAt ?? null}
            windowStart={history.value.readAt - range.windowMs}
            intervalMs={history.value.sampleIntervalMs}
          />
        </>
      ) : (
        <>
          <CurrentLoadTiles snapshot={snapshot} resources={resources} muted={muted} />
          <p className="px-3 pb-3 text-2xs text-muted-foreground sm:px-4">
            {snapshot === null ? (
              <T>History isn't available from this server. Showing current load only.</T>
            ) : history.state === "failed" ? (
              <T>Couldn't load history. Showing current load only.</T>
            ) : (
              <T>Loading history…</T>
            )}
          </p>
        </>
      )}
    </SettingsSection>
  );
}

function HistoryFootnote({
  firstSampleAt,
  windowStart,
  intervalMs,
}: {
  readonly firstSampleAt: number | null;
  readonly windowStart: number;
  readonly intervalMs: number;
}) {
  const gt = useGT();
  const duration = useDurationLabel();
  const interval = duration(intervalMs);
  return (
    <p className="px-3 pb-3 text-2xs text-muted-foreground sm:px-4">
      {firstSampleAt !== null && firstSampleAt > windowStart + intervalMs
        ? gt`Samples every ${{ interval }} · History starts when the server started`
        : gt`Samples every ${{ interval }}`}
    </p>
  );
}

function CurrentLoadTiles({
  snapshot,
  resources,
  muted,
}: {
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly resources: HostResourcesSnapshot | null;
  readonly muted: boolean;
}) {
  const title = useMetricTitle();
  const memoryPercent =
    resources && resources.totalMemoryBytes > 0
      ? (1 - resources.availableMemoryBytes / resources.totalMemoryBytes) * 100
      : null;
  const diskFree = resources?.diskFreeBytes ?? null;
  return (
    <div className="grid grid-cols-2 gap-2.5 px-3 py-3 sm:grid-cols-4 sm:px-4">
      <MetricTile
        title={title("cpu")}
        value={
          resources?.cpuUtilization != null ? (
            formatPercent(resources.cpuUtilization * 100)
          ) : (
            <UnknownValue />
          )
        }
        muted={muted}
      />
      <MetricTile
        title={title("memory")}
        value={memoryPercent === null ? <UnknownValue /> : formatPercent(memoryPercent)}
        muted={muted}
      />
      <MetricTile
        title={title("swap")}
        value={snapshot?.swap ? formatBytes(snapshot.swap.usedBytes) : <UnknownValue />}
        muted={muted}
      />
      <MetricTile
        title={title("diskFree")}
        value={diskFree === null ? <UnknownValue /> : formatBytes(diskFree)}
        muted={muted}
      />
    </div>
  );
}

function AutopilotSection({
  environmentId,
  snapshot,
  resources,
  configuredMode,
  connected,
  muted,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly resources: HostResourcesSnapshot | null;
  readonly configuredMode: UltraAutopilotMode | null;
  readonly connected: boolean;
  readonly muted: boolean;
}) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const load = snapshot?.autopilot ?? resources?.autopilot ?? null;
  // The saved setting is what a change writes; the snapshot only reports what is running.
  const mode = configuredMode ?? snapshot?.autopilot?.mode ?? null;
  const modes = [
    { value: "balanced", label: gt`Balanced` },
    { value: "performance", label: gt`Performance` },
    { value: "conservative", label: gt`Conservative` },
    { value: "off", label: gt({ context: "autopilot is turned off" })`Off` },
  ] as const;
  const agents = snapshot?.pressure.heaviestAgents ?? [];
  return (
    <SettingsSection id="server-autopilot" title={gt`Autopilot`}>
      <SettingsRow
        title={gt`Scheduling mode`}
        description={
          canWrite
            ? gt`Delays new turns while this machine is busy and resumes them as capacity returns.`
            : gt`Delays new turns while this machine is busy. This device can't change settings on this environment.`
        }
        control={
          <Select
            items={modes}
            value={mode}
            disabled={!canWrite || !connected}
            onValueChange={(value) => {
              const next = modes.find((item) => item.value === value);
              if (next && next.value !== mode) updateSettings({ autopilotMode: next.value });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Scheduling mode`}>
              <SelectValue placeholder={gt`Not reported`} />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {modes.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <div className="grid grid-cols-3 gap-2.5 px-3 py-3 sm:px-4">
        <MetricTile
          title={gt`Running`}
          value={load ? load.running : <UnknownValue />}
          muted={muted}
        />
        <MetricTile
          title={gt`Waiting for capacity`}
          value={load ? load.parked : <UnknownValue />}
          muted={muted}
        />
        <MetricTile
          title={gt`Capacity`}
          value={load ? load.capacity : <UnknownValue />}
          muted={muted}
        />
      </div>
      {snapshot ? (
        <div className="px-3 pb-3 sm:px-4">
          <p className="pb-1.5 text-xs font-medium text-muted-foreground">
            <T>Heaviest agents</T>
          </p>
          {agents.length === 0 ? (
            <p className="text-2xs text-muted-foreground">
              <T>No agent is using notable memory or CPU right now.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border/50 rounded-lg border border-border/60">
              {agents.map((agent, index) => (
                <li
                  // oxlint-disable-next-line react/no-array-index-key -- shared processes have no thread id; order is the server's ranking
                  key={`${agent.threadId ?? "shared"}:${index}`}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                >
                  <span className="min-w-0 truncate">
                    {agent.threadId === null ? gt`${{ agent: agent.agent }} (shared)` : agent.agent}
                  </span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    {formatBytes(agent.memoryBytes)}
                    {" · "}
                    {agent.cpuCores === null
                      ? gt`CPU not measured yet`
                      : gt`${{ cores: agent.cpuCores }} cores`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="pt-1.5 text-2xs text-muted-foreground">
            <T>Per-thread cost isn't reported by this server.</T>
          </p>
        </div>
      ) : null}
    </SettingsSection>
  );
}

function useSupervisorFailureText() {
  const gt = useGT();
  return (reason: Exclude<SupervisorOutcome<unknown>, { ok: true }>["reason"]) => {
    switch (reason) {
      case "not-configured":
        return gt`No recovery service answers on this host.`;
      case "unauthorized":
      case "forbidden":
        return gt`This device isn't enrolled for remote recovery on this host.`;
      case "conflict":
        return gt`The host refused because it's busy or the change isn't safe right now.`;
      case "rate-limited":
        return gt`Too many requests. Try again in a minute.`;
      case "starting":
        return gt`The recovery service is still starting.`;
      case "unreachable":
        return gt`Couldn't reach the host's recovery service.`;
      case "bad-response":
        return gt`The recovery service sent an unexpected reply.`;
      case "key":
        return gt`Couldn't use this device's recovery key.`;
    }
  };
}

function useRunGuard() {
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    await new Promise<unknown>((resolve) => resolve(action())).finally(() => setBusy(false));
  };
  return { busy, run };
}

function reportSupervisorFailure(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

function RestartSection({
  environment,
  snapshot,
  liveSupervisor,
  hung,
  reachable,
  stale,
}: {
  readonly environment: EnvironmentPresentation;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly liveSupervisor: SupervisorOutcome<UltraSupervisorStatus> | null;
  readonly hung: boolean;
  readonly reachable: boolean;
  /** The snapshot is a kept reading; the supervisor's own answer is always current. */
  readonly stale: boolean;
}) {
  const gt = useGT();
  const failureText = useSupervisorFailureText();
  const environmentId = environment.environmentId;
  const canRestart = useAtomValue(ultraDashboard.scheduleRestart.permissionAtom(environmentId));
  const scheduleRestart = useAtomCommand(ultraDashboard.scheduleRestart);
  const cancelRestart = useAtomCommand(ultraDashboard.cancelRestart);
  const [confirming, setConfirming] = useState(false);
  const { busy, run } = useRunGuard();
  const registry = useContext(RegistryContext);
  const live = liveSupervisor?.ok ? liveSupervisor.value : null;
  const restart = snapshot?.restart ?? null;
  const route = resolveRestartRoute({
    supervised: live !== null ? true : (snapshot?.management.supervised ?? null),
    callerEnrolled: snapshot?.management.callerEnrolled ?? null,
    hung,
    reachable,
    live:
      liveSupervisor === null
        ? null
        : liveSupervisor.ok
          ? { ok: true }
          : { ok: false, reason: liveSupervisor.reason },
    nativeAvailable: restart !== null && restart.status !== "unavailable",
    canRestart,
  });
  const viaSupervisor = route.kind === "supervisor" && live !== null;
  const usable = viaSupervisor || (route.kind === "native" && !stale);
  const status = viaSupervisor
    ? live.restart.status
    : route.kind === "native"
      ? (restart?.status ?? "none")
      : "none";
  const waiting = status === "waiting-for-idle";
  const restarting = status === "restarting";
  // Unknown is not zero: a hung server or one that can't count its runs reports nothing.
  const runs: number | null = hung ? null : (restart?.activeRuns ?? null);

  const refresh = () => {
    registry.refresh(supervisorStatusAtom(environmentId));
    registry.refresh(ultraDashboard.snapshot({ environmentId, input: {} }));
  };
  const viaSupervisorAction = async (
    title: string,
    action: () => Promise<SupervisorOutcome<unknown>>,
  ): Promise<boolean> => {
    const outcome = await action();
    if (!outcome.ok) reportSupervisorFailure(title, failureText(outcome.reason));
    refresh();
    return outcome.ok;
  };
  const restartWhenIdle = () =>
    viaSupervisor
      ? viaSupervisorAction(gt`Couldn't restart the server`, () =>
          supervisor.restart(environmentId, "when-idle"),
        )
      : scheduleRestart({ environmentId, input: { mode: "when-idle" } });
  const cancel = () =>
    viaSupervisor
      ? viaSupervisorAction(gt`Couldn't cancel the restart`, () =>
          supervisor.cancelRestart(environmentId),
        )
      : cancelRestart({ environmentId, input: {} });
  const restartNow = () =>
    viaSupervisor
      ? viaSupervisorAction(gt`Couldn't restart the server`, () =>
          supervisor.restart(environmentId, "now"),
        )
      : scheduleRestart({
          environmentId,
          input: { mode: "now", confirmation: ULTRA_RESTART_NOW_CONFIRMATION },
        });

  const routeDescription = () => {
    switch (route.kind) {
      case "supervisor":
        return hung
          ? gt`The server isn't answering. The recovery service can restart it, which can interrupt work.`
          : gt`The host's recovery service restarts this server. Waiting for idle protects active turns.`;
      case "native":
        return gt`Waiting for idle protects active turns.`;
      case "failed":
        return failureText(route.reason);
      case "blocked":
        switch (route.reason) {
          case "checking":
            return gt`Checking the host's recovery service…`;
          case "needs-direct":
            return gt`Recovery needs a direct or Tailscale connection. This device reaches the host through a relay that runs inside the server.`;
          case "needs-enrollment":
            return gt`This host restarts through its recovery service. Turn on remote recovery for this device to restart it from here.`;
          case "no-restarter":
            return gt`Nothing would start this server again after it stops, so restarting is off.`;
          case "no-permission":
            return gt`This device doesn't have permission to maintain this environment.`;
        }
    }
  };
  const description = restarting
    ? gt`Restarting. Clients reconnect when it's back.`
    : waiting
      ? runs !== null
        ? gt`Restart queued. Waiting for ${plural({ count: runs }, { one: part`${{ count: runs }} active run`, other: part`${{ count: runs }} active runs` })} to finish.`
        : hung
          ? gt`Restart queued with the recovery service. It waits until the server is idle, which it can't confirm while the server is hung.`
          : gt`Restart queued. It starts once nothing is running.`
      : routeDescription();

  return (
    <SettingsSection id="server-restart" title={gt`Restart server`}>
      <SettingsRow
        title={gt`Restart`}
        description={description}
        control={
          <div className="flex flex-wrap justify-end gap-2">
            {waiting ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !usable}
                onClick={() => void run(cancel)}
              >
                <T>Cancel restart</T>
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || restarting || !usable}
                onClick={() => void run(restartWhenIdle)}
              >
                <T>When idle</T>
              </Button>
            )}
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy || restarting || !usable}
              onClick={() => setConfirming(true)}
            >
              <T>Restart now…</T>
            </Button>
          </div>
        }
      />
      {snapshot ? (
        <RemoteRecoveryRow
          environment={environment}
          snapshot={snapshot}
          reachable={reachable}
          stale={stale}
        />
      ) : null}
      <AlertDialog open={confirming} onOpenChange={(open) => !busy && setConfirming(open)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt`Restart the server on ${{ environment: environment.label }}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {runs === null
                ? gt`Current activity is unknown. Restarting can interrupt work and disconnects every client until the server is back. The machine stays on.`
                : gt`${plural({ count: runs }, { "=0": "Nothing is running.", one: part`${{ count: runs }} run is active.`, other: part`${{ count: runs }} runs are active.` })} Restarting can interrupt work and disconnects every client until the server is back. The machine stays on.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await restartNow();
                  setConfirming(false);
                })
              }
            >
              {busy ? <Spinner size="sm" /> : null}
              <T>Restart server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function RemoteRecoveryRow({
  environment,
  snapshot,
  reachable,
  stale,
}: {
  readonly environment: EnvironmentPresentation;
  readonly snapshot: UltraDashboardSnapshot;
  readonly reachable: boolean;
  readonly stale: boolean;
}) {
  const gt = useGT();
  const failureText = useSupervisorFailureText();
  const registry = useContext(RegistryContext);
  const environmentId = environment.environmentId;
  const canEnroll = useAtomValue(ultraDashboard.enroll.permissionAtom(environmentId));
  const canRevoke = useAtomValue(ultraDashboard.revokeEnrollment.permissionAtom(environmentId));
  const enroll = useAtomCommand(ultraDashboard.enroll);
  const revoke = useAtomCommand(ultraDashboard.revokeEnrollment);
  const { busy, run } = useRunGuard();
  const { supervised, callerEnrolled } = snapshot.management;
  const refreshSnapshot = () => {
    registry.refresh(ultraDashboard.snapshot({ environmentId, input: {} }));
    registry.refresh(supervisorStatusAtom(environmentId));
  };

  const turnOn = async () => {
    const request = await enrollmentRequest(
      environmentId,
      window.desktopBridge ? gt`Desktop app` : gt`Web browser`,
    );
    if (!request.ok) {
      reportSupervisorFailure(gt`Couldn't turn on remote recovery`, failureText(request.reason));
      return;
    }
    await enroll({ environmentId, input: request.value });
    refreshSnapshot();
  };
  const turnOff = async () => {
    const title = gt`Couldn't turn off remote recovery`;
    const listed = await executeAtomQuery(
      registry,
      ultraDashboard.enrollments({ environmentId, input: {} }),
      { refresh: true },
    );
    if (listed._tag !== "Success") {
      reportSupervisorFailure(title, gt`Couldn't read this host's enrolled devices.`);
      refreshSnapshot();
      return;
    }
    // A session can hold several enrollments; leaving any behind keeps recovery on.
    const current = listed.value.enrollments.filter((enrollment) => enrollment.current);
    if (current.length === 0) {
      reportSupervisorFailure(title, gt`The host has no enrollment for this device.`);
      refreshSnapshot();
      return;
    }
    const results = await Promise.all(
      current.map((enrollment) =>
        revoke({ environmentId, input: { enrollmentId: enrollment.enrollmentId } }),
      ),
    );
    if (results.some((result) => result._tag !== "Success")) {
      reportSupervisorFailure(
        title,
        gt`The host didn't remove every enrollment for this device. Try again.`,
      );
    }
    refreshSnapshot();
  };

  const description = !supervised
    ? gt`No recovery service is running on this host, so a hung server can't be restarted remotely.`
    : !reachable
      ? gt`Needs a direct or Tailscale connection. Relay connections pass through the server and stop when it hangs.`
      : callerEnrolled
        ? gt`This device can restart the server and manage updates through the host's recovery service, even when the server hangs.`
        : gt`Lets this device restart the server and manage updates through the host's recovery service, even when the server hangs.`;
  return (
    <SettingsRow
      title={gt`Remote recovery`}
      description={description}
      control={
        supervised && reachable ? (
          callerEnrolled ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || stale || !canRevoke}
              onClick={() => void run(turnOff)}
            >
              <T context="verb, turns a feature off">Turn off</T>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || stale || !canEnroll}
              onClick={() => void run(turnOn)}
            >
              <T context="verb, turns a feature on">Turn on</T>
            </Button>
          )
        ) : undefined
      }
    />
  );
}

function shortRevision(revision: string | null) {
  return revision === null ? null : revision.slice(0, 8);
}

function UpdatesSection({
  environment,
  updates: snapshotUpdates,
  liveUpdates,
  enrolled,
  reachable,
  stale,
}: {
  readonly environment: EnvironmentPresentation;
  readonly updates: UltraDashboardSnapshot["updates"] | null;
  readonly liveUpdates: UltraSupervisorStatus["updates"] | null;
  readonly enrolled: boolean;
  readonly reachable: boolean;
  readonly stale: boolean;
}) {
  const gt = useGT();
  const now = useNowSecond();
  const duration = useDurationLabel();
  const failureText = useSupervisorFailureText();
  const registry = useContext(RegistryContext);
  const environmentId = environment.environmentId;
  const [confirmingRollback, setConfirmingRollback] = useState(false);
  const { busy, run } = useRunGuard();
  const updates = liveUpdates ?? snapshotUpdates;
  if (updates === null) return null;
  const managed = liveUpdates !== null || snapshotUpdates?.source === "supervisor";
  // Pause and roll back act on the revisions shown, so a kept snapshot can't drive them.
  const controllable = managed && enrolled && reachable && (liveUpdates !== null || !stale);
  const current = shortRevision(updates.currentRevision);
  const previous = shortRevision(updates.previousRevision);
  const pending = shortRevision(updates.pendingRevision);

  const act = async (title: string, action: () => Promise<SupervisorOutcome<unknown>>) => {
    const outcome = await action();
    if (!outcome.ok) reportSupervisorFailure(title, failureText(outcome.reason));
    registry.refresh(supervisorStatusAtom(environmentId));
    registry.refresh(ultraDashboard.snapshot({ environmentId, input: {} }));
    return outcome.ok;
  };

  if (!managed) {
    return (
      <SettingsSection id="server-updates" title={gt`Automatic updates`}>
        <SettingsRow
          title={gt`Not managed here`}
          description={gt`This server isn't updated by an Ultra host supervisor, so its updates can't be paused or rolled back from here.`}
        />
      </SettingsSection>
    );
  }

  const blocked =
    updates.blockedReason === "compatibility-review"
      ? gt`Held for a compatibility review.`
      : updates.blockedReason === "failed"
        ? gt`The last update failed and was not installed.`
        : updates.blockedReason === "hold"
          ? gt`On hold.`
          : null;
  const statusParts = [
    current ? gt`Running ${{ revision: current }}` : null,
    pending ? gt`Update ${{ revision: pending }} waiting` : null,
    updates.lastCheckedAt !== null
      ? gt`Checked ${{ age: duration(now - updates.lastCheckedAt) }} ago`
      : null,
    blocked,
  ].filter((entry): entry is string => entry !== null);

  return (
    <SettingsSection id="server-updates" title={gt`Automatic updates`}>
      <SettingsRow
        title={
          updates.paused === true
            ? gt({ context: "automatic updates state" })`Paused`
            : updates.paused === false
              ? gt({ context: "automatic updates state" })`On`
              : gt`Status unknown`
        }
        description={
          <>
            {statusParts.join(" · ")}
            {controllable ? null : (
              <span className="block pt-0.5">
                <T>Pausing and rolling back need remote recovery turned on for this device.</T>
              </span>
            )}
          </>
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !controllable || updates.paused === null}
            onClick={() =>
              void run(() =>
                act(updates.paused ? gt`Couldn't resume updates` : gt`Couldn't pause updates`, () =>
                  supervisor.setUpdatesPaused(environmentId, !updates.paused),
                ),
              )
            }
          >
            {updates.paused ? <T>Resume updates</T> : <T>Pause updates</T>}
          </Button>
        }
      />
      <SettingsRow
        title={gt`Roll back`}
        description={
          previous === null
            ? gt`No earlier version is kept on this host.`
            : updates.rollbackCompatible === true
              ? gt`Go back to ${{ revision: previous }}. It uses the same database and protocol, so nothing is migrated.`
              : gt`${{ revision: previous }} can't be restored safely: it needs a different database or protocol version.`
        }
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={
              busy || !controllable || previous === null || updates.rollbackCompatible !== true
            }
            onClick={() => setConfirmingRollback(true)}
          >
            <T>Roll back…</T>
          </Button>
        }
      />
      <AlertDialog
        open={confirmingRollback}
        onOpenChange={(open) => !busy && setConfirmingRollback(open)}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Roll back to ${{ revision: previous ?? "" }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`The host waits until no turns are running, then installs ${{ revision: previous ?? "" }} and restarts the server. Clients disconnect briefly.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy || updates.previousRevision === null}
              onClick={() =>
                void run(async () => {
                  const target = updates.previousRevision;
                  if (target !== null) {
                    await act(gt`Couldn't roll back`, () =>
                      supervisor.rollback(environmentId, target),
                    );
                  }
                  setConfirmingRollback(false);
                })
              }
            >
              {busy ? <Spinner size="sm" /> : null}
              <T>Roll back</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function downloadJson(filename: string, value: unknown) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function useEventKindLabel() {
  const gt = useGT();
  return (kind: string) => {
    switch (kind) {
      case "crash":
        return gt({ context: "server history event kind" })`Crash`;
      case "restart":
        return gt({ context: "server history event kind" })`Restart`;
      case "update":
        return gt({ context: "server history event kind" })`Update`;
      case "error":
        return gt({ context: "server history event kind" })`Error`;
      default:
        return kind;
    }
  };
}

function DiagnosticsSection({
  environmentId,
  snapshot,
  liveEvents,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UltraDashboardSnapshot;
  readonly liveEvents: ReadonlyArray<UltraDiagnosticEvent> | null;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const kindLabel = useEventKindLabel();
  const registry = useContext(RegistryContext);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { busy, run } = useRunGuard();
  const events = (liveEvents ?? snapshot.management.lastReport?.recentEvents ?? [])
    .toSorted((left, right) => right.at - left.at)
    .slice(0, 20);
  const handleExport = async () => {
    const result = await executeAtomQuery(
      registry,
      ultraDashboard.exportDiagnostics({ environmentId, input: {} }),
      { refresh: true },
    );
    if (result._tag !== "Success") {
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Couldn't export diagnostics` }),
      );
      return;
    }
    downloadJson(diagnosticsFileName(result.value.generatedAt), result.value);
  };
  return (
    <SettingsSection
      id="server-diagnostics"
      title={gt`Diagnostics`}
      headerAction={
        <Button
          size="sm"
          variant="ghost-muted"
          disabled={busy || !connected}
          onClick={() => void run(handleExport)}
        >
          {busy ? <Spinner size="sm" /> : <DownloadIcon className="size-3.5" />}
          <T>Export</T>
        </Button>
      }
      description={gt`The export leaves out thread contents and redacts paths, tokens and addresses.`}
    >
      {events.length === 0 ? (
        <SettingsRow
          title={gt`No crashes, restarts or updates recorded`}
          description={
            snapshot.management.supervised
              ? gt`The host's recovery service keeps this history.`
              : gt`Crash and update history comes from the host's recovery service, which isn't running. Recent errors are in the export.`
          }
        />
      ) : (
        <ul className="divide-y divide-border/50">
          {events.map((event, index) => (
            <li
              // oxlint-disable-next-line react/no-array-index-key -- events can share a timestamp and kind
              key={`${event.at}:${event.kind}:${index}`}
              className="flex items-baseline gap-3 px-3 py-2 text-xs sm:px-4"
            >
              <time
                className="shrink-0 text-muted-foreground tabular-nums"
                dateTime={new Date(event.at).toISOString()}
              >
                {formatDateTimeTimestamp(new Date(event.at).toISOString(), timestampFormat)}
              </time>
              <span className="shrink-0 font-medium">{kindLabel(event.kind)}</span>
              <SharedTooltipTrigger
                render={
                  <span className="min-w-0 truncate text-muted-foreground">{event.summary}</span>
                }
                label={event.summary}
              />
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
