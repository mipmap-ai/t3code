import {
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";

const REMIND_AFTER_MS = 10 * 60_000;
/** Older waits stay quiet, so a server that was down for hours does not send a burst. */
const REMIND_UNTIL_MS = 60 * 60_000;

const Reminded = Schema.Struct({ id: Schema.String, askedAt: Schema.Number });
const reminded = Schema.fromJsonString(Schema.Array(Reminded));
const decode = Schema.decodeEffect(reminded);
const encode = Schema.encodeEffect(reminded);
const key = "ultra-waiting-reminders";

export interface WaitingRequest {
  readonly id: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly kind: OrchestrationV2RuntimeRequest["kind"];
  readonly resumable: boolean;
}

/** False once the thread is settled, or when the agent that delegated it answers its questions. */
export const waitsForUser = (
  thread: Partial<Pick<OrchestrationV2ThreadShell, "settledOverride" | "delegatedFrom">>,
  kind: WaitingRequest["kind"],
) =>
  thread.settledOverride !== "settled" && (thread.delegatedFrom == null || kind !== "user_input");

/**
 * Reminds the user once about each request that has waited 10 minutes. `prepare` returns the
 * alert to send, or null while the request should stay quiet.
 */
export const remindWaiting = Effect.fn("UltraWaitingReminders.remindWaiting")(function* <
  E,
  E2,
  R,
  R2,
>(
  sql: SqlClient.SqlClient,
  store: Pick<ServerSecretStore["Service"], "get" | "set">,
  prepare: (request: WaitingRequest) => Effect.Effect<Effect.Effect<unknown, E2, R2> | null, E, R>,
) {
  const now = yield* Clock.currentTimeMillis;
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const rows = yield* sql<{
    readonly id: string;
    readonly threadId: string;
    readonly kind: WaitingRequest["kind"];
    readonly createdAt: string;
    readonly capability: string | null;
  }>`
    SELECT runtime_request_id AS "id", thread_id AS "threadId", kind, created_at AS "createdAt",
      json_extract(payload_json, '$.responseCapability.type') AS "capability"
    FROM orchestration_v2_projection_runtime_requests
    WHERE status = 'pending'
      AND kind <> 'auth_refresh'
      AND created_at <= ${iso(now - REMIND_AFTER_MS)}
      AND created_at > ${iso(now - REMIND_UNTIL_MS)}
    ORDER BY created_at
  `;
  if (rows.length === 0) return;
  const bytes = yield* store.get(key);
  let entries: ReadonlyArray<typeof Reminded.Type> = Option.isSome(bytes)
    ? yield* decode(new TextDecoder().decode(bytes.value)).pipe(Effect.orElseSucceed(() => []))
    : [];
  for (const row of rows) {
    if (entries.some((entry) => entry.id === row.id)) continue;
    yield* Effect.gen(function* () {
      const send = yield* prepare({
        id: RuntimeRequestId.make(row.id),
        threadId: ThreadId.make(row.threadId),
        kind: row.kind,
        resumable: row.capability !== "not_resumable",
      });
      if (send === null) return;
      const next = [
        ...entries.filter((entry) => entry.askedAt > now - REMIND_UNTIL_MS),
        { id: row.id, askedAt: DateTime.toEpochMillis(DateTime.makeUnsafe(row.createdAt)) },
      ];
      // Saved before sending: a crash in between loses this reminder instead of repeating it.
      yield* store.set(key, new TextEncoder().encode(yield* encode(next)));
      entries = next;
      yield* send;
    }).pipe(Effect.catch(() => Effect.logWarning("Ultra waiting reminder not sent")));
  }
});
