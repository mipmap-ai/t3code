import {
  MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS,
  MODEL_ROUTING_DEFAULT_MAX_CONSECUTIVE_TURN_FAILURES,
  MODEL_ROUTING_SCHEMA_VERSION,
  ModelRoutingEvalReport,
  type ModelRoutingActiveRunCompleted,
  type ModelRoutingActiveRunTarget,
  type ModelRoutingBanRequest,
  type ModelRoutingClearTripRequest,
  type ModelRoutingDiscovery,
  type ModelRoutingEffectiveHealth,
  type ModelRoutingEvalDefinition,
  type ModelRoutingEvalTurnRequest,
  type ModelRoutingEvalTurnResponse,
  type ModelRoutingMapSnapshotRequest,
  type ModelRoutingPolicySnapshot,
  type ModelRoutingRecord,
  type ModelRoutingReportHealthInput,
  type ModelRoutingReportHealthResult,
  type ModelRoutingResolveInput,
  type ModelRoutingResolveResult,
  type ModelRoutingRoute,
  type ModelRoutingRouteAttestationEntry,
  type ModelRoutingRouteId,
  type ModelRoutingRouteTrustRequest,
  type ModelRoutingRunLogEntry,
  type ModelRoutingRunRecord,
  type ModelRoutingRunRequest,
  type ModelRoutingRunResponse,
  type ModelRoutingRunStep,
  type ModelRoutingSaveBenchmarkRequest,
  type ModelRoutingSaveBenchmarkResponse,
  type ModelRoutingSettingsResponse,
  type ModelRoutingSettingsRoute,
  type ModelRoutingSkipRequest,
  type ModelRoutingSkipResponse,
  type ModelRoutingStatusResponse,
  type ModelRoutingTurnFailure,
  type ModelRoutingUnbanRequest,
  type ModelRoutingUpdateConfigRequest,
  type ModelRoutingValidateInput,
  type ModelRoutingValidateResult,
} from "@t3tools/contracts/modelRouting";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { usageProbeTime } from "@t3tools/provider-core/server/usageLimits";
import { modelQuota, type ModelQuota } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  EMPTY_PRICING_TABLES,
  estimateRouteEvalCostUsd,
  loadModelRoutingPricingTables,
  summarizeEvalTurnUsages,
  type ModelRoutingPricingTables,
} from "./pricing.ts";
import {
  admitResolvedRoute,
  describeBan,
  findBan,
  type AdmissionResult,
  type ResolvedRouteAdmission,
} from "./admission.ts";
import {
  canonicalModelsNamed,
  createCanonicalCatalog,
  type CanonicalCatalog,
} from "./canonicalCatalog.ts";
import { computeEvalDigest } from "./evals.ts";
import {
  computeDiscovery,
  evaluateEvalGate,
  makeEvalGrantRegistry,
  selectAttestedRoute,
  type EvalGrantRegistry,
  type EvalTarget,
  type OfferedModel,
} from "./evalRunner.ts";
import {
  ROUTE_HEALTH_FILE_NAME,
  encodeHolds,
  loadHolds,
  makeRouteHealthStore,
  quotaHealth,
  type RouteHealthStore,
} from "./health.ts";
import { harnessProfileVersionFor, lookupHarnessProfile } from "./harnessProfiles.ts";
import * as LedgerLayer from "./ledgerService.ts";
import { ModelRoutingLedgerService } from "./ledgerService.ts";
import { normalizedOptionsHash } from "./options.ts";
import {
  ROUTES_FILE_NAME,
  buildRouteInventory,
  loadRoutesFile,
  routeIdOf,
  routeKey,
  saveRoutesFile,
  type RouteCandidate,
} from "./routes.ts";
import { solve, validateAssignment, type SolverCandidate, type SolverContext } from "./solver.ts";
import {
  classifyEvalTurnError,
  layerLiveTurnRunner,
  ModelRoutingTurnRunner,
  type EvalTurnError,
} from "./turnRunner.ts";
import { verifyTurn } from "./turnVerification.ts";

/** Where routes and offered models come from; the server reads its provider registry. */
export class ModelRoutingRouteSource extends Context.Service<
  ModelRoutingRouteSource,
  {
    readonly environmentId: Effect.Effect<string>;
    readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly routeCandidates: Effect.Effect<ReadonlyArray<RouteCandidate>>;
    readonly offeredModels: Effect.Effect<ReadonlyArray<OfferedModel>>;
    readonly modelManifest: Effect.Effect<ModelManifest.ModelManifestData>;
  }
>()("t3/modelRouting/service/ModelRoutingRouteSource") {}

export interface EvalExecution {
  readonly evalDefinition: ModelRoutingEvalDefinition;
  readonly ledgerDir: string;
  readonly targetToken: string;
  readonly graderToken: string | null;
  readonly target: EvalTarget;
  readonly route: ModelRoutingRoute;
}

/** Runs one eval's command; the command launches its target turns with `targetToken`. */
export class ModelRoutingEvalExecutor extends Context.Service<
  ModelRoutingEvalExecutor,
  {
    readonly run: (execution: EvalExecution) => Effect.Effect<ModelRoutingEvalReport, string>;
  }
>()("t3/modelRouting/service/ModelRoutingEvalExecutor") {}

export interface ModelRoutingServiceShape {
  readonly reportRouteHealth: (
    input: ModelRoutingReportHealthInput,
  ) => Effect.Effect<ModelRoutingReportHealthResult>;
  readonly resolveModels: (
    input: ModelRoutingResolveInput,
  ) => Effect.Effect<ModelRoutingResolveResult>;
  readonly validateAssignment: (
    input: ModelRoutingValidateInput,
  ) => Effect.Effect<ModelRoutingValidateResult>;
  readonly admit: (input: ResolvedRouteAdmission) => Effect.Effect<AdmissionResult>;
  /** Why agents may not use a model, under whatever name they give it; null when it is not banned. */
  readonly banRefusal: (selection: ModelSelection) => Effect.Effect<string | null>;
  /** Records a finished turn's request evidence; an eval target's run counts toward its eval. */
  readonly captureRun: (
    targetToken: string | null,
    run: ModelRoutingRunRecord,
    harnessProfileVersion: string,
  ) => Effect.Effect<{
    readonly verified: boolean;
    readonly failures: ReadonlyArray<ModelRoutingTurnFailure>;
  }>;
  readonly executeEvalTurn: (
    input: ModelRoutingEvalTurnRequest,
  ) => Effect.Effect<ModelRoutingEvalTurnResponse, EvalTurnError>;
  readonly getStatus: Effect.Effect<ModelRoutingStatusResponse>;
  readonly getSettings: Effect.Effect<ModelRoutingSettingsResponse>;
  readonly saveBenchmark: (
    input: ModelRoutingSaveBenchmarkRequest,
  ) => Effect.Effect<ModelRoutingSaveBenchmarkResponse, string>;
  readonly addBan: (input: ModelRoutingBanRequest) => Effect.Effect<{ readonly ok: true }, string>;
  readonly removeBan: (
    input: ModelRoutingUnbanRequest,
  ) => Effect.Effect<{ readonly ok: true }, string>;
  readonly mapSnapshot: (
    input: ModelRoutingMapSnapshotRequest,
  ) => Effect.Effect<{ readonly ok: true }, string>;
  readonly setRouteTrust: (
    input: ModelRoutingRouteTrustRequest,
  ) => Effect.Effect<{ readonly ok: true }, string>;
  readonly clearRouteTrip: (
    input: ModelRoutingClearTripRequest,
  ) => Effect.Effect<{ readonly cleared: boolean }>;
  readonly syncNow: Effect.Effect<ModelRoutingSettingsResponse>;
  readonly updateConfig: (
    input: ModelRoutingUpdateConfigRequest,
  ) => Effect.Effect<ModelRoutingSettingsResponse, string>;
  readonly startRun: (request: ModelRoutingRunRequest) => Effect.Effect<ModelRoutingRunResponse>;
  readonly skip: (request: ModelRoutingSkipRequest) => Effect.Effect<ModelRoutingSkipResponse>;
  readonly awaitRun: Effect.Effect<void>;
}

