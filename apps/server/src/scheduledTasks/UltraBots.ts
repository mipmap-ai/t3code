import {
  CommandId,
  MessageId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ScheduledTaskError,
  UltraBot,
  botAutoSettle,
  type BotCommand,
  type BotResult,
  type BotRun,
  type ScheduledTask,
  ThreadId,
  linkOriginIsFenced,
  type RunId,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ManagedPolicy } from "../policy/ManagedPolicy.ts";
import { formatBotWakeText, isBotRunRequest } from "../bots/BotConversation.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";

const error = (message: string) => new ScheduledTaskError({ message });
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(UltraBot));
const isTaskError = Schema.is(ScheduledTaskError);
const encodeBot = Schema.encodeEffect(Schema.fromJsonString(UltraBot));
const encodeModel = Schema.encodeEffect(Schema.fromJsonString(UltraBot.fields.modelSelection));
const wrap = (cause: unknown) =>
  isTaskError(cause)
    ? cause
    : new ScheduledTaskError({ message: "Could not process Bot request.", cause });

function normalizeBot(bot: UltraBot): UltraBot {
  if (bot.skills === undefined) return bot;
  const uniqueSkills = [...new Set(bot.skills.map((skill) => skill.trim()).filter(Boolean))];
  return { ...bot, skills: uniqueSkills };
}

function applyBotPatch(
  live: UltraBot,
  incoming: UltraBot,
  patchFields: ReadonlySet<BotSavePatchField> | undefined,
  preserveEnabled: boolean,
): UltraBot {
  if (patchFields === undefined) {
    return preserveEnabled ? { ...incoming, enabled: live.enabled } : incoming;
  }
  const has = (field: BotSavePatchField) => patchFields.has(field);
  const nextSkills = has("skills") ? incoming.skills : live.skills;
  const nextCloudMode = has("cloudMode") ? incoming.cloudMode : live.cloudMode;
  const nextNotifications = has("notifications") ? incoming.notifications : live.notifications;
  const nextAutoSettle = has("autoSettle") ? incoming.autoSettle : live.autoSettle;
  return normalizeBot({
    id: live.id,
    name: has("name") ? incoming.name : live.name,
    description: has("description") ? incoming.description : live.description,
    instructions: has("instructions") ? incoming.instructions : live.instructions,
    enabled: has("enabled") && !preserveEnabled ? incoming.enabled : live.enabled,
    projectId: has("projectId") ? incoming.projectId : live.projectId,
    modelSelection: has("modelSelection") ? incoming.modelSelection : live.modelSelection,
    runtimeMode: has("runtimeMode") ? incoming.runtimeMode : live.runtimeMode,
    interactionMode: has("interactionMode") ? incoming.interactionMode : live.interactionMode,
    threadMode: has("threadMode") ? incoming.threadMode : live.threadMode,
    ...(nextAutoSettle === undefined ? {} : { autoSettle: nextAutoSettle }),
    scheduling: has("scheduling") ? incoming.scheduling : live.scheduling,
    limitMinutes: has("limitMinutes") ? incoming.limitMinutes : live.limitMinutes,
    ...(nextSkills === undefined ? {} : { skills: nextSkills }),
    ...(nextCloudMode === undefined ? {} : { cloudMode: nextCloudMode }),
    ...(nextNotifications === undefined ? {} : { notifications: nextNotifications }),
  });
}

export interface BotCallerGrant {
  readonly maxRuntimeMode: RuntimeMode;
  readonly maxInteractionMode: ProviderInteractionMode;
  /** True only for full-access/default callers (or Bots that hold scheduling:'all'). */
  readonly allowElevatedScheduling?: boolean;
  /** For `run`: reject if the Bot is disabled when the execution lock is acquired. */
  readonly requireEnabled?: boolean;
  /**
   * For `save` (`create: false`): preserve the live persisted `enabled` flag instead of
   * overwriting it with a stale snapshot when the caller omitted `enabled`.
   */
  readonly preserveEnabled?: boolean;
}

