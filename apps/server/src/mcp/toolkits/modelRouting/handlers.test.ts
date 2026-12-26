import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MODEL_ROUTING_SCHEMA_VERSION,
  type ModelRoutingRecord,
  type ModelRoutingSettingsResponse,
  type ModelRoutingSettingsRoute,
} from "@t3tools/contracts/modelRouting";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { ModelRoutingService } from "../../../modelRouting/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as ModelRoutingHandlers from "./handlers.ts";
import { ModelRoutingToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:model-routing");
const threadId = ThreadId.make("thread:model-routing");
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const unusedModelRoutingService: typeof ModelRoutingService.Service = {
  reportRouteHealth: () => Effect.die("unused ModelRoutingService.reportRouteHealth"),
  resolveModels: () => Effect.die("unused ModelRoutingService.resolveModels"),
  validateAssignment: () => Effect.die("unused ModelRoutingService.validateAssignment"),
  admit: () => Effect.die("unused ModelRoutingService.admit"),
  banRefusal: () => Effect.die("unused ModelRoutingService.banRefusal"),
  captureRun: () => Effect.die("unused ModelRoutingService.captureRun"),
  executeEvalTurn: () => Effect.die("unused ModelRoutingService.executeEvalTurn"),
  getStatus: Effect.die("unused ModelRoutingService.getStatus"),
  getSettings: Effect.die("unused ModelRoutingService.getSettings"),
  saveBenchmark: () => Effect.die("unused ModelRoutingService.saveBenchmark"),
  addBan: () => Effect.die("unused ModelRoutingService.addBan"),
  removeBan: () => Effect.die("unused ModelRoutingService.removeBan"),
  mapSnapshot: () => Effect.die("unused ModelRoutingService.mapSnapshot"),
  setRouteTrust: () => Effect.die("unused ModelRoutingService.setRouteTrust"),
  clearRouteTrip: () => Effect.die("unused ModelRoutingService.clearRouteTrip"),
  syncNow: Effect.die("unused ModelRoutingService.syncNow"),
  updateConfig: () => Effect.die("unused ModelRoutingService.updateConfig"),
  startRun: () => Effect.die("unused ModelRoutingService.startRun"),
  skip: () => Effect.die("unused ModelRoutingService.skip"),
  awaitRun: Effect.die("unused ModelRoutingService.awaitRun"),
};

const makeDeps = (service: Partial<typeof ModelRoutingService.Service>) =>
  Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:model-routing",
      thread: {
        threadId,
        providerSessionId: "provider:model-routing",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    liveThreadsLayer,
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused ServerEnvironment.getDescriptor"),
    }),
    Layer.succeed(ModelRoutingService, { ...unusedModelRoutingService, ...service }),
  );

const makeRecord = (
  canonicalModel: string,
  evalId: string,
  evaluatedAt: string,
  score: number,
): ModelRoutingRecord => ({
  schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
  driverKind: "codex",
  harnessProfileVersion: "codex:v1",
  canonicalModel,
  family: "openai",
  options: {},
  optionsHash: HASH_A,
  evalId,
  evalVersion: 1,
  evalDigest: HASH_B,
  status: "passed",
  score,
  sampleCount: 1,
  servedModelIds: [canonicalModel],
  evaluatedAt,
  evaluatedOnMachine: environmentId,
});

const makeRoute = (canonicalModel: string): ModelRoutingSettingsRoute => ({
  environmentId,
  providerInstanceId: "codex",
  model: canonicalModel,
  accountPoolId: "default",
  driverKind: "codex",
  canonicalModel,
  family: "openai",
  attestation: "attested",
  access: ["read_only"],
  structuredOutput: true,
  health: {
    tier: "unknown",
    usable: true,
    headroomPercent: null,
    recoversAt: null,
    quotaRecovery: false,
  },
  reportsRequestEvidence: true,
  isDirect: true,
});

