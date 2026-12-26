import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type BotConfigPatchInput,
  type BotConfigPatchResult,
  BotFleetResult,
} from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { UltraBotCloud } from "../scheduledTasks/UltraBotCloud.ts";
import { makeBots } from "../scheduledTasks/UltraBots.ts";
import { MAX_TRIGGER_EVIDENCE, fleetBuckets, makeBotFleet } from "./BotFleet.ts";

const NOW = "2026-12-20T12:00:00.000Z";
const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");

const provider = (
  instanceId: string,
  driver: string,
  enabled = true,
  extra: Partial<Record<keyof ServerProvider, unknown>> = {},
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled,
    models: [
      {
        slug: "model-1",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
            { id: "fast", type: "boolean" },
          ],
        },
      },
      { slug: "my-custom", isCustom: true, capabilities: null },
    ],
    ...extra,
  }) as unknown as ServerProvider;

const PROVIDERS = [
  provider("codex", "codex"),
  provider("claude-home", "claudeAgent"),
  provider("claudeAgent", "claudeAgent"),
  provider("claude-off", "claudeAgent", false),
  provider("opencode", "opencode", true, { modelsIncomplete: true }),
  provider("pi", "pi", true, {
    workspaceSnapshots: [{ cwd: "/work", models: [{ slug: "folder-model" }] }],
  }),
];

function makeBot(id: string, overrides: Partial<UltraBot> = {}): UltraBot {
  return {
    id,
    name: `Bot ${id}`,
    description: "Test Bot",
    instructions: "Do the job",
    enabled: true,
    projectId: PROJECT_A,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-1" },
    runtimeMode: "approval-required",
    interactionMode: "plan",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: 30,
    skills: ["local-skill"],
    notifications: "all",
    mcpTool: { enabled: true, name: "local_tool" },
    ...overrides,
  };
}

const layer = Layer.mergeAll(
  Sqlite.layerMemory,
  NodeCrypto.layer,
  ManagedPolicy.layerTest(),
  Layer.succeed(UltraBotCloud, null),
  Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    {} as unknown as ThreadManagementService.ThreadManagementService["Service"],
  ),
  Layer.succeed(
    ThreadLaunchService.ThreadLaunchService,
    {} as unknown as ThreadLaunchService.ThreadLaunchService["Service"],
  ),
  Layer.succeed(ProjectService.ProjectService, {
    getById: (projectId: ProjectId) =>
      Effect.succeed(
        projectId === PROJECT_A || projectId === PROJECT_B
          ? Option.some({ id: projectId, deletedAt: null })
          : Option.none(),
      ),
  } as unknown as ProjectService.ProjectService["Service"]),
  Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed(PROVIDERS),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
);

const decodeFleetResult = Schema.decodeEffect(BotFleetResult);

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(NOW));
  const bots = yield* makeBots;
  const fleet = yield* makeBotFleet.pipe(
    Effect.provideService(ScheduledTaskService.ScheduledTaskService, {
      patchBot: (request, resolve) => bots.patch(request, resolve, () => Effect.void),
    } as ScheduledTaskService.ScheduledTaskService["Service"]),
  );
  const save = (bot: UltraBot, create = true) =>
    bots.command({ type: "save", create, bot }, () => Effect.void);
  const identity = (botId: string) =>
    bots
      .catalog()
      .pipe(Effect.map(({ identities }) => identities.find((entry) => entry.botId === botId)));
  let counter = 0;
  const patch = (
    input: Omit<BotConfigPatchInput, "version" | "operationId"> & {
      readonly operationId?: string;
    },
  ) => fleet.patch({ version: 1, operationId: `op-${input.botId}-${++counter}`, ...input });
  return { bots, fleet, save, identity, patch };
});

const applied = (result: BotConfigPatchResult) => {
  if (result.status !== "applied") throw new Error(`Expected applied, got ${result.status}`);
  return result;
};

