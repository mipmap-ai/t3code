import {
  EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressureLevel,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";

/** `target.environmentId` of a task that may run on whichever machine has the most room. */
export const AUTO_ENVIRONMENT = EnvironmentId.make("auto");

const READ_TIMEOUT = "5 seconds";
const ACCEPT_TIMEOUT = "10 seconds";
/** A task just placed does not show in its machine's readings yet, so it counts as a core and a GB. */
const SETTLING_MS = 60_000;
/** As in client load balancing: a machine that is often offline can leave mid-task. */
const OFTEN_OFFLINE_WEIGHT = 1 / 4;
const MAX_REMEMBERED_REQUESTS = 500;

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;
type Target = NonNullable<OrchestratorMcpDelegateTaskInput["target"]>;
export type RemoteTarget = Target & { readonly environmentId: EnvironmentId };

export interface MachineLoad {
  readonly environmentId: EnvironmentId;
  readonly pressure: Readonly<Record<"memory" | "cpu" | "io" | "disk", HostPressureLevel>>;
  readonly cpuCount: number;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number;
  readonly alwaysOn?: boolean | undefined;
}

const PRESSURE_RANK: Record<HostPressureLevel, number> = { none: 0, elevated: 1, severe: 2 };

const worstPressure = ({ pressure }: MachineLoad) =>
  Math.max(...HOST_PRESSURE_KINDS.map((kind) => PRESSURE_RANK[pressure[kind]]));

function freeRoom(load: MachineLoad, settling: number) {
  const cores = load.cpuCount * (1 - (load.cpuUsedPercent ?? 100) / 100) - settling;
  const memory = load.memoryAvailableGb - settling;
  const room = Math.max(0.01, cores) * Math.max(0.01, memory);
  return load.alwaysOn === false ? room * OFTEN_OFFLINE_WEIGHT : room;
}

/**
 * Where a task may go, best first, ending with this machine: only linked machines that beat it
 * come before it. A linked machine that is stalling already is never one of them.
 */
export function rankMachines(
  here: MachineLoad,
  linked: ReadonlyArray<MachineLoad>,
  settling: (id: EnvironmentId) => number,
): ReadonlyArray<EnvironmentId> {
  const rank = (load: MachineLoad) => ({
    id: load.environmentId,
    pressure: worstPressure(load),
    room: freeRoom(load, settling(load.environmentId)),
  });
  const own = rank(here);
  return linked
    .map(rank)
    .filter(
      ({ pressure, room }) =>
        pressure < PRESSURE_RANK.severe &&
        (pressure < own.pressure || (pressure === own.pressure && room > own.room)),
    )
    .sort((left, right) => left.pressure - right.pressure || right.room - left.room)
    .map(({ id }) => id)
    .concat(own.id);
}

/**
 * Resolves `auto` before a task is delegated. It only chooses: once a machine is chosen, the
 * delegation succeeds or fails there, since a launch that failed late may still have started.
 */
export const make = (deps: {
  readonly host: HostResources.HostResources["Service"];
  readonly forwarding: PeerForwarding.PeerForwarding["Service"];
  /** The target as that machine would run it, or a failure when it cannot take the task. */
  readonly accept: (
    scope: ThreadScope,
    target: RemoteTarget,
  ) => Effect.Effect<RemoteTarget, OrchestratorMcpFailure>;
}) => {
  const settling: Array<{ readonly environmentId: EnvironmentId; readonly until: number }> = [];
  // A retry must reach the machine its first attempt went to, or the task would run twice.
  const remembered = new Map<string, Target>();

  const readHere = Effect.fn("AutoPlacement.readHere")(function* (environmentId: EnvironmentId) {
    const [resources, pressure] = yield* Effect.all([deps.host.read, deps.host.readPressure], {
      concurrency: "unbounded",
    });
    return {
      environmentId,
      pressure,
      cpuCount: resources.cpuCount,
      cpuUsedPercent: resources.cpuUtilization === null ? null : resources.cpuUtilization * 100,
      memoryAvailableGb: resources.availableMemoryBytes / 1e9,
    } satisfies MachineLoad;
  });

  const readLinked = Effect.fn("AutoPlacement.readLinked")(function* (
    scope: ThreadScope,
    runtimeMode: RuntimeMode,
  ) {
    // A thread that may not use links, or a policy that turns them off, leaves this machine.
    const links = yield* deps.forwarding.links(scope).pipe(
      Effect.map((listed) => listed.links),
      Effect.orElseSucceed(() => []),
    );
    const readings = yield* Effect.forEach(
      links.filter(
        ({ status, access }) =>
          status === "reachable" &&
          access !== "read-only" &&
          // A narrower link would run the task in a mode that stops for approvals.
          runtimeModeRank(access) >= runtimeModeRank(runtimeMode),
      ),
      ({ environmentId }) =>
        deps.forwarding
          .call(scope, EnvironmentToolkit.tools.t3_environment_read, environmentId, {})
          .pipe(
            Effect.timeoutOption(READ_TIMEOUT),
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
            Effect.map((read) =>
              read?.machine === undefined
                ? []
                : [{ ...read.machine, environmentId, alwaysOn: read.alwaysOn }],
            ),
          ),
      { concurrency: "unbounded" },
    );
    return readings.flat();
  });

  const choose = Effect.fn("AutoPlacement.choose")(function* (
    scope: ThreadScope,
    target: Target,
    runtimeMode: RuntimeMode,
  ) {
    const { environmentId: _auto, ...rest } = target;
    const local: Target = rest;
    const linked = yield* readLinked(scope, runtimeMode);
    if (linked.length === 0) return local;
    const here = yield* readHere(scope.environmentId);
    const now = yield* Clock.currentTimeMillis;
    while (settling.length > 0 && settling[0]!.until <= now) settling.shift();
    const ranked = rankMachines(
      here,
      linked,
      (id) => settling.filter(({ environmentId }) => environmentId === id).length,
    );
    for (const environmentId of ranked) {
      // Held before asking, so tasks delegated together spread out.
      const hold = { environmentId, until: now + SETTLING_MS };
      settling.push(hold);
      if (environmentId === scope.environmentId) return local;
      const accepted = yield* deps.accept(scope, { ...local, environmentId }).pipe(
        Effect.timeoutOption(ACCEPT_TIMEOUT),
        Effect.map(Option.getOrUndefined),
        Effect.tapError((refusal) =>
          Effect.logDebug("auto-placement.refused", { environmentId, code: refusal.code }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      if (accepted !== undefined) return accepted;
      settling.splice(settling.indexOf(hold), 1);
    }
    return local;
  });

  return Effect.fn("AutoPlacement.place")(function* (
    scope: ThreadScope,
    target: Target,
    runtimeMode: RuntimeMode,
    clientRequestId: string | undefined,
  ) {
    if (target.projectId !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          'environmentId "auto" finds this project\'s repository on each machine. Omit target.projectId, or name the environment.',
      });
    }
    const key =
      clientRequestId === undefined ? undefined : `${scope.requestNamespace}\n${clientRequestId}`;
    const earlier = key === undefined ? undefined : remembered.get(key);
    if (earlier !== undefined) return earlier;
    const chosen = yield* choose(scope, target, runtimeMode);
    if (key !== undefined) {
      remembered.set(key, chosen);
      if (remembered.size > MAX_REMEMBERED_REQUESTS) {
        remembered.delete(remembered.keys().next().value!);
      }
    }
    return chosen;
  });
};
