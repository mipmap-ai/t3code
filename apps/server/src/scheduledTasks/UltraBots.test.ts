import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskError,
  TextGenerationError,
  ThreadId,
  normalizeBotMcpToolName,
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
import * as TestClock from "effect/testing/TestClock";

import * as BotConversation from "../bots/BotConversation.ts";
import { isBotRunRequest } from "../bots/BotConversation.ts";
import { botRunOccurrence, makeBotTelemetry } from "../bots/BotTelemetry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { TextGeneration, botReplyUnsupported } from "../textGeneration/TextGeneration.ts";
import { UltraBotCloud } from "./UltraBotCloud.ts";
import { type BotCallerGrant, makeBots } from "./UltraBots.ts";

// Deterministic router benchmark: each job request is paired with a decoy that shares its
// key words but must stay read-only chat. Failures name every misclassified prompt.
const ROUTER_BENCHMARK: ReadonlyArray<readonly [job: string, decoy: string]> = [
  ["Run now", "Run now?"],
  ["run cleanup now", "Don't run cleanup now"],
  ["Please run a cleanup now.", "Run cleanup now only if I confirm"],
  ["Start the Disk Cleanup Bot!", "‘run cleanup now’"],
  ["Do your job", "What is your job?"],
  ["Can you run it?", "Can I run it now?"],
  ["Could you please run cleanup now?", "Can you run it tomorrow?"],
  ["Yes, run it", "yes, don't run it"],
  ["Kick off a run", "Kick off a run every Friday"],
  ["Feel free to run it now", "You can run it later"],
  ["pls run it now", "Would you run it now if I asked?"],
  ["Check disk space and report back.", "What disk space did you report last time?"],
  ["Can you check now?", "Can you check external drives if they're plugged in?"],
  ["Find all the old Xcode archives.", "Where did you find the old Xcode archives?"],
  ["Run the check without deleting anything.", "Don't run the check, just explain it."],
  ["Run the check but don't delete anything", "Run the check, actually never mind"],
  ["Could you scan the external drive now?", "Could you maybe scan the external drive sometime?"],
  ["Scan again, please.", "Scan again in 10 minutes"],
  ["List the five largest folders in Library", "List your permissions"],
  ["Show me which caches are over 2 GB", "Show me the last report"],
  ["Free up space on the boot volume", "How would you free up space on the boot volume?"],
  ["Delete the old simulator runtimes", "Delete the old simulator runtimes if the disk is full"],
  ["Check each drive for duplicates", "Check the drives each morning"],
  ["Do a quick check", "Do that next week"],
  ["Clean up the derived data folder now", "Should I clean up the derived data folder?"],
  ["Ok, look for duplicate photos", "Hold off on looking for duplicate photos"],
  ["Rerun", '"run now"'],
  ["Please check whether the Time Machine backup finished", "Did you check the backup?"],
  ["Search Downloads for disk images", "Please explain this command:\nsearch Downloads"],
  ["Execute the scan on Downloads only", "Run a report"],
  ["Delete the old backups", "Delete the backups — no, don’t."],
  ["Clean Downloads", "Clean Downloads but not now"],
  ["Check the drive", "Check the drive after lunch"],
  ["Clean the cache", "Clean the cache every two hours"],
  ["Run it now", "Run it in five minutes"],
  [
    "Could you delete those files now?",
    "Can you delete files permanently or only move them to Trash?",
  ],
  ["Show me those files", "Can you show me how to delete those files?"],
  ["Show me what is using the most space", "Show me how you decide what is safe to delete"],
  ["List the largest files in Downloads", "List your available commands"],
  ["Can you scan my Downloads folder?", "Can you scan folders without permission?"],
  [
    "Can you check my disk now without making changes?",
    "Can you check my disk without making changes?",
  ],
  ["Run the scan, no deletions", "Run the scan, no."],
  ["Inspect the archives in Downloads", "Can you inspect encrypted archives in general?"],
  ["Go scan my home folder", "Show me what you can do"],
  ["please run a new storage report", "Can you list your supported features?"],
  ["Would you mind checking the free space now?", "Can you remove files on Linux too?"],
  [
    "Get me a list of files modified today",
    "Can you run your usual check without admin access, in general?",
  ],
  ["Start a disk scan now", "Start a disk scan in an hour"],
  ["Check what’s taking up space", "Explain ‘check what’s taking up space’"],
];