/** Compatibility alias matching `/tmp/ultra-bot-cloud-lock.md`. */
export type BotRunGrant = BotCallerGrant;

export type BotSavePatchField = Exclude<keyof UltraBot, "id">;

export interface BotCommandOptions {
  readonly grant?: BotCallerGrant;
  /**
   * For `save` (`create: false`): only the listed fields are applied from `input.bot`;
   * omitted fields are retained from the live persisted Bot inside the write lock and
   * SQL transaction. When omitted, `save` performs a full replacement (Settings save).
   */
  readonly patchFields?: ReadonlySet<BotSavePatchField>;
}

export interface ScheduledTaskUpsertOptions {
  /** Atomically fail inside the SQLite write transaction if a task row already exists. */
  readonly requireAbsent?: boolean;
  /** Revalidate target Bot (and existing task, if any) against caller grant before writing. */
  readonly grant?: BotCallerGrant;
  /** Require the existing task (on update) to still belong to this Bot. */
  readonly expectedBotId?: string;
  /** When invoked by an autonomous Bot, enforce `canManageTrigger` on the live task/Bot. */
  readonly callingBotId?: string;
  /** For updates where caller omitted `title`, preserve the live persisted `title`. */
  readonly preserveTitle?: boolean;
  /** For updates where caller omitted `prompt`, preserve the live persisted `prompt`. */
  readonly preservePrompt?: boolean;
  /** For updates where caller omitted `enabled`, preserve the persisted `enabled` flag. */
  readonly preserveEnabled?: boolean;
  /** For updates where caller omitted `schedule`, preserve the live persisted schedule and webhook credentials. */
  readonly preserveSchedule?: boolean;
}

export interface ScheduledTaskDeleteOptions {
  readonly expectedBotId?: string;
  readonly grant?: BotCallerGrant;
  readonly callingBotId?: string;
}

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const INTERACTION_MODE_RANK: Record<ProviderInteractionMode, number> = {
  plan: 0,
  default: 1,
};

export function botGrantDenial(
  bot: Pick<UltraBot, "name" | "enabled" | "runtimeMode" | "interactionMode" | "scheduling">,
  grant: BotCallerGrant,
  options: { readonly checkEnabled?: boolean } = {},
): string | undefined {
  if (options.checkEnabled && grant.requireEnabled && !bot.enabled) {
    return "Bot is paused.";
  }
  if (bot.scheduling === "all" && grant.allowElevatedScheduling !== true) {
    return `Bot "${bot.name}" holds scheduling:'all', which requires a full-access/default caller.`;
  }
  if (RUNTIME_MODE_RANK[bot.runtimeMode] > RUNTIME_MODE_RANK[grant.maxRuntimeMode]) {
    return `Bot "${bot.name}" runs in runtime mode ${bot.runtimeMode}, above caller limit ${grant.maxRuntimeMode}.`;
  }
  if (
    INTERACTION_MODE_RANK[bot.interactionMode] > INTERACTION_MODE_RANK[grant.maxInteractionMode]
  ) {
    return `Bot "${bot.name}" runs in interaction mode ${bot.interactionMode}, above caller limit ${grant.maxInteractionMode}.`;
  }
  return undefined;
}

export function taskGrantDenial(
  task: Pick<ScheduledTask, "title" | "runtimeMode" | "interactionMode">,
  grant: BotCallerGrant,
): string | undefined {
  if (RUNTIME_MODE_RANK[task.runtimeMode] > RUNTIME_MODE_RANK[grant.maxRuntimeMode]) {
    return `Trigger "${task.title}" runs in runtime mode ${task.runtimeMode}, above caller limit ${grant.maxRuntimeMode}.`;
  }
  if (
    INTERACTION_MODE_RANK[task.interactionMode] > INTERACTION_MODE_RANK[grant.maxInteractionMode]
  ) {
    return `Trigger "${task.title}" runs in interaction mode ${task.interactionMode}, above caller limit ${grant.maxInteractionMode}.`;
  }
  return undefined;
}

