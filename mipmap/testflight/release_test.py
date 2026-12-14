from __future__ import annotations

import datetime
import io
import json
import os
import plistlib
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any

from mipmap.delivery.identity import SourceTreeState
from mipmap.testflight import ios, packaging, release

FIXED_NOW = datetime.datetime(2026, 12, 13, 15, 0, 0, tzinfo=datetime.timezone.utc)
REV_A = "a" * 40
REV_B = "b" * 40
TEST_TEAM_ID = "AB12CD34EF"
TEST_ISSUER_ID = "12345678-1234-5678-1234-567812345678"
TEST_API_KEY_ID = "K9X8Y7Z6W5"

VALID_ENV_EXAMPLE = (
    "T3CODE_RELAY_URL=https://relay.mipmap.ai\n"
    "T3CODE_CLERK_JWT_TEMPLATE=ultra-connect\n"
    "T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_example_public_key_1234567890\n"
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_client_12345\n"
)


def _write_synthetic_mac_profile(
    path: Path,
    *,
    name: str = "Ultra Mac",
    team_id: str = TEST_TEAM_ID,
    bundle_id: str = "ai.mipmap.ultra",
    expired: bool = False,
) -> Path:
    exp = FIXED_NOW - datetime.timedelta(days=1) if expired else FIXED_NOW + datetime.timedelta(days=180)
    plist_dict = {
        "Name": name,
        "UUID": "11111111-2222-3333-4444-555555555555",
        "TeamName": "Mipmap Inc.",
        "TeamIdentifier": [team_id],
        "Platform": ["OSX"],
        "ExpirationDate": exp,
        "Entitlements": {
            "com.apple.application-identifier": f"{team_id}.{bundle_id}",
            "com.apple.developer.team-identifier": team_id,
            "com.apple.security.application-groups": [f"{team_id}.{bundle_id}"],
            "beta-reports-active": True,
        },
    }
    xml_bytes = plistlib.dumps(plist_dict, fmt=plistlib.FMT_XML)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x30\x82\x01\x00SYNTHETIC" + xml_bytes + b"TRAILER\x00")
    return path


class _SimulatedWorkspace:
    def __init__(self, root: Path, *, mac_profile_name: str = "Ultra Mac") -> None:
        self.root = root.resolve()
        self.repo_root = self.root / "repo"
        self.repo_root.mkdir(parents=True, exist_ok=True)
        (self.repo_root / "apps" / "mobile").mkdir(parents=True, exist_ok=True)
        (self.repo_root / "ultra").write_text("#!/usr/bin/env python3\n", encoding="utf-8")
        (self.repo_root / ".env.example").write_text(VALID_ENV_EXAMPLE, encoding="utf-8")

        self.external_dir = self.root / "external"
        self.state_dir = self.external_dir / "state"
        self.work_dir = self.external_dir / "work"
        self.keys_dir = self.external_dir / "private_keys"
        self.keys_dir.mkdir(parents=True, exist_ok=True)
        (self.keys_dir / f"AuthKey_{TEST_API_KEY_ID}.p8").write_text(
            "-----BEGIN PRIVATE KEY-----\nSIMULATED-KEY-DO-NOT-PRINT\n-----END PRIVATE KEY-----\n",
            encoding="utf-8",
        )

        self.keychain_path = self.external_dir / "ultra-testflight.keychain-db"
        self.keychain_path.write_bytes(b"simulated-keychain")

        self.mac_profile_path = _write_synthetic_mac_profile(
            self.external_dir / "Ultra_Mac.provisionprofile",
            name=mac_profile_name,
        )

        self.settings_path = self.external_dir / "settings.json"
        self.write_settings({})

    def write_settings(self, overrides: dict[str, Any]) -> None:
        payload: dict[str, Any] = {
            "teamId": TEST_TEAM_ID,
            "apiIssuerId": TEST_ISSUER_ID,
            "apiKeyId": TEST_API_KEY_ID,
            "apiPrivateKeysDir": str(self.keys_dir),
            "keychainPath": str(self.keychain_path),
            "macProvisioningProfile": str(self.mac_profile_path),
            "macProfileName": "Ultra Mac",
            "iosMainProfile": "Ultra iOS",
            "iosWidgetProfile": "Ultra Widgets",
            "iosSharingProfile": "Ultra Share",
            "minBuildNumber": 1,
        }
        payload.update(overrides)
        self.settings_path.parent.mkdir(parents=True, exist_ok=True)
        self.settings_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


