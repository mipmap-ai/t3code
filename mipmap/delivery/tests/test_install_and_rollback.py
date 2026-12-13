from __future__ import annotations

import io
import json
import shlex
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from mipmap.delivery import cli
from mipmap.delivery.errors import IdentityError, InstallError, IntegrityError
from mipmap.delivery.features_adapter import CommandSpec
from mipmap.delivery.identity import verify_app_codesign, verify_app_identity
from mipmap.delivery.install import install_release, install_status, rollback_install
from mipmap.delivery.integrity import compute_bundle_manifest
from mipmap.delivery.pipeline import PipelineConfig, run_pipeline
from mipmap.delivery.tests.fixtures import (
    EIGHTEEN_FEATURE_IDS,
    SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE,
    ad_hoc_codesign_app,
    create_fake_app_bundle,
    init_temp_git_repo,
    make_features_document,
)


def _signed_stub_build_command(
    short_version: str,
    payload_tag: str,
    *,
    require_public_connect: bool = True,
    codesign: bool = True,
) -> CommandSpec:
    python_exe = shlex.quote(sys.executable)
    script = (
        "import os, plistlib, subprocess; from pathlib import Path; "
        f"req = {require_public_connect!r}; "
        "assert (not req) or ("
        "os.environ.get('T3CODE_RELAY_URL') == 'https://relay.t3.codes' and "
        "os.environ.get('T3CODE_CLERK_JWT_TEMPLATE') == 't3-relay' and "
        "os.environ.get('T3CODE_CLERK_PUBLISHABLE_KEY', '').startswith('pk_live_') and "
        "bool(os.environ.get('T3CODE_CLERK_CLI_OAUTH_CLIENT_ID'))"
        "), 'missing public Connect env in build'; "
        "out = Path(os.environ['MIPMAP_BUILD_OUTPUT_DIR']) / 'mac-arm64' / 'Ultra.app'; "
        "(out / 'Contents' / 'MacOS').mkdir(parents=True, exist_ok=True); "
        "(out / 'Contents' / 'Resources').mkdir(parents=True, exist_ok=True); "
        f"plist = {{'CFBundleIdentifier': 'com.mipmap.desktop.shadow', 'CFBundleName': 'Ultra', "
        f"'CFBundleDisplayName': 'Ultra', 'CFBundleShortVersionString': {short_version!r}, "
        f"'CFBundleVersion': {short_version!r}, 'CFBundleExecutable': 'Ultra', "
        "'CFBundlePackageType': 'APPL'}; "
        "(out / 'Contents' / 'Info.plist').write_bytes(plistlib.dumps(plist)); "
        "exe = out / 'Contents' / 'MacOS' / 'Ultra'; "
        f"exe.write_bytes(b'#!/bin/sh\\n# {payload_tag}\\nexit 0\\n'); exe.chmod(0o755); "
        f"(out / 'Contents' / 'Resources' / 'app.asar').write_bytes(b'payload-{payload_tag}'); "
        f"subprocess.run(['/usr/bin/codesign', '--force', '--deep', '--sign', '-', str(out)], check=True) if {codesign!r} else None"
    )
    return CommandSpec(
        name=f"stub-build-{payload_tag}",
        run=f'. "$T3_PATCHER_ENV" && {python_exe} -c {shlex.quote(script)}',
    )


