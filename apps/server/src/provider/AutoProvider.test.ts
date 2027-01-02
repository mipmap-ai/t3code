import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ModelRoutingInMemory from "../../testkit/ModelRoutingInMemory.ts";
import {
  makePersistenceLayers,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as AutoProvider from "./AutoProvider.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const HOUR = 3_600_000;
const now = Date.parse("2026-09-03T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const threadId = ThreadId.make("thread:auto");

type Recorded = readonly [event: string, properties: Readonly<Record<string, unknown>> | undefined];

/** A subscription halfway through its week. */
const provider = (id: string, usedPercent: number, readAt = now): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: {
    status: "authenticated",
    type: id === "codex" ? "chatgpt" : "oauth-personal",
    email: `${id}@example.com`,
  },
  checkedAt: iso(readAt),
  models: [{ slug: `${id}-model`, name: id, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: iso(readAt),
    windows: [
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent,
        windowDurationMins: 10_080,
        resetsAt: iso(now + 84 * HOUR),
      },
    ],
  },
});

const auto: ModelSelection = {
  instanceId: ProviderInstanceId.make("auto"),
  model: "auto",
  options: [{ id: "effort", value: "high" }],
};
const work = { surface: "thread", projectId: null, runtimeMode: "full-access", threadId } as const;

const at = DateTime.makeUnsafe(now);
const parent = makeThread(threadId, at);
const agentWork = {
  surface: "delegate",
  projectId: null,
  runtimeMode: "full-access",
  requestKey: "delegate",
  inherited: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claudeAgent-model" },
} as const;

