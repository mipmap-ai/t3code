import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const updatedAt = "2026-12-17T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("138_UltraBotSearchProfiles", (it) => {
  it.effect("creates ultra_bot_search_profiles and cleans up on bot deletion (FK on & off)", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 137 });

      const before = yield* sql`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'ultra_bot_search_profiles'
        `;
      assert.deepStrictEqual(before, []);

      yield* runMigrations({ toMigrationInclusive: 138 });

      const after = yield* sql`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'ultra_bot_search_profiles'
        `;
      assert.strictEqual(after.length, 1);

      // Insert two bots and cached profiles.
      yield* sql`INSERT INTO ultra_bots (id, definition) VALUES ('bot-a', '{"id":"bot-a"}')`;
      yield* sql`INSERT INTO ultra_bots (id, definition) VALUES ('bot-b', '{"id":"bot-b"}')`;
      yield* sql`
          INSERT INTO ultra_bot_search_profiles (bot_id, job_fingerprint, summary, updated_at)
          VALUES
            ('bot-a', 'fp-a', 'Monitors CI builds and release health.', ${updatedAt}),
            ('bot-b', 'fp-b', 'Triages inbound customer bug reports.', ${updatedAt})
        `;

      // Updating ultra_bots must NOT delete the cached profile row.
      yield* sql`UPDATE ultra_bots SET definition = '{"id":"bot-a","name":"Updated"}' WHERE id = 'bot-a'`;
      const afterUpdate = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM ultra_bot_search_profiles ORDER BY bot_id
        `;
      assert.deepStrictEqual(
        afterUpdate.map((row) => row.bot_id),
        ["bot-a", "bot-b"],
      );

      // With foreign_keys OFF, the AFTER DELETE trigger still cleans up the profile.
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`DELETE FROM ultra_bots WHERE id = 'bot-a'`;
      const afterDeleteFkOff = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM ultra_bot_search_profiles ORDER BY bot_id
        `;
      assert.deepStrictEqual(
        afterDeleteFkOff.map((row) => row.bot_id),
        ["bot-b"],
      );

      // With foreign_keys ON, cascade + trigger cleans up the profile.
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`DELETE FROM ultra_bots WHERE id = 'bot-b'`;
      const afterDeleteFkOn = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM ultra_bot_search_profiles ORDER BY bot_id
        `;
      assert.deepStrictEqual(afterDeleteFkOn, []);
    }),
  );
});
