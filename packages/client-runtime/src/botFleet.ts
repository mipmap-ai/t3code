import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_FLEET_VERSION,
  type BotFleetInput,
  type BotFleetResult,
  type BotFleetWindow,
} from "@t3tools/contracts/botFleet";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTaskListResult, UltraBotIdentity } from "@t3tools/contracts/scheduledTask";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  evaluateBotFleetHealth,
  type BotFleetHealth,
  type BotHealthInstallation,
  type BotHostObservation,
  type BotHostReach,
} from "./botFleetHealth.ts";
import { groupBotsByIdentity } from "./botIdentity.ts";
import { isAuthorizationFailure } from "./rpc/client.ts";

export interface BotFleetQuery {
  /** `connected` is this client's link to the host; a host it cannot reach is stale, not offline. */
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
    /** Only Bots in these projects count; absent counts every Bot, empty counts none. */
    readonly projectIds?: readonly string[] | undefined;
  }[];
  readonly window: BotFleetWindow;
  /** IANA zone for day buckets, normally the viewer's. */
  readonly timeZone?: string | undefined;
}

export interface BotFleetHost {
  readonly environmentId: EnvironmentId;
  readonly reach: BotHostReach;
  /** The host's `botFeatures` versions; null when it predates them. */
  readonly fleetVersion: number | null;
  readonly configPatchVersion: number | null;
  /** This client holds the grant to patch, and the host takes patches. */
  readonly canPatch: boolean;
  /** A catalog or Fleet read this host owes is in flight, with no usable answer standing in. */
  readonly loading: boolean;
}

export interface BotFleetView extends BotFleetHealth {
  readonly hosts: readonly BotFleetHost[];
  /** Logical Bot ids that share a name but not an identity; they are never merged. */
  readonly nameMatches: readonly (readonly string[])[];
}

/** What the client holds for one environment. */
export interface BotFleetSource {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  /** Only Bots in these projects count; absent counts every Bot, empty counts none. */
  readonly projectIds?: readonly string[] | undefined;
  readonly catalog: AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>;
  /** Null when no read was asked of the host. */
  readonly fleet: AsyncResult.AsyncResult<BotFleetResult, unknown> | null;
  readonly canPatch: boolean;
}

/** The atoms a Fleet view reads; `createServerEnvironmentAtoms` provides them. */
export interface BotFleetAtomSources {
  readonly scheduledTasksLive: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>>;
  readonly botsFleet: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: BotFleetInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<BotFleetResult, unknown>>;
  readonly patchBotConfig: {
    readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  };
}

export const botFleetKey = (query: BotFleetQuery) =>
  JSON.stringify([
    [...query.environments]
      .sort((left, right) => (left.environmentId < right.environmentId ? -1 : 1))
      .map((entry) =>
        entry.projectIds === undefined
          ? [entry.environmentId, entry.connected]
          : [entry.environmentId, entry.connected, [...entry.projectIds].sort()],
      ),
    query.window,
    query.timeZone ?? null,
  ]);

function parseBotFleetKey(key: string): BotFleetQuery {
  const [environments, window, timeZone] = JSON.parse(key) as [
    [EnvironmentId, boolean, string[]?][],
    BotFleetWindow,
    string | null,
  ];
  return {
    environments: environments.map(([environmentId, connected, projectIds]) => ({
      environmentId,
      connected,
      ...(projectIds === undefined ? {} : { projectIds }),
    })),
    window,
    ...(timeZone === null ? {} : { timeZone }),
  };
}

/** The one Fleet read to ask of a host, at the newest version both sides speak; null if it has none. */
export function botFleetReadInput(
  catalog: ScheduledTaskListResult | undefined,
  query: Pick<BotFleetQuery, "window" | "timeZone">,
): BotFleetInput | null {
  const served = catalog?.botFeatures?.fleetVersion;
  if (served === undefined) return null;
  return {
    version: Math.min(BOT_FLEET_VERSION, served),
    window: query.window,
    ...(query.timeZone === undefined ? {} : { timeZone: query.timeZone }),
  };
}