const run = <A, E>(
  setup: {
    readonly providers: ReadonlyArray<ServerProvider>;
    /** Providers that refused the thread, the latest last. */
    readonly refusedBy?: ReadonlyArray<string>;
    readonly onRefresh?: Effect.Effect<void>;
    readonly recorded?: Array<Recorded>;
    readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
    readonly botThreadId?: ThreadId;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  },
  test: (autoProvider: (typeof AutoProvider.AutoProvider)["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* refuse(setup.refusedBy ?? []);
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: (setup.threads ?? []).map((thread) =>
        threadCreatedEvent(`event:${thread.id}`, thread, thread.createdAt),
      ),
    });
    if (setup.botThreadId) {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO ultra_bots (id, definition) VALUES ('bot', '{}')`;
      yield* sql`INSERT INTO ultra_bot_chats (thread_id, bot_id) VALUES (${setup.botThreadId}, 'bot')`;
    }
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const layerInputs = Layer.mergeAll(
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        ...registry,
        getProviders: Effect.sync(() => setup.providers),
        refreshInstance: () => Effect.as(setup.onRefresh ?? Effect.void, setup.providers),
      }),
      ProviderAdapterRegistry.layerFromAdapters(
        setup.providers.map(({ instanceId, driver }) =>
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model: "test",
            cwd: "/tmp",
            capabilities: CodexProviderCapabilities,
            turns: [],
          }),
        ),
      ),
    );
    return yield* Effect.flatMap(AutoProvider.AutoProvider, test).pipe(
      Effect.provide(AutoProvider.layer.pipe(Layer.provide(layerInputs))),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderRegistry.layerEmpty,
        ModelRoutingInMemory.layerLedger,
        ModelManifest.layerTest,
        ServerSettings.layerTest(setup.settings),
        makePersistenceLayers().layerAll,
        Layer.succeed(UsageLimitSources.UsageLimitSources, {
          current: Effect.succeed([]),
          streamChanges: Stream.empty,
          refresh: Effect.void,
          consumeResetCredit: () => Effect.succeed({ outcome: "nothingToReset" }),
        }),
        Layer.succeed(AnalyticsService.AnalyticsService, {
          record: (event, properties) =>
            Effect.sync(() => {
              setup.recorded?.push([event, properties]);
              return true;
            }),
          flush: Effect.void,
          recordOwners: () => Effect.void,
        }),
      ),
    ),
  );

/** One failed run for each provider, an hour apart. */
const refuse = Effect.fn(function* (refusals: ReadonlyArray<string>) {
  const sink = yield* EventSink.EventSinkV2;
  const at = (index: number) => DateTime.makeUnsafe(now - (refusals.length - index) * HOUR);
  if (refusals.length === 0) return;
  yield* sink.write({
    events: [
      threadCreatedEvent("event:thread", makeThread(threadId, at(0)), at(0)),
      ...refusals.flatMap((id, index) => {
        const runId = RunId.make(`run:${id}`);
        const instanceId = ProviderInstanceId.make(id);
        const common = { threadId, runId, nodeId: null, providerThreadId: null } as const;
        return [
          runEvent(
            `event:run:${id}`,
            "run.created",
            makeRun(threadId, runId, at(index), {
              ordinal: index + 1,
              status: "failed",
              completedAt: at(index),
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: `${id}-model` },
            }),
            at(index),
          ),
          turnItemUpdatedEvent(
            `event:error:${id}`,
            {
              ...common,
              id: TurnItemId.make(`item:error:${id}`),
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: index + 1,
              status: "failed",
              title: null,
              startedAt: at(index),
              completedAt: at(index),
              updatedAt: at(index),
              type: "error",
              failure: {
                class: "usage_limit",
                message: "Usage limit reached.",
                code: null,
                retryable: null,
                resetAt: iso(now + 10 * HOUR),
              },
            },
            at(index),
          ),
        ];
      }),
    ],
  });
});

describe("AutoProvider", () => {
  it.effect("gives one request one choice, however often it is asked", () =>
    run({ providers: [provider("claudeAgent", 50), provider("codex", 50.5)] }, (autoProvider) =>
      Effect.gen(function* () {
        const pick = (requestKey: string) =>
          autoProvider
            .pick({ ...work, requested: auto, requestKey })
            .pipe(Effect.map((selection): string | undefined => selection?.instanceId));
        const retries = yield* Effect.all([pick("one"), pick("one"), pick("one")], {
          concurrency: "unbounded",
        });
        assert.deepEqual(retries, ["claudeAgent", "claudeAgent", "claudeAgent"]);
        // The first pick counts as use, which tips the next request to the other provider.
        assert.equal(yield* pick("two"), "codex");
      }),
    ),
  );

  it.effect("counts one change away from Auto each time it is turned on", () => {
    const recorded: Array<Recorded> = [];
    const providers = [provider("claudeAgent", 10), provider("codex", 50)];
    return run({ providers, recorded, refusedBy: ["antigravity"] }, (autoProvider) =>
      Effect.gen(function* () {
        const pick = autoProvider.pick({ ...work, requested: auto });
        const from = yield* pick;
        const to = { instanceId: ProviderInstanceId.make("codex"), model: "codex-model" };
        const change = autoProvider.overridden({ threadId, from, to, by: "person" });
        const once = ["auto_provider.decided", "auto_provider.overridden"];
        yield* change;
        yield* change;
        yield* TestClock.adjust("1 second");
        assert.deepEqual(
          recorded.map(([event]) => event),
          once,
        );
        assert.deepEqual(recorded[1]?.[1], {
          by: "person",
          request: "auto",
          level: "high",
          fromProvider: "claudeAgent",
          fromModel: "claudeAgent-model",
          toProvider: "codex",
          toModel: "codex-model",
          turnsSincePick: 0,
          lastRunStatus: "none",
        });
        yield* pick;
        yield* change;
        yield* TestClock.adjust("1 second");
        assert.deepEqual(
          recorded.map(([event]) => event),
          [...once, ...once],
        );
      }),
    );
  });

  it.effect("waits for a missing reading and uses what it says", () => {
    const providers = [provider("claudeAgent", 10, now - 2 * HOUR), provider("codex", 50)];
    return run(
      {
        providers,
        onRefresh: Effect.sync(() => {
          providers[0] = provider("claudeAgent", 90);
        }),
      },
      (autoProvider) =>
        Effect.gen(function* () {
          const selection = yield* autoProvider.pick({ ...work, requested: auto });
          assert.equal(selection?.instanceId, "codex");
        }),
    );
  });

  it.effect("fails a spent start a person asked for, and lets an agent inherit", () => {
    const recorded: Array<Recorded> = [];
    const providers = [provider("claudeAgent", 100), provider("codex", 100)];
    return run({ providers, recorded, threads: [parent] }, (autoProvider) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(autoProvider.pick({ ...work, requested: auto }));
        assert.equal(error.reason, "spent");
        assert.equal(error.reopensAt, now + 84 * HOUR);
        assert.isNull(yield* autoProvider.forAgent({ ...agentWork, parentThreadId: threadId }));
        assert.deepEqual(
          recorded.map(([event, properties]) => [event, properties?.reason]),
          [
            ["auto_provider.decided", "spent"],
            ["auto_provider.decided", "spent"],
          ],
        );
      }),
    );
  });

  it.effect("starts an agent's work on Auto unless a Bot is above it or the setting is off", () => {
    const providers = [provider("claudeAgent", 90), provider("codex", 20)];
    const bot = makeThread(ThreadId.make("thread:bot"), at);
    const underBot = makeThread(ThreadId.make("thread:under-bot"), at, {
      lineage: { ...parent.lineage, parentThreadId: bot.id, relationshipToParent: "subagent" },
    });
    const startedFrom = (
      parentThreadId: ThreadId,
      settings?: Parameters<typeof ServerSettings.layerTest>[0],
    ) =>
      run(
        { providers, threads: [parent, bot, underBot], botThreadId: bot.id, settings },
        (autoProvider) => autoProvider.forAgent({ ...agentWork, parentThreadId, level: "low" }),
      );
    return Effect.gen(function* () {
      const selection = yield* startedFrom(parent.id);
      assert.equal(selection?.instanceId, "codex");
      assert.deepEqual(selection?.auto, {
        level: "low",
        request: "default",
        without: { driver: ProviderDriverKind.make("claudeAgent"), model: "claudeAgent-model" },
      });
      assert.isNull(yield* startedFrom(underBot.id));
      assert.isNull(yield* startedFrom(ThreadId.make("thread:elsewhere")));
      assert.isNull(yield* startedFrom(parent.id, { autoProviderForAgents: false }));
    });
  });

  it.effect("moves a refused thread once, and never back to a provider that refused it", () => {
    const providers = [provider("claudeAgent", 20), provider("codex", 90)];
    const on = (id: string): ModelSelection => ({
      instanceId: ProviderInstanceId.make(id),
      model: `${id}-model`,
      auto: { level: "high", request: "auto" },
    });
    const move = (selection: ModelSelection, refusals: ReadonlyArray<string>) =>
      run({ providers, refusedBy: refusals }, (autoProvider) =>
        autoProvider.move({ ...work, selection }),
      ).pipe(Effect.map((moved) => moved?.instanceId ?? null));
    return Effect.gen(function* () {
      assert.isNull(yield* move(on("codex"), []));
      assert.equal(yield* move(on("claudeAgent"), ["claudeAgent"]), "codex");
      assert.isNull(yield* move(on("codex"), ["claudeAgent", "codex"]));
    });
  });

  it.effect("moves a thread for a fresh reading only, and never leaves it paying per use", () => {
    const selection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claudeAgent-model",
      auto: { level: "high", request: "auto" },
    };
    const move = (claude: ServerProvider, codexUsed: number) =>
      run({ providers: [claude, provider("codex", codexUsed)] }, (autoProvider) =>
        autoProvider.move({ ...work, selection }),
      );
    const perUse: ServerProvider = {
      ...provider("claudeAgent", 20),
      auth: { status: "authenticated", type: "apiKey" },
    };
    return Effect.gen(function* () {
      assert.equal((yield* move(provider("claudeAgent", 100), 20))?.instanceId, "codex");
      assert.isNull(yield* move(provider("claudeAgent", 100, now - 2 * HOUR), 20));
      assert.equal((yield* move(perUse, 20))?.instanceId, "codex");
      const error = yield* Effect.flip(move(perUse, 100));
      assert.include(error, { _tag: "AutoProviderUnavailableError", reason: "spent" });
    });
  });
});
