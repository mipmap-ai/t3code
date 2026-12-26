import { PressureDetails } from "./PressureDetails";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { ChevronRightIcon } from "lucide-react";
import { useGT } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect } from "react";

import { useNowSecond } from "~/hooks/useNowSecond";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { environmentHostPressureAtom } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { isExcludedFromAuto, resolveNewThreadStart } from "../../chat/newThreadEnvironment.logic";
import { EnvironmentRow } from "../EnvironmentRow";
import { SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { formatPercent } from "./ServerHistoryCharts";
import {
  pressureLevel,
  readingFreshness,
  resolveRoutingEligibility,
  resolveServerHealth,
  routingRefreshDelay,
  type RoutingIneligibleReason,
} from "./serverDashboard.logic";
import {
  hostResourcesKey,
  keepReading,
  toLoadable,
  useDocumentVisible,
} from "./serverDashboardSource";
import { ServerHealthBadge, useDurationLabel } from "./ServerHealthBadge";

const IDLE = Atom.make(AsyncResult.initial<HostResourcesSnapshot, never>()).pipe(
  Atom.withLabel("settings:fleet-overview:idle"),
);

function useRoutingLabel() {
  const gt = useGT();
  return (reason: RoutingIneligibleReason | null) => {
    switch (reason) {
      case null:
        return gt`Takes new threads`;
      case "balancing-off":
        return gt`Balancing off`;
      case "offline":
        return gt`Not routed: offline`;
      case "no-reading":
        return gt`Queues if all busy: no reading yet`;
      case "stale":
        return gt`Queues if all busy: reading delayed`;
      case "excluded":
        return gt`Never auto`;
      case "disk-low":
        return gt`Picked last: disk almost full`;
      case "critical":
        return gt`Queues if all busy: under heavy load`;
      case "cpu-unknown":
        return gt`Queues if all busy: no CPU reading`;
      case "cpu-saturated":
        return gt`Queues if all busy: CPU saturated`;
      case "memory-low":
        return gt`Queues if all busy: memory low`;
    }
  };
}

function FleetRow({
  environment,
  visible,
  balancingEnabled,
  excluded,
}: {
  readonly environment: EnvironmentPresentation;
  readonly visible: boolean;
  readonly balancingEnabled: boolean;
  readonly excluded: boolean;
}) {
  const gt = useGT();
  const now = useNowSecond();
  const duration = useDurationLabel();
  const routingLabel = useRoutingLabel();
  const environmentId = environment.environmentId;
  const connected = environment.connection.phase === "connected";
  const polling = connected && visible;
  const registry = useContext(RegistryContext);
  const reading = keepReading(
    hostResourcesKey(environmentId),
    toLoadable(
      useAtomValue(
        polling ? serverEnvironment.liveHostResources({ environmentId, input: {} }) : IDLE,
      ),
    ),
  );
  const configPressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const resources = reading.state === "ready" ? reading.value : null;
  const receivedAt = reading.state === "ready" ? reading.receivedAt : null;
  const freshness = readingFreshness({ receivedAt, now, polling });
  const pressure = pressureLevel(connected ? (configPressure ?? null) : null, resources);
  const health = resolveServerHealth({
    enabled:
      environment.entry.enabled || environment.entry.target._tag === "PrimaryConnectionTarget",
    phase: environment.connection.phase,
    freshness,
    reading:
      reading.state === "ready"
        ? reading.refreshFailed
          ? "failed"
          : "ready"
        : reading.state === "failed"
          ? "failed"
          : "pending",
    pressure,
    supervisorBackendState: null,
    eventLoopLagMs: null,
  });
  const routing = resolveRoutingEligibility({
    balancingEnabled,
    connected,
    resources,
    receivedAt,
    excluded,
    now,
  });
  const refreshDelay = routingRefreshDelay({
    receivedAt,
    now,
    eligible: routing.eligible,
    polling,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer re-reads a routable row before the balancer's 15 s window drops it; the shared 15 s poll lands just after it
  useEffect(() => {
    if (refreshDelay === null) return;
    const timer = setTimeout(
      () => registry.refresh(serverEnvironment.liveHostResources({ environmentId, input: {} })),
      refreshDelay,
    );
    return () => clearTimeout(timer);
  }, [environmentId, refreshDelay, registry]);
  const memory =
    resources && resources.totalMemoryBytes > 0
      ? (1 - resources.availableMemoryBytes / resources.totalMemoryBytes) * 100
      : null;
  const facts = [
    resources?.cpuUtilization != null
      ? gt`CPU ${{ value: formatPercent(resources.cpuUtilization * 100) }}`
      : null,
    memory !== null ? gt`Memory ${{ value: formatPercent(memory) }}` : null,
    resources?.autopilot && resources.autopilot.parked > 0
      ? gt`${{ count: resources.autopilot.parked }} waiting`
      : null,
    freshness === "stale" && receivedAt !== null
      ? gt`Updated ${{ age: duration(now - receivedAt) }} ago`
      : null,
  ].filter((fact): fact is string => fact !== null);
  return (
    <EnvironmentRow
      kind={resolveEnvironmentMachineKind(environment.serverConfig)}
      label={environment.label}
      dimmed={!connected}
      subtitle={
        <span className={cn("tabular-nums", freshness === "stale" && "text-warning-foreground")}>
          {facts.length > 0
            ? facts.join(" · ")
            : connected
              ? gt`Waiting for a reading`
              : gt`No current reading`}
        </span>
      }
      below={
        <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
          <PressureDetails
            pressure={connected ? (configPressure ?? null) : null}
            level={pressure}
          />
          <span>{routingLabel(routing.eligible ? null : routing.reason)}</span>
        </span>
      }
    >
      <div className="flex items-center gap-2">
        <ServerHealthBadge health={health} />
        <Link
          to="/settings/server"
          search={(previousSearch) => ({ ...previousSearch, machine: environmentId })}
          aria-label={gt`Open server details for ${{ environment: environment.label }}`}
          className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
        >
          <ChevronRightIcon className="size-4" />
        </Link>
      </div>
    </EnvironmentRow>
  );
}

/** Health, pressure and routing for every saved machine; only connected machines are read. */
export function FleetOverview({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const visible = useDocumentVisible();
  const settings = useClientSettings((current) => ({
    loadBalancingEnabled: current.loadBalancingEnabled,
    loadBalancingWeights: current.loadBalancingWeights,
    newThreadEnvironment: current.newThreadEnvironment,
    newThreadEnvironmentRules: current.newThreadEnvironmentRules,
    newThreadLastEnvironment: current.newThreadLastEnvironment,
  }));
  // Starting on the last-used machine still falls back to Auto when that machine cannot take it.
  const balancingEnabled =
    resolveNewThreadStart(
      settings,
      (id) => environments.find((environment) => environment.environmentId === id)?.serverConfig,
    ).kind !== "project";
  const { id, title } = useSearchableSetting()("fleet-overview");
  if (environments.length === 0) return null;
  return (
    <SettingsSection
      id={id}
      title={title}
      description={gt`Live health and load for each machine. Disconnected machines aren't contacted.`}
    >
      {environments.map((environment) => (
        <FleetRow
          key={environment.environmentId}
          environment={environment}
          visible={visible}
          balancingEnabled={balancingEnabled}
          excluded={isExcludedFromAuto(
            settings,
            environment.environmentId,
            environment.serverConfig,
          )}
        />
      ))}
    </SettingsSection>
  );
}