/** Changes when a host's Bots or their revisions do, so a Fleet read never lags an edit for long. */
export function botFleetRefreshKey(
  catalog: AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>,
): string {
  const value = Option.getOrUndefined(AsyncResult.value(catalog));
  if (value === undefined) return "";
  const revisions = new Map(
    (value.botIdentities ?? []).map((identity) => [identity.botId, identity.revision]),
  );
  return (value.bots ?? [])
    .map((bot) => `${bot.id}:${revisions.get(bot.id) ?? ""}`)
    .sort()
    .join("\n");
}

function reachOf(source: BotFleetSource): BotHostReach {
  const { catalog } = source;
  if (AsyncResult.isFailure(catalog) && isAuthorizationFailure(catalog.cause)) return "denied";
  if (Option.isNone(AsyncResult.value(catalog))) return "unseen";
  return source.connected && AsyncResult.isSuccess(catalog) ? "live" : "stale";
}

function loadingOf(source: BotFleetSource, input: BotFleetInput | null, answered: boolean) {
  const { catalog, fleet } = source;
  if (!source.connected || AsyncResult.isFailure(catalog)) return false;
  if (AsyncResult.isInitial(catalog)) return true;
  if (input === null || fleet === null || answered) return false;
  return AsyncResult.isInitial(fleet) || (AsyncResult.isSuccess(fleet) && fleet.waiting);
}

/**
 * Joins each host's live catalog with its one Fleet read into Fleet health. Hosts are grouped by
 * stable Bot identity; a stale, denied or older host's counts are reported as gaps, never guessed.
 */
export function buildBotFleet(
  sources: readonly BotFleetSource[],
  query: Pick<BotFleetQuery, "window" | "timeZone">,
): BotFleetView {
  const installations: BotHealthInstallation[] = [];
  const identities = new Map<EnvironmentId, readonly UltraBotIdentity[] | undefined>();
  const observations = new Map<EnvironmentId, BotHostObservation>();
  const hosts: BotFleetHost[] = [];
  for (const source of sources) {
    const catalog = Option.getOrUndefined(AsyncResult.value(source.catalog));
    const reach = reachOf(source);
    const input = botFleetReadInput(catalog, query);
    // A failed refresh keeps its previous value, but that read no longer answers this window.
    const read =
      source.fleet !== null && AsyncResult.isSuccess(source.fleet) ? source.fleet.value : undefined;
    const answer =
      input !== null && read?.version === input.version && read.window === input.window
        ? read
        : undefined;
    observations.set(source.environmentId, {
      reach,
      fleet: input === null ? "unsupported" : (answer ?? "unavailable"),
    });
    const configPatchVersion = catalog?.botFeatures?.configPatchVersion ?? null;
    hosts.push({
      environmentId: source.environmentId,
      reach,
      fleetVersion: catalog?.botFeatures?.fleetVersion ?? null,
      configPatchVersion,
      canPatch: source.canPatch && configPatchVersion !== null,
      loading: loadingOf(source, input, answer !== undefined),
    });
    if (catalog === undefined) continue;
    identities.set(source.environmentId, catalog.botIdentities);
    for (const bot of catalog.bots ?? []) {
      if (source.projectIds !== undefined && !source.projectIds.includes(bot.projectId)) continue;
      installations.push({
        environmentId: source.environmentId,
        bot,
        triggers: catalog.tasks.filter((task) => task.botId === bot.id),
        fieldLinks:
          catalog.botIdentities?.find((identity) => identity.botId === bot.id)?.fieldLinks ?? [],
      });
    }
  }
  const grouped = groupBotsByIdentity(installations, identities);
  return {
    ...evaluateBotFleetHealth(grouped.bots, observations, query),
    hosts,
    nameMatches: grouped.nameMatches,
  };
}

