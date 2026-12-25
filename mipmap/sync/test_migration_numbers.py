"""Merges disposable Ultra and upstream histories whose migration ids collide."""

from __future__ import annotations

import contextlib
import io
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from mipmap.delivery.errors import DeliveryError
from mipmap.sync.migration_numbers import FILES, REGISTRY, align, main, problems

USER = "apps/server/src/user.test.ts"
SHARED = ["One", "Two"]


def registry(names: list[str], long: str = "2") -> str:
    entries = "".join(
        f'  [{n}, "{name}", () => import("./Migrations/{n:03d}_{name}.ts")],\n'
        for n, name in enumerate(names, 1)
    )
    return (
        f"const migrationEntries = [\n{entries}] as const;\n\n"
        f"const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([\n  {long},\n]);\n"
    )


def files(names: list[str], **options) -> dict[str, str]:
    return {REGISTRY: registry(names, **options)} | {
        f"{FILES}{n:03d}_{name}.ts": f"// {name}\n" for n, name in enumerate(names, 1)
    }


class MigrationNumbersTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / "ultra"
        self.root.mkdir()
        self.git("init", "-q", "-b", "upstream")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.com")
        self.commit(files(SHARED))
        self.git("switch", "-q", "-c", "ultra")
        self.shipped = self.commit(files([*SHARED, "UltraA", "UltraB"]))
        self.git("switch", "-q", "upstream")
        self.first = self.commit(files([*SHARED, "Three", "Four"]))

    def git(self, *args: str) -> str:
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")} | {
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        result = subprocess.run(
            ["git", *args], check=False, cwd=self.root, env=env, capture_output=True, text=True
        )
        if result.returncode:
            self.fail(f"git {args}: {result.stderr or result.stdout}")
        return result.stdout.strip()

    def commit(self, contents: dict[str, str]) -> str:
        for name, content in contents.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git("add", "-A")
        self.git("commit", "-qm", "change")
        return self.git("rev-parse", "HEAD")

    def merge(self, ours: str, theirs: str, shipped: str) -> str:
        """Commits the aligned merge, which must be clean, and checks it out."""
        sides = align(self.root, ours, theirs, shipped)
        tree = self.git("merge-tree", "--write-tree", f"--merge-base={sides.base}", sides.ours, sides.theirs)
        merged = self.git("commit-tree", tree, "-p", ours, "-p", theirs, "-m", "merge")
        self.git("switch", "-q", "--detach", merged)
        self.assertEqual(problems(self.root, shipped), [])
        return merged

    def names(self, commit: str) -> list[str]:
        """Names in id order, for a list that must start at 1 and have no gap."""
        rows = re.findall(r'\[(\d+), "(\w+)"', self.git("show", f"{commit}:{REGISTRY}"))
        self.assertEqual([int(number) for number, _ in rows], list(range(1, len(rows) + 1)))
        return [name for _, name in rows]

    def test_incoming_migrations_follow_shipped_ones_and_later_merges_keep_them(self):
        merged = self.merge(self.shipped, self.first, self.shipped)
        self.assertEqual(self.names(merged), [*SHARED, "UltraA", "UltraB", "Three", "Four"])

        self.git("switch", "-q", "upstream")
        second = self.commit(files([*SHARED, "Three", "Four", "Five"]))
        merged = self.merge(merged, second, self.shipped)
        self.assertEqual(self.names(merged), [*SHARED, "UltraA", "UltraB", "Three", "Four", "Five"])

    def test_newly_shipped_migration_keeps_its_id_and_moves_unshipped_ones_up(self):
        branch = self.merge(self.shipped, self.first, self.shipped)
        self.git("switch", "-q", "ultra")
        newer = self.commit(files([*SHARED, "UltraA", "UltraB", "UltraC"]))
        merged = self.merge(branch, newer, newer)
        self.assertEqual(self.names(merged), [*SHARED, "UltraA", "UltraB", "UltraC", "Three", "Four"])

    def test_references_move_once_and_only_for_the_named_migration(self):
        # Three moves 3 -> 5 while Five moves 5 -> 7, so replacing one after the other would chain.
        self.git("switch", "-q", "upstream")
        text = (
            'import Three from "./persistence/Migrations/003_Three.ts";\n'
            "// 005_Five follows 003_Three. 003_Other is not a migration. Migration 3's index.\n"
            "run({ toMigrationInclusive: 3 }); run({ toMigrationInclusive: 5 });\n"
            "sql`DELETE FROM m WHERE migration_id >= 5 OR migration_id = 2`;\n"
            'const rows = [[3, "Three"], [5, "Five"], [3, "Other"]];\n'
        )
        extra = "export const LATEST_MIGRATION_ID = 3;\nconst slow = pending.some(([id]) => id === 3 || id === 5);\n"
        names = [*SHARED, "Three", "Four", "Five"]
        contents = files(names, long="2, 3, 5")
        contents[REGISTRY] += extra
        contents[f"{FILES}003_Three.test.ts"] = "run({ toMigrationInclusive: 2 });\n"
        theirs = self.commit({**contents, USER: text, "docs/notes.md": "003_Three, migration 3\n"})

        merged = self.merge(self.shipped, theirs, self.shipped)
        self.assertEqual(
            self.git("show", f"{merged}:{USER}") + "\n",
            'import Three from "./persistence/Migrations/005_Three.ts";\n'
            "// 007_Five follows 005_Three. 003_Other is not a migration. Migration 5's index.\n"
            "run({ toMigrationInclusive: 5 }); run({ toMigrationInclusive: 7 });\n"
            "sql`DELETE FROM m WHERE migration_id >= 7 OR migration_id = 2`;\n"
            'const rows = [[5, "Three"], [7, "Five"], [3, "Other"]];\n',
        )
        self.assertEqual(self.git("show", f"{merged}:docs/notes.md"), "005_Three, migration 3")
        self.assertEqual(
            self.git("show", f"{merged}:{FILES}005_Three.test.ts"), "run({ toMigrationInclusive: 2 });"
        )
        registry_text = self.git("show", f"{merged}:{REGISTRY}")
        self.assertIn("new Set([\n  2, 5, 7,\n])", registry_text)
        self.assertIn("LATEST_MIGRATION_ID = 5;", registry_text)
        self.assertIn("id === 5 || id === 7", registry_text)

    def test_alignment_is_repeatable_and_leaves_the_checkout_alone(self):
        (self.root / USER).write_text("unsaved\n")
        before = self.git("status", "--porcelain"), self.git("write-tree"), self.git("show-ref", "--head")
        sides = align(self.root, "ultra", "upstream", "ultra")
        self.assertNotEqual(sides.theirs, self.first)
        self.assertEqual(align(self.root, "ultra", "upstream", "ultra"), sides)
        after = self.git("status", "--porcelain"), self.git("write-tree"), self.git("show-ref", "--head")
        self.assertEqual(after, before)

        base = self.git("merge-base", "ultra", "upstream")
        unchanged = align(self.root, "ultra", base, "ultra")
        self.assertEqual(unchanged.ours, self.shipped)

    def test_shipped_migrations_cannot_be_moved_or_renamed(self):
        for names in ([*SHARED, "UltraB", "UltraA"], [*SHARED, "UltraA", "Renamed"]):
            with self.subTest(names=names):
                self.git("switch", "-q", "--detach", "ultra")
                self.git("rm", "-qr", FILES)
                changed = self.commit(files(names))
                with self.assertRaisesRegex(DeliveryError, "shipped"):
                    align(self.root, changed, self.first, self.shipped)
                self.assertTrue(any("has shipped" in line for line in problems(self.root, self.shipped)))

    def test_command_renumbers_the_branch_once(self):
        origin = self.root.parent / "origin.git"
        self.git("init", "-q", "--bare", str(origin))
        self.git("remote", "add", "origin", str(origin))
        self.git("switch", "-q", "-c", "work", "ultra")
        mine = files([*SHARED, "UltraA", "UltraB", "Mine"])
        self.commit({**mine, USER: 'import "./persistence/Migrations/005_Mine.ts";\n'})
        self.git("switch", "-q", "ultra")
        self.commit(files([*SHARED, "UltraA", "UltraB", "UltraC"]))
        self.git("push", "-q", "origin", "ultra")
        self.git("switch", "-q", "work")

        def run(*args: str) -> tuple[int, str]:
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                code = main(self.root, list(args))
            return code, printed.getvalue()

        self.assertEqual(run("--check")[0], 1)
        code, printed = run()
        self.assertEqual(code, 0)
        self.assertIn("5 -> 6 Mine", printed)
        self.assertEqual((self.root / USER).read_text(), 'import "./persistence/Migrations/006_Mine.ts";\n')
        self.assertFalse((self.root / f"{FILES}005_Mine.ts").exists())
        self.assertEqual(self.git("diff", "--name-only"), "")
        with self.assertRaisesRegex(DeliveryError, "Commit your changes"):
            run()
        self.git("commit", "-qm", "renumber")
        self.assertIn("Nothing to renumber", run()[1])
        self.assertEqual(self.git("status", "--porcelain"), "")

        self.merge("work", "ultra", "ultra")
        self.assertEqual(run("--check")[0], 0)

    def test_check_names_what_is_wrong_with_the_staged_files(self):
        self.git("switch", "-q", "ultra")
        names = [*SHARED, "UltraA", "UltraB", "Mine"]
        for change, expected in (
            ({REGISTRY: registry(names)}, "has no file"),
            ({f"{FILES}009_Mine.test.ts": "\n"}, "does not belong"),
            ({REGISTRY: registry(names).replace("] as", "<<<<<<< ours\n] as")}, "conflict markers"),
            ({REGISTRY: registry(names).replace('[5, "Mine"', '[8, "Mine"')}, "should be 5"),
        ):
            with self.subTest(expected=expected):
                for name, content in change.items():
                    (self.root / name).write_text(content)
                self.git("add", "-A")
                self.assertIn(expected, "\n".join(problems(self.root, "ultra")))
                self.git("reset", "-q", "--hard")


if __name__ == "__main__":
    unittest.main()
