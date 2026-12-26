import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";

const LIFETIME_MS = 72 * 60 * 60 * 1000;
const MAX_ENTRIES = 256;

export interface Dismissal {
  readonly threadId: ThreadId;
  readonly at: number;
  /** "seen" is a focused window showing the thread, which may have nobody in front of it. */
  readonly by: "seen" | "handled" | "settled" | "answered";
  readonly requestId?: string;
}

export function dismissal(event: OrchestrationV2DomainEvent): Dismissal | null {
  const base = { threadId: event.threadId, at: DateTime.toEpochMillis(event.occurredAt) };
  switch (event.type) {
    case "thread.visit-recorded":
      return { ...base, by: event.payload.opens ? "handled" : "seen" };
    case "thread.settled":
      return { ...base, by: "settled" };
    case "thread.archived":
    case "thread.deleted":
    case "thread.snoozed":
      return { ...base, by: "handled" };
    case "message.updated":
      // Later edits to an old prompt reuse its message, so go by when it was written.
      return event.payload.role === "user" && event.payload.createdBy === "user"
        ? { ...base, at: DateTime.toEpochMillis(event.payload.createdAt), by: "handled" }
        : null;
    case "runtime-request.updated":
      return event.payload.status === "pending"
        ? null
        : { ...base, by: "answered", requestId: event.payload.id };
    default:
      return null;
  }
}

const Alert = Schema.Struct({
  threadId: ThreadId,
  at: Schema.Number,
  attention: Schema.Boolean,
  /** The run whose Bot chose to send this message, which that run finishing must not cover up. */
  pinned: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
});
type Alert = typeof Alert.Type;
const alerts = Schema.fromJsonString(Schema.Array(Alert));
const decode = Schema.decodeEffect(alerts);
const encode = Schema.encodeEffect(alerts);
const key = "ultra-thread-alerts";

function dismisses(alert: Alert, event: Dismissal) {
  if (event.by === "answered") return alert.requestId === event.requestId;
  if (event.at < alert.at) return false;
  return event.by !== "seen" || !alert.attention;
}

/** Remembers which threads have an alert on a phone, so reads of any other thread send nothing. */
export const makeThreadAlerts = Effect.fnUntraced(function* (
  store: Pick<ServerSecretStore["Service"], "get" | "set">,
) {
  const lock = yield* Semaphore.make(1);
  const bytes = yield* store.get(key);
  let entries: ReadonlyArray<Alert> = Option.isSome(bytes)
    ? yield* decode(new TextDecoder().decode(bytes.value)).pipe(Effect.orElseSucceed(() => []))
    : [];
  // Memory leads: a failed write only costs clearing alerts from before a restart.
  const save = Effect.fnUntraced(
    function* (next: ReadonlyArray<Alert>) {
      entries = next;
      yield* store.set(key, new TextEncoder().encode(yield* encode(next)));
    },
    Effect.catch(() => Effect.logWarning("Ultra thread alerts not saved")),
  );

  /** True while a Bot's own message is unread, so its run's routine news must not replace it. */
  const covered = (threadId: ThreadId, runId: string) =>
    entries.some((entry) => entry.threadId === threadId && entry.pinned === runId);
  /** False when the alert must not be sent. */
  const shown = (alert: Alert, runId: string) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        if (!alert.attention && !alert.pinned && covered(alert.threadId, runId))
          return Effect.succeed(false);
        const previous = entries.find((entry) => entry.threadId === alert.threadId);
        if (previous && previous.at > alert.at) return Effect.succeed(true);
        return save(
          [
            ...entries.filter(
              (entry) => entry.threadId !== alert.threadId && alert.at - entry.at < LIFETIME_MS,
            ),
            alert,
          ].slice(-MAX_ENTRIES),
        ).pipe(Effect.as(true));
      }),
    );
  const dismiss = (event: Dismissal) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        const alert = entries.find((entry) => entry.threadId === event.threadId);
        if (!alert || !dismisses(alert, event)) return Effect.succeed(false);
        return save(entries.filter((entry) => entry !== alert)).pipe(Effect.as(true));
      }),
    );
  return { shown, covered, dismiss };
});

/** Whether the user already dealt with a result before its alert could be sent. */
export function alreadyHandled(
  thread: Partial<Pick<OrchestrationV2ThreadShell, "lastVisitedAt" | "opens">>,
  at: number,
  attention: boolean,
) {
  if ((thread.opens?.openedAt ?? -Infinity) >= at) return true;
  return (
    !attention && thread.lastVisitedAt != null && DateTime.toEpochMillis(thread.lastVisitedAt) >= at
  );
}

/**
 * Whether the server settled this thread, on its agent's request or automatically. Its result is
 * still news, unlike one the user settled. Only the command id records who asked.
 */
export const settledItself = Effect.fn("UltraPush.settledItself")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const rows = yield* sql<{ readonly commandId: string | null }>`
      SELECT command_id AS "commandId"
      FROM orchestration_v2_events
      WHERE thread_id = ${threadId} AND event_type = 'thread.settled'
      ORDER BY sequence DESC
      LIMIT 1
    `;
    return rows[0]?.commandId?.startsWith("server:") === true;
  },
  // Unknown keeps the alert.
  Effect.orElseSucceed(() => true),
);

/**
 * True for a turn that answers another agent's message into an existing thread. The first run is
 * a launch made on the user's behalf, and server or provider wakes continue the user's own work.
 */
export const isAgentFollowUp = Effect.fn("UltraPush.isAgentFollowUp")(function* (
  sql: SqlClient.SqlClient,
  runId: RunId,
) {
  const rows = yield* sql<{ readonly found: number }>`
    SELECT 1 AS found
    FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_messages m
      ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
    WHERE r.run_id = ${runId}
      AND r.ordinal > 1
      AND json_extract(m.payload_json, '$.createdBy') = 'agent'
      AND json_extract(m.payload_json, '$.creationSource') = 'mcp'
      AND json_extract(m.payload_json, '$.senderThreadId') IS NOT NULL
      AND json_extract(m.payload_json, '$.senderThreadId') <> r.thread_id
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages own
        WHERE own.thread_id = r.thread_id
          AND own.run_id = r.run_id
          AND own.role = 'user'
          AND json_extract(own.payload_json, '$.createdBy') = 'user'
      )
  `;
  return rows.length > 0;
});
