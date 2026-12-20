import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("143_UltraBotFieldLinks", (it) => {
  it.effect("keeps existing Bots and revisions, and drops links with their Bot", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 142 });
      yield* sql`INSERT INTO ultra_bots (id, definition) VALUES ('a', '{"name":"A"}'), ('b', '{"name":"B"}')`;
      yield* sql`UPDATE ultra_bots SET definition = '{"name":"A2"}' WHERE id = 'a'`;

      yield* runMigrations({ toMigrationInclusive: 143 });

      assert.deepStrictEqual(
        yield* sql`SELECT bot_id, revision FROM ultra_bot_identities ORDER BY bot_id`,
        [
          { bot_id: "a", revision: 2 },
          { bot_id: "b", revision: 1 },
        ],
      );
      yield* sql`INSERT INTO ultra_bot_field_links (bot_id, field, link_group_id)
        VALUES ('a', 'name', 'g1'), ('b', 'name', 'g1')`;
      yield* sql`DELETE FROM ultra_bots WHERE id = 'a'`;
      assert.deepStrictEqual(yield* sql`SELECT bot_id FROM ultra_bot_field_links`, [
        { bot_id: "b" },
      ]);
    }),
  );
});
