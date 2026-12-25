from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from mipmap.delivery.errors import CommandExecutionError, ManifestError
from mipmap.testflight.desktop import host
from mipmap.testflight.verification import check as verification
from mipmap.testflight.verification.check import expected_parents


class TestCloudHost(unittest.TestCase):
    def test_only_protected_desktop_push_uses_the_premerge_suite(self) -> None:
        push = dict(CI_WORKFLOW_ID=host.DESKTOP_WORKFLOW.upper(), CI_START_CONDITION="push", CI_BRANCH="ultra")
        release, = host.desktop_checks("1.2.3", push)
        self.assertEqual(release.name, "desktop-release-contracts")
        self.assertIn("mipmap.testflight.packaging_test", release.run)
        self.assertIn("mipmap.testflight.desktop.host_test", release.run)
        for override in (
            dict(CI_WORKFLOW_ID="another"), dict(CI_START_CONDITION="manual_rebuild"),
            dict(CI_BRANCH="main"), dict(CI_PULL_REQUEST_NUMBER="100"),
        ):
            with self.subTest(override=override):
                contracts, repo = host.desktop_checks("1.2.3", {**push, **override})
                self.assertEqual(contracts, release)
                self.assertIn("pnpm exec vp run check:changed v1.2.3", repo.run)

    def test_premerge_checkout_must_include_both_sides_of_the_ultra_pr(self) -> None:
        source, target, merge = "1" * 40, "2" * 40, "3" * 40
        env = dict(CI_COMMIT=source, CI_PULL_REQUEST_NUMBER="42", CI_PULL_REQUEST_SOURCE_COMMIT=source,
                   CI_PULL_REQUEST_TARGET_COMMIT=target, CI_PULL_REQUEST_TARGET_REPO="mipmap-ai/t3code",
                   CI_PULL_REQUEST_TARGET_BRANCH="ultra")
        self.assertEqual(expected_parents(env, merge), (source, target))
        self.assertEqual(expected_parents({"CI_COMMIT": source}, source), ())
        for trigger in ("pr_open", "pr_update"):
            # An up-to-date PR can have the same checkout and source SHA.
            with self.subTest(trigger=trigger), self.assertRaisesRegex(ValueError, "number"):
                expected_parents(dict(CI_COMMIT=source, CI_START_CONDITION=trigger), source)
        with self.assertRaisesRegex(ValueError, "number"):
            expected_parents({**env, "CI_PULL_REQUEST_NUMBER": ""}, source)
        for fields in [
            dict(CI_COMMIT=target), dict(CI_PULL_REQUEST_TARGET_BRANCH="main"),
            dict(CI_PULL_REQUEST_TARGET_REPO="someone/else"), dict(CI_PULL_REQUEST_TARGET_COMMIT="--help"),
            dict(CI_PULL_REQUEST_NUMBER=""),
        ]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                expected_parents({**env, **fields}, merge)
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            (repo / "mipmap").mkdir()
            base = {"version": "1.2.3", "commit": "4" * 40}
            (repo / "mipmap/features.json").write_text(json.dumps({"bases": {"upstream": base}}))
            missing = subprocess.CalledProcessError(1, ["git", "merge-base"])
            with patch.object(host.subprocess, "check_output", side_effect=[
                merge, base["commit"] + "\trefs/tags/v1.2.3", "true", "", "", missing,
            ]) as git, self.assertRaises(subprocess.CalledProcessError):
                host.verify_base(repo, merge, parents=(source, target))
            self.assertEqual(git.call_args_list[3].args[0][-2:], [source, target])
            self.assertEqual(git.call_args_list[4].args[0], ["git", "merge-base", "--is-ancestor", source, merge])
            self.assertEqual(git.call_args_list[5].args[0], ["git", "merge-base", "--is-ancestor", target, merge])

    def test_verification_keeps_xcode_cloud_awake_during_long_checks(self) -> None:
        head = "1" * 40
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.dict(os.environ, {"CI_COMMIT": head}, clear=True),
            patch.object(verification, "validate_source_tree") as tree,
            patch.object(verification, "verify_base", return_value="1.2.3"),
            patch.object(verification, "check_clerk_pin"),
            patch.object(verification, "load_feature_catalog"),
            patch.object(verification, "build_isolated_environment") as isolated,
            patch.object(verification, "install_chromium"),
            patch.object(verification, "report_failed_command"),
            # Failing the first check stops before the real receipt is written.
            patch.object(verification, "_run_shell_command", side_effect=CommandExecutionError("stop")) as run,
            redirect_stdout(io.StringIO()),
        ):
            tree.return_value.head_commit = head
            isolated.return_value.env = {}
            isolated.return_value.run_root = Path(directory)
            with self.assertRaises(SystemExit):
                verification.check(Path(directory))
        self.assertEqual(run.call_args.kwargs["heartbeat_seconds"], 60)
        self.assertEqual(run.call_args.kwargs["timeout_seconds"], 3600)

    def test_failed_assertion_survives_the_summary_without_private_values(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            shadow = Path(directory)
            log = shadow / "work/run-123/evidence/logs/repo-checks/00-changed-files.log"
            log.parent.mkdir(parents=True)
            log.write_text(
                "unrelated output\n" * 50
                + ("  error: [ConnectionTransientError: connection unavailable]\n" * 150)
                + ("    ❯ context from browser warning\n" * 100)
                + ("Error: unrelated fixture output\n" * 120)
                + "\x1b[31m FAIL \x1b[0m Example.test.ts > preserves state\n"
                + "AssertionError: expected 1 to equal 2\n"
                + "token=private-value https://example.com/secret?signature=signed-value\n"
                + "Bearer secret-value TESTTEAM01\n"
                + "summary\n" * 100
            )
            output = io.StringIO()
            with patch.dict(os.environ, ULTRA_SIGNING_TEAM_ID="TESTTEAM01"), redirect_stderr(output):
                host.report_failed_command(shadow)
            report = output.getvalue()
            self.assertIn("FAIL  Example.test.ts > preserves state", report)
            self.assertIn("AssertionError: expected 1 to equal 2", report)
            self.assertLess(len(report.splitlines()), 40)
            for sensitive in ("unrelated", "ConnectionTransientError", "private-value", "signed-value", "secret-value", "TESTTEAM01"):
                self.assertNotIn(sensitive, report)

    def test_upstream_and_checkout_must_match(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            (repo / "mipmap").mkdir()
            base = {"version": "1.2.3", "commit": "1" * 40}
            (repo / "mipmap/features.json").write_text(json.dumps({"bases": {"upstream": base}}))
            merged = {"version": "1.2.4", "commit": "5" * 40}
            (repo / "mipmap/upstream.json").write_text(json.dumps(merged))
            head = "3" * 40
            with patch.object(host.subprocess, "check_output", side_effect=[
                head, merged["commit"] + "\trefs/tags/v1.2.4^{}", "false", "", "v1.2.4", merged["commit"],
            ]) as git:
                self.assertEqual(host.verify_base(repo, head), "1.2.4")
            self.assertIn(["git", "merge-base", "--is-ancestor", merged["commit"], head],
                          [call.args[0] for call in git.call_args_list])
            (repo / "mipmap/upstream.json").write_text(json.dumps({"version": "1.2.4"}))
            with self.assertRaises(ManifestError):
                host.verify_base(repo, head)
            (repo / "mipmap/upstream.json").unlink()
            with patch.object(host.subprocess, "check_output", return_value="2" * 40):
                with self.assertRaisesRegex(ValueError, "checkout"):
                    host.verify_base(repo, "3" * 40)
            with patch.object(host.subprocess, "check_output", side_effect=[
                "3" * 40, "2" * 40 + "\trefs/tags/v1.2.3",
            ]):
                with self.assertRaisesRegex(ValueError, "Upstream tag"):
                    host.verify_base(repo, "3" * 40)

    def test_host_must_match_verified_desktop(self) -> None:
        receipt = dict(
            verified=True, evidenceSummaryPassed=True, repoHead="a" * 40,
            bundleSha256="b" * 64, artifactClass="local-test-unsigned",
        )
        with patch.object(host, "verify_channel", return_value=receipt) as verify:
            host.check_channel(Path("."), "a" * 40, "b" * 64)
            for key in receipt:
                verify.return_value = {**receipt, key: None}
                with self.subTest(key=key), self.assertRaises(ValueError):
                    host.check_channel(Path("."), "a" * 40, "b" * 64)

    def test_archive_step_keeps_the_host_out_of_the_app(self) -> None:
        script = Path(host.__file__).with_name("archive-host.sh")
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            archive = repo / "Ultra Code.xcarchive"
            app = archive / "Products/Applications/Ultra Code.app"
            app.mkdir(parents=True)
            env = {**os.environ, "SRCROOT": str(repo), "ARCHIVE_PATH": str(archive)}
            self.assertNotEqual(subprocess.run([script], env=env).returncode, 0)
            (repo / ".work").mkdir()
            (repo / ".work/UltraHost.tar.gz").write_bytes(b"verified channel")
            subprocess.run([script], env=env, check=True)
            output = archive / "UltraHost.tar.gz"
            self.assertEqual(output.read_bytes(), b"verified channel")
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(app.iterdir()), [])
