import {
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  UsageLimitSourceId,
  type OrchestrationV2ProviderTurn,
  type ServerProvider,
  type TurnTokenUsage,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { modelLabel } from "./ProviderDimensions.ts";
import {
  ProviderTurnAnalytics,
  layer,
  providerTurnProperties,
  type ProviderTurnAnalyticsContext,
  type ProviderTurnSegment,
} from "./ProviderUsageAnalytics.ts";

const makeServerProvider = (driver: string, models: ReadonlyArray<string>): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-01T12:00:00.000Z",
  models: models.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
});

const limits = (
  kind: "session" | "weekly",
  resetsAt: string,
): NonNullable<ServerProvider["usageLimits"]> => ({
  checkedAt: "1970-01-01T00:00:00.000Z",
  windows: [{ id: kind, kind, label: kind, usedPercent: 100, resetsAt }],
});

const providers: ReadonlyArray<ServerProvider> = [
  {
    ...makeServerProvider("codex", ["gpt-6-sol"]),
    // A week that ends within five hours is still the weekly limit.
    usageLimits: {
      checkedAt: "1970-01-01T00:00:00.000Z",
      windows: [
        ...limits("weekly", "1970-01-01T02:00:30.000Z").windows,
        // Another model's limit with the same reset did not end the run.
        {
          ...limits("session", "1970-01-01T02:00:00.000Z").windows[0]!,
          modelIds: ["gpt-6-luna"],
        },
      ],
    },
  },
  makeServerProvider("claudeAgent", ["claude-opus-5-5"]),
];
const label = (driver: string, model: string) => modelLabel(providers, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (
  input: number,
  output: number,
  extra: Partial<Extract<TurnTokenUsage, { readonly usageStatus: "complete" }>> = {},
): TurnTokenUsage => ({
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  inputTokens: input,
  outputTokens: output,
  ...extra,
});

const turn = (id: string, usage: TurnTokenUsage): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: at(1_000),
  completedAt: at(4_000),
  turnTokenUsage: usage,
});

const context = (runId: string, segment: ProviderTurnSegment): ProviderTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-sol",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "priority" },
    ],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
  segment,
});

const settled = (runId: string) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning: false,
});

/** Another login, whose own limit says nothing about a run here. */
const hub: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("hub"),
  label: "Hub",
  kind: "cliproxy",
  checkedAt: "1970-01-01T00:00:00.000Z",
  accounts: [
    {
      id: "account",
      driver: ProviderDriverKind.make("codex"),
      usageLimits: limits("session", "1970-01-01T02:00:00.000Z"),
    },
  ],
};

