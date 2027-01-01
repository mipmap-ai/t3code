/**
 * Auto: picks the provider whose weekly allowance is furthest behind pace, and says when a thread
 * that runs on Auto has to move to another one.
 *
 * @module AutoProvider
 */
import {
  type AutoProviderLevel,
  type ModelSelection,
  type ModelSelectionAuto,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { usageReports } from "@t3tools/provider-core/server/usageLimits";
import {
  autoLevelOf,
  autoRouteKeys,
  canRunAuto,
  chooseAutoRoute,
  distinctAutoRoutes,
  isAutoRouteSpent,
  isAutoSelection,
  readAutoRoute,
  scoredAutoAccounts,
  withAutoLevel,
  type AutoAccount,
  type AutoChoice,
  type AutoRoute,
} from "@t3tools/shared/autoProvider";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { billingOf } from "@t3tools/shared/providerBilling";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import { exhaustedUsageWindow, isProxied } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { bannedModelMessage } from "../modelRouting/bans.ts";
import * as ModelRoutingLedger from "../modelRouting/ledgerService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { modelLabel, providerDimensions } from "../telemetry/ProviderDimensions.ts";
import { REFILL_POLL_MS, readAccounts } from "../usage/UsageLimitRefill.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const MINUTE = 60_000;
/** A reading older than this is renewed without waiting for it. */
const REFRESH_AFTER_MS = 5 * MINUTE;
const WAIT = "5 seconds";
/** Nobody watches a scheduled start. */
const PATIENT_WAIT = "30 seconds";
/** How long a new thread counts as use that no reading shows yet. */
const RECENT_PICK_MS = 30 * MINUTE;
const MAX_REMEMBERED = 1_000;
const HUBS = "hubs";

export type AutoSurface =
  | "new_thread"
  | "thread"
  | "agent_launch"
  | "delegate"
  | "workflow"
  | "scheduled"
  | "recovery";

/** Every subscription is used up, or none could be read. */
export class AutoProviderUnavailableError extends Schema.TaggedError<AutoProviderUnavailableError>()(
  "AutoProviderUnavailableError",
  {
    reason: Schema.Literals(["spent", "unreadable"]),
    reopensAt: Schema.NullOr(Schema.Number),
  },
) {
  override get message(): string {
    if (this.reason === "unreadable") {
      return "Auto could not read how much of any subscription is left. Pick a model, or check Settings → Providers.";
    }
    return this.reopensAt === null
      ? "Every subscription is used up. Pick a model, or try again after one resets."
      : `Every subscription is used up; the first resets at ${resetTime(this.reopensAt)}.`;
  }
}

const resetTime = (at: number) =>
  DateTime.formatLocal(DateTime.makeUnsafe(at), {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });

interface AutoWork {
  readonly surface: AutoSurface;
  readonly projectId: ProjectId | null;
  readonly runtimeMode: RuntimeMode;
  readonly threadId?: ThreadId | undefined;
  /** Waits longer for a missing reading, since nobody is watching. */
  readonly patient?: boolean | undefined;
}

export interface AutoPickInput extends AutoWork {
  /** The Auto selection as it was sent. */
  readonly requested: ModelSelection;
  /** For metrics: how Auto came to be used, when the selection does not say. */
  readonly request?: ModelSelectionAuto["request"];
  /** What would run without Auto. Defaults to the project's default model. */
  readonly inherited?: ModelSelection | undefined;
  /** The thread has a running turn, so it keeps its provider while that one can serve it. */
  readonly isRunning?: boolean | undefined;
  /** Two attempts at one request get one choice. */
  readonly requestKey?: string | undefined;
}

/** Work an agent hands on without naming a provider or model. */
export interface AutoAgentInput extends AutoWork {
  readonly inherited: ModelSelection;
  readonly level?: AutoProviderLevel | undefined;
  readonly parentThreadId?: ThreadId | undefined;
  readonly requestKey: string;
}

export interface AutoMoveInput extends AutoWork {
  readonly threadId: ThreadId;
  /** The thread's selection, which Auto chose. */
  readonly selection: ModelSelection;
}

type RefreshResult = "fresh" | "background" | "waited_ok" | "waited_timeout";
type AutoReason =
  | "best_pace"
  | "only_candidate"
  | "best_low"
  | "person_kept"
  | "ran_out"
  | "spent"
  | "unreadable";

export interface AutoOverride {
  readonly threadId: ThreadId;
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  readonly by: "person" | "agent";
}

/** What was known when a run's provider was picked, for the metrics of that run. */
export interface AutoPickFacts {
  readonly reason: AutoReason;
  readonly refresh: RefreshResult;
  readonly weeklyLeft: number | null;
  readonly sessionLeft: number | null;
  readonly readingAgeMins: number | null;
  readonly recentPicks: number;
}

export class AutoProvider extends Context.Reference<{
  readonly pick: (
    input: AutoPickInput,
  ) => Effect.Effect<ModelSelection, AutoProviderUnavailableError>;
  /** Null when the work should inherit its model as before. */
  readonly forAgent: (input: AutoAgentInput) => Effect.Effect<ModelSelection | null>;
  /** Whether work started from this thread may go to Auto when it names no model. */
  readonly isAgentDefault: (input: {
    readonly projectId: ProjectId | null;
    readonly parentThreadId?: ThreadId | undefined;
  }) => Effect.Effect<boolean>;
  /**
   * Where an Auto thread has to go before its next turn, or null when it stays. Fails when staying
   * would start to charge per use and no subscription has room.
   */
  readonly move: (
    input: AutoMoveInput,
  ) => Effect.Effect<ModelSelection | null, AutoProviderUnavailableError>;
  /** An Auto selection at another level, on the model it already has. */
  readonly atLevel: (
    selection: ModelSelection,
    level: AutoProviderLevel,
  ) => Effect.Effect<ModelSelection>;
  /** Names the thread a request started, which is often chosen after its provider. */
  readonly started: (input: {
    readonly requestKey: string;
    readonly threadId: ThreadId;
  }) => Effect.Effect<void>;
  /** The facts of the pick this run is the first to use. */
  readonly takeFacts: (input: {
    readonly threadId: ThreadId;
    readonly selection: ModelSelection;
  }) => Effect.Effect<AutoPickFacts | null>;
  /** The provider kind Auto would pick from the readings at hand. */
  readonly wouldPick: (
    input: Pick<AutoWork, "projectId" | "runtimeMode">,
  ) => Effect.Effect<string | null>;
  /** Which of these are subscriptions with room, by readings fresh enough to start work on. */
  readonly areReady: (
    selections: ReadonlyArray<ModelSelection>,
  ) => Effect.Effect<ReadonlyArray<boolean>>;
  /** Counts a thread taken off Auto. Returns before it is recorded. */
  readonly overridden: (input: AutoOverride) => Effect.Effect<void>;
}>("t3/provider/AutoProvider", {
  defaultValue: () => ({
    pick: () =>
      Effect.fail(new AutoProviderUnavailableError({ reason: "unreadable", reopensAt: null })),
    forAgent: () => Effect.succeed(null),
    isAgentDefault: () => Effect.succeed(false),
    move: () => Effect.succeed(null),
    atLevel: (selection) => Effect.succeed(selection),
    started: () => Effect.void,
    takeFacts: () => Effect.succeed(null),
    wouldPick: () => Effect.succeed(null),
    areReady: (selections) => Effect.succeed(selections.map(() => false)),
    overridden: () => Effect.void,
  }),
}) {}

interface Survey {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly routes: ReadonlyArray<AutoRoute>;
  readonly routeOf: (selection: ModelSelection | null | undefined) => AutoRoute | undefined;
  /** Whether a saved model may stand in when no usage can be read. */
  readonly mayStandIn: (selection: ModelSelection) => boolean;
  /** Whether the thread's own provider can no longer serve it. */
  readonly isOver: (selection: ModelSelection) => boolean;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
}

const catalogSlug = (provider: ServerProvider | undefined, model: string) =>
  provider?.models.find(({ slug, aliases }) => slug === model || aliases?.includes(model))?.slug ??
  model;

/** When the instance's own weekly limit was last measured; a token tick does not count. */
export const ownReadAt = (provider: ServerProvider) => {
  const times = usageReports(provider).flatMap(({ usageLimits }) =>
    usageLimits?.windows.some(({ kind }) => kind === "weekly")
      ? [Date.parse(usageLimits.checkedAt)]
      : [],
  );
  const newest = Math.max(...times);
  return Number.isFinite(newest) ? newest : null;
};

const capabilitiesOf = (provider: ServerProvider | undefined, model: string) =>
  provider?.models.find(({ slug }) => slug === catalogSlug(provider, model))?.capabilities;

const isSignedOut = (provider: ServerProvider | undefined) =>
  !provider ||
  !provider.enabled ||
  !provider.installed ||
  provider.auth.status === "unauthenticated";

const runsIn = ({ supportedRuntimeModes }: ServerProvider, mode: RuntimeMode) =>
  !supportedRuntimeModes?.length || supportedRuntimeModes.includes(mode);

const average = (values: ReadonlyArray<number | null>) => {
  const known = values.filter((value) => value !== null);
  return known.length === 0
    ? null
    : Math.round(known.reduce((sum, value) => sum + value, 0) / known.length);
};

function measured(accounts: ReadonlyArray<AutoAccount>, now: number) {
  const reset = average(
    accounts.map(({ sessionResetsAt }) =>
      sessionResetsAt === null ? null : sessionResetsAt - now,
    ),
  );
  const age = average(accounts.map(({ readAt }) => (readAt === null ? null : now - readAt)));
  return {
    weeklyLeft: average(accounts.map(({ weeklyLeft }) => weeklyLeft)),
    weekLeft: average(accounts.map(({ weekLeft }) => weekLeft)),
    sessionLeft: average(accounts.map(({ sessionLeft }) => sessionLeft)),
    sessionResetMins: reset === null ? null : Math.max(0, Math.round(reset / MINUTE)),
    readingAgeMins: age === null ? null : Math.round(age / MINUTE),
  };
}

const make = Effect.gen(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const limitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const ledger = yield* ModelRoutingLedger.ModelRoutingLedgerService;
  const manifest = yield* ModelManifest.ModelManifest;
  const analytics = yield* AnalyticsService.AnalyticsService;
  const scope = yield* Effect.scope;

  const choices = new Map<string, ModelSelection | null>();
  const oneAtATime = yield* KeyedLock.make<string>();
  const refreshes = new Map<
    string,
    { readonly startedAt: number; readonly done: Deferred.Deferred<void> }
  >();
  let recentPicks: ReadonlyArray<{ readonly key: string; readonly at: number }> = [];
  /** Threads whose wait for a provider is recorded; the recovery worker asks again every 5 minutes. */
  const stuckThreads = new Map<ThreadId, true>();
  /** Threads already reported as taken off Auto since it was last turned on. */
  const overriddenThreads = new Map<ThreadId, true>();
  /** By thread, or by request until its thread is named. */
  const pickFacts = new Map<
    string,
    { readonly selection: ModelSelection; readonly facts: AutoPickFacts }
  >();

  /** Since when each instance has used its login. */
  const logins = new Map<ProviderInstanceId, { readonly key: string; readonly since: number }>();
  const spentAccounts = new Set<string>();
  /** When a spent account was last seen with room again, by route and model. */
  const refilledAt = new Map<string, number>();

  /** The models Auto may use on a provider, best first: the starred ones, then its default. */
  const modelsOf = (
    provider: ServerProvider,
    settings: ServerSettings,
    isBanned: (selection: Pick<ModelSelection, "instanceId" | "model">) => boolean,
  ) => {
    const preferences = settings.providerModelPreferences?.[provider.instanceId];
    const order = preferences?.modelOrder ?? [];
    const rank = (slug: string) => (order.includes(slug) ? order.indexOf(slug) : order.length);
    const visible = provider.models
      .filter(({ slug, isCustom }) => isCustom || !preferences?.hiddenModels?.includes(slug))
      .toSorted((left, right) => rank(left.slug) - rank(right.slug));
    const allowed = (visible.length > 0 ? visible : provider.models).filter(
      ({ slug }) => !isBanned({ instanceId: provider.instanceId, model: slug }),
    );
    const starred = (settings.favorites ?? [])
      .filter((favorite) => favorite.provider === provider.instanceId)
      .map((favorite) => resolveModelFavoriteSlug([provider], favorite))
      .filter((slug) => allowed.some((model) => model.slug === slug));
    const fallback = allowed[0]?.slug;
    return [
      ...starred.map((model) => ({ model, isStarred: true })),
      ...(fallback === undefined || starred.includes(fallback)
        ? []
        : [{ model: fallback, isStarred: false }]),
    ];
  };

  /** Notes a changed login and an account that got its allowance back. Reads nothing from disk. */
  const noteReadings = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* limitSources.current;
    const settings = yield* serverSettings.getSettings;
    const keyOf = autoRouteKeys(providers);
    for (const provider of providers.filter(canRunAuto)) {
      const key = keyOf(provider);
      const known = logins.get(provider.instanceId);
      // Before its first check a login has no account to name.
      const isNamed = key !== `login:${provider.instanceId}`;
      if (isNamed && known?.key !== key) {
        logins.set(provider.instanceId, { key, since: known === undefined ? 0 : now });
      }
      for (const { model } of modelsOf(provider, settings, () => false)) {
        for (const { account, state } of readAccounts(provider, sources, model, 0, now)) {
          const id = `${key}\n${model}\n${account}`;
          if (state === "spent") spentAccounts.add(id);
          else if (spentAccounts.delete(id)) refilledAt.set(`${key}\n${model}`, now);
        }
      }
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  yield* Stream.merge(providerRegistry.streamChanges, limitSources.streamChanges).pipe(
    Stream.runForEach(() => noteReadings),
    Effect.forkScoped,
  );
  yield* noteReadings;

  const banCheck = Effect.gen(function* () {
    const snapshot = yield* ledger.getActiveSnapshot;
    if (snapshot === null || snapshot.overrides.bans.length === 0) return () => false;
    const providers = yield* providerRegistry.getProviders;
    const current = yield* manifest.current;
    return (selection: Pick<ModelSelection, "instanceId" | "model">) =>
      bannedModelMessage({ snapshot, providers, manifest: current }, selection) !== null;
  });

  const survey = Effect.fn("AutoProvider.survey")(function* (
    input: Pick<AutoWork, "projectId" | "runtimeMode" | "threadId">,
  ): Effect.fn.Return<Survey> {
    const now = yield* Clock.currentTimeMillis;
    const saved = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const settings = resolveProjectSettings(saved, input.projectId).settings;
    const providers = yield* providerRegistry.getProviders;
    const sources: UsageLimitSourceSnapshots = yield* limitSources.current;
    const capable = new Set(yield* adapters.list());
    const isBanned = yield* banCheck;
    const refusals = yield* projections
      .getUsageLimitRefusals(now)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Auto could not read which providers refused work", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
    recentPicks = recentPicks.filter(({ at }) => now - at < RECENT_PICK_MS);

    const keyOf = autoRouteKeys(providers);
    const byId = new Map(providers.map((provider) => [provider.instanceId, provider]));
    const modelKey = (instanceId: ProviderInstanceId, model: string) => {
      const provider = byId.get(instanceId);
      return provider && `${keyOf(provider)}\n${catalogSlug(provider, model)}`;
    };
    const standing = refusals.filter(
      ({ instanceId, refusedAt }) => (logins.get(instanceId)?.since ?? 0) <= refusedAt,
    );
    const isRefilled = ({ instanceId, model, refusedAt }: (typeof refusals)[number]) =>
      (refilledAt.get(modelKey(instanceId, model) ?? "") ?? 0) > refusedAt;
    // Refusals come newest first. In this thread only the latest one may end early.
    const own = standing
      .filter(({ threadId }) => threadId === input.threadId)
      .filter((refusal, index) => index > 0 || !isRefilled(refusal));
    const refusedUntil = (provider: ServerProvider, model: string) => {
      const here = own.find(({ instanceId }) => {
        const refusing = byId.get(instanceId);
        return refusing !== undefined && keyOf(refusing) === keyOf(provider);
      });
      if (here) return here.until;
      const key = modelKey(provider.instanceId, model);
      const latest = standing.find(
        (refusal) => modelKey(refusal.instanceId, refusal.model) === key,
      );
      const isOver =
        !latest ||
        isRefilled(latest) ||
        latest.ranSince.some((run) => modelKey(run.instanceId, run.model) === key);
      return isOver ? null : latest.until;
    };
    const readRoute = (provider: ServerProvider, model: string, isStarred: boolean) =>
      readAutoRoute(
        {
          provider,
          model,
          key: keyOf(provider),
          isStarred,
          sources,
          readAt: ownReadAt(provider),
          recentPicks: recentPicks.filter(({ key }) => key === keyOf(provider)).length,
          refusedUntil: refusedUntil(provider, model),
        },
        now,
      );
    const mayRunHere = (provider: ServerProvider) =>
      runsIn(provider, input.runtimeMode) &&
      resolveProjectProviderInstanceEnabled(saved, input.projectId, provider.instanceId);
    const isAllowed = (provider: ServerProvider) =>
      capable.has(provider.instanceId) && mayRunHere(provider);
    const routeOf: Survey["routeOf"] = (selection) => {
      const provider = selection ? byId.get(selection.instanceId) : undefined;
      return selection && provider ? readRoute(provider, selection.model, false) : undefined;
    };
    return {
      settings,
      providers,
      routes: providers
        .filter((provider) => canRunAuto(provider) && isAllowed(provider))
        .flatMap((provider) => {
          const routes = modelsOf(provider, settings, isBanned).map(({ model, isStarred }) =>
            readRoute(provider, model, isStarred),
          );
          return routes.find(({ excluded }) => excluded === null) ?? routes[0] ?? [];
        }),
      routeOf,
      mayStandIn: (selection) => {
        const provider = byId.get(selection.instanceId);
        const route = routeOf(selection);
        if (!provider || !route || isSignedOut(provider) || !isAllowed(provider)) return false;
        if (isBanned(selection) || refusedUntil(provider, selection.model) !== null) return false;
        // A hub nobody could read does not say how its accounts are paid for.
        return isProxied(provider)
          ? route.excluded === null
          : billingOf(provider, sources, selection.model) === "subscription" &&
              exhaustedUsageWindow(provider, now, selection.model) === undefined;
      },
      isOver: (selection) => {
        const provider = byId.get(selection.instanceId);
        const route = routeOf(selection);
        if (!provider || !route || isSignedOut(provider) || !mayRunHere(provider)) return true;
        const refusedHere = own.some(({ instanceId }) => {
          const refusing = byId.get(instanceId);
          return refusing !== undefined && keyOf(refusing) === keyOf(provider);
        });
        return refusedHere || route.excluded === "pay_per_use" || isAutoRouteSpent(route, now);
      },
    };
  });

  /** Joins a refresh that began lately, or begins one. */
  const refresh = Effect.fn("AutoProvider.refresh")(function* (target: string) {
    const now = yield* Clock.currentTimeMillis;
    const last = refreshes.get(target);
    if (last && now - last.startedAt < REFILL_POLL_MS) return last.done;
    const done = yield* Deferred.make<void>();
    refreshes.set(target, { startedAt: now, done });
    yield* (
      target === HUBS
        ? limitSources.refresh
        : providerRegistry.refreshInstance(target as ProviderInstanceId)
    ).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(done, undefined)),
      Effect.forkIn(scope),
    );
    return done;
  });

  const renewReadings = Effect.fn("AutoProvider.renewReadings")(function* (
    routes: ReadonlyArray<AutoRoute>,
    patient: boolean,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const needed = new Map<string, boolean>();
    for (const route of distinctAutoRoutes(routes)) {
      if (route.excluded === "pay_per_use" || route.excluded === "signed_out") continue;
      if (route.source === "own" && route.excluded === "unknown_billing") continue;
      const target = route.source === "hub" ? HUBS : route.provider.instanceId;
      const isMissing =
        route.accounts.length === 0 ||
        route.accounts.some(({ state }) => state === "stale" || state === "unread");
      const isOld = route.accounts.some(
        ({ readAt }) => readAt === null || startedAt - readAt > REFRESH_AFTER_MS,
      );
      if (!isMissing && !isOld) continue;
      // Reading Antigravity takes up to 30 s, so nobody waits for it.
      const mustWait = isMissing && route.provider.driver !== "antigravity";
      needed.set(target, needed.get(target) === true || mustWait);
    }
    if (needed.size === 0) return { result: "fresh" as RefreshResult, waitMs: 0 };
    const waits: Array<Deferred.Deferred<void>> = [];
    for (const [target, mustWait] of needed) {
      const done = yield* refresh(target);
      if (mustWait) waits.push(done);
    }
    if (waits.length === 0) return { result: "background" as RefreshResult, waitMs: 0 };
    const arrived = yield* Effect.forEach(waits, (done) => Deferred.await(done), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.timeoutOption(patient ? PATIENT_WAIT : WAIT));
    return {
      result: (Option.isSome(arrived) ? "waited_ok" : "waited_timeout") as RefreshResult,
      waitMs: (yield* Clock.currentTimeMillis) - startedAt,
    };
  });

  const withoutAuto = (
    { providers }: Survey,
    requested: ModelSelection | null,
    inherited: ModelSelection | null,
  ): ModelSelectionAuto["without"] => {
    const stored = requested?.auto?.without ?? inherited?.auto?.without;
    if (stored || !inherited || isAutoSelection(inherited)) return stored;
    const provider = providers.find(({ instanceId }) => instanceId === inherited.instanceId);
    return provider && { driver: provider.driver, model: inherited.model };
  };

  const decide = Effect.fn("AutoProvider.decide")(function* (input: {
    readonly work: AutoWork;
    readonly trigger: "turned_on" | "moved";
    readonly request: "auto" | "default";
    readonly requested: ModelSelection | null;
    readonly inherited: ModelSelection | null | undefined;
    readonly level?: AutoProviderLevel | undefined;
    readonly requestKey?: string | undefined;
    readonly isRunning?: boolean | undefined;
  }) {
    const { work, trigger, request, requested } = input;
    let view = yield* survey(work);
    const renewed = yield* renewReadings(view.routes, work.patient === true);
    // After a timeout some readings may still have arrived.
    if (renewed.result.startsWith("waited")) view = yield* survey(work);
    const { settings, routes } = view;
    const now = yield* Clock.currentTimeMillis;
    const inherited =
      input.inherited === undefined ? settings.defaultModelSelection : input.inherited;
    const level = input.level ?? autoLevelOf(requested) ?? autoLevelOf(inherited) ?? "medium";
    const without = withoutAuto(view, requested, inherited);

    const choice = chooseAutoRoute(routes);
    if (trigger === "moved" && requested && !view.isOver(requested)) {
      if (work.threadId) stuckThreads.delete(work.threadId);
      return { selection: null, choice, stays: true };
    }
    const current =
      input.isRunning && inherited && !isAutoSelection(inherited) && !view.isOver(inherited)
        ? inherited
        : null;
    const currentRoute = view.routeOf(current);
    const kept =
      currentRoute &&
      canRunAuto(currentRoute.provider) &&
      currentRoute.excluded !== "unknown_billing"
        ? currentRoute
        : undefined;
    const standIn =
      !kept && choice.outcome === "unreadable" && request === "auto"
        ? [settings.defaultModelSelection, settings.fallbackModelSelection].find(
            (selection) =>
              selection !== null && !isAutoSelection(selection) && view.mayStandIn(selection),
          )
        : null;
    const route = kept ?? (choice.outcome === "picked" ? choice.route : view.routeOf(standIn));
    const reason: AutoReason = kept
      ? "person_kept"
      : choice.outcome !== "picked"
        ? choice.outcome
        : trigger === "moved"
          ? "ran_out"
          : choice.reason;

    const selection: ModelSelection | null = route
      ? {
          instanceId: route.provider.instanceId,
          model: route.model,
          options: withAutoLevel(
            (kept ? current : standIn) ?? {
              instanceId: route.provider.instanceId,
              model: route.model,
            },
            capabilitiesOf(route.provider, route.model),
            level,
          ),
          auto: { level, request, ...(without ? { without } : {}) },
        }
      : null;
    if (route && selection) {
      const read = measured(scoredAutoAccounts(route), now);
      const facts: AutoPickFacts = {
        reason,
        refresh: renewed.result,
        weeklyLeft: read.weeklyLeft,
        sessionLeft: read.sessionLeft,
        readingAgeMins: read.readingAgeMins,
        recentPicks: route.recentPicks,
      };
      recentPicks = [...recentPicks, { key: route.key, at: now }];
      const factsKey = work.threadId ?? input.requestKey;
      if (factsKey !== undefined) remember(pickFacts, factsKey, { selection, facts });
    }

    if (trigger === "turned_on" && selection && work.threadId) {
      overriddenThreads.delete(work.threadId);
    }
    if (trigger === "moved" && work.threadId) {
      const isKnown = stuckThreads.delete(work.threadId);
      if (!selection) {
        remember(stuckThreads, work.threadId, true);
        if (isKnown) return { selection, choice, stays: false };
      }
    }
    const label = (driver: string, model: string) => modelLabel(view.providers, driver, model);
    yield* analytics.record("auto_provider.decided", {
      surface: work.surface,
      request,
      trigger,
      reason,
      level,
      levelUsed: selection ? (autoLevelOf({ options: selection.options ?? [] }) ?? "none") : "none",
      provider: route?.provider.driver ?? "none",
      model: route ? label(route.provider.driver, route.model) : "none",
      source: route?.source ?? "none",
      withoutProvider: without?.driver ?? "unknown",
      withoutModel: without ? label(without.driver, without.model) : "unknown",
      refresh: renewed.result,
      waitMs: renewed.waitMs,
      ...(choice.outcome === "picked" && !kept
        ? { score: Math.round(choice.score * 100) / 100 }
        : {}),
      candidates: candidateProperties(routes, route, now),
    });
    return { selection, choice, stays: false };
  });

  const unavailable = (choice: AutoChoice) =>
    new AutoProviderUnavailableError(
      choice.outcome === "spent"
        ? { reason: "spent", reopensAt: choice.reopensAt }
        : { reason: "unreadable", reopensAt: null },
    );

  /** Gives a repeated request the choice it got before. */
  const once = <A extends ModelSelection | null, E>(
    requestKey: string | undefined,
    choose: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    requestKey === undefined
      ? choose
      : oneAtATime.withLock(
          requestKey,
          Effect.suspend(() => {
            const chosen = choices.get(requestKey);
            return chosen === undefined
              ? choose.pipe(
                  Effect.tap((selection) =>
                    Effect.sync(() => remember(choices, requestKey, selection)),
                  ),
                )
              : Effect.succeed(chosen as A);
          }),
        );

  /** A Bot was tested on its own model, so nothing started under one moves to Auto. */
  const isOutsideBots = Effect.fn("AutoProvider.isOutsideBots")(function* (
    parentThreadId: ThreadId | undefined,
  ) {
    const seen = new Set<ThreadId>();
    let id: ThreadId | null = parentThreadId ?? null;
    while (id !== null) {
      if (seen.has(id)) return false;
      seen.add(id);
      const thread: OrchestrationV2ThreadShell | null = yield* projections
        .getThreadShell(id)
        .pipe(Effect.orElseSucceed(() => null));
      // Another machine's parent may be a Bot, and this one cannot tell.
      if (!thread || thread.botId || thread.linkOrigin || thread.delegatedFrom) return false;
      id = thread.lineage.parentThreadId;
    }
    return true;
  });

  const isAgentDefault = Effect.fn("AutoProvider.isAgentDefault")(function* (input: {
    readonly projectId: ProjectId | null;
    readonly parentThreadId?: ThreadId | undefined;
  }) {
    const saved = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const { settings } = resolveProjectSettings(saved, input.projectId);
    return settings.autoProviderForAgents && (yield* isOutsideBots(input.parentThreadId));
  });

  const reportOverride = Effect.fn("AutoProvider.reportOverride")(function* (input: AutoOverride) {
    if (overriddenThreads.has(input.threadId)) return;
    remember(overriddenThreads, input.threadId, true);
    const { runs } = yield* projections.getThreadRecords(input.threadId, ["runs"]);
    const providers = yield* providerRegistry.getProviders;
    const from = providerDimensions(providers, input.from);
    const to = providerDimensions(providers, input.to);
    // The message that took the thread off Auto may have started a run already.
    const lastOnAuto = runs.findLastIndex(({ modelSelection }) => modelSelection.auto);
    const beforeAuto = runs
      .slice(0, lastOnAuto + 1)
      .findLastIndex(({ modelSelection }) => !modelSelection.auto);
    yield* analytics.record("auto_provider.overridden", {
      by: input.by,
      request: input.from.auto?.request ?? "auto",
      level: input.from.auto?.level,
      fromProvider: from.provider,
      fromModel: from.model ?? "unknown",
      toProvider: to.provider,
      toModel: to.model ?? "unknown",
      turnsSincePick: lastOnAuto < 0 ? 0 : lastOnAuto - beforeAuto,
      lastRunStatus: runs[lastOnAuto]?.status ?? "none",
    });
  });

  return AutoProvider.of({
    pick: Effect.fn("AutoProvider.pick")((input) =>
      once<ModelSelection, AutoProviderUnavailableError>(
        input.requestKey,
        Effect.gen(function* () {
          const { selection, choice } = yield* decide({
            work: input,
            trigger: "turned_on",
            request: input.requested.auto?.request ?? input.request ?? "auto",
            requested: input.requested,
            inherited: input.inherited,
            requestKey: input.requestKey,
            isRunning: input.isRunning,
          });
          return selection ?? (yield* unavailable(choice));
        }),
      ),
    ),
    isAgentDefault,
    forAgent: Effect.fn("AutoProvider.forAgent")((input) =>
      once(
        input.requestKey,
        Effect.gen(function* () {
          if (!(yield* isAgentDefault(input))) return null;
          const { selection } = yield* decide({
            work: input,
            trigger: "turned_on",
            request: "default",
            requested: null,
            inherited: input.inherited,
            level: input.level,
            requestKey: input.requestKey,
          });
          return selection;
        }),
      ),
    ),
    move: Effect.fn("AutoProvider.move")(function* (input) {
      const { selection } = input;
      const view = yield* survey(input);
      if (!view.isOver(selection)) return null;
      const moved = yield* decide({
        work: input,
        trigger: "moved",
        request: selection.auto?.request ?? "auto",
        requested: selection,
        inherited: null,
      });
      if (moved.selection || moved.stays) return moved.selection;
      // A spent thread waits where it is, but one that would now be charged for must not go on.
      if (view.routeOf(selection)?.excluded !== "pay_per_use") return null;
      return yield* unavailable(moved.choice);
    }),
    atLevel: Effect.fn("AutoProvider.atLevel")(function* (selection, level) {
      const providers = yield* providerRegistry.getProviders;
      const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
      return {
        ...selection,
        options: withAutoLevel(selection, capabilitiesOf(provider, selection.model), level),
        auto: { ...selection.auto, level },
      };
    }),
    started: Effect.fn("AutoProvider.started")(({ requestKey, threadId }) =>
      Effect.sync(() => {
        const known = pickFacts.get(requestKey);
        if (!known) return;
        pickFacts.delete(requestKey);
        remember(pickFacts, threadId, known);
      }),
    ),
    takeFacts: Effect.fn("AutoProvider.takeFacts")(({ threadId, selection }) =>
      Effect.sync(() => {
        const known = pickFacts.get(threadId);
        pickFacts.delete(threadId);
        const isSame =
          known?.selection.instanceId === selection.instanceId &&
          known.selection.model === selection.model;
        return known && isSame ? known.facts : null;
      }),
    ),
    wouldPick: Effect.fn("AutoProvider.wouldPick")(function* (input) {
      const choice = chooseAutoRoute((yield* survey(input)).routes);
      return choice.outcome === "picked" ? choice.route.provider.driver : null;
    }),
    areReady: Effect.fn("AutoProvider.areReady")(function* (selections) {
      if (selections.length === 0) return [];
      const here = { projectId: null, runtimeMode: "full-access" } as const;
      const before = yield* survey(here);
      const { result } = yield* renewReadings(
        selections.flatMap((selection) => before.routeOf(selection) ?? []),
        false,
      );
      const { routeOf } = result.startsWith("waited") ? yield* survey(here) : before;
      return selections.map((selection) => routeOf(selection)?.excluded === null);
    }),
    overridden: Effect.fn("AutoProvider.overridden")((input) =>
      reportOverride(input).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(scope),
        Effect.asVoid,
      ),
    ),
  });
});

/** Each provider kind at the decision: the chosen route, else the one that came closest. */
function candidateProperties(
  routes: ReadonlyArray<AutoRoute>,
  chosen: AutoRoute | undefined,
  now: number,
) {
  const distinct = distinctAutoRoutes(routes);
  return [...new Set(distinct.map(({ provider }) => provider.driver))].map((driver) => {
    const same = distinct.filter(({ provider }) => provider.driver === driver);
    const route =
      same.find(({ key }) => key === chosen?.key) ??
      same.find(({ excluded }) => excluded === null) ??
      same[0]!;
    return {
      provider: driver,
      ...measured(scoredAutoAccounts(route), now),
      recentPicks: route.recentPicks,
      excluded: route.excluded ?? "none",
    };
  });
}

export const layer = Layer.effect(AutoProvider, make);
