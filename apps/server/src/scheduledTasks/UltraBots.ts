import {
  CommandId,
  MessageId,
  ScheduledTaskError,
  UltraBot,
  type BotCommand,
  type BotResult,
  type BotRun,
  type ScheduledTask,
  type ThreadId,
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

const error = (message: string) => new ScheduledTaskError({ message });
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(UltraBot));
const isTaskError = Schema.is(ScheduledTaskError);
const encodeBot = Schema.encodeEffect(Schema.fromJsonString(UltraBot));
const encodeModel = Schema.encodeEffect(Schema.fromJsonString(UltraBot.fields.modelSelection));
const wrap = (cause: unknown) =>
  isTaskError(cause)
    ? cause
    : new ScheduledTaskError({ message: "Could not process Bot request.", cause });

export const makeBots = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const policy = yield* ManagedPolicy;
  const locks = yield* RcMap.make({ lookup: (_id: string) => Semaphore.make(1) });
  const serialized = <A, E>(id: string, work: Effect.Effect<A, E>) =>
    RcMap.get(locks, id).pipe(
      Effect.flatMap((lock) => lock.withPermits(1)(work)),
      Effect.scoped,
    );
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
    const [row] = yield* sql<{
      bot_id: string;
    }>`SELECT bot_id FROM ultra_bot_runs WHERE thread_id=${threadId} ORDER BY requested_at DESC LIMIT 1`;
    if (!row) return undefined;
    const { bot } = yield* load(row.bot_id);
    if (
      bot.scheduling === "disabled" ||
      (bot.scheduling === "self" &&
        task &&
        (task.creatorBotId !== bot.id || task.botId !== bot.id || task.schedule.type === "webhook"))
    )
      return yield* error("Bot scheduling permission denied.");
    return bot;
  }, Effect.mapError(wrap));

  const wake = Effect.fn("UltraBots.wake")(
    function* (
      id: string,
      commandId: CommandId,
      messageId: MessageId,
      assignment: string,
      task?: ScheduledTask,
    ) {
      const { bot, threadId } = yield* load(id);
      if (task) {
        const [current] =
          yield* sql`SELECT 1 FROM scheduled_tasks WHERE task_id=${task.id} AND bot_id=${id} AND created_at=${task.createdAt}`;
        if (!current) return yield* error("Bot trigger no longer exists.");
      }
      if (task && !bot.enabled) return yield* error("Bot is paused.");
      const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
      if (denial) return yield* error(denial);
      const requestedAt = DateTime.formatIso(yield* DateTime.now);
      const text = [bot.instructions, assignment.trim()].filter(Boolean).join("\n\n");
      const { projectId, modelSelection, runtimeMode, interactionMode } = bot;
      const message = {
        messageId,
        text,
        attachments: [],
        ...(task ? { scheduledTaskId: task.id } : {}),
      };
      const actor = {
        createdBy: task?.createdBy ?? "user",
        creationSource: task?.creationSource ?? "web",
      } as const;
      const shell =
        threadId && bot.threadMode !== "new_thread"
          ? yield* threads.getThreadShell(threadId)
          : null;
      let target: ThreadId;
      let runId: RunId;
      if (threadId && shell?.projectId === projectId && !shell.deletedAt) {
        target = threadId;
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
          title: "◇ " + bot.name,
          titleRenamed: true,
          modelSelection,
          runtimeMode,
          interactionMode,
          workspaceStrategy: { type: "root" },
          initialMessage: message,
        });
        target = result.threadId;
        const run = result.projection.runs.find((r) => r.userMessageId === messageId);
        if (!run) return yield* error("Bot launch returned no matching run.");
        runId = run.id;
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
     VALUES(${messageId},${id},${target},${runId},${assignment},${task?.title ?? null},${task?.id ?? null},${requestedAt},${bot.threadMode},${bot.limitMinutes})`;
          if (bot.threadMode !== "new_thread")
            yield* sql`UPDATE ultra_bots SET thread_id=${target} WHERE id=${id}`;
        }),
      );
      return target;
    },
    (work, id) => serialized(id, work),
    Effect.mapError(wrap),
  );

  const expire = Effect.fn("UltraBots.expire")(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const rows = yield* sql<{
      thread_id: ThreadId;
      run_id: RunId;
      status: string | null;
      limit_minutes: number;
    }>`
    SELECT b.thread_id,b.run_id,r.status,b.limit_minutes FROM ultra_bot_runs b LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=b.run_id
    WHERE b.limit_minutes IS NOT NULL AND b.timed_out=0`;
    for (const row of rows) {
      if (
        !row.status ||
        ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(row.status)
      ) {
        yield* sql`UPDATE ultra_bot_runs SET limit_minutes=NULL WHERE run_id=${row.run_id}`;
        continue;
      }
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
        yield* sql`UPDATE ultra_bot_runs SET timed_out=1 WHERE run_id=${row.run_id}`;
    }
  });

  const command = Effect.fn("UltraBots.command")(function* (
    input: BotCommand,
  ): Effect.fn.Return<BotResult, unknown> {
    if (input.type === "history") {
      const rows = yield* sql<Omit<BotRun, "timedOut"> & { timedOut: number }>`
       SELECT b.message_id AS messageId,b.thread_id AS threadId,b.run_id AS runId,b.assignment,b.trigger_name AS triggerName,b.task_id AS taskId,b.requested_at AS requestedAt,b.mode,r.status,b.timed_out AS timedOut
       FROM ultra_bot_runs b LEFT JOIN orchestration_v2_projection_runs r ON b.run_id=r.run_id
       WHERE b.bot_id=${input.id} ORDER BY b.requested_at DESC,b.rowid DESC LIMIT 50 OFFSET ${input.offset}`;
      return { runs: rows.map((row) => ({ ...row, timedOut: row.timedOut === 1 })) };
    }
    if (input.type === "run") {
      const key = yield* random.uuidV4();
      return {
        runs: [],
        threadId: yield* wake(
          input.id,
          CommandId.make("bot:" + key),
          MessageId.make("bot-message:" + key),
          input.assignment,
        ),
      };
    }
    yield* serialized(
      input.type === "save" ? input.bot.id : input.id,
      sql.withTransaction(
        Effect.gen(function* () {
          if (input.type === "delete") {
            yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE bot_id=${input.id})`;
            yield* sql`DELETE FROM scheduled_tasks WHERE bot_id=${input.id}`;
            yield* sql`DELETE FROM ultra_bots WHERE id=${input.id}`;
            return;
          }
          if (input.type === "setEnabled") {
            const { bot } = yield* load(input.id);
            const definition = yield* encodeBot({ ...bot, enabled: input.enabled });
            yield* sql`UPDATE ultra_bots SET definition=${definition} WHERE id=${input.id}`;
            return;
          }
          const { bot } = input;
          const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
          if (denial) return yield* error(denial);
          const definition = yield* encodeBot(bot);
          if (input.create) {
            if ((yield* sql`SELECT 1 FROM ultra_bot_runs WHERE bot_id=${bot.id} LIMIT 1`).length)
              return yield* error("Bot ID already used.");
            yield* sql`INSERT INTO ultra_bots(id,definition) VALUES(${bot.id},${definition})`;
          } else {
            const old = yield* load(bot.id);
            const binding =
              bot.threadMode === "new_thread" || bot.projectId !== old.bot.projectId
                ? null
                : old.threadId;
            yield* sql`UPDATE ultra_bots SET definition=${definition},thread_id=${binding} WHERE id=${bot.id}`;
            yield* sql`UPDATE scheduled_tasks SET project_id=${bot.projectId},model_selection_json=${yield* encodeModel(bot.modelSelection)},runtime_mode=${bot.runtimeMode},interaction_mode=${bot.interactionMode} WHERE bot_id=${bot.id}`;
          }
        }),
      ),
    );
    return { runs: [] };
  }, Effect.mapError(wrap));
  return { command, load, list, authority, wake, expire };
});