def _init_18_feature_repo_with_connect(repo: Path) -> str:
    doc = make_features_document(
        EIGHTEEN_FEATURE_IDS,
        check_run=(
            '. "$T3_PATCHER_ENV" && '
            'test -z "${T3CODE_CLERK_PUBLISHABLE_KEY:-}" && '
            'echo check-ok'
        ),
    )
    doc["generatedBy"] = "import_mipmap.py"
    init_temp_git_repo(repo, doc)

    # Add .env.example with public Connect values and a stub feature-controls journey script.
    (repo / ".env.example").write_text(SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE, encoding="utf-8")
    fc_script = repo / "patcher" / "journeys" / "feature-controls.mjs"
    fc_script.parent.mkdir(parents=True, exist_ok=True)
    fc_script.write_text(
        "import fs from 'node:fs';\n"
        "import path from 'node:path';\n"
        "if (process.env.T3CODE_CLERK_PUBLISHABLE_KEY) process.exit(2);\n"
        "const evDir = process.env.T3_PATCHER_EVIDENCE;\n"
        "fs.mkdirSync(evDir, { recursive: true });\n"
        "fs.writeFileSync(path.join(evDir, 'feature-controls.txt'), 'ok\\n');\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "."], cwd=str(repo), check=True)
    subprocess.run(
        ["git", "commit", "-q", "-m", "add .env.example and feature-controls stub"],
        cwd=str(repo),
        check=True,
    )
    return subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(repo),
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


class InstallAndRollbackTests(unittest.TestCase):
    def test_18_feature_release_install_atomic_swap_and_rollback_cli(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-install-e2e-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            apps_dir = root / "Applications"
            apps_dir.mkdir()
            target_app = apps_dir / "Ultra.app"
            head = _init_18_feature_repo_with_connect(repo)

            # Release 1: 18 features + feature-controls journey + public Connect from .env.example
            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16",
                    expected_head_commit=head,
                    expected_feature_count=18,
                    release_id="ultra-rel-1",
                    public_connect="required",
                    build_commands=(_signed_stub_build_command("0.1.16", "v1"),),
                    repo_check_commands=(
                        CommandSpec(
                            name="repo-check",
                            run='. "$T3_PATCHER_ENV" && test -z "${T3CODE_CLERK_PUBLISHABLE_KEY:-}" && echo ok',
                        ),
                    ),
                )
            )
            self.assertEqual(res1.feature_count, 18)
            self.assertIsNotNone(res1.staged_release)
            assert res1.staged_release is not None
            build_meta = json.loads((res1.evidence_dir / "build.json").read_text(encoding="utf-8"))
            self.assertEqual(build_meta["publicConnectSource"], ".env.example")
            self.assertEqual(len(build_meta["publicConnectKeys"]), 4)
            journeys_meta = json.loads(
                (res1.evidence_dir / "journeys.json").read_text(encoding="utf-8")
            )
            self.assertEqual(len(journeys_meta["journeys"]), 19)
            self.assertTrue(
                any(j["name"] == "feature-controls" for j in journeys_meta["journeys"])
            )

            # Explicit CLI fresh install of v1 into temp Applications/Ultra.app
            out_i1 = io.StringIO()
            with redirect_stdout(out_i1):
                rc = cli.main(
                    [
                        "install",
                        "--shadow-root",
                        str(shadow),
                        "--target-app",
                        str(target_app),
                    ]
                )
            self.assertEqual(rc, 0)
            i1 = json.loads(out_i1.getvalue())
            self.assertTrue(i1["installed"])
            self.assertEqual(i1["releaseId"], "ultra-rel-1")
            self.assertEqual(i1["bundleSha256"], res1.bundle_sha256)
            self.assertIsNone(i1["fallbackId"])
            self.assertEqual(compute_bundle_manifest(target_app).bundle_sha256, res1.bundle_sha256)
            verify_app_codesign(target_app)

            # Release 2: upgrade to v2 (atomic swap preserving v1 as verified fallback)
            res2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.17",
                    expected_head_commit=head,
                    expected_feature_count=18,
                    release_id="ultra-rel-2",
                    public_connect="required",
                    build_commands=(_signed_stub_build_command("0.1.17", "v2"),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            self.assertNotEqual(res1.bundle_sha256, res2.bundle_sha256)

            out_i2 = io.StringIO()
            with redirect_stdout(out_i2):
                rc = cli.main(
                    [
                        "install",
                        "--shadow-root",
                        str(shadow),
                        "--target-app",
                        str(target_app),
                    ]
                )
            self.assertEqual(rc, 0)
            i2 = json.loads(out_i2.getvalue())
            self.assertEqual(i2["releaseId"], "ultra-rel-2")
            self.assertEqual(i2["bundleSha256"], res2.bundle_sha256)
            self.assertIsNotNone(i2["fallbackId"])
            self.assertEqual(i2["fallbackBundleSha256"], res1.bundle_sha256)
            self.assertEqual(compute_bundle_manifest(target_app).bundle_sha256, res2.bundle_sha256)
            self.assertEqual(verify_app_identity(target_app).short_version, "0.1.17")
            verify_app_codesign(target_app)

            # install-status reports active v2 and preserved fallback
            out_st = io.StringIO()
            with redirect_stdout(out_st):
                rc = cli.main(
                    [
                        "install-status",
                        "--shadow-root",
                        str(shadow),
                        "--target-app",
                        str(target_app),
                    ]
                )
            self.assertEqual(rc, 0)
            st = json.loads(out_st.getvalue())
            self.assertTrue(st["targetExists"])
            self.assertFalse(st["targetRunning"])
            self.assertEqual(st["targetIdentity"]["shortVersion"], "0.1.17")
            self.assertIn(i2["fallbackId"], st["availableFallbacks"])

            # Explicit CLI rollback-install atomically restores v1
            out_rb = io.StringIO()
            with redirect_stdout(out_rb):
                rc = cli.main(
                    [
                        "rollback-install",
                        "--shadow-root",
                        str(shadow),
                        "--target-app",
                        str(target_app),
                    ]
                )
            self.assertEqual(rc, 0)
            rb = json.loads(out_rb.getvalue())
            self.assertEqual(rb["activeBundleSha256"], res1.bundle_sha256)
            self.assertEqual(rb["activeReleaseId"], "ultra-rel-1")
            self.assertEqual(compute_bundle_manifest(target_app).bundle_sha256, res1.bundle_sha256)
            self.assertEqual(verify_app_identity(target_app).short_version, "0.1.16")
            verify_app_codesign(target_app)

            # No leftover staging directories in Applications/
            leftovers = [p.name for p in apps_dir.iterdir()]
            self.assertEqual(leftovers, ["Ultra.app"])

    def test_refuses_install_and_rollback_while_app_is_running(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-running-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            apps_dir = root / "Applications"
            apps_dir.mkdir()
            target_app = apps_dir / "Ultra.app"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16",
                    release_id="rel-1",
                    build_commands=(_signed_stub_build_command("0.1.16", "v1", require_public_connect=False),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            install_release(shadow_root=shadow, target_app=target_app)

            run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.17",
                    release_id="rel-2",
                    build_commands=(_signed_stub_build_command("0.1.17", "v2", require_public_connect=False),),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )

            # Upgrade to v2 while stopped so a preserved v1 fallback exists
            install_release(shadow_root=shadow, target_app=target_app)

            # Spawn a real sleeping process executing inside target_app/Contents/MacOS/Ultra
            exe = target_app / "Contents" / "MacOS" / "Ultra"
            exe.write_bytes(b"#!/bin/sh\nsleep 30\n")
            exe.chmod(0o755)
            proc = subprocess.Popen([str(exe)])
            try:
                status = install_status(shadow_root=shadow, target_app=target_app)
                self.assertTrue(status["targetRunning"])
                self.assertIn(proc.pid, status["runningPids"])

                with self.assertRaisesRegex(InstallError, "currently running"):
                    install_release(shadow_root=shadow, target_app=target_app)

                with self.assertRaisesRegex(InstallError, "currently running"):
                    rollback_install(shadow_root=shadow, target_app=target_app)

                # CLI also exits non-zero (2) with InstallError
                err = io.StringIO()
                with redirect_stderr(err):
                    rc = cli.main(
                        [
                            "install",
                            "--shadow-root",
                            str(shadow),
                            "--target-app",
                            str(target_app),
                        ]
                    )
                self.assertEqual(rc, 2)
                self.assertIn("InstallError", err.getvalue())
            finally:
                proc.terminate()
                proc.wait(timeout=5)

    def test_refuses_unsigned_tampered_or_non_ultra_target_and_tampered_fallback(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-install-neg-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            apps_dir = root / "Applications"
            apps_dir.mkdir()
            target_app = apps_dir / "Ultra.app"
            init_temp_git_repo(repo, make_features_document(("picks",)))

            # Unsigned release must fail codesign verification on install
            run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16",
                    release_id="rel-unsigned",
                    build_commands=(
                        _signed_stub_build_command(
                            "0.1.16", "unsigned", require_public_connect=False, codesign=False
                        ),
                    ),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            with self.assertRaises(IntegrityError):
                install_release(shadow_root=shadow, target_app=target_app)
            self.assertFalse(target_app.exists())

            # Signed release fails if existing target_app is a non-Ultra bundle
            res1 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16",
                    release_id="rel-signed-1",
                    build_commands=(
                        _signed_stub_build_command(
                            "0.1.16", "s1", require_public_connect=False, codesign=True
                        ),
                    ),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            create_fake_app_bundle(
                apps_dir,
                app_name="Ultra.app",
                bundle_id="com.example.other",
                bundle_name="Other",
                display_name="Other",
                executable_name="Other",
            )
            with self.assertRaises(IdentityError):
                install_release(shadow_root=shadow, target_app=target_app)

            # Remove unrelated app, install v1 cleanly, then fail rollback with no fallback
            import shutil

            shutil.rmtree(target_app)
            install_release(shadow_root=shadow, target_app=target_app)
            with self.assertRaisesRegex(InstallError, "no preserved fallback"):
                rollback_install(shadow_root=shadow, target_app=target_app)

            # Upgrade to v2 so v1 fallback exists, then tamper with v1 fallback on disk
            res2 = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.17",
                    release_id="rel-signed-2",
                    build_commands=(
                        _signed_stub_build_command(
                            "0.1.17", "s2", require_public_connect=False, codesign=True
                        ),
                    ),
                    repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                )
            )
            i2 = install_release(shadow_root=shadow, target_app=target_app)
            assert i2.fallback_id is not None

            installed_file = target_app / "Contents" / "Resources" / "app.asar"
            original = installed_file.read_bytes()
            installed_file.write_bytes(b"external change")
            with self.assertRaises(IntegrityError):
                rollback_install(shadow_root=shadow, target_app=target_app)
            self.assertEqual(installed_file.read_bytes(), b"external change")
            installed_file.write_bytes(original)
            fb_asar = (
                shadow
                / "install"
                / "fallbacks"
                / i2.fallback_id
                / "Ultra.app"
                / "Contents"
                / "Resources"
                / "app.asar"
            )
            fb_asar.write_bytes(b"tampered-fallback")
            with self.assertRaises(IntegrityError):
                rollback_install(shadow_root=shadow, target_app=target_app)

            # Target app must remain untouched at v2
            self.assertEqual(compute_bundle_manifest(target_app).bundle_sha256, res2.bundle_sha256)
            self.assertNotEqual(res1.bundle_sha256, res2.bundle_sha256)


if __name__ == "__main__":
    unittest.main()
