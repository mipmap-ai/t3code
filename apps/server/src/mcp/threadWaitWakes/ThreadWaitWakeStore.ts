import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** A thread that ended its turn to be woken once when a run it waited for ends. */
export interface ThreadWaitWake {
  readonly id: string;
  readonly callerThreadId: ThreadId;
  readonly callerProviderInstanceId: ProviderInstanceId;
  /** Null for a thread in this environment. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly untilDelegatedWorkSettled: boolean;
  readonly untilOutput: boolean;
  readonly createdAtMs: number;
}

interface ThreadWaitWakeRow {
  readonly id: string;
  readonly caller_thread_id: string;
  readonly caller_provider_instance_id: string;
  readonly environment_id: string | null;
  readonly thread_id: string;
  readonly run_id: string;
  readonly until_delegated_work_settled: number;
  readonly until_output: number;
  readonly created_at_ms: number;
}

const rowToWake = (row: ThreadWaitWakeRow): ThreadWaitWake => ({
  id: row.id,
  callerThreadId: ThreadId.make(row.caller_thread_id),
  callerProviderInstanceId: ProviderInstanceId.make(row.caller_provider_instance_id),
  environmentId: row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
  threadId: ThreadId.make(row.thread_id),
  runId: RunId.make(row.run_id),
  untilDelegatedWorkSettled: row.until_delegated_work_settled === 1,
  untilOutput: row.until_output === 1,
  createdAtMs: row.created_at_ms,
});

/** The open wakes, kept across restarts. */
export class ThreadWaitWakeStore extends Context.Service<
  ThreadWaitWakeStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<ThreadWaitWake>, SqlError.SqlError>;
    readonly listForCaller: (
      callerThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadWaitWake>, SqlError.SqlError>;
    readonly add: (wake: ThreadWaitWake) => Effect.Effect<void, SqlError.SqlError>;
    readonly remove: (id: string) => Effect.Effect<void, SqlError.SqlError>;
    /** A Bot run that ends with its turn: its answer goes to the thread that called it, or it settles. */
    readonly isReportingBotRun: (threadId: ThreadId) => Effect.Effect<boolean, SqlError.SqlError>;
  }
>()("t3/mcp/threadWaitWakes/ThreadWaitWakeStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_wait_wakes (
      id TEXT PRIMARY KEY,
      caller_thread_id TEXT NOT NULL,
      caller_provider_instance_id TEXT NOT NULL,
      environment_id TEXT,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      until_delegated_work_settled INTEGER NOT NULL,
      until_output INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_wait_wakes_caller
    ON thread_wait_wakes (caller_thread_id)
  `.pipe(Effect.orDie);

  return ThreadWaitWakeStore.of({
    list: sql<ThreadWaitWakeRow>`SELECT * FROM thread_wait_wakes ORDER BY created_at_ms, id`.pipe(
      Effect.map((rows) => rows.map(rowToWake)),
      Effect.withSpan("ThreadWaitWakeStore.list"),
    ),
    listForCaller: Effect.fn("ThreadWaitWakeStore.listForCaller")(function* (callerThreadId) {
      const rows = yield* sql<ThreadWaitWakeRow>`
        SELECT * FROM thread_wait_wakes
        WHERE caller_thread_id = ${callerThreadId}
        ORDER BY created_at_ms, id
      `;
      return rows.map(rowToWake);
    }),
    add: Effect.fn("ThreadWaitWakeStore.add")(function* (wake) {
      yield* sql`
        INSERT INTO thread_wait_wakes (
          id, caller_thread_id, caller_provider_instance_id, environment_id, thread_id, run_id,
          until_delegated_work_settled, until_output, created_at_ms
        ) VALUES (
          ${wake.id}, ${wake.callerThreadId}, ${wake.callerProviderInstanceId},
          ${wake.environmentId}, ${wake.threadId}, ${wake.runId},
          ${wake.untilDelegatedWorkSettled ? 1 : 0}, ${wake.untilOutput ? 1 : 0},
          ${wake.createdAtMs}
        )
      `;
    }),
    remove: Effect.fn("ThreadWaitWakeStore.remove")(function* (id) {
      yield* sql`DELETE FROM thread_wait_wakes WHERE id = ${id}`;
    }),
    isReportingBotRun: Effect.fn("ThreadWaitWakeStore.isReportingBotRun")(function* (threadId) {
      const rows = yield* sql`
        SELECT 1 FROM ultra_bot_runs
        WHERE thread_id = ${threadId} AND (invoker_status = 'pending' OR auto_settle = 1)
        LIMIT 1
      `;
      return rows.length > 0;
    }),
  });
});

export const layer = Layer.effect(ThreadWaitWakeStore, make);
