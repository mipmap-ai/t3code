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
            json.dumps({"bases": {"upstream": {"version": version}}})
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
