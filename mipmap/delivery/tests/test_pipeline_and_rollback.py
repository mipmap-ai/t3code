from __future__ import annotations

import io
import json
import os
import shlex
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from mipmap.delivery import cli, pipeline
from mipmap.delivery.channel import (
    channel_status,
    rollback_channel,
    stage_and_promote,
    verify_channel,
)
from mipmap.delivery.errors import (
    ChannelError,
    CommandExecutionError,
    EvidenceError,
    IntegrityError,
    ManifestError,
    PolicyViolationError,
    TreeValidationError,
)
from mipmap.delivery.features_adapter import CommandSpec, load_feature_catalog
from mipmap.delivery.pipeline import PipelineConfig, default_repo_check_commands, run_pipeline
from mipmap.delivery.tests.fixtures import (
    FIFTEEN_FEATURE_IDS,
    init_temp_git_repo,
    make_feature_entry,
    make_features_document,
)


def _stub_build_command(short_version: str, payload_tag: str) -> CommandSpec:
    python_exe = shlex.quote(sys.executable)
    script = (
        "import os, plistlib; from pathlib import Path; "
        "out = Path(os.environ['MIPMAP_BUILD_OUTPUT_DIR']) / 'mac-arm64' / 'Ultra.app'; "
        "(out / 'Contents' / 'MacOS').mkdir(parents=True, exist_ok=True); "
        "(out / 'Contents' / 'Resources').mkdir(parents=True, exist_ok=True); "
        f"plist = {{'CFBundleIdentifier': 'com.mipmap.desktop.shadow', 'CFBundleName': 'Ultra', "
        f"'CFBundleDisplayName': 'Ultra', 'CFBundleShortVersionString': {short_version!r}, "
        f"'CFBundleVersion': {short_version!r}, 'CFBundleExecutable': 'Ultra'}}; "
        "(out / 'Contents' / 'Info.plist').write_bytes(plistlib.dumps(plist)); "
        "exe = out / 'Contents' / 'MacOS' / 'Ultra'; "
        f"exe.write_bytes(b'#!/bin/sh\\n# {payload_tag}\\nexit 0\\n'); exe.chmod(0o755); "
        f"(out / 'Contents' / 'Resources' / 'app.asar').write_bytes(b'payload-{payload_tag}')"
    )
    return CommandSpec(
        name="stub-build",
        run=f'. "$T3_PATCHER_ENV" && {python_exe} -c {shlex.quote(script)}',
    )


