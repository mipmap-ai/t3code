from __future__ import annotations

import io
import json
import plistlib
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from mipmap.testflight import ios


def _write_plist(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as fh:
        plistlib.dump(payload, fh, fmt=plistlib.FMT_XML, sort_keys=True)


def _create_valid_ios_fixture(root: Path, *, team_id: str | None = None) -> Path:
    ios_dir = root / "ios"
    _write_plist(
        ios_dir / "Ultra" / "Info.plist",
        {
            "CFBundleDisplayName": "Ultra",
            "CFBundleURLTypes": [
                {"CFBundleURLSchemes": ["ultra", "ai.mipmap.ultra"]},
                {"CFBundleURLSchemes": ["exp+ultra"]},
            ],
            "ITSAppUsesNonExemptEncryption": False,
            "ExpoWidgetsAppGroupIdentifier": "group.ai.mipmap.ultra",
            "ExpoShareIntoAppGroupId": "group.ai.mipmap.ultra",
        },
    )
    _write_plist(
        ios_dir / "Ultra" / "Ultra.entitlements",
        {
            "aps-environment": "production",
            "com.apple.developer.applesignin": ["Default"],
            "com.apple.security.application-groups": ["group.ai.mipmap.ultra"],
            "keychain-access-groups": ["$(AppIdentifierPrefix)ai.mipmap.ultra"],
        },
    )
    _write_plist(
        ios_dir / "Ultra" / "Supporting" / "Expo.plist",
        {
            "EXUpdatesCheckOnLaunch": "NEVER",
            "EXUpdatesEnabled": False,
            "EXUpdatesLaunchWaitMs": 0,
            "EXUpdatesRuntimeVersion": "2.5.0",
        },
    )
    _write_plist(
        ios_dir / "ExpoWidgetsTarget" / "Info.plist",
        {"ExpoWidgetsAppGroupIdentifier": "group.ai.mipmap.ultra"},
    )
    _write_plist(
        ios_dir / "ExpoWidgetsTarget" / "ExpoWidgetsTarget.entitlements",
        {"com.apple.security.application-groups": ["group.ai.mipmap.ultra"]},
    )
    _write_plist(
        ios_dir / "expo-sharing-extension" / "Info.plist",
        {
            "CFBundleDisplayName": "Ultra",
            "AppGroupId": "group.ai.mipmap.ultra",
            "MainTargetUrlScheme": "ultra",
        },
    )
    _write_plist(
        ios_dir / "expo-sharing-extension" / "expo-sharing-extension.entitlements",
        {"com.apple.security.application-groups": ["group.ai.mipmap.ultra"]},
    )
    pbxproj = ios_dir / "Ultra.xcodeproj" / "project.pbxproj"
    pbxproj.parent.mkdir(parents=True, exist_ok=True)
    team_line = f"\t\t\t\tDEVELOPMENT_TEAM = {team_id};\n" if team_id else ""
    pbxproj.write_text(
        (
            'PRODUCT_BUNDLE_IDENTIFIER = "ai.mipmap.ultra";\n'
            'PRODUCT_BUNDLE_IDENTIFIER = "ai.mipmap.ultra.widgets";\n'
            'PRODUCT_BUNDLE_IDENTIFIER = "ai.mipmap.ultra.sharing";\n'
            + team_line
        ),
        encoding="utf-8",
    )
    return ios_dir


class UltraIosTestFlightTests(unittest.TestCase):
    def test_defaults_and_derived_ids(self) -> None:
        cfg = ios.UltraIosTestFlightConfig()
        cfg.validate()
        self.assertEqual(cfg.asc_app_id, "6846850178")
        self.assertEqual(cfg.bundle_id, "ai.mipmap.ultra")
        self.assertEqual(cfg.widget_bundle_id, "ai.mipmap.ultra.widgets")
        self.assertEqual(cfg.sharing_bundle_id, "ai.mipmap.ultra.sharing")
        self.assertEqual(cfg.app_group_id, "group.ai.mipmap.ultra")
        self.assertEqual(cfg.display_name, "Ultra")
        self.assertEqual(cfg.listing_name, "Ultra Code")
        self.assertIsNone(cfg.team_id)

        targets = cfg.target_requirements()
        self.assertEqual(
            [t.bundle_id for t in targets],
            ["ai.mipmap.ultra", "ai.mipmap.ultra.widgets", "ai.mipmap.ultra.sharing"],
        )

    def test_rejects_upstream_team_and_bundle_id(self) -> None:
        with self.assertRaises(ios.IosTestFlightError):
            ios.UltraIosTestFlightConfig(team_id="ARK85ZXQ4Z").validate()
        with self.assertRaises(ios.IosTestFlightError):
            ios.UltraIosTestFlightConfig(bundle_id="com.t3tools.t3code").validate()

    def test_prebuild_env_scrubs_upstream_vars_and_avoids_team_leak(self) -> None:
        cfg = ios.UltraIosTestFlightConfig(version="2.6.0", build_number="7")
        env = cfg.prebuild_env(
            base_env={
                "PATH": "/usr/bin",
                "T3CODE_IOS_PERSONAL_TEAM": "1",
                "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID": "com.example.dev",
                "T3CODE_MOBILE_UPDATES_ENABLED": "1",
                "APPLE_TEAM_ID": "ZZ99YY88XX",
            }
        )
        self.assertEqual(env["ULTRA_IOS_TESTFLIGHT"], "1")
        self.assertEqual(env["APP_VARIANT"], "production")
        self.assertEqual(env["ULTRA_IOS_BUNDLE_ID"], "ai.mipmap.ultra")
        self.assertEqual(env["ULTRA_IOS_VERSION"], "2.6.0")
        self.assertEqual(env["ULTRA_IOS_BUILD_NUMBER"], "7")
        self.assertNotIn("T3CODE_IOS_PERSONAL_TEAM", env)
        self.assertNotIn("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", env)
        self.assertNotIn("T3CODE_MOBILE_UPDATES_ENABLED", env)
        self.assertNotIn("ULTRA_IOS_TEAM_ID", env)
        self.assertNotIn("APPLE_TEAM_ID", env)

    def test_manual_export_options_requires_all_three_profiles(self) -> None:
        with self.assertRaises(ios.IosTestFlightError):
            ios.UltraIosTestFlightConfig(
                team_id="AB12CD34EF",
                signing_style="manual",
                main_profile="Ultra App Store",
            ).validate()

        cfg = ios.UltraIosTestFlightConfig(
            team_id="AB12CD34EF",
            signing_style="manual",
            main_profile="Ultra App Store",
            widget_profile="Ultra Widgets App Store",
            sharing_profile="Ultra Sharing App Store",
        )
        with tempfile.TemporaryDirectory() as tmp:
            out = ios.write_export_options_plist(cfg, Path(tmp) / "ExportOptions.plist")
            with out.open("rb") as fh:
                data = plistlib.load(fh)
        self.assertEqual(data["method"], "app-store-connect")
        self.assertEqual(data["destination"], "export")
        self.assertEqual(data["teamID"], "AB12CD34EF")
        self.assertEqual(data["signingStyle"], "manual")
        self.assertEqual(
            data["provisioningProfiles"],
            {
                "ai.mipmap.ultra": "Ultra App Store",
                "ai.mipmap.ultra.widgets": "Ultra Widgets App Store",
                "ai.mipmap.ultra.sharing": "Ultra Sharing App Store",
            },
        )

    def test_automatic_signing_can_include_notifications_without_a_local_profile(self) -> None:
        config = ios.UltraIosTestFlightConfig(
            team_id="AB12CD34EF", enable_notification_extension=True,
        )
        self.assertEqual(config.prebuild_env({})["ULTRA_IOS_NOTIFICATION_EXTENSION"], "1")
        self.assertEqual(config.target_requirements()[-1].bundle_id, "ai.mipmap.ultra.notifications")
        self.assertEqual(config.target_profiles(), {})
        self.assertNotIn("provisioningProfiles", config.build_export_options())
        self.assertIn("ULTRA_CODE_SIGN_STYLE_UltraNotifications = Automatic", ios.render_archive_xcconfig(config))
        with self.assertRaisesRegex(ios.IosTestFlightError, "notification service profile"):
            ios.UltraIosTestFlightConfig(
                signing_style="manual", enable_notification_extension=True,
            ).validate()

    def test_notification_extension_has_independent_profile_and_entry_point(self) -> None:
        config = ios.UltraIosTestFlightConfig(
            team_id="AB12CD34EF",
            signing_style="manual",
            main_profile="Ultra iOS",
            widget_profile="Ultra Widgets",
            sharing_profile="Ultra Share",
            notification_profile="Ultra Notifications",
            build_number="18",
            version="1.0.0",
        )
        self.assertEqual(config.prebuild_env({})["ULTRA_IOS_NOTIFICATION_EXTENSION"], "1")
        self.assertEqual(
            config.build_export_options()["provisioningProfiles"]["ai.mipmap.ultra.notifications"],
            "Ultra Notifications",
        )
        self.assertIn(
            "ULTRA_PROVISIONING_PROFILE_SPECIFIER_UltraNotifications = Ultra Notifications",
            ios.render_archive_xcconfig(config),
        )
        with tempfile.TemporaryDirectory() as tmp:
            ios_dir = _create_valid_ios_fixture(Path(tmp))
            self.assertFalse(ios.audit_generated_ios_project(ios_dir, config)["ok"])
            extension = ios_dir / ios.NOTIFICATION_TARGET
            source = ios.mobile_dir(ios.repo_root_from_script()) / "plugins" / ios.NOTIFICATION_TARGET
            extension.mkdir()
            for name in ("Info.plist", "NotificationService.swift"):
                (extension / name).write_bytes((source / name).read_bytes())
            project = ios_dir / "Ultra.xcodeproj" / "project.pbxproj"
            with project.open("a", encoding="utf-8") as fh:
                fh.write('PRODUCT_BUNDLE_IDENTIFIER = "ai.mipmap.ultra.notifications";\n')
                fh.write("/* UltraNotifications.appex in Copy Files */\n")
            result = ios.sync_ios_bundle_versions(ios_dir, config)
            self.assertEqual(result["targets"][ios.NOTIFICATION_TARGET]["CFBundleVersion"], "18")
            report = ios.audit_generated_ios_project(ios_dir, config)
            self.assertTrue(report["ok"], msg=report["errors"])
            self.assertFalse(
                ios.audit_generated_ios_project(ios_dir, ios.UltraIosTestFlightConfig())["ok"]
            )

    def test_audit_passes_for_clean_generated_project(self) -> None:
        cfg = ios.UltraIosTestFlightConfig()
        with tempfile.TemporaryDirectory() as tmp:
            ios_dir = _create_valid_ios_fixture(Path(tmp))
            report = ios.audit_generated_ios_project(ios_dir, cfg)
        self.assertTrue(report["ok"], msg=report["errors"])
        self.assertEqual(report["errors"], [])

    def test_audit_catches_upstream_ota_and_team_leaks(self) -> None:
        cfg = ios.UltraIosTestFlightConfig()
        with tempfile.TemporaryDirectory() as tmp:
            ios_dir = _create_valid_ios_fixture(Path(tmp), team_id="ARK85ZXQ4Z")
            _write_plist(
                ios_dir / "Ultra" / "Supporting" / "Expo.plist",
                {
                    "EXUpdatesEnabled": True,
                    "EXUpdatesURL": "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454",
                },
            )
            report = ios.audit_generated_ios_project(ios_dir, cfg)
        self.assertFalse(report["ok"])
        joined = "\n".join(report["errors"])
        self.assertIn("EXUpdatesEnabled", joined)
        self.assertIn("EXUpdatesURL", joined)
        self.assertIn("ARK85ZXQ4Z", joined)

    def test_manual_archive_xcconfig_scopes_signing_and_versions_without_global_pod_overrides(
        self,
    ) -> None:
        cfg = ios.UltraIosTestFlightConfig(
            team_id="AB12CD34EF",
            version="2.6.0",
            build_number="42",
            signing_style="manual",
            main_profile=ios.ULTRA_IOS_DEFAULT_MAIN_PROFILE,
            widget_profile=ios.ULTRA_IOS_DEFAULT_WIDGET_PROFILE,
            sharing_profile=ios.ULTRA_IOS_DEFAULT_SHARING_PROFILE,
        )
        xcconfig = ios.render_archive_xcconfig(cfg)

        self.assertIn("ULTRA_DEVELOPMENT_TEAM_Ultra = AB12CD34EF", xcconfig)
        self.assertIn("ULTRA_DEVELOPMENT_TEAM_ExpoWidgetsTarget = AB12CD34EF", xcconfig)
        self.assertIn("ULTRA_DEVELOPMENT_TEAM_expo_sharing_extension = AB12CD34EF", xcconfig)
        self.assertIn(
            "DEVELOPMENT_TEAM = $(ULTRA_DEVELOPMENT_TEAM_$(TARGET_NAME:c99extidentifier))",
            xcconfig,
        )

        self.assertIn("ULTRA_CODE_SIGN_STYLE_Ultra = Manual", xcconfig)
        self.assertIn("ULTRA_CODE_SIGN_STYLE_ExpoWidgetsTarget = Manual", xcconfig)
        self.assertIn("ULTRA_CODE_SIGN_STYLE_expo_sharing_extension = Manual", xcconfig)
        self.assertIn(
            "CODE_SIGN_STYLE = $(ULTRA_CODE_SIGN_STYLE_$(TARGET_NAME:c99extidentifier))",
            xcconfig,
        )

        self.assertIn("ULTRA_CODE_SIGN_IDENTITY_Ultra = Apple Distribution", xcconfig)
        self.assertIn("ULTRA_CODE_SIGN_IDENTITY_ExpoWidgetsTarget = Apple Distribution", xcconfig)
        self.assertIn(
            "ULTRA_CODE_SIGN_IDENTITY_expo_sharing_extension = Apple Distribution", xcconfig
        )
        self.assertIn(
            "CODE_SIGN_IDENTITY[sdk=iphoneos*] = $(ULTRA_CODE_SIGN_IDENTITY_$(TARGET_NAME:c99extidentifier))",
            xcconfig,
        )

        self.assertIn("ULTRA_PROVISIONING_PROFILE_SPECIFIER_Ultra = Ultra iOS", xcconfig)
        self.assertIn(
            "ULTRA_PROVISIONING_PROFILE_SPECIFIER_ExpoWidgetsTarget = Ultra Widgets", xcconfig
        )
        self.assertIn(
            "ULTRA_PROVISIONING_PROFILE_SPECIFIER_expo_sharing_extension = Ultra Share", xcconfig
        )
        self.assertIn(
            "PROVISIONING_PROFILE_SPECIFIER = $(ULTRA_PROVISIONING_PROFILE_SPECIFIER_$(TARGET_NAME:c99extidentifier))",
            xcconfig,
        )

        self.assertIn("ULTRA_CURRENT_PROJECT_VERSION_Ultra = 42", xcconfig)
        self.assertIn("ULTRA_CURRENT_PROJECT_VERSION_ExpoWidgetsTarget = 42", xcconfig)
        self.assertIn("ULTRA_CURRENT_PROJECT_VERSION_expo_sharing_extension = 42", xcconfig)
        self.assertIn(
            "CURRENT_PROJECT_VERSION = $(ULTRA_CURRENT_PROJECT_VERSION_$(TARGET_NAME:c99extidentifier))",
            xcconfig,
        )
        self.assertIn("ULTRA_MARKETING_VERSION_Ultra = 2.6.0", xcconfig)
        self.assertIn(
            "MARKETING_VERSION = $(ULTRA_MARKETING_VERSION_$(TARGET_NAME:c99extidentifier))",
            xcconfig,
        )

        with self.assertRaises(ios.IosTestFlightError):
            ios.build_archive_command(Path("/tmp/ios"), Path("/tmp/Ultra.xcarchive"), cfg)

        cmd = ios.build_archive_command(
            Path("/tmp/ios"),
            Path("/tmp/Ultra.xcarchive"),
            cfg,
            xcconfig_path=Path("/tmp/ArchiveSigning.xcconfig"),
            allow_provisioning_updates=True,
        )
        self.assertIn("-xcconfig", cmd)
        self.assertEqual(cmd[cmd.index("-xcconfig") + 1], "/tmp/ArchiveSigning.xcconfig")
        self.assertEqual(cmd[-1], "archive")
        self.assertNotIn("-allowProvisioningUpdates", cmd)
        for token in cmd:
            self.assertFalse(token.startswith("DEVELOPMENT_TEAM="), msg=token)
            self.assertFalse(token.startswith("CODE_SIGN_STYLE="), msg=token)
            self.assertFalse(token.startswith("CODE_SIGN_IDENTITY="), msg=token)
            self.assertFalse(token.startswith("PROVISIONING_PROFILE_SPECIFIER="), msg=token)

    def test_automatic_archive_xcconfig_omits_manual_profile_and_identity(self) -> None:
        cfg = ios.UltraIosTestFlightConfig(team_id="AB12CD34EF", signing_style="automatic")
        xcconfig = ios.render_archive_xcconfig(cfg)
        self.assertIn("ULTRA_CODE_SIGN_STYLE_Ultra = Automatic", xcconfig)
        self.assertNotIn("PROVISIONING_PROFILE_SPECIFIER", xcconfig)
        self.assertNotIn("CODE_SIGN_IDENTITY", xcconfig)

        cmd = ios.build_archive_command(
            Path("/tmp/ios"),
            Path("/tmp/Ultra.xcarchive"),
            cfg,
            xcconfig_path=Path("/tmp/ArchiveSigning.xcconfig"),
            allow_provisioning_updates=True,
        )
        self.assertIn("-allowProvisioningUpdates", cmd)
        self.assertEqual(cmd[-1], "archive")

    def test_sync_ios_bundle_versions_updates_all_three_targets_and_audit_enforces_match(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ios_dir = _create_valid_ios_fixture(Path(tmp))
            # Simulate realistic Expo prebuild output where Ultra & Widgets have hardcoded 1/1.0.0
            # and share extension uses Xcode build setting variables.
            for rel, ver, build in (
                ("Ultra/Info.plist", "1.0.0", "1"),
                ("ExpoWidgetsTarget/Info.plist", "1.0.0", "1"),
                (
                    "expo-sharing-extension/Info.plist",
                    "$(MARKETING_VERSION)",
                    "$(CURRENT_PROJECT_VERSION)",
                ),
            ):
                p = ios_dir / rel
                with p.open("rb") as fh:
                    data = plistlib.load(fh)
                data["CFBundleShortVersionString"] = ver
                data["CFBundleVersion"] = build
                _write_plist(p, data)

            cfg = ios.UltraIosTestFlightConfig(version="2.6.0", build_number="42")

            # Before sync, audit catches the mismatch in all 3 targets.
            pre_report = ios.audit_generated_ios_project(ios_dir, cfg)
            self.assertFalse(pre_report["ok"])
            self.assertIn("CFBundleVersion", "\n".join(pre_report["errors"]))

            sync_result = ios.sync_ios_bundle_versions(ios_dir, cfg)
            self.assertEqual(sync_result["buildNumber"], "42")
            self.assertEqual(sync_result["shortVersion"], "2.6.0")
            self.assertEqual(
                set(sync_result["updatedTargets"]),
                {"Ultra", "ExpoWidgetsTarget", "expo-sharing-extension"},
            )

            for rel in (
                "Ultra/Info.plist",
                "ExpoWidgetsTarget/Info.plist",
                "expo-sharing-extension/Info.plist",
            ):
                with (ios_dir / rel).open("rb") as fh:
                    data = plistlib.load(fh)
                self.assertEqual(data["CFBundleVersion"], "42", msg=rel)
                self.assertEqual(data["CFBundleShortVersionString"], "2.6.0", msg=rel)

            post_report = ios.audit_generated_ios_project(ios_dir, cfg)
            self.assertTrue(post_report["ok"], msg=post_report["errors"])

    def test_sync_ios_bundle_versions_propagates_main_app_version_when_cli_unset(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ios_dir = _create_valid_ios_fixture(Path(tmp))
            for rel, ver, build in (
                ("Ultra/Info.plist", "2.5.0", "9"),
                ("ExpoWidgetsTarget/Info.plist", "1.0.0", "1"),
                (
                    "expo-sharing-extension/Info.plist",
                    "$(MARKETING_VERSION)",
                    "$(CURRENT_PROJECT_VERSION)",
                ),
            ):
                p = ios_dir / rel
                with p.open("rb") as fh:
                    data = plistlib.load(fh)
                data["CFBundleShortVersionString"] = ver
                data["CFBundleVersion"] = build
                _write_plist(p, data)

            cfg = ios.UltraIosTestFlightConfig()
            mismatch_report = ios.audit_generated_ios_project(ios_dir, cfg)
            self.assertFalse(mismatch_report["ok"])
            self.assertIn("Mismatched literal CFBundleVersion", "\n".join(mismatch_report["errors"]))

            ios.sync_ios_bundle_versions(ios_dir, cfg)
            clean_report = ios.audit_generated_ios_project(ios_dir, cfg)
            self.assertTrue(clean_report["ok"], msg=clean_report["errors"])
            self.assertEqual(
                clean_report["checks"]["bundleVersions"]["ExpoWidgetsTarget"]["CFBundleVersion"],
                "9",
            )
            self.assertEqual(
                clean_report["checks"]["bundleVersions"]["expo-sharing-extension"][
                    "CFBundleShortVersionString"
                ],
                "2.5.0",
            )

    def test_prebuild_and_pod_install_env_opt_in_and_scrub(self) -> None:
        cfg = ios.UltraIosTestFlightConfig(allow_unconfigured_mobile=True)
        env = cfg.pod_install_env(
            base_env={
                "PATH": "/usr/bin",
                "ULTRA_IOS_VERSION": "9.9.9",
                "ULTRA_IOS_BUILD_NUMBER": "999",
                "T3CODE_IOS_PERSONAL_TEAM": "1",
            }
        )
        self.assertEqual(env["ULTRA_IOS_TESTFLIGHT"], "1")
        self.assertEqual(env["APP_VARIANT"], "production")
        self.assertEqual(env["T3CODE_ALLOW_UNCONFIGURED_MOBILE"], "1")
        self.assertEqual(env["LANG"], "en_US.UTF-8")
        self.assertNotIn("ULTRA_IOS_VERSION", env)
        self.assertNotIn("ULTRA_IOS_BUILD_NUMBER", env)
        self.assertNotIn("T3CODE_IOS_PERSONAL_TEAM", env)

    def test_cli_plan_and_dry_run_use_default_ultra_profiles(self) -> None:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = ios.main(
                [
                    "plan",
                    "--signing-style",
                    "manual",
                    "--team-id",
                    "AB12CD34EF",
                    "--version",
                    "2.6.0",
                    "--build-number",
                    "12",
                ]
            )
        self.assertEqual(rc, 0)
        plan = json.loads(buf.getvalue())
        self.assertEqual(
            plan["signing"]["targetProfiles"],
            {
                "Ultra": "Ultra iOS",
                "ExpoWidgetsTarget": "Ultra Widgets",
                "expo-sharing-extension": "Ultra Share",
            },
        )
        self.assertEqual(
            plan["exportOptionsPreview"]["provisioningProfiles"],
            {
                "ai.mipmap.ultra": "Ultra iOS",
                "ai.mipmap.ultra.widgets": "Ultra Widgets",
                "ai.mipmap.ultra.sharing": "Ultra Share",
            },
        )
        self.assertIn("-xcconfig", plan["commands"]["archive"]["argv"])
        self.assertEqual(plan["commands"]["podInstall"]["env"]["ULTRA_IOS_TESTFLIGHT"], "1")
        self.assertEqual(plan["commands"]["archive"]["env"]["ULTRA_IOS_BUILD_NUMBER"], "12")

        dry_buf = io.StringIO()
        with redirect_stdout(dry_buf):
            dry_rc = ios.main(
                [
                    "archive",
                    "--dry-run",
                    "--signing-style",
                    "manual",
                    "--team-id",
                    "AB12CD34EF",
                    "--build-number",
                    "12",
                ]
            )
        self.assertEqual(dry_rc, 0)
        dry = json.loads(dry_buf.getvalue())
        self.assertTrue(dry["dryRun"])
        self.assertIn("ULTRA_PROVISIONING_PROFILE_SPECIFIER_Ultra = Ultra iOS", dry["archiveXcconfig"])
        self.assertIn(
            "ULTRA_PROVISIONING_PROFILE_SPECIFIER_expo_sharing_extension = Ultra Share",
            dry["archiveXcconfig"],
        )
        self.assertIn(
            "ULTRA_PROVISIONING_PROFILE_SPECIFIER_ExpoWidgetsTarget = Ultra Widgets",
            dry["archiveXcconfig"],
        )

    def test_cli_pod_install_and_archive_pass_opt_in_env_and_write_xcconfig(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mobile_root = root / "apps" / "mobile"
            ios_dir = _create_valid_ios_fixture(mobile_root, team_id="AB12CD34EF")
            (ios_dir / "Podfile").write_text("platform :ios, '18.0'\n", encoding="utf-8")
            (ios_dir / "Ultra.xcworkspace").mkdir(parents=True, exist_ok=True)
            out_dir = root / "out"

            with mock.patch.object(ios, "repo_root_from_script", return_value=root), mock.patch.object(
                ios.subprocess, "run"
            ) as mock_run:
                rc_pod = ios.main(
                    ["pod-install", "--ios-dir", str(ios_dir), "--allow-unconfigured-mobile"]
                )
                self.assertEqual(rc_pod, 0)
                self.assertEqual(mock_run.call_count, 1)
                pod_args, pod_kwargs = mock_run.call_args
                self.assertEqual(pod_args[0], ["pod", "install"])
                self.assertEqual(pod_kwargs["cwd"], ios_dir)
                self.assertEqual(pod_kwargs["env"]["ULTRA_IOS_TESTFLIGHT"], "1")
                self.assertEqual(pod_kwargs["env"]["T3CODE_ALLOW_UNCONFIGURED_MOBILE"], "1")

                mock_run.reset_mock()
                rc_arch = ios.main(
                    [
                        "archive",
                        "--signing-style",
                        "manual",
                        "--team-id",
                        "AB12CD34EF",
                        "--version",
                        "2.6.0",
                        "--build-number",
                        "55",
                        "--output-dir",
                        str(out_dir),
                    ]
                )
                self.assertEqual(rc_arch, 0)
                self.assertEqual(mock_run.call_count, 2)
                archive_call, export_call = mock_run.call_args_list
                self.assertIn("-xcconfig", archive_call.args[0])
                self.assertEqual(archive_call.kwargs["env"]["ULTRA_IOS_TESTFLIGHT"], "1")
                self.assertEqual(archive_call.kwargs["env"]["ULTRA_IOS_BUILD_NUMBER"], "55")
                self.assertEqual(export_call.kwargs["env"]["ULTRA_IOS_TESTFLIGHT"], "1")

                xcconfig_file = out_dir / ios.ARCHIVE_XCCONFIG_NAME
                self.assertTrue(xcconfig_file.is_file())
                xcconfig_text = xcconfig_file.read_text(encoding="utf-8")
                self.assertIn("ULTRA_PROVISIONING_PROFILE_SPECIFIER_Ultra = Ultra iOS", xcconfig_text)
                self.assertIn(
                    "ULTRA_PROVISIONING_PROFILE_SPECIFIER_expo_sharing_extension = Ultra Share",
                    xcconfig_text,
                )
                self.assertIn(
                    "ULTRA_PROVISIONING_PROFILE_SPECIFIER_ExpoWidgetsTarget = Ultra Widgets",
                    xcconfig_text,
                )

                for rel in (
                    "Ultra/Info.plist",
                    "ExpoWidgetsTarget/Info.plist",
                    "expo-sharing-extension/Info.plist",
                ):
                    with (ios_dir / rel).open("rb") as fh:
                        plist = plistlib.load(fh)
                    self.assertEqual(plist["CFBundleVersion"], "55")
                    self.assertEqual(plist["CFBundleShortVersionString"], "2.6.0")


if __name__ == "__main__":
    unittest.main()
