import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId, SecretRef } from "@t3tools/contracts/baseSchemas";
import type {
  BotMutationInput,
  BotMutationResult,
  BotMutationStep,
  BotTriggerDefinition,
} from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskError, type UltraBot } from "@t3tools/contracts/scheduledTask";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeBotFleet } from "../bots/BotFleet.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { UltraBotCloud, type UltraBotCloudClient } from "./UltraBotCloud.ts";

const NOW = "2026-12-20T12:00:00.000Z";
const SECRET = "hunter2-signing-secret";
const TRIGGER = ScheduledTaskId.make("scheduled-task:trigger-1");

const makeBot = (id: string, overrides: Partial<UltraBot> = {}): UltraBot => ({
  id,
  name: `Bot ${id}`,
  description: "",
  instructions: "Do the job",
  enabled: true,
  projectId: ProjectId.make("project-a"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-1" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  notifications: "attention",
  ...overrides,
});

const interval = (title = "Hourly"): BotTriggerDefinition => ({
  title,
  prompt: "Check in",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
});

/** A host whose state lives in `sql`, so a second call models a restart on the same database. */
const onHost = <A, E>(
  sql: SqlClient.SqlClient,
  secretsByRef: Map<string, string>,
  body: (host: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly sql: SqlClient.SqlClient;
    readonly mutate: (
      operationId: string,
      step: BotMutationStep,
    ) => Effect.Effect<BotMutationResult, ScheduledTaskError>;
    readonly send: (
      input: BotMutationInput,
    ) => Effect.Effect<BotMutationResult, ScheduledTaskError>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const fleet = yield* makeBotFleet;
    return yield* body({
      service,
      sql,
      mutate: (operationId, step) => fleet.mutate({ version: 1, operationId, step }),
      send: (input) => fleet.mutate(input),
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          ProjectService.ProjectService,
          {} as unknown as ProjectService.ProjectService["Service"],
        ),
        Layer.succeed(
          ProviderRegistry.ProviderRegistry,
          {} as unknown as ProviderRegistry.ProviderRegistry["Service"],
        ),
        Layer.fresh(
          ScheduledTaskService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                NodePlatformCrypto.layerDigest,
                NodePlatformCrypto.layerMac,
                Scheduler.layer,
                Layer.succeed(
                  ThreadLaunchService.ThreadLaunchService,
                  {} as unknown as ThreadLaunchService.ThreadLaunchService["Service"],
                ),
                Layer.succeed(
                  ThreadManagementService.ThreadManagementService,
                  {} as unknown as ThreadManagementService.ThreadManagementService["Service"],
                ),
                Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
                  namedProjectsRoot: "/projects",
                  isScratchProject: () => Effect.succeed(false),
                } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
                Layer.succeed(SecretRequests.SecretRequests, {
                  consume: ({ ref }: { readonly ref: string }) => {
                    const value = secretsByRef.get(ref);
                    secretsByRef.delete(ref);
                    return value === undefined
                      ? Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }))
                      : Effect.succeed(value);
                  },
                } as unknown as SecretRequests.SecretRequests["Service"]),
                Layer.succeed(
                  ScheduledTaskService.ScheduledTaskWebhookOrigin,
                  Effect.succeed({ relayHookBaseUrl: null }),
                ),
                ManagedPolicy.layerTest(),
              ),
            ),
          ),
        ),
      ),
    ),
    Effect.provideService(SqlClient.SqlClient, sql),
  );