it("routes only direct, unconditional requests to the Bot's job", () => {
  const bot = "Disk Cleanup Bot";
  const falseExecutions = ROUTER_BENCHMARK.map(([, decoy]) => decoy).filter((text) =>
    isBotRunRequest(text, bot),
  );
  const missedJobs = ROUTER_BENCHMARK.map(([job]) => job).filter(
    (text) => !isBotRunRequest(text, bot),
  );
  expect(falseExecutions).toEqual([]);
  expect(missedJobs).toEqual([]);
  for (const text of ["", "yes", "Can you run on Linux?", "Are you able to run cleanup?"])
    expect(isBotRunRequest(text, bot), text).toBe(false);
  // A job named for another Bot does not run this one.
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
  }) => Effect.Effect<void, ScheduledTaskError>;
}) {
  const launched: Array<{
    readonly threadId: ThreadId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: string;
    readonly messageId: MessageId;
    readonly title?: string;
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
        readonly title?: string;
        readonly initialMessage: { readonly messageId: MessageId };
      }) =>
        Effect.gen(function* () {
          const entry = {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            messageId: input.initialMessage.messageId,
            ...(input.title === undefined ? {} : { title: input.title }),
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
      NodeCrypto.layer,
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

it.effect("titles one-off Bot threads from the request, never from private context", () => {
  const { layer, launched } = makeTestLayer();
  return Effect.gen(function* () {
    const bots = yield* makeBots;
    const noopResume = () => Effect.void;
    const oneOff = makeBot("bot-titles", { name: "Snow Patrol" });
    const standing = makeBot("bot-standing", { name: "Night Shift", threadMode: "continue" });
    yield* bots.command({ type: "save", create: true, bot: oneOff }, noopResume);
    yield* bots.command({ type: "save", create: true, bot: standing }, noopResume);

    yield* bots.command(
      {
        type: "message",
        id: oneOff.id,
        text: "hi — what's the forecast feed refresh interval?",
        source: { id: "thread-src", environmentId: "env-1", title: "Payroll escalation" },
      } as never,
      noopResume,
    );
    yield* bots.command(
      { type: "run", id: oneOff.id, assignment: "Clamp snow depth at zero, please." },
      noopResume,
    );
    yield* bots.command({ type: "run", id: oneOff.id, assignment: "Run now" }, noopResume);
    // A standing thread hosts every later run, so one request must not name it.
    yield* bots.command(
      { type: "run", id: standing.id, assignment: "Audit the lockfile" },
      noopResume,
    );

    expect(launched.map((entry) => entry.title)).toEqual([
      "◇ Snow Patrol · What's the forecast feed refresh interval?",
      "◇ Snow Patrol · Clamp snow depth at zero",
      "◇ Snow Patrol",
      "◇ Night Shift",
    ]);
  }).pipe(Effect.provide(layer));
});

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
    NodeCrypto.layer,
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

it.effect(
  "a full Settings save without mcpTool keeps the Bot exposed; an explicit off unexposes it",
  () => {
    const { layer } = makeTestLayer();
    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const noopResume = () => Effect.void;
      const bot = makeBot("bot-mcp-save", { mcpTool: { enabled: true, name: "reviewer" } });
      yield* bots.command({ type: "save", create: true, bot }, noopResume);

      // An older client that never heard of mcpTool sends the whole Bot without it.
      const { mcpTool: _dropped, ...legacy } = { ...bot, instructions: "Edited by an old client" };
      yield* bots.command({ type: "save", create: false, bot: legacy }, noopResume);
      const kept = (yield* bots.load(bot.id)).bot;
      expect(kept.instructions).toBe("Edited by an old client");
      expect(kept.mcpTool).toEqual({ enabled: true, name: "reviewer" });

      yield* bots.command(
        { type: "save", create: false, bot: { ...bot, mcpTool: { enabled: false } } },
        noopResume,
      );
      expect((yield* bots.load(bot.id)).bot.mcpTool).toEqual({ enabled: false });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps an avatar on legacy and partial saves and allows explicit reset", () => {
  const { layer } = makeTestLayer();
  return Effect.gen(function* () {
    const bots = yield* makeBots;
    const bot = makeBot("portal");
    yield* bots.command(
      { type: "save", create: true, bot: { ...bot, avatarDescription: "A bear" } },
      () => Effect.void,
    );
    yield* bots.command({ type: "save", create: false, bot }, () => Effect.void);
    expect((yield* bots.load(bot.id)).bot.avatarDescription).toBe("A bear");
    yield* bots.command(
      { type: "save", create: false, bot: { ...bot, avatarDescription: "Robot" } },
      () => Effect.void,
      { patchFields: new Set(["name"]) },
    );
    expect((yield* bots.load(bot.id)).bot.avatarDescription).toBe("A bear");
    yield* bots.command(
      { type: "save", create: false, bot: { ...bot, avatarDescription: "Quill" } },
      () => Effect.void,
      { patchFields: new Set(["avatarDescription"]) },
    );
    expect((yield* bots.load(bot.id)).bot.avatarDescription).toBe("Quill");
    yield* bots.command(
      { type: "save", create: false, bot: { ...bot, avatarDescription: "" } },
      () => Effect.void,
    );
    expect((yield* bots.load(bot.id)).bot.avatarDescription).toBe("");
  }).pipe(Effect.provide(layer));
});
it.effect(
  "stores generated avatars only through the avatar command and keeps them on saves",
  () => {
    const { layer } = makeTestLayer();
    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const bot = makeBot("generated");
      const forged = { description: "x", still: "bot_avatar-forged", clips: {} };
      yield* bots.command(
        { type: "save", create: true, bot: { ...bot, avatar: forged } },
        () => Effect.void,
      );
      expect((yield* bots.load(bot.id)).bot.avatar).toBeUndefined();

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
      const applied = yield* bots.command(
        { type: "avatar", id: bot.id, change: { action: "apply", option: 3 } },
        () => Effect.void,
      );
      expect([...(applied.releasedAvatarAssets ?? [])].sort()).toEqual([
        "bot_avatar-1",
        "bot_avatar-2",
        "bot_avatar-4",
      ]);
      yield* bots.command(
        { type: "save", create: false, bot: { ...bot, name: "Moth" } },
        () => Effect.void,
      );
      const saved = (yield* bots.load(bot.id)).bot;
      expect(saved.name).toBe("Moth");
      expect(saved.avatar).toEqual({ description: "A moth", still: "bot_avatar-3", clips: {} });
      expect(saved.avatarDescription).toBe("A moth");
    }).pipe(Effect.provide(layer));
  },
);
const MCP_GRANT: BotCallerGrant = {
  maxRuntimeMode: "approval-required",
  maxInteractionMode: "plan",
  allowElevatedScheduling: false,
};
const INVOKER = ThreadId.make("thread:mcp-invoker");

function makeMcpLayer() {
  const launches: Array<Record<string, unknown>> = [];
  const sent: Array<{
    readonly threadId: ThreadId;
    readonly text: string;
    readonly commandId: CommandId;
  }> = [];
  const receipts = new Set<CommandId>();
  const archived = new Set<ThreadId>();
  const state = { failLaunch: false, failSend: false, runSeq: 0 };

  const layer = Layer.mergeAll(
    Sqlite.layerMemory,
    NodeCrypto.layer,
    ManagedPolicy.layerTest(),
    Layer.succeed(UltraBotCloud, null),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed({
          id: threadId,
          projectId: PROJECT_ID,
          deletedAt: null,
          archivedAt: archived.has(threadId) ? "2026-06-02T00:00:00.000Z" : null,
          pinnedAt: null,
          settledOverride: null,
          activeRunId: null,
        }),
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [], replayed: false }),
      hasReceipt: (commandId: CommandId) => Effect.succeed(receipts.has(commandId)),
      waitForThread: (input: { readonly runId: RunId }) =>
        Effect.succeed({ timedOut: false, run: { id: input.runId, status: "completed" } }),
      sendToThread: (input: {
        readonly threadId: ThreadId;
        readonly text: string;
        readonly commandId: CommandId;
      }) =>
        state.failSend
          ? Effect.fail({ _tag: "ThreadManagementThreadBusyError" })
          : Effect.sync(() => {
              sent.push({ threadId: input.threadId, text: input.text, commandId: input.commandId });
              receipts.add(input.commandId);
              return { run: { id: RunId.make("run-invoker") } };
            }),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: (input: {
        readonly threadId: ThreadId;
        readonly initialMessage: { readonly messageId: MessageId };
      }) => {
        if (state.failLaunch) return Effect.fail({ _tag: "ThreadLaunchRefused" as const });
        launches.push(input as unknown as Record<string, unknown>);
        state.runSeq += 1;
        return Effect.succeed({
          threadId: input.threadId,
          projection: {
            runs: [
              {
                id: RunId.make(`run-mcp-${state.runSeq}`),
                userMessageId: input.initialMessage.messageId,
              },
            ],
          },
        });
      },
    } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
  );
  return { layer, launches, sent, archived, state };
}

