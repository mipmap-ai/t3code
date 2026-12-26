import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_TURN_BOOKMARKS_PER_THREAD,
  MAX_TURN_BOOKMARK_TEXT_LENGTH,
  type TurnBookmarkRecord,
  type TurnBookmarksClearThreadInput,
  TurnBookmarksError,
  type TurnBookmarksRemoveInput,
  type TurnBookmarksSnapshot,
  type TurnBookmarksSubscribeInput,
  type TurnBookmarksUpsertInput,
} from "@t3tools/contracts/turnBookmarks";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

interface TurnBookmarkSqlRow {
  readonly message_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly user_prompt: string | null;
  readonly assistant_preview: string | null;
}

interface TurnBookmarkRevisionSqlRow {
  readonly revision: number;
}

function sanitizeStoredText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= MAX_TURN_BOOKMARK_TEXT_LENGTH) return trimmed;
  const cut = splitsSurrogatePair(trimmed, MAX_TURN_BOOKMARK_TEXT_LENGTH)
    ? MAX_TURN_BOOKMARK_TEXT_LENGTH - 1
    : MAX_TURN_BOOKMARK_TEXT_LENGTH;
  return trimmed.slice(0, cut).trimEnd();
}

function rowToRecord(row: TurnBookmarkSqlRow): TurnBookmarkRecord {
  return {
    messageId: MessageId.make(row.message_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    userPrompt: row.user_prompt,
    assistantPreview: row.assistant_preview,
  };
}

function toTurnBookmarksError(message: string) {
  return (cause: unknown): TurnBookmarksError => new TurnBookmarksError({ message, cause });
}

export interface TurnBookmarksService {
  readonly list: (threadId: ThreadId) => Effect.Effect<TurnBookmarksSnapshot, TurnBookmarksError>;
  readonly subscribe: (
    input: TurnBookmarksSubscribeInput,
  ) => Stream.Stream<TurnBookmarksSnapshot, TurnBookmarksError>;
  readonly upsert: (
    input: TurnBookmarksUpsertInput,
  ) => Effect.Effect<TurnBookmarksSnapshot, TurnBookmarksError>;
  readonly remove: (
    input: TurnBookmarksRemoveInput,
  ) => Effect.Effect<TurnBookmarksSnapshot, TurnBookmarksError>;
  readonly clearThread: (
    input: TurnBookmarksClearThreadInput,
  ) => Effect.Effect<TurnBookmarksSnapshot, TurnBookmarksError>;
}

export class TurnBookmarks extends Context.Service<TurnBookmarks, TurnBookmarksService>()(
  "t3/turnBookmarks/TurnBookmarks",
) {}

const fallbackTurnBookmarksService: TurnBookmarksService = {
  list: (threadId) => Effect.succeed({ threadId, revision: 0, bookmarks: [] }),
  subscribe: ({ threadId }) => Stream.make({ threadId, revision: 0, bookmarks: [] }),
  upsert: ({ threadId, bookmarks }) => Effect.succeed({ threadId, revision: 1, bookmarks }),
  remove: ({ threadId }) => Effect.succeed({ threadId, revision: 1, bookmarks: [] }),
  clearThread: ({ threadId }) => Effect.succeed({ threadId, revision: 1, bookmarks: [] }),
};

export const serviceOrFallback: Effect.Effect<TurnBookmarksService> = Effect.serviceOption(
  TurnBookmarks,
).pipe(
  Effect.map((option) =>
    Option.match(option, {
      onNone: () => fallbackTurnBookmarksService,
      onSome: (service) => service,
    }),
  ),
);

export const make: Effect.Effect<TurnBookmarksService, never, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadLocks = yield* KeyedLock.make<ThreadId>();
    const changesPubSub = yield* PubSub.unbounded<TurnBookmarksSnapshot>();

    yield* sql`
      CREATE TABLE IF NOT EXISTS turn_bookmarks (
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        user_prompt TEXT,
        assistant_preview TEXT,
        PRIMARY KEY (thread_id, message_id)
      )
    `.pipe(Effect.orDie);

    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_turn_bookmarks_thread_created
      ON turn_bookmarks (thread_id, created_at ASC)
    `.pipe(Effect.orDie);

    yield* sql`
      CREATE TABLE IF NOT EXISTS turn_bookmark_revisions (
        thread_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      )
    `.pipe(Effect.orDie);

    const bumpThreadRevision = (threadId: ThreadId) =>
      sql`
        INSERT INTO turn_bookmark_revisions (thread_id, revision)
        VALUES (${threadId}, 1)
        ON CONFLICT (thread_id) DO UPDATE SET
          revision = turn_bookmark_revisions.revision + 1
      `;

    const readThreadSnapshot = Effect.fn("TurnBookmarks.readThreadSnapshot")(
      function* (threadId: ThreadId) {
        const revisionRows = yield* sql<TurnBookmarkRevisionSqlRow>`
          SELECT revision
          FROM turn_bookmark_revisions
          WHERE thread_id = ${threadId}
        `.pipe(NodeSqliteClient.readOnly);
        const rows = yield* sql<TurnBookmarkSqlRow>`
          SELECT
            message_id,
            created_at,
            updated_at,
            user_prompt,
            assistant_preview
          FROM turn_bookmarks
          WHERE thread_id = ${threadId}
          ORDER BY created_at ASC, rowid ASC
          LIMIT ${MAX_TURN_BOOKMARKS_PER_THREAD}
        `.pipe(NodeSqliteClient.readOnly);
        const rawRevision = revisionRows[0]?.revision ?? 0;
        const revision = Number.isInteger(rawRevision) && rawRevision >= 0 ? rawRevision : 0;
        return {
          threadId,
          revision,
          bookmarks: rows.map(rowToRecord),
        } satisfies TurnBookmarksSnapshot;
      },
      Effect.mapError(toTurnBookmarksError("Could not read thread turn bookmarks.")),
    );

    const list: TurnBookmarksService["list"] = Effect.fn("TurnBookmarks.list")(
      function* (threadId) {
        return yield* threadLocks.withLock(threadId, readThreadSnapshot(threadId));
      },
    );

    const subscribe: TurnBookmarksService["subscribe"] = ({ threadId }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { subscription, initial } = yield* threadLocks.withLock(
            threadId,
            Effect.gen(function* () {
              const sub = yield* PubSub.subscribe(changesPubSub);
              const snap = yield* readThreadSnapshot(threadId);
              return { subscription: sub, initial: snap };
            }),
          );
          return Stream.concat(
            Stream.make(initial),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter(
                (snapshot) =>
                  snapshot.threadId === threadId && snapshot.revision > initial.revision,
              ),
            ),
          );
        }),
      );

    const upsert: TurnBookmarksService["upsert"] = Effect.fn("TurnBookmarks.upsert")(
      function* (input) {
        return yield* threadLocks.withLock(
          input.threadId,
          Effect.gen(function* () {
            if (input.bookmarks.length === 0) {
              return yield* readThreadSnapshot(input.threadId);
            }
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  for (const bookmark of input.bookmarks) {
                    const userPrompt = sanitizeStoredText(bookmark.userPrompt);
                    const assistantPreview = sanitizeStoredText(bookmark.assistantPreview);
                    if (input.preserveExisting === true) {
                      yield* sql`
                      INSERT INTO turn_bookmarks (
                        thread_id,
                        message_id,
                        created_at,
                        updated_at,
                        user_prompt,
                        assistant_preview
                      )
                      VALUES (
                        ${input.threadId},
                        ${bookmark.messageId},
                        ${bookmark.createdAt},
                        ${bookmark.updatedAt},
                        ${userPrompt},
                        ${assistantPreview}
                      )
                      ON CONFLICT (thread_id, message_id) DO NOTHING
                    `;
                    } else {
                      yield* sql`
                      INSERT INTO turn_bookmarks (
                        thread_id,
                        message_id,
                        created_at,
                        updated_at,
                        user_prompt,
                        assistant_preview
                      )
                      VALUES (
                        ${input.threadId},
                        ${bookmark.messageId},
                        ${bookmark.createdAt},
                        ${bookmark.updatedAt},
                        ${userPrompt},
                        ${assistantPreview}
                      )
                      ON CONFLICT (thread_id, message_id) DO UPDATE SET
                        updated_at = excluded.updated_at,
                        user_prompt = excluded.user_prompt,
                        assistant_preview = excluded.assistant_preview
                    `;
                    }
                  }
                  yield* sql`
                  DELETE FROM turn_bookmarks
                  WHERE thread_id = ${input.threadId}
                    AND rowid NOT IN (
                      SELECT rowid
                      FROM turn_bookmarks
                      WHERE thread_id = ${input.threadId}
                      ORDER BY created_at DESC, rowid DESC
                      LIMIT ${MAX_TURN_BOOKMARKS_PER_THREAD}
                    )
                `;
                  yield* bumpThreadRevision(input.threadId);
                }),
              )
              .pipe(Effect.mapError(toTurnBookmarksError("Could not save thread turn bookmarks.")));
            const snapshot = yield* readThreadSnapshot(input.threadId);
            yield* PubSub.publish(changesPubSub, snapshot);
            return snapshot;
          }),
        );
      },
    );

    const remove: TurnBookmarksService["remove"] = Effect.fn("TurnBookmarks.remove")(
      function* (input) {
        return yield* threadLocks.withLock(
          input.threadId,
          Effect.gen(function* () {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                  DELETE FROM turn_bookmarks
                  WHERE thread_id = ${input.threadId}
                    AND message_id = ${input.messageId}
                `;
                  yield* bumpThreadRevision(input.threadId);
                }),
              )
              .pipe(
                Effect.mapError(toTurnBookmarksError("Could not remove thread turn bookmark.")),
              );
            const snapshot = yield* readThreadSnapshot(input.threadId);
            yield* PubSub.publish(changesPubSub, snapshot);
            return snapshot;
          }),
        );
      },
    );

    const clearThread: TurnBookmarksService["clearThread"] = Effect.fn("TurnBookmarks.clearThread")(
      function* (input) {
        return yield* threadLocks.withLock(
          input.threadId,
          Effect.gen(function* () {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                  DELETE FROM turn_bookmarks
                  WHERE thread_id = ${input.threadId}
                `;
                  yield* bumpThreadRevision(input.threadId);
                }),
              )
              .pipe(
                Effect.mapError(toTurnBookmarksError("Could not clear thread turn bookmarks.")),
              );
            const snapshot = yield* readThreadSnapshot(input.threadId);
            yield* PubSub.publish(changesPubSub, snapshot);
            return snapshot;
          }),
        );
      },
    );

    return TurnBookmarks.of({
      list,
      subscribe,
      upsert,
      remove,
      clearThread,
    });
  },
);

export const layer = Layer.effect(TurnBookmarks, make);