export class ModelRoutingService extends Context.Service<
  ModelRoutingService,
  ModelRoutingServiceShape
>()("t3/modelRouting/service/ModelRoutingService") {}

interface InternalActiveRunTarget extends ModelRoutingActiveRunTarget {
  readonly executionId: string;
}

interface ActiveRunState {
  readonly running: boolean;
  readonly targetLabel?: string;
  readonly evalId?: string;
  readonly passBar?: number;
  readonly stepEvalIds: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<ModelRoutingRunStep>;
  readonly runningTargets: ReadonlyArray<InternalActiveRunTarget>;
  readonly completedTargets: ReadonlyArray<ModelRoutingActiveRunCompleted>;
}

interface EvalCircuitBreaker {
  readonly maxConsecutiveFailures: number;
  consecutiveFailures: number;
  tripped: EvalTurnError | null;
  readonly tripDeferred: Deferred.Deferred<EvalTurnError>;
}

interface BatchTrackerState {
  readonly activeCount: number;
  readonly idle: Deferred.Deferred<void>;
}

const targetIdentityKey = (t: {
  readonly driverKind: string;
  readonly canonicalModel: string;
  readonly optionsSummary: string;
}) => `${t.driverKind}\0${t.canonicalModel}\0${t.optionsSummary}`;

function deriveSteps(
  stepEvalIds: ReadonlyArray<string>,
  runningTargets: ReadonlyArray<InternalActiveRunTarget>,
  completedTargets: ReadonlyArray<ModelRoutingActiveRunCompleted>,
): ReadonlyArray<ModelRoutingRunStep> {
  return stepEvalIds.map((evalId): ModelRoutingRunStep => {
    const anyRunning = runningTargets.some(
      (entry) => entry.evalId === evalId && entry.status === "running",
    );
    if (anyRunning) {
      return { evalId, status: "running" };
    }
    const matching = completedTargets.filter((entry) => entry.evalId === evalId);
    if (matching.length === 0) {
      return { evalId, status: "pending" };
    }
    const priority: ReadonlyArray<ModelRoutingRunStep["status"]> = [
      "error",
      "gate_failed",
      "failed",
      "passed",
    ];
    for (const status of priority) {
      const hit = matching.findLast((entry) => entry.status === status);
      if (hit !== undefined) {
        return {
          evalId,
          status: hit.status,
          ...(hit.detail === undefined ? {} : { detail: hit.detail }),
        };
      }
    }
    const last = matching.at(-1);
    return {
      evalId,
      status: last?.status ?? "pending",
      ...(last?.detail === undefined ? {} : { detail: last.detail }),
    };
  });
}

const EMPTY_DISCOVERY: ModelRoutingDiscovery = {
  uncatalogedModels: [],
  unevaluatedModels: [],
  snapshotDrifts: [],
  uncatalogedSnapshots: [],
};

const catalogFor = (
  snapshot: ModelRoutingPolicySnapshot | null,
  manifest: ModelManifest.ModelManifestData,
): CanonicalCatalog => createCanonicalCatalog(snapshot?.catalogAdditions.additions ?? [], manifest);