describe("provider usage reporting", () => {
  it.effect(
    "records one request across a continuation, a child, a replay, and a late child",
    () => {
      const recorded: Array<readonly [string, unknown]> = [];
      const layerTest = layer.pipe(
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              AnalyticsService.AnalyticsService,
              AnalyticsService.AnalyticsService.of({
                record: (event, properties) =>
                  Effect.sync(() => {
                    recorded.push([event, properties]);
                    return true;
                  }),
                flush: Effect.void,
                recordOwners: () => Effect.void,
              }),
            ),
            Layer.succeed(UsageLimitSources.UsageLimitSources, {
              current: Effect.succeed([hub]),
              streamChanges: Stream.empty,
              refresh: Effect.void,
              consumeResetCredit: () => Effect.die("unused"),
            }),
            Layer.effect(
              ProviderRegistry.ProviderRegistry,
              Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...base,
                  getProviders: Effect.succeed(providers),
                }),
              ),
            ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
          ),
        ),
      );
      return Effect.gen(function* () {
        const analytics = yield* ProviderTurnAnalytics;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,task_id,requested_at,mode)
          VALUES ('m','private-bot','t','run-a','private assignment','private-trigger','2026-12-20T00:00:00Z','new_thread'),
                 ('m-b','private-bot','t-b','run-b','private assignment',NULL,'2026-12-20T00:00:00Z','new_thread')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES ('run-a','t',1,'codex','completed','2026-12-20T00:00:00Z','{"userMessageId":"m"}'),
                 ('run-b','t-b',1,'codex','completed','2026-12-20T00:00:00Z','{"userMessageId":"m-b"}')`;
        yield* sql`INSERT INTO ultra_bot_telemetry_events(event_id,schema_version,kind,occurred_at,recorded_at,bot_id,logical_bot_id,payload_json)
          VALUES ('bot.run.requested:m',1,'bot.run.requested','2026-12-20','2026-12-20','private-bot','private-bot','{"triggerType":"interval","botModelRole":"secondary","botFallbackReason":"usage_limited"}'),
                 ('bot.run.requested:m-b',1,'bot.run.requested','2026-12-20','2026-12-20','private-bot','private-bot','{"triggerType":null,"botModelRole":"primary","botFallbackReason":null}')`;
        const root = context("run-a", "initial");
        yield* analytics.runStarted({
          runId: RunId.make("run-a"),
          threadId: ThreadId.make("t"),
          projectId: ProjectId.make("p"),
          isFirstRun: true,
          driver: "codex",
          context: root,
        });
        const first = { driver: "codex", context: root };
        const firstTurn = turn("root", complete(100, 10, { models: ["gpt-6-sol"] }));
        yield* analytics.turnCompleted({ ...first, providerTurn: firstTurn });
        yield* analytics.turnCompleted({ ...first, providerTurn: firstTurn });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "continuation"),
          providerTurn: turn("goal", complete(50, 5, { models: ["gpt-6-sol"] })),
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          providerTurn: turn("child", complete(20, 2)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          providerTurn: turn("late-child", complete(7, 1)),
        });
        yield* analytics.runSettled(settled("run-a"));
        const followUp = context("run-b", "initial");
        yield* analytics.runStarted({
          runId: RunId.make("run-b"),
          threadId: ThreadId.make("t-b"),
          projectId: ProjectId.make("p"),
          isFirstRun: false,
          driver: "codex",
          context: {
            ...followUp,
            modelSelection: {
              ...followUp.modelSelection,
              auto: {
                level: "high",
                request: "default",
                without: { driver: ProviderDriverKind.make("claudeAgent"), model: "private-model" },
              },
            },
          },
        });
        yield* analytics.runSettled({
          ...settled("run-b"),
          status: "failed",
          failure: {
            class: "usage_limit",
            message: "private limit text",
            code: null,
            retryable: null,
            resetAt: "1970-01-01T02:00:00.000Z",
          },
        });

        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES ('wake','t',2,'codex','completed','2026-12-20','{"userMessageId":"monitor"}'),
                 ('follow-up','t',3,'codex','completed','2026-12-20','{"userMessageId":"user"}'),
                 ('later','t',4,'codex','completed','2026-12-21','{"userMessageId":"new"}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
          VALUES ('monitor','t','wake','user',0,'2026-12-20','2026-12-20','{"notification":{"source":{"kind":"monitor","pullRequest":{}}}}'),
                 ('user','t','follow-up','user',0,'2026-12-20','2026-12-20','{}')`;
        yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,task_id,requested_at,mode)
          VALUES ('new','private-bot','t','later','','later-trigger','2026-12-21','continue')`;
        for (const id of ["wake", "follow-up"]) {
          yield* analytics.turnCompleted({
            driver: "codex",
            context: context(id, "initial"),
            providerTurn: turn(id, complete(10, 1)),
          });
        }
        expect(recorded.at(-2)).toEqual([
          "provider.turn.completed",
          expect.objectContaining({
            botId: hashTelemetryId("private-bot"),
            triggerId: hashTelemetryId("private-trigger"),
            triggerType: "interval",
          }),
        ]);
        expect(recorded.at(-1)?.[1]).not.toHaveProperty("botId");
        const requests = recorded.filter(([event]) => event === "provider.request.completed");
        expect(recorded.filter(([event]) => event === "provider.turn.completed")).toHaveLength(7);
        expect(recorded[0]?.[1]).toMatchObject({
          botId: hashTelemetryId("private-bot"),
          triggerId: hashTelemetryId("private-trigger"),
          triggerType: "interval",
          botModelRole: "secondary",
          botFallbackReason: "usage_limited",
        });
        expect(JSON.stringify(recorded)).not.toContain("private");
        expect(requests).toHaveLength(2);
        // The whole payload: no run, turn, or thread ids, prompts, or raw model names.
        expect(requests[0]?.[1]).toEqual({
          reportVersion: 2,
          provider: "codex",
          requestKind: "user",
          terminalStatus: "completed",
          lifecycleObserved: true,
          limitHit: "none",
          selection: "explicit",
          source: "own",
          model: "gpt-6-sol",
          effort: "xhigh",
          serviceTier: "fast",
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          scheduled: false,
          subagent: false,
          providerTurns: 2,
          continuations: 1,
          steeringRestarts: 0,
          usageStatus: "complete",
          inputTokens: 150,
          outputTokens: 15,
          nativeChildTurns: 1,
          childUsageStatus: "complete",
          childInputTokens: 20,
          childOutputTokens: 2,
          durationMs: 8_000,
          botId: hashTelemetryId("private-bot"),
          triggerId: hashTelemetryId("private-trigger"),
          triggerType: "interval",
          botModelRole: "secondary",
          botFallbackReason: "usage_limited",
        });
        expect(requests[1]?.[1]).toMatchObject({
          providerTurns: 0,
          usageStatus: "unavailable",
          limitHit: "weekly",
          selection: "default",
          autoLevel: "high",
          autoReason: "stayed_put",
          withoutProvider: "claudeAgent",
          withoutModel: "custom:claudeAgent",
          botId: hashTelemetryId("private-bot"),
          botModelRole: "primary",
        });
        expect(requests[1]?.[1]).not.toHaveProperty("botFallbackReason");
      }).pipe(Effect.provide(layerTest));
    },
  );

  it("reports catalog models by slug, custom models by driver, and closed efforts only", () => {
    const routed = (model: string, variant: string) =>
      providerTurnProperties(
        {
          driver: "opencode",
          context: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("opencode"),
              model,
              options: [{ id: "variant", value: variant }],
            },
          },
          providerTurn: turn("t", complete(1, 1, { models: [model] })),
        },
        label,
      );
    expect(routed("my-proxy/claude-opus-5-5", "high")).toMatchObject({
      model: "claude-opus-5-5",
      observedModel: "claude-opus-5-5",
      effort: "high",
    });
    const local = routed("ollama/acme-internal", "secret-variant");
    expect(local).toMatchObject({
      model: "custom:opencode",
      observedModel: "custom:opencode",
    });
    expect(local).not.toHaveProperty("effort");
  });
});
