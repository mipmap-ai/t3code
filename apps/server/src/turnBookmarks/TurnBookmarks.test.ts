import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TurnBookmarksSnapshot } from "@t3tools/contracts/turnBookmarks";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as TurnBookmarks from "./TurnBookmarks.ts";

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const MSG_1 = MessageId.make("msg-1");
const MSG_2 = MessageId.make("msg-2");

const makeTestLayer = (dbPath: string) =>
  TurnBookmarks.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename: dbPath })));

it.layer(NodeServices.layer)("TurnBookmarks", (it) => {
  it.effect("persists bookmarks in SQLite across restarts and honors preserveExisting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-bookmarks-test-" });
      const dbPath = `${tempDir}/statev2.sqlite`;

      const initialSnapshot = yield* Effect.gen(function* () {
        const service = yield* TurnBookmarks.TurnBookmarks;
        return yield* service.upsert({
          threadId: THREAD_A,
          bookmarks: [
            {
              messageId: MSG_1,
              createdAt: "2026-12-10T10:00:00.000Z",
              updatedAt: "2026-12-10T10:01:00.000Z",
              userPrompt: "  First prompt  ",
              assistantPreview: "  First answer  ",
            },
          ],
        });
      }).pipe(Effect.provide(makeTestLayer(dbPath)));

      expect(initialSnapshot).toEqual({
        threadId: THREAD_A,
        revision: 1,
        bookmarks: [
          {
            messageId: MSG_1,
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:01:00.000Z",
            userPrompt: "First prompt",
            assistantPreview: "First answer",
          },
        ],
      });

      const afterRestartRead = yield* Effect.gen(function* () {
        const service = yield* TurnBookmarks.TurnBookmarks;
        return yield* service.list(THREAD_A);
      }).pipe(Effect.provide(makeTestLayer(dbPath)));

      expect(afterRestartRead.revision).toEqual(1);

      const afterRestartAndMigration = yield* Effect.gen(function* () {
        const service = yield* TurnBookmarks.TurnBookmarks;
        return yield* service.upsert({
          threadId: THREAD_A,
          preserveExisting: true,
          bookmarks: [
            {
              messageId: MSG_1,
              createdAt: "2026-12-10T09:00:00.000Z",
              updatedAt: "2026-12-10T09:00:00.000Z",
              userPrompt: "Stale local v1 prompt",
              assistantPreview: "Stale local v1 preview",
            },
            {
              messageId: MSG_2,
              createdAt: "2026-12-10T10:05:00.000Z",
              updatedAt: "2026-12-10T10:06:00.000Z",
              userPrompt: "Migrated second prompt",
              assistantPreview: "Migrated second answer",
            },
          ],
        });
      }).pipe(Effect.provide(makeTestLayer(dbPath)));

      expect(afterRestartAndMigration).toEqual({
        threadId: THREAD_A,
        revision: 2,
        bookmarks: [
          {
            messageId: MSG_1,
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:01:00.000Z",
            userPrompt: "First prompt",
            assistantPreview: "First answer",
          },
          {
            messageId: MSG_2,
            createdAt: "2026-12-10T10:05:00.000Z",
            updatedAt: "2026-12-10T10:06:00.000Z",
            userPrompt: "Migrated second prompt",
            assistantPreview: "Migrated second answer",
          },
        ],
      });
    }),
  );

  it.effect("streams monotonic per-thread updates across subscribed clients", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-bookmarks-stream-" });
      const dbPath = `${tempDir}/statev2.sqlite`;

      yield* Effect.gen(function* () {
        const service = yield* TurnBookmarks.TurnBookmarks;
        const received = yield* Ref.make<ReadonlyArray<TurnBookmarksSnapshot>>([]);
        const initialReady = yield* Deferred.make<void>();
        const allReady = yield* Deferred.make<void>();

        yield* service.subscribe({ threadId: THREAD_A }).pipe(
          Stream.runForEach((snapshot) =>
            Effect.gen(function* () {
              const next = yield* Ref.updateAndGet(received, (items) => [...items, snapshot]);
              if (next.length === 1) {
                yield* Deferred.succeed(initialReady, undefined);
              }
              if (next.length === 4) {
                yield* Deferred.succeed(allReady, undefined);
              }
            }),
          ),
          Effect.forkScoped,
        );

        yield* Deferred.await(initialReady);

        // Mutations on another thread must not emit on THREAD_A's subscriber.
        yield* service.upsert({
          threadId: THREAD_B,
          bookmarks: [
            {
              messageId: MSG_2,
              createdAt: "2026-12-10T10:00:00.000Z",
              updatedAt: "2026-12-10T10:00:00.000Z",
              userPrompt: "Other thread",
              assistantPreview: "Other thread answer",
            },
          ],
        });

        yield* service.upsert({
          threadId: THREAD_A,
          bookmarks: [
            {
              messageId: MSG_1,
              createdAt: "2026-12-10T10:01:00.000Z",
              updatedAt: "2026-12-10T10:02:00.000Z",
              userPrompt: "Mini prompt",
              assistantPreview: "Bookmarked on Mini, visible on Air",
            },
            {
              messageId: MSG_2,
              createdAt: "2026-12-10T10:03:00.000Z",
              updatedAt: "2026-12-10T10:04:00.000Z",
              userPrompt: "Second prompt",
              assistantPreview: "Second answer",
            },
          ],
        });

        yield* service.remove({ threadId: THREAD_A, messageId: MSG_1 });
        yield* service.clearThread({ threadId: THREAD_A });

        yield* Deferred.await(allReady);
        const snapshots = yield* Ref.get(received);
        expect(
          snapshots.map((item) => ({
            revision: item.revision,
            ids: item.bookmarks.map((b) => b.messageId),
          })),
        ).toEqual([
          { revision: 0, ids: [] },
          { revision: 1, ids: [MSG_1, MSG_2] },
          { revision: 2, ids: [MSG_2] },
          { revision: 3, ids: [] },
        ]);
      }).pipe(Effect.provide(makeTestLayer(dbPath)));
    }),
  );
});