const randomToken = () => {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const targetLabelOf = (request: { readonly driverKind: string; readonly canonicalModel: string }) =>
  `${request.driverKind}/${request.canonicalModel}`;

const optionsSummaryOf = (options: Readonly<Record<string, unknown>>): string =>
  Object.entries(options)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");

function solverCandidates(
  routes: ReadonlyArray<ModelRoutingRoute>,
  snapshot: ModelRoutingPolicySnapshot | null,
  healthOf: (route: ModelRoutingRoute) => ModelRoutingEffectiveHealth,
  pricingTables: ModelRoutingPricingTables = EMPTY_PRICING_TABLES,
): ReadonlyArray<SolverCandidate> {
  if (snapshot === null) return [];
  const records = Object.values(snapshot.records);
  const candidates: Array<SolverCandidate> = [];
  for (const route of routes) {
    const harness = harnessProfileVersionFor(route.driverKind);
    const byOptions = new Map<
      string,
      {
        options: ModelRoutingRecord["options"];
        scores: Record<string, number>;
        costs: Record<string, number>;
      }
    >();
    for (const record of records) {
      if (
        record.status !== "passed" ||
        record.score === null ||
        record.driverKind !== route.driverKind ||
        record.harnessProfileVersion !== harness ||
        record.canonicalModel !== route.canonicalModel
      ) {
        continue;
      }
      const definition = snapshot.evals.evals.find((entry) => entry.evalId === record.evalId);
      if (definition === undefined || definition.evalVersion !== record.evalVersion) continue;
      const entry = byOptions.get(record.optionsHash) ?? {
        options: record.options,
        scores: {},
        costs: {},
      };
      const prevScore = entry.scores[record.evalId];
      if (prevScore === undefined || record.score >= prevScore) {
        entry.scores[record.evalId] = record.score;
        const estimated = estimateRouteEvalCostUsd(pricingTables, route, record);
        if (estimated !== null) {
          entry.costs[record.evalId] = estimated;
        }
      }
      byOptions.set(record.optionsHash, entry);
    }
    const fallbackCostUsd = estimateRouteEvalCostUsd(pricingTables, route, {});
    const banned = findBan(snapshot, route.driverKind, route.canonicalModel) !== undefined;
    for (const [optionsHash, entry] of byOptions) {
      candidates.push({
        ref: {
          environmentId: route.environmentId,
          providerInstanceId: route.providerInstanceId,
          model: route.model,
          accountPoolId: route.accountPoolId,
          driverKind: route.driverKind,
          canonicalModel: route.canonicalModel,
          options: entry.options,
        },
        family: route.family,
        optionsHash,
        attestation: route.attestation,
        access: route.access,
        structuredOutput: route.structuredOutput,
        health: healthOf(route),
        evalScores: entry.scores,
        ...(Object.keys(entry.costs).length > 0 ? { evalCosts: entry.costs } : {}),
        ...(fallbackCostUsd !== null ? { fallbackCostUsd } : {}),
        banned,
      });
    }
  }
  return candidates;
}

const make = Effect.gen(function* () {
  const ledger = yield* ModelRoutingLedgerService;
  const source = yield* ModelRoutingRouteSource;
  const executor = yield* ModelRoutingEvalExecutor;
  const turnRunnerOption = yield* Effect.serviceOption(ModelRoutingTurnRunner);
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.resolve(ledger.rootDir, "..", "..");
  const health: RouteHealthStore = makeRouteHealthStore(createCanonicalCatalog());
  const grants: EvalGrantRegistry = makeEvalGrantRegistry(randomToken);
  const activeExecutions = new Map<
    string,
    {
      readonly kind: "eval_target" | "eval_grader";
      readonly evalDefinition: ModelRoutingEvalDefinition;
      readonly ledgerDir: string;
      readonly target: EvalTarget;
      readonly route: ModelRoutingRoute;
      readonly breaker: EvalCircuitBreaker;
    }
  >();
  const evalSemaphores = new Map<
    string,
    { limit: number; readonly semaphore: Semaphore.Semaphore }
  >();
  const semaphoreForEval = Effect.fn("ModelRoutingService.semaphoreForEval")(function* (
    definition: ModelRoutingEvalDefinition,
  ) {
    const limit = Math.max(
      1,
      definition.maxConcurrentRuns ?? MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS,
    );
    const existing = evalSemaphores.get(definition.evalId);
    if (existing !== undefined) {
      if (existing.limit !== limit) {
        existing.limit = limit;
        yield* existing.semaphore.resize(limit);
      }
      return existing.semaphore;
    }
    const created = Semaphore.makeUnsafe(limit);
    evalSemaphores.set(definition.evalId, { limit, semaphore: created });
    return created;
  });
  const servedRawModelIds = new Set<string>();
  const initialIdle = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(initialIdle, Exit.void);
  const batchTracker = yield* Ref.make<BatchTrackerState>({
    activeCount: 0,
    idle: initialIdle,
  });
  const activeRun = yield* Ref.make<ActiveRunState>({
    running: false,
    stepEvalIds: [],
    steps: [],
    runningTargets: [],
    completedTargets: [],
  });
  const routesFilePath = path.join(ledger.rootDir, ROUTES_FILE_NAME);
  const provideFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const healthFilePath = path.join(ledger.rootDir, ROUTE_HEALTH_FILE_NAME);
  health.restore(yield* provideFs(loadHolds(healthFilePath)));
  let savedHolds = encodeHolds(health.holds(yield* Clock.currentTimeMillis));
  const healthWrites = yield* Semaphore.make(1);
  /** Reads the store only once it holds the permit, so the last save always has the latest state. */
  const saveHolds = healthWrites.withPermits(1)(
    Effect.gen(function* () {
      const holds = encodeHolds(health.holds(yield* Clock.currentTimeMillis));
      if (holds === savedHolds) return;
      yield* provideFs(writeFileStringAtomically({ filePath: healthFilePath, contents: holds }));
      savedHolds = holds;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Route holds could not be saved; a restart would forget them.", {
          cause,
        }),
      ),
    ),
  );

  const context = Effect.gen(function* () {
    const snapshot = yield* ledger.getActiveSnapshot;
    const catalog = catalogFor(snapshot, yield* source.modelManifest);
    health.setCatalog(catalog);
    const routesFile = yield* provideFs(loadRoutesFile(routesFilePath));
    const candidates = yield* source.routeCandidates;
    const routes = buildRouteInventory(candidates, routesFile, catalog);
    const quotas = new Map(
      candidates.map((candidate) => [routeKey(routeIdOf(candidate)), candidate.quota]),
    );
    const healthOf = (route: ModelRoutingRouteId & { canonicalModel: string }, now: number) =>
      healthOfRoute(route, quotas.get(routeKey(route)), catalog, now);
    return { snapshot, catalog, routes, healthOf };
  });

  /** What an agent reported about the route comes first; the server knows only the account. */
  const healthOfRoute = (
    route: ModelRoutingRouteId & { readonly canonicalModel: string },
    quota: ModelQuota | undefined,
    catalog: CanonicalCatalog,
    now: number,
  ): ModelRoutingEffectiveHealth => {
    const reported = health.effective(route, now);
    if (quota === undefined) return reported;
    const last = health.get(route);
    const readAt = Date.parse(quota.checkedAt);
    if (reported.tier === "unknown") {
      // A report that has gone stale is still newer than a reading taken before it.
      return last?.state === "measured" && last.measuredAt > readAt
        ? reported
        : quotaHealth(quota, now, catalog);
    }
    const usedUpAt =
      last?.state === "measured" && reported.tier === "exhausted"
        ? last.measuredAt
        : // With an end, the report may be about a limit the server's reading doesn't cover.
          last?.state === "tripped" && last.errorClass === "quota_exhausted" && last.until === null
          ? last.reportedAt
          : undefined;
    if (usedUpAt === undefined || readAt <= usedUpAt) return reported;
    // The account has been read since it was reported used up, and has room again.
    const read = quotaHealth(quota, now, catalog);
    return read.usable && read.tier !== "unknown" ? read : reported;
  };

  const loadPricing = Effect.gen(function* () {
    const overrides = Option.isSome(serverSettingsOption)
      ? yield* serverSettingsOption.value.getSettings.pipe(
          Effect.map((s) => s.usagePriceOverrides),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    return yield* provideFs(loadModelRoutingPricingTables(stateDir, overrides));
  });

  const solverContext = Effect.gen(function* () {
    const { snapshot, routes, healthOf } = yield* context;
    const now = yield* Clock.currentTimeMillis;
    const pricingTables = yield* loadPricing;
    const solverCtx: SolverContext = {
      candidates: solverCandidates(
        routes,
        snapshot,
        (route) => healthOf(route, now),
        pricingTables,
      ),
      evals: snapshot?.evals.evals ?? [],
    };
    return solverCtx;
  });

  const reportRouteHealth = Effect.fn("ModelRoutingService.reportRouteHealth")(function* (
    input: ModelRoutingReportHealthInput,
  ) {
    const { healthOf } = yield* context;
    const now = yield* Clock.currentTimeMillis;
    const { report, driverKind, ...route } = input;
    const stored = health.report({ ...route, driverKind }, report, now);
    yield* saveHolds;
    return {
      key: stored.key,
      canonicalModel: stored.canonicalModel,
      health: healthOf({ ...route, canonicalModel: stored.canonicalModel }, now),
    };
  });

  const admit = Effect.fn("ModelRoutingService.admit")(function* (input: ResolvedRouteAdmission) {
    const { snapshot, healthOf } = yield* context;
    return admitResolvedRoute(input, {
      health: healthOf(input.route, yield* Clock.currentTimeMillis),
      snapshot,
      lookupGrant: grants.lookup,
    });
  });

  const banRefusal = Effect.fn("ModelRoutingService.banRefusal")(function* ({
    instanceId,
    model,
  }: ModelSelection) {
    const snapshot = yield* ledger.getActiveSnapshot;
    if (snapshot === null || snapshot.overrides.bans.length === 0) return null;
    const providers = yield* source.providers;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const catalog = catalogFor(snapshot, yield* source.modelManifest);
    // What an instance nobody lists would run is unknown, so any reading of the name counts against it.
    const names = (provider === undefined ? [undefined, ...providers] : [provider]).flatMap(
      (candidate) => canonicalModelsNamed(catalog, candidate, model),
    );
    // A ban on a model outside the catalog keeps the name it was given.
    const ban = snapshot.overrides.bans.find(
      ({ canonicalModel, driverKind }) =>
        [model, ...names].includes(canonicalModel) &&
        (driverKind === undefined || provider === undefined || driverKind === provider.driver),
    );
    return ban === undefined ? null : describeBan(ban);
  });

  /** The catalog's name for a model to ban, which may be given as an alias; else the name as given. */
  const bannedName = Effect.fn("ModelRoutingService.bannedName")(function* (
    name: string,
    driverKind: string | undefined,
  ) {
    const { catalog } = yield* context;
    const known = new Set(catalog.entries.map((entry) => entry.canonicalModel));
    if (known.has(name)) return name;
    const providers = (yield* source.providers).filter(
      ({ driver }) => driverKind === undefined || driver === driverKind,
    );
    return (
      [undefined, ...providers]
        .flatMap((provider) => canonicalModelsNamed(catalog, provider, name))
        .find((canonicalModel) => known.has(canonicalModel)) ?? name
    );
  });

  const captureRun = Effect.fn("ModelRoutingService.captureRun")(function* (
    targetToken: string | null,
    run: ModelRoutingRunRecord,
    harnessProfileVersion: string,
  ) {
    const { catalog } = yield* context;
    for (const evidence of run.requestEvidence) {
      if (evidence.rawModelId !== null && evidence.rawModelId.length > 0) {
        servedRawModelIds.add(evidence.rawModelId);
      }
    }
    const verified = verifyTurn({
      assigned: {
        canonicalModel: run.canonicalModel,
        family: run.family,
        harnessProfileVersion,
        options: run.options,
      },
      attestation: run.attestation,
      requestEvidence: run.requestEvidence,
      catalog,
    });
    if (targetToken !== null) grants.recordTargetRun(targetToken, run);
    return verified.ok
      ? { verified: true, failures: [] }
      : { verified: false, failures: verified.failures };
  });

  const discovery = Effect.gen(function* () {
    const { snapshot, catalog } = yield* context;
    return computeDiscovery({
      catalog,
      offeredModels: yield* source.offeredModels,
      servedRawModelIds: [...servedRawModelIds],
      evals: snapshot?.evals ?? null,
      records: snapshot === null ? [] : Object.values(snapshot.records),
      harnessProfileVersionFor,
    });
  });

  const getStatus: ModelRoutingServiceShape["getStatus"] = Effect.gen(function* () {
    const status = yield* ledger.getStatus;
    const run = yield* Ref.get(activeRun);
    return {
      setupStatus: status.setupStatus,
      discovery: status.setupStatus === "configured" ? yield* discovery : EMPTY_DISCOVERY,
      sync: {
        lastPulledAt: status.lastPulledAt,
        unpushedCount: status.unpushedCount,
        lastSyncError: status.lastSyncError,
      },
      activeRun: {
        running: run.running,
        ...(run.targetLabel === undefined ? {} : { targetLabel: run.targetLabel }),
        ...(run.evalId === undefined ? {} : { evalId: run.evalId }),
        ...(run.passBar === undefined ? {} : { passBar: run.passBar }),
        steps: run.steps,
        runningTargets: run.runningTargets.map(({ executionId: _id, ...rest }) => rest),
        completedTargets: run.completedTargets,
      },
    };
  });

  const markTargetRunning = (
    executionId: string,
    evalId: string,
    stepIndex: number,
    totalSteps: number,
  ) =>
    Ref.update(activeRun, (state) => {
      const runningTargets = state.runningTargets.map((entry) =>
        entry.executionId === executionId
          ? { ...entry, evalId, stepIndex, totalSteps, status: "running" as const }
          : entry,
      );
      return {
        ...state,
        evalId,
        runningTargets,
        steps: deriveSteps(state.stepEvalIds, runningTargets, state.completedTargets),
      };
    });

  const recordTargetCompleted = (
    executionId: string,
    target: EvalTarget,
    definition: ModelRoutingEvalDefinition,
    outcome: {
      readonly score: number | null;
      readonly passed: boolean;
      readonly status: ModelRoutingRunStep["status"];
      readonly detail?: string;
    },
    nextEvalId: string | undefined,
    stepIndex: number,
    totalSteps: number,
  ) => {
    const summary = optionsSummaryOf(target.options);
    const completed: ModelRoutingActiveRunCompleted = {
      canonicalModel: target.canonicalModel,
      driverKind: target.driverKind,
      optionsSummary: summary,
      evalId: definition.evalId,
      score: outcome.score,
      passBar: definition.passBar,
      passed: outcome.passed,
      status: outcome.status,
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    };
    const isLastStep = stepIndex >= totalSteps;
    return Ref.update(activeRun, (state) => {
      const runningTargets = isLastStep
        ? state.runningTargets.filter((entry) => entry.executionId !== executionId)
        : state.runningTargets.map((entry) =>
            entry.executionId === executionId
              ? {
                  ...entry,
                  evalId: nextEvalId ?? entry.evalId,
                  stepIndex: stepIndex + 1,
                  status: "pending" as const,
                }
              : entry,
          );
      const completedTargets = [...state.completedTargets, completed];
      return {
        ...state,
        running: runningTargets.length > 0,
        runningTargets,
        completedTargets,
        steps: deriveSteps(state.stepEvalIds, runningTargets, completedTargets),
      };
    });
  };

  const runOneEval = Effect.fn("ModelRoutingService.runOneEval")(
    function* (
      executionId: string,
      definition: ModelRoutingEvalDefinition,
      target: EvalTarget,
      route: ModelRoutingRoute,
      environmentId: string,
      stepIndex: number,
      totalSteps: number,
      nextEvalId: string | undefined,
    ) {
      const semaphore = yield* semaphoreForEval(definition);
      yield* semaphore.withPermits(1)(
        Effect.gen(function* () {
          yield* markTargetRunning(executionId, definition.evalId, stepIndex, totalSteps);
          const pinnedDigest = yield* provideFs(computeEvalDigest(ledger.ledgerDir, definition));
          const issued = grants.issue({
            evalId: definition.evalId,
            evalDigest: pinnedDigest,
            route: routeIdOf({ ...route, reportsRequestEvidence: true }),
            canonicalModel: route.canonicalModel,
            withGrader: definition.grader !== undefined,
          });
          const tripDeferred = yield* Deferred.make<EvalTurnError>();
          const breaker: EvalCircuitBreaker = {
            maxConsecutiveFailures: Math.max(
              1,
              definition.maxConsecutiveTurnFailures ??
                MODEL_ROUTING_DEFAULT_MAX_CONSECUTIVE_TURN_FAILURES,
            ),
            consecutiveFailures: 0,
            tripped: null,
            tripDeferred,
          };
          activeExecutions.set(issued.targetToken, {
            kind: "eval_target",
            evalDefinition: definition,
            ledgerDir: ledger.ledgerDir,
            target,
            route,
            breaker,
          });
          if (issued.graderToken !== null) {
            activeExecutions.set(issued.graderToken, {
              kind: "eval_grader",
              evalDefinition: definition,
              ledgerDir: ledger.ledgerDir,
              target,
              route,
              breaker,
            });
          }
          const runBody = Effect.gen(function* () {
            const report = yield* Effect.raceFirst(
              executor.run({
                evalDefinition: definition,
                ledgerDir: ledger.ledgerDir,
                targetToken: issued.targetToken,
                graderToken: issued.graderToken,
                target,
                route,
              }),
              Deferred.await(tripDeferred).pipe(
                Effect.flatMap((trippedError) =>
                  Effect.fail(
                    `Circuit breaker tripped (${trippedError.code}): ${trippedError.detail}`,
                  ),
                ),
              ),
            );
            const currentDigest = yield* provideFs(computeEvalDigest(ledger.ledgerDir, definition));
            const observed = grants.observedTargetRuns(issued.targetToken);
            const { catalog } = yield* context;
            const gate = evaluateEvalGate({
              evalDefinition: definition,
              report,
              observedTargetRuns: observed,
              pinnedEvalDigest: pinnedDigest,
              currentEvalDigest: currentDigest,
              target: {
                ...target,
                family: route.family,
                harnessProfileVersion: harnessProfileVersionFor(target.driverKind),
              },
              catalog,
            });
            if (!gate.ok) {
              const failedNow = yield* DateTime.now;
              const failedAt = DateTime.formatIso(failedNow);
              const rejectedEntry: ModelRoutingRunLogEntry = {
                schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
                evalSessionId: `run-${String(DateTime.toEpochMillis(failedNow))}-${randomToken().slice(0, 8)}`,
                completedAt: failedAt,
                host: environmentId,
                evalId: definition.evalId,
                evalVersion: definition.evalVersion,
                evalDigest: pinnedDigest,
                driverKind: target.driverKind,
                harnessProfileVersion: harnessProfileVersionFor(target.driverKind),
                canonicalModel: target.canonicalModel,
                family: route.family,
                options: target.options,
                optionsHash: normalizedOptionsHash(target.options),
                score: null,
                passed: false,
                rejected: true,
                note: gate.failures.join(" "),
                servedModelIds: [],
                sampleCount: report.sampleCount,
              };
              yield* ledger.appendRunLog(rejectedEntry).pipe(Effect.ignoreCause);
              const failDetail = gate.failures.join(" ");
              yield* recordTargetCompleted(
                executionId,
                target,
                definition,
                { score: null, passed: false, status: "gate_failed", detail: failDetail },
                nextEvalId,
                stepIndex,
                totalSteps,
              );
              return;
            }
            const passed = report.score >= definition.passBar;
            const evalNow = yield* DateTime.now;
            const evaluatedAt = DateTime.formatIso(evalNow);
            const pricingTables = yield* loadPricing;
            const turnUsages = observed.flatMap((run) =>
              run.tokenUsage !== undefined ? [run.tokenUsage] : [],
            );
            const usageSummary = summarizeEvalTurnUsages(
              pricingTables,
              target.providerModelId,
              target.canonicalModel,
              turnUsages,
            );
            const record: ModelRoutingRecord = {
              schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
              driverKind: target.driverKind,
              harnessProfileVersion: harnessProfileVersionFor(target.driverKind),
              canonicalModel: target.canonicalModel,
              family: route.family,
              options: target.options,
              optionsHash: normalizedOptionsHash(target.options),
              evalId: definition.evalId,
              evalVersion: definition.evalVersion,
              evalDigest: pinnedDigest,
              status: passed ? "passed" : "failed",
              score: report.score,
              sampleCount: report.sampleCount,
              servedModelIds: [...gate.servedModelIds],
              evaluatedAt,
              evaluatedOnMachine: environmentId,
              ...usageSummary,
            };
            yield* ledger.writeRecord(record);
            const acceptedEntry: ModelRoutingRunLogEntry = {
              schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
              evalSessionId: `run-${String(DateTime.toEpochMillis(evalNow))}-${randomToken().slice(0, 8)}`,
              completedAt: evaluatedAt,
              host: environmentId,
              evalId: definition.evalId,
              evalVersion: definition.evalVersion,
              evalDigest: pinnedDigest,
              driverKind: target.driverKind,
              harnessProfileVersion: harnessProfileVersionFor(target.driverKind),
              canonicalModel: target.canonicalModel,
              family: route.family,
              options: target.options,
              optionsHash: normalizedOptionsHash(target.options),
              score: report.score,
              passed,
              rejected: false,
              servedModelIds: [...gate.servedModelIds],
              sampleCount: report.sampleCount,
            };
            yield* ledger.appendRunLog(acceptedEntry).pipe(Effect.ignoreCause);
            const scoreDetail = `score ${report.score.toFixed(3)} vs passBar ${definition.passBar}`;
            yield* recordTargetCompleted(
              executionId,
              target,
              definition,
              {
                score: report.score,
                passed,
                status: passed ? "passed" : "failed",
                detail: scoreDetail,
              },
              nextEvalId,
              stepIndex,
              totalSteps,
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                activeExecutions.delete(issued.targetToken);
                grants.revoke(issued.targetToken);
                if (issued.graderToken !== null) {
                  activeExecutions.delete(issued.graderToken);
                  grants.revoke(issued.graderToken);
                }
              }),
            ),
          );
          yield* runBody;
        }),
      );
    },
    (
      effect,
      executionId,
      definition,
      target,
      route,
      environmentId,
      stepIndex,
      totalSteps,
      nextEvalId,
    ) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const detail = typeof error === "string" ? error : error.message;
            const failedNow = yield* DateTime.now;
            const evalDigest = yield* provideFs(
              computeEvalDigest(ledger.ledgerDir, definition),
            ).pipe(Effect.orElseSucceed(() => "0".repeat(64)));
            const errorEntry: ModelRoutingRunLogEntry = {
              schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
              evalSessionId: `run-${String(DateTime.toEpochMillis(failedNow))}-${randomToken().slice(0, 8)}`,
              completedAt: DateTime.formatIso(failedNow),
              host: environmentId,
              evalId: definition.evalId,
              evalVersion: definition.evalVersion,
              evalDigest,
              driverKind: target.driverKind,
              harnessProfileVersion: harnessProfileVersionFor(target.driverKind),
              canonicalModel: target.canonicalModel,
              family: route.family,
              options: target.options,
              optionsHash: normalizedOptionsHash(target.options),
              score: null,
              passed: false,
              rejected: true,
              note: detail,
              servedModelIds: [],
              sampleCount: 0,
            };
            yield* ledger.appendRunLog(errorEntry).pipe(Effect.ignoreCause);
            yield* recordTargetCompleted(
              executionId,
              target,
              definition,
              { score: null, passed: false, status: "error", detail },
              nextEvalId,
              stepIndex,
              totalSteps,
            );
          }),
        ),
      ),
  );

  const startRun = Effect.fn("ModelRoutingService.startRun")(function* (
    request: ModelRoutingRunRequest,
  ): Effect.fn.Return<ModelRoutingRunResponse, never> {
    const primaryTarget: EvalTarget = {
      driverKind: request.driverKind,
      providerModelId: request.providerModelId,
      canonicalModel: request.canonicalModel,
      options: request.options,
    };
    const requestedTargets: ReadonlyArray<EvalTarget> = [
      primaryTarget,
      ...(request.additionalTargets ?? []),
    ];
    const seenRequestKeys = new Set<string>();
    for (const target of requestedTargets) {
      const key = targetIdentityKey({
        driverKind: target.driverKind,
        canonicalModel: target.canonicalModel,
        optionsSummary: optionsSummaryOf(target.options),
      });
      if (seenRequestKeys.has(key)) {
        return {
          status: "error",
          code: "duplicate_target",
          detail: `Duplicate target in run request: ${targetLabelOf(target)}.`,
        } as const;
      }
      seenRequestKeys.add(key);
    }
    const label =
      requestedTargets.length === 1
        ? targetLabelOf(primaryTarget)
        : `${targetLabelOf(primaryTarget)} (+${requestedTargets.length - 1} more)`;
    const { snapshot, routes, catalog } = yield* context;
    if (snapshot === null) {
      return {
        status: "error",
        code: "policy_unavailable",
        detail: "No routing policy is available.",
      } as const;
    }
    const definitions = snapshot.evals.evals.filter(
      (definition) => request.evalIds === undefined || request.evalIds.includes(definition.evalId),
    );
    if (definitions.length === 0) {
      return { status: "error", code: "no_evals", detail: "No matching evals to run." } as const;
    }
    const planned: Array<{
      readonly executionId: string;
      readonly target: EvalTarget;
      readonly route: ModelRoutingRoute;
    }> = [];
    for (const target of requestedTargets) {
      const resolved = catalog.resolveProviderModel(target.driverKind, target.providerModelId);
      if (!resolved.mapped) {
        return {
          status: "error",
          code: "uncataloged_model",
          detail: `${target.providerModelId} must be cataloged before it can be evaluated.`,
        } as const;
      }
      if (resolved.canonicalModel !== target.canonicalModel) {
        return {
          status: "error",
          code: "canonical_mismatch",
          detail: `${target.providerModelId} maps to ${resolved.canonicalModel}, not ${target.canonicalModel}.`,
        } as const;
      }
      if (lookupHarnessProfile(harnessProfileVersionFor(target.driverKind)) === undefined) {
        return {
          status: "error",
          code: "unknown_harness",
          detail: `No harness profile for ${target.driverKind}.`,
        } as const;
      }
      const route = selectAttestedRoute(routes, target);
      if (route === undefined) {
        return {
          status: "error",
          code: "no_attested_route",
          detail: `No attested route serves ${target.providerModelId}; evals refuse unattested routes.`,
        } as const;
      }
      planned.push({ executionId: `exec-${randomToken().slice(0, 12)}`, target, route });
    }
    const firstDef = definitions[0];
    const environmentId = yield* source.environmentId;
    const plannedTargets: ReadonlyArray<InternalActiveRunTarget> = planned.map(
      ({ executionId, target }): InternalActiveRunTarget => ({
        executionId,
        canonicalModel: target.canonicalModel,
        driverKind: target.driverKind,
        optionsSummary: optionsSummaryOf(target.options),
        evalId: firstDef?.evalId ?? "",
        stepIndex: 1,
        totalSteps: definitions.length,
        status: "pending",
      }),
    );
    const plannedExecutionIds = new Set(plannedTargets.map((entry) => entry.executionId));
    const reservation = yield* Ref.modify(
      activeRun,
      (
        state,
      ): readonly [
        { readonly reserved: true } | { readonly reserved: false; readonly busyLabel: string },
        ActiveRunState,
      ] => {
        const activeTargetKeys = new Set(state.runningTargets.map(targetIdentityKey));
        const hasDuplicateRunning = plannedTargets.some((entry) =>
          activeTargetKeys.has(targetIdentityKey(entry)),
        );
        if (hasDuplicateRunning) {
          return [{ reserved: false, busyLabel: state.targetLabel ?? label }, state];
        }
        const mergedTargets = [...state.runningTargets, ...plannedTargets];
        const stepEvalIds = state.running
          ? Array.from(new Set([...state.stepEvalIds, ...definitions.map((d) => d.evalId)]))
          : definitions.map((d) => d.evalId);
        const completedTargets = state.running ? state.completedTargets : [];
        return [
          { reserved: true },
          {
            running: true,
            targetLabel:
              mergedTargets.length === 1
                ? label
                : `${mergedTargets[0]?.driverKind ?? ""}/${mergedTargets[0]?.canonicalModel ?? ""} (+${mergedTargets.length - 1} more)`,
            ...(firstDef === undefined
              ? {}
              : { evalId: firstDef.evalId, passBar: firstDef.passBar }),
            stepEvalIds,
            steps: deriveSteps(stepEvalIds, mergedTargets, completedTargets),
            runningTargets: mergedTargets,
            completedTargets,
          },
        ];
      },
    );
    if (!reservation.reserved) {
      return { status: "busy", targetLabel: reservation.busyLabel } as const;
    }
    yield* Ref.update(batchTracker, (tracker) =>
      tracker.activeCount === 0
        ? { activeCount: 1, idle: Deferred.makeUnsafe<void>() }
        : { ...tracker, activeCount: tracker.activeCount + 1 },
    );
    yield* Effect.forEach(
      planned,
      ({ executionId, target, route }) =>
        Effect.forEach(definitions, (definition, index) =>
          runOneEval(
            executionId,
            definition,
            target,
            route,
            environmentId,
            index + 1,
            definitions.length,
            definitions[index + 1]?.evalId,
          ),
        ),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.ensuring(
        Ref.update(activeRun, (state) => {
          const remaining = state.runningTargets.filter(
            (entry) => !plannedExecutionIds.has(entry.executionId),
          );
          return {
            ...state,
            running: remaining.length > 0,
            runningTargets: remaining,
            steps: deriveSteps(state.stepEvalIds, remaining, state.completedTargets),
          };
        }).pipe(
          Effect.andThen(
            Ref.modify(batchTracker, (tracker) => {
              const nextCount = Math.max(0, tracker.activeCount - 1);
              return [
                nextCount === 0 ? tracker.idle : null,
                { ...tracker, activeCount: nextCount },
              ] as const;
            }),
          ),
          Effect.flatMap((idleToComplete) =>
            idleToComplete === null
              ? Effect.void
              : Deferred.succeed(idleToComplete, undefined).pipe(Effect.asVoid),
          ),
        ),
      ),
      Effect.forkDetach,
    );
    return { status: "started", targetLabel: label } as const;
  });

  const skip = Effect.fn("ModelRoutingService.skip")(function* (request: ModelRoutingSkipRequest) {
    yield* ledger.sync;
    const { snapshot } = yield* context;
    if (snapshot === null) {
      return {
        results: request.evalIds.map((evalId) => ({
          evalId,
          status: "error" as const,
          detail: "No routing policy is available.",
        })),
      };
    }
    const environmentId = yield* source.environmentId;
    const harness = harnessProfileVersionFor(request.driverKind);
    const family = catalogFor(snapshot, yield* source.modelManifest).entries.find(
      (entry) =>
        entry.driverKind === request.driverKind && entry.canonicalModel === request.canonicalModel,
    )?.family;
    const results = yield* Effect.forEach(request.evalIds, (evalId) =>
      Effect.gen(function* () {
        const definition = snapshot.evals.evals.find((entry) => entry.evalId === evalId);
        if (definition === undefined || family === undefined) {
          return {
            evalId,
            status: "error" as const,
            detail:
              definition === undefined
                ? `Unknown eval ${evalId}.`
                : `${request.canonicalModel} is not cataloged.`,
          };
        }
        const evalDigest = yield* provideFs(computeEvalDigest(ledger.ledgerDir, definition));
        const result = yield* ledger.skipRecord({
          schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
          driverKind: request.driverKind,
          harnessProfileVersion: harness,
          canonicalModel: request.canonicalModel,
          family,
          options: request.options,
          optionsHash: normalizedOptionsHash(request.options),
          evalId,
          evalVersion: definition.evalVersion,
          evalDigest,
          status: "skipped",
          score: null,
          sampleCount: 0,
          servedModelIds: [],
          evaluatedAt: DateTime.formatIso(yield* DateTime.now),
          evaluatedOnMachine: environmentId,
        });
        return result.status === "written"
          ? { evalId, status: "written" as const }
          : {
              evalId,
              status: "aborted" as const,
              detail: `An ${result.existingStatus} outcome already exists.`,
            };
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({ evalId, status: "error" as const, detail: error.message }),
        ),
      ),
    );
    return { results };
  });

  const getSettings = Effect.gen(function* (): Effect.fn.Return<ModelRoutingSettingsResponse> {
    const status = yield* getStatus;
    const environmentId = yield* source.environmentId;
    const config = yield* ledger.getConfig;
    const snapshot = yield* ledger.getActiveSnapshot;
    const catalog = catalogFor(snapshot, yield* source.modelManifest);
    health.setCatalog(catalog);
    const candidates = yield* source.routeCandidates;
    const routesFile = yield* provideFs(loadRoutesFile(routesFilePath));
    const inventory = buildRouteInventory(candidates, routesFile, catalog);
    const now = yield* Clock.currentTimeMillis;

    const candidateByRouteKey = new Map<string, RouteCandidate>();
    for (const candidate of candidates) {
      const id = routeIdOf(candidate);
      candidateByRouteKey.set(
        [id.environmentId, id.providerInstanceId, id.model, id.accountPoolId].join("\0"),
        candidate,
      );
    }

    const routes: Array<ModelRoutingSettingsRoute> = inventory.map((route) => {
      const key = [
        route.environmentId,
        route.providerInstanceId,
        route.model,
        route.accountPoolId,
      ].join("\0");
      const candidate = candidateByRouteKey.get(key);
      const isDirect =
        candidate !== undefined &&
        candidate.ecpa === undefined &&
        (candidate.baseUrl === undefined || candidate.baseUrl === null || candidate.baseUrl === "");
      const attestationEntry = routesFile.routes.find(
        (entry) =>
          entry.providerInstanceId === route.providerInstanceId &&
          (entry.environmentId === undefined || entry.environmentId === route.environmentId) &&
          (entry.model === undefined || entry.model === route.model) &&
          (entry.accountPoolId === undefined || entry.accountPoolId === route.accountPoolId),
      );
      return {
        ...route,
        health: healthOfRoute(route, candidate?.quota, catalog, now),
        reportsRequestEvidence: candidate?.reportsRequestEvidence === true,
        isDirect,
        ...(attestationEntry !== undefined ? { attestationEntry } : {}),
      };
    });

    const evalDigests: Record<string, string> = {};
    if (snapshot !== null) {
      for (const def of snapshot.evals.evals) {
        const digest = yield* provideFs(computeEvalDigest(ledger.ledgerDir, def)).pipe(
          Effect.orElseSucceed(() => ""),
        );
        if (digest.length > 0) evalDigests[def.evalId] = digest;
      }
    }

    const runs = yield* ledger.listRunLogs;
    const ledgerStatus = yield* ledger.getStatus;
    const harnessProfiles: Record<string, string> = {
      claudeAgent: harnessProfileVersionFor("claudeAgent"),
      codex: harnessProfileVersionFor("codex"),
      antigravity: harnessProfileVersionFor("antigravity"),
    };

    return {
      setupStatus: status.setupStatus,
      environmentId,
      config,
      harnessProfiles,
      evals: snapshot?.evals.evals ?? [],
      evalDigests,
      records: snapshot ? Object.values(snapshot.records) : [],
      runs: [...runs],
      bans: snapshot?.overrides.bans ?? [],
      catalog: [...catalog.entries],
      routes,
      discovery: status.discovery,
      sync: {
        ...status.sync,
        policyStale: ledgerStatus.policyStale,
      },
      activeRun: status.activeRun,
    };
  });

  const saveBenchmark = Effect.fn("ModelRoutingService.saveBenchmark")(function* (
    input: ModelRoutingSaveBenchmarkRequest,
  ): Effect.fn.Return<ModelRoutingSaveBenchmarkResponse, string> {
    const saved = yield* ledger
      .saveBenchmark(input)
      .pipe(Effect.mapError((error) => error.message));
    return { status: "saved" as const, eval: saved.eval, versionBumped: saved.versionBumped };
  });

  const addBan = Effect.fn("ModelRoutingService.addBan")(function* (
    input: ModelRoutingBanRequest,
  ): Effect.fn.Return<{ readonly ok: true }, string> {
    const since = DateTime.formatIso(yield* DateTime.now);
    yield* ledger
      .setBan({
        canonicalModel: yield* bannedName(input.canonicalModel, input.driverKind),
        ...(input.driverKind !== undefined ? { driverKind: input.driverKind } : {}),
        reason: input.reason,
        since,
      })
      .pipe(Effect.mapError((error) => error.message));
    return { ok: true as const };
  });

  const removeBan = Effect.fn("ModelRoutingService.removeBan")(function* (
    input: ModelRoutingUnbanRequest,
  ): Effect.fn.Return<{ readonly ok: true }, string> {
    const snapshot = yield* ledger.getActiveSnapshot;
    const asGiven = snapshot?.overrides.bans.some(
      ({ canonicalModel, driverKind }) =>
        canonicalModel === input.canonicalModel && driverKind === input.driverKind,
    );
    const canonicalModel = asGiven
      ? input.canonicalModel
      : yield* bannedName(input.canonicalModel, input.driverKind);
    yield* ledger
      .removeBan(canonicalModel, input.driverKind)
      .pipe(Effect.mapError((error) => error.message));
    return { ok: true as const };
  });

  const mapSnapshot = Effect.fn("ModelRoutingService.mapSnapshot")(function* (
    input: ModelRoutingMapSnapshotRequest,
  ): Effect.fn.Return<{ readonly ok: true }, string> {
    const { catalog } = yield* context;
    const existing = catalog.entries.find(
      (entry) =>
        entry.driverKind === input.driverKind && entry.canonicalModel === input.canonicalModel,
    );
    yield* ledger
      .mapCatalogAddition({
        driverKind: input.driverKind,
        providerModelId: input.providerModelId ?? input.rawModelId,
        canonicalModel: input.canonicalModel,
        family: input.family,
        harnessCapabilities: existing?.harnessCapabilities ?? {
          access: ["read_only", "worktree_write"],
          structuredOutput: true,
        },
        rawModelIds: [input.rawModelId],
      })
      .pipe(Effect.mapError((error) => error.message));
    return { ok: true as const };
  });

  const setRouteTrust = Effect.fn("ModelRoutingService.setRouteTrust")(function* (
    input: ModelRoutingRouteTrustRequest,
  ): Effect.fn.Return<{ readonly ok: true }, string> {
    if (
      input.trust &&
      (!input.attestedNoCrossFamilyFallback ||
        !input.attestedNoSameFamilyDowngrade ||
        !input.attestedOptionsPassthrough)
    ) {
      return yield* Effect.fail("All three proxy attestation guarantees must be confirmed.");
    }
    const candidates = yield* source.routeCandidates;
    if (input.trust) {
      const matching = candidates.filter(
        (candidate) =>
          candidate.providerInstanceId === input.providerInstanceId &&
          (input.model === undefined || candidate.model === input.model),
      );
      if (matching.length > 0 && matching.every((c) => !c.reportsRequestEvidence)) {
        return yield* Effect.fail(
          "Cannot trust route: server-verified request evidence is incomplete.",
        );
      }
    }
    const existing = yield* provideFs(loadRoutesFile(routesFilePath));
    const filtered = existing.routes.filter(
      (entry) =>
        !(
          entry.providerInstanceId === input.providerInstanceId &&
          (entry.environmentId ?? null) === (input.environmentId ?? null) &&
          (entry.model ?? null) === (input.model ?? null) &&
          (entry.accountPoolId ?? null) === (input.accountPoolId ?? null)
        ),
    );
    const nextRoutes: Array<ModelRoutingRouteAttestationEntry> = [...filtered];
    if (input.trust) {
      nextRoutes.push({
        ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
        providerInstanceId: input.providerInstanceId,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.accountPoolId !== undefined ? { accountPoolId: input.accountPoolId } : {}),
        attestedNoCrossFamilyFallback: true,
        attestedNoSameFamilyDowngrade: true,
        attestedOptionsPassthrough: true,
      });
    }
    yield* provideFs(
      fs
        .makeDirectory(ledger.rootDir, { recursive: true })
        .pipe(Effect.andThen(saveRoutesFile(routesFilePath, { routes: nextRoutes }))),
    ).pipe(Effect.mapError((cause) => `Failed to save routes.json: ${String(cause)}`));
    return { ok: true as const };
  });

  const clearRouteTrip = Effect.fn("ModelRoutingService.clearRouteTrip")(function* (
    input: ModelRoutingClearTripRequest,
  ) {
    const cleared = health.clearHold(
      {
        environmentId: input.environmentId,
        providerInstanceId: input.providerInstanceId,
        canonicalModel: input.canonicalModel,
        accountPoolId: input.accountPoolId,
      },
      yield* Clock.currentTimeMillis,
    );
    yield* saveHolds;
    return { cleared };
  });

  const syncNow = ledger.sync.pipe(Effect.andThen(getSettings));

  const executeEvalTurn = Effect.fn("ModelRoutingService.executeEvalTurn")(function* (
    input: ModelRoutingEvalTurnRequest,
  ): Effect.fn.Return<ModelRoutingEvalTurnResponse, EvalTurnError> {
    if (Option.isNone(turnRunnerOption)) {
      return yield* Effect.fail<EvalTurnError>({
        code: "provider_fatal",
        detail: "Eval turn runner is not configured on this server.",
        retryable: false,
      });
    }
    const grant = grants.lookup(input.token);
    const active = activeExecutions.get(input.token);
    if (grant === undefined || active === undefined) {
      return yield* Effect.fail<EvalTurnError>({
        code: "invalid_grant",
        detail: "Invalid or expired eval grant token.",
        retryable: false,
      });
    }
    if (active.breaker.tripped !== null) {
      return yield* Effect.fail<EvalTurnError>({
        code: "circuit_open",
        detail: `Eval aborted by circuit breaker (${active.breaker.tripped.code}): ${active.breaker.tripped.detail}`,
        retryable: false,
      });
    }
    const harnessProfileVersion = harnessProfileVersionFor(active.target.driverKind);
    const admission = yield* admit({
      grant: { kind: grant.kind, token: grant.token },
      route: active.route,
      options: active.target.options,
      requestedAccess: active.evalDefinition.harnessAccess,
      requiresEvals: [active.evalDefinition.evalId],
    });
    if (!admission.admitted) {
      return yield* Effect.fail<EvalTurnError>({
        code: "admission_refused",
        detail: admission.reasons.join(" "),
        retryable: false,
      });
    }
    const runId = `eval-run-${randomToken().slice(0, 12)}`;
    const turnResult = yield* turnRunnerOption.value
      .runTurn({
        runId,
        route: active.route,
        target: active.target,
        evalDefinition: active.evalDefinition,
        prompt: input.prompt,
        cwd: input.cwd ?? active.ledgerDir,
      })
      .pipe(
        Effect.mapError((rawError) => classifyEvalTurnError(rawError)),
        Effect.tapError((turnError) =>
          Effect.gen(function* () {
            if (turnError.code === "provider_fatal" || !turnError.retryable) {
              active.breaker.tripped = turnError;
              yield* Deferred.succeed(active.breaker.tripDeferred, turnError).pipe(Effect.ignore);
            } else if (
              turnError.code === "turn_timeout" ||
              turnError.code === "provider_transient" ||
              turnError.code === "turn_failed"
            ) {
              active.breaker.consecutiveFailures += 1;
              if (active.breaker.consecutiveFailures >= active.breaker.maxConsecutiveFailures) {
                active.breaker.tripped = turnError;
                yield* Deferred.succeed(active.breaker.tripDeferred, turnError).pipe(Effect.ignore);
              }
            }
          }),
        ),
      );
    active.breaker.consecutiveFailures = 0;
    const runRecord: ModelRoutingRunRecord = {
      runId,
      route: routeIdOf({ ...active.route, reportsRequestEvidence: true }),
      driverKind: active.target.driverKind,
      canonicalModel: active.target.canonicalModel,
      family: active.route.family,
      options: active.target.options,
      attestation: active.route.attestation,
      effectiveAccess: admission.effectiveAccess,
      structuredOutput: active.route.structuredOutput,
      requestEvidence: turnResult.requestEvidence,
      ...(turnResult.tokenUsage !== undefined ? { tokenUsage: turnResult.tokenUsage } : {}),
    };
    const captured = yield* captureRun(
      grant.kind === "eval_target" ? input.token : null,
      runRecord,
      harnessProfileVersion,
    );
    const servedModelIds = Array.from(
      new Set(
        turnResult.requestEvidence
          .map((entry) => entry.rawModelId)
          .filter((raw): raw is string => raw !== null && raw.length > 0),
      ),
    );
    return {
      runId,
      text: turnResult.text,
      verified: captured.verified,
      servedModelIds,
      failures: captured.failures,
    };
  });

  const updateConfig = Effect.fn("ModelRoutingService.updateConfig")(function* (
    input: ModelRoutingUpdateConfigRequest,
  ): Effect.fn.Return<ModelRoutingSettingsResponse, string> {
    yield* ledger.updateConfig(input).pipe(Effect.mapError((error) => error.message));
    return yield* getSettings;
  });

  return ModelRoutingService.of({
    reportRouteHealth,
    resolveModels: Effect.fn("ModelRoutingService.resolveModels")(function* (
      input: ModelRoutingResolveInput,
    ) {
      return solve(input, yield* solverContext);
    }),
    validateAssignment: Effect.fn("ModelRoutingService.validateAssignment")(function* (
      input: ModelRoutingValidateInput,
    ) {
      return validateAssignment(input, yield* solverContext);
    }),
    admit,
    banRefusal,
    captureRun,
    executeEvalTurn,
    getStatus,
    getSettings,
    saveBenchmark,
    addBan,
    removeBan,
    mapSnapshot,
    setRouteTrust,
    clearRouteTrip,
    syncNow,
    updateConfig,
    startRun,
    skip,
    awaitRun: Effect.gen(function* () {
      while (true) {
        const tracker = yield* Ref.get(batchTracker);
        if (tracker.activeCount === 0) return;
        yield* Deferred.await(tracker.idle);
      }
    }),
  });
});

