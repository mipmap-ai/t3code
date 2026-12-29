import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type ProviderBilling,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { HOST_PRESSURE_KINDS, type HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { billingOf, keepsBilling } from "@t3tools/shared/providerBilling";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  providerOptionDescriptors,
  runtimeModeRank,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { type ProjectListRow, ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

const READ_TIMEOUT = "5 seconds";
const ACCEPT_TIMEOUT = "10 seconds";
/** Longer than the others, as it may fetch the branch the work starts from. */
const DESCRIBE_TIMEOUT = "15 seconds";
/** Work just placed does not show in its machine's readings yet, so it counts as a core and a GB. */
const SETTLING_MS = 60_000;
/** As in client load balancing: a machine that is often offline can leave mid-task. */
const OFTEN_OFFLINE_WEIGHT = 1 / 4;
const MAX_REMEMBERED_REQUESTS = 500;

type Scope = McpInvocationContext.McpInvocationScope;

/** Work that has not started yet, as it would run here. Another machine must offer the same. */
export interface Work {
  /** The project here whose repository it needs. Absent when it needs none. */
  readonly projectId?: ProjectId;
  /** What its new worktree branches from. Only a branch other machines can fetch may move. */
  readonly baseRef?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  /** Another machine would not apply these, so work that has any stays here. */
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}

/** The linked machine chosen for some work, and what to start there. */
export interface Destination {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly modelSelection: ModelSelection;
  /** The project there with the same repository. */
  readonly projectId?: ProjectId;
  /** The work's base as `<remote>/<branch>`. */
  readonly baseRef?: string;
}

/**
 * Chooses the machine for work nobody placed. It only chooses. Once work was sent to a machine it
 * must not start anywhere else unless that machine refused it: a launch that failed late may
 * still have started.
 */
export class AutoPlacement extends Context.Service<
  AutoPlacement,
  {
    /** The linked machine to run `work` on. Undefined keeps it here, as any failure to choose does. */
    readonly choose: (scope: Scope, work: Work) => Effect.Effect<Destination | undefined>;
  }
>()("t3/peer/AutoPlacement") {}

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
export const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/** Every project of a linked environment. */
export const listRemoteProjects = Effect.fn("AutoPlacement.listRemoteProjects")(function* (
  forwarding: PeerForwarding.PeerForwarding["Service"],
  scope: Scope,
  environmentId: EnvironmentId,
) {
  const projects: Array<ProjectListRow> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
      yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
        cursor,
        limit: 100,
      });
    projects.push(...listed.projects);
    cursor = listed.nextCursor;
  }
  return projects;
});

/** What was chosen for one request. Nothing else may read or write it meanwhile. */
export interface RequestRecord<Chosen, E = never> {
  readonly read: Effect.Effect<Chosen | undefined, E>;
  readonly write: (chosen: Chosen) => Effect.Effect<void, E>;
}

/**
 * Remembers what was chosen for each request, so a retry reaches the machine its first attempt
 * went to instead of running the work twice. Requests without an id are not remembered.
 */
