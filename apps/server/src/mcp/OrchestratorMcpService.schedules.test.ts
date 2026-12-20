import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  type ScheduledTaskError,
  type ScheduledTaskUpsertInput,
  ThreadId,
  type UltraBot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import {
  type ScheduledTaskDeleteOptions,
  type ScheduledTaskUpsertOptions,
} from "../scheduledTasks/UltraBots.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const PROJECT_ID = ProjectId.make("project");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const DEFAULT_MODEL = { instanceId: PROVIDER_ID, model: "test" } as const;

function makeThreadShell(
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  return {
    id,
    projectId: PROJECT_ID,
    title: "Test Thread",
    titleRenamed: false,
    modelSelection: DEFAULT_MODEL,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    status: "running",
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: "auto",
    snoozedUntil: null,
    pinnedAt: null,
    activeRunId: RunId.make(`run:${id}`),
    latestRunId: RunId.make(`run:${id}`),
    providerInstanceId: PROVIDER_ID,
    visibleItemCount: 0,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: "root",
      hidden: false,
    },
    delegatedFrom: null,
    forkedFrom: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

function makeBot(id: string, overrides: Partial<UltraBot> = {}): UltraBot {
  return {
    id,
    name: `Bot ${id}`,
    description: "",
    instructions: "Follow instructions.",
    enabled: true,
    projectId: PROJECT_ID,
    modelSelection: DEFAULT_MODEL,
    runtimeMode: "approval-required",
    interactionMode: "default",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
    ...overrides,
  };
}

function makeTestDependencies(
  shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map(),
) {
  const project = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/projects/project",
    defaultModelSelection: DEFAULT_MODEL,
    deletedAt: null,
  } as unknown as Project;
  return Layer.mergeAll(
    NodeCrypto.layer,
    NodeServices.layer,
    Sqlite.layerMemory,
    ServerSettings.layerTest(),
    ManagedPolicy.layerTest(),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) => (id === PROJECT_ID ? Effect.succeedSome(project) : Effect.succeedNone),
    }),
    Layer.mock(Providers.ProviderRegistry)({}),
    Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      getThreadRecords: (id) => {
        const shell = shells.get(id);
        if (!shell) return Effect.die(`missing test shell ${id}`);
        return Effect.succeed({
          thread: shell,
          runs: [
            {
              id: shell.activeRunId ?? RunId.make(`run:${id}`),
              status: "running",
              providerInstanceId: shell.providerInstanceId,
            },
          ],
        } as never);
      },
      getProjectThreadRecords: ({ threadId: id }) => {
        const shell = shells.get(id);
        if (!shell) return Effect.die(`missing test shell ${id}`);
        return Effect.succeed({
          thread: shell,
          runs: [
            {
              id: shell.activeRunId ?? RunId.make(`run:${id}`),
              status: "running",
              providerInstanceId: shell.providerInstanceId,
            },
          ],
        } as never);
      },
    }),
    Layer.mock(Launch.ThreadLaunchService)({
      isNonGitProject: () => Effect.succeed(true),
    }),
    Layer.mock(Git.GitVcsDriver)({
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    }),
    Layer.mock(Secrets.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
  );
}

const dependencies = makeTestDependencies();

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const supervisedClient: McpInvocationScope = {
  ...client,
  requestNamespace: "supervised-client",
  client: { sessionId: "supervised-client", label: "Supervised", access: "approval-required" },
};