it.layer(layer)("BotFleet patch", (it) => {
  it.effect("changes only the targeted field and keeps host-local choices", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(makeBot("minimal"));
      const result = applied(
        yield* patch({ botId: "minimal", expectedRevision: 1, set: { limitMinutes: 90 } }),
      );
      expect(result).toMatchObject({ revision: 2, changedFields: ["limitMinutes"] });
      const { bot } = yield* bots.load("minimal");
      expect(bot).toEqual(makeBot("minimal", { limitMinutes: 90 }));

      // An explicit clear removes only the named field; untouched optional fields stay.
      applied(yield* patch({ botId: "minimal", expectedRevision: 2, clear: ["notifications"] }));
      const cleared = (yield* bots.load("minimal")).bot;
      expect(cleared.notifications).toBeUndefined();
      expect(cleared.skills).toEqual(["local-skill"]);
      expect(cleared.limitMinutes).toBe(90);

      applied(yield* patch({ botId: "minimal", expectedRevision: 3, clear: ["limitMinutes"] }));
      expect((yield* bots.load("minimal")).bot.limitMinutes).toBeNull();
    }),
  );

  it.effect("preserves a local avatar and field link across a later Fleet edit", () =>
    Effect.gen(function* () {
      const { bots, save, patch, identity } = yield* setup;
      const bot = makeBot("avatar-local");
      yield* save(bot);
      const links = [{ field: "instructions", linkGroupId: "shared-job" }] as const;
      applied(yield* patch({ botId: bot.id, expectedRevision: 1, links }));
      const images = ["bot_avatar-1", "bot_avatar-2", "bot_avatar-3", "bot_avatar-4"];
      yield* bots.command(
        {
          type: "avatar",
          id: bot.id,
          change: { action: "propose", description: "A moth", images },
        },
        () => Effect.void,
        { avatarAssets: new Set(images) },
      );
      yield* bots.command(
        { type: "avatar", id: bot.id, change: { action: "apply", option: 3 } },
        () => Effect.void,
      );
      const edit = { botId: bot.id, set: { limitMinutes: 80 } };
      expect(yield* patch({ ...edit, expectedRevision: 2 })).toMatchObject({ status: "conflict" });
      const current = yield* bots.load(bot.id);
      applied(yield* patch({ ...edit, expectedRevision: current.identity.configRevision! }));
      const saved = (yield* bots.load(bot.id)).bot;
      expect(saved.avatar).toMatchObject({ still: "bot_avatar-3", description: "A moth" });
      expect(saved).toEqual({ ...current.bot, limitMinutes: 80 });
      expect((yield* identity(bot.id))?.fieldLinks).toEqual(links);
    }),
  );

  it.effect("refuses a stale revision and writes nothing", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(makeBot("stale"));
      yield* save(makeBot("stale", { name: "Renamed elsewhere" }), false);
      const result = yield* patch({
        botId: "stale",
        expectedRevision: 1,
        set: { instructions: "Overwrite" },
        links: [{ field: "instructions", linkGroupId: "group-1" }],
      });
      expect(result).toMatchObject({ status: "conflict", expectedRevision: 1, currentRevision: 2 });
      const { bot } = yield* bots.load("stale");
      expect(bot.instructions).toBe("Do the job");
      expect(bot.name).toBe("Renamed elsewhere");
    }),
  );

  it.effect("lets exactly one of two simultaneous writers at one revision apply", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(makeBot("race"));
      const results = yield* Effect.all(
        [
          patch({ botId: "race", expectedRevision: 1, set: { name: "First" } }),
          patch({ botId: "race", expectedRevision: 1, set: { description: "Second" } }),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result.status).sort()).toEqual(["applied", "conflict"]);
      const { bot, identity } = yield* bots.load("race");
      expect(identity.configRevision).toBe(2);
      expect(bot.name === "First").not.toBe(bot.description === "Second");
    }),
  );

  it.effect("replays a retried operation from its receipt and refuses a reused id", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(makeBot("retry"));
      const request = {
        operationId: "op-retry",
        botId: "retry",
        expectedRevision: 1,
        set: { runtimeMode: "auto" as const },
      };
      const first = applied(yield* patch(request));
      // The client lost the acknowledgement and retries after reconnecting.
      const second = applied(yield* patch(request));
      expect(second).toEqual({ ...first, replayed: true });
      expect((yield* bots.load("retry")).identity.configRevision).toBe(2);

      const reused = yield* patch({ ...request, set: { runtimeMode: "full-access" } });
      expect(reused).toMatchObject({ status: "rejected", reason: "operation_reused" });
      expect((yield* bots.load("retry")).bot.runtimeMode).toBe("auto");
    }),
  );

  it.effect("stores link membership on its own and revises for a link-only change", () =>
    Effect.gen(function* () {
      const { bots, save, identity, patch } = yield* setup;
      yield* save(makeBot("linked"));
      const linked = applied(
        yield* patch({
          botId: "linked",
          expectedRevision: 1,
          links: [
            { field: "modelSelection", linkGroupId: "model-group" },
            { field: "limitMinutes", linkGroupId: "limit-group" },
          ],
        }),
      );
      expect(linked).toMatchObject({
        revision: 2,
        changedFields: [],
        linkChangedFields: ["limitMinutes", "modelSelection"],
      });
      expect((yield* bots.load("linked")).bot).toEqual(makeBot("linked"));
      expect((yield* identity("linked"))?.fieldLinks).toEqual([
        { field: "limitMinutes", linkGroupId: "limit-group" },
        { field: "modelSelection", linkGroupId: "model-group" },
      ]);

      // Re-sending a current link is no change; null leaves; an omitted field keeps its link.
      const same = applied(
        yield* patch({
          botId: "linked",
          expectedRevision: 2,
          links: [{ field: "limitMinutes", linkGroupId: "limit-group" }],
        }),
      );
      expect(same).toMatchObject({ revision: 2, linkChangedFields: [] });
      applied(
        yield* patch({
          botId: "linked",
          expectedRevision: 2,
          links: [{ field: "limitMinutes", linkGroupId: null }],
        }),
      );
      expect(yield* identity("linked")).toMatchObject({
        revision: 3,
        fieldLinks: [{ field: "modelSelection", linkGroupId: "model-group" }],
      });

      // An older client's full save keeps the links and still moves the revision on.
      yield* save(makeBot("linked", { name: "Old client" }), false);
      expect(yield* identity("linked")).toMatchObject({
        revision: 4,
        fieldLinks: [{ field: "modelSelection", linkGroupId: "model-group" }],
      });

      yield* bots.command({ type: "delete", id: "linked" }, () => Effect.void);
      yield* save(makeBot("linked"));
      expect((yield* identity("linked"))?.fieldLinks).toBeUndefined();
    }),
  );

  it.effect("resolves a linked model to this host's own provider instance", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(
        makeBot("model", {
          modelSelection: { instanceId: ProviderInstanceId.make("claude-home"), model: "old" },
        }),
      );
      // Another host's instance id with a driver this host has: keep the current local instance.
      applied(
        yield* patch({
          botId: "model",
          expectedRevision: 1,
          set: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("claude-work-laptop"),
              driver: "claudeAgent" as never,
              model: "model-1",
              options: [{ id: "effort", value: "high" }],
            },
          },
        }),
      );
      expect((yield* bots.load("model")).bot.modelSelection).toEqual({
        instanceId: "claude-home",
        model: "model-1",
        options: [{ id: "effort", value: "high" }],
      });

      // A driver change picks this host's default instance of the new driver.
      applied(
        yield* patch({
          botId: "model",
          expectedRevision: 2,
          set: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex-elsewhere"),
              driver: "codex" as never,
              model: "model-1",
            },
          },
        }),
      );
      expect((yield* bots.load("model")).bot.modelSelection.instanceId).toBe("codex");

      const missing = yield* patch({
        botId: "model",
        expectedRevision: 3,
        set: {
          modelSelection: {
            instanceId: ProviderInstanceId.make("cursor-elsewhere"),
            driver: "cursor" as never,
            model: "model-1",
          },
        },
      });
      expect(missing).toMatchObject({
        status: "rejected",
        reason: "model_unavailable",
        field: "modelSelection",
      });
      const badOption = yield* patch({
        botId: "model",
        expectedRevision: 3,
        set: {
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "model-1",
            options: [{ id: "speed", value: "fast" }],
          },
        },
      });
      expect(badOption).toMatchObject({ status: "rejected", reason: "model_unavailable" });
      expect((yield* bots.load("model")).identity.configRevision).toBe(3);
    }),
  );

  it.effect("checks option values and models against what the destination offers", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(makeBot("options"));
      const selection = (
        instanceId: string,
        model: string,
        options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>,
      ) => ({
        set: {
          modelSelection: {
            instanceId: ProviderInstanceId.make(instanceId),
            model,
            ...(options === undefined ? {} : { options }),
          },
        },
      });
      const rejected = { status: "rejected", reason: "model_unavailable", field: "modelSelection" };
      for (const options of [
        [{ id: "effort", value: "extreme" }],
        [{ id: "effort", value: true }],
        [{ id: "fast", value: "yes" }],
        [
          { id: "fast", value: true },
          { id: "fast", value: false },
        ],
      ]) {
        expect(
          yield* patch({
            botId: "options",
            expectedRevision: 1,
            ...selection("codex", "model-1", options),
          }),
        ).toMatchObject(rejected);
      }
      // A complete catalog restricts its models; custom ones are part of it.
      expect(
        yield* patch({ botId: "options", expectedRevision: 1, ...selection("codex", "unknown") }),
      ).toMatchObject(rejected);
      expect((yield* bots.load("options")).identity.configRevision).toBe(1);

      let revision = 1;
      for (const accepted of [
        selection("codex", "model-1", [
          { id: "effort", value: "low" },
          { id: "fast", value: true },
        ]),
        selection("codex", "my-custom"),
        // An incomplete catalog or a folder's own models may lack what the provider still runs.
        selection("opencode", "gateway-model"),
        selection("pi", "folder-model"),
      ]) {
        applied(yield* patch({ botId: "options", expectedRevision: revision++, ...accepted }));
      }
      expect((yield* bots.load("options")).bot.modelSelection).toEqual({
        instanceId: "pi",
        model: "folder-model",
      });
    }),
  );

  it.effect("moves a Bot off a disabled instance to an enabled one of the same driver", () =>
    Effect.gen(function* () {
      const { bots, save, patch } = yield* setup;
      yield* save(
        makeBot("disabled", {
          modelSelection: { instanceId: ProviderInstanceId.make("claude-off"), model: "model-1" },
        }),
      );
      for (const instanceId of ["claude-elsewhere", "claude-off"]) {
        const { identity } = yield* bots.load("disabled");
        applied(
          yield* patch({
            botId: "disabled",
            expectedRevision: identity.configRevision!,
            set: {
              modelSelection: {
                instanceId: ProviderInstanceId.make(instanceId),
                driver: "claudeAgent" as never,
                model: "model-1",
                options: [{ id: "effort", value: instanceId === "claude-off" ? "low" : "high" }],
              },
            },
          }),
        );
        expect((yield* bots.load("disabled")).bot.modelSelection.instanceId).toBe("claudeAgent");
      }
      // Without a driver the named instance is the only candidate, and it is off.
      expect(
        yield* patch({
          botId: "disabled",
          expectedRevision: (yield* bots.load("disabled")).identity.configRevision!,
          set: {
            modelSelection: { instanceId: ProviderInstanceId.make("claude-off"), model: "model-1" },
          },
        }),
      ).toMatchObject({ status: "rejected", reason: "model_unavailable" });
    }),
  );

  it.effect("validates on the destination and enforces the caller's grant", () =>
    Effect.gen(function* () {
      const { bots, fleet, save, patch } = yield* setup;
      yield* save(makeBot("checked"));
      expect(
        yield* patch({
          botId: "checked",
          expectedRevision: 1,
          set: { projectId: ProjectId.make("missing") },
        }),
      ).toMatchObject({ status: "rejected", reason: "project_missing", field: "projectId" });
      expect(
        yield* patch({
          botId: "checked",
          expectedRevision: 1,
          set: { skills: [] },
          clear: ["skills"],
        }),
      ).toMatchObject({ status: "rejected", reason: "invalid", field: "skills" });
      expect(
        yield* patch({
          botId: "checked",
          expectedRevision: 1,
          links: [
            { field: "name", linkGroupId: "a" },
            { field: "name", linkGroupId: null },
          ],
        }),
      ).toMatchObject({ status: "rejected", reason: "invalid" });
      expect(yield* patch({ botId: "gone", expectedRevision: 1 })).toMatchObject({
        status: "rejected",
        reason: "not_found",
      });
      expect(
        yield* fleet.patch({
          version: 2,
          operationId: "op-v2",
          botId: "checked",
          expectedRevision: 1,
        }),
      ).toMatchObject({ status: "rejected", reason: "unsupported_version", supportedVersion: 1 });

      const lowGrant = {
        maxRuntimeMode: "approval-required" as const,
        maxInteractionMode: "plan" as const,
      };
      const denied = yield* fleet.patch(
        {
          version: 1,
          operationId: "op-grant",
          botId: "checked",
          expectedRevision: 1,
          set: { runtimeMode: "full-access" },
          links: [{ field: "runtimeMode", linkGroupId: "g" }],
        },
        { grant: lowGrant },
      );
      expect(denied).toMatchObject({ status: "rejected", reason: "denied" });
      yield* save(makeBot("elevated", { runtimeMode: "full-access" }));
      expect(
        yield* fleet.patch(
          {
            version: 1,
            operationId: "op-elevated-link",
            botId: "elevated",
            expectedRevision: 1,
            links: [{ field: "name", linkGroupId: "g" }],
          },
          { grant: lowGrant },
        ),
      ).toMatchObject({ status: "rejected", reason: "denied" });
      const after = yield* bots.load("checked");
      expect(after.bot).toEqual(makeBot("checked"));
      expect(after.identity.configRevision).toBe(1);
      // A refused request leaves no receipt, so the same id can carry a corrected change.
      applied(
        yield* fleet.patch(
          {
            version: 1,
            operationId: "op-grant",
            botId: "checked",
            expectedRevision: 1,
            set: { projectId: PROJECT_B },
          },
          { grant: lowGrant },
        ),
      );
    }),
  );
});