const makeSettings = (
  overrides: Partial<ModelRoutingSettingsResponse> = {},
): ModelRoutingSettingsResponse => ({
  setupStatus: "configured",
  environmentId,
  config: {
    ledgerRemoteUrl: "https://example.invalid/ledger.git",
    ledgerBranch: "main",
    maxOfflinePolicyAgeMs: 86_400_000,
  },
  harnessProfiles: { codex: "codex:v1" },
  evals: [
    {
      evalId: "coding",
      evalVersion: 1,
      name: "Coding",
      command: ["node", "evals/coding.mjs"],
      inputs: ["evals/coding.mjs"],
      passBar: 0.8,
      harnessAccess: "read_only",
      requiresStructuredOutput: false,
    },
    {
      evalId: "review",
      evalVersion: 2,
      name: "Review",
      command: ["node", "evals/review.mjs"],
      inputs: ["evals/review.mjs"],
      passBar: 0.85,
      harnessAccess: "read_only",
      requiresStructuredOutput: true,
    },
  ],
  evalDigests: { coding: HASH_B },
  records: [
    makeRecord("gpt-6.1-sol", "coding", "2026-12-01T00:00:00Z", 0.91),
    makeRecord("claude-opus-5-5", "review", "2026-12-02T00:00:00Z", 0.95),
  ],
  runs: [],
  bans: [],
  catalog: [],
  routes: [makeRoute("gpt-6.1-sol"), makeRoute("claude-opus-5-5")],
  discovery: {
    uncatalogedModels: [],
    unevaluatedModels: [],
    snapshotDrifts: [],
    uncatalogedSnapshots: [],
  },
  sync: {
    lastPulledAt: "2026-12-08T12:00:00Z",
    unpushedCount: 0,
    lastSyncError: null,
    policyStale: false,
  },
  activeRun: {
    running: false,
    steps: [],
  },
  ...overrides,
});