class _SimulatedHarness:
    def __init__(
        self,
        *,
        head_commit: str = REV_A,
        published_head: str = REV_A,
        is_clean: bool = True,
        fail_ios_archive: bool = False,
        altool_results: dict[str, release.CommandResult] | None = None,
    ) -> None:
        self.head_commit = head_commit
        self.published_head = published_head
        self.is_clean = is_clean
        self.fail_ios_archive = fail_ios_archive
        self.altool_results = dict(altool_results or {})
        self.calls: list[dict[str, Any]] = []
        self.packaging_configs: list[packaging.MasPackagingConfig] = []

    def adapters(self) -> release.ReleaseAdapters:
        return release.ReleaseAdapters(
            run_command=self._run_command,
            run_macos_packaging=self._run_macos_packaging,
            sync_ios_versions=self._sync_ios_versions,
            audit_ios_project=self._audit_ios_project,
            validate_tree=self._validate_tree,
            now_utc=lambda: FIXED_NOW,
        )

    def _sync_ios_versions(
        self,
        ios_dir: Path,
        config: ios.UltraIosTestFlightConfig,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "kind": "ios-sync-versions",
                "version": config.version,
                "buildNumber": config.build_number,
            }
        )
        return {"updatedTargets": ["Ultra", "ExpoWidgetsTarget", "expo-sharing-extension"]}

    def _validate_tree(
        self,
        repo_root: Path,
        expected_head_commit: str | None,
    ) -> SourceTreeState:
        if (repo_root / ".env").exists():
            raise release.GateError("source tree contains forbidden active dotenv file(s): .env")
        if expected_head_commit is not None and self.head_commit != expected_head_commit:
            raise release.GateError(
                f"HEAD {self.head_commit} != expected {expected_head_commit}"
            )
        return SourceTreeState(
            repo_root=repo_root,
            head_commit=self.head_commit,
            is_clean=self.is_clean,
        )

    def _run_macos_packaging(self, config: packaging.MasPackagingConfig) -> dict[str, Any]:
        self.packaging_configs.append(config)
        self.calls.append(
            {
                "kind": "macos-packaging",
                "mode": config.mode.value,
                "bundleId": config.bundle_id,
                "shortVersion": config.short_version,
                "buildNumber": config.build_number,
                "keychain": str(config.signing.keychain_path),
                "profile": str(config.signing.provisioning_profile),
            }
        )
        dist_dir = config.output_dir / "dist"
        dist_dir.mkdir(parents=True, exist_ok=True)
        pkg_path = dist_dir / f"Ultra-{config.short_version}-{config.build_number}.pkg"
        pkg_path.write_bytes(b"simulated-mas-pkg")
        receipt_path = config.output_dir / "mas-packaging-receipt.json"
        receipt_path.write_text("{}", encoding="utf-8")
        return {
            "uploadEligible": True,
            "pkgPath": str(pkg_path),
            "receiptPath": str(receipt_path),
        }

    def _audit_ios_project(
        self,
        ios_dir: Path,
        config: ios.UltraIosTestFlightConfig,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "kind": "ios-audit",
                "bundleId": config.bundle_id,
                "version": config.version,
                "buildNumber": config.build_number,
                "signingStyle": config.signing_style,
                "profiles": (
                    config.main_profile,
                    config.widget_profile,
                    config.sharing_profile,
                ),
            }
        )
        return {"ok": True, "errors": []}

    def _run_command(
        self,
        argv: list[str],
        *,
        cwd: Path,
        env: dict[str, str] | None,
        timeout_seconds: float,
    ) -> release.CommandResult:
        cmd = list(argv)
        self.calls.append(
            {
                "kind": "cmd",
                "argv": cmd,
                "cwd": str(cwd),
                "env": dict(env) if env is not None else None,
            }
        )

        if cmd[:1] == ["git"] and "rev-parse" in cmd:
            return release.CommandResult(returncode=0, stdout=f"{self.published_head}\n")

        if len(cmd) >= 3 and Path(cmd[1]).name == "ultra" and cmd[2] in ("build", "verify"):
            return release.CommandResult(returncode=0, stdout=f"ultra {cmd[2]} ok\n")

        if cmd[:3] == ["pnpm", "exec", "expo"]:
            return release.CommandResult(returncode=0, stdout="expo prebuild ok\n")

        if cmd[:2] == ["pod", "install"]:
            return release.CommandResult(returncode=0, stdout="pod install ok\n")

        if cmd[:1] == ["xcodebuild"] and "archive" in cmd:
            if not env or env.get("ULTRA_IOS_TESTFLIGHT") != "1" or not env.get("T3CODE_RELAY_URL"):
                raise AssertionError("Archive must have the Ultra variant and public Connect configuration")
            if self.fail_ios_archive:
                return release.CommandResult(returncode=65, stderr="simulated archive error\n")
            return release.CommandResult(returncode=0, stdout="archive ok\n")

        if cmd[:1] == ["xcodebuild"] and "-exportArchive" in cmd:
            export_idx = cmd.index("-exportPath") + 1
            export_dir = Path(cmd[export_idx])
            export_dir.mkdir(parents=True, exist_ok=True)
            (export_dir / "Ultra.ipa").write_bytes(b"simulated-ios-ipa")
            return release.CommandResult(returncode=0, stdout="export ok\n")

        if cmd[:2] == ["xcrun", "altool"]:
            t_idx = cmd.index("-t") + 1
            platform = cmd[t_idx]
            if platform in self.altool_results:
                return self.altool_results[platform]
            payload = {
                "tool-version": "8.0",
                "success-message": f"No errors uploading '{platform}'",
                "delivery-uuid": f"uuid-{platform}-1234",
            }
            return release.CommandResult(returncode=0, stdout=json.dumps(payload))

        return release.CommandResult(returncode=1, stderr=f"unexpected command: {cmd}")