const collectText = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const decoder = new TextDecoder();
      let text = "";
      for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
      return text + decoder.decode();
    }),
  );

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(ModelRoutingEvalReport));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function resolveEvalTurnApiUrl(
  httpServerOption: Option.Option<HttpServer.HttpServer["Service"]>,
): string | undefined {
  if (Option.isNone(httpServerOption)) return undefined;
  const address = httpServerOption.value.address;
  if (address._tag === "UnixPathAddress") return undefined;
  return `http://${loopbackUrlHostForAddress(address)}:${String(address.port)}/api/model-routing/eval-turn`;
}

const layerProcessExecutor = Layer.effect(
  ModelRoutingEvalExecutor,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const httpServerOption = yield* Effect.serviceOption(HttpServer.HttpServer);
    const evalTurnApiUrl = resolveEvalTurnApiUrl(httpServerOption);
    const spawnEval = Effect.fn("ModelRoutingEvalExecutor.spawn")(function* (
      execution: EvalExecution,
    ) {
      const [command, ...args] = execution.evalDefinition.command;
      if (command === undefined) return yield* Effect.fail("The eval has no command.");
      const targetJson = yield* encodeJson({
        ...execution.target,
        environmentId: execution.route.environmentId,
        providerInstanceId: execution.route.providerInstanceId,
        accountPoolId: execution.route.accountPoolId,
      }).pipe(Effect.mapError(() => "The eval target could not be encoded."));
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: execution.ledgerDir,
          env: {
            T3_MODEL_ROUTING_TARGET_TOKEN: execution.targetToken,
            ...(execution.graderToken === null
              ? {}
              : { T3_MODEL_ROUTING_GRADER_TOKEN: execution.graderToken }),
            ...(evalTurnApiUrl === undefined ? {} : { T3_MODEL_ROUTING_API_URL: evalTurnApiUrl }),
            T3_MODEL_ROUTING_TARGET: targetJson,
          },
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectText(handle.stdout), collectText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) {
        return yield* Effect.fail(`Eval command exited ${String(exitCode)}: ${stderr.trim()}`);
      }
      const lastLine = stdout.trim().split("\n").at(-1) ?? "";
      return yield* Effect.fromOption(decodeReport(lastLine)).pipe(
        Effect.mapError(() => "The eval command's last stdout line is not a valid report."),
      );
    });
    return ModelRoutingEvalExecutor.of({
      run: Effect.fn("ModelRoutingEvalExecutor.run")(function* (execution: EvalExecution) {
        return yield* Effect.scoped(spawnEval(execution)).pipe(
          Effect.timeoutOrElse({
            duration: execution.evalDefinition.timeoutMs ?? 30 * 60 * 1000,
            orElse: () => Effect.fail("The eval command timed out."),
          }),
          Effect.catchCause((cause) =>
            Effect.fail(
              Cause.hasFails(cause)
                ? String(Cause.squash(cause))
                : "The eval command failed to run.",
            ),
          ),
        );
      }),
    });
  }),
);