class PipelineAndRollbackTests(unittest.TestCase):
    def test_end_to_end_15_feature_pipeline_promotion_and_atomic_rollback(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-e2e-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            head = init_temp_git_repo(repo, make_features_document(FIFTEEN_FEATURE_IDS))

            # Release 1
            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    expected_head_commit=head,
                    expected_feature_count=15,
                    release_id="rel-1",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(
                        CommandSpec(
                            name="repo-check",
                            run='. "$T3_PATCHER_ENV" && test "$T3CODE_DESKTOP_SIGNED" = "false" && echo repo-ok',
                        ),
                    ),
                )
            )
            self.assertIsNotNone(res1.staged_release)
            assert res1.staged_release is not None
            self.assertEqual(res1.staged_release.release_id, "rel-1")
            self.assertEqual(res1.feature_count, 15)

            v1 = verify_channel(shadow_root=shadow)
            self.assertTrue(v1["verified"])
            self.assertEqual(v1["releaseId"], "rel-1")
            self.assertEqual(v1["bundleSha256"], res1.bundle_sha256)
            # The fixture repo has no server migrations, so the release fails closed for ultra-host.
            self.assertEqual(v1["migrationSafety"], "breaking")
            self.assertIsNone(v1["additiveFromMigration"])

            # Release 2
            res2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.2",
                    expected_head_commit=head,
                    expected_feature_count=15,
                    release_id="rel-2",
                    build_commands=(_stub_build_command("0.1.16-shadow.2", "v2"),),
                    repo_check_commands=(
                        CommandSpec(name="repo-check", run='. "$T3_PATCHER_ENV" && echo repo-ok-2'),
                    ),
                )
            )
            self.assertIsNotNone(res2.staged_release)
            self.assertNotEqual(res1.bundle_sha256, res2.bundle_sha256)

            status_before = channel_status(shadow_root=shadow)
            self.assertEqual(status_before["activeReleaseId"], "rel-2")
            self.assertEqual(status_before["history"], ["rel-1", "rel-2"])

            # Atomic rollback from rel-2 -> rel-1
            rolled = rollback_channel(shadow_root=shadow)
            self.assertEqual(rolled["activeReleaseId"], "rel-1")
            self.assertEqual(rolled["activeBundleSha256"], res1.bundle_sha256)
            self.assertEqual(len(rolled["rollbacks"]), 1)

            v_after = verify_channel(shadow_root=shadow)
            self.assertTrue(v_after["verified"])
            self.assertEqual(v_after["releaseId"], "rel-1")
            self.assertEqual(v_after["bundleSha256"], res1.bundle_sha256)

    def test_rollback_fails_closed_when_target_artifact_tampered(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-rb-tamper-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    release_id="rel-1",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            res2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.2",
                    release_id="rel-2",
                    build_commands=(_stub_build_command("0.1.16-shadow.2", "v2"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            assert res1.staged_release is not None and res2.staged_release is not None

            # Tamper with rel-1's staged bundle on disk
            tampered_asar = res1.staged_release.app_path / "Contents" / "Resources" / "app.asar"
            tampered_asar.write_bytes(b"corrupted-by-attacker")

            with self.assertRaises(IntegrityError):
                rollback_channel(shadow_root=shadow)

            # Current channel must remain untouched at rel-2
            status = channel_status(shadow_root=shadow)
            self.assertEqual(status["activeReleaseId"], "rel-2")
            self.assertEqual(status["activeBundleSha256"], res2.bundle_sha256)

    def test_negative_cases_dirty_tree_missing_evidence_failed_check_and_single_release_rollback(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-neg-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            head = init_temp_git_repo(repo, make_features_document(("picks",)))

            # Wrong expected HEAD
            with self.assertRaises(TreeValidationError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        expected_head_commit="0" * 40,
                        dry_run=True,
                    )
                )

            # Dirty tree rejected
            (repo / "dirty.txt").write_text("untracked\n", encoding="utf-8")
            with self.assertRaises(TreeValidationError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        dry_run=True,
                    )
                )
            (repo / "dirty.txt").unlink()

            # Baseline valid release 1
            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    release_id="rel-1",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            self.assertEqual(res1.repo_head, head)

            # Rollback with only 1 release fails closed
            with self.assertRaises(ChannelError):
                rollback_channel(shadow_root=shadow)

            # Failing check fails closed and does not touch rel-1
            with self.assertRaises(CommandExecutionError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.2",
                        release_id="rel-2",
                        build_commands=(_stub_build_command("0.1.16-shadow.2", "v2"),),
                        repo_check_commands=(CommandSpec(name="repo-check", run="exit 1"),),
                    )
                )
            self.assertEqual(channel_status(shadow_root=shadow)["activeReleaseId"], "rel-1")

            # Journey producing no evidence files fails closed
            repo_no_ev = root / "repo-no-ev"
            init_temp_git_repo(
                repo_no_ev,
                make_features_document(("picks",), journey_run="echo no-files-written"),
            )
            with self.assertRaises(EvidenceError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo_no_ev,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.3",
                        release_id="rel-3",
                        build_commands=(_stub_build_command("0.1.16-shadow.3", "v3"),),
                        repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                    )
                )
            self.assertEqual(channel_status(shadow_root=shadow)["activeReleaseId"], "rel-1")

    def test_cli_plan_and_policy_rejections(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-cli-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            init_temp_git_repo(repo, make_features_document(FIFTEEN_FEATURE_IDS))

            out = io.StringIO()
            with redirect_stdout(out):
                rc = cli.main(
                    [
                        "plan",
                        "--repo-root",
                        str(repo),
                        "--shadow-root",
                        str(shadow),
                        "--build-version",
                        "0.1.16-shadow.1",
                        "--expected-feature-count",
                        "15",
                    ]
                )
            self.assertEqual(rc, 0)
            plan = json.loads(out.getvalue())
            self.assertEqual(plan["featureCount"], 15)
            self.assertEqual(plan["artifactClass"], "local-test-unsigned")
            self.assertFalse(plan["distributionAllowed"])
            self.assertFalse(plan["signedPublicRelease"])

            # Forbidden flags rejected
            for bad_flag in ("--signed", "--notarize", "--publish"):
                err = io.StringIO()
                with redirect_stderr(err):
                    rc = cli.main(
                        [
                            "plan",
                            "--repo-root",
                            str(repo),
                            "--shadow-root",
                            str(shadow),
                            "--build-version",
                            "0.1.16-shadow.1",
                            bad_flag,
                        ]
                    )
                self.assertEqual(rc, 2)
                self.assertIn("PolicyViolationError", err.getvalue())

            # Production shadow root rejected
            err = io.StringIO()
            with redirect_stderr(err):
                rc = cli.main(
                    [
                        "plan",
                        "--repo-root",
                        str(repo),
                        "--shadow-root",
                        "/Applications/MipmapShadow",
                        "--build-version",
                        "0.1.16-shadow.1",
                    ]
                )
            self.assertEqual(rc, 2)
            self.assertIn("PathGuardError", err.getvalue())

    def test_cli_stage_verify_status_rollback_and_evidence_tamper(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-cli-stage-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            r1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    stage=False,
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok1"),),
                )
            )
            r2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.2",
                    stage=False,
                    build_commands=(_stub_build_command("0.1.16-shadow.2", "v2"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok2"),),
                )
            )
            assert r1.built_app_path is not None and r2.built_app_path is not None

            for rel_id, res, ver in (("cli-r1", r1, "0.1.16-shadow.1"), ("cli-r2", r2, "0.1.16-shadow.2")):
                out = io.StringIO()
                with redirect_stdout(out):
                    rc = cli.main(
                        [
                            "stage",
                            "--repo-root",
                            str(repo),
                            "--shadow-root",
                            str(shadow),
                            "--app",
                            str(res.built_app_path),
                            "--evidence-dir",
                            str(res.evidence_dir),
                            "--expected-version",
                            ver,
                            "--release-id",
                            rel_id,
                        ]
                    )
                self.assertEqual(rc, 0)
                self.assertEqual(json.loads(out.getvalue())["releaseId"], rel_id)

            out = io.StringIO()
            with redirect_stdout(out):
                rc = cli.main(["verify", "--shadow-root", str(shadow)])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out.getvalue())["releaseId"], "cli-r2")

            out = io.StringIO()
            with redirect_stdout(out):
                rc = cli.main(["rollback", "--shadow-root", str(shadow)])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out.getvalue())["activeReleaseId"], "cli-r1")

            out = io.StringIO()
            with redirect_stdout(out):
                rc = cli.main(["status", "--shadow-root", str(shadow)])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out.getvalue())["activeReleaseId"], "cli-r1")

            # Tamper with evidence log before staging -> fails closed
            tampered_log = r2.evidence_dir / "logs" / "repo-checks" / "00-repo-check.log"
            tampered_log.write_text("tampered-log\n", encoding="utf-8")
            err = io.StringIO()
            with redirect_stderr(err):
                rc = cli.main(
                    [
                        "stage",
                        "--repo-root",
                        str(repo),
                        "--shadow-root",
                        str(shadow),
                        "--app",
                        str(r2.built_app_path),
                        "--evidence-dir",
                        str(r2.evidence_dir),
                        "--release-id",
                        "cli-r3-tampered",
                    ]
                )
            self.assertEqual(rc, 2)
            self.assertIn("EvidenceError", err.getvalue())

    def test_identical_artifact_bytes_bind_distinct_evidence_to_repo_head_and_features_digest(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-same-bytes-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            head1 = init_temp_git_repo(repo, make_features_document(("picks",)))

            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    release_id="rel-commit-1",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "identical"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok1"),),
                )
            )
            assert res1.staged_release is not None

            # Update features.json and commit -> new repoHead and new featuresDigest, SAME artifact bytes
            doc2 = make_features_document(("picks", "thread-tags"))
            (repo / "mipmap" / "features.json").write_text(
                json.dumps(doc2, indent=2) + "\n", encoding="utf-8"
            )
            subprocess.run(["git", "add", "."], cwd=str(repo), check=True)
            subprocess.run(["git", "commit", "-q", "-m", "second commit"], cwd=str(repo), check=True)
            head2 = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=str(repo),
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.assertNotEqual(head1, head2)

            res2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    release_id="rel-commit-2",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "identical"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok2"),),
                )
            )
            assert res2.staged_release is not None
            self.assertEqual(res1.bundle_sha256, res2.bundle_sha256)
            self.assertNotEqual(res1.features_digest, res2.features_digest)
            self.assertNotEqual(res1.staged_release.evidence_dir, res2.staged_release.evidence_dir)

            v1 = verify_channel(shadow_root=shadow, release_id="rel-commit-1")
            v2 = verify_channel(shadow_root=shadow, release_id="rel-commit-2")
            self.assertEqual(v1["repoHead"], head1)
            self.assertEqual(v1["featuresDigest"], res1.features_digest)
            self.assertEqual(v2["repoHead"], head2)
            self.assertEqual(v2["featuresDigest"], res2.features_digest)

            # Attempting to stage commit-2 with commit-1's evidence fails closed
            catalog2 = load_feature_catalog(repo)
            assert res2.built_app_path is not None
            with self.assertRaises(EvidenceError):
                stage_and_promote(
                    repo_root=repo,
                    shadow_root=shadow,
                    app_path=res2.built_app_path,
                    evidence_dir=res1.evidence_dir,
                    catalog=catalog2,
                    repo_head=head2,
                    release_id="rel-mismatched",
                    expected_version="0.1.16-shadow.1",
                )

    def test_verify_and_rollback_reverify_all_logs_and_screenshot_hashes_single_atomic_state(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-ev-reverify-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            journey_cmd = (
                '. "$T3_PATCHER_ENV" && '
                'mkdir -p "$T3_PATCHER_EVIDENCE" && '
                'printf "fake-png-bytes" > "$T3_PATCHER_EVIDENCE/screen.png"'
            )
            init_temp_git_repo(repo, make_features_document(("picks",), journey_run=journey_cmd))

            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    release_id="rel-1",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok1"),),
                )
            )
            res2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.2",
                    release_id="rel-2",
                    build_commands=(_stub_build_command("0.1.16-shadow.2", "v2"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok2"),),
                )
            )
            assert res1.staged_release is not None and res2.staged_release is not None

            # Single atomic source of truth: no separate channel/current symlink
            self.assertFalse((shadow / "channel" / "current").exists())
            self.assertFalse((shadow / "channel" / "current").is_symlink())
            self.assertTrue((shadow / "channel" / "current-release.json").is_file())

            # Tamper with staged log file in rel-1 -> verify & rollback must fail closed
            staged_log = res1.staged_release.evidence_dir / "logs" / "repo-checks" / "00-repo-check.log"
            orig_log = staged_log.read_bytes()
            staged_log.write_bytes(b"tampered-log\n")
            with self.assertRaises(EvidenceError):
                verify_channel(shadow_root=shadow, release_id="rel-1")
            with self.assertRaises(EvidenceError):
                rollback_channel(shadow_root=shadow)
            self.assertEqual(channel_status(shadow_root=shadow)["activeReleaseId"], "rel-2")
            staged_log.write_bytes(orig_log)

            # Tamper with staged screenshot in rel-1 -> verify & rollback must fail closed
            staged_png = res1.staged_release.evidence_dir / "journeys" / "picks" / "picks" / "screen.png"
            orig_png = staged_png.read_bytes()
            staged_png.write_bytes(b"tampered-png-bytes")
            with self.assertRaises(EvidenceError):
                verify_channel(shadow_root=shadow, release_id="rel-1")
            with self.assertRaises(EvidenceError):
                rollback_channel(shadow_root=shadow)
            self.assertEqual(channel_status(shadow_root=shadow)["activeReleaseId"], "rel-2")
            staged_png.write_bytes(orig_png)

            # Once intact, rollback succeeds
            rolled = rollback_channel(shadow_root=shadow)
            self.assertEqual(rolled["activeReleaseId"], "rel-1")

    def test_rollback_history_walks_backwards_without_oscillating(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-rb-walk-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            for idx in (1, 2, 3):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version=f"0.1.16-shadow.{idx}",
                        release_id=f"rel-{idx}",
                        build_commands=(_stub_build_command(f"0.1.16-shadow.{idx}", f"v{idx}"),),
                        repo_check_commands=(CommandSpec(name="repo-check", run=f"echo ok{idx}"),),
                    )
                )

            self.assertEqual(
                channel_status(shadow_root=shadow)["history"], ["rel-1", "rel-2", "rel-3"]
            )

            rb1 = rollback_channel(shadow_root=shadow)
            self.assertEqual(rb1["activeReleaseId"], "rel-2")
            self.assertEqual(rb1["history"], ["rel-1", "rel-2"])

            rb2 = rollback_channel(shadow_root=shadow)
            self.assertEqual(rb2["activeReleaseId"], "rel-1")
            self.assertEqual(rb2["history"], ["rel-1"])

            # Must not oscillate back to rel-2 or rel-3
            with self.assertRaises(ChannelError):
                rollback_channel(shadow_root=shadow)
            self.assertEqual(channel_status(shadow_root=shadow)["activeReleaseId"], "rel-1")

    def test_recheck_clean_source_sha_after_commands(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-recheck-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            # Command dirties the working tree -> must fail closed before staging
            with self.assertRaises(TreeValidationError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        release_id="rel-dirty",
                        build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                        repo_check_commands=(
                            CommandSpec(name="dirty-check", run="echo mutated > leaked.txt"),
                        ),
                    )
                )
            self.assertIsNone(channel_status(shadow_root=shadow)["activeReleaseId"])
            (repo / "leaked.txt").unlink()

            # Command advances HEAD -> must fail closed before staging
            with self.assertRaises(TreeValidationError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.2",
                        release_id="rel-moved-head",
                        build_commands=(_stub_build_command("0.1.16-shadow.2", "v2"),),
                        repo_check_commands=(
                            CommandSpec(
                                name="move-head",
                                run='git commit --allow-empty -q -m "unexpected head move"',
                            ),
                        ),
                    )
                )
            self.assertIsNone(channel_status(shadow_root=shadow)["activeReleaseId"])

    def test_bounded_timeout_and_process_group_cleanup(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-timeout-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            pid_file = root / "child.pid"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            hang_cmd = f"sleep 30 & echo $! > {shlex.quote(str(pid_file))}; wait"
            with self.assertRaises(CommandExecutionError) as ctx:
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                        repo_check_commands=(CommandSpec(name="hang-check", run=hang_cmd),),
                        check_timeout_seconds=0.3,
                    )
                )
            self.assertIn("timed out", str(ctx.exception))
            self.assertTrue(pid_file.is_file())
            child_pid = int(pid_file.read_text(encoding="utf-8").strip())
            with self.assertRaises(ProcessLookupError):
                os.kill(child_pid, 0)

    def _run_with_heartbeat(
        self, root: Path, run: str, *, timeout: float, heartbeat: float | None
    ) -> dict[str, object]:
        return pipeline._run_shell_command(
            repo_root=root,
            command=CommandSpec(name="slow-check", run=run),
            env=dict(os.environ),
            log_path=root / "slow.log",
            evidence_dir=root,
            timeout_seconds=timeout,
            heartbeat_seconds=heartbeat,
        )

    def test_heartbeat_reports_progress_without_log_content(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-heartbeat-") as tmp:
            root = Path(tmp)

            class ReleasingOutput(io.StringIO):
                """Lets the command finish once a flushed heartbeat has seen its output."""

                def flush(self) -> None:
                    if " 13 log bytes" in self.getvalue():
                        (root / "release").touch()

            wait_for_release = "printf private-value; until [ -e release ]; do sleep 0.02; done"
            with redirect_stdout(ReleasingOutput()) as output:
                record = self._run_with_heartbeat(
                    root, wait_for_release, timeout=30, heartbeat=0.05
                )
            self.assertEqual(record["exitCode"], 0)
            self.assertEqual((root / "slow.log").read_text(), "private-value")
            for line in output.getvalue().splitlines():
                self.assertRegex(
                    line, r"^Still running slow-check: \d+s elapsed, (0|13) log bytes$"
                )

            for heartbeat in (None, 0):
                with self.subTest(heartbeat=heartbeat), redirect_stdout(io.StringIO()) as output:
                    self._run_with_heartbeat(root, "sleep 0.2", timeout=30, heartbeat=heartbeat)
                    self.assertEqual(output.getvalue(), "")

    def test_heartbeat_keeps_the_absolute_timeout_and_group_cleanup(self) -> None:
        for heartbeat, beats in ((0.1, True), (60, False)):
            with (
                self.subTest(heartbeat=heartbeat),
                tempfile.TemporaryDirectory(prefix="mipmap-heartbeat-") as tmp,
                redirect_stdout(io.StringIO()) as output,
            ):
                root = Path(tmp)
                with self.assertRaisesRegex(CommandExecutionError, "timed out after 1s"):
                    self._run_with_heartbeat(
                        root, "echo $$; sleep 30 & wait", timeout=1, heartbeat=heartbeat
                    )
                self.assertEqual("Still running" in output.getvalue(), beats)
                pgid = int((root / "slow.log").read_text())
                self.assertFalse(pipeline._process_group_alive(pgid))

    def test_default_checks_compare_with_the_verified_upstream_commit(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-upstream-") as tmp:
            root = Path(tmp)
            repo, upstream = root / "repo", root / "upstream"

            def git(cwd: Path, *args: str) -> str:
                return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()

            released = init_temp_git_repo(repo, make_features_document(("picks",)))
            (repo / "mipmap/upstream.json").write_text(
                json.dumps({"version": "0.1.17", "commit": released})
            )
            git(repo, "add", ".")
            git(repo, "commit", "-q", "-m", "merge 0.1.17")
            head = git(repo, "rev-parse", "HEAD")
            git(root, "clone", "-q", str(repo), str(upstream))
            config = PipelineConfig(
                repo_root=repo,
                shadow_root=root / "shadow",
                build_version="0.1.17",
                build_commands=(CommandSpec(name="build", run="echo reached the build; exit 1"),),
            )
            with patch.object(pipeline, "UPSTREAM", str(upstream), create=True):
                plan = run_pipeline(replace(config, dry_run=True)).plan
                self.assertTrue(plan["repoChecks"][0]["run"].endswith(f"check:changed {released}"))
                for published, local, refusal in (
                    (head, None, "Upstream tag"),
                    (released, head, "Checkout tag"),
                    (released, None, None),
                    (released, released, None),
                ):
                    with self.subTest(published=published, local=local):
                        git(upstream, "tag", "-f", "v0.1.17", published)
                        git(repo, "tag", "-f", "v0.1.17", local or head)
                        if local is None:
                            git(repo, "tag", "-d", "v0.1.17")
                        with self.assertRaisesRegex(
                            ManifestError if refusal else CommandExecutionError,
                            refusal or "build",
                        ):
                            run_pipeline(config)

    def test_truthful_check_cache_hit_tracking_and_default_check_changed(self) -> None:
        default_cmds = default_repo_check_commands("0.1.16")
        self.assertEqual(len(default_cmds), 1)
        self.assertEqual(
            default_cmds[0].run,
            '. "$T3_PATCHER_ENV" && pnpm exec vp run check:changed v0.1.16',
        )

        with tempfile.TemporaryDirectory(prefix="mipmap-cache-truth-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            doc = {
                "schemaVersion": 1,
                "features": [
                    make_feature_entry(
                        "picks",
                        check_run='echo "patcher/check: all 2 test file(s) already passed in check:changed (deadbeef1234)."',
                    ),
                    make_feature_entry(
                        "thread-tags",
                        check_run='echo "executed fresh test suite"',
                    ),
                ],
            }
            init_temp_git_repo(repo, doc)

            res = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    release_id="rel-cache-1",
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(
                        CommandSpec(
                            name="changed-files",
                            run='printf "check:changed summary\\n  cache: hit\\n"',
                        ),
                    ),
                )
            )
            checks_data = json.loads((res.evidence_dir / "checks.json").read_text(encoding="utf-8"))
            summary_data = json.loads(
                (res.evidence_dir / "summary.json").read_text(encoding="utf-8")
            )
            self.assertTrue(checks_data["repoChecks"][0]["cacheHit"])
            self.assertEqual(checks_data["repoChecks"][0]["cacheStatus"], "hit")
            self.assertTrue(checks_data["featureChecks"][0]["cacheHit"])
            self.assertFalse(checks_data["featureChecks"][1]["cacheHit"])
            self.assertEqual(checks_data["featureChecks"][1]["cacheStatus"], "miss")
            expected_summary = {
                "repoChecksTotal": 1,
                "repoChecksCacheHits": 1,
                "featureChecksTotal": 2,
                "featureChecksCacheHits": 1,
                "totalChecks": 3,
                "totalCacheHits": 2,
                "executedFresh": 1,
            }
            self.assertEqual(checks_data["cacheSummary"], expected_summary)
            self.assertEqual(summary_data["checkCacheSummary"], expected_summary)

    def test_allow_dirty_plan_only_and_verified_source_enforced_at_stage(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-stage-verify-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            head = init_temp_git_repo(repo, make_features_document(("picks",)))

            res = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    stage=False,
                    build_commands=(_stub_build_command("0.1.16-shadow.1", "v1"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            assert res.built_app_path is not None
            catalog = load_feature_catalog(repo)

            # Programmatic run_pipeline rejects require_clean_tree=False unless dry_run=True
            with self.assertRaises(PolicyViolationError):
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        require_clean_tree=False,
                        dry_run=False,
                    )
                )

            # CLI rejects --allow-dirty on run and stage, but permits it on plan
            for forbidden_argv in (
                [
                    "run",
                    "--repo-root",
                    str(repo),
                    "--shadow-root",
                    str(shadow),
                    "--build-version",
                    "0.1.16-shadow.1",
                    "--allow-dirty",
                ],
                [
                    "stage",
                    "--repo-root",
                    str(repo),
                    "--shadow-root",
                    str(shadow),
                    "--app",
                    str(res.built_app_path),
                    "--evidence-dir",
                    str(res.evidence_dir),
                    "--allow-dirty",
                ],
            ):
                err = io.StringIO()
                with redirect_stderr(err):
                    rc = cli.main(forbidden_argv)
                self.assertEqual(rc, 2)
                self.assertIn("PolicyViolationError", err.getvalue())

            # Dirty tree: plan --allow-dirty succeeds, but stage_and_promote and CLI stage fail closed
            dirty_file = repo / "uncommitted.txt"
            dirty_file.write_text("dirty\n", encoding="utf-8")

            plan_out = io.StringIO()
            with redirect_stdout(plan_out):
                rc = cli.main(
                    [
                        "plan",
                        "--repo-root",
                        str(repo),
                        "--shadow-root",
                        str(shadow),
                        "--build-version",
                        "0.1.16-shadow.1",
                        "--allow-dirty",
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertFalse(json.loads(plan_out.getvalue())["repoClean"])

            with self.assertRaises(TreeValidationError):
                stage_and_promote(
                    repo_root=repo,
                    shadow_root=shadow,
                    app_path=res.built_app_path,
                    evidence_dir=res.evidence_dir,
                    catalog=catalog,
                    repo_head=head,
                    release_id="rel-dirty-direct",
                    expected_version="0.1.16-shadow.1",
                )

            err_dirty_stage = io.StringIO()
            with redirect_stderr(err_dirty_stage):
                rc = cli.main(
                    [
                        "stage",
                        "--repo-root",
                        str(repo),
                        "--shadow-root",
                        str(shadow),
                        "--app",
                        str(res.built_app_path),
                        "--evidence-dir",
                        str(res.evidence_dir),
                        "--expected-version",
                        "0.1.16-shadow.1",
                        "--release-id",
                        "rel-dirty-cli",
                    ]
                )
            self.assertEqual(rc, 2)
            self.assertIn("TreeValidationError", err_dirty_stage.getvalue())
            dirty_file.unlink()

            # Mismatched expected HEAD fails closed at stage
            with self.assertRaises(TreeValidationError):
                stage_and_promote(
                    repo_root=repo,
                    shadow_root=shadow,
                    app_path=res.built_app_path,
                    evidence_dir=res.evidence_dir,
                    catalog=catalog,
                    repo_head="0" * 40,
                    release_id="rel-bad-head",
                    expected_version="0.1.16-shadow.1",
                )

            # Clean verified source with matching --expected-head succeeds at CLI stage
            stage_out = io.StringIO()
            with redirect_stdout(stage_out):
                rc = cli.main(
                    [
                        "stage",
                        "--repo-root",
                        str(repo),
                        "--shadow-root",
                        str(shadow),
                        "--app",
                        str(res.built_app_path),
                        "--evidence-dir",
                        str(res.evidence_dir),
                        "--expected-head",
                        head,
                        "--expected-version",
                        "0.1.16-shadow.1",
                        "--release-id",
                        "rel-verified-stage",
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(stage_out.getvalue())["releaseId"], "rel-verified-stage")


if __name__ == "__main__":
    unittest.main()
