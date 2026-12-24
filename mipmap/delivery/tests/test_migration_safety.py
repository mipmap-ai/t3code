from pathlib import Path
import tempfile
import unittest

from mipmap.delivery import migration_safety as ms

REPO_ROOT = Path(__file__).resolve().parents[3]

HEADER = """import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
"""


def migration(*statements: str) -> str:
    return HEADER + "".join(f"  yield* sql`{statement}`;\n" for statement in statements) + "});\n"


class StatementTests(unittest.TestCase):
    def assert_additive(self, sql: str):
        self.assertIsNone(ms.classify_source(migration(sql)), sql)

    def assert_breaking(self, sql: str):
        self.assertIsNotNone(ms.classify_source(migration(sql)), sql)

    def test_strictly_additive_ddl(self):
        for sql in (
            "CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY)",
            "CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID",
            "\n    create table t (\n      id TEXT -- the key; stable\n    )\n  ",
            "CREATE INDEX IF NOT EXISTS t_n ON t(n)",
            "CREATE INDEX t_n ON t (n) WHERE n = 1",
            "ALTER TABLE t ADD COLUMN c TEXT",
            "ALTER TABLE t ADD c INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE t ADD COLUMN p TEXT REFERENCES parent(id) ON DELETE CASCADE",
        ):
            self.assert_additive(sql)

    def test_drops_rebuilds_and_data_changes_are_breaking(self):
        for sql in (
            "DROP TABLE t",
            "DROP INDEX IF EXISTS t_n",
            "ALTER TABLE t RENAME TO u",
            "ALTER TABLE t RENAME COLUMN a TO b",
            "ALTER TABLE t DROP COLUMN c",
            "ALTER TABLE t ADD COLUMN c TEXT NOT NULL",
            "CREATE TABLE t_new AS SELECT * FROM t",
            "CREATE TEMP TABLE t (id TEXT)",
            "CREATE UNIQUE INDEX t_k ON t(k)",
            "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN SELECT 1; END",
            "CREATE VIEW v AS SELECT * FROM t",
            "CREATE VIRTUAL TABLE f USING fts5(text)",
            "INSERT INTO t (id) VALUES ('x')",
            "UPDATE t SET n = 0",
            "DELETE FROM t",
            "PRAGMA foreign_keys = OFF",
        ):
            self.assert_breaking(sql)

    def test_one_breaking_statement_taints_the_migration(self):
        source = migration("CREATE TABLE t (id TEXT)", "DROP TABLE old")
        self.assertIn("DROP TABLE OLD", ms.classify_source(source))

    def test_semicolons_and_dashes_inside_strings_cannot_hide_statements(self):
        self.assert_breaking("CREATE TABLE t (a TEXT DEFAULT '--'); DROP TABLE u")
        self.assert_breaking("CREATE TABLE t (a TEXT DEFAULT ';'); DROP TABLE u")
        self.assert_additive("CREATE TABLE t (a TEXT DEFAULT ';--')")

    def test_unanalyzable_code_is_breaking(self):
        for source in (
            migration("CREATE TABLE ${name} (id TEXT)"),
            HEADER + "  for (const t of tables) yield* sql`CREATE INDEX i ON t(id)`;\n});\n",
            HEADER + "  yield* sql.unsafe(`CREATE TABLE t (id TEXT)`);\n});\n",
            'import { helper } from "../helper.ts";\n' + migration("CREATE TABLE t (id TEXT)"),
            HEADER + "});\n",
        ):
            reason = ms.classify_source(source)
            self.assertIsNotNone(reason, source)

    def test_comments_between_statements_are_allowed(self):
        source = HEADER.replace(
            "export default", "/**\n * Docs; with a semicolon.\n */\nexport default"
        ) + "  // why\n  yield* sql`CREATE TABLE t (id TEXT)`;\n});\n"
        self.assertIsNone(ms.classify_source(source))


class ManifestTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / ms.MIGRATIONS_INDEX.parent / "Migrations").mkdir(parents=True)

    def write(self, migrations: dict[int, str]):
        entries = []
        for number, source in migrations.items():
            name = f"M{number}"
            (self.root / ms.MIGRATIONS_INDEX.parent / f"Migrations/{number:03d}_{name}.ts").write_text(
                source
            )
            load = f'() => import("./Migrations/{number:03d}_{name}.ts")'
            # The formatter wraps entries over 100 columns, so the index holds both shapes.
            entries.append(
                f'  [{number}, "{name}", {load}],'
                if number % 2
                else f'  [\n    {number},\n    "{name}",\n    {load},\n  ],'
            )
        (self.root / ms.MIGRATIONS_INDEX).write_text(
            "const migrationEntries = [\n" + "\n".join(entries) + "\n] as const;\n"
        )

    def test_additive_head_after_breaking_history(self):
        self.write(
            {
                1: migration("CREATE TABLE a (id TEXT)"),
                2: migration("DROP TABLE a"),
                3: migration("CREATE TABLE b (id TEXT)"),
                4: migration("ALTER TABLE b ADD COLUMN c TEXT"),
            }
        )
        self.assertEqual(
            ms.release_metadata(self.root),
            {"databaseMigration": 4, "migrationSafety": "additive", "additiveFromMigration": 2},
        )

    def test_breaking_head(self):
        self.write({1: migration("CREATE TABLE a (id TEXT)"), 2: migration("UPDATE a SET id = 1")})
        self.assertEqual(
            ms.release_metadata(self.root),
            {"databaseMigration": 2, "migrationSafety": "breaking", "additiveFromMigration": 2},
        )

    def test_all_additive_history(self):
        self.write({1: migration("CREATE TABLE a (id TEXT)")})
        self.assertEqual(ms.release_metadata(self.root)["additiveFromMigration"], 0)

    def test_missing_files_fail_closed(self):
        self.write({1: migration("CREATE TABLE a (id TEXT)")})
        (self.root / ms.MIGRATIONS_INDEX.parent / "Migrations/001_M1.ts").unlink()
        metadata = ms.release_metadata(self.root)
        self.assertEqual(metadata["migrationSafety"], "breaking")
        self.assertIn("migrationSafetyError", metadata)

    def test_unreadable_entries_fail_closed(self):
        self.write({1: migration("CREATE TABLE a (id TEXT)")})
        index = self.root / ms.MIGRATIONS_INDEX
        index.write_text(index.read_text().replace("] as const", '  [2, "M2", Migration0002],\n] as const'))
        self.assertEqual(ms.release_metadata(self.root)["migrationSafety"], "breaking")

    def test_missing_index_fails_closed(self):
        self.assertEqual(ms.release_metadata(self.root)["migrationSafety"], "breaking")

    def test_out_of_order_ids_fail_closed(self):
        self.write({2: migration("CREATE TABLE a (id TEXT)"), 1: migration("CREATE TABLE b (id TEXT)")})
        self.assertEqual(ms.release_metadata(self.root)["migrationSafety"], "breaking")


class RepositoryTests(unittest.TestCase):
    def test_every_server_migration_is_classified_deterministically(self):
        first = ms.analyze(REPO_ROOT)
        self.assertEqual(first, ms.analyze(REPO_ROOT))
        self.assertGreater(first["databaseMigration"], 0)
        self.assertIn(first["migrationSafety"], ("additive", "breaking"))
        self.assertLessEqual(first["additiveFromMigration"], first["databaseMigration"])


if __name__ == "__main__":
    unittest.main()