const mcpRun = (botId: string, toolName: string, invoker: ThreadId = INVOKER) =>
  ({
    grant: MCP_GRANT,
    invoker: { threadId: invoker },
    requireMcpExposed: { expectedBotId: botId, expectedToolName: toolName },
  }) as const;

it.effect(
  "an MCP tool call launches the Bot as an agent, caps waiting runs per thread, and drops a run that never started",
  () => {
    const { layer, launches, state } = makeMcpLayer();
    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const sql = yield* SqlClient.SqlClient;
      const noopResume = () => Effect.void;
      const bot = makeBot("bot-mcp-run", { mcpTool: { enabled: true, name: "reviewer" } });
      yield* bots.command({ type: "save", create: true, bot }, noopResume);
      const run = { type: "run", id: bot.id, assignment: "Review the diff" } as const;

      const first = yield* bots.command(run, noopResume, mcpRun(bot.id, "reviewer"));
      expect(first.receipt?.runId).toBe(RunId.make("run-mcp-1"));
      expect(launches[0]).toMatchObject({
        createdBy: "agent",
        creationSource: "mcp",
        workspaceStrategy: { type: "root" },
        initialMessage: { senderThreadId: INVOKER },
      });

      const stale = yield* Effect.flip(bots.command(run, noopResume, mcpRun(bot.id, "renamed")));
      expect(stale.message).toContain("List the tools again");

      yield* bots.command(run, noopResume, mcpRun(bot.id, "reviewer"));
      yield* bots.command(run, noopResume, mcpRun(bot.id, "reviewer"));
      const capped = yield* Effect.flip(bots.command(run, noopResume, mcpRun(bot.id, "reviewer")));
      expect(capped.message).toContain("already waiting on 3 Bot runs");
      expect(launches).toHaveLength(3);

      state.failLaunch = true;
      yield* Effect.flip(
        bots.command(run, noopResume, mcpRun(bot.id, "reviewer", ThreadId.make("thread:other"))),
      );
      const rows = yield* sql<{ invoker_status: string }>`
        SELECT invoker_status FROM ultra_bot_runs WHERE invoker_thread_id='thread:other'`;
      expect(rows.map((row) => row.invoker_status)).toEqual(["dropped"]);

      state.failLaunch = false;
      yield* bots.command(
        { type: "save", create: false, bot: { ...bot, mcpTool: { enabled: false } } },
        noopResume,
      );
      const unexposed = yield* Effect.flip(
        bots.command(run, noopResume, mcpRun(bot.id, "reviewer", ThreadId.make("thread:third"))),
      );
      expect(unexposed.message).toContain("no longer available as an MCP tool");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "sends a finished MCP Bot run's answer to the invoker once, retries a busy thread, and drops an archived one",
  () => {
    const { layer, sent, archived, state } = makeMcpLayer();
    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const sql = yield* SqlClient.SqlClient;
      const noopResume = () => Effect.void;
      const bot = makeBot("bot-mcp-done", { mcpTool: { enabled: true } });
      yield* bots.command({ type: "save", create: true, bot }, noopResume);
      const toolName = normalizeBotMcpToolName(bot.name);
      const run = { type: "run", id: bot.id, assignment: "Summarize" } as const;
      const { receipt } = yield* bots.command(run, noopResume, mcpRun(bot.id, toolName));
      const archivedInvoker = ThreadId.make("thread:mcp-archived");
      const second = yield* bots.command(
        run,
        noopResume,
        mcpRun(bot.id, toolName, archivedInvoker),
      );
      const statusOf = (messageId: MessageId | undefined) =>
        sql<{
          invoker_status: string;
        }>`SELECT invoker_status FROM ultra_bot_runs WHERE message_id=${messageId!}`.pipe(
          Effect.map(([row]) => row?.invoker_status),
        );

      // Still running: nothing is delivered.
      for (const r of [receipt!, second.receipt!])
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES(${r.runId}, ${r.threadId}, 1, 'codex', 'running', '2026-06-02T00:00:00.000Z', '{}')`;
      yield* bots.reconcileMcpCompletions();
      expect(sent).toHaveLength(0);

      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed'`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES('item-final', ${receipt!.threadId}, ${receipt!.runId}, 1, 'assistant_message', 'completed', '2026-06-02T00:00:00.000Z', '{"text":"All clear."}')`;
      archived.add(archivedInvoker);

      state.failSend = true;
      yield* bots.reconcileMcpCompletions();
      expect(yield* statusOf(receipt!.messageId)).toBe("pending");
      expect(yield* statusOf(second.receipt!.messageId)).toBe("dropped");

      state.failSend = false;
      yield* bots.reconcileMcpCompletions();
      yield* bots.reconcileMcpCompletions();
      expect(sent).toEqual([
        {
          threadId: INVOKER,
          commandId: CommandId.make(`bot-mcp-complete:${receipt!.messageId}`),
          text: `◇ Bot "${bot.name}" finished. Bot thread: ${receipt!.threadId}\n\nAll clear.`,
        },
      ]);
      expect(yield* statusOf(receipt!.messageId)).toBe("notified");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "a server restart's continuation of a Bot job keeps the job's context, through a chain",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const conversation = yield* BotConversation.make;
      const threadId = ThreadId.make("thread:bot-restarted");
      yield* sql`INSERT INTO ultra_bots(id,definition) VALUES('bot-restart',${JSON.stringify(makeBot("bot-restart"))})`;
      yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${threadId},'bot-restart',NULL)`;
      yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,requested_at,mode,private_context)
      VALUES('bot-message:job',${"bot-restart"},${threadId},'run-job','Audit','2026-06-02T00:00:00.000Z','new_thread','JOB CONTEXT')`;
      for (const [run, resumed, ordinal] of [
        ["run-resume-1", "run-job", 2],
        ["run-resume-2", "run-resume-1", 3],
      ] as const)
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES(${run}, ${threadId}, ${ordinal}, 'codex', 'running', '2026-06-02T00:00:00.000Z', ${JSON.stringify({ restartContinuationOfRunId: resumed })})`;
      const resolve = (messageId: string) =>
        conversation.resolveBotTurn(
          { id: threadId, projectId: PROJECT_ID } as never,
          { restartContinuationOfRunId: RunId.make("run-resume-2") } as never,
          { id: MessageId.make(messageId), role: "user", attachments: [] } as never,
        );
      expect(yield* resolve("message:restart-continuation:run-resume-2")).toEqual({
        kind: "job",
        instructions: "JOB CONTEXT",
      });
      // Only the exact continuation message inherits the job; anything else is treated as chat.
      expect((yield* Effect.flip(resolve("bot-message:other"))).message).toBe(
        "Bot chat accepts direct text messages only.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Sqlite.layerMemory,
          NodeServices.layer,
          Layer.succeed(TextGeneration, {} as never),
        ),
      ),
    ),
);