const terminal = (
  sql: SqlClient.SqlClient,
  eventId: string,
  botId: string,
  occurredAt: string,
  payload: Record<string, string | null>,
  kind = "bot.run.terminal",
  triggerId: string | null = kind === "bot.run.terminal" ? "trigger-1" : null,
) =>
  sql`INSERT INTO ultra_bot_telemetry_events (event_id, schema_version, kind, occurred_at,
      recorded_at, bot_id, logical_bot_id, config_revision, trigger_id, execution_id, payload_json)
    VALUES (${eventId}, 1, ${kind}, ${occurredAt}, ${occurredAt}, ${botId}, ${botId}, 1,
      ${triggerId}, ${eventId}, ${JSON.stringify(payload)})`;

const trigger = (sql: SqlClient.SqlClient, taskId: string, botId: string, enabled = true) =>
  sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
      creation_source, created_at, updated_at, last_run_status, run_count, bot_id)
    VALUES (${taskId}, ${taskId}, '', ${enabled ? 1 : 0}, '{}', ${PROJECT_A}, '{}', '{}',
      'approval-required', 'plan', 'user', 'user', ${NOW}, ${NOW}, 'idle', 0, ${botId})`;

it.layer(layer)("BotFleet read", (it) => {
  it.effect("counts each execution once per bucket and keeps zero-run Bots", () =>
    Effect.gen(function* () {
      const { fleet, save } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* save(makeBot("busy"));
      yield* save(makeBot("idle", { enabled: false }));
      yield* terminal(sql, "e1", "busy", "2026-12-20T11:30:00.000Z", {
        outcome: "completed",
        origin: "trigger",
      });
      yield* terminal(sql, "e2", "busy", "2026-12-20T10:30:00.000Z", {
        outcome: "timed_out",
        origin: "manual",
      });
      yield* terminal(sql, "e3", "busy", "2026-12-19T13:00:00.000Z", {
        outcome: "rolled_back",
        origin: "manual",
      });
      yield* terminal(sql, "e4", "busy", "2026-12-18T09:00:00.000Z", {
        outcome: "failed",
        origin: "mcp",
      });
      yield* terminal(
        sql,
        "e5",
        "busy",
        "2026-12-20T11:45:00.000Z",
        { reason: "policy" },
        "bot.run.refused",
      );
      // A deleted Bot's facts never appear.
      yield* terminal(sql, "e6", "deleted", "2026-12-20T11:00:00.000Z", {
        outcome: "failed",
        origin: "manual",
      });

      const day = yield* fleet.read({ version: 1, window: "24h" });
      expect(day.bucketStarts).toHaveLength(24);
      expect(day.windowStart).toBe("2026-12-19T12:00:00.000Z");
      expect(day.coverage).toEqual({
        complete: true,
        since: "2026-12-19T12:00:00.000Z",
        pendingRecords: 0,
        truncatedBots: 0,
        gaps: [],
      });
      expect(day.bots.map((bot) => bot.botId)).toEqual(["busy", "idle"]);
      const [busy, idle] = day.bots;
      expect(busy?.totals).toEqual({
        completed: 1,
        failed: 0,
        timedOut: 1,
        interrupted: 0,
        cancelled: 1,
        neverStarted: 0,
        refused: 1,
        dispatchFailed: 0,
      });
      expect(busy?.buckets.map((bucket) => bucket.index)).toEqual([1, 22, 23]);
      expect(busy?.buckets.at(-1)).toMatchObject({ completed: 1, refused: 1 });
      expect(busy).toMatchObject({
        latest: {
          executionId: "e1",
          outcome: "completed",
          origin: "trigger",
          triggerId: "trigger-1",
        },
        lastCompleted: { executionId: "e1" },
        // Latest evidence is not limited to the window.
        lastProblem: { executionId: "e2", outcome: "timed_out" },
        lastDispatchProblem: { kind: "refused", reason: "policy", executionId: "e5" },
      });
      expect(idle).toMatchObject({
        enabled: false,
        active: 0,
        queued: 0,
        buckets: [],
        latest: null,
        lastCompleted: null,
        lastProblem: null,
        latestByTrigger: [],
        lastDispatchProblem: null,
        fieldLinks: [],
      });
      expect(Object.values(idle?.totals ?? {}).every((count) => count === 0)).toBe(true);

      const month = yield* fleet.read({ version: 1, window: "30d", timeZone: "UTC" });
      expect(month.bucketStarts).toHaveLength(30);
      expect(month.bots[0]?.totals).toMatchObject({ completed: 1, failed: 1, timedOut: 1 });
    }),
  );

  it.effect("reports each trigger's newest decisive run, with direct runs apart", () =>
    Effect.gen(function* () {
      const { fleet, save } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* save(makeBot("multi"));
      yield* Effect.forEach(["a", "b", "c", "d", "z"], (id) => trigger(sql, id, "multi"));
      yield* trigger(sql, "off", "multi", false);
      const run = (eventId: string, at: string, outcome: string, triggerId: string | null) =>
        terminal(
          sql,
          eventId,
          "multi",
          `2026-12-20T${at}:00.000Z`,
          { outcome, origin: triggerId === null ? "manual" : "trigger" },
          "bot.run.terminal",
          triggerId,
        );
      // Two triggers stay failed although a sibling completed after both.
      yield* run("a1", "09:00", "completed", "a");
      yield* run("a2", "10:00", "failed", "a");
      yield* run("b1", "10:30", "timed_out", "b");
      yield* run("c1", "11:00", "completed", "c");
      // A recovered trigger: its completion is newer than its failure.
      yield* run("d1", "08:00", "failed", "d");
      yield* run("d2", "08:30", "completed", "d");
      // Later interruptions and cancellations neither replace nor clear the decisive run.
      yield* run("b2", "11:10", "interrupted", "b");
      yield* run("c2", "11:20", "cancelled", "c");
      yield* run("z1", "11:40", "interrupted", "z");
      // Direct runs share the null trigger; never started decides.
      yield* run("x1", "07:00", "completed", null);
      yield* run("x2", "07:30", "never_started", null);
      yield* run("x3", "11:50", "rolled_back", null);
      // Disabled and deleted triggers keep their counts but no per-trigger evidence.
      yield* run("o1", "11:55", "failed", "off");
      yield* run("g1", "11:56", "failed", "gone");

      const result = yield* fleet.read({ version: 1, window: "24h" });
      expect(yield* decodeFleetResult(result)).toEqual(result);
      const multi = result.bots.find((bot) => bot.botId === "multi");
      expect(
        multi?.latestByTrigger?.map((entry) => [entry.triggerId, entry.executionId, entry.outcome]),
      ).toEqual([
        [null, "x2", "never_started"],
        ["a", "a2", "failed"],
        ["b", "b1", "timed_out"],
        ["c", "c1", "completed"],
        ["d", "d2", "completed"],
      ]);
      expect(multi?.totals.failed).toBe(4);
      // The per-Bot slots stay for clients that predate per-trigger evidence; a later
      // interruption never replaces the last problem they fall back to.
      expect(multi).toMatchObject({
        latest: { executionId: "g1" },
        lastCompleted: { executionId: "c1" },
        lastProblem: { executionId: "g1", outcome: "failed" },
      });

      // Deleted and disabled triggers never fill the cap.
      const triggerIds = (count: number) =>
        Array.from({ length: count }, (_, index) => `trigger-${String(index).padStart(3, "0")}`);
      const crowd = (botId: string, ids: ReadonlyArray<string>, enabled = true) =>
        Effect.forEach(ids, (triggerId, index) =>
          Effect.andThen(
            triggerId.startsWith("gone")
              ? Effect.void
              : trigger(sql, `${botId}-${triggerId}`, botId, enabled),
            terminal(
              sql,
              `${botId}-run-${triggerId}`,
              botId,
              `2026-12-20T10:${String(index % 60).padStart(2, "0")}:00.000Z`,
              { outcome: "failed", origin: "trigger" },
              "bot.run.terminal",
              `${botId}-${triggerId}`,
            ),
          ),
        );
      yield* save(makeBot("full"));
      yield* crowd("full", triggerIds(MAX_TRIGGER_EVIDENCE));
      yield* crowd("full", ["paused-1", "paused-2"], false);
      yield* crowd("full", ["gone-1", "gone-2"]);

      // Past the cap the list is omitted, not cut short, so clients fall back to the slots.
      yield* save(makeBot("crowded"));
      yield* crowd("crowded", triggerIds(MAX_TRIGGER_EVIDENCE + 1));
      yield* terminal(
        sql,
        "crowded-stopped",
        "crowded",
        "2026-12-20T11:30:00.000Z",
        { outcome: "interrupted", origin: "trigger" },
        "bot.run.terminal",
        "crowded-trigger-000",
      );

      const capped = yield* fleet.read({ version: 1, window: "24h" });
      const full = capped.bots.find((bot) => bot.botId === "full");
      expect(full?.latestByTrigger).toHaveLength(MAX_TRIGGER_EVIDENCE);
      expect(full?.latestByTrigger?.map((entry) => entry.triggerId)).toEqual(
        triggerIds(MAX_TRIGGER_EVIDENCE).map((id) => `full-${id}`),
      );
      expect(full?.totals.failed).toBe(MAX_TRIGGER_EVIDENCE + 4);
      const crowded = capped.bots.find((bot) => bot.botId === "crowded");
      expect(crowded).not.toHaveProperty("latestByTrigger");
      expect(crowded?.latest).toMatchObject({ executionId: "crowded-stopped" });
      expect(crowded?.lastProblem).toMatchObject({ outcome: "failed" });
    }),
  );

  it.effect("reports live work and unrecorded outcomes as incomplete coverage", () =>
    Effect.gen(function* () {
      const { fleet, save } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* save(makeBot("live"));
      const request = (messageId: string, runId: string, requestedAt: string) =>
        sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
          VALUES(${messageId}, 'live', 'thread', ${runId}, 'a', ${requestedAt}, 'new_thread')`;
      const run = (runId: string, ordinal: number, status: string) =>
        sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES(${runId}, 'thread', ${ordinal}, 'codex', ${status}, ${NOW}, NULL, '{}')`;
      yield* request("m-running", "r-running", "2026-12-20T11:00:00.000Z");
      yield* run("r-running", 1, "running");
      yield* request("m-queued", "r-queued", "2026-12-20T11:50:00.000Z");
      yield* run("r-queued", 2, "queued");
      yield* request("m-waiting", "", "2026-12-20T11:55:00.000Z");
      // Finished but not yet swept into telemetry: its outcome is missing from the counts.
      yield* request("m-done", "r-done", "2026-12-20T09:00:00.000Z");
      yield* run("r-done", 3, "failed");

      const result = yield* fleet.read({ version: 1, window: "7d" });
      expect(result.bots.find((bot) => bot.botId === "live")).toMatchObject({
        active: 1,
        queued: 2,
      });
      expect(result.coverage).toMatchObject({
        complete: false,
        pendingRecords: 1,
        gaps: ["pending_records"],
      });
    }),
  );

  it.effect("counts an active run held by a pending approval until it is answered", () =>
    Effect.gen(function* () {
      const { fleet, save } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* save(makeBot("held"));
      yield* sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
        VALUES('m-held', 'held', 'thread-held', 'r-held', 'a', '2026-12-20T11:00:00.000Z', 'new_thread')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES('r-held', 'thread-held', 1, 'codex', 'waiting', ${NOW}, NULL, '{}')`;
      // Another thread's approval never holds this Bot.
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES('q-other', 'thread-other', 'n0', 'approval', 'pending', ${NOW}, '{}')`;
      const before = yield* fleet.read({ version: 1, window: "7d" });
      expect(before.bots.find((bot) => bot.botId === "held")).toMatchObject({
        active: 1,
        awaitingInput: 0,
        waitingRuns: [],
      });

      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES('q-held', 'thread-held', 'n1', 'approval', 'pending', ${NOW}, '{}')`;
      const held = yield* fleet.read({ version: 1, window: "7d" });
      // Names the exact run, so a client opens its thread and message without reading history.
      expect(held.bots.find((bot) => bot.botId === "held")).toMatchObject({
        active: 1,
        awaitingInput: 1,
        waitingRuns: [{ threadId: "thread-held", messageId: "m-held", request: "approval" }],
      });

      yield* sql`UPDATE orchestration_v2_projection_runtime_requests
        SET kind = 'user_input' WHERE runtime_request_id = 'q-held'`;
      const asking = yield* fleet.read({ version: 1, window: "7d" });
      expect(asking.bots.find((bot) => bot.botId === "held")?.waitingRuns).toEqual([
        { threadId: "thread-held", messageId: "m-held", request: "input" },
      ]);

      yield* sql`UPDATE orchestration_v2_projection_runtime_requests
        SET status = 'resolved', resolved_at = ${NOW} WHERE runtime_request_id = 'q-held'`;
      // A request an earlier run on this reused thread left pending is never this run's.
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES('q-stale', 'thread-held', 'n2', 'approval', 'pending', '2026-12-20T10:00:00.000Z', '{}')`;
      const answered = yield* fleet.read({ version: 1, window: "7d" });
      expect(answered.bots.find((bot) => bot.botId === "held")).toMatchObject({
        active: 1,
        awaitingInput: 0,
        waitingRuns: [],
      });
    }),
  );
});

it("buckets calendar days in the requested zone across a daylight-saving change", () => {
  const now = DateTime.makeUnsafe(Date.parse("2026-03-10T15:00:00.000Z"));
  const zone = Option.getOrThrow(DateTime.zoneMakeNamed("America/New_York"));
  const starts = fleetBuckets(now, "7d", zone).map(DateTime.formatIso);
  expect(starts).toHaveLength(7);
  expect(starts.slice(-3)).toEqual([
    "2026-03-08T05:00:00.000Z",
    "2026-03-09T04:00:00.000Z",
    "2026-03-10T04:00:00.000Z",
  ]);
});