export const canManageTrigger = (bot: UltraBot, task: ScheduledTask) =>
  bot.scheduling === "all" ||
  (bot.scheduling === "self" &&
    task.creatorBotId === bot.id &&
    task.botId === bot.id &&
    task.schedule.type !== "webhook");

export const makeBots = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const policy = yield* ManagedPolicy;
  const cloud = yield* UltraBotCloud.UltraBotCloud;
  const cloudConfigured = cloud !== null;
  const locks = yield* RcMap.make({ lookup: (_id: string) => Semaphore.make(1) });
  const serialized = <A, E>(id: string, work: Effect.Effect<A, E>) =>
    RcMap.get(locks, id).pipe(
      Effect.flatMap((lock) => lock.withPermits(1)(work)),
      Effect.scoped,
    );
  const withBotLock = <A, E, R>(id: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    RcMap.get(locks, id).pipe(
      Effect.flatMap((lock) => lock.withPermits(1)(work)),
      Effect.scoped,
    );
  const assertGrant = Effect.fn("UltraBots.assertGrant")(function* (
    bot: UltraBot,
    grant: BotCallerGrant,
    options: { readonly checkEnabled?: boolean; readonly checkTriggers?: boolean } = {},
  ) {
    const botDenial = botGrantDenial(
      bot,
      grant,
      options.checkEnabled === undefined ? {} : { checkEnabled: options.checkEnabled },
    );
    if (botDenial !== undefined) return yield* error(botDenial);
    if (options.checkTriggers !== false) {
      const triggers = yield* sql<{
        title: string;
        runtime_mode: RuntimeMode;
        interaction_mode: ProviderInteractionMode;
      }>`SELECT title, runtime_mode, interaction_mode FROM scheduled_tasks WHERE bot_id=${bot.id}`;
      for (const row of triggers) {
        const triggerDenial = taskGrantDenial(
          {
            title: row.title,
            runtimeMode: row.runtime_mode,
            interactionMode: row.interaction_mode,
          },
          grant,
        );
        if (triggerDenial !== undefined) return yield* error(triggerDenial);
      }
    }
  });
  const list = Effect.fn("UltraBots.list")(function* () {
    const rows = yield* sql<{ definition: string }>`SELECT definition FROM ultra_bots ORDER BY id`;
    return yield* Effect.forEach(rows, (row) => decode(row.definition));
  });
  const load = Effect.fn("UltraBots.load")(function* (id: string) {
    const [row] = yield* sql<{
      definition: string;
      thread_id: ThreadId | null;
    }>`SELECT * FROM ultra_bots WHERE id=${id}`;
    if (!row) return yield* error("Bot no longer exists.");
    return { bot: yield* decode(row.definition), threadId: row.thread_id };
  }, Effect.mapError(wrap));

  const authority = Effect.fn("UltraBots.authority")(function* (
    threadId: ThreadId,
    task?: ScheduledTask,
  ) {
    const visited = new Set<ThreadId>();
    while (!visited.has(threadId)) {
      visited.add(threadId);
      const [row] = yield* sql<{
        bot_id: string;
      }>`SELECT bot_id FROM ultra_bot_runs WHERE thread_id=${threadId} ORDER BY requested_at DESC LIMIT 1`;
      if (row) {
        const { bot } = yield* load(row.bot_id);
        if (bot.scheduling === "disabled" || (task && !canManageTrigger(bot, task)))
          return yield* error("Bot scheduling permission denied.");
        return bot;
      }
      const shell = yield* threads.getThreadShell(threadId);
      if (
        !shell ||
        (shell.linkOrigin && linkOriginIsFenced(shell.linkOrigin)) ||
        (shell.delegatedFrom && !shell.linkOrigin)
      )
        break;
      if (shell.lineage.relationshipToParent !== "subagent") return undefined;
      if (!shell.lineage.parentThreadId) break;
      threadId = shell.lineage.parentThreadId;
    }
    return yield* error("Cannot verify scheduling authority for this thread.");
  }, Effect.mapError(wrap));

  // Each run supersedes the Bot's earlier run threads, so only the latest stays unsettled.
  // Conversations with the Bot, pinned threads and still-running threads are left alone.
  const settleSupersededRuns = Effect.fn("UltraBots.settleSupersededRuns")(function* (
    botId: string,
    latest: ThreadId,
  ) {
    const rows = yield* sql<{ thread_id: ThreadId }>`
      SELECT DISTINCT b.thread_id FROM ultra_bot_runs b
      JOIN orchestration_v2_projection_threads t ON t.thread_id=b.thread_id
      WHERE b.bot_id=${botId} AND b.thread_id<>${latest}
        AND b.thread_id NOT LIKE 'thread:bot-chat:%'
        AND t.deleted_at IS NULL AND t.archived_at IS NULL
        AND COALESCE(json_extract(t.payload_json,'$.settledOverride'),'')<>'settled'`;
    for (const { thread_id: threadId } of rows) {
      const shell = yield* threads.getThreadShell(threadId);
      if (
        !shell ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        shell.pinnedAt !== null ||
        shell.settledOverride === "settled" ||
        shell.activeRunId !== null
      )
        continue;
      yield* threads
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`bot-superseded:${threadId}:${latest}`),
          threadId,
        })
        .pipe(Effect.orElseSucceed(() => null));
    }
  });

  const wake = Effect.fn("UltraBots.wake")(
    function* (
      id: string,
      commandId: CommandId,
      messageId: MessageId,
      assignment: string,
      task?: ScheduledTask,
      grant?: BotCallerGrant,
      composer?: Extract<BotCommand, { type: "message" }>,
    ) {
      const { bot, threadId } = yield* load(id);
      if (task) {
        const [current] =
          yield* sql`SELECT 1 FROM scheduled_tasks WHERE task_id=${task.id} AND bot_id=${id} AND created_at=${task.createdAt}`;
        if (!current) return yield* error("Bot trigger no longer exists.");
      }
      if ((task || composer || grant?.requireEnabled) && !bot.enabled)
        return yield* error("Bot is paused.");
      if (grant) yield* assertGrant(bot, grant, { checkEnabled: true });
      const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
      if (denial) return yield* error(denial);
      const requestedAt = DateTime.formatIso(yield* DateTime.now);
      const source = composer?.source;
      const sourceContext = source
        ? `Source thread: ${source.title} (${source.environmentId} / ${source.id})`
        : "";
      const chat = composer !== undefined && !isBotRunRequest(assignment, bot.name);
      const { projectId, modelSelection, runtimeMode, interactionMode } = bot;
      const message = {
        messageId,
        text: assignment.trim() ? assignment : (task?.title ?? `Run ${bot.name}`),
        attachments: [],
        ...(task ? { scheduledTaskId: task.id } : {}),
      };
      const actor = {
        createdBy: task?.createdBy ?? "user",
        creationSource: task?.creationSource ?? "web",
      } as const;
      const shell =
        !chat && threadId && bot.threadMode !== "new_thread"
          ? yield* threads.getThreadShell(threadId)
          : null;
      const reuse = threadId && shell?.projectId === projectId && !shell.deletedAt;
      const [prior] = yield* sql<{
        bot_id: string;
        thread_id: ThreadId;
        run_id: string;
      }>`SELECT bot_id,thread_id,run_id FROM ultra_bot_runs WHERE message_id=${messageId}`;
      if (prior && prior.bot_id !== id) return yield* error("Bot wake ownership changed.");
      if (prior?.run_id) return prior.thread_id;
      const target =
        prior?.thread_id ??
        (reuse
          ? threadId
          : ThreadId.make((chat ? "thread:bot-chat:" : "thread:") + (yield* random.uuidV4())));
      // Commit authority before dispatch. Until the receipt arrives, the message identifies
      // an accepted run even if dispatch or the final write fails.
      // Remember the owner even when the first message is a job. A question sent
      // afterwards must never inherit the job's execution permissions.
      yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source)
        VALUES(${target},${id},${sourceContext || null})
        ON CONFLICT(thread_id) DO UPDATE SET source=excluded.source
        WHERE ultra_bot_chats.bot_id=excluded.bot_id`;
      if (!chat && !prior) {
        const autoSettle = botAutoSettle(bot) ? 1 : 0;
        yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes,private_context,auto_settle)
          VALUES(${messageId},${id},${target},'',${assignment},${task?.title ?? null},${task?.id ?? null},${requestedAt},${bot.threadMode},${bot.limitMinutes},${formatBotWakeText(bot, sourceContext)},${autoSettle})`;
      }
      let runId: RunId;
      if (reuse && threadId === target) {
        if (shell.runtimeMode !== runtimeMode)
          yield* threads.dispatch({
            type: "thread.runtime-mode.set",
            threadId,
            commandId: CommandId.make(commandId + ":runtime"),
            runtimeMode,
          });
        if (shell.interactionMode !== interactionMode)
          yield* threads.dispatch({
            type: "thread.interaction-mode.set",
            threadId,
            commandId: CommandId.make(commandId + ":interaction"),
            interactionMode,
          });
        const sent = yield* threads.sendToThread({
          ...actor,
          ...message,
          projectId,
          threadId,
          commandId,
          mode: "queue",
          modelSelection,
          freshContext: bot.threadMode === "fresh_session",
        });
        runId = sent.run.id;
      } else {
        const result = yield* launch.launch({
          ...actor,
          commandId,
          projectId,
          threadId: target,
          title: "◇ " + bot.name,
          titleRenamed: true,
          modelSelection,
          runtimeMode,
          interactionMode,
          workspaceStrategy: { type: "root" },
          initialMessage: message,
        });
        if (result.threadId !== target) return yield* error("Bot launch changed thread.");
        if (chat) return target;
        const run = result.projection.runs.find((r) => r.userMessageId === messageId);
        if (!run) return yield* error("Bot launch returned no matching run.");
        runId = run.id;
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE ultra_bot_runs SET run_id=${runId} WHERE message_id=${messageId}`;
          if (bot.threadMode !== "new_thread")
            yield* sql`UPDATE ultra_bots SET thread_id=${target} WHERE id=${id}`;
        }),
      );
      yield* settleSupersededRuns(id, target).pipe(Effect.ignore);
      return target;
    },
    (work, id) => serialized(id, work),
    Effect.mapError(wrap),
  );

  const expire = Effect.fn("UltraBots.expire")(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const rows = yield* sql<{
      message_id: MessageId;
      thread_id: ThreadId;
      run_id: RunId;
      status: string;
      limit_minutes: number | null;
      timed_out: number;
      auto_settle: number;
    }>`
    SELECT b.message_id,b.thread_id,r.run_id,r.status,b.limit_minutes,b.timed_out,b.auto_settle FROM ultra_bot_runs b
    LEFT JOIN orchestration_v2_projection_messages m ON b.run_id='' AND m.message_id=b.message_id AND m.thread_id=b.thread_id
    JOIN orchestration_v2_projection_runs r ON r.run_id=COALESCE(NULLIF(b.run_id,''),m.run_id) AND r.thread_id=b.thread_id
    WHERE (b.limit_minutes IS NOT NULL AND b.timed_out=0) OR b.auto_settle=1`;
    for (const row of rows) {
      if (["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(row.status)) {
        if (row.status === "completed" && row.timed_out === 0 && row.auto_settle === 1) {
          const shell = yield* threads.getThreadShell(row.thread_id);
          if (
            shell &&
            shell.deletedAt === null &&
            shell.archivedAt === null &&
            shell.pinnedAt === null &&
            shell.settledOverride !== "settled" &&
            shell.activeRunId === null &&
            shell.latestRunId === row.run_id
          ) {
            yield* threads
              .dispatch({
                type: "thread.settle",
                commandId: CommandId.make("bot-auto-settle:" + row.run_id),
                threadId: row.thread_id,
              })
              .pipe(Effect.orElseSucceed(() => null));
          }
        }
        yield* sql`UPDATE ultra_bot_runs SET limit_minutes=NULL, auto_settle=0 WHERE message_id=${row.message_id}`;
        continue;
      }
      if (row.limit_minutes === null || row.timed_out !== 0) continue;
      const shell = yield* threads.getThreadShell(row.thread_id);
      if (!shell) continue;
      const {
        runs: [run],
      } = yield* threads.getThreadRecords(row.thread_id, ["runs"], { runIds: [row.run_id] });
      if (!run?.startedAt) continue;
      if (
        run.id !== row.run_id ||
        now - DateTime.toEpochMillis(run.startedAt) < row.limit_minutes * 60000
      )
        continue;
      const result = yield* threads
        .interruptThread({
          commandId: CommandId.make("bot-timeout:" + row.run_id),
          threadId: row.thread_id,
          projectId: shell.projectId,
          runId: row.run_id,
          reason: "Bot maximum run time exceeded.",
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result?.type === "interrupt_requested")
        yield* sql`UPDATE ultra_bot_runs SET timed_out=1, auto_settle=0 WHERE message_id=${row.message_id}`;
    }
  });

  const command = Effect.fn("UltraBots.command")(function* <E>(
    input: BotCommand,
    resume: (bot: UltraBot) => Effect.Effect<void, E>,
    options?: BotCommandOptions,
  ): Effect.fn.Return<BotResult, unknown> {
    if (input.type === "history") {
      const rows = yield* sql<Omit<BotRun, "timedOut"> & { timedOut: number }>`
       SELECT b.message_id AS messageId,b.thread_id AS threadId,COALESCE(NULLIF(b.run_id,''),m.run_id) AS runId,b.assignment,b.trigger_name AS triggerName,b.task_id AS taskId,b.requested_at AS requestedAt,b.mode,r.status,b.timed_out AS timedOut
       FROM ultra_bot_runs b
       LEFT JOIN orchestration_v2_projection_messages m ON b.run_id='' AND m.message_id=b.message_id AND m.thread_id=b.thread_id
       LEFT JOIN orchestration_v2_projection_runs r ON COALESCE(NULLIF(b.run_id,''),m.run_id)=r.run_id AND r.thread_id=b.thread_id
       WHERE b.bot_id=${input.id} AND (b.run_id<>'' OR m.run_id IS NOT NULL) ORDER BY b.requested_at DESC,b.rowid DESC LIMIT 50 OFFSET ${input.offset}`;
      return { runs: rows.map((row) => ({ ...row, timedOut: row.timedOut === 1 })) };
    }
    if (input.type === "run" || input.type === "message") {
      if (input.type === "message" && !input.text.trim()) {
        return yield* error("Enter a message or say “run now” to start this Bot.");
      }
      const key = yield* random.uuidV4();
      return {
        runs: [],
        threadId: yield* wake(
          input.id,
          CommandId.make("bot:" + key),
          MessageId.make("bot-message:" + key),
          input.type === "message" ? input.text : input.assignment,
          undefined,
          options?.grant,
          input.type === "message" ? input : undefined,
        ),
      };
    }
    yield* serialized(
      input.type === "save" ? input.bot.id : input.id,
      sql.withTransaction(
        Effect.gen(function* () {
          if (input.type === "delete") {
            if (options?.grant) {
              const { bot } = yield* load(input.id);
              yield* assertGrant(bot, options.grant);
            }
            yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE bot_id=${input.id})`;
            yield* sql`DELETE FROM scheduled_tasks WHERE bot_id=${input.id}`;
            yield* sql`DELETE FROM ultra_bots WHERE id=${input.id}`;
            return;
          }
          if (input.type === "setEnabled") {
            const { bot } = yield* load(input.id);
            if (options?.grant) yield* assertGrant(bot, options.grant);
            if (input.enabled) {
              if (bot.cloudMode !== undefined && !cloudConfigured)
                return yield* error("Cloud Bots are not configured on this host.");
              const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
              if (denial) return yield* error(denial);
            }
            const nextBot = { ...bot, enabled: input.enabled };
            const definition = yield* encodeBot(nextBot);
            if (!bot.enabled && input.enabled) yield* resume(nextBot);
            yield* sql`UPDATE ultra_bots SET definition=${definition} WHERE id=${input.id}`;
            return;
          }
          const bot = normalizeBot(input.bot);
          if (input.create) {
            if (options?.grant) yield* assertGrant(bot, options.grant, { checkTriggers: false });
            const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
            if (denial) return yield* error(denial);
            if (bot.cloudMode !== undefined) {
              if (!cloudConfigured)
                return yield* error("Cloud Bots are not configured on this host.");
              const cloudBotError = UltraBotCloud.validateCloudSyncBot({
                botId: bot.id,
                name: bot.name,
                cloudMode: bot.cloudMode,
              });
              if (cloudBotError !== null) return yield* error(cloudBotError);
            }
            if ((yield* sql`SELECT 1 FROM ultra_bots WHERE id=${bot.id} LIMIT 1`).length)
              return yield* error("Bot already exists.");
            if ((yield* sql`SELECT 1 FROM ultra_bot_runs WHERE bot_id=${bot.id} LIMIT 1`).length)
              return yield* error("Bot ID already used.");
            const definition = yield* encodeBot(bot);
            yield* sql`INSERT INTO ultra_bots(id,definition) VALUES(${bot.id},${definition})`;
          } else {
            const old = yield* load(bot.id);
            const effectiveBot = applyBotPatch(
              old.bot,
              bot,
              options?.patchFields,
              options?.grant?.preserveEnabled === true,
            );
            if (options?.grant) {
              yield* assertGrant(old.bot, options.grant);
              yield* assertGrant(effectiveBot, options.grant, { checkTriggers: false });
            }
            const denial = managedRuntimeModeDenial(policy.summary, effectiveBot.runtimeMode);
            if (denial) return yield* error(denial);
            if (
              effectiveBot.cloudMode !== undefined &&
              (effectiveBot.enabled || old.bot.cloudMode === undefined)
            ) {
              if (!cloudConfigured) {
                return yield* error("Cloud Bots are not configured on this host.");
              }
              const cloudBotError = UltraBotCloud.validateCloudSyncBot({
                botId: effectiveBot.id,
                name: effectiveBot.name,
                cloudMode: effectiveBot.cloudMode,
              });
              if (cloudBotError !== null) return yield* error(cloudBotError);
            }
            const definition = yield* encodeBot(effectiveBot);
            const encodedModel = yield* encodeModel(effectiveBot.modelSelection);
            const binding =
              effectiveBot.threadMode === "new_thread" ||
              effectiveBot.projectId !== old.bot.projectId
                ? null
                : old.threadId;
            if (!old.bot.enabled && effectiveBot.enabled) yield* resume(effectiveBot);
            yield* sql`UPDATE ultra_bots SET definition=${definition},thread_id=${binding} WHERE id=${effectiveBot.id}`;
            yield* sql`UPDATE scheduled_tasks SET project_id=${effectiveBot.projectId},model_selection_json=${encodedModel},runtime_mode=${effectiveBot.runtimeMode},interaction_mode=${effectiveBot.interactionMode} WHERE bot_id=${effectiveBot.id}`;
          }
        }),
      ),
    );
    return { runs: [] };
  }, Effect.mapError(wrap));
  return { command, load, list, authority, wake, expire, withBotLock };
});