it.effect(
  "resolves models, validates assignments and stamps health reports with this environment",
  () =>
    Effect.gen(function* () {
      const reported: Array<unknown> = [];
      const dependencies = makeDeps({
        resolveModels: (input) =>
          Effect.succeed({ status: "invalid" as const, errors: [`${input.slots.length} slot`] }),
        validateAssignment: () => Effect.succeed({ valid: true, violations: [] }),
        reportRouteHealth: (input) =>
          Effect.sync(() => {
            reported.push(input);
            return {
              key: "k",
              canonicalModel: input.model,
              health: {
                tier: "unknown" as const,
                usable: true,
                headroomPercent: null,
                recoversAt: null,
                quotaRecovery: false,
              },
            };
          }),
      });
      const slot = {
        slot: "a",
        access: "read_only" as const,
        structuredOutput: false,
        weight: "normal" as const,
        requiresEvals: ["e1"],
      };
      yield* Effect.gen(function* () {
        const toolkit = yield* ModelRoutingToolkit;
        const resolved = yield* toolkit.handle("t3_resolve_models", { slots: [slot] }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
        const validated = yield* toolkit
          .handle("t3_validate_assignment", { slots: [slot], assignments: [] })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        const health = yield* toolkit
          .handle("t3_report_route_health", {
            providerInstanceId: "codex",
            model: "gpt-6.1-sol",
            accountPoolId: "default",
            driverKind: "codex",
            report: { state: "unknown" },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        expect([resolved, validated, health, reported]).toEqual([
          { status: "invalid", errors: ["1 slot"] },
          { valid: true, violations: [] },
          {
            key: "k",
            canonicalModel: "gpt-6.1-sol",
            health: {
              tier: "unknown",
              usable: true,
              headroomPercent: null,
              recoversAt: null,
              quotaRecovery: false,
            },
          },
          [
            {
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              accountPoolId: "default",
              driverKind: "codex",
              report: { state: "unknown" },
              environmentId,
            },
          ],
        ]);
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ModelRoutingHandlers.layer).pipe(
            Layer.provideMerge(dependencies),
          ),
        ),
      );
    }),
);

it.effect("returns bounded, filterable model routing status and syncs the ledger", () =>
  Effect.gen(function* () {
    let syncCalls = 0;
    const settings = makeSettings();
    const dependencies = makeDeps({
      getSettings: Effect.succeed(settings),
      syncNow: Effect.sync(() => {
        syncCalls += 1;
        return settings;
      }),
    });

    yield* Effect.gen(function* () {
      const toolkit = yield* ModelRoutingToolkit;
      const fullStatus = yield* toolkit.handle("t3_model_routing_status", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );
      const filteredStatus = yield* toolkit
        .handle("t3_model_routing_status", { evalId: "coding", canonicalModel: "gpt-6.1-sol" })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      const synced = yield* toolkit.handle("t3_model_routing_sync", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );

      expect([fullStatus, filteredStatus, synced, syncCalls]).toEqual([
        {
          setupStatus: "configured",
          environmentId,
          sync: settings.sync,
          activeRun: settings.activeRun,
          discovery: settings.discovery,
          evals: settings.evals,
          routes: settings.routes,
          routesTotal: 2,
          records: [settings.records[1], settings.records[0]],
          recordsTotal: 2,
          bans: [],
          truncated: false,
        },
        {
          setupStatus: "configured",
          environmentId,
          sync: settings.sync,
          activeRun: settings.activeRun,
          discovery: settings.discovery,
          evals: [settings.evals[0]],
          routes: [settings.routes[0]],
          routesTotal: 1,
          records: [settings.records[0]],
          recordsTotal: 1,
          bans: [],
          truncated: false,
        },
        {
          setupStatus: "configured",
          sync: settings.sync,
          evalCount: 2,
          recordCount: 2,
          routeCount: 2,
        },
        1,
      ]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ModelRoutingHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);

it.effect("truncates status records and routes to keep MCP responses compact", () =>
  Effect.gen(function* () {
    const manyRecords = Array.from({ length: 205 }, (_, i) =>
      makeRecord(
        `model-${i}`,
        "coding",
        `2026-12-08T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        0.9,
      ),
    );
    const manyRoutes = Array.from({ length: 203 }, (_, i) => makeRoute(`model-${i}`));
    const settings = makeSettings({ records: manyRecords, routes: manyRoutes });
    const dependencies = makeDeps({
      getSettings: Effect.succeed(settings),
    });

    yield* Effect.gen(function* () {
      const toolkit = yield* ModelRoutingToolkit;
      const result = yield* toolkit.handle("t3_model_routing_status", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );
      expect({
        recordsLen: result && "records" in result ? result.records.length : -1,
        recordsTotal: result && "recordsTotal" in result ? result.recordsTotal : -1,
        routesLen: result && "routes" in result ? result.routes.length : -1,
        routesTotal: result && "routesTotal" in result ? result.routesTotal : -1,
        truncated: result && "truncated" in result ? result.truncated : false,
        firstModel: result && "records" in result ? result.records[0]?.canonicalModel : "",
      }).toEqual({
        recordsLen: 200,
        recordsTotal: 205,
        routesLen: 200,
        routesTotal: 203,
        truncated: true,
        firstModel: "model-204",
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ModelRoutingHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);

it.effect("runs evals with and without wait, handles busy runs, skips, and saves benchmarks", () =>
  Effect.gen(function* () {
    const startCalls: Array<unknown> = [];
    const skipCalls: Array<unknown> = [];
    const saveCalls: Array<unknown> = [];
    let awaitCalls = 0;
    let runMode: "started" | "busy" = "started";

    const dependencies = makeDeps({
      banRefusal: ({ instanceId, model }) =>
        Effect.succeed(
          instanceId === "codex" && model === "gpt-5.4" ? "The user banned gpt-5.4." : null,
        ),
      startRun: (request) =>
        Effect.sync(() => {
          startCalls.push(request);
          if (runMode === "busy") {
            return { status: "busy" as const, targetLabel: "codex/other" };
          }
          return {
            status: "started" as const,
            targetLabel: `${request.driverKind}/${request.canonicalModel}`,
          };
        }),
      awaitRun: Effect.sync(() => {
        awaitCalls += 1;
      }),
      getStatus: Effect.succeed({
        setupStatus: "configured" as const,
        discovery: {
          uncatalogedModels: [],
          unevaluatedModels: [],
          snapshotDrifts: [],
          uncatalogedSnapshots: [],
        },
        sync: {
          lastPulledAt: "2026-12-08T12:00:00Z",
          unpushedCount: 0,
          lastSyncError: null,
        },
        activeRun: {
          running: false,
          targetLabel: "codex/gpt-6.1-sol",
          steps: [{ evalId: "coding", status: "passed" as const, detail: "0.95" }],
        },
      }),
      skip: (request) =>
        Effect.sync(() => {
          skipCalls.push(request);
          return {
            results: request.evalIds.map((evalId) => ({
              evalId,
              status: "written" as const,
            })),
          };
        }),
      saveBenchmark: (request) =>
        Effect.suspend(() => {
          saveCalls.push(request);
          if (request.name === "Invalid") {
            return Effect.fail("Input file missing");
          }
          return Effect.succeed({
            status: "saved" as const,
            versionBumped: true,
            eval: {
              evalId: request.evalId ?? "new_eval",
              evalVersion: 2,
              name: request.name,
              command: request.command,
              inputs: request.inputs,
              passBar: request.passBar,
              harnessAccess: request.harnessAccess,
              requiresStructuredOutput: request.requiresStructuredOutput,
            },
          });
        }),
    });

    yield* Effect.gen(function* () {
      const toolkit = yield* ModelRoutingToolkit;

      const started = yield* toolkit
        .handle("t3_model_routing_run_eval", {
          driverKind: "codex",
          providerModelId: "gpt-6.1-sol",
          canonicalModel: "gpt-6.1-sol",
          options: { reasoningEffort: "high" },
          evalIds: ["coding"],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      const completed = yield* toolkit
        .handle("t3_model_routing_run_eval", {
          driverKind: "codex",
          providerModelId: "gpt-6.1-sol",
          canonicalModel: "gpt-6.1-sol",
          options: {},
          wait: true,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      runMode = "busy";
      const busy = yield* toolkit
        .handle("t3_model_routing_run_eval", {
          driverKind: "codex",
          providerModelId: "gpt-6.1-sol",
          canonicalModel: "gpt-6.1-sol",
          options: {},
          wait: true,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      const banned = yield* toolkit
        .handle("t3_model_routing_run_eval", {
          driverKind: "codex",
          providerModelId: "gpt-5.4",
          canonicalModel: "gpt-5.4",
          options: {},
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      const skipped = yield* toolkit
        .handle("t3_model_routing_skip_eval", {
          driverKind: "codex",
          canonicalModel: "gpt-6.1-sol",
          options: {},
          evalIds: ["coding"],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      const saved = yield* toolkit
        .handle("t3_model_routing_save_benchmark", {
          evalId: "coding",
          name: "Coding v2",
          command: ["node", "evals/coding.mjs"],
          inputs: ["evals/coding.mjs"],
          passBar: 0.85,
          harnessAccess: "read_only",
          requiresStructuredOutput: false,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      const saveFailed = yield* toolkit
        .handle("t3_model_routing_save_benchmark", {
          name: "Invalid",
          command: ["node", "evals/missing.mjs"],
          inputs: ["evals/missing.mjs"],
          passBar: 0.8,
          harnessAccess: "read_only",
          requiresStructuredOutput: false,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)),
        );

      expect([
        started,
        completed,
        busy,
        banned,
        awaitCalls,
        startCalls,
        skipped,
        skipCalls,
        saved,
        saveFailed?.isFailure,
        saveFailed?.result,
        saveCalls.length,
      ]).toEqual([
        { status: "started", targetLabel: "codex/gpt-6.1-sol" },
        {
          status: "completed",
          targetLabel: "codex/gpt-6.1-sol",
          steps: [{ evalId: "coding", status: "passed", detail: "0.95" }],
          setupStatus: "configured",
          sync: {
            lastPulledAt: "2026-12-08T12:00:00Z",
            unpushedCount: 0,
            lastSyncError: null,
          },
        },
        { status: "busy", targetLabel: "codex/other" },
        new OrchestratorMcpFailure({
          code: "model_unavailable",
          message: "The user banned gpt-5.4.",
        }),
        1,
        [
          {
            driverKind: "codex",
            providerModelId: "gpt-6.1-sol",
            canonicalModel: "gpt-6.1-sol",
            options: { reasoningEffort: "high" },
            evalIds: ["coding"],
          },
          {
            driverKind: "codex",
            providerModelId: "gpt-6.1-sol",
            canonicalModel: "gpt-6.1-sol",
            options: {},
          },
          {
            driverKind: "codex",
            providerModelId: "gpt-6.1-sol",
            canonicalModel: "gpt-6.1-sol",
            options: {},
          },
        ],
        { results: [{ evalId: "coding", status: "written" }] },
        [
          {
            driverKind: "codex",
            canonicalModel: "gpt-6.1-sol",
            options: {},
            evalIds: ["coding"],
          },
        ],
        {
          status: "saved",
          versionBumped: true,
          eval: {
            evalId: "coding",
            evalVersion: 2,
            name: "Coding v2",
            command: ["node", "evals/coding.mjs"],
            inputs: ["evals/coding.mjs"],
            passBar: 0.85,
            harnessAccess: "read_only",
            requiresStructuredOutput: false,
          },
        },
        true,
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Input file missing",
        }),
        2,
      ]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ModelRoutingHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);

it.effect(
  "t3_model_routing_map_catalog, set_route_trust, set_ban, clear_trip, and update_config delegate to ModelRoutingService",
  Effect.fnUntraced(function* () {
    const calls: Array<unknown> = [];
    const dependencies = makeDeps({
      mapSnapshot: (input) =>
        Effect.sync(() => {
          calls.push(["mapSnapshot", input]);
          return { ok: true as const };
        }),
      setRouteTrust: (input) =>
        input.trust && !input.attestedOptionsPassthrough
          ? Effect.fail("All three proxy attestation guarantees must be confirmed.")
          : Effect.sync(() => {
              calls.push(["setRouteTrust", input]);
              return { ok: true as const };
            }),
      addBan: (input) =>
        Effect.sync(() => {
          calls.push(["addBan", input]);
          return { ok: true as const };
        }),
      removeBan: (input) =>
        Effect.sync(() => {
          calls.push(["removeBan", input]);
          return { ok: true as const };
        }),
      clearRouteTrip: (input) =>
        Effect.sync(() => {
          calls.push(["clearRouteTrip", input]);
          return { cleared: true };
        }),
      updateConfig: (input) =>
        Effect.sync(() => {
          calls.push(["updateConfig", input]);
          return makeSettings();
        }),
    });

    return yield* Effect.gen(function* () {
      const toolkit = yield* ModelRoutingToolkit;
      const runTool = <A, E, R1, R2>(
        stream: Effect.Effect<
          Stream.Stream<{ readonly result: A; readonly isFailure: boolean }, E, R2>,
          E,
          R1
        >,
      ) =>
        stream.pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)),
        );

      const mapped = (yield* runTool(
        toolkit.handle("t3_model_routing_map_catalog", {
          rawModelId: "gemini-4-neon",
          driverKind: "antigravity",
          canonicalModel: "gemini-4-neon",
          family: "google",
        }),
      ))?.result;

      const trusted = (yield* runTool(
        toolkit.handle("t3_model_routing_set_route_trust", {
          providerInstanceId: "custom-proxy",
          accountPoolId: "pool-a",
          trust: true,
          attestedNoCrossFamilyFallback: true,
          attestedNoSameFamilyDowngrade: true,
          attestedOptionsPassthrough: true,
        }),
      ))?.result;

      const trustRejected = yield* runTool(
        toolkit.handle("t3_model_routing_set_route_trust", {
          providerInstanceId: "custom-proxy",
          trust: true,
          attestedNoCrossFamilyFallback: true,
          attestedNoSameFamilyDowngrade: true,
          attestedOptionsPassthrough: false,
        }),
      );

      const banned = (yield* runTool(
        toolkit.handle("t3_model_routing_set_ban", {
          canonicalModel: "gpt-6.1-sol",
          driverKind: "codex",
          banned: true,
          reason: "Too verbose",
        }),
      ))?.result;

      const banMissingReason = yield* runTool(
        toolkit.handle("t3_model_routing_set_ban", {
          canonicalModel: "gpt-6.1-sol",
          banned: true,
        }),
      );

      const unbanned = (yield* runTool(
        toolkit.handle("t3_model_routing_set_ban", {
          canonicalModel: "gpt-6.1-sol",
          driverKind: "codex",
          banned: false,
        }),
      ))?.result;

      const cleared = (yield* runTool(
        toolkit.handle("t3_model_routing_clear_trip", {
          providerInstanceId: "codex",
          canonicalModel: "gpt-6.1-sol",
          accountPoolId: "default",
        }),
      ))?.result;

      const configured = (yield* runTool(
        toolkit.handle("t3_model_routing_update_config", {
          ledgerRemoteUrl: "https://github.com/org/ledger.git",
          ledgerBranch: "main",
        }),
      ))?.result;

      expect([
        mapped,
        trusted,
        trustRejected?.isFailure,
        trustRejected?.result,
        banned,
        banMissingReason?.isFailure,
        banMissingReason?.result,
        unbanned,
        cleared,
        configured,
        calls,
      ]).toEqual([
        { ok: true },
        { ok: true },
        true,
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "All three proxy attestation guarantees must be confirmed.",
        }),
        { ok: true },
        true,
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A non-empty reason is required when banning a model.",
        }),
        { ok: true },
        { cleared: true },
        {
          setupStatus: "configured",
          sync: {
            lastPulledAt: "2026-12-08T12:00:00Z",
            unpushedCount: 0,
            lastSyncError: null,
            policyStale: false,
          },
          evalCount: 2,
          recordCount: 2,
          routeCount: 2,
        },
        [
          [
            "mapSnapshot",
            {
              rawModelId: "gemini-4-neon",
              driverKind: "antigravity",
              canonicalModel: "gemini-4-neon",
              family: "google",
            },
          ],
          [
            "setRouteTrust",
            {
              providerInstanceId: "custom-proxy",
              accountPoolId: "pool-a",
              trust: true,
              attestedNoCrossFamilyFallback: true,
              attestedNoSameFamilyDowngrade: true,
              attestedOptionsPassthrough: true,
            },
          ],
          [
            "addBan",
            {
              canonicalModel: "gpt-6.1-sol",
              driverKind: "codex",
              reason: "Too verbose",
            },
          ],
          [
            "removeBan",
            {
              canonicalModel: "gpt-6.1-sol",
              driverKind: "codex",
            },
          ],
          [
            "clearRouteTrip",
            {
              environmentId,
              providerInstanceId: "codex",
              canonicalModel: "gpt-6.1-sol",
              accountPoolId: "default",
            },
          ],
          [
            "updateConfig",
            {
              ledgerRemoteUrl: "https://github.com/org/ledger.git",
              ledgerBranch: "main",
            },
          ],
        ],
      ]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ModelRoutingHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);