export const layer = Layer.effect(ModelRoutingService, make);

const layerRouteSource = Layer.effect(
  ModelRoutingRouteSource,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const manifest = yield* ModelManifest.ModelManifest;
    const usage = yield* UsageLimitSources.UsageLimitSources;
    const environmentId = Effect.map(environment.getEnvironmentId, String);
    return ModelRoutingRouteSource.of({
      environmentId,
      providers: registry.getProviders,
      routeCandidates: Effect.gen(function* () {
        return routeCandidatesFromProviders(yield* environmentId, yield* registry.getProviders, {
          sources: yield* usage.current,
          now: yield* Clock.currentTimeMillis,
        });
      }),
      offeredModels: Effect.map(registry.getProviders, offeredModelsFromProviders),
      modelManifest: manifest.current,
    });
  }),
);

/** Shares `LedgerLayer.layer` by reference, so the startup sync and this service use one ledger. */
export const layerLive = layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerRouteSource, layerProcessExecutor, layerLiveTurnRunner, LedgerLayer.layer),
  ),
);

function isActiveRoutingProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated"
  );
}

/** Routes from this server's provider registry: built-in drivers are direct, custom models proxied. */
export function routeCandidatesFromProviders(
  environmentId: string,
  providers: ReadonlyArray<ServerProvider>,
  usage: { readonly sources: UsageLimitSourceSnapshots; readonly now: number },
): ReadonlyArray<RouteCandidate> {
  return providers.filter(isActiveRoutingProvider).flatMap((provider) => {
    const profile = lookupHarnessProfile(harnessProfileVersionFor(provider.driver));
    // A running session moves the displayed time forward without the limits having been read.
    const readAt = usageProbeTime(provider);
    const read =
      provider.usageLimits === undefined || readAt === undefined
        ? provider
        : { ...provider, usageLimits: { ...provider.usageLimits, checkedAt: readAt } };
    return provider.models.map((model) => {
      const quota = modelQuota(read, usage.sources, model.slug, usage.now);
      return {
        environmentId,
        providerInstanceId: provider.instanceId,
        driverKind: provider.driver,
        model: model.slug,
        ...(model.isCustom || model.subProvider !== undefined
          ? { baseUrl: model.subProvider ?? "custom" }
          : {}),
        reportsRequestEvidence: profile?.evidenceComplete === true,
        ...(quota === null ? {} : { quota }),
      };
    });
  });
}

export function offeredModelsFromProviders(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<OfferedModel> {
  return providers.filter(isActiveRoutingProvider).flatMap((provider) =>
    provider.models.map((model) => ({
      driverKind: provider.driver,
      providerModelId: model.slug,
      optionDescriptors: model.capabilities?.optionDescriptors ?? [],
    })),
  );
}
