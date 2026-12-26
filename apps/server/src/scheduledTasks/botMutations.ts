import {
  BOT_MUTATION_VERSION,
  BotMutationApplied,
  BotMutationConflict,
  BotMutationRejected,
  type BotMutationRejection,
  type BotMutationStep,
  type BotMutationTarget,
} from "@t3tools/contracts/botFleet";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { BotCallerGrant } from "./UltraBots.ts";

const RECEIPT_RETENTION_DAYS = 30;
const RECEIPT_PRUNE_LIMIT = 100;

const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(BotMutationApplied));
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(BotMutationApplied));

export interface BotMutationRequest<S extends BotMutationStep = BotMutationStep> {
  readonly operationId: string;
  /** Digest of the client's request without secret values; a retry must repeat it exactly. */
  readonly requestDigest: string;
  readonly step: S;
  readonly grant?: BotCallerGrant;
}

export const stepBotId = (step: BotMutationStep) =>
  step.type === "createBot" ? step.bot.id : step.botId;

export const mutationBase = (request: BotMutationRequest) => ({
  version: BOT_MUTATION_VERSION,
  operationId: request.operationId,
  step: request.step.type,
  botId: stepBotId(request.step),
  ...("triggerId" in request.step ? { triggerId: request.step.triggerId } : {}),
});

/** Ends a step without writing; raised inside the transaction so nothing it wrote is kept. */
export class BotMutationStop extends Schema.TaggedError<BotMutationStop>()("BotMutationStop", {
  result: Schema.Union([BotMutationConflict, BotMutationRejected]),
}) {
  static rejected(
    request: BotMutationRequest,
    reason: BotMutationRejection,
    message: string,
    target?: BotMutationTarget,
  ) {
    return new BotMutationStop({
      result: {
        status: "rejected",
        ...mutationBase(request),
        reason,
        message,
        ...(target === undefined ? {} : { target }),
      },
    });
  }

  static conflict(
    request: BotMutationRequest,
    target: BotMutationTarget,
    expectedRevision: number | null,
    currentRevision: number,
  ) {
    return new BotMutationStop({
      result: {
        status: "conflict",
        ...mutationBase(request),
        target,
        expectedRevision,
        currentRevision,
      },
    });
  }
}

export const isBotMutationStop = Schema.is(BotMutationStop);

/** Checks and receipt that run inside a trigger write's transaction, under the caller's Bot lock. */
export interface TriggerWriteGuard {
  readonly beforeWrite: Effect.Effect<void, TriggerWriteGuardError>;
  readonly afterWrite: Effect.Effect<void, TriggerWriteGuardError>;
}
type TriggerWriteGuardError = BotMutationStop | SqlError.SqlError | Schema.SchemaError;

/** The stored result of this operation id, marked as a replay. Run inside the write transaction. */
export const findMutationReceipt = Effect.fnUntraced(function* (request: BotMutationRequest) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ request_digest: string; result_json: string }>`
    SELECT request_digest, result_json FROM ultra_bot_mutation_receipts
    WHERE operation_id = ${request.operationId}`;
  if (row === undefined) return undefined;
  if (row.request_digest !== request.requestDigest)
    return yield* BotMutationStop.rejected(
      request,
      "operation_reused",
      "This operation id was already used for a different change.",
    );
  return { ...(yield* decodeReceipt(row.result_json)), replayed: true };
});

/** Records an applied step in the transaction that wrote it, and prunes old receipts. */
export const recordMutationReceipt = Effect.fnUntraced(function* (
  request: BotMutationRequest,
  revisions: { readonly botRevision?: number; readonly triggerRevision?: number },
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const result: BotMutationApplied = {
    status: "applied",
    ...mutationBase(request),
    ...revisions,
    appliedAt: DateTime.formatIso(now),
    replayed: false,
  };
  yield* sql`INSERT INTO ultra_bot_mutation_receipts
    (operation_id, request_digest, result_json, applied_at)
    VALUES (${request.operationId}, ${request.requestDigest},
      ${yield* encodeReceipt(result)}, ${result.appliedAt})`;
  const cutoff = DateTime.formatIso(DateTime.subtract(now, { days: RECEIPT_RETENTION_DAYS }));
  yield* sql`DELETE FROM ultra_bot_mutation_receipts WHERE operation_id IN (
    SELECT operation_id FROM ultra_bot_mutation_receipts WHERE applied_at < ${cutoff}
    LIMIT ${RECEIPT_PRUNE_LIMIT})`;
  return result;
});

export const readBotRevision = Effect.fnUntraced(function* (botId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ revision: number | null }>`
    SELECT i.revision FROM ultra_bots b LEFT JOIN ultra_bot_identities i ON i.bot_id = b.id
    WHERE b.id = ${botId}`;
  return row === undefined ? undefined : (row.revision ?? 1);
});
