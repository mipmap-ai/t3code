import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ManagedPolicyDocument,
  type RuntimeMode,
  type UltraBot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { isBotRunRequest } from "../bots/BotConversation.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { UltraBotCloud } from "./UltraBotCloud.ts";
import { type BotCallerGrant, makeBots } from "./UltraBots.ts";

it("requires a direct job command addressed to the selected Bot", () => {
  const bot = "Disk Cleanup Bot";
  for (const text of [
    "run cleanup now",
    "Please run a cleanup now.",
    "Start the Disk Cleanup Bot!",
    "Run now",
    "Do your job",
  ])
    expect(isBotRunRequest(text, bot), text).toBe(true);
  for (const text of [
    "give me a report from your last run",
    "run cleanup now?",
    "‘run cleanup now’",
    "What happens if I say run cleanup now?",
    "Don't run cleanup now",
    "Run cleanup now only if I confirm",
    "Please explain this command:\nrun cleanup now",
    "Run a report",
    "",
  ])
    expect(isBotRunRequest(text, bot), text).toBe(false);
  expect(isBotRunRequest("run cleanup now", "Backup Bot")).toBe(false);
});

const PROJECT_ID = ProjectId.make("proj-ultrabots-test");
const MODEL = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-test",
} as const;

function makeBot(id: string, overrides: Partial<UltraBot> = {}): UltraBot {
  return {
    id,
    name: `Bot ${id}`,
    description: "Test Bot",
    instructions: "Original instructions",
    enabled: true,
    projectId: PROJECT_ID,
    modelSelection: MODEL,
    runtimeMode: "approval-required",
    interactionMode: "plan",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
    ...overrides,
  };
}

function makeTestLayer(options?: {
  readonly policy?: ManagedPolicyDocument;
  readonly onLaunch?: (input: {
    readonly threadId: ThreadId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: string;
    readonly messageId: MessageId;
  }) => Effect.Effect<void>;
}) {
  const launched: Array<{
    readonly threadId: ThreadId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: string;
    readonly messageId: MessageId;
  }> = [];
  let runCounter = 0;

  const layer = Layer.mergeAll(
    Sqlite.layerMemory,
    NodeCrypto.layer,
    ManagedPolicy.layerTest(options?.policy),
    Layer.succeed(UltraBotCloud, null),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: () => Effect.succeed(null),
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [], replayed: false }),
      sendToThread: () => Effect.die("unexpected sendToThread"),
      getThreadRecords: () => Effect.die("unused"),
      interruptThread: () => Effect.die("unused"),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: (input: {
        readonly threadId: ThreadId;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: string;
        readonly initialMessage: { readonly messageId: MessageId };
      }) =>
        Effect.gen(function* () {
          const entry = {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            messageId: input.initialMessage.messageId,
          };
          launched.push(entry);
          if (options?.onLaunch) {
            yield* options.onLaunch(entry);
          }
          runCounter += 1;
          return {
            threadId: input.threadId,
            projection: {
              runs: [
                {
                  id: RunId.make(`run-${runCounter}`),
                  userMessageId: input.initialMessage.messageId,
                },
              ],
            },
          };
        }),
    } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
  );

  return { layer, launched };
}

