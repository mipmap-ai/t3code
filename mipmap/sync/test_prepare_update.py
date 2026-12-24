"""Runs the real ./ultra launcher against disposable Ultra and upstream repositories."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2]
UPSTREAM = "https://github.com/pingdotgg/t3code.git"
BRANCH = "sync/next"
LINES = [f"line {n}\n" for n in range(20)]


def edited(**changes: str) -> str:
    return "".join(changes.get(f"l{n}", line) for n, line in enumerate(LINES))


class PrepareUpdateTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.addCleanup(os.umask, os.umask(0o022))
        self.tmp = Path(temporary.name).resolve()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")} | {
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        self.upstream = self.tmp / "upstream"
        self.init(self.upstream)
        self.base = self.commit(
            self.upstream,
            {"apps/web/src/both.ts": edited(), "apps/server/src/clash.ts": edited(), "package.json": "{}\n"},
        )
        self.git(self.upstream, "tag", "v1.0.0")

        self.origin = self.tmp / "origin.git"
        self.ultra = self.tmp / "ultra"
        self.git(self.tmp, "clone", "-q", "--no-tags", str(self.upstream), str(self.ultra))
        self.configure(self.ultra)
        self.git(self.ultra, "switch", "-q", "-c", "ultra")
        for name in ("ultra", "mipmap/sync/prepare_update.py"):
            (self.ultra / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(SOURCE / name, self.ultra / name)
        shutil.copytree(
            SOURCE / "mipmap/delivery",
            self.ultra / "mipmap/delivery",
            ignore=shutil.ignore_patterns("tests", "__pycache__"),
        )
        self.features = json.dumps({"bases": {"upstream": {"version": "1.0.0", "commit": self.base}}}) + "\n"
        self.start = self.commit(
            self.ultra,
            {
                "mipmap/features.json": self.features,
                "mipmap/dev/ownership-map.json": json.dumps(
                    {"features": {"panes": {"ownedPaths": ["apps/web/src/both.ts"]}}}
                ),
                "apps/web/src/both.ts": edited(l1="ultra\n"),
                "apps/server/src/clash.ts": edited(l1="ultra\n"),
                ".gitignore": "local.txt\n",
            },
        )
        self.git(self.tmp, "init", "-q", "--bare", str(self.origin))
        self.git(self.ultra, "remote", "set-url", "origin", str(self.origin))
        self.git(self.ultra, "push", "-q", "origin", "ultra")
        # Every command below uses the canonical URL. There is no upstream remote.
        self.git(self.ultra, "config", f"url.{self.upstream}.insteadOf", UPSTREAM)
        self.git(self.ultra, "switch", "-q", "-c", BRANCH)

    def git(self, repo: Path, *args: str, check: bool = True) -> str:
        result = subprocess.run(
            ["git", *args], check=False, cwd=repo, env=self.env, capture_output=True, text=True
        )
        if check and result.returncode:
            self.fail(f"git {args}: {result.stderr}")
        return result.stdout.strip()

    def configure(self, repo: Path) -> None:
        self.git(repo, "config", "user.name", "Test")
        self.git(repo, "config", "user.email", "test@example.com")

    def init(self, repo: Path) -> None:
        self.git(self.tmp, "init", "-q", "-b", "main", str(repo))
        self.configure(repo)

    def commit(self, repo: Path, files: dict[str, str]) -> str:
        for name, text in files.items():
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            (repo / name).write_text(text)
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-q", "-m", "change")
        return self.git(repo, "rev-parse", "HEAD")

    def release(self, version: str, files: dict[str, str], *, annotated: bool = True) -> str:
        commit = self.commit(self.upstream, files)
        self.git(self.upstream, "tag", *(("-a", "-m", version) if annotated else ()), f"v{version}")
        return commit

    def clean_release(self, version: str = "1.1.0", **options) -> str:
        return self.release(version, {"apps/web/src/both.ts": edited(l18="upstream\n")}, **options)

    def conflicting_release(self, version: str = "1.1.0") -> str:
        return self.release(
            version,
            {
                "apps/web/src/both.ts": edited(l18="upstream\n"),
                "apps/server/src/clash.ts": edited(l1="upstream\n"),
            },
        )

    def updates(self, *args: str, code: int = 0) -> str:
        # Run from an unrelated directory: only the launcher's own checkout may change.
        result = subprocess.run(
            [sys.executable, "-B", str(self.ultra / "ultra"), "updates", *args],
            check=False,
            cwd=self.tmp,
            env=self.env,
            capture_output=True,
            text=True,
        )
        text = result.stdout + result.stderr
        self.assertEqual(result.returncode, code, text)
        self.assertNotIn("Traceback", text)
        return text

    def prepare(self, *args: str, code: int = 0) -> str:
        return self.updates("--prepare", BRANCH, *args, code=code)

    def head(self) -> str:
        return self.git(self.ultra, "rev-parse", "HEAD")

    def refuse(self, expected: str, *args: str, branch: str = BRANCH) -> None:
        """The command stops with this message and leaves the checkout exactly as it was."""

        def state() -> tuple[str, ...]:
            return (
                self.head(),
                self.git(self.ultra, "branch", "--show-current"),
                self.git(self.ultra, "status", "--porcelain"),
                self.git(self.ultra, "diff", "HEAD"),
                self.git(self.ultra, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False),
            )

        before = state()
        self.assertIn(expected, self.updates("--prepare", branch, *args, code=1))
        self.assertEqual(state(), before)

    def assert_merged(self, version: str, commit: str) -> None:
        self.assertEqual(self.git(self.ultra, "log", "-1", "--format=%P").split(), [self.start, commit])
        record = json.loads(self.git(self.ultra, "show", "HEAD:mipmap/upstream.json"))
        self.assertEqual(record, {"version": version, "commit": commit})
        self.assertEqual((self.ultra / "mipmap/features.json").read_text(), self.features)
        self.assertEqual(self.git(self.ultra, "status", "--porcelain"), "")
        # Nothing was pushed, and the shared branch did not move.
        self.assertEqual(
            self.git(self.origin, "for-each-ref", "--format=%(refname) %(objectname)"),
            f"refs/heads/ultra {self.start}",
        )
        self.assertEqual(self.git(self.ultra, "rev-parse", "ultra"), self.start)

    def test_clean_merge_then_no_op(self) -> None:
        commit = self.clean_release()
        self.release("1.2.0-nightly.1", {"nightly.txt": "x\n"})
        self.assertEqual(
            self.updates().splitlines(),
            [
                f"Published Ultra branch {self.start}",
                f"Upstream base 1.0.0, latest stable 1.1.0 ({commit})",
                "A stable upgrade is available. On a clean feature branch, run ./ultra updates --prepare BRANCH",
            ],
        )
        self.assertEqual(self.prepare().splitlines()[0], "Conflicts 0 (0 open). Automatic merges 1.")
        self.assert_merged("1.1.0", commit)
        self.assertEqual(
            (self.ultra / "apps/web/src/both.ts").read_text(), edited(l1="ultra\n", l18="upstream\n")
        )

        modes = {(self.ultra / name).stat().st_mode for name in ("apps/web/src/both.ts", "package.json")}
        self.assertEqual(len(modes), 1, "merged files must keep ordinary permissions")

        merged = self.head()
        self.assertEqual(self.prepare(), "Already on T3 Code v1.1.0. Nothing to do.\n")
        self.assertEqual(self.head(), merged)
        self.assertEqual(
            self.updates().splitlines()[1], f"Upstream base 1.0.0, latest stable 1.1.0 ({commit})"
        )
        self.git(self.ultra, "push", "-q", "origin", "HEAD:ultra")
        self.git(self.ultra, "switch", "-q", "ultra")
        self.assertEqual(
            self.updates().splitlines(),
            [f"Published Ultra branch {merged}", f"Upstream base 1.1.0, latest stable 1.1.0 ({commit})"],
        )
        self.assertEqual(self.head(), self.start)

    def test_conflict_keeps_resolutions_and_resumes_the_same_release(self) -> None:
        commit = self.conflicting_release()
        clash = self.ultra / "apps/server/src/clash.ts"
        self.assertEqual(self.prepare(code=1).splitlines()[0], "Conflicts 1 (1 open). Automatic merges 1.")
        self.assertEqual(self.head(), self.start)

        # A newer release published meanwhile must not replace the one being merged.
        self.release("1.2.0", {"new.txt": "x\n"})
        self.refuse("not stable release 1.2.0", "--version", "1.2.0")
        clash.write_text(clash.read_text() + "half done\n")
        partial = clash.read_text()
        self.prepare(code=1)
        self.assertEqual(clash.read_text(), partial)

        self.git(self.ultra, "add", "-A")
        self.refuse("Conflict markers are still staged")
        resolved = edited(l1="ultra and upstream\n")
        clash.write_text(resolved)
        self.refuse("Stage or move these files")
        self.git(self.ultra, "add", "-A")
        (self.ultra / "forgotten.ts").write_text("x\n")
        self.refuse("forgotten.ts")
        (self.ultra / "forgotten.ts").unlink()

        record = self.ultra / "mipmap/upstream.json"
        expected = record.read_text()
        record.write_text("{}\n")
        self.git(self.ultra, "add", "-A")
        self.refuse("Keep your edits to mipmap/upstream.json")
        record.write_text(expected)
        feature_file = self.ultra / "mipmap/features.json"
        feature_file.write_text("{}\n")
        self.git(self.ultra, "add", "-A")
        self.refuse("import history")
        feature_file.write_text(self.features)
        self.git(self.ultra, "add", "-A")
        self.prepare()
        self.assert_merged("1.1.0", commit)
        self.assertEqual(clash.read_text(), resolved)

        # The review still works after follow-up commits on top of the merge.
        self.commit(self.ultra, {"later.txt": "x\n"})
        self.assertEqual(
            self.updates("--review", "apps/server").splitlines()[1].strip(),
            "apps/server/src/clash.ts (resolved, contents)",
        )
        web = self.updates("--review", "apps/web")
        self.assertEqual(web.splitlines()[1].strip(), "apps/web/src/both.ts (automatic) for panes")
        self.assertNotIn("clash.ts", web)

    def test_steps_reach_the_release_one_small_merge_at_a_time(self) -> None:
        first = self.commit(self.upstream, {"apps/server/src/clash.ts": edited(l1="upstream\n")})
        middle = self.commit(self.upstream, {"apps/web/src/new.ts": "new\n"})
        self.release("1.1.0", {"apps/web/src/both.ts": edited(l1="upstream\n")})
        step = ("--prepare", BRANCH, "--step", "1")

        self.updates(*step, code=1)
        self.assertEqual(self.git(self.ultra, "rev-parse", "MERGE_HEAD"), middle)
        self.assertNotEqual(first, middle)
        self.updates("--prepare", BRANCH, code=1)  # a step is resumed only as a step
        # A release published meanwhile only moves the goal.
        goal = self.release("1.2.0", {"apps/web/src/newer.ts": "newer\n"})
        (self.ultra / "apps/server/src/clash.ts").write_text(edited(l1="both\n"))
        self.git(self.ultra, "add", "-A")
        self.assertIn("2 upstream commits are left", self.updates(*step))
        self.assertFalse((self.ultra / "mipmap/upstream.json").exists())
        self.assertIn("clash.ts (resolved", self.updates("--review", "apps/server"))
        self.assertIn("part of a release", self.updates("--verify", code=1))
        # Also when the steps arrive through another branch.
        self.git(self.ultra, "switch", "-q", "-c", "other", "ultra")
        self.git(self.ultra, "merge", "-q", "--no-ff", "-m", "bring steps", BRANCH)
        self.assertIn("part of a release", self.updates("--verify", code=1))
        self.git(self.ultra, "switch", "-q", BRANCH)

        self.updates(*step, code=1)
        self.assertEqual(self.git(self.ultra, "rev-parse", "MERGE_HEAD"), goal)
        (self.ultra / "apps/web/src/both.ts").write_text(edited(l1="both\n"))
        self.git(self.ultra, "add", "-A")
        self.assertIn("Merged T3 Code v1.2.0", self.updates(*step))
        record = json.loads((self.ultra / "mipmap/upstream.json").read_text())
        self.assertEqual(record, {"version": "1.2.0", "commit": goal})
        self.assertIn("both.ts (resolved", self.updates("--review", "apps/web"))
        self.assertIn("Nothing to do", self.updates(*step))

    def test_refuses_unsafe_checkouts(self) -> None:
        commit = self.clean_release()
        self.refuse("shared branch", branch="ultra")
        self.refuse(f"is on {BRANCH}, not other", branch="other")
        self.refuse("no stable release 9.9.9", "--version", "9.9.9")
        web = self.ultra / "apps/web/src/both.ts"
        original = web.read_text()
        web.write_text("my edit\n")
        self.refuse("uncommitted or untracked files")
        web.write_text(original)
        (self.ultra / "notes.txt").write_text("mine\n")
        self.refuse("uncommitted or untracked files")
        (self.ultra / "notes.txt").unlink()
        self.release("1.2.0", {"local.txt": "upstream\n"})
        ignored = self.ultra / "local.txt"
        ignored.write_text("mine\n")
        self.refuse("replace ignored local files")
        self.assertEqual(ignored.read_text(), "mine\n")
        ignored.unlink()
        self.git(self.ultra, "tag", "v1.1.0", self.start)
        self.refuse("tag differs", "--version", "1.1.0")
        self.git(self.ultra, "tag", "-d", "v1.1.0")
        self.git(self.ultra, "switch", "-q", "--detach")
        self.refuse("a detached commit")
        self.git(self.ultra, "switch", "-q", BRANCH)
        self.git(self.ultra, "fetch", "-q", "--no-tags", UPSTREAM, "main")
        self.git(self.ultra, "merge", "-q", "--no-ff", "-m", "by hand", commit)
        self.refuse("already contains 1.1.0", "--version", "1.1.0")

    def test_refuses_a_stale_branch_then_pins_an_older_lightweight_release(self) -> None:
        commit = self.clean_release(annotated=False)
        self.release("1.2.0", {"new.txt": "x\n"})
        self.git(self.ultra, "switch", "-q", "ultra")
        self.commit(self.ultra, {"published.txt": "x\n"})
        self.git(self.ultra, "push", "-q", "origin", "ultra")
        self.git(self.ultra, "switch", "-q", BRANCH)
        self.refuse("lacks the published Ultra commit", "--version", "1.1.0")
        self.git(self.ultra, "merge", "--ff-only", "origin/ultra")
        self.start = self.head()
        hook = self.ultra / ".git/hooks/pre-commit"
        hook.parent.mkdir(exist_ok=True)
        hook.write_text("#!/bin/sh\necho lint failed >&2\nexit 1\n")
        hook.chmod(0o755)
        self.assertEqual(self.prepare("--version", "1.1.0", code=1), "git commit failed: lint failed\n")
        self.assertEqual(self.git(self.ultra, "rev-parse", "MERGE_HEAD"), commit)
        hook.unlink()
        self.prepare()
        self.assert_merged("1.1.0", commit)
        self.assertFalse((self.ultra / "new.txt").exists())
        self.refuse("newer than 1.0.0", "--version", "1.0.0")


if __name__ == "__main__":
    unittest.main()