it.effect("records versioned execution and configuration facts once, without prompt text", () => {
  const { layer } = makeTestLayer();
  return Effect.gen(function* () {
    const bots = yield* makeBots;
    const sql = yield* SqlClient.SqlClient;
    const noopResume = () => Effect.void;
    const base = makeBot("bot-telemetry");
    yield* bots.command({ type: "save", create: true, bot: base }, noopResume);
    yield* bots.command(
      { type: "save", create: false, bot: { ...base, instructions: "Secret v2" } },
      noopResume,
    );
    // An unchanged save keeps the revision and adds no fact.
    yield* bots.command(
      { type: "save", create: false, bot: { ...base, instructions: "Secret v2" } },
      noopResume,
    );
    expect((yield* bots.catalog()).identities).toEqual([
      { botId: base.id, logicalBotId: base.id, revision: 2 },
    ]);

    const run = yield* bots.command(
      { type: "run", id: base.id, assignment: "Private assignment" },
      noopResume,
    );
    yield* bots.command({ type: "setEnabled", id: base.id, enabled: false }, noopResume);
    const refused = yield* Effect.flip(
      bots.command({ type: "run", id: base.id, assignment: "Paused" }, noopResume, {
        grant: {
          maxRuntimeMode: "full-access",
          maxInteractionMode: "default",
          requireEnabled: true,
        },
      }),
    );
    expect(refused.message).toBe("Bot is paused.");

    const [runRow] = yield* sql<{ message_id: string; run_id: string }>`
        SELECT message_id, run_id FROM ultra_bot_runs WHERE thread_id=${run.threadId!}`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES(${runRow!.run_id}, ${run.threadId!}, 1, 'codex', 'completed', '2026-06-02T00:00:00.000Z', '2026-06-02T00:01:30.000Z',
          ${JSON.stringify({ startedAt: "2026-06-02T00:00:30.000Z", activeAttemptId: "attempt-1" })})`;
    yield* bots.sweepTelemetry();
    yield* bots.sweepTelemetry();

    const events = yield* sql<{
      kind: string;
      logical_bot_id: string;
      config_revision: number | null;
      execution_id: string | null;
      run_id: string | null;
      attempt_id: string | null;
      payload_json: string;
    }>`SELECT kind, logical_bot_id, config_revision, execution_id, run_id, attempt_id, payload_json
        FROM ultra_bot_telemetry_events ORDER BY kind, config_revision`;
    expect(events.map((event) => [event.kind, event.config_revision])).toEqual([
      ["bot.config.created", 1],
      ["bot.config.revised", 2],
      ["bot.config.revised", 3],
      ["bot.run.dispatched", 2],
      ["bot.run.refused", 3],
      ["bot.run.requested", 2],
      ["bot.run.terminal", 2],
    ]);
    expect(new Set(events.map((event) => event.logical_bot_id))).toEqual(new Set([base.id]));
    const facts = Object.fromEntries(events.map((event) => [event.kind, event]));
    expect(JSON.parse(events[2]!.payload_json)).toEqual({
      changedFields: ["enabled"],
      enabled: false,
    });
    expect(JSON.parse(facts["bot.run.refused"]!.payload_json)).toMatchObject({
      reason: "paused",
      origin: "manual",
    });
    const terminal = facts["bot.run.terminal"]!;
    expect(terminal).toMatchObject({
      execution_id: runRow!.message_id,
      run_id: runRow!.run_id,
      attempt_id: "attempt-1",
    });
    expect(JSON.parse(terminal.payload_json)).toMatchObject({
      outcome: "completed",
      origin: "manual",
      durationMs: 60_000,
    });
    expect(events.some((event) => /Secret|Private|Paused/.test(event.payload_json))).toBe(false);

    // Deleting and recreating the same id (a re-mirror) never reuses a revision.
    const mirror = makeBot("bot-telemetry-mirror");
    yield* bots.command({ type: "save", create: true, bot: mirror }, noopResume);
    yield* bots.command({ type: "delete", id: mirror.id }, noopResume);
    yield* bots.command({ type: "save", create: true, bot: mirror }, noopResume);
    expect((yield* bots.catalog()).identities.find((entry) => entry.botId === mirror.id)).toEqual({
      botId: mirror.id,
      logicalBotId: mirror.id,
      revision: 2,
    });
    const config = yield* sql<{ kind: string; config_revision: number }>`
        SELECT kind, config_revision FROM ultra_bot_telemetry_events
        WHERE bot_id=${mirror.id} ORDER BY config_revision, kind`;
    expect(config).toEqual([
      { kind: "bot.config.created", config_revision: 1 },
      { kind: "bot.config.deleted", config_revision: 1 },
      { kind: "bot.config.created", config_revision: 2 },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("anchors execution facts to the identity and revision the request captured", () => {
  let duringLaunch: Effect.Effect<void> = Effect.void;
  const { layer } = makeTestLayer({ onLaunch: () => duringLaunch });
  return Effect.gen(function* () {
    const bots = yield* makeBots;
    const sql = yield* SqlClient.SqlClient;
    const noopResume = () => Effect.void;
    const facts = (botId: string) => sql<{
      kind: string;
      logical_bot_id: string;
      config_revision: number | null;
    }>`SELECT kind, logical_bot_id, config_revision FROM ultra_bot_telemetry_events
        WHERE bot_id=${botId} AND kind LIKE 'bot.run.%' ORDER BY kind`;
    const completeRun = (threadId: string) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ run_id: string }>`
          SELECT run_id FROM ultra_bot_runs WHERE thread_id=${threadId}`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES(${row!.run_id}, ${threadId}, 1, 'codex', 'completed', '2026-06-02T00:00:00.000Z', '2026-06-02T00:01:00.000Z', '{}')`;
      });

    // Another writer edits the Bot between the request and dispatch, and again before the sweep.
    const edited = makeBot("bot-anchor-edit");
    yield* bots.command({ type: "save", create: true, bot: edited }, noopResume);
    duringLaunch =
      sql`UPDATE ultra_bots SET definition=${JSON.stringify({ ...edited, instructions: "v2" })}
      WHERE id=${edited.id}`.pipe(Effect.orDie, Effect.asVoid);
    const run = yield* bots.command({ type: "run", id: edited.id, assignment: "Go" }, noopResume);
    duringLaunch = Effect.void;
    yield* bots.command(
      { type: "save", create: false, bot: { ...edited, instructions: "v3" } },
      noopResume,
    );
    expect((yield* bots.catalog()).identities).toEqual([
      { botId: edited.id, logicalBotId: edited.id, revision: 3 },
    ]);
    yield* completeRun(run.threadId!);
    // Repeated sweeps add no second terminal fact and never re-anchor it.
    yield* bots.sweepTelemetry();
    yield* bots.command(
      { type: "save", create: false, bot: { ...edited, instructions: "v4" } },
      noopResume,
    );
    yield* bots.sweepTelemetry();
    yield* bots.sweepTelemetry();
    expect(yield* facts(edited.id)).toEqual([
      { kind: "bot.run.dispatched", logical_bot_id: edited.id, config_revision: 1 },
      { kind: "bot.run.requested", logical_bot_id: edited.id, config_revision: 1 },
      { kind: "bot.run.terminal", logical_bot_id: edited.id, config_revision: 1 },
    ]);

    // A run requested before a delete and re-mirror keeps the deleted configuration's revision.
    const mirror = makeBot("bot-anchor-mirror");
    yield* bots.command({ type: "save", create: true, bot: mirror }, noopResume);
    const mirrored = yield* bots.command(
      { type: "run", id: mirror.id, assignment: "Go" },
      noopResume,
    );
    yield* sql`UPDATE ultra_bot_identities SET logical_bot_id='fleet-scout' WHERE bot_id=${mirror.id}`;
    yield* bots.command({ type: "delete", id: mirror.id }, noopResume);
    // Saving refuses an id with run history, so the re-mirror writes the row directly.
    yield* sql`INSERT INTO ultra_bots(id, definition) VALUES(${mirror.id}, ${JSON.stringify(mirror)})`;
    yield* completeRun(mirrored.threadId!);
    yield* bots.sweepTelemetry();
    expect((yield* facts(mirror.id)).find((fact) => fact.kind === "bot.run.terminal")).toEqual({
      kind: "bot.run.terminal",
      logical_bot_id: mirror.id,
      config_revision: 1,
    });

    // History from before telemetry has no request: unknown revision, local id, not the live link.
    yield* sql`UPDATE ultra_bot_identities SET logical_bot_id='fleet-scout' WHERE bot_id=${mirror.id}`;
    yield* sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
      VALUES('legacy-message', ${mirror.id}, 'thread:legacy', 'run-legacy', 'a', '2026-01-01T00:00:00.000Z', 'new_thread')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES('run-legacy', 'thread:legacy', 1, 'codex', 'failed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z', '{}')`;
    yield* bots.sweepTelemetry();
    const [legacy] = yield* sql`
      SELECT logical_bot_id, config_revision FROM ultra_bot_telemetry_events
      WHERE event_id='bot.run.terminal:legacy-message'`;
    expect(legacy).toEqual({ logical_bot_id: mirror.id, config_revision: null });
  }).pipe(Effect.provide(layer));
});

it("reads a trigger run's occurrence and dispatch only from its own task's fire key", () => {
  const task = (type: string) => ({ id: "task-1", schedule: { type } }) as never;
  const occurrence = (messageId: string, type = "webhook") =>
    botRunOccurrence(`scheduled-task-message:${messageId}`, task(type));
  expect(occurrence("task-1:1780358400000:scheduled", "interval")).toEqual({
    occurrenceId: "task-1:1780358400000:scheduled",
    triggerType: "interval",
    dispatch: "local",
  });
  expect(occurrence("task-1:cloud:dispatch-1", "interval")?.dispatch).toBe("cloud");
  expect(occurrence("task-1:webhook:delivery:uuid-1")?.dispatch).toBe("local");
  expect(occurrence("task-1:webhook:delivery:relay:relay-1")?.dispatch).toBe("local");
  expect(occurrence("task-1:webhook:delivery:cloud:dispatch-2")).toEqual({
    occurrenceId: "task-1:webhook:delivery:cloud:dispatch-2",
    triggerType: "webhook",
    dispatch: "cloud",
  });
  // Another task whose id merely starts with this one's, or no trigger at all, is not an occurrence.
  expect(occurrence("task-10:cloud:dispatch-1")).toBeUndefined();
  expect(botRunOccurrence("bot-message:x", task("webhook"))).toBeUndefined();
  expect(botRunOccurrence("scheduled-task-message:task-1:cloud:d", undefined)).toBeUndefined();
});

it.effect("records configuration facts only for real changes and real deletes", () => {
  const { layer } = makeTestLayer();
  return Effect.gen(function* () {
    const bots = yield* makeBots;
    const sql = yield* SqlClient.SqlClient;
    const noopResume = () => Effect.void;
    const configFacts = () =>
      sql<{ kind: string; config_revision: number }>`
        SELECT kind, config_revision FROM ultra_bot_telemetry_events ORDER BY recorded_at, kind`;
    // A Bot from before telemetry has a revision but no recorded fact to dedupe against.
    const migrated = makeBot("bot-migrated");
    yield* sql`INSERT INTO ultra_bots(id, definition) VALUES(${migrated.id}, ${JSON.stringify(migrated)})`;
    yield* bots.command({ type: "save", create: false, bot: migrated }, noopResume);
    yield* bots.command({ type: "setEnabled", id: migrated.id, enabled: true }, noopResume);
    expect(yield* configFacts()).toEqual([]);

    // After retention prunes the last fact, an unchanged save still adds none.
    yield* bots.command({ type: "setEnabled", id: migrated.id, enabled: false }, noopResume);
    expect((yield* configFacts()).map((fact) => fact.kind)).toEqual(["bot.config.revised"]);
    yield* sql`DELETE FROM ultra_bot_telemetry_events`;
    yield* bots.command({ type: "setEnabled", id: migrated.id, enabled: false }, noopResume);
    yield* bots.command(
      { type: "save", create: false, bot: { ...migrated, enabled: false } },
      noopResume,
    );
    expect(yield* configFacts()).toEqual([]);

    // Deleting a Bot that is already gone records nothing; a real delete records once.
    yield* bots.command({ type: "delete", id: "bot-never-existed" }, noopResume);
    yield* bots.command({ type: "delete", id: migrated.id }, noopResume);
    yield* bots.command({ type: "delete", id: migrated.id }, noopResume);
    expect((yield* configFacts()).map((fact) => fact.kind)).toEqual(["bot.config.deleted"]);
  }).pipe(Effect.provide(layer));
});

it.effect("records an in-chat run now as a composer job, and its refusals, once each", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const conversation = yield* BotConversation.make;
    const telemetry = yield* makeBotTelemetry;
    const bot = makeBot("bot-chat-run");
    const threadId = ThreadId.make("thread:bot-chat:run");
    yield* sql`INSERT INTO ultra_bots(id,definition) VALUES(${bot.id},${JSON.stringify(bot)})`;
    yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${threadId},${bot.id},NULL)`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES('run-chat', ${threadId}, 1, 'codex', 'starting', '2026-06-02T00:00:00.000Z', '{}')`;
    const thread = {
      id: threadId,
      projectId: PROJECT_ID,
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
    };
    const resolve = (messageId: string, text: string, overrides: object = {}) =>
      conversation.resolveBotTurn(
        { ...thread, ...overrides } as never,
        {
          id: RunId.make("run-chat"),
          modelSelection: MODEL,
          requestedAt: DateTime.makeUnsafe("2026-06-02T00:00:00.000Z"),
        } as never,
        {
          id: MessageId.make(messageId),
          threadId: "id" in overrides ? overrides.id : threadId,
          role: "user",
          createdBy: "user",
          creationSource: "web",
          attachments: [],
          text,
        } as never,
      );
    const facts = () =>
      sql<{
        event_id: string;
        logical_bot_id: string;
        config_revision: number | null;
        run_id: string | null;
        payload_json: string;
      }>`SELECT event_id, logical_bot_id, config_revision, run_id, payload_json
        FROM ultra_bot_telemetry_events ORDER BY event_id`;

    expect((yield* resolve("message:avatar", "Update your avatar: a tiny firefly"))?.kind).toBe(
      "chat",
    );
    expect(yield* facts()).toEqual([]);

    // Questions in a chat without a job answer read-only and never record a job.
    for (const [id, text] of [
      ["message:question", "What do you check?"],
      ["message:scheduled", "Can you run it tomorrow?"],
      ["message:conditional", "Clean up the caches if the disk is full"],
      ["message:history", "Show me the last report"],
    ] as const)
      expect((yield* resolve(id, text))?.kind, text).toBe("chat");
    expect(yield* sql`SELECT 1 FROM ultra_bot_runs`).toEqual([]);
    expect(yield* facts()).toEqual([]);

    // A natural request runs with its limits intact: the job's assignment is the exact text.
    const request = "Run the check without deleting anything.";
    expect((yield* resolve("message:run", request))?.kind).toBe("job");
    // The provider may resolve the same turn again; the accepted row answers without new facts.
    expect((yield* resolve("message:run", request))?.kind).toBe("job");
    expect(yield* sql`SELECT assignment FROM ultra_bot_runs`).toEqual([{ assignment: request }]);
    const accepted = yield* facts();
    expect(
      accepted.map(({ event_id, config_revision, run_id }) => [event_id, config_revision, run_id]),
    ).toEqual([
      ["bot.run.dispatched:message:run", 1, "run-chat"],
      ["bot.run.requested:message:run", 1, null],
    ]);
    for (const fact of accepted)
      expect(JSON.parse(fact.payload_json)).toEqual({
        origin: "composer",
        triggerType: null,
        dispatch: "local",
        threadMode: "new_thread",
        limitMinutes: null,
      });

    expect(yield* resolve("message:followup", "What did you do last time?")).toBeUndefined();
    // A follow-up in a job thread goes straight to the provider. Check refusals in a fresh chat.
    const fresh = ThreadId.make("thread:bot-chat:fresh");
    yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${fresh},${bot.id},NULL)`;
    yield* sql`UPDATE ultra_bots SET definition=${JSON.stringify({ ...bot, enabled: false })} WHERE id=${bot.id}`;
    yield* Effect.flip(resolve("message:paused", "run now", { id: fresh }));
    // A paused Bot still answers questions read-only.
    expect(
      (yield* resolve("message:paused-question", "What do you check?", { id: fresh }))?.kind,
    ).toBe("chat");
    yield* sql`UPDATE ultra_bots SET definition=${JSON.stringify(bot)} WHERE id=${bot.id}`;
    yield* Effect.flip(
      resolve("message:permission", "run now", { id: fresh, runtimeMode: "full-access" }),
    );
    const refusals = (yield* facts()).filter((fact) => fact.event_id.startsWith("bot.run.refused"));
    expect(
      refusals.map((fact) => [fact.event_id, fact.config_revision, JSON.parse(fact.payload_json)]),
    ).toEqual([
      [
        "bot.run.refused:message:paused",
        2,
        { reason: "paused", origin: "composer", triggerType: null },
      ],
      [
        "bot.run.refused:message:permission",
        3,
        { reason: "permission", origin: "composer", triggerType: null },
      ],
    ]);

    // The terminal fact keeps the request's origin and revision after later edits.
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed', completed_at='2026-06-02T00:02:00.000Z' WHERE run_id='run-chat'`;
    yield* telemetry.sweepTerminalRuns();
    const [terminal] = yield* sql<{ config_revision: number; payload_json: string }>`
      SELECT config_revision, payload_json FROM ultra_bot_telemetry_events
      WHERE event_id='bot.run.terminal:message:run'`;
    expect(terminal?.config_revision).toBe(1);
    expect(JSON.parse(terminal!.payload_json)).toMatchObject({
      outcome: "completed",
      origin: "composer",
    });
    expect((yield* facts()).some((fact) => fact.payload_json.includes("run now"))).toBe(false);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Sqlite.layerMemory,
        NodeServices.layer,
        Layer.succeed(TextGeneration, {} as never),
      ),
    ),
  ),
);