const withHost = <A, E>(
  body: Parameters<typeof onHost<A, E>>[2],
  secretsByRef = new Map<string, string>(),
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sql = yield* SqlClient.SqlClient;
    return yield* onHost(sql, secretsByRef, body);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const expectApplied = (result: BotMutationResult) => {
  assert.equal(result.status, "applied", JSON.stringify(result));
  return result as Extract<BotMutationResult, { status: "applied" }>;
};

it.effect("creates the parent then a trigger, and replays both without writing again", () =>
  withHost(({ service, mutate }) =>
    Effect.gen(function* () {
      const parent = expectApplied(
        yield* mutate("op-parent", { type: "createBot", bot: makeBot("a") }),
      );
      assert.deepInclude(parent, {
        step: "createBot",
        botId: "a",
        botRevision: 1,
        replayed: false,
      });

      const create = {
        type: "upsertTrigger",
        botId: "a",
        triggerId: TRIGGER,
        expectedTriggerRevision: null,
        expectedBotRevision: 1,
        trigger: interval(),
      } as const;
      const trigger = expectApplied(yield* mutate("op-trigger", create));
      assert.deepInclude(trigger, { triggerId: TRIGGER, triggerRevision: 1, replayed: false });

      const { tasks } = yield* service.list();
      assert.equal(tasks.length, 1);
      assert.deepInclude(tasks[0], { id: TRIGGER, botId: "a", revision: 1 });
      assert.equal(tasks[0]!.projectId, "project-a");

      const replayParent = expectApplied(
        yield* mutate("op-parent", { type: "createBot", bot: makeBot("a") }),
      );
      const replayTrigger = expectApplied(yield* mutate("op-trigger", create));
      assert.isTrue(replayParent.replayed && replayTrigger.replayed);
      assert.equal(replayTrigger.appliedAt, trigger.appliedAt);
      assert.equal((yield* service.list()).tasks[0]!.revision, 1);

      const reused = yield* mutate("op-trigger", { ...create, trigger: interval("Other") });
      assert.deepInclude(reused, { status: "rejected", reason: "operation_reused" });
    }),
  ),
);

it.effect("accepts sibling triggers at the create revision until the Bot itself changes", () =>
  withHost(({ service, mutate }) =>
    Effect.gen(function* () {
      const parent = expectApplied(
        yield* mutate("parent", { type: "createBot", bot: makeBot("a") }),
      );
      const add = (id: string) =>
        mutate(id, {
          type: "upsertTrigger",
          botId: "a",
          triggerId: ScheduledTaskId.make(id),
          expectedTriggerRevision: null,
          expectedBotRevision: parent.botRevision!,
          trigger: interval(id),
        });
      expectApplied(yield* add("first"));
      expectApplied(yield* add("second"));
      yield* service.botCommand({
        type: "save",
        create: false,
        bot: makeBot("a", { limitMinutes: 5 }),
      });
      assert.isTrue(expectApplied(yield* add("second")).replayed);
      assert.deepInclude(yield* add("third"), {
        status: "conflict",
        target: "bot",
        currentRevision: 2,
      });
      assert.sameMembers(
        (yield* service.list()).tasks.map((task) => task.id),
        ["first", "second"],
      );
    }),
  ),
);

it.effect("rejects a parent that exists and leaves no receipt for a refused trigger", () =>
  withHost(({ service, mutate }) =>
    Effect.gen(function* () {
      expectApplied(yield* mutate("op-1", { type: "createBot", bot: makeBot("b") }));
      const again = yield* mutate("op-2", { type: "createBot", bot: makeBot("b") });
      assert.deepInclude(again, { status: "rejected", reason: "already_exists", target: "bot" });

      const past = {
        type: "upsertTrigger",
        botId: "b",
        triggerId: TRIGGER,
        expectedTriggerRevision: null,
        trigger: {
          ...interval(),
          schedule: { type: "once", runAt: "2026-01-01T09:00:00Z" },
        },
      } as const;
      const refused = yield* mutate("op-3", past);
      assert.deepInclude(refused, { status: "rejected", reason: "refused", target: "trigger" });
      assert.equal((yield* service.list()).tasks.length, 0);

      // A refused step stored nothing, so the corrected request goes out under a new id.
      expectApplied(yield* mutate("op-4", { ...past, trigger: interval() }));
      const missingBot = yield* mutate("op-5", { ...past, botId: "nope", trigger: interval() });
      assert.deepInclude(missingBot, { status: "rejected", reason: "not_found", target: "bot" });
    }),
  ),
);

it.effect("refuses stale, deleted, recreated, foreign and replaced trigger targets", () =>
  withHost(({ service, mutate }) =>
    Effect.gen(function* () {
      expectApplied(yield* mutate("p-a", { type: "createBot", bot: makeBot("a") }));
      expectApplied(yield* mutate("p-b", { type: "createBot", bot: makeBot("b") }));
      const upsert = (expectedTriggerRevision: number | null, botId = "a") =>
        ({
          type: "upsertTrigger",
          botId,
          triggerId: TRIGGER,
          expectedTriggerRevision,
          trigger: interval(`Edit ${expectedTriggerRevision}`),
        }) as const;
      expectApplied(yield* mutate("t-1", upsert(null)));
      const edited = expectApplied(yield* mutate("t-2", upsert(1)));
      assert.equal(edited.triggerRevision, 2);

      assert.deepInclude(yield* mutate("t-3", upsert(1)), {
        status: "conflict",
        target: "trigger",
        expectedRevision: 1,
        currentRevision: 2,
      });
      assert.deepInclude(yield* mutate("t-4", upsert(null)), {
        status: "conflict",
        expectedRevision: null,
        currentRevision: 2,
      });
      assert.deepInclude(yield* mutate("t-5", upsert(2, "b")), {
        status: "rejected",
        reason: "foreign",
      });

      expectApplied(
        yield* mutate("t-6", {
          type: "deleteTrigger",
          botId: "a",
          triggerId: TRIGGER,
          expectedTriggerRevision: 2,
        }),
      );
      assert.deepInclude(yield* mutate("t-7", upsert(2)), {
        status: "rejected",
        reason: "not_found",
        target: "trigger",
      });
      // Recreated under the same id: an edit based on the old trigger is stale.
      const recreated = expectApplied(yield* mutate("t-8", upsert(null)));
      assert.equal(recreated.triggerRevision, 3);
      assert.deepInclude(yield* mutate("t-9", upsert(2)), {
        status: "conflict",
        currentRevision: 3,
      });

      const standalone = yield* service.upsert({
        id: ScheduledTaskId.make("scheduled-task:standalone"),
        title: "Standalone",
        prompt: "Do it",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId: ProjectId.make("project-a"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-1" },
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      assert.deepInclude(
        yield* mutate("t-10", {
          type: "deleteTrigger",
          botId: "a",
          triggerId: standalone.task.id,
          expectedTriggerRevision: 1,
        }),
        { status: "rejected", reason: "foreign" },
      );

      // The Bot was replaced (deleted and recreated) since the client read revision 1.
      expectApplied(yield* mutate("r-1", { type: "deleteBot", botId: "b", expectedRevision: 1 }));
      expectApplied(yield* mutate("r-2", { type: "createBot", bot: makeBot("b") }));
      assert.deepInclude(
        yield* mutate("r-3", {
          type: "upsertTrigger",
          botId: "b",
          triggerId: ScheduledTaskId.make("scheduled-task:trigger-b"),
          expectedTriggerRevision: null,
          expectedBotRevision: 1,
          trigger: interval(),
        }),
        { status: "conflict", target: "bot", expectedRevision: 1, currentRevision: 2 },
      );
    }),
  ),
);

it.effect("keeps a signing secret out of receipts and keeps it when an edit omits it", () => {
  const secretsByRef = new Map([["ref-1", SECRET]]);
  return withHost(
    ({ service, sql, mutate }) =>
      Effect.gen(function* () {
        expectApplied(yield* mutate("p", { type: "createBot", bot: makeBot("a") }));
        const signed = {
          type: "upsertTrigger",
          botId: "a",
          triggerId: TRIGGER,
          expectedTriggerRevision: null,
          trigger: {
            title: "Hook",
            prompt: "Handle {{body.id}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "sha256=",
                secretRef: SecretRef.make("ref-1"),
              },
            },
          },
        } as const satisfies BotMutationStep;
        expectApplied(yield* mutate("hook-1", signed));
        assert.equal(secretsByRef.size, 0);
        // The ref is spent; a retry of the same operation replays instead of spending it again.
        assert.isTrue(expectApplied(yield* mutate("hook-1", signed)).replayed);

        const { secretRef: _spent, ...settings } = signed.trigger.schedule.signature;
        const typed = {
          ...signed,
          trigger: {
            ...signed.trigger,
            schedule: {
              ...signed.trigger.schedule,
              signature: { ...settings, secret: "different-input-must-not-rotate-the-original" },
            },
          },
        };
        assert.isTrue(expectApplied(yield* mutate("hook-1", typed)).replayed);

        const receipts = yield* sql<{ request_digest: string; result_json: string }>`
          SELECT request_digest, result_json FROM ultra_bot_mutation_receipts`;
        assert.isFalse(JSON.stringify(receipts).includes(SECRET));
        assert.isFalse(JSON.stringify(receipts).includes("ref-1"));

        const before = (yield* service.list()).tasks[0]!;
        const edited = expectApplied(
          yield* mutate("hook-2", {
            type: "upsertTrigger",
            botId: "a",
            triggerId: TRIGGER,
            expectedTriggerRevision: before.revision!,
            trigger: {
              title: "Hook renamed",
              prompt: before.prompt,
              enabled: true,
              schedule: { type: "webhook" },
            },
          }),
        );
        const [row] = yield* sql<{ webhook_secret: string | null; schedule_json: string }>`
          SELECT webhook_secret, schedule_json FROM scheduled_tasks WHERE task_id = ${TRIGGER}`;
        assert.equal(row!.webhook_secret, SECRET);
        assert.include(row!.schedule_json, "x-hub-signature-256");
        assert.equal(edited.triggerRevision, before.revision! + 1);
      }),
    secretsByRef,
  );
});

it.effect("leaves trigger revisions alone on a Bot-only save and removes one installation", () =>
  withHost(({ service, mutate }) =>
    Effect.gen(function* () {
      expectApplied(yield* mutate("p", { type: "createBot", bot: makeBot("a") }));
      expectApplied(
        yield* mutate("t", {
          type: "upsertTrigger",
          botId: "a",
          triggerId: TRIGGER,
          expectedTriggerRevision: null,
          trigger: interval(),
        }),
      );
      yield* service.botCommand({
        type: "save",
        create: false,
        bot: makeBot("a", { projectId: ProjectId.make("project-b"), limitMinutes: 5 }),
      });
      const [task] = (yield* service.list()).tasks;
      assert.equal(task!.projectId, "project-b");
      assert.equal(task!.revision, 1);

      assert.deepInclude(
        yield* mutate("d-1", { type: "deleteBot", botId: "a", expectedRevision: 1 }),
        {
          status: "conflict",
          target: "bot",
          currentRevision: 2,
        },
      );
      const deleted = expectApplied(
        yield* mutate("d-2", { type: "deleteBot", botId: "a", expectedRevision: 2 }),
      );
      assert.isUndefined(deleted.botRevision);
      const after = yield* service.list();
      assert.equal(after.tasks.length, 0);
      assert.isUndefined(after.bots);
      assert.isTrue(
        expectApplied(yield* mutate("d-2", { type: "deleteBot", botId: "a", expectedRevision: 2 }))
          .replayed,
      );
      assert.deepInclude(
        yield* mutate("d-3", { type: "deleteBot", botId: "a", expectedRevision: 2 }),
        {
          status: "rejected",
          reason: "not_found",
        },
      );
    }),
  ),
);

it.effect("refuses to remove a running installation until its run stops", () =>
  withHost(({ service, mutate, sql }) =>
    Effect.gen(function* () {
      expectApplied(yield* mutate("p", { type: "createBot", bot: makeBot("a") }));
      expectApplied(
        yield* mutate("t", {
          type: "upsertTrigger",
          botId: "a",
          triggerId: TRIGGER,
          expectedTriggerRevision: null,
          trigger: interval(),
        }),
      );
      const seedRun = (key: string, status: string, deletedAt: string | null = null) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json)
            VALUES(${`thread:${key}`},'project-a','t','codex','approval-required','default',${NOW},${NOW},${deletedAt},'{}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
            VALUES(${`run:${key}`},${`thread:${key}`},1,'codex',${status},${NOW},'{}')`;
          yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,requested_at,mode)
            VALUES(${`message:${key}`},'a',${`thread:${key}`},${`run:${key}`},'',${NOW},'new_thread')`;
        });
      // Finished runs and a run left active in a deleted thread never block removal.
      yield* seedRun("finished", "completed");
      yield* seedRun("abandoned", "running", NOW);
      yield* seedRun("live", "running");

      const remove = { type: "deleteBot", botId: "a", expectedRevision: 1 } as const;
      assert.deepInclude(yield* mutate("d-1", remove), {
        status: "rejected",
        reason: "refused",
        target: "bot",
      });
      const refused = yield* Effect.flip(service.botCommand({ type: "delete", id: "a" }));
      assert.include(refused.message, "Stop its active runs");
      const kept = yield* service.list();
      assert.deepEqual(
        kept.tasks.map((task) => task.id),
        [TRIGGER],
      );
      assert.deepEqual(
        kept.bots?.map((bot) => bot.id),
        ["a"],
      );

      yield* sql`UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE run_id='run:live'`;
      const deleted = expectApplied(yield* mutate("d-1", remove));
      assert.isFalse(deleted.replayed);
      const after = yield* service.list();
      assert.equal(after.tasks.length, 0);
      assert.isUndefined(after.bots);

      // A replay answers from its receipt before looking at runs.
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='run:live'`;
      const replay = expectApplied(yield* mutate("d-1", remove));
      assert.isTrue(replay.replayed);
      assert.equal(replay.appliedAt, deleted.appliedAt);
    }),
  ),
);

it.effect("replays receipts after a restart on the same database", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sql = yield* SqlClient.SqlClient;
    const secrets = new Map<string, string>();
    const step = {
      type: "upsertTrigger",
      botId: "a",
      triggerId: TRIGGER,
      expectedTriggerRevision: null,
      trigger: interval(),
    } as const;
    const first = yield* onHost(sql, secrets, ({ mutate }) =>
      Effect.gen(function* () {
        expectApplied(yield* mutate("p", { type: "createBot", bot: makeBot("a") }));
        return expectApplied(yield* mutate("t", step));
      }),
    );
    yield* onHost(sql, secrets, ({ service, mutate }) =>
      Effect.gen(function* () {
        const again = expectApplied(yield* mutate("t", step));
        assert.isTrue(again.replayed);
        assert.equal(again.appliedAt, first.appliedAt);
        assert.equal((yield* service.list()).tasks.length, 1);
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("wakes pending cloud deletion on receipt replay after restart", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sql = yield* SqlClient.SqlClient;
    const synced = yield* Deferred.make<readonly string[]>();
    const cloud: UltraBotCloudClient = {
      origin: "https://cloud.example",
      hostId: "test-host",
      environmentId: "test-env",
      pollIntervalMs: 5000,
      leaseMs: 120000,
      sync: () => Effect.never,
      poll: () => Effect.never,
      ack: () => Effect.void,
      nack: () => Effect.void,
      renew: () => Effect.void,
    };
    const remove = { type: "deleteBot", botId: "a", expectedRevision: 1 } as const;
    yield* onHost(sql, new Map(), ({ mutate }) =>
      Effect.gen(function* () {
        expectApplied(
          yield* mutate("create", {
            type: "createBot",
            bot: makeBot("a", { cloudMode: "pinned" }),
          }),
        );
        expectApplied(yield* mutate("remove", remove));
      }),
    ).pipe(Effect.provideService(UltraBotCloud, cloud));
    yield* onHost(sql, new Map(), ({ mutate }) =>
      Effect.gen(function* () {
        assert.isTrue(expectApplied(yield* mutate("remove", remove)).replayed);
        assert.deepEqual(yield* Deferred.await(synced), ["a"]);
      }),
    ).pipe(
      Effect.provideService(UltraBotCloud, {
        ...cloud,
        sync: (payload) =>
          Deferred.succeed(synced, payload.deletedBotIds ?? []).pipe(
            Effect.as({ ok: true, serverTimeMs: Date.parse(NOW), triggers: [] }),
          ),
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("tells a newer client which version this host speaks", () =>
  withHost(({ send }) =>
    Effect.gen(function* () {
      const result = yield* send({
        version: 2,
        operationId: "op",
        step: { type: "deleteBot", botId: "a", expectedRevision: 1 },
      });
      assert.deepInclude(result, {
        status: "rejected",
        reason: "unsupported_version",
        supportedVersion: 1,
      });
    }),
  ),
);