class TestFlightReleaseTests(unittest.TestCase):
    def _assert_no_secrets(self, text: str) -> None:
        self.assertNotIn(TEST_ISSUER_ID, text)
        self.assertNotIn(TEST_API_KEY_ID, text)
        self.assertNotIn("SIMULATED-KEY-DO-NOT-PRINT", text)
        self.assertNotIn("BEGIN PRIVATE KEY", text)

    def test_plan_validates_gates_profiles_and_redacts_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            ws.write_settings({"iosNotificationProfile": "Ultra Notifications"})
            harness = _SimulatedHarness()

            plan = release.plan_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness.adapters(),
            )

            self.assertEqual(plan["schemaVersion"], release.RELEASE_SCHEMA_VERSION)
            self.assertFalse(plan["blocked"])
            self.assertEqual(plan["identity"]["bundleId"], "ai.mipmap.ultra")
            self.assertEqual(plan["identity"]["shortVersion"], "1.0.0")
            self.assertEqual(plan["identity"]["repoHead"], REV_A)
            self.assertEqual(plan["identity"]["publishedRef"], "origin/ultra")
            self.assertTrue(plan["ultraPipeline"]["required"])
            self.assertEqual(
                [c["step"] for c in plan["ultraPipeline"]["commands"]],
                ["ultra-build", "ultra-verify"],
            )
            self.assertEqual(
                plan["publicConnectKeys"],
                sorted(release.PUBLIC_CONNECT_ENV_KEYS),
            )

            # macOS signed-testflight with Ultra Mac + keychain, build 1
            mac = plan["platforms"]["macos"]
            self.assertEqual(mac["action"], "build_and_upload")
            self.assertEqual(mac["buildNumber"], "1")
            self.assertEqual(mac["packaging"]["mode"], "signed-testflight")
            self.assertEqual(mac["packaging"]["profileName"], "Ultra Mac")
            self.assertEqual(mac["packaging"]["keychainPath"], str(ws.keychain_path))

            # iOS manual profiles including the optional notification service
            ios_plat = plan["platforms"]["ios"]
            self.assertEqual(ios_plat["action"], "build_and_upload")
            self.assertEqual(ios_plat["buildNumber"], "2")
            self.assertEqual(
                ios_plat["iosPlan"]["identity"]["notificationBundleId"],
                "ai.mipmap.ultra.notifications",
            )
            export_opts = ios_plat["iosPlan"]["exportOptionsPreview"]
            self.assertEqual(export_opts["signingStyle"], "manual")
            self.assertEqual(
                export_opts["provisioningProfiles"],
                {
                    "ai.mipmap.ultra": "Ultra iOS",
                    "ai.mipmap.ultra.widgets": "Ultra Widgets",
                    "ai.mipmap.ultra.sharing": "Ultra Share",
                    "ai.mipmap.ultra.notifications": "Ultra Notifications",
                },
            )

            # Plan must not mutate state.json and must not leak secrets
            self.assertFalse((ws.state_dir / "state.json").exists())
            self._assert_no_secrets(json.dumps(plan))

    def test_gate_rejects_dirty_tree_head_mismatch_and_active_dotenv(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))

            # Dirty tree
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness(is_clean=False).adapters(),
                )

            # HEAD != origin/ultra
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness(head_commit=REV_A, published_head=REV_B).adapters(),
                )

            # Active .env file forbidden
            (ws.repo_root / ".env").write_text("SECRET=1\n", encoding="utf-8")
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness().adapters(),
                )

    def test_rejects_non_external_paths_and_wrong_mac_profile_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp), mac_profile_name="Wrong Profile")
            # Wrong profile name (must be "Ultra Mac")
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness().adapters(),
                )

            # External API_PRIVATE_KEYS_DIR inside repo must be rejected
            in_repo_keys = ws.repo_root / "keys"
            in_repo_keys.mkdir()
            (in_repo_keys / f"AuthKey_{TEST_API_KEY_ID}.p8").write_text("x", encoding="utf-8")
            ws.write_settings({"apiPrivateKeysDir": str(in_repo_keys)})
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness().adapters(),
                )

            # Upstream forbidden team ID rejected
            ws.write_settings({"teamId": "ARK85ZXQ4Z"})
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness().adapters(),
                )

    def test_unattended_run_executes_pipeline_dedups_and_increments_builds(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            harness = _SimulatedHarness(head_commit=REV_A, published_head=REV_A)

            old_secret = os.environ.get("ANTHROPIC_API_KEY")
            os.environ["ANTHROPIC_API_KEY"] = "ambient-secret-must-not-leak"
            try:
                receipt, code = release.run_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    work_dir=ws.work_dir,
                    adapters=harness.adapters(),
                )
            finally:
                if old_secret is None:
                    os.environ.pop("ANTHROPIC_API_KEY", None)
                else:
                    os.environ["ANTHROPIC_API_KEY"] = old_secret

            self.assertEqual(code, 0)
            self.assertEqual(receipt["status"], "uploaded")
            self.assertEqual(receipt["platforms"]["macos"]["status"], "uploaded")
            self.assertEqual(receipt["platforms"]["macos"]["buildNumber"], "1")
            self.assertEqual(receipt["platforms"]["ios"]["status"], "uploaded")
            self.assertEqual(receipt["platforms"]["ios"]["buildNumber"], "2")

            # Verify ordering: ./ultra build -> ./ultra verify -> macOS packaging -> macOS altool -> iOS build -> iOS altool
            non_git = [
                c for c in harness.calls
                if not (c["kind"] == "cmd" and c["argv"][:1] == ["git"])
            ]
            self.assertEqual(non_git[0]["argv"][-1], "build")
            self.assertEqual(non_git[1]["argv"][-1], "verify")
            self.assertEqual(non_git[2]["kind"], "macos-packaging")
            self.assertEqual(non_git[3]["argv"][:3], ["xcrun", "altool", "--upload-app"])
            self.assertEqual(non_git[3]["argv"][non_git[3]["argv"].index("-t") + 1], "macos")
            self.assertEqual(non_git[3]["env"]["API_PRIVATE_KEYS_DIR"], str(ws.keys_dir))
            self.assertNotIn("ANTHROPIC_API_KEY", non_git[3]["env"])

            # Verify iOS prebuild got public Connect env only and no ambient secret
            prebuild_call = next(
                c for c in non_git if c["kind"] == "cmd" and c["argv"][:3] == ["pnpm", "exec", "expo"]
            )
            self.assertEqual(prebuild_call["env"]["T3CODE_RELAY_URL"], "https://relay.mipmap.ai")
            self.assertEqual(prebuild_call["env"]["ULTRA_IOS_VERSION"], "1.0.0")
            self.assertEqual(prebuild_call["env"]["ULTRA_IOS_BUILD_NUMBER"], "2")
            self.assertEqual(prebuild_call["env"]["ULTRA_IOS_NOTIFICATION_EXTENSION"], "0")
            self.assertNotIn("ANTHROPIC_API_KEY", prebuild_call["env"])

            # Verify archive xcconfig and ExportOptions.plist written with manual profiles
            xcconfig_path = ws.work_dir / REV_A[:12] / "ios" / "build-2" / ios.ARCHIVE_XCCONFIG_NAME
            self.assertTrue(xcconfig_path.is_file())
            xcconfig_text = xcconfig_path.read_text(encoding="utf-8")
            self.assertIn("Ultra iOS", xcconfig_text)
            self.assertIn("Ultra Widgets", xcconfig_text)
            self.assertIn("Ultra Share", xcconfig_text)

            export_opts_path = ws.work_dir / REV_A[:12] / "ios" / "build-2" / "ExportOptions.plist"
            with export_opts_path.open("rb") as fh:
                export_opts = plistlib.load(fh)
            self.assertEqual(export_opts["signingStyle"], "manual")
            self.assertEqual(
                export_opts["provisioningProfiles"],
                {
                    "ai.mipmap.ultra": "Ultra iOS",
                    "ai.mipmap.ultra.widgets": "Ultra Widgets",
                    "ai.mipmap.ultra.sharing": "Ultra Share",
                },
            )

            # Receipt persisted and redacted
            receipt_path = Path(receipt["receiptPath"])
            self.assertTrue(receipt_path.is_file())
            self._assert_no_secrets(receipt_path.read_text(encoding="utf-8"))
            self._assert_no_secrets((ws.state_dir / "state.json").read_text(encoding="utf-8"))

            # Re-run on same revision: deduplicated no-op!
            harness2 = _SimulatedHarness(head_commit=REV_A, published_head=REV_A)
            receipt2, code2 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness2.adapters(),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(receipt2["status"], "noop_already_uploaded")
            self.assertEqual(receipt2["platforms"]["macos"]["action"], "skip_already_uploaded")
            self.assertEqual(receipt2["platforms"]["ios"]["action"], "skip_already_uploaded")
            self.assertEqual(
                [c for c in harness2.calls if not (c["kind"] == "cmd" and c["argv"][:1] == ["git"])],
                [],
            )

            # New revision REV_B increments build numbers to 3 and 4
            harness3 = _SimulatedHarness(head_commit=REV_B, published_head=REV_B)
            receipt3, code3 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness3.adapters(),
            )
            self.assertEqual(code3, 0)
            self.assertEqual(receipt3["platforms"]["macos"]["buildNumber"], "3")
            self.assertEqual(receipt3["platforms"]["ios"]["buildNumber"], "4")

    def test_partial_failure_dedups_uploaded_platform_and_retries_failed_with_new_build(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            harness1 = _SimulatedHarness(fail_ios_archive=True)
            receipt1, code1 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness1.adapters(),
            )
            self.assertEqual(code1, 1)
            self.assertEqual(receipt1["status"], "failed")
            self.assertEqual(receipt1["platforms"]["macos"]["status"], "uploaded")
            self.assertEqual(receipt1["platforms"]["macos"]["buildNumber"], "1")
            self.assertEqual(receipt1["platforms"]["ios"]["status"], "failed")
            self.assertEqual(receipt1["platforms"]["ios"]["buildNumber"], "2")

            # Retry on same revision: macOS skipped, ./ultra skipped, iOS retried with build 3
            harness2 = _SimulatedHarness(fail_ios_archive=False)
            receipt2, code2 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness2.adapters(),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(receipt2["status"], "uploaded")
            self.assertEqual(receipt2["platforms"]["macos"]["action"], "skip_already_uploaded")
            self.assertEqual(receipt2["platforms"]["ios"]["status"], "uploaded")
            self.assertEqual(receipt2["platforms"]["ios"]["buildNumber"], "3")
            self.assertEqual(receipt2["ultraPipeline"], [])
            self.assertEqual(harness2.packaging_configs, [])

    def test_fail_closed_on_ambiguous_upload_and_blocks_subsequent_runs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            harness1 = _SimulatedHarness(
                altool_results={
                    "ios": release.CommandResult(
                        returncode=None,
                        stdout="",
                        stderr=(
                            f"timed out uploading with --apiKey {TEST_API_KEY_ID} "
                            f"--apiIssuer {TEST_ISSUER_ID}"
                        ),
                        timed_out=True,
                    )
                }
            )
            receipt1, code1 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness1.adapters(),
            )
            self.assertEqual(code1, 2)
            self.assertEqual(receipt1["status"], "ambiguous")
            self.assertEqual(receipt1["platforms"]["macos"]["status"], "uploaded")
            self.assertEqual(receipt1["platforms"]["ios"]["status"], "ambiguous")
            self._assert_no_secrets(json.dumps(receipt1))

            # Subsequent plan reports blocked
            plan = release.plan_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=_SimulatedHarness().adapters(),
            )
            self.assertTrue(plan["blocked"])
            self.assertEqual(plan["platforms"]["ios"]["action"], "blocked_ambiguous")

            # Subsequent run fails closed without invoking builds or uploads
            harness2 = _SimulatedHarness()
            receipt2, code2 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness2.adapters(),
            )
            self.assertEqual(code2, 2)
            self.assertEqual(receipt2["status"], "blocked_ambiguous")
            self.assertEqual(
                [c for c in harness2.calls if not (c["kind"] == "cmd" and c["argv"][:1] == ["git"])],
                [],
            )

    def test_classify_altool_result_matrix(self) -> None:
        # Clean success
        ok = release.classify_altool_result(
            release.CommandResult(
                returncode=0,
                stdout=json.dumps({"success-message": "No errors uploading", "delivery-uuid": "abc"}),
            )
        )
        self.assertEqual(ok.status, "uploaded")
        self.assertEqual(ok.delivery_uuid, "abc")

        # Timeout -> ambiguous
        self.assertEqual(
            release.classify_altool_result(
                release.CommandResult(returncode=None, timed_out=True)
            ).status,
            "ambiguous",
        )
        # Signal kill -> ambiguous
        self.assertEqual(
            release.classify_altool_result(release.CommandResult(returncode=-9)).status,
            "ambiguous",
        )
        # Exit 0 without valid JSON -> ambiguous
        self.assertEqual(
            release.classify_altool_result(
                release.CommandResult(returncode=0, stdout="ok")
            ).status,
            "ambiguous",
        )
        # Exit 0 with product-errors -> ambiguous
        self.assertEqual(
            release.classify_altool_result(
                release.CommandResult(
                    returncode=0,
                    stdout=json.dumps({"product-errors": [{"message": "oops"}]}),
                )
            ).status,
            "ambiguous",
        )
        # Non-zero with redundant binary -> ambiguous
        self.assertEqual(
            release.classify_altool_result(
                release.CommandResult(
                    returncode=1,
                    stdout=json.dumps(
                        {"product-errors": [{"message": "Redundant Binary Upload. Build already been used."}]}
                    ),
                )
            ).status,
            "ambiguous",
        )
        # Non-zero with definitive pre-upload local error -> failed
        self.assertEqual(
            release.classify_altool_result(
                release.CommandResult(
                    returncode=1,
                    stdout=json.dumps(
                        {"product-errors": [{"message": "Invalid IPA: missing Info.plist"}]}
                    ),
                )
            ).status,
            "failed",
        )
        # Non-zero with unknown/unparseable output -> ambiguous (fail closed)
        self.assertEqual(
            release.classify_altool_result(
                release.CommandResult(returncode=1, stderr="unexpected internal error")
            ).status,
            "ambiguous",
        )

    def test_exclusive_lock_blocks_concurrent_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            with release.ExclusiveFileLock(ws.state_dir / "release.lock"):
                with self.assertRaises(release.LockHeldError):
                    release.run_release(
                        repo_root=ws.repo_root,
                        settings_path=ws.settings_path,
                        state_dir=ws.state_dir,
                        adapters=_SimulatedHarness().adapters(),
                    )

    def test_cli_plan_run_status_and_secret_redaction(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            harness = _SimulatedHarness()

            out_plan = io.StringIO()
            err_plan = io.StringIO()
            with redirect_stdout(out_plan), redirect_stderr(err_plan):
                rc_plan = release.main(
                    [
                        "plan",
                        "--repo-root",
                        str(ws.repo_root),
                        "--settings",
                        str(ws.settings_path),
                        "--state-dir",
                        str(ws.state_dir),
                        "--work-dir",
                        str(ws.work_dir),
                    ],
                    adapters=harness.adapters(),
                )
            self.assertEqual(rc_plan, 0, msg=err_plan.getvalue())
            self._assert_no_secrets(out_plan.getvalue() + err_plan.getvalue())

            out_run = io.StringIO()
            err_run = io.StringIO()
            with redirect_stdout(out_run), redirect_stderr(err_run):
                rc_run = release.main(
                    [
                        "run",
                        "--repo-root",
                        str(ws.repo_root),
                        "--settings",
                        str(ws.settings_path),
                        "--state-dir",
                        str(ws.state_dir),
                        "--work-dir",
                        str(ws.work_dir),
                    ],
                    adapters=harness.adapters(),
                )
            self.assertEqual(rc_run, 0, msg=err_run.getvalue())
            self._assert_no_secrets(out_run.getvalue() + err_run.getvalue())

            out_status = io.StringIO()
            with redirect_stdout(out_status):
                rc_status = release.main(
                    ["status", "--state-dir", str(ws.state_dir), "--revision", REV_A],
                    adapters=harness.adapters(),
                )
            self.assertEqual(rc_status, 0)
            status_data = json.loads(out_status.getvalue())
            self.assertEqual(status_data["lastBuildNumber"], 2)
            self.assertEqual(status_data["revisionRecord"]["macos"]["status"], "uploaded")
            self.assertEqual(status_data["revisionRecord"]["ios"]["status"], "uploaded")
            self._assert_no_secrets(out_status.getvalue())

    def test_requires_explicit_min_build_number_for_state_recovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            # Missing minBuildNumber must be rejected
            raw = json.loads(ws.settings_path.read_text(encoding="utf-8"))
            raw.pop("minBuildNumber", None)
            ws.settings_path.write_text(json.dumps(raw, indent=2), encoding="utf-8")
            with self.assertRaises(release.GateError):
                release.plan_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    adapters=_SimulatedHarness().adapters(),
                )

            # Invalid minBuildNumber values rejected
            for bad_val in (None, 0, -3, True, "42"):
                ws.write_settings({"minBuildNumber": bad_val})
                with self.assertRaises(release.GateError):
                    release.plan_release(
                        repo_root=ws.repo_root,
                        settings_path=ws.settings_path,
                        state_dir=ws.state_dir,
                        adapters=_SimulatedHarness().adapters(),
                    )

            # State recovery with explicit minBuildNumber resumes monotonically from floor
            ws.write_settings({"minBuildNumber": 42})
            receipt, code = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=_SimulatedHarness().adapters(),
            )
            self.assertEqual(code, 0)
            self.assertEqual(receipt["platforms"]["macos"]["buildNumber"], "42")
            self.assertEqual(receipt["platforms"]["ios"]["buildNumber"], "43")
            state_data = release.load_state(ws.state_dir)
            self.assertEqual(state_data["lastBuildNumber"], 43)

    def test_disallows_arbitrary_published_ref_for_live_release(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            for bad_ref in ("HEAD", "main", "ultra", "origin/main", "refs/heads/ultra", ""):
                with self.assertRaises(release.GateError):
                    release.plan_release(
                        repo_root=ws.repo_root,
                        settings_path=ws.settings_path,
                        state_dir=ws.state_dir,
                        published_ref=bad_ref,
                        adapters=_SimulatedHarness().adapters(),
                    )
                with self.assertRaises(release.GateError):
                    release.run_release(
                        repo_root=ws.repo_root,
                        settings_path=ws.settings_path,
                        state_dir=ws.state_dir,
                        published_ref=bad_ref,
                        adapters=_SimulatedHarness().adapters(),
                    )

            # CLI rejects arbitrary --published-ref with exit code 2
            err_buf = io.StringIO()
            with redirect_stderr(err_buf):
                rc = release.main(
                    [
                        "run",
                        "--repo-root",
                        str(ws.repo_root),
                        "--settings",
                        str(ws.settings_path),
                        "--state-dir",
                        str(ws.state_dir),
                        "--published-ref",
                        "HEAD",
                    ],
                    adapters=_SimulatedHarness().adapters(),
                )
            self.assertEqual(rc, 2)
            self.assertIn("arbitrary published ref", err_buf.getvalue())

            # Full canonical remote-tracking ref is accepted and resolves refs/remotes/origin/ultra
            harness = _SimulatedHarness()
            plan = release.plan_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                published_ref="refs/remotes/origin/ultra",
                adapters=harness.adapters(),
            )
            self.assertEqual(plan["identity"]["publishedRef"], "origin/ultra")
            git_calls = [c for c in harness.calls if c["kind"] == "cmd" and c["argv"][:1] == ["git"]]
            self.assertTrue(
                any("refs/remotes/origin/ultra^{commit}" in c["argv"] for c in git_calls)
            )

    def test_locked_resolve_command_for_ambiguous_and_uploading_states(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))

            # 1) Create an ambiguous iOS upload state (build 2)
            harness_amb = _SimulatedHarness(
                altool_results={
                    "ios": release.CommandResult(returncode=None, timed_out=True)
                }
            )
            receipt1, code1 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=harness_amb.adapters(),
            )
            self.assertEqual(code1, 2)
            self.assertEqual(receipt1["platforms"]["ios"]["status"], "ambiguous")
            self.assertEqual(receipt1["platforms"]["ios"]["buildNumber"], "2")

            # Lock held blocks resolve
            with release.ExclusiveFileLock(ws.state_dir / "release.lock"):
                with self.assertRaises(release.LockHeldError):
                    release.resolve_release_state(
                        state_dir=ws.state_dir,
                        revision=REV_A,
                        platform="ios",
                        build_number="2",
                        resolution="uploaded",
                        reason="Verified build 2 in App Store Connect",
                    )

            # Wrong build number, wrong revision, empty reason, settled platform rejected
            with self.assertRaises(release.GateError):
                release.resolve_release_state(
                    state_dir=ws.state_dir,
                    revision=REV_A,
                    platform="ios",
                    build_number="99",
                    resolution="uploaded",
                    reason="Verified in App Store Connect",
                )
            with self.assertRaises(release.GateError):
                release.resolve_release_state(
                    state_dir=ws.state_dir,
                    revision=REV_B,
                    platform="ios",
                    build_number="2",
                    resolution="uploaded",
                    reason="Verified in App Store Connect",
                )
            with self.assertRaises(release.GateError):
                release.resolve_release_state(
                    state_dir=ws.state_dir,
                    revision=REV_A,
                    platform="ios",
                    build_number="2",
                    resolution="uploaded",
                    reason="   ",
                )
            with self.assertRaises(release.GateError):
                release.resolve_release_state(
                    state_dir=ws.state_dir,
                    revision=REV_A,
                    platform="macos",
                    build_number="1",
                    resolution="failed",
                    reason="Cannot alter already uploaded macos build",
                )
            with self.assertRaises(release.GateError):
                release.resolve_release_state(
                    state_dir=ws.state_dir,
                    revision=REV_A,
                    platform="ios",
                    build_number="2",
                    resolution="failed",
                    reason="Not found in ASC",
                    delivery_uuid="uuid-not-allowed-on-failed",
                )

            # Resolve ambiguous build 2 via CLI as uploaded with Apple evidence
            out_res = io.StringIO()
            err_res = io.StringIO()
            with redirect_stdout(out_res), redirect_stderr(err_res):
                rc_res = release.main(
                    [
                        "resolve",
                        "--state-dir",
                        str(ws.state_dir),
                        "--repo-root",
                        str(ws.repo_root),
                        "--revision",
                        REV_A,
                        "--platform",
                        "ios",
                        "--build-number",
                        "2",
                        "--resolution",
                        "uploaded",
                        "--delivery-uuid",
                        "11111111-2222-3333-4444-555555555555",
                        "--reason",
                        "Verified build 2 processing in App Store Connect TestFlight",
                    ],
                    adapters=_SimulatedHarness().adapters(),
                )
            self.assertEqual(rc_res, 0, msg=err_res.getvalue())
            res_payload = json.loads(out_res.getvalue())
            self.assertEqual(res_payload["mode"], "resolve")
            self.assertEqual(res_payload["previousStatus"], "ambiguous")
            self.assertEqual(res_payload["status"], "uploaded")
            self.assertEqual(res_payload["buildNumber"], "2")
            self.assertTrue(Path(res_payload["receiptPath"]).is_file())

            # Subsequent run is now unblocked and deduplicated as noop
            receipt2, code2 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                adapters=_SimulatedHarness().adapters(),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(receipt2["status"], "noop_already_uploaded")

            # 2) Simulate an interrupted 'uploading' record on REV_B macos build 5
            state = release.load_state(ws.state_dir)
            state["lastBuildNumber"] = 5
            state["revisions"][REV_B] = {
                "macos": {
                    "status": "uploading",
                    "stage": "upload",
                    "buildNumber": "5",
                    "shortVersion": "1.0.0",
                    "bundleId": "ai.mipmap.ultra",
                }
            }
            release.save_state(ws.state_dir, state)

            # Resolve interrupted uploading record as failed -> next run retries with build 6
            resolved_fail = release.resolve_release_state(
                state_dir=ws.state_dir,
                revision=REV_B,
                platform="macos",
                build_number="5",
                resolution="failed",
                reason="Checked App Store Connect: macOS build 5 never arrived",
                adapters=_SimulatedHarness().adapters(),
            )
            self.assertEqual(resolved_fail["previousStatus"], "uploading")
            self.assertEqual(resolved_fail["status"], "failed")

            receipt3, code3 = release.run_release(
                repo_root=ws.repo_root,
                settings_path=ws.settings_path,
                state_dir=ws.state_dir,
                work_dir=ws.work_dir,
                platforms=("macos",),
                adapters=_SimulatedHarness(head_commit=REV_B, published_head=REV_B).adapters(),
            )
            self.assertEqual(code3, 0)
            self.assertEqual(receipt3["platforms"]["macos"]["status"], "uploaded")
            self.assertEqual(receipt3["platforms"]["macos"]["buildNumber"], "6")

    def test_real_altool_json_responses_recognized_without_leaking_output(self) -> None:
        secret_marker = "RAW-ALTOOL-INTERNAL-TOKEN-DO-NOT-LEAK"

        # Modern Xcode altool nested upload-app envelope
        modern_ok = release.classify_altool_result(
            release.CommandResult(
                returncode=0,
                stdout=json.dumps(
                    {
                        "tool-version": "8.005.16005",
                        "tool-path": "/Applications/Xcode.app/Contents/SharedFrameworks/AppStoreService.framework",
                        "os-version": "15.2.0",
                        "upload-app": {
                            "delivery-uuid": "11111111-2222-3333-4444-555555555555",
                            "success-message": f"Uploaded {secret_marker}",
                        },
                    }
                ),
                stderr=f"OSLog warning {secret_marker}\n",
            )
        )
        self.assertEqual(modern_ok.status, "uploaded")
        self.assertEqual(modern_ok.delivery_uuid, "11111111-2222-3333-4444-555555555555")
        self.assertNotIn(secret_marker, modern_ok.reason)

        # Leading non-JSON OSLog warning line on stdout before real JSON object
        prefixed_ok = release.classify_altool_result(
            release.CommandResult(
                returncode=0,
                stdout=(
                    f"2026-12-13 15:00:00.000 altool[123:456] {secret_marker}\n"
                    + json.dumps(
                        {
                            "tool-version": "8.005.16005",
                            "os-version": "15.2.0",
                            "upload-package": {
                                "delivery-uuid": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
                            },
                        }
                    )
                ),
            )
        )
        self.assertEqual(prefixed_ok.status, "uploaded")
        self.assertEqual(prefixed_ok.delivery_uuid, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
        self.assertNotIn(secret_marker, prefixed_ok.reason)

        # Real altool product-errors with nested userInfo definitive client error (does not leak raw message)
        client_err = release.classify_altool_result(
            release.CommandResult(
                returncode=1,
                stdout="",
                stderr=json.dumps(
                    {
                        "tool-version": "8.005.16005",
                        "os-version": "15.2.0",
                        "product-errors": [
                            {
                                "message": "Asset validation failed",
                                "code": -19208,
                                "userInfo": {
                                    "NSLocalizedDescription": "Asset validation failed",
                                    "NSLocalizedFailureReason": (
                                        f"Invalid Bundle at /private/{secret_marker}/Ultra.ipa"
                                    ),
                                },
                            }
                        ],
                    }
                ),
            )
        )
        self.assertEqual(client_err.status, "failed")
        self.assertNotIn(secret_marker, client_err.reason)
        self.assertIn("invalid_artifact", client_err.reason)
        self.assertIn("-19208", client_err.reason)

        # Real altool product-errors with bundle-version-higher duplicate -> ambiguous, no leak
        dup_err = release.classify_altool_result(
            release.CommandResult(
                returncode=1,
                stdout=json.dumps(
                    {
                        "tool-version": "8.005.16005",
                        "product-errors": [
                            {
                                "message": "Unable to upload archive.",
                                "code": -19208,
                                "userInfo": {
                                    "NSLocalizedFailureReason": (
                                        f"The bundle version must be higher than the previously uploaded version: '42' ({secret_marker})."
                                    ),
                                },
                            }
                        ],
                    }
                ),
            )
        )
        self.assertEqual(dup_err.status, "ambiguous")
        self.assertNotIn(secret_marker, dup_err.reason)

        # Exit 0 with only tool-version/os-version and no confirmation -> ambiguous
        empty_ok = release.classify_altool_result(
            release.CommandResult(
                returncode=0,
                stdout=json.dumps({"tool-version": "8.005.16005", "os-version": "15.2.0"}),
            )
        )
        self.assertEqual(empty_ok.status, "ambiguous")

        # Exit 0 with nested product-errors -> ambiguous
        nested_err = release.classify_altool_result(
            release.CommandResult(
                returncode=0,
                stdout=json.dumps(
                    {
                        "tool-version": "8.005.16005",
                        "upload-app": {"product-errors": [{"message": secret_marker}]},
                    }
                ),
            )
        )
        self.assertEqual(nested_err.status, "ambiguous")
        self.assertNotIn(secret_marker, nested_err.reason)

        # Malformed delivery-uuid is not trusted or echoed
        bad_uuid = release.classify_altool_result(
            release.CommandResult(
                returncode=0,
                stdout=json.dumps({"delivery-uuid": f"bad uuid {secret_marker}"}),
            )
        )
        self.assertEqual(bad_uuid.status, "ambiguous")
        self.assertIsNone(bad_uuid.delivery_uuid)
        self.assertNotIn(secret_marker, bad_uuid.reason)

    def test_before_upload_gate_blocks_upload_if_head_drifts_after_build(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = _SimulatedWorkspace(Path(tmp))
            harness = _SimulatedHarness(head_commit=REV_A, published_head=REV_A)
            orig_pkg = harness._run_macos_packaging

            def drifting_pkg(config: packaging.MasPackagingConfig) -> dict[str, Any]:
                res = orig_pkg(config)
                # Simulate origin/ultra moving during the build before upload starts
                harness.published_head = REV_B
                return res

            base_adapters = harness.adapters()
            drifting_adapters = release.ReleaseAdapters(
                run_command=base_adapters.run_command,
                run_macos_packaging=drifting_pkg,
                sync_ios_versions=base_adapters.sync_ios_versions,
                audit_ios_project=base_adapters.audit_ios_project,
                validate_tree=base_adapters.validate_tree,
                now_utc=base_adapters.now_utc,
            )

            with self.assertRaises(release.GateError):
                release.run_release(
                    repo_root=ws.repo_root,
                    settings_path=ws.settings_path,
                    state_dir=ws.state_dir,
                    work_dir=ws.work_dir,
                    platforms=("macos",),
                    adapters=drifting_adapters,
                )

            altool_calls = [
                c for c in harness.calls if c["kind"] == "cmd" and c["argv"][:2] == ["xcrun", "altool"]
            ]
            self.assertEqual(altool_calls, [])


if __name__ == "__main__":
    unittest.main()
