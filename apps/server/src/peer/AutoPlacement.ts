import {
  EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressureLevel,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import type * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import type * as ServerSettings from "../serverSettings.ts";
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

/** The provider, model and mode the task would have here. Another machine must offer the same. */
export interface TaskHere {
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  /** Set when the model asked for named one of its options, such as `-high`. */
  readonly options?: Target["options"];
  readonly runtimeMode: RuntimeMode;
}

export interface Placement {
  readonly target: Target;
  readonly runtimeMode?: RuntimeMode;
}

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
 * come before it, or all of them when this one is set to Never auto. A linked machine that is
 * stalling already is never one of them, nor is one set to Never auto (it reports no
 * `takesAutoTasks`).
 */
function rankMachines(
  here: MachineLoad,
  linked: ReadonlyArray<MachineLoad>,
  settling: (id: EnvironmentId) => number,
  hereNeverAuto: boolean,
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
        (hereNeverAuto ||
          pressure < own.pressure ||
          (pressure === own.pressure && room > own.room)),
    )
    .sort((left, right) => left.pressure - right.pressure || right.room - left.room)
    .map(({ id }) => id)
    .concat(own.id);
}

/**
 * Resolves `auto` before a task is delegated. It only chooses: once a machine is chosen, the
 * delegation succeeds or fails there, since a launch that failed late may still have started.
 */
export const make = Effect.fn("AutoPlacement.make")(function* (deps: {
  readonly host: HostResources.HostResources["Service"];
  readonly environment: ServerEnvironment.ServerEnvironment["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly forwarding: PeerForwarding.PeerForwarding["Service"];
  /** The target as that machine would run it, or a failure when it cannot take the task. */
  readonly accept: (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    task: TaskHere,
  ) => Effect.Effect<RemoteTarget, OrchestratorMcpFailure>;
}) {
  const settling: Array<{ readonly environmentId: EnvironmentId; readonly until: number }> = [];
  // A retry must reach the machine its first attempt went to, or the task would run twice.
  // Recorded tasks are read from the thread; this covers a launch not recorded yet.
  const remembered = new Map<string, Placement>();
  const oneAtATime = yield* KeyedLock.make<string>();

  const readHere = Effect.fn("AutoPlacement.readHere")(function* (environmentId: EnvironmentId) {
    const [resources, pressure, { alwaysOn }] = yield* Effect.all(
      [deps.host.read, deps.host.readPressure, deps.environment.getDescriptor],
      { concurrency: "unbounded" },
    );
    // Rounded as t3_environment_read reports them, so equal machines tie.
    return {
      environmentId,
      pressure,
      cpuCount: resources.cpuCount,
      cpuUsedPercent:
        resources.cpuUtilization === null ? null : Math.round(resources.cpuUtilization * 100),
      memoryAvailableGb: Math.round(resources.availableMemoryBytes / 1e8) / 10,
      alwaysOn,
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
              read?.machine === undefined || read.takesAutoTasks === undefined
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
    local: Target,
    task: TaskHere,
  ) {
    const linked = yield* readLinked(scope, task.runtimeMode);
    if (linked.length === 0) return { target: local };
    const here = yield* readHere(scope.environmentId);
    const neverAuto = yield* deps.settings.getSettings.pipe(
      Effect.map((settings) => settings.neverAuto === true),
      Effect.orElseSucceed(() => false),
    );
    const now = yield* Clock.currentTimeMillis;
    while (settling.length > 0 && settling[0]!.until <= now) settling.shift();
    const ranked = rankMachines(
      here,
      linked,
      (id) => settling.filter(({ environmentId }) => environmentId === id).length,
      neverAuto,
    );
    for (const environmentId of ranked) {
      // Held before asking, so tasks delegated together spread out.
      const hold = { environmentId, until: now + SETTLING_MS };
      settling.push(hold);
      if (environmentId === scope.environmentId) return { target: local };
      const accepted = yield* deps.accept(scope, environmentId, task).pipe(
        Effect.timeoutOption(ACCEPT_TIMEOUT),
        Effect.map(Option.getOrUndefined),
        Effect.tapError((refusal) =>
          Effect.logDebug("auto-placement.refused", { environmentId, code: refusal.code }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      if (accepted !== undefined) {
        return {
          target: {
            ...local,
            ...accepted,
            ...(task.options === undefined ? {} : { options: task.options }),
          },
          runtimeMode: task.runtimeMode,
        };
      }
      const held = settling.indexOf(hold);
      if (held !== -1) settling.splice(held, 1);
    }
    return { target: local };
  });

  return Effect.fn("AutoPlacement.place")(function* (
    scope: ThreadScope,
    target: Target,
    request: {
      readonly clientRequestId: string | undefined;
      /** Where a task with this request id was started already. */
      readonly recorded: Effect.Effect<Target | undefined, OrchestratorMcpFailure>;
      /** Undefined when only this machine may run it. */
      readonly task: Effect.Effect<TaskHere | undefined, OrchestratorMcpFailure>;
    },
  ) {
    const { environmentId: _auto, ...local } = target;
    if (target.projectId !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          'environmentId "auto" finds this project\'s repository on each machine. Omit target.projectId, or name the environment.',
      });
    }
    const placeNew = Effect.gen(function* () {
      const task = yield* request.task;
      return task === undefined ? { target: local } : yield* choose(scope, local, task);
    });
    if (request.clientRequestId === undefined) return yield* placeNew;
    const key = `${scope.requestNamespace}\n${request.clientRequestId}`;
    // One at a time per request, so one sent twice at once is placed once.
    return yield* oneAtATime.withLock(
      key,
      Effect.gen(function* () {
        const earlier = remembered.get(key);
        if (earlier !== undefined) return earlier;
        const recorded = yield* request.recorded;
        const placement: Placement =
          recorded === undefined ? yield* placeNew : { target: { ...local, ...recorded } };
        remembered.set(key, placement);
        if (remembered.size > MAX_REMEMBERED_REQUESTS) {
          remembered.delete(remembered.keys().next().value!);
        }
        return placement;
      }),
    );
  });
});