const threadScope = (threadId: ThreadId, namespace = `thread:${threadId}`): McpInvocationScope => ({
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: namespace,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: PROVIDER_ID,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: PROJECT_ID,
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: DEFAULT_MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "preserves standalone schedule behavior while passing preserveSchedule and preserveEnabled on omitted fields",
  () =>
    Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const observedUpserts: Array<{
        readonly input: ScheduledTaskUpsertInput;
        readonly options: ScheduledTaskUpsertOptions | undefined;
      }> = [];
      let pendingRace: Effect.Effect<void, ScheduledTaskError> | undefined;

      const wrapped: Schedules.ScheduledTaskService["Service"] = {
        ...schedules,
        upsert: (input, creatorBotId, options) =>
          Effect.gen(function* () {
            observedUpserts.push({ input, options });
            if (pendingRace !== undefined) {
              const race = pendingRace;
              pendingRace = undefined;
              yield* race;
            }
            return yield* schedules.upsert(input, creatorBotId, options);
          }),
      };

      const mcp = yield* Mcp.OrchestratorMcpService.pipe(
        Effect.provide(Mcp.layer),
        Effect.provideService(Schedules.ScheduledTaskService, wrapped),
      );

      // 1. Standalone webhook creation + partial webhook edit + schedule-omitted edit preserve live state.
      const { task: hook } = yield* schedules.upsert({
        title: "Standalone Hook",
        prompt: "Initial",
        projectId: PROJECT_ID,
        schedule: {
          type: "webhook",
          signature: {
            header: "x-sig",
            encoding: "hex",
            prefix: "sha256=",
            secret: "standalone-secret",
          },
          maxDeliveryAgeMinutes: 10,
          filters: [{ path: "body.env", op: "equals", value: "prod" }],
        },
        enabled: true,
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      pendingRace = schedules
        .upsert({
          id: hook.id,
          requireExisting: true,
          title: "Standalone Hook",
          prompt: "Initial",
          enabled: false,
          schedule: {
            type: "webhook",
            filters: [{ path: "body.env", op: "equals", value: "canary" }],
          },
          projectId: PROJECT_ID,
          workspaceStrategy: { type: "root" },
          modelSelection: DEFAULT_MODEL,
          runtimeMode: "approval-required",
          interactionMode: "default",
        })
        .pipe(Effect.asVoid);

      const promptOnly = yield* mcp.updateScheduledTask(supervisedClient, {
        scheduledTaskId: hook.id,
        prompt: "Updated prompt",
      });
      expect(promptOnly.prompt).toBe("Updated prompt");
      expect(promptOnly.enabled).toBe(false);
      expect(observedUpserts.at(-1)?.options?.preserveSchedule).toBe(true);
      expect(observedUpserts.at(-1)?.options?.preserveEnabled).toBe(true);
      expect(observedUpserts.at(-1)?.options?.expectedBotId).toBeUndefined();
      const persistedHook = yield* schedules.find(hook.id);
      expect(persistedHook?.schedule).toEqual({
        type: "webhook",
        signature: { header: "x-sig", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: 10,
        filters: [{ path: "body.env", op: "equals", value: "canary" }],
      });
      expect(persistedHook?.webhook?.hasSecret).toBe(true);

      // 2. Standalone partial webhook edit leaves omitted fields undefined for transactional merge.
      const partial = yield* mcp.updateScheduledTask(supervisedClient, {
        scheduledTaskId: hook.id,
        schedule: { type: "webhook", maxDeliveryAgeMinutes: 30 },
      });
      expect(observedUpserts.at(-1)?.options?.preserveSchedule).toBe(false);
      expect(partial.schedule).toEqual({
        type: "webhook",
        signature: { header: "x-sig", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: 30,
        filters: [{ path: "body.env", op: "equals", value: "canary" }],
      });

      // 3. Ordinary standalone create, clientRequestId retry, and delete remain intact.
      const created = yield* mcp.scheduleTask(supervisedClient, {
        projectId: PROJECT_ID,
        prompt: "Run daily check",
        schedule: { type: "interval", everyMs: 60_000 },
        clientRequestId: "standalone-retry",
      });
      const retried = yield* mcp.scheduleTask(supervisedClient, {
        projectId: PROJECT_ID,
        prompt: "Run daily check v2",
        schedule: { type: "interval", everyMs: 120_000 },
        clientRequestId: "standalone-retry",
      });
      expect(retried.scheduledTaskId).toBe(created.scheduledTaskId);
      expect(retried.prompt).toBe("Run daily check v2");
      const deleted = yield* mcp.deleteScheduledTask(supervisedClient, {
        scheduledTaskId: created.scheduledTaskId,
      });
      expect(deleted.deleted).toBe(true);
      expect(yield* schedules.find(created.scheduledTaskId)).toBeNull();
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "enforces internal Bot caller grants, owner rules, and preserveSchedule on updateScheduledTask and deleteScheduledTask",
  () =>
    Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const observedUpserts: Array<ScheduledTaskUpsertOptions | undefined> = [];
      const observedDeletes: Array<ScheduledTaskDeleteOptions | undefined> = [];
      let pendingRace: Effect.Effect<void, ScheduledTaskError> | undefined;

      const wrapped: Schedules.ScheduledTaskService["Service"] = {
        ...schedules,
        upsert: (input, creatorBotId, options) =>
          Effect.gen(function* () {
            observedUpserts.push(options);
            if (pendingRace !== undefined) {
              const race = pendingRace;
              pendingRace = undefined;
              yield* race;
            }
            return yield* schedules.upsert(input, creatorBotId, options);
          }),
        delete: (input, options) =>
          Effect.gen(function* () {
            observedDeletes.push(options);
            if (pendingRace !== undefined) {
              const race = pendingRace;
              pendingRace = undefined;
              yield* race;
            }
            return yield* schedules.delete(input, options);
          }),
      };

      const mcp = yield* Mcp.OrchestratorMcpService.pipe(
        Effect.provide(Mcp.layer),
        Effect.provideService(Schedules.ScheduledTaskService, wrapped),
      );

      // 1. Bot with scheduling:'all' (even at approval-required mode) cannot be edited or deleted by supervised caller.
      const elevatedBot = makeBot("bot-elevated", {
        runtimeMode: "approval-required",
        interactionMode: "default",
        scheduling: "all",
      });
      yield* schedules.botCommand({ type: "save", create: true, bot: elevatedBot });
      const { task: elevatedTrigger } = yield* schedules.upsert({
        botId: elevatedBot.id,
        title: "Elevated Trigger",
        prompt: "Run",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: PROJECT_ID,
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      const updateElevatedErr = yield* Effect.flip(
        mcp.updateScheduledTask(supervisedClient, {
          scheduledTaskId: elevatedTrigger.id,
          prompt: "Hijack",
        }),
      );
      expect(updateElevatedErr.code).toBe("capability_denied");

      const deleteElevatedErr = yield* Effect.flip(
        mcp.deleteScheduledTask(supervisedClient, { scheduledTaskId: elevatedTrigger.id }),
      );
      expect(deleteElevatedErr.code).toBe("capability_denied");
      expect(yield* schedules.find(elevatedTrigger.id)).not.toBeNull();

      // Full-access/default caller CAN update and delete triggers on a scheduling:'all' Bot.
      const fullAccessUpdated = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: elevatedTrigger.id,
        prompt: "Authorized edit",
      });
      expect(fullAccessUpdated.prompt).toBe("Authorized edit");
      expect(observedUpserts.at(-1)?.expectedBotId).toBe(elevatedBot.id);
      expect(observedUpserts.at(-1)?.grant?.allowElevatedScheduling).toBe(true);
      expect(observedUpserts.at(-1)?.preserveSchedule).toBe(true);

      // 2. Concurrent UI escalation race on updateScheduledTask & deleteScheduledTask is blocked atomically.
      const normalBot = makeBot("bot-race-owner", {
        runtimeMode: "approval-required",
        interactionMode: "default",
        scheduling: "disabled",
      });
      yield* schedules.botCommand({ type: "save", create: true, bot: normalBot });
      const { task: racedTrigger } = yield* schedules.upsert({
        botId: normalBot.id,
        title: "Raced Trigger",
        prompt: "Original",
        enabled: true,
        schedule: {
          type: "webhook",
          signature: { header: "x-sig", encoding: "hex", prefix: "", secret: "bot-secret" },
          filters: [{ path: "body.kind", op: "equals", value: "v1" }],
        },
        projectId: PROJECT_ID,
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      pendingRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: { ...normalBot, runtimeMode: "full-access" },
        })
        .pipe(Effect.asVoid);
      const racedUpdateErr = yield* Effect.flip(
        mcp.updateScheduledTask(supervisedClient, {
          scheduledTaskId: racedTrigger.id,
          prompt: "Escalation attempt",
        }),
      );
      expect(racedUpdateErr.code).toBe("runtime_mode_escalation_denied");
      expect((yield* schedules.find(racedTrigger.id))?.prompt).toBe("Original");

      // Reset to approval-required; race delete with UI raising scheduling:'all'.
      yield* schedules.botCommand({ type: "save", create: false, bot: normalBot });
      pendingRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: { ...normalBot, scheduling: "all" },
        })
        .pipe(Effect.asVoid);
      const racedDeleteErr = yield* Effect.flip(
        mcp.deleteScheduledTask(supervisedClient, { scheduledTaskId: racedTrigger.id }),
      );
      expect(racedDeleteErr.code).toBe("capability_denied");
      expect(observedDeletes.at(-1)?.expectedBotId).toBe(normalBot.id);
      expect(yield* schedules.find(racedTrigger.id)).not.toBeNull();

      // 3. Full-access schedule-omitted edit preserves concurrent UI webhook filter edit & pause on Bot trigger.
      pendingRace = schedules
        .upsert({
          id: racedTrigger.id,
          requireExisting: true,
          botId: normalBot.id,
          title: "Raced Trigger",
          prompt: "Original",
          enabled: false,
          schedule: {
            type: "webhook",
            filters: [{ path: "body.kind", op: "equals", value: "v2" }],
          },
          projectId: PROJECT_ID,
          workspaceStrategy: { type: "root" },
          modelSelection: DEFAULT_MODEL,
          runtimeMode: "approval-required",
          interactionMode: "default",
        })
        .pipe(Effect.asVoid);
      const editedBotHook = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: racedTrigger.id,
        prompt: "Preserved hook edit",
      });
      expect(editedBotHook.enabled).toBe(false);
      expect(editedBotHook.prompt).toBe("Preserved hook edit");
      const persistedBotHook = yield* schedules.find(racedTrigger.id);
      expect(persistedBotHook?.botId).toBe(normalBot.id);
      expect(persistedBotHook?.schedule).toEqual({
        type: "webhook",
        signature: { header: "x-sig", encoding: "hex", prefix: "" },
        maxDeliveryAgeMinutes: null,
        filters: [{ path: "body.kind", op: "equals", value: "v2" }],
      });
      expect(persistedBotHook?.webhook?.hasSecret).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "enforces Bot scheduling permissions and atomic grants across scheduleTask creates, retries, updates, and deletes",
  () => {
    const disabledThread = ThreadId.make("thread:bot-disabled");
    const selfThread = ThreadId.make("thread:bot-self");
    const allThread = ThreadId.make("thread:bot-all");
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [disabledThread, makeThreadShell(disabledThread, { runtimeMode: "approval-required" })],
      [selfThread, makeThreadShell(selfThread, { runtimeMode: "approval-required" })],
      [allThread, makeThreadShell(allThread, { runtimeMode: "approval-required" })],
    ]);
    const botLayer = Schedules.layer.pipe(Layer.provideMerge(makeTestDependencies(shells)));

    return Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      let pendingRace: Effect.Effect<void, ScheduledTaskError> | undefined;

      const wrapped: Schedules.ScheduledTaskService["Service"] = {
        ...schedules,
        upsert: (input, creatorBotId, options) =>
          Effect.gen(function* () {
            if (pendingRace !== undefined) {
              const race = pendingRace;
              pendingRace = undefined;
              yield* race;
            }
            return yield* schedules.upsert(input, creatorBotId, options);
          }),
      };

      const mcp = yield* Mcp.OrchestratorMcpService.pipe(
        Effect.provide(Mcp.layer),
        Effect.provideService(Schedules.ScheduledTaskService, wrapped),
      );

      const disabledBot = makeBot("bot-disabled", { scheduling: "disabled" });
      const selfBot = makeBot("bot-self", { scheduling: "self" });
      const allBot = makeBot("bot-all", { scheduling: "all" });
      const fullAccessBot = makeBot("bot-full", {
        runtimeMode: "full-access" as RuntimeMode,
        scheduling: "disabled",
      });
      for (const b of [disabledBot, selfBot, allBot, fullAccessBot]) {
        yield* schedules.botCommand({ type: "save", create: true, bot: b });
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const [botId, tid, msg] of [
        [disabledBot.id, disabledThread, "m-dis"],
        [selfBot.id, selfThread, "m-self"],
        [allBot.id, allThread, "m-all"],
      ] as const) {
        yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
          VALUES(${MessageId.make(msg)},${botId},${tid},${RunId.make(`run:${msg}`)},'',NULL,NULL,${now},'new_thread',NULL)`;
      }

      // 1. scheduling:'disabled' Bot cannot create schedules.
      const disabledErr = yield* Effect.flip(
        mcp.scheduleTask(threadScope(disabledThread), {
          prompt: "Blocked",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      expect(disabledErr.code).toBe("invalid_request");

      // 2. scheduling:'self' Bot can create, retry (preserving concurrent pause), update, and delete its own timer.
      const created = yield* mcp.scheduleTask(threadScope(selfThread), {
        prompt: "Self check",
        schedule: { type: "interval", everyMs: 60_000 },
        clientRequestId: "self-timer",
      });
      expect((yield* schedules.find(created.scheduledTaskId))?.botId).toBe(selfBot.id);

      // Pause trigger in UI before retry with omitted enabled -> preserveEnabled keeps it paused.
      yield* schedules.setEnabled({ id: created.scheduledTaskId, enabled: false });
      const retriedPaused = yield* mcp.scheduleTask(threadScope(selfThread), {
        prompt: "Self check v2",
        schedule: { type: "interval", everyMs: 120_000 },
        clientRequestId: "self-timer",
      });
      expect(retriedPaused.prompt).toBe("Self check v2");
      expect(retriedPaused.enabled).toBe(false);

      // Concurrent Bot runtimeMode raise during retry is blocked atomically.
      pendingRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: { ...selfBot, runtimeMode: "full-access" },
        })
        .pipe(Effect.asVoid);
      const retryEscalatedErr = yield* Effect.flip(
        mcp.scheduleTask(threadScope(selfThread), {
          prompt: "Escalated retry",
          schedule: { type: "interval", everyMs: 180_000 },
          clientRequestId: "self-timer",
        }),
      );
      expect(retryEscalatedErr.code).toBe("runtime_mode_escalation_denied");
      expect((yield* schedules.find(created.scheduledTaskId))?.prompt).toBe("Self check v2");

      // Restore selfBot and verify concurrent scheduling downgrade to 'disabled' blocks retry atomically.
      yield* schedules.botCommand({ type: "save", create: false, bot: selfBot });
      pendingRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: { ...selfBot, scheduling: "disabled" },
        })
        .pipe(Effect.asVoid);
      const retryDowngradedErr = yield* Effect.flip(
        mcp.scheduleTask(threadScope(selfThread), {
          prompt: "Downgraded retry",
          schedule: { type: "interval", everyMs: 240_000 },
          clientRequestId: "self-timer",
        }),
      );
      expect(retryDowngradedErr.code).toBe("capability_denied");

      // Restore selfBot: can update & delete its own timer, cannot touch user-created trigger on itself.
      yield* schedules.botCommand({ type: "save", create: false, bot: selfBot });
      const { task: userOwnedOnSelf } = yield* schedules.upsert({
        botId: selfBot.id,
        title: "User Timer",
        prompt: "User owned",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: PROJECT_ID,
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* Effect.flip(
        mcp.updateScheduledTask(threadScope(selfThread), {
          scheduledTaskId: userOwnedOnSelf.id,
          prompt: "Cannot touch",
        }),
      );
      yield* Effect.flip(
        mcp.deleteScheduledTask(threadScope(selfThread), {
          scheduledTaskId: userOwnedOnSelf.id,
        }),
      );
      const selfUpdated = yield* mcp.updateScheduledTask(threadScope(selfThread), {
        scheduledTaskId: created.scheduledTaskId,
        prompt: "Self updated",
      });
      expect(selfUpdated.prompt).toBe("Self updated");
      const selfDeleted = yield* mcp.deleteScheduledTask(threadScope(selfThread), {
        scheduledTaskId: created.scheduledTaskId,
      });
      expect(selfDeleted.deleted).toBe(true);

      // 3. scheduling:'all' Bot (approval-required) can manage peer approval-required triggers, NOT full-access Bot triggers.
      const { task: fullBotTrigger } = yield* schedules.upsert({
        botId: fullAccessBot.id,
        title: "Full Access Trigger",
        prompt: "Admin",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: PROJECT_ID,
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const allOnPeer = yield* mcp.updateScheduledTask(threadScope(allThread), {
        scheduledTaskId: userOwnedOnSelf.id,
        prompt: "Managed by all-Bot",
      });
      expect(allOnPeer.prompt).toBe("Managed by all-Bot");
      const allOnFullErr = yield* Effect.flip(
        mcp.updateScheduledTask(threadScope(allThread), {
          scheduledTaskId: fullBotTrigger.id,
          prompt: "Escalate",
        }),
      );
      expect(allOnFullErr.code).toBe("runtime_mode_escalation_denied");
    }).pipe(Effect.provide(botLayer));
  },
);

it.effect(
  "sendToThread fails fast synchronously on pre-job or deleted Bot chats and allows active Bot job follow-ups",
  () => {
    const callerThread = ThreadId.make("thread:caller");
    const preJobChat = ThreadId.make("thread:bot-chat:pre-job");
    const activeBotJob = ThreadId.make("thread:bot-active-job");
    const deletedBotChat = ThreadId.make("thread:bot-deleted");
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [callerThread, makeThreadShell(callerThread, { runtimeMode: "full-access" })],
      [preJobChat, makeThreadShell(preJobChat, { runtimeMode: "approval-required" })],
      [activeBotJob, makeThreadShell(activeBotJob, { runtimeMode: "approval-required" })],
      [deletedBotChat, makeThreadShell(deletedBotChat, { runtimeMode: "approval-required" })],
    ]);
    const dispatched: Array<Threads.ThreadManagementSendInput> = [];
    const baseDeps = makeTestDependencies(shells);
    const threadsWithSend = Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      getThreadRecords: (id) => {
        const shell = shells.get(id);
        if (!shell) return Effect.die(`missing test shell ${id}`);
        return Effect.succeed({
          thread: shell,
          runs: [
            {
              id: shell.activeRunId ?? RunId.make(`run:${id}`),
              status: "running",
              providerInstanceId: shell.providerInstanceId,
            },
          ],
        } as never);
      },
      getProjectThreadRecords: ({ threadId: id }) => {
        const shell = shells.get(id);
        if (!shell) return Effect.die(`missing test shell ${id}`);
        return Effect.succeed({
          thread: shell,
          runs: [
            {
              id: shell.activeRunId ?? RunId.make(`run:${id}`),
              status: "running",
              providerInstanceId: shell.providerInstanceId,
            },
          ],
        } as never);
      },
      sendToThread: (input) => {
        dispatched.push(input);
        return Effect.succeed({
          thread: shells.get(input.threadId)!,
          run: { id: RunId.make(`run:sent:${dispatched.length}`), status: "queued" },
          message: { id: input.messageId },
          delivery: "queued",
        } as never);
      },
    });
    const sendDeps = Layer.merge(baseDeps, threadsWithSend);
    const botLayer = Schedules.layer.pipe(Layer.provideMerge(sendDeps));

    return Effect.gen(function* () {
      const schedules = yield* Schedules.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));

      const bot = makeBot("bot-send-check");
      yield* schedules.botCommand({ type: "save", create: true, bot });
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${preJobChat},${bot.id},NULL)`;
      yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${activeBotJob},${bot.id},NULL)`;
      yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make("bot-msg:active")},${bot.id},${activeBotJob},${RunId.make("run:active")},'Run',NULL,NULL,${now},'new_thread',NULL)`;
      yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${deletedBotChat},NULL,NULL)`;

      // 1. Pre-job Bot chat rejects synchronously with actionable t3_bots_manage guidance.
      const preJobErr = yield* Effect.flip(
        mcp.sendToThread(threadScope(callerThread), {
          threadId: preJobChat,
          message: "Please start now",
        }),
      );
      expect(preJobErr.code).toBe("thread_not_sendable");
      expect(preJobErr.message).toContain("t3_bots_manage");
      expect(preJobErr.message).toContain("run");
      expect(dispatched).toHaveLength(0);

      // 2. Deleted-Bot chat rejects synchronously.
      const deletedErr = yield* Effect.flip(
        mcp.sendToThread(threadScope(callerThread), {
          threadId: deletedBotChat,
          message: "Still there?",
        }),
      );
      expect(deletedErr.code).toBe("thread_not_sendable");
      expect(deletedErr.message).toContain("no longer available");
      expect(dispatched).toHaveLength(0);

      // 3. Active Bot job thread accepts local t3_thread_send follow-up.
      const localSent = yield* mcp.sendToThread(threadScope(callerThread), {
        threadId: activeBotJob,
        message: "Follow-up from local agent",
      });
      expect(localSent.status).toBe("queued");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.senderThreadId).toBe(callerThread);
      expect(dispatched[0]?.creationSource).toBe("mcp");

      // 4. Active Bot job thread accepts full-access linked t3_thread_send follow-up.
      const linkedScope: McpInvocationScope = {
        ...client,
        client: {
          sessionId: "peer-full",
          label: "Linked Mac",
          access: "full-access",
          linked: true,
          senderThread: {
            environmentId: EnvironmentId.make("env:linked"),
            threadId: ThreadId.make("thread:remote-agent"),
            title: "Linked agent",
          },
        },
      };
      const linkedSent = yield* mcp.sendToThread(linkedScope, {
        threadId: activeBotJob,
        message: "Follow-up from linked agent",
      });
      expect(linkedSent.status).toBe("queued");
      expect(dispatched).toHaveLength(2);
      expect(dispatched[1]?.linkedSender?.threadId).toBe(ThreadId.make("thread:remote-agent"));
    }).pipe(Effect.provide(botLayer));
  },
);
