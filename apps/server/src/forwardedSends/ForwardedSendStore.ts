// Ultra: sends an outside client asked for above its access, held for the review Bot and the user.
import {
  type ForwardedSendsSettings,
  type MessageId,
  ProjectId,
  type ProviderInteractionMode,
  type ServerSettingsError,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import type { McpTurnEndApproval } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerSettings from "../serverSettings.ts";

/**
 * `reviewing`: the Bot has it. `waiting`: the user has it. `sending`: approved, one delivery in
 * progress. The rest are final. Only a move out of an expected status counts, so one decision wins.
 */
export type ForwardedSendStatus =
  | "reviewing"
  | "waiting"
  | "sending"
  | "sent"
  | "denied"
  | "expired";

export interface ForwardedSend {
  readonly id: string;
  readonly clientSessionId: string;
  readonly clientLabel: string;
  readonly clientRequestId: string | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** Delivered exactly as held. */
  readonly message: string;
  readonly mode: "auto" | "queue" | "steer" | "restart";
  readonly freshContext: boolean;
  /** The target's modes when it was asked for; a target raised since then is refused. */
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly status: ForwardedSendStatus;
  /** Why Auto refused it. For the user only, never the client. */
  readonly reason: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

interface ForwardedSendRow {
  readonly id: string;
  readonly client_session_id: string;
  readonly client_label: string;
  readonly client_request_id: string | null;
  readonly thread_id: string;
  readonly project_id: string;
  readonly message: string;
  readonly mode: ForwardedSend["mode"];
  readonly fresh_context: number;
  readonly runtime_mode: RuntimeMode;
  readonly interaction_mode: ProviderInteractionMode;
  readonly status: ForwardedSendStatus;
  readonly reason: string | null;
  readonly created_at_ms: number;
  readonly expires_at_ms: number;
}

const rowToSend = (row: ForwardedSendRow): ForwardedSend => ({
  id: row.id,
  clientSessionId: row.client_session_id,
  clientLabel: row.client_label,
  clientRequestId: row.client_request_id,
  threadId: ThreadId.make(row.thread_id),
  projectId: ProjectId.make(row.project_id),
  message: row.message,
  mode: row.mode,
  freshContext: row.fresh_context === 1,
  runtimeMode: row.runtime_mode,
  interactionMode: row.interaction_mode,
  status: row.status,
  reason: row.reason,
  createdAtMs: row.created_at_ms,
  expiresAtMs: row.expires_at_ms,
});

const RUN_KEY_PREFIX = "forwarded-send:";
/** The Bot run's key, which makes its message id name the request it reviews. */
export const forwardedSendRunKey = (id: string) => `${RUN_KEY_PREFIX}${id}`;
const REVIEW_MESSAGE_PREFIX = `bot-message:${RUN_KEY_PREFIX}`;
export const forwardedSendIdOfMessage = (messageId: MessageId | string): string | undefined =>
  messageId.startsWith(REVIEW_MESSAGE_PREFIX)
    ? messageId.slice(REVIEW_MESSAGE_PREFIX.length)
    : undefined;

/** The review Bot and every thread a review ran in, none of which other agents may see. */
export interface HiddenReviewBot {
  /** Undefined while the feature is off; earlier reviews stay hidden. */
  readonly botId: string | undefined;
  readonly threadIds: ReadonlySet<string>;
}

export class ForwardedSendStore extends Context.Service<
  ForwardedSendStore,
  {
    /** Undefined while the feature is off, which it is until settings.json names a Bot. */
    readonly settings: Effect.Effect<ForwardedSendsSettings | undefined, ServerSettingsError>;
    readonly hidden: Effect.Effect<HiddenReviewBot, ServerSettingsError | SqlError.SqlError>;
    readonly get: (id: string) => Effect.Effect<ForwardedSend | undefined, SqlError.SqlError>;
    readonly listOpen: Effect.Effect<ReadonlyArray<ForwardedSend>, SqlError.SqlError>;
    readonly findByClientRequest: (
      clientSessionId: string,
      clientRequestId: string,
    ) => Effect.Effect<ForwardedSend | undefined, SqlError.SqlError>;
    readonly add: (send: ForwardedSend) => Effect.Effect<void, SqlError.SqlError>;
    /** True when this call made the move. */
    readonly move: (
      id: string,
      from: ReadonlyArray<ForwardedSendStatus>,
      to: ForwardedSendStatus,
      reason?: string,
    ) => Effect.Effect<boolean, SqlError.SqlError>;
    /** Whether the Bot run that reviews a request is over. */
    readonly reviewEnded: (id: string) => Effect.Effect<boolean, SqlError.SqlError>;
    readonly wasDelivered: (messageId: MessageId) => Effect.Effect<boolean, SqlError.SqlError>;
    /**
     * What the Bot's provider session does when a review turn ends undecided. Delivery sits above
     * provider sessions, so `ForwardedSends` sets this once it is built.
     */
    readonly turnEndApproval: Ref.Ref<McpTurnEndApproval | undefined>;
  }
>()("t3/forwardedSends/ForwardedSendStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const settings = serverSettings.getSettings.pipe(Effect.map((value) => value.forwardedSends));
  const first = (rows: ReadonlyArray<ForwardedSendRow>) =>
    rows[0] === undefined ? undefined : rowToSend(rows[0]);

  return ForwardedSendStore.of({
    settings,
    hidden: Effect.gen(function* () {
      const botId = (yield* settings)?.botId;
      // A Bot's chats lose their owner when it is deleted; its runs keep naming what they reviewed.
      const rows = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM ultra_bot_chats WHERE bot_id = ${botId ?? null}
        UNION
        SELECT thread_id FROM ultra_bot_runs
        WHERE message_id >= ${REVIEW_MESSAGE_PREFIX} AND message_id < ${`${REVIEW_MESSAGE_PREFIX}~`}
      `;
      return {
        botId,
        threadIds: new Set(rows.map((row) => row.thread_id)),
      };
    }).pipe(Effect.withSpan("ForwardedSendStore.hidden")),
    get: Effect.fn("ForwardedSendStore.get")(function* (id) {
      return first(
        yield* sql<ForwardedSendRow>`SELECT * FROM ultra_forwarded_sends WHERE id = ${id}`,
      );
    }),
    listOpen: sql<ForwardedSendRow>`
      SELECT * FROM ultra_forwarded_sends WHERE status IN ('reviewing', 'waiting', 'sending')
      ORDER BY created_at_ms, id
    `.pipe(
      Effect.map((rows) => rows.map(rowToSend)),
      Effect.withSpan("ForwardedSendStore.listOpen"),
    ),
    findByClientRequest: Effect.fn("ForwardedSendStore.findByClientRequest")(
      function* (clientSessionId, clientRequestId) {
        return first(
          yield* sql<ForwardedSendRow>`
            SELECT * FROM ultra_forwarded_sends
            WHERE client_session_id = ${clientSessionId} AND client_request_id = ${clientRequestId}
          `,
        );
      },
    ),
    add: Effect.fn("ForwardedSendStore.add")(function* (send) {
      yield* sql`
        INSERT INTO ultra_forwarded_sends (
          id, client_session_id, client_label, client_request_id, thread_id, project_id, message,
          mode, fresh_context, runtime_mode, interaction_mode, status, reason, created_at_ms,
          expires_at_ms
        ) VALUES (
          ${send.id}, ${send.clientSessionId}, ${send.clientLabel}, ${send.clientRequestId},
          ${send.threadId}, ${send.projectId}, ${send.message}, ${send.mode},
          ${send.freshContext ? 1 : 0}, ${send.runtimeMode}, ${send.interactionMode},
          ${send.status}, ${send.reason}, ${send.createdAtMs}, ${send.expiresAtMs}
        )
      `;
    }),
    move: Effect.fn("ForwardedSendStore.move")(function* (id, from, to, reason) {
      const rows = yield* sql`
        UPDATE ultra_forwarded_sends
        SET status = ${to}, reason = COALESCE(${reason ?? null}, reason)
        WHERE id = ${id} AND ${sql.in("status", from)}
        RETURNING id
      `;
      return rows.length > 0;
    }),
    reviewEnded: Effect.fn("ForwardedSendStore.reviewEnded")(function* (id) {
      const messageId = `${REVIEW_MESSAGE_PREFIX}${id}`;
      const rows = yield* sql`
        SELECT 1 FROM ultra_bot_runs b
        LEFT JOIN orchestration_v2_projection_messages m
          ON b.run_id = '' AND m.message_id = b.message_id AND m.thread_id = b.thread_id
        JOIN orchestration_v2_projection_runs r
          ON r.run_id = COALESCE(NULLIF(b.run_id, ''), m.run_id) AND r.thread_id = b.thread_id
        WHERE b.message_id = ${messageId}
          AND r.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
        LIMIT 1
      `;
      return rows.length > 0;
    }),
    wasDelivered: Effect.fn("ForwardedSendStore.wasDelivered")(function* (messageId) {
      const rows = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id = ${messageId} LIMIT 1
      `;
      return rows.length > 0;
    }),
    turnEndApproval: yield* Ref.make<McpTurnEndApproval | undefined>(undefined),
  });
});

export const layer = Layer.effect(ForwardedSendStore, make);
