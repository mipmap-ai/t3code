import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "142_UltraBotIdentityTelemetry",
  (it) => {
    it.effect("backfills identities for existing Bots and keeps every run row", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 141 });
        yield* sql`INSERT INTO ultra_bots (id, definition) VALUES ('mirror', '{"name":"Scout"}'), ('other', '{"name":"Scout"}')`;
        yield* sql`INSERT INTO ultra_bot_runs (message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
        VALUES ('m1', 'mirror', 't1', 'r1', 'a', '2026-12-01T00:00:00.000Z', 'new_thread'),
               ('m2', 'deleted-bot', 't2', 'r2', 'a', '2026-12-02T00:00:00.000Z', 'new_thread')`;

        yield* runMigrations({ toMigrationInclusive: 142 });

        const identities =
          yield* sql`SELECT bot_id, logical_bot_id, revision FROM ultra_bot_identities ORDER BY bot_id`;
        // Same-name Bots with different ids stay distinct identities.
        assert.deepStrictEqual(identities, [
          { bot_id: "mirror", logical_bot_id: "mirror", revision: 1 },
          { bot_id: "other", logical_bot_id: "other", revision: 1 },
        ]);
        const runs =
          yield* sql`SELECT message_id, terminal_recorded_at FROM ultra_bot_runs ORDER BY message_id`;
        assert.deepStrictEqual(runs, [
          { message_id: "m1", terminal_recorded_at: null },
          { message_id: "m2", terminal_recorded_at: null },
        ]);

        // Writes from any code path revise identity, even with foreign keys off.
        yield* sql`PRAGMA foreign_keys = OFF`;
        yield* sql`UPDATE ultra_bots SET definition = '{"name":"Scout renamed"}' WHERE id = 'mirror'`;
        yield* sql`UPDATE ultra_bots SET definition = '{"name":"Scout renamed"}' WHERE id = 'mirror'`;
        yield* sql`UPDATE ultra_bots SET thread_id = 't1' WHERE id = 'mirror'`;
        yield* sql`DELETE FROM ultra_bots WHERE id = 'other'`;
        yield* sql`INSERT INTO ultra_bots (id, definition) VALUES ('other', '{"name":"Scout"}')`;
        yield* sql`PRAGMA foreign_keys = ON`;
        const revised =
          yield* sql`SELECT bot_id, logical_bot_id, revision FROM ultra_bot_identities ORDER BY bot_id`;
        assert.deepStrictEqual(revised, [
          { bot_id: "mirror", logical_bot_id: "mirror", revision: 2 },
          { bot_id: "other", logical_bot_id: "other", revision: 2 },
        ]);
      }),
    );
  },
);
