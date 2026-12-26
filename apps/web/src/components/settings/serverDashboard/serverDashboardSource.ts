import { useAtomValue } from "@effect/atom-react";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostPressure, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type {
  UltraDashboardSnapshot,
  UltraHostResourceHistory,
  UltraSupervisorStatus,
} from "@t3tools/contracts/ultraServerDashboard";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";

import { environmentHostPressureAtom } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { ultraDashboard } from "~/state/ultraDashboard";
import { keepLastReading, type Loadable } from "./serverDashboard.logic";
import { supervisor, type SupervisorOutcome } from "./supervisorRecovery";

/*
 * The only module that reads dashboard data. Servers without the dashboard RPCs fall back to
 * the host resources snapshot every server already publishes; nothing here invents values.
 */

export const SERVER_DASHBOARD_RANGES = [
  { id: "15m", windowMs: 15 * 60_000 },
  { id: "1h", windowMs: 60 * 60_000 },
  { id: "6h", windowMs: 6 * 60 * 60_000 },
  { id: "24h", windowMs: 24 * 60 * 60_000 },
] as const;
export type ServerDashboardRange = (typeof SERVER_DASHBOARD_RANGES)[number];

export type { Loadable };

export type DashboardAccess = "full" | "restricted";

export interface ServerDashboardData {
  readonly access: DashboardAccess;
  /** False while disconnected or hidden: readings shown are the last ones kept. */
  readonly polling: boolean;
  readonly snapshot: Loadable<UltraDashboardSnapshot>;
  /** Only read when the dashboard snapshot is unavailable, so new servers are polled once. */
  readonly fallbackResources: Loadable<HostResourcesSnapshot>;
  /** From the live server config; works on every server version. */
  readonly configPressure: HostPressure | null;
}

export const hostResourcesKey = (environmentId: EnvironmentId) => `host-resources:${environmentId}`;

export function toLoadable<T, E>(result: AsyncResult.AsyncResult<T, E>): Loadable<T> {
  if (result._tag === "Success") {
    return {
      state: "ready",
      value: result.value,
      receivedAt: result.timestamp,
      refreshFailed: false,
    };
  }
  if (result._tag === "Failure") {
    const previous = result.previousSuccess;
    if (previous._tag === "Some") {
      return {
        state: "ready",
        value: previous.value.value,
        receivedAt: previous.value.timestamp,
        refreshFailed: true,
      };
    }
    return { state: "failed" };
  }
  return { state: "pending" };
}

const IDLE = Atom.make(AsyncResult.initial<never, never>()).pipe(
  Atom.withLabel("settings:server-dashboard:idle"),
);

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

const readDocumentVisible = () => document.visibilityState !== "hidden";

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisible);
}

/*
 * Query atoms are dropped as soon as polling stops, so the last good reading of each
 * environment is kept here. Shown readings must survive a disconnect or a hidden tab.
 */
const keptReadings = new Map<string, Loadable<unknown>>();

export function keepReading<T>(key: string, next: Loadable<T>): Loadable<T> {
  const kept = keepLastReading(keptReadings.get(key) as Loadable<T> | undefined, next);
  if (kept.state === "ready") keptReadings.set(key, kept);
  return kept;
}

function forgetReading(key: string) {
  keptReadings.delete(key);
}

/** Polls only while mounted, connected, permitted and the window is visible. */
export function useServerDashboard(
  environmentId: EnvironmentId,
  connected: boolean,
): ServerDashboardData {
  const visible = useDocumentVisible();
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const live = connected && visible;
  const snapshotKey = `snapshot:${environmentId}`;
  // A revoked diagnostics scope also hides what was read under it.
  if (!canRead) forgetReading(snapshotKey);
  const snapshot = keepReading(
    snapshotKey,
    toLoadable(
      useAtomValue(live && canRead ? ultraDashboard.snapshot({ environmentId, input: {} }) : IDLE),
    ),
  );
  const needsFallback = !canRead || snapshot.state === "failed";
  const fallbackResources = keepReading(
    hostResourcesKey(environmentId),
    toLoadable(
      useAtomValue(
        live && needsFallback
          ? serverEnvironment.liveHostResources({ environmentId, input: {} })
          : IDLE,
      ),
    ),
  );
  const configPressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  return {
    access: canRead ? "full" : "restricted",
    polling: live,
    snapshot: live || snapshot.state === "ready" ? snapshot : { state: "idle" },
    fallbackResources:
      live || fallbackResources.state === "ready" ? fallbackResources : { state: "idle" },
    configPressure: configPressure ?? null,
  };
}

export function useServerResourceHistory(
  environmentId: EnvironmentId,
  range: ServerDashboardRange,
  enabled: boolean,
): Loadable<UltraHostResourceHistory> {
  const visible = useDocumentVisible();
  const result = useAtomValue(
    enabled && visible
      ? ultraDashboard.resourceHistory({ environmentId, input: { windowMs: range.windowMs } })
      : IDLE,
  );
  return enabled ? toLoadable(result) : { state: "idle" };
}

export const supervisorStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    // The supervisor allows 30 requests a minute; one read every 15 s stays far below it.
    const timer = setTimeout(() => get.refreshSelf(), 15_000);
    get.addFinalizer(() => clearTimeout(timer));
    return Effect.promise(() => supervisor.status(environmentId));
  }).pipe(Atom.withLabel(`settings:server-dashboard:supervisor:${environmentId}`)),
);

const IDLE_SUPERVISOR = Atom.make(
  AsyncResult.initial<SupervisorOutcome<UltraSupervisorStatus>, never>(),
).pipe(Atom.withLabel("settings:server-dashboard:supervisor-idle"));

/** Asks the host's supervisor directly, for when the server itself has stopped answering. */
export function useSupervisorStatus(
  environmentId: EnvironmentId,
  active: boolean,
): SupervisorOutcome<UltraSupervisorStatus> | null {
  const visible = useDocumentVisible();
  const result = useAtomValue(
    active && visible ? supervisorStatusAtom(environmentId) : IDLE_SUPERVISOR,
  );
  if (result._tag === "Success") return result.value;
  if (result._tag === "Failure" && result.previousSuccess._tag === "Some") {
    return result.previousSuccess.value.value;
  }
  return null;
}