it.effect(
  "answers read-only from the public description when the model has no read-only chat",
  () =>
    Effect.gen(function* () {
      const bot = makeBot("bot-replay", {
        name: "Snow Patrol",
        description: "Watches free disk space and flags large caches.",
        instructions: "PRIVATE: delete ~/Library/Caches when over 80%",
      });
      const ask = (text: string, reply: TextGeneration["Service"]["generateBotReply"]) =>
        BotConversation.make.pipe(
          Effect.flatMap((conversation) =>
            conversation.answerBotQuestion(
              { kind: "chat", bot, source: null },
              { threadId: ThreadId.make("thread:bot-chat:replay"), text },
            ),
          ),
          Effect.provideService(TextGeneration, { generateBotReply: reply } as never),
        );
      const unsupported = () => Effect.fail(botReplyUnsupported());
      for (const reply of [unsupported, undefined]) {
        // A capability question gets the public description and nothing else to do.
        const about = yield* ask("What do you check?", reply);
        expect(about).toBe(
          "I'm Snow Patrol. Watches free disk space and flags large caches.\n\nNothing was started.",
        );
        // Past results and anything else get a short pointer, never invented measurements.
        for (const text of ["What did you find last time?", "Is it bad?"]) {
          const unclear = yield* ask(text, reply);
          expect(unclear, text).toBe(
            'My model can\'t chat, so nothing was started. Ask "What do you do?", or choose a chat model like Claude or Codex in my settings.',
          );
        }
      }
      const blank = yield* BotConversation.make.pipe(
        Effect.flatMap((conversation) =>
          conversation.answerBotQuestion(
            { kind: "chat", bot: { ...bot, description: "" }, source: null },
            { threadId: ThreadId.make("thread:bot-chat:replay"), text: "What do you do?" },
          ),
        ),
        Effect.provideService(TextGeneration, { generateBotReply: unsupported } as never),
      );
      expect(blank).toBe(
        "I'm Snow Patrol. I don't have a public description yet. My model can't chat, so nothing was started.",
      );
      expect(blank).not.toContain("PRIVATE");
      // A model that supports read-only chat but fails stays a failure.
      const failed = () =>
        Effect.fail(
          new TextGenerationError({ operation: "generateBotReply", detail: "timed out" }),
        );
      expect((yield* Effect.flip(ask("What do you check?", failed))).message).toContain(
        "timed out",
      );
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect("classifies terminal outcomes, attempts and timings for each kind of ended run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const telemetry = yield* makeBotTelemetry;
    yield* TestClock.setTime(Date.parse("2026-06-03T00:00:00.000Z"));
    const addRun = (row: {
      readonly key: string;
      readonly messageId?: string;
      readonly requestedAt?: string;
      readonly origin?: string | null;
      readonly taskId?: string | null;
      readonly invoker?: string | null;
      readonly timedOut?: number;
      readonly status?: string;
      readonly payload?: object;
      readonly completedAt?: string | null;
    }) =>
      Effect.gen(function* () {
        const runId = row.status === undefined ? "" : `run-${row.key}`;
        yield* sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, task_id, requested_at, mode, timed_out, invoker_thread_id, invoker_status, logical_bot_id, config_revision, origin)
          VALUES(${row.messageId ?? `bot-message:${row.key}`}, 'bot-sweep', ${`thread:${row.key}`}, ${runId}, 'a', ${row.taskId ?? null},
            ${row.requestedAt ?? "2026-06-02T00:00:00.000Z"}, 'new_thread', ${row.timedOut ?? 0}, ${row.invoker ?? null},
            ${row.invoker ? "notified" : null}, 'bot-sweep', 4, ${row.origin === undefined ? "manual" : row.origin})`;
        if (row.status !== undefined)
          yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES(${runId}, ${`thread:${row.key}`}, 1, 'codex', ${row.status}, '2026-06-02T00:00:00.000Z',
              ${row.completedAt === undefined ? "2026-06-02T00:03:00.000Z" : row.completedAt},
              ${JSON.stringify(row.payload ?? { startedAt: "2026-06-02T00:01:00.000Z" })})`;
      });
    const started = { startedAt: "2026-06-02T00:01:00.000Z" };
    yield* addRun({
      key: "retried",
      messageId: "scheduled-task-message:task-1:cloud:dispatch-1",
      taskId: "task-1",
      origin: "trigger",
      status: "completed",
      payload: { ...started, activeAttemptId: "attempt-2" },
    });
    for (const ordinal of [1, 2])
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES(${`attempt-${ordinal}`}, 'thread:retried', 'run-retried', ${ordinal}, 'node', 'codex', 'provider-thread', 'completed', '{}')`;
    yield* addRun({ key: "timeout", timedOut: 1, status: "interrupted" });
    yield* addRun({ key: "finished-at-limit", timedOut: 1, status: "completed" });
    yield* addRun({ key: "interrupted", status: "interrupted" });
    yield* addRun({ key: "no-times", status: "failed", payload: {}, completedAt: null });
    yield* addRun({ key: "abandoned", requestedAt: "2026-06-01T23:00:00.000Z" });
    yield* addRun({ key: "recent", requestedAt: "2026-06-02T12:00:00.000Z" });
    yield* addRun({ key: "running", status: "running", completedAt: null });
    yield* addRun({ key: "legacy-direct", origin: null, status: "completed" });
    yield* addRun({
      key: "legacy-mcp",
      origin: null,
      invoker: "thread:caller",
      status: "completed",
    });

    yield* telemetry.sweepTerminalRuns();
    yield* telemetry.sweepTerminalRuns();
    const rows = yield* sql<{
      execution_id: string;
      occurred_at: string;
      occurrence_id: string | null;
      attempt_id: string | null;
      config_revision: number;
      payload_json: string;
    }>`SELECT execution_id, occurred_at, occurrence_id, attempt_id, config_revision, payload_json
      FROM ultra_bot_telemetry_events WHERE kind='bot.run.terminal' ORDER BY execution_id`;
    const terminal = Object.fromEntries(
      rows.map((row) => [row.execution_id, { ...row, payload: JSON.parse(row.payload_json) }]),
    );
    expect(Object.keys(terminal).sort()).toEqual(
      [
        "abandoned",
        "finished-at-limit",
        "interrupted",
        "legacy-direct",
        "legacy-mcp",
        "no-times",
        "timeout",
      ]
        .map((key) => `bot-message:${key}`)
        .concat("scheduled-task-message:task-1:cloud:dispatch-1")
        .sort(),
    );
    expect(terminal["scheduled-task-message:task-1:cloud:dispatch-1"]).toMatchObject({
      occurrence_id: "task-1:cloud:dispatch-1",
      attempt_id: "attempt-2",
      config_revision: 4,
      payload: {
        outcome: "completed",
        origin: "trigger",
        attempts: 2,
        queueDelayMs: 60_000,
        durationMs: 120_000,
      },
    });
    const outcome = (key: string) => terminal[`bot-message:${key}`]!.payload.outcome;
    expect(outcome("timeout")).toBe("timed_out");
    expect(outcome("finished-at-limit")).toBe("completed");
    expect(outcome("interrupted")).toBe("interrupted");
    expect(outcome("abandoned")).toBe("never_started");
    expect(terminal["bot-message:abandoned"]).toMatchObject({
      occurred_at: "2026-06-01T23:00:00.000Z",
      payload: { attempts: 0, startedAt: null, queueDelayMs: null, durationMs: null },
    });
    expect(terminal["bot-message:no-times"]).toMatchObject({
      occurred_at: "2026-06-02T00:00:00.000Z",
      payload: {
        outcome: "failed",
        startedAt: null,
        completedAt: null,
        queueDelayMs: null,
        durationMs: null,
      },
    });
    expect(terminal["bot-message:interrupted"]!.payload.origin).toBe("manual");
    expect(terminal["bot-message:legacy-direct"]!.payload.origin).toBe("unknown");
    expect(terminal["bot-message:legacy-mcp"]!.payload.origin).toBe("mcp");
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "keeps one request through a failed dispatch and its retry; an abandoned one never starts",
  () => {
    let failNext = false;
    const { layer } = makeTestLayer({
      onLaunch: () =>
        failNext
          ? Effect.sync(() => (failNext = false)).pipe(
              Effect.andThen(Effect.fail(new ScheduledTaskError({ message: "launch failed" }))),
            )
          : Effect.void,
    });
    return Effect.gen(function* () {
      const bots = yield* makeBots;
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(Date.parse("2026-06-02T00:00:00.000Z"));
      const bot = makeBot("bot-retry");
      yield* bots.command({ type: "save", create: true, bot }, () => Effect.void);
      const wake = (key: string) =>
        bots.wake(bot.id, CommandId.make(`bot:${key}`), MessageId.make(`bot-message:${key}`), "Go");

      failNext = true;
      yield* Effect.flip(wake("retried"));
      const threadId = yield* wake("retried");
      failNext = true;
      yield* Effect.flip(wake("abandoned"));
      const runFacts = () =>
        sql<{ event_id: string }>`SELECT event_id FROM ultra_bot_telemetry_events
        WHERE kind LIKE 'bot.run.%' ORDER BY event_id`;
      expect((yield* runFacts()).map((fact) => fact.event_id)).toEqual([
        "bot.run.dispatch_failed:bot-message:abandoned",
        "bot.run.dispatch_failed:bot-message:retried",
        "bot.run.dispatched:bot-message:retried",
        "bot.run.requested:bot-message:abandoned",
        "bot.run.requested:bot-message:retried",
      ]);

      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES('run-1', ${threadId}, 1, 'codex', 'completed', '2026-06-02T00:00:00.000Z', '2026-06-02T00:01:00.000Z', '{}')`;
      yield* bots.sweepTelemetry();
      expect(
        (yield* runFacts()).filter((fact) => fact.event_id.startsWith("bot.run.terminal")),
      ).toEqual([{ event_id: "bot.run.terminal:bot-message:retried" }]);
      yield* TestClock.adjust("25 hours");
      yield* bots.sweepTelemetry();
      const [abandoned] = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM ultra_bot_telemetry_events WHERE event_id='bot.run.terminal:bot-message:abandoned'`;
      expect(JSON.parse(abandoned!.payload_json)).toMatchObject({
        outcome: "never_started",
        origin: "manual",
      });
    }).pipe(Effect.provide(layer));
  },
);