export const makeRequestMemory = Effect.fn("AutoPlacement.makeRequestMemory")(function* <Chosen>() {
  const remembered = new Map<string, Chosen>();
  const oneAtATime = yield* KeyedLock.make<string>();
  return <A, E, R>(
    scope: Scope,
    clientRequestId: string | undefined,
    use: (record: RequestRecord<Chosen>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    if (clientRequestId === undefined) {
      return use({ read: Effect.undefined, write: () => Effect.void });
    }
    const key = `${scope.requestNamespace}\n${clientRequestId}`;
    // One at a time per request, so one sent twice at once is placed once.
    return oneAtATime.withLock(
      key,
      use({
        read: Effect.sync(() => remembered.get(key)),
        write: (chosen) =>
          Effect.sync(() => {
            remembered.set(key, chosen);
            if (remembered.size > MAX_REMEMBERED_REQUESTS) {
              remembered.delete(remembered.keys().next().value!);
            }
          }),
      }),
    );
  };
});

interface MachineLoad {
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
 * Where work may go, best first, ending with this machine: only linked machines that beat it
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

/** A machine that cannot take the work, which is only logged: the next one is asked instead. */
const cannotTake = (message: string) =>
  new OrchestratorMcpFailure({ code: "provider_unavailable", message });

/** Another machine lists its models by slug, while a thread may name one by an alias. */
const listedModel = (provider: ServerProvider, model: string) =>
  (
    provider.models.find(({ slug }) => slug === model) ??
    provider.models.find(({ aliases }) =>
      aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
    )
  )?.slug ?? model;

/**
 * Where a project sits in its repository, `""` at the root. As in the project list, one whose
 * place is unknown counts as the root.
 */
const pathInRepository = (
  workspaceRoot: string,
  { rootPath }: Pick<RepositoryIdentity, "rootPath">,
) =>
  rootPath === undefined || !isSameOrInsideProjectPath(rootPath, workspaceRoot)
    ? ""
    : normalizeProjectPathForComparison(workspaceRoot)
        .slice(normalizeProjectPathForComparison(rootPath).length)
        .replaceAll("\\", "/")
        .replace(/^\/+/, "");

/**
 * Whether a remote means the same repository on both sides. A checkout of a fork and one of its
 * parent share a `canonicalKey`, yet `origin/main` is different code in each. A listed project may
 * leave out its `locator`, and then nothing shows they match.
 */
const haveSameRemotes = (
  here: RepositoryIdentity,
  there: NonNullable<ProjectListRow["repositoryIdentity"]>,
) =>
  there.canonicalKey === here.canonicalKey &&
  there.locator?.remoteName === here.locator.remoteName &&
  there.origin?.canonicalKey === here.origin?.canonicalKey;

/** What `asked` answers in time. Anything else is logged and only rules that machine out. */
const orRuledOut = <A>(
  environmentId: EnvironmentId,
  limit: typeof ACCEPT_TIMEOUT | typeof DESCRIBE_TIMEOUT,
  asked: Effect.Effect<A, OrchestratorMcpFailure | GitCommandError>,
) =>
  asked.pipe(
    Effect.timeoutOption(limit),
    Effect.map(Option.getOrUndefined),
    Effect.tapError(({ message }) =>
      Effect.logDebug("auto-placement.refused", { environmentId, message }),
    ),
    Effect.orElseSucceed(() => undefined),
  );

/** Names are portable across checkouts. Only ordinary directories can be matched this way. */
export const dataFolderNames = Effect.fn("AutoPlacement.dataFolderNames")(function* (
  fs: FileSystem.FileSystem,
  project: Project,
) {
  const folders = project.trackedFolders ?? [];
  const names = folders.map((folder) => folder.name).sort();
  if (new Set(names).size !== names.length || folders.some((folder) => folder.discovered))
    return undefined;
  const available = yield* Effect.forEach(
    folders,
    ({ path }) =>
      Effect.gen(function* () {
        return (yield* fs.stat(path)).type === "Directory" && !(yield* fs.exists(`${path}/.git`));
      }).pipe(Effect.orElseSucceed(() => false)),
    { concurrency: 8 },
  );
  return available.every(Boolean) ? names : undefined;
});

/** What another machine has to match to run the work as this one would. */
interface WorkHere {
  readonly provider: ServerProvider;
  readonly model: string;
  readonly billing: ProviderBilling | null;
  readonly repository?: {
    readonly identity: RepositoryIdentity;
    readonly dataFolders?: ReadonlyArray<string>;
    readonly path: string;
    readonly baseRef?: string;
  };
}

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const host = yield* HostResources.HostResources;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const settings = yield* ServerSettings.ServerSettingsService;
  const usageLimitSources = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);

  const settling: Array<{ readonly environmentId: EnvironmentId; readonly until: number }> = [];

  const readHere = Effect.fn("AutoPlacement.readHere")(function* (environmentId: EnvironmentId) {
    const [resources, pressure, { alwaysOn }] = yield* Effect.all(
      [host.read, host.readPressure, environment.getDescriptor],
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
    scope: Scope,
    runtimeMode: RuntimeMode,
  ) {
    if (scope.linkedEnvironments === false) return [];
    // A caller that may not use links, or a policy that turns them off, leaves this machine.
    const links = yield* forwarding.links(scope).pipe(
      Effect.map((listed) => listed.links),
      Effect.orElseSucceed(() => []),
    );
    const readings = yield* Effect.forEach(
      links.filter(
        ({ status, access }) =>
          status === "reachable" &&
          access !== "read-only" &&
          // A narrower link would run the work in a mode that stops for approvals.
          runtimeModeRank(access) >= runtimeModeRank(runtimeMode),
      ),
      ({ environmentId, label }) =>
        forwarding
          .call(scope, EnvironmentToolkit.tools.t3_environment_read, environmentId, {})
          .pipe(
            Effect.timeoutOption(READ_TIMEOUT),
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
            Effect.map((read) =>
              read?.machine === undefined || read.takesAutoTasks === undefined
                ? []
                : [{ ...read.machine, environmentId, label, alwaysOn: read.alwaysOn }],
            ),
          ),
      { concurrency: "unbounded" },
    );
    return readings.flat();
  });

  const describeRepository = Effect.fn("AutoPlacement.describeRepository")(function* (
    projectId: ProjectId,
    baseRef: string | undefined,
  ) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when cold.
    const identity =
      project === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(project.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    if (project === undefined || identity === null) {
      return yield* cannotTake("This project has no repository another machine could have.");
    }
    const cwd = project.workspaceRoot;
    const root = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const repository = { identity, path: pathInRepository(root, identity) };
    if (baseRef === undefined) return repository;
    const dataFolders = yield* dataFolderNames(fileSystem, project);
    if (dataFolders === undefined) {
      return yield* cannotTake("Its worktree also holds repositories that may differ elsewhere.");
    }
    const remote = yield* git.resolveWorktreeBaseRemote({ cwd, refName: baseRef });
    const isShared =
      remote !== null &&
      (remote.remoteName === identity.locator.remoteName ||
        (remote.remoteName === "origin" && identity.origin !== undefined));
    const fetched = isShared
      ? yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseRef, remote })
      : null;
    if (fetched === null) {
      return yield* cannotTake("The branch it starts from is not published for other machines.");
    }
    return { ...repository, dataFolders, baseRef: fetched.remoteRefName };
  });

  const describeHere = Effect.fn("AutoPlacement.describeHere")(function* (work: Work) {
    const provider = (yield* providers.getProviders).find(
      ({ instanceId }) => instanceId === work.modelSelection.instanceId,
    );
    if (provider === undefined) return yield* cannotTake("This machine lost the provider.");
    const model = listedModel(provider, work.modelSelection.model);
    const sources = Option.isSome(usageLimitSources) ? yield* usageLimitSources.value.current : [];
    return {
      provider,
      model,
      billing: billingOf(provider, sources, model),
      ...(work.projectId === undefined
        ? {}
        : { repository: yield* describeRepository(work.projectId, work.baseRef) }),
    } satisfies WorkHere;
  });

  /** The work as that machine would run it, or a failure when it cannot run the same. */
  const accept = Effect.fn("AutoPlacement.accept")(function* (
    scope: Scope,
    machine: { readonly environmentId: EnvironmentId; readonly label: string },
    { modelSelection, runtimeMode }: Work,
    here: WorkHere,
  ) {
    const { environmentId, label } = machine;
    const there = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {
      search: here.model,
    });
    const provider = there.providers.find(
      (candidate) =>
        candidate.providerInstanceId === modelSelection.instanceId &&
        candidate.driverKind === here.provider.driver &&
        candidate.canRunChildTask,
    );
    const model = provider?.models.find(({ id }) => id === here.model);
    if (
      provider === undefined ||
      model === undefined ||
      provider.runtimeModes?.includes(runtimeMode) === false ||
      runtimeModeRank(there.runtimeMode) < runtimeModeRank(runtimeMode)
    ) {
      return yield* cannotTake("It does not offer this provider, model and mode.");
    }
    if (!keepsBilling(here.billing, provider.billing) || model.usedUp) {
      return yield* cannotTake("The work would be paid for differently, or its plan is used up.");
    }
    const options = modelSelection.options ?? [];
    const picksAgentMode =
      withoutAgentModePicks(options, providerOptionDescriptors(here.provider))?.length !==
      options.length;
    if (
      // Only full access may pick an agent's own mode, and that machine sees no earlier pick.
      (picksAgentMode && there.runtimeMode !== "full-access") ||
      !options.every(({ id, value }) =>
        model.options?.some((offered) => offered.id === id && offered.values.includes(value)),
      )
    ) {
      return yield* cannotTake("It does not take the same options.");
    }
    const destination = {
      environmentId,
      label,
      modelSelection: { ...modelSelection, model: here.model },
    };
    if (here.repository === undefined) return destination;
    const { identity, path, baseRef } = here.repository;
    const [project, ...others] = (yield* listRemoteProjects(
      forwarding,
      scope,
      environmentId,
    )).filter(
      ({ repositoryIdentity, workspaceRoot }) =>
        repositoryIdentity &&
        haveSameRemotes(identity, repositoryIdentity) &&
        pathInRepository(workspaceRoot, repositoryIdentity) === path,
    );
    if (project === undefined || others.length > 0) {
      return yield* cannotTake("It does not have exactly one project with this repository.");
    }
    const required = here.repository.dataFolders;
    if (required?.length) {
      const peer = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_project_read,
        environmentId,
        {
          projectId: project.id,
        },
      );
      const available = peer.dataFolderNames;
      if (
        available === undefined ||
        required.length !== available.length ||
        required.some((name, i) => name !== available[i])
      ) {
        return yield* cannotTake("The project does not have the same data folders.");
      }
    }
    return {
      ...destination,
      projectId: project.id,
      ...(baseRef === undefined ? {} : { baseRef }),
    };
  });

  const choose: AutoPlacement["Service"]["choose"] = Effect.fn("AutoPlacement.choose")(
    function* (scope, work) {
      if (!threadToolOverridesEqual(work.toolOverrides, undefined)) return undefined;
      const linked = yield* readLinked(scope, work.runtimeMode);
      if (linked.length === 0) return undefined;
      const here = yield* readHere(scope.environmentId);
      const neverAuto = yield* settings.getSettings.pipe(
        Effect.map((current) => current.neverAuto === true),
        Effect.orElseSucceed(() => false),
      );
      const describedHere = yield* Effect.cached(
        orRuledOut(scope.environmentId, DESCRIBE_TIMEOUT, describeHere(work)),
      );
      // A peer may take seconds to decline. Other projects can claim the next machine meanwhile.
      const remaining = new Map(linked.map((machine) => [machine.environmentId, machine]));
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        while (settling.length > 0 && settling[0]!.until <= now) settling.shift();
        const environmentId = rankMachines(
          here,
          [...remaining.values()],
          (id) => settling.filter(({ environmentId }) => environmentId === id).length,
          neverAuto,
        )[0]!;
        const hold = { environmentId, until: now + SETTLING_MS };
        settling.push(hold);
        const machine = remaining.get(environmentId);
        if (machine === undefined) return undefined;
        remaining.delete(environmentId);
        const accepted = yield* describedHere.pipe(
          Effect.flatMap((described) =>
            described === undefined
              ? Effect.undefined
              : orRuledOut(environmentId, ACCEPT_TIMEOUT, accept(scope, machine, work, described)),
          ),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit) && exit.value !== undefined) return;
              const held = settling.indexOf(hold);
              if (held !== -1) settling.splice(held, 1);
            }),
          ),
        );
        if (accepted !== undefined) return accepted;
      }
    },
  );

  return AutoPlacement.of({ choose });
});

export const layer = Layer.effect(AutoPlacement, make);