/**
 * Reads the Fleet again on these hosts, for a run started or finished in this client. The Fleet
 * read otherwise refreshes only on edits and once a minute, so the Bot stayed "Idle" meanwhile.
 */
export function refreshBotFleetReads(
  registry: AtomRegistry.AtomRegistry,
  server: Pick<BotFleetAtomSources, "scheduledTasksLive" | "botsFleet">,
  query: Pick<BotFleetQuery, "window" | "timeZone">,
  environmentIds: readonly EnvironmentId[],
) {
  for (const environmentId of new Set(environmentIds)) {
    const catalog = registry.get(server.scheduledTasksLive({ environmentId, input: {} }));
    const input = botFleetReadInput(Option.getOrUndefined(AsyncResult.value(catalog)), query);
    if (input !== null) registry.refresh(server.botsFleet({ environmentId, input }));
  }
}

type BotFleetLiveThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "activeRunId" | "pendingRuntimeRequest"
>;

/**
 * Changes only when a run on the host starts or ends, or an approval or question opens or closes,
 * which are what move a Fleet read's active, queued and awaiting counts. Streaming and status
 * steps inside one run leave it alone.
 */
function botFleetLiveKey(threads: readonly BotFleetLiveThread[]): string {
  return threads
    .filter((thread) => thread.activeRunId !== null || thread.pendingRuntimeRequest !== null)
    .map(
      (thread) =>
        `${thread.id}:${thread.activeRunId ?? ""}:${thread.pendingRuntimeRequest ? 1 : 0}`,
    )
    .sort()
    .join("\n");
}

/** A host's synced thread shells, so a Fleet view sees a run stop or ask on any client. */
export interface BotFleetThreadSources {
  readonly environmentThreadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<readonly BotFleetLiveThread[]>;
}

/** Fleet views keyed by `botFleetKey`; each reads one catalog and at most one Fleet read per host. */
export function createBotFleetAtoms(server: BotFleetAtomSources, threads?: BotFleetThreadSources) {
  const liveKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      threads === undefined
        ? ""
        : botFleetLiveKey(get(threads.environmentThreadsAtom(environmentId))),
    ).pipe(Atom.withLabel(`bot-fleet:live:${environmentId}`)),
  );
  // Reads nothing itself, so it never rebuilds and its one subscription outlives Fleet updates.
  const liveRefreshAtom = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, BotFleetInput];
    return Atom.make((get) => {
      const fleet = server.botsFleet({ environmentId, input });
      get.subscribe(liveKeyAtom(environmentId), () => get.refresh(fleet));
    }).pipe(Atom.withLabel(`bot-fleet:live-refresh:${key}`));
  });
  return Atom.family((key: string) =>
    Atom.make((get) => {
      const query = parseBotFleetKey(key);
      const readFleet = (environmentId: EnvironmentId, input: BotFleetInput) => {
        // A run stopped or answered on another client re-reads this host now, not at the next
        // minute; only while a Fleet view is open, and only on that host's run transitions.
        if (threads !== undefined)
          get.mount(liveRefreshAtom(JSON.stringify([environmentId, input])));
        return get(server.botsFleet({ environmentId, input }));
      };
      const sources = query.environments.map((host): BotFleetSource => {
        const { environmentId, connected } = host;
        const catalog = get(server.scheduledTasksLive({ environmentId, input: {} }));
        const input = botFleetReadInput(Option.getOrUndefined(AsyncResult.value(catalog)), query);
        return {
          environmentId,
          connected,
          projectIds: host.projectIds,
          catalog,
          // A disconnected host is stale and never counted, so it needs no Fleet subscription.
          fleet: input === null || !connected ? null : readFleet(environmentId, input),
          canPatch: get(server.patchBotConfig.permissionAtom(environmentId)),
        };
      });
      return buildBotFleet(sources, query);
    }).pipe(Atom.withLabel(`bot-fleet:${key}`)),
  );
}
