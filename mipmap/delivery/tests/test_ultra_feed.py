import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from mipmap.delivery import ultra_feed as feed
from mipmap.delivery.errors import DeliveryError


class FeedTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.repo = self.base / "integration"
        self.repo.mkdir()
        self.local = self.base / "updater"
        (self.local / "client").mkdir(parents=True)
        (self.local / "client/base").write_text(str(self.base))
        (self.local / "revisions").mkdir()
        self.digest = "a" * 64
        self.state = {"activeBundleSha256": self.digest, "activeShortVersion": "1.2.3"}
        self.git("init", "-b", "ultra")
        (self.repo / "mipmap").mkdir()
        self.git("commit", "--allow-empty", "-m", "upstream 1.2.3")
        self.git("tag", "v1.2.3")
        self.upstream = {"version": "1.2.3", "commit": self.git("rev-parse", "HEAD")}
        self.active = self.commit("1.2.3")
        (self.local / "revisions" / self.digest).write_text(json.dumps({"commit": self.active}))
        for name, value in [
            ("FORK", str(self.repo)),
            ("UPSTREAM", str(self.repo)),
            ("install_status", Mock(return_value={"installedState": self.state})),
        ]:
            context = patch.object(feed, name, value)
            context.start()
            self.addCleanup(context.stop)
        self.git("tag", "v1.2.4")
        self.git("tag", "v2.0.0-beta.1")
        self.queue = Mock()

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", *args],
            cwd=self.repo,
            text=True,
        ).strip()

    def commit(self, version):
        (self.repo / "mipmap/features.json").write_text(
            json.dumps({"bases": {"upstream": {**self.upstream, "version": version}}})
        )
        self.git("add", ".")
        self.git("commit", "--allow-empty", "-m", "release")
        return self.git("rev-parse", "HEAD")

    def action(self, name="app-check", pin=None):
        return feed.app_action(self.local, name, pin, self.queue)

    def test_identical_merge_tree_and_newer_upstream(self):
        self.commit("1.2.3")
        result = self.action()
        self.assertEqual(result["status"], "current")
        self.assertIn("T3 Code 1.2.4", result["message"])
        self.assertTrue(result["upstreamPending"])
        self.queue.assert_not_called()

    def merge_upstream(self, version, **record):
        """Merges a release the way Ultra does: the import base in features.json stays put."""
        self.git("checkout", "-q", "--detach", "v1.2.3")
        self.git("commit", "--allow-empty", "-m", "upstream " + version)
        self.git("tag", "-f", "v" + version)
        upstream = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "ultra")
        self.git("merge", "--no-ff", "-m", "merge " + version, upstream)
        self.write_record({"version": version, "commit": upstream, **record})
        return upstream, self.commit("1.2.3")

    def write_record(self, record):
        (self.repo / "mipmap/upstream.json").write_text(
            record if isinstance(record, str) else json.dumps(record)
        )

    def test_merged_release_replaces_the_import_base_everywhere(self):
        upstream, pin = self.merge_upstream("1.2.4")
        result = self.action()
        self.assertEqual((result["status"], result["version"]), ("available", "1.2.4"))
        self.assertFalse(result["upstreamPending"])

        built = []
        with (
            patch.object(feed, "build_isolated_environment", return_value=Mock(env={})),
            patch.object(feed.subprocess, "run", side_effect=self.only_git(subprocess.run)),
            patch.object(feed, "run_pipeline", side_effect=built.append),
        ):
            (self.base / "local-channel").mkdir()
            _, _, mirror = feed.inspect(self.base, self.local, pin)
            feed.prepare(self.base, mirror, pin, "1.2.4", self.base / "local-channel")
            self.assertEqual([c.build_version for c in built], ["1.2.4"])
            # The tag upstream publishes must be the commit Ultra recorded.
            self.git("tag", "-f", "v1.2.4", "v1.2.3")
            feed.git(mirror, "update-ref", "-d", "refs/tags/v1.2.4")
            with self.assertRaisesRegex(DeliveryError, "tag differs"):
                feed.prepare(self.base, mirror, pin, "1.2.4", self.base / "local-channel")
        self.assertEqual(len(built), 1)

        # An app the previous reader built is labelled with the import version.
        (self.local / "revisions" / self.digest).write_text(json.dumps({"commit": pin}))
        self.assertEqual(self.action()["status"], "current")
        self.assertNotEqual(upstream, self.upstream["commit"])

    @staticmethod
    def only_git(run):
        return lambda command, *a, **k: (
            run(command, *a, **k) if Path(command[0]).name == "git" else Mock(returncode=0)
        )

    def test_same_version_mods_and_pinned_install(self):
        self.action()
        (self.repo / "mod").write_text("feature")
        revision = self.commit("1.2.3")
        self.assertEqual(self.action()["status"], "available")
        release = dict(repoHead=revision, releaseId="test", bundleSha256="b" * 64)
        with (
            patch.object(feed, "prepare") as prepare,
            patch.object(feed, "verify_channel", return_value=release),
        ):
            self.assertEqual(self.action("app-download", revision)["status"], "downloaded")
            prepare.assert_called_once()
            self.assertEqual(self.action()["status"], "downloaded")
            release["bundleSha256"] = "c" * 64
            with self.assertRaises(DeliveryError):
                self.action("app-install", revision)
            self.queue.assert_not_called()
            release["bundleSha256"] = "b" * 64
            self.assertEqual(self.action("app-install", revision)["status"], "queued")
            self.queue.assert_called_once_with(
                self.base, dict(commit=revision, release="test", digest="b" * 64)
            )

    def test_stale_pin_and_downgrade_refused(self):
        self.commit("1.3.0")
        with self.assertRaises(DeliveryError):
            self.action("app-download", self.active)
        self.commit("1.2.2")
        with self.assertRaises(DeliveryError):
            self.action()
        self.queue.assert_not_called()

    def test_rewritten_branch_is_not_an_upgrade(self):
        self.git("checkout", "--orphan", "replacement")
        (self.repo / "other").write_text("unrelated")
        self.commit("1.4.0")
        self.git("branch", "-f", "ultra", "HEAD")
        with self.assertRaises(DeliveryError):
            self.action()

        # Nor is a build whose upstream record is malformed or names a commit it does not contain.
        unrelated = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "ultra")
        self.git("reset", "-q", "--hard", self.active)
        good = self.upstream
        for record in (
            "", "{", "[]", {"version": "1.2.3"}, {**good, "version": "1.2.3-beta.1"},
            {**good, "version": "v1.2.3"}, {**good, "commit": good["commit"][:10]},
            {**good, "commit": unrelated},
        ):
            with self.subTest(record=record):
                self.write_record(record)
                self.commit("1.2.3")
                with self.assertRaises(DeliveryError):
                    self.action()
        self.write_record(good)
        self.commit("1.2.3")
        self.assertEqual(self.action()["status"], "available")