it.effect(
  "atomically revalidates enabled and runtime/interaction/scheduling grants under execution lock at run",
  () => {
    const launchEntered = Deferred.makeUnsafe<void>();
    const releaseLaunch = Deferred.makeUnsafe<void>();
    let gateNextLaunch = false;

    const { layer, launched } = makeTestLayer({
      onLaunch: () =>
        gateNextLaunch
          ? Effect.gen(function* () {
              yield* Deferred.succeed(launchEntered, undefined);
              yield* Deferred.await(releaseLaunch);
            })
          : Effect.void,
    });

    const lowGrant: BotCallerGrant = {
      maxRuntimeMode: "approval-required",
      maxInteractionMode: "plan",
      allowElevatedScheduling: false,
      requireEnabled: true,
    };

    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const sql = yield* SqlClient.SqlClient;
      const noopResume = () => Effect.void;
      const base = makeBot("bot-run-race");
      yield* bots.command({ type: "save", create: true, bot: base }, noopResume);

      // 1. Concurrent UI raises runtimeMode -> MCP run denied under lock, zero dispatch, zero ultra_bot_runs rows.
      yield* bots.command(
        { type: "save", create: false, bot: { ...base, runtimeMode: "full-access" } },
        noopResume,
      );
      const runtimeDenied = yield* Effect.flip(
        bots.command({ type: "run", id: base.id, assignment: "Run 1" }, noopResume, {
          grant: lowGrant,
        }),
      );
      expect(runtimeDenied.message).toContain("runtime mode full-access");
      expect(launched).toHaveLength(0);

      // 2. Concurrent UI raises interactionMode -> MCP run denied under lock.
      yield* bots.command(
        { type: "save", create: false, bot: { ...base, interactionMode: "default" } },
        noopResume,
      );
      const interactionDenied = yield* Effect.flip(
        bots.command({ type: "run", id: base.id, assignment: "Run 2" }, noopResume, {
          grant: lowGrant,
        }),
      );
      expect(interactionDenied.message).toContain("interaction mode default");
      expect(launched).toHaveLength(0);

      // 3. Concurrent UI raises scheduling:'all' -> MCP run denied under lock.
      yield* bots.command(
        { type: "save", create: false, bot: { ...base, scheduling: "all" } },
        noopResume,
      );
      const schedulingDenied = yield* Effect.flip(
        bots.command({ type: "run", id: base.id, assignment: "Run 3" }, noopResume, {
          grant: lowGrant,
        }),
      );
      expect(schedulingDenied.message).toContain("scheduling:'all'");
      expect(launched).toHaveLength(0);

      // 4. Concurrent UI pauses Bot -> MCP run with requireEnabled:true denied under lock.
      yield* bots.command(
        { type: "save", create: false, bot: { ...base, enabled: false } },
        noopResume,
      );
      const pausedDenied = yield* Effect.flip(
        bots.command({ type: "run", id: base.id, assignment: "Run 4" }, noopResume, {
          grant: lowGrant,
        }),
      );
      expect(pausedDenied.message).toBe("Bot is paused.");
      expect(launched).toHaveLength(0);
      const runRowsBefore = yield* sql`SELECT * FROM ultra_bot_runs WHERE bot_id=${base.id}`;
      expect(runRowsBefore).toHaveLength(0);

      // 5. Reverse interleaving: MCP run acquires execution lock first, UI raise waits until launch completes.
      yield* bots.command({ type: "save", create: false, bot: base }, noopResume);
      gateNextLaunch = true;
      const runFiber = yield* Effect.forkChild(
        bots.command({ type: "run", id: base.id, assignment: "Run 5" }, noopResume, {
          grant: lowGrant,
        }),
      );
      yield* Deferred.await(launchEntered);

      let uiSaveCompleted = false;
      const uiSaveFiber = yield* Effect.forkChild(
        bots
          .command(
            { type: "save", create: false, bot: { ...base, runtimeMode: "full-access" } },
            noopResume,
          )
          .pipe(Effect.tap(() => Effect.sync(() => (uiSaveCompleted = true)))),
      );
      yield* Effect.yieldNow;
      expect(uiSaveCompleted).toBe(false);
      expect(launched).toHaveLength(1);
      expect(launched[0]?.runtimeMode).toBe("approval-required");

      yield* Deferred.succeed(releaseLaunch, undefined);
      yield* Fiber.join(runFiber);
      yield* Fiber.join(uiSaveFiber);
      expect(uiSaveCompleted).toBe(true);
      expect((yield* bots.load(base.id)).bot.runtimeMode).toBe("full-access");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "prevents untrusted MCP caller from modifying, toggling, or deleting a Bot after concurrent permission raise",
  () => {
    const { layer } = makeTestLayer();
    const lowGrant: BotCallerGrant = {
      maxRuntimeMode: "approval-required",
      maxInteractionMode: "plan",
      allowElevatedScheduling: false,
    };

    return Effect.gen(function* () {
      const bots = yield* makeBots;
      let resumeCalls = 0;
      const resumeSpy = () =>
        Effect.sync(() => {
          resumeCalls += 1;
        });

      const base = makeBot("bot-raised-edit", { enabled: false });
      yield* bots.command({ type: "save", create: true, bot: base }, resumeSpy);

      // Concurrent UI raises Bot to full-access + scheduling:'all'.
      const raised = {
        ...base,
        instructions: "Trusted UI instructions",
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        scheduling: "all" as const,
      };
      yield* bots.command({ type: "save", create: false, bot: raised }, resumeSpy);

      // Untrusted MCP edit (even trying to write low-privilege fields) MUST fail and keep UI state intact.
      const editErr = yield* Effect.flip(
        bots.command(
          {
            type: "save",
            create: false,
            bot: { ...base, instructions: "Hijacked by low-privilege caller", enabled: true },
          },
          resumeSpy,
          { grant: lowGrant },
        ),
      );
      expect(editErr.message).toContain("scheduling:'all'");

      // Untrusted MCP setEnabled(true) MUST fail and MUST NOT call resume.
      const toggleErr = yield* Effect.flip(
        bots.command({ type: "setEnabled", id: base.id, enabled: true }, resumeSpy, {
          grant: lowGrant,
        }),
      );
      expect(toggleErr.message).toContain("scheduling:'all'");

      // Untrusted MCP delete MUST fail and keep Bot intact.
      const deleteErr = yield* Effect.flip(
        bots.command({ type: "delete", id: base.id }, resumeSpy, { grant: lowGrant }),
      );
      expect(deleteErr.message).toContain("scheduling:'all'");

      expect(resumeCalls).toBe(0);
      const current = (yield* bots.load(base.id)).bot;
      expect(current.instructions).toBe("Trusted UI instructions");
      expect(current.runtimeMode).toBe("full-access");
      expect(current.scheduling).toBe("all");
      expect(current.enabled).toBe(false);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "prevents premature resume/live re-enable on concurrent pause, policy denial, duplicate create, and incomplete wake retry",
  () => {
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        maxRuntimeMode: "approval-required",
      },
    };
    const { layer, launched } = makeTestLayer({ policy });

    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const sql = yield* SqlClient.SqlClient;
      let resumeCalls = 0;
      const resumeSpy = () =>
        Effect.sync(() => {
          resumeCalls += 1;
        });

      // 1. Concurrent UI pause during stale MCP patch with preserveEnabled:true MUST keep Bot paused and never call resume.
      const bot = makeBot("bot-preserve-paused", { enabled: true });
      yield* bots.command({ type: "save", create: true, bot }, resumeSpy);
      yield* bots.command({ type: "setEnabled", id: bot.id, enabled: false }, resumeSpy);
      yield* bots.command(
        {
          type: "save",
          create: false,
          bot: { ...bot, description: "Patched while paused", enabled: true },
        },
        resumeSpy,
        {
          grant: {
            maxRuntimeMode: "approval-required",
            maxInteractionMode: "plan",
            allowElevatedScheduling: false,
            preserveEnabled: true,
          },
        },
      );
      const afterPatch = (yield* bots.load(bot.id)).bot;
      expect(afterPatch.description).toBe("Patched while paused");
      expect(afterPatch.enabled).toBe(false);
      expect(resumeCalls).toBe(0);

      // 2. Duplicate create:true MUST fail without overwriting or calling resume.
      const dupErr = yield* Effect.flip(
        bots.command(
          { type: "save", create: true, bot: { ...bot, enabled: true, instructions: "Overwrite" } },
          resumeSpy,
        ),
      );
      expect(dupErr.message).toBe("Bot already exists.");
      expect((yield* bots.load(bot.id)).bot.enabled).toBe(false);
      expect(resumeCalls).toBe(0);

      // 3. setEnabled(true) on a persisted full-access Bot blocked by ManagedPolicy MUST fail before calling resume.
      const highBotJson = JSON.stringify(
        makeBot("bot-policy-blocked", { enabled: false, runtimeMode: "full-access" }),
      );
      yield* sql`INSERT INTO ultra_bots(id,definition) VALUES('bot-policy-blocked',${highBotJson})`;
      const policyErr = yield* Effect.flip(
        bots.command({ type: "setEnabled", id: "bot-policy-blocked", enabled: true }, resumeSpy),
      );
      expect(policyErr.message).toContain("Example Corp limits threads to Supervised.");
      expect((yield* bots.load("bot-policy-blocked")).bot.enabled).toBe(false);
      expect(resumeCalls).toBe(0);

      // 4. Retrying an incomplete wake (prior ultra_bot_runs row with empty run_id) after Bot was paused MUST NOT dispatch.
      const retryMsgId = MessageId.make("msg-incomplete-retry");
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${retryMsgId},${bot.id},${ThreadId.make("thread:prior-1")},'','Retry',NULL,NULL,${now},'new_thread',NULL)`;
      const wakeRetryErr = yield* Effect.flip(
        bots.wake(bot.id, CommandId.make("cmd-retry"), retryMsgId, "Retry", undefined, {
          maxRuntimeMode: "approval-required",
          maxInteractionMode: "plan",
          allowElevatedScheduling: false,
          requireEnabled: true,
        }),
      );
      expect(wakeRetryErr.message).toBe("Bot is paused.");
      expect(launched).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "merges partial Bot save patchFields against the live record under lock/tx, honors explicit clears, and preserves ordinary full Settings saves",
  () => {
    const { layer } = makeTestLayer();
    const OTHER_PROJECT = ProjectId.make("proj-ultrabots-settings");
    const NEW_MODEL = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-settings",
    } as const;

    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const noopResume = () => Effect.void;
      const initial = makeBot("bot-patch-merge", {
        name: "Original Bot",
        description: "Original description",
        instructions: "Original instructions",
        enabled: true,
        runtimeMode: "approval-required",
        interactionMode: "plan",
        threadMode: "new_thread",
        scheduling: "disabled",
        limitMinutes: 15,
        skills: ["skill-a"],
      });
      yield* bots.command({ type: "save", create: true, bot: initial }, noopResume);

      // Concurrent Settings save edits instructions, description, project, model, modes, limitMinutes, skills, and enabled.
      const settingsSaved: UltraBot = {
        ...initial,
        description: "Settings description",
        instructions: "Standing instructions saved in Settings",
        enabled: false,
        projectId: OTHER_PROJECT,
        modelSelection: NEW_MODEL,
        runtimeMode: "auto",
        interactionMode: "default",
        threadMode: "continue",
        scheduling: "self",
        limitMinutes: 45,
        skills: ["skill-b", "skill-c"],
      };
      yield* bots.command({ type: "save", create: false, bot: settingsSaved }, noopResume);

      // Stale snapshot rename with patchFields: only `name` changes; every omitted live field survives.
      yield* bots.command(
        {
          type: "save",
          create: false,
          bot: { ...initial, name: "Conversational Rename" },
        },
        noopResume,
        {
          grant: {
            maxRuntimeMode: "full-access",
            maxInteractionMode: "default",
            allowElevatedScheduling: true,
            preserveEnabled: true,
          },
          patchFields: new Set(["name"]),
        },
      );

      const afterRename = (yield* bots.load(initial.id)).bot;
      expect(afterRename).toEqual({
        ...settingsSaved,
        name: "Conversational Rename",
      });

      // Explicit clears on limitMinutes (null) and skills (omitted/cleared) honor clears while retaining live name/instructions/model.
      const { skills: _omittedSkills, ...withoutSkills } = initial;
      yield* bots.command(
        {
          type: "save",
          create: false,
          bot: { ...withoutSkills, limitMinutes: null },
        },
        noopResume,
        {
          grant: {
            maxRuntimeMode: "full-access",
            maxInteractionMode: "default",
            allowElevatedScheduling: true,
            preserveEnabled: true,
          },
          patchFields: new Set(["limitMinutes", "skills"]),
        },
      );

      const afterClear = (yield* bots.load(initial.id)).bot;
      expect(afterClear.name).toBe("Conversational Rename");
      expect(afterClear.instructions).toBe("Standing instructions saved in Settings");
      expect(afterClear.modelSelection).toEqual(NEW_MODEL);
      expect(afterClear.limitMinutes).toBeNull();
      expect(afterClear.skills).toBeUndefined();

      // Ordinary full Settings save (no patchFields) still replaces every field cleanly.
      yield* bots.command(
        {
          type: "save",
          create: false,
          bot: {
            ...initial,
            name: "Full Settings Save",
            instructions: "Replaced via Settings",
          },
        },
        noopResume,
      );
      const afterFullSave = (yield* bots.load(initial.id)).bot;
      expect(afterFullSave).toEqual({
        ...initial,
        name: "Full Settings Save",
        instructions: "Replaced via Settings",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "auto-settles completed new_thread Bot runs by default while keeping failed or opt-out runs active",
  () => {
    const settledThreads: ThreadId[] = [];
    const runStatusByThread = new Map<ThreadId, string>();
    const runIdByThread = new Map<ThreadId, RunId>();
    let seq = 0;

    const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: (input: {
        readonly threadId: ThreadId;
        readonly initialMessage?: { readonly messageId: MessageId };
      }) =>
        Effect.sync(() => {
          seq += 1;
          const runId = RunId.make(`run-as-${seq}`);
          runIdByThread.set(input.threadId, runId);
          return {
            threadId: input.threadId,
            projection: {
              runs: [{ id: runId, userMessageId: input.initialMessage?.messageId }],
            },
          } as never;
        }),
    } as never);

    const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed({
          id: threadId,
          projectId: PROJECT_ID,
          deletedAt: null,
          archivedAt: null,
          pinnedAt: null,
          settledOverride: settledThreads.includes(threadId) ? "settled" : null,
          activeRunId: null,
          latestRunId: runIdByThread.get(threadId) ?? null,
        } as never),
      dispatch: (command: { readonly type: string; readonly threadId: ThreadId }) =>
        Effect.sync(() => {
          if (command.type === "thread.settle") settledThreads.push(command.threadId);
          return undefined as never;
        }),
    } as never);

    const layer = Layer.mergeAll(
      Sqlite.layerMemory,
      launchLayer,
      threadsLayer,
      NodeCrypto.layerSecureRandom,
      Layer.succeed(ManagedPolicy.ManagedPolicy, { summary: null } as never),
      Layer.succeed(UltraBotCloud, null),
    );

    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const sql = yield* SqlClient.SqlClient;
      const noopResume = () => Effect.void;

      const defaultBot = makeBot("bot-auto-settle-default");
      const optOutBot = { ...makeBot("bot-auto-settle-off"), autoSettle: false };
      yield* bots.command({ type: "save", create: true, bot: defaultBot }, noopResume);
      yield* bots.command({ type: "save", create: true, bot: optOutBot }, noopResume);

      // 1. Default new_thread Bot completes cleanly -> auto-settled once.
      const clean = yield* bots.command(
        { type: "run", id: defaultBot.id, assignment: "Clean run" },
        noopResume,
      );
      const cleanThreadId = clean.threadId!;
      const cleanRunId = runIdByThread.get(cleanThreadId)!;
      runStatusByThread.set(cleanThreadId, "completed");
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES(${cleanRunId}, ${cleanThreadId}, 1, 'codex', 'completed', '2026-06-02T00:00:00.000Z', '{}')`;

      // 2. Default new_thread Bot fails -> NOT settled.
      const failed = yield* bots.command(
        { type: "run", id: defaultBot.id, assignment: "Failed run" },
        noopResume,
      );
      const failedThreadId = failed.threadId!;
      const failedRunId = runIdByThread.get(failedThreadId)!;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES(${failedRunId}, ${failedThreadId}, 1, 'codex', 'failed', '2026-06-02T00:00:00.000Z', '{}')`;

      // 3. Opt-out new_thread Bot completes cleanly -> NOT settled.
      const optOut = yield* bots.command(
        { type: "run", id: optOutBot.id, assignment: "Opt-out run" },
        noopResume,
      );
      const optOutThreadId = optOut.threadId!;
      const optOutRunId = runIdByThread.get(optOutThreadId)!;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES(${optOutRunId}, ${optOutThreadId}, 1, 'codex', 'completed', '2026-06-02T00:00:00.000Z', '{}')`;

      yield* bots.expire();

      expect(settledThreads).toEqual([cleanThreadId]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a new Bot run settles that Bot's earlier idle run threads but keeps pinned ones", () => {
  const settledThreads: ThreadId[] = [];
  const pinned = new Set<ThreadId>();
  let seq = 0;

  const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: (input: {
      readonly threadId: ThreadId;
      readonly initialMessage?: { readonly messageId: MessageId };
    }) =>
      Effect.sync(() => {
        seq += 1;
        return {
          threadId: input.threadId,
          projection: {
            runs: [
              { id: RunId.make(`run-sup-${seq}`), userMessageId: input.initialMessage?.messageId },
            ],
          },
        } as never;
      }),
  } as never);

  const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({
        id: threadId,
        projectId: PROJECT_ID,
        deletedAt: null,
        archivedAt: null,
        pinnedAt: pinned.has(threadId) ? "2026-06-02T00:00:00.000Z" : null,
        settledOverride: settledThreads.includes(threadId) ? "settled" : null,
        activeRunId: null,
      } as never),
    dispatch: (command: { readonly type: string; readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        if (command.type === "thread.settle") settledThreads.push(command.threadId);
        return undefined as never;
      }),
  } as never);

  const layer = Layer.mergeAll(
    Sqlite.layerMemory,
    launchLayer,
    threadsLayer,
    NodeCrypto.layerSecureRandom,
    Layer.succeed(ManagedPolicy.ManagedPolicy, { summary: null } as never),
    Layer.succeed(UltraBotCloud, null),
  );

  return Effect.gen(function* () {
    const bots = yield* makeBots;
    const sql = yield* SqlClient.SqlClient;
    const noopResume = () => Effect.void;
    const bot = { ...makeBot("bot-supersede"), autoSettle: false };
    const other = makeBot("bot-supersede-other");
    yield* bots.command({ type: "save", create: true, bot }, noopResume);
    yield* bots.command({ type: "save", create: true, bot: other }, noopResume);

    const fire = (id: string) =>
      Effect.gen(function* () {
        const { threadId } = yield* bots.command(
          { type: "run", id, assignment: "Run" },
          noopResume,
        );
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES(${threadId!},${PROJECT_ID},'t','codex','approval-required','plan','2026-06-02T00:00:00.000Z','2026-06-02T00:00:00.000Z','{}')`;
        return threadId!;
      });

    const first = yield* fire(bot.id);
    const otherThread = yield* fire(other.id);
    const second = yield* fire(bot.id);
    pinned.add(second);
    expect(settledThreads).toEqual([first]);

    const third = yield* fire(bot.id);
    yield* fire(bot.id);
    expect(settledThreads).toEqual([first, third]);
    expect(settledThreads).not.toContain(otherThread);
  }).pipe(Effect.provide(layer));
});
