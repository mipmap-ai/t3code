from __future__ import annotations

import datetime
import io
import json
import plistlib
import struct
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from mipmap.testflight.entitlements import (
    DEFAULT_MAS_BUNDLE_ID,
    DEFAULT_MAS_PRODUCT_NAME,
    EntitlementsError,
    MasEntitlementsConfig,
    build_inherit_entitlements,
    build_login_helper_entitlements,
    build_main_entitlements,
    inspect_provisioning_profile,
    validate_inherit_entitlements,
    validate_main_entitlements,
    validate_provisioning_profile_for_mas,
    write_entitlements_set,
)
from mipmap.testflight.packaging import (
    DESKTOP_MAIN_ENTRY,
    REQUIRED_NATIVE_HELPER_RELPATHS,
    SERVER_BIN_ENTRY,
    SERVER_CLIENT_INDEX_ENTRY,
    MasArtifactClass,
    MasPackagingConfig,
    PackagingError,
    PackagingMode,
    SigningOptions,
    _stage_isolated_app,
    build_packaging_env,
    infer_repo_root,
    main,
    plan_mas_packaging,
    normalize_installer_payload,
    validate_bundled_client_assets,
    verify_mas_bundle,
)

TESTFLIGHT_DIR = Path(__file__).resolve().parent


def _write_synthetic_profile(
    path: Path,
    *,
    app_id: str = "ABCDE12345.ai.mipmap.ultra",
    team_id: str = "ABCDE12345",
    app_groups: list[str] | None = None,
    platforms: list[str] | None = None,
    expired: bool = False,
) -> Path:
    now = datetime.datetime(2026, 12, 13, 12, 0, 0, tzinfo=datetime.timezone.utc)
    exp = now - datetime.timedelta(days=1) if expired else now + datetime.timedelta(days=180)
    plist_dict = {
        "Name": "Ultra MAS Distribution",
        "UUID": "11111111-2222-3333-4444-555555555555",
        "TeamName": "Mipmap Inc.",
        "TeamIdentifier": [team_id],
        "Platform": platforms if platforms is not None else ["OSX"],
        "ExpirationDate": exp,
        "Entitlements": {
            "com.apple.application-identifier": app_id,
            "com.apple.developer.team-identifier": team_id,
            "com.apple.security.application-groups": (
                app_groups if app_groups is not None else [f"{team_id}.ai.mipmap.ultra"]
            ),
            "beta-reports-active": True,
        },
    }
    xml_bytes = plistlib.dumps(plist_dict, fmt=plistlib.FMT_XML)
    # Wrap in synthetic non-XML CMS-like binary prefix/suffix to mirror real .provisionprofile files
    cms_payload = b"\x30\x82\x01\x00SYNTHETIC-CMS-HEADER" + xml_bytes + b"SYNTHETIC-CMS-TRAILER\x00"
    path.write_bytes(cms_payload)
    return path


def _write_fake_asar(asar_path: Path, files: dict[str, bytes]) -> None:
    """Write a minimal valid Electron ASAR archive containing the given relative paths."""
    root: dict[str, object] = {"files": {}}
    payload_chunks: list[bytes] = []
    offset = 0
    for rel_path, content in sorted(files.items()):
        parts = [p for p in rel_path.strip("/").split("/") if p]
        cursor = root
        for part in parts[:-1]:
            children = cursor.setdefault("files", {})  # type: ignore[assignment]
            assert isinstance(children, dict)
            cursor = children.setdefault(part, {"files": {}})
        children = cursor.setdefault("files", {})  # type: ignore[assignment]
        assert isinstance(children, dict)
        children[parts[-1]] = {"size": len(content), "offset": str(offset)}
        payload_chunks.append(content)
        offset += len(content)

    header_json = json.dumps(root, separators=(",", ":")).encode("utf-8")
    pad_len = (4 - (len(header_json) % 4)) % 4
    header_string_pickle = struct.pack("<II", len(header_json) + 4 + pad_len, len(header_json)) + header_json + (b"\x00" * pad_len)
    size_pickle = struct.pack("<II", 4, len(header_string_pickle))
    asar_path.parent.mkdir(parents=True, exist_ok=True)
    asar_path.write_bytes(size_pickle + header_string_pickle + b"".join(payload_chunks))


def _create_fake_mas_app(
    root: Path,
    *,
    bundle_id: str = DEFAULT_MAS_BUNDLE_ID,
    product_name: str = DEFAULT_MAS_PRODUCT_NAME,
    short_version: str = "0.1.16",
    build_number: str = "42",
    team_id: str | None = None,
    include_squirrel: bool = False,
    include_updater_yml: bool = False,
    include_embedded_profile: bool = False,
    include_su_feed_url: bool = False,
    include_asar: bool = True,
    include_server: bool = True,
    include_web_client: bool = True,
    include_web_asset_file: bool = True,
    include_node_modules: bool = True,
    include_native_helpers: bool = True,
) -> Path:
    app = root / f"{product_name}.app"
    contents = app / "Contents"
    frameworks = contents / "Frameworks"
    resources = contents / "Resources"
    (frameworks / "Electron Framework.framework").mkdir(parents=True, exist_ok=True)
    resources.mkdir(parents=True, exist_ok=True)
    if include_squirrel:
        (frameworks / "Squirrel.framework").mkdir(parents=True, exist_ok=True)
    if include_updater_yml:
        (resources / "app-update.yml").write_text("provider: github\n", encoding="utf-8")
    if include_embedded_profile:
        (contents / "embedded.provisionprofile").write_bytes(b"fake-profile")

    if include_asar:
        asar_files: dict[str, bytes] = {
            "package.json": json.dumps(
                {"name": "ai-mipmap-ultra", "version": short_version, "main": DESKTOP_MAIN_ENTRY}
            ).encode("utf-8"),
            DESKTOP_MAIN_ENTRY: b"// desktop boot\n",
        }
        if include_server:
            asar_files[SERVER_BIN_ENTRY] = b"// server entry\n"
        if include_web_client:
            asar_files[SERVER_CLIENT_INDEX_ENTRY] = (
                b'<!doctype html><script type="module" src="/assets/index-abc.js"></script>'
                b'<link rel="stylesheet" href="/assets/index-abc.css">'
            )
            if include_web_asset_file:
                asar_files["apps/server/dist/client/assets/index-abc.js"] = b"console.log('ok');"
                asar_files["apps/server/dist/client/assets/index-abc.css"] = b"body{}"
        if include_node_modules:
            asar_files["node_modules/node-pty/package.json"] = b'{"name":"node-pty"}'
        _write_fake_asar(resources / "app.asar", asar_files)

    if include_native_helpers:
        for rel in REQUIRED_NATIVE_HELPER_RELPATHS:
            helper_path = resources / rel
            helper_path.parent.mkdir(parents=True, exist_ok=True)
            helper_path.write_bytes(b"\xcf\xfa\xed\xfe")

    plist_data: dict[str, object] = {
        "CFBundleIdentifier": bundle_id,
        "CFBundleName": product_name,
        "CFBundleDisplayName": product_name,
        "CFBundleShortVersionString": short_version,
        "CFBundleVersion": build_number,
        "LSApplicationCategoryType": "public.app-category.developer-tools",
    }
    if team_id:
        plist_data["ElectronTeamID"] = team_id
    if include_su_feed_url:
        plist_data["SUFeedURL"] = "https://example.invalid/feed.xml"
    (contents / "Info.plist").write_bytes(plistlib.dumps(plist_data, fmt=plistlib.FMT_XML))
    return app


def _create_fake_repo(root: Path) -> Path:
    repo = root / "repo"
    electron_pkg = repo / "apps" / "desktop" / "node_modules" / "electron" / "package.json"
    electron_pkg.parent.mkdir(parents=True, exist_ok=True)
    electron_pkg.write_text(json.dumps({"name": "electron", "version": "44.10.1"}), encoding="utf-8")

    eb_cli = repo / "apps" / "desktop" / "node_modules" / "electron-builder" / "cli.js"
    eb_cli.parent.mkdir(parents=True, exist_ok=True)
    eb_cli.write_text("#!/usr/bin/env node\n", encoding="utf-8")
    return repo


class MasEntitlementsTests(unittest.TestCase):
    def test_checked_in_template_plists_are_valid(self) -> None:
        main_data = plistlib.loads((TESTFLIGHT_DIR / "entitlements.mas.plist").read_bytes())
        inherit_data = plistlib.loads((TESTFLIGHT_DIR / "entitlements.mas.inherit.plist").read_bytes())
        login_data = plistlib.loads((TESTFLIGHT_DIR / "entitlements.mas.loginhelper.plist").read_bytes())

        self.assertEqual(validate_main_entitlements(main_data, require_app_groups=False), [])
        self.assertEqual(validate_inherit_entitlements(inherit_data), [])
        self.assertEqual(login_data, {"com.apple.security.app-sandbox": True})

    def test_parameterized_entitlements_include_team_app_group(self) -> None:
        cfg = MasEntitlementsConfig(
            bundle_id="ai.mipmap.ultra",
            team_id="ABCDE12345",
            camera=True,
            keychain_access_groups=("ABCDE12345.ai.mipmap.ultra.webauthn",),
            associated_domains=("webcredentials:mipmap.ai",),
        )
        main_ent = build_main_entitlements(cfg)
        self.assertEqual(main_ent["com.apple.security.app-sandbox"], True)
        self.assertEqual(
            main_ent["com.apple.security.application-groups"],
            ["ABCDE12345.ai.mipmap.ultra"],
        )
        self.assertEqual(main_ent["com.apple.security.network.client"], True)
        self.assertEqual(main_ent["com.apple.security.network.server"], True)
        self.assertEqual(main_ent["com.apple.security.device.camera"], True)
        self.assertEqual(
            main_ent["keychain-access-groups"],
            ["ABCDE12345.ai.mipmap.ultra.webauthn"],
        )
        self.assertEqual(
            main_ent["com.apple.developer.associated-domains"],
            ["webcredentials:mipmap.ai"],
        )
        self.assertEqual(validate_main_entitlements(main_ent, require_app_groups=True), [])

    def test_rejects_forbidden_hardened_runtime_and_temp_exception_entitlements(self) -> None:
        for bad_key in (
            "com.apple.security.cs.disable-library-validation",
            "com.apple.security.cs.allow-unsigned-executable-memory",
            "com.apple.security.cs.allow-jit",
            "com.apple.security.temporary-exception.files.home-relative-path.read-write",
        ):
            cfg = MasEntitlementsConfig(extra_entitlements=((bad_key, True),))
            with self.assertRaises(EntitlementsError):
                build_main_entitlements(cfg)

    def test_inherit_and_login_helper_entitlements_are_strict(self) -> None:
        self.assertEqual(
            build_inherit_entitlements(),
            {
                "com.apple.security.app-sandbox": True,
                "com.apple.security.inherit": True,
            },
        )
        self.assertEqual(
            build_login_helper_entitlements(),
            {"com.apple.security.app-sandbox": True},
        )
        self.assertNotEqual(
            validate_inherit_entitlements(
                {
                    "com.apple.security.app-sandbox": True,
                    "com.apple.security.inherit": True,
                    "com.apple.security.network.client": True,
                }
            ),
            [],
        )

    def test_write_entitlements_set_creates_three_valid_plists(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-ent-") as tmp:
            files = write_entitlements_set(
                Path(tmp),
                MasEntitlementsConfig(bundle_id="ai.mipmap.ultra", team_id="ABCDE12345"),
            )
            self.assertTrue(files.main_plist.is_file())
            self.assertTrue(files.inherit_plist.is_file())
            self.assertTrue(files.login_helper_plist.is_file())
            main_parsed = plistlib.loads(files.main_plist.read_bytes())
            self.assertEqual(
                main_parsed["com.apple.security.application-groups"],
                ["ABCDE12345.ai.mipmap.ultra"],
            )

    def test_provisioning_profile_inspection_and_validation(self) -> None:
        ref_now = datetime.datetime(2026, 12, 13, 12, 0, 0, tzinfo=datetime.timezone.utc)
        with tempfile.TemporaryDirectory(prefix="mas-prof-") as tmp:
            valid_path = _write_synthetic_profile(Path(tmp) / "dist.provisionprofile")
            summary = inspect_provisioning_profile(valid_path, now=ref_now)
            self.assertEqual(summary.application_identifier, "ABCDE12345.ai.mipmap.ultra")
            self.assertEqual(summary.team_identifiers, ("ABCDE12345",))
            self.assertFalse(summary.is_expired)
            self.assertTrue(summary.beta_reports_active)

            main_ent = build_main_entitlements(
                MasEntitlementsConfig(bundle_id="ai.mipmap.ultra", team_id="ABCDE12345")
            )
            self.assertEqual(
                validate_provisioning_profile_for_mas(
                    summary,
                    bundle_id="ai.mipmap.ultra",
                    team_id="ABCDE12345",
                    main_entitlements=main_ent,
                ),
                [],
            )

            # Expired profile must fail
            expired_path = _write_synthetic_profile(
                Path(tmp) / "expired.provisionprofile", expired=True
            )
            expired_summary = inspect_provisioning_profile(expired_path, now=ref_now)
            errs = validate_provisioning_profile_for_mas(
                expired_summary,
                bundle_id="ai.mipmap.ultra",
                team_id="ABCDE12345",
                main_entitlements=main_ent,
            )
            self.assertTrue(any("expired" in e for e in errs))

            # Wildcard profile must fail for MAS distribution, pass when explicit not required
            wild_path = _write_synthetic_profile(
                Path(tmp) / "wild.provisionprofile", app_id="ABCDE12345.ai.mipmap.*"
            )
            wild_summary = inspect_provisioning_profile(wild_path, now=ref_now)
            dist_errs = validate_provisioning_profile_for_mas(
                wild_summary,
                bundle_id="ai.mipmap.ultra",
                team_id="ABCDE12345",
                main_entitlements=main_ent,
                require_distribution_explicit_app_id=True,
            )
            self.assertTrue(any("must exactly match" in e for e in dist_errs))
            dev_errs = validate_provisioning_profile_for_mas(
                wild_summary,
                bundle_id="ai.mipmap.ultra",
                team_id="ABCDE12345",
                main_entitlements=main_ent,
                require_distribution_explicit_app_id=False,
            )
            self.assertEqual(dev_errs, [])


class MasPackagingPolicyTests(unittest.TestCase):
    def test_installer_permissions_do_not_follow_external_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "Ultra.app"
            app.mkdir(mode=0o700)
            for name, mode in (("data", 0o600), ("app", 0o700)):
                (app / name).touch(mode=mode)
            external = Path(tmp) / "private"
            external.touch(mode=0o600)
            (app / "link").symlink_to(external)
            self.assertTrue(normalize_installer_payload(app))
            self.assertEqual([item.stat().st_mode & 0o777 for item in
                              (app, app / "data", app / "app", external)],
                             [0o755, 0o644, 0o755, 0o600])
            self.assertFalse(normalize_installer_payload(app))

    def test_unsigned_sanity_plan_is_isolated_and_not_upload_eligible(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-plan-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)
            out_dir = root / "out"
            cfg = MasPackagingConfig(
                repo_root=repo,
                output_dir=out_dir,
                short_version="0.1.16",
                build_number="1",
            )
            plan = plan_mas_packaging(cfg)
            self.assertEqual(plan["artifactClass"], MasArtifactClass.MAS_UNSIGNED_SANITY.value)
            self.assertFalse(plan["signed"])
            self.assertFalse(plan["uploadEligible"])
            self.assertEqual(plan["bundleId"], "ai.mipmap.ultra")
            self.assertEqual(plan["productName"], "Ultra Code")
            self.assertEqual(plan["electronVersion"], "44.10.1")
            eb = plan["electronBuilderConfig"]
            self.assertIsNone(eb["publish"])
            self.assertFalse(eb["forceCodeSigning"])
            self.assertFalse(eb["mas"]["hardenedRuntime"])
            self.assertIsNone(eb["mas"]["identity"])
            self.assertEqual(eb["mac"]["target"], ["mas"])
            self.assertTrue(eb["electronFuses"]["resetAdHocDarwinSignature"])

    def test_signed_testflight_plan_requires_team_profile_and_signing_ref(self) -> None:
        ref_now = datetime.datetime(2026, 12, 13, 12, 0, 0, tzinfo=datetime.timezone.utc)
        with tempfile.TemporaryDirectory(prefix="mas-signed-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)
            profile = _write_synthetic_profile(root / "ultra.provisionprofile")
            out_dir = root / "out"

            # Missing signing identity / csc ref must fail
            bad_cfg = MasPackagingConfig(
                repo_root=repo,
                output_dir=out_dir,
                short_version="0.1.16",
                build_number="100",
                mode=PackagingMode.SIGNED_TESTFLIGHT,
                signing=SigningOptions(team_id="ABCDE12345", provisioning_profile=profile),
            )
            with self.assertRaises(PackagingError):
                plan_mas_packaging(bad_cfg, now=ref_now)

            # Full signed config succeeds in plan mode without performing real signing
            good_cfg = MasPackagingConfig(
                repo_root=repo,
                output_dir=out_dir,
                short_version="0.1.16",
                build_number="100",
                mode=PackagingMode.SIGNED_TESTFLIGHT,
                signing=SigningOptions(
                    team_id="ABCDE12345",
                    provisioning_profile=profile,
                    app_signing_identity="Apple Distribution: Mipmap Inc. (ABCDE12345)",
                    installer_signing_identity="3rd Party Mac Developer Installer: Mipmap Inc. (ABCDE12345)",
                ),
            )
            plan = plan_mas_packaging(good_cfg, now=ref_now)
            self.assertEqual(plan["artifactClass"], MasArtifactClass.MAS_SIGNED_TESTFLIGHT.value)
            self.assertTrue(plan["signed"])
            self.assertTrue(plan["uploadEligible"])
            eb = plan["electronBuilderConfig"]
            self.assertTrue(eb["forceCodeSigning"])
            self.assertFalse(eb["electronFuses"]["resetAdHocDarwinSignature"])
            self.assertEqual(eb["mac"]["extendInfo"]["ElectronTeamID"], "ABCDE12345")
            self.assertEqual(eb["mas"]["provisioningProfile"], str(profile.resolve()))
            self.assertEqual(
                plan["entitlements"]["main"]["com.apple.security.application-groups"],
                ["ABCDE12345.ai.mipmap.ultra"],
            )

    def test_refuses_output_inside_repo_or_existing_app_bundle(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-guard-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)

            # Output inside repo root must be rejected
            with self.assertRaises(PackagingError):
                plan_mas_packaging(
                    MasPackagingConfig(
                        repo_root=repo,
                        output_dir=repo / "dist-mas",
                        short_version="0.1.16",
                        build_number="1",
                    )
                )

            # Output inside existing .app must be rejected (never repurpose local unsigned binary)
            with self.assertRaises(PackagingError):
                plan_mas_packaging(
                    MasPackagingConfig(
                        repo_root=repo,
                        output_dir=root / "Ultra.app" / "Contents",
                        short_version="0.1.16",
                        build_number="1",
                    )
                )

    def test_env_scrubbing_and_secret_hygiene(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-env-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)
            base_env = {
                "PATH": "/usr/bin:/bin",
                "CSC_LINK": "SUPER_SECRET_P12_DATA",
                "CSC_KEY_PASSWORD": "SUPER_SECRET_PASSWORD",
                "APPLE_API_KEY": "SECRET_KEY",
                "GH_TOKEN": "ghp_secret",
                "CUSTOM_P12_VAR": "base64-cert-ref",
                "CUSTOM_PASS_VAR": "cert-pass-ref",
            }
            unsigned_cfg = MasPackagingConfig(
                repo_root=repo,
                output_dir=root / "out",
                short_version="0.1.16",
                build_number="1",
                mode=PackagingMode.UNSIGNED_SANITY,
            )
            env_unsigned = build_packaging_env(unsigned_cfg, base_env=base_env)
            self.assertEqual(env_unsigned["CSC_IDENTITY_AUTO_DISCOVERY"], "false")
            self.assertNotIn("CSC_LINK", env_unsigned)
            self.assertNotIn("CSC_KEY_PASSWORD", env_unsigned)
            self.assertNotIn("APPLE_API_KEY", env_unsigned)
            self.assertNotIn("GH_TOKEN", env_unsigned)

            signed_cfg = MasPackagingConfig(
                repo_root=repo,
                output_dir=root / "out",
                short_version="0.1.16",
                build_number="1",
                mode=PackagingMode.SIGNED_TESTFLIGHT,
                signing=SigningOptions(
                    team_id="ABCDE12345",
                    csc_link_env="CUSTOM_P12_VAR",
                    csc_key_password_env="CUSTOM_PASS_VAR",
                ),
            )
            env_signed = build_packaging_env(signed_cfg, base_env=base_env)
            self.assertEqual(env_signed["CSC_LINK"], "base64-cert-ref")
            self.assertEqual(env_signed["CSC_KEY_PASSWORD"], "cert-pass-ref")
            self.assertNotIn("APPLE_API_KEY", env_signed)
            self.assertNotIn("GH_TOKEN", env_signed)
            # Redacted dict never leaks secret bytes
            redacted = json.dumps(signed_cfg.signing.to_redacted_dict())
            self.assertNotIn("base64-cert-ref", redacted)
            self.assertNotIn("cert-pass-ref", redacted)

    def test_verify_mas_bundle_detects_darwin_runtime_and_updater_leaks(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-ver-") as tmp:
            root = Path(tmp)
            good_app = _create_fake_mas_app(root / "good")
            res_good = verify_mas_bundle(
                good_app,
                expected_bundle_id="ai.mipmap.ultra",
                expected_product_name="Ultra Code",
                expected_short_version="0.1.16",
                expected_build_number="42",
                require_signed=False,
            )
            self.assertTrue(res_good.passed)
            self.assertTrue(res_good.mas_runtime_verified)

            # Standard darwin Electron has Squirrel.framework -> must fail MAS runtime check
            darwin_app = _create_fake_mas_app(root / "darwin", include_squirrel=True)
            res_darwin = verify_mas_bundle(darwin_app, expected_bundle_id="ai.mipmap.ultra")
            self.assertFalse(res_darwin.passed)
            self.assertFalse(res_darwin.mas_runtime_verified)
            self.assertTrue(any("Squirrel.framework" in e for e in res_darwin.errors))

            # Updater files / keys must fail
            updater_app = _create_fake_mas_app(
                root / "updater", include_updater_yml=True, include_su_feed_url=True
            )
            res_upd = verify_mas_bundle(updater_app)
            self.assertFalse(res_upd.passed)
            self.assertTrue(any("app-update.yml" in e for e in res_upd.errors))
            self.assertTrue(any("SUFeedURL" in e for e in res_upd.errors))

            # require_signed without embedded profile and pkg must fail
            res_unsig = verify_mas_bundle(good_app, require_signed=True)
            self.assertFalse(res_unsig.passed)
            self.assertTrue(any("embedded.provisionprofile" in e for e in res_unsig.errors))
            self.assertTrue(any(".pkg" in e for e in res_unsig.errors))

    def test_cli_render_entitlements_and_plan(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-cli-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)
            ent_out = root / "ent"
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = main(
                    [
                        "render-entitlements",
                        "--output-dir",
                        str(ent_out),
                        "--bundle-id",
                        "ai.mipmap.ultra",
                        "--team-id",
                        "ABCDE12345",
                    ]
                )
            self.assertEqual(rc, 0)
            parsed = json.loads(buf.getvalue())
            self.assertEqual(
                parsed["main"]["com.apple.security.application-groups"],
                ["ABCDE12345.ai.mipmap.ultra"],
            )

            plan_buf = io.StringIO()
            err_buf = io.StringIO()
            with redirect_stdout(plan_buf), redirect_stderr(err_buf):
                rc_plan = main(
                    [
                        "plan",
                        "--repo-root",
                        str(repo),
                        "--output-dir",
                        str(root / "plan-out"),
                        "--short-version",
                        "0.1.16",
                        "--build-number",
                        "7",
                    ]
                )
            self.assertEqual(rc_plan, 0, err_buf.getvalue())
            plan_json = json.loads(plan_buf.getvalue())
            self.assertEqual(plan_json["artifactClass"], "mas-unsigned-sanity")
            self.assertEqual(plan_json["bundleId"], "ai.mipmap.ultra")
            self.assertEqual(plan_json["productName"], "Ultra Code")

    def test_signed_mode_forbids_skip_server_and_skip_native_helpers(self) -> None:
        ref_now = datetime.datetime(2026, 12, 13, 12, 0, 0, tzinfo=datetime.timezone.utc)
        with tempfile.TemporaryDirectory(prefix="mas-signed-complete-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)
            profile = _write_synthetic_profile(root / "ultra.provisionprofile")
            signing = SigningOptions(
                team_id="ABCDE12345",
                provisioning_profile=profile,
                app_signing_identity="Apple Distribution: Mipmap Inc. (ABCDE12345)",
            )
            for mode in (PackagingMode.SIGNED_TESTFLIGHT, PackagingMode.SIGNED_DEV):
                with self.assertRaisesRegex(PackagingError, "skip-server"):
                    plan_mas_packaging(
                        MasPackagingConfig(
                            repo_root=repo,
                            output_dir=root / f"out-nosrv-{mode.value}",
                            short_version="0.1.16",
                            build_number="10",
                            mode=mode,
                            include_server=False,
                            signing=signing,
                        ),
                        now=ref_now,
                    )
                with self.assertRaisesRegex(PackagingError, "skip-native-helpers"):
                    plan_mas_packaging(
                        MasPackagingConfig(
                            repo_root=repo,
                            output_dir=root / f"out-nohelper-{mode.value}",
                            short_version="0.1.16",
                            build_number="10",
                            mode=mode,
                            include_native_helpers=False,
                            signing=signing,
                        ),
                        now=ref_now,
                    )

    def test_validate_bundled_client_assets_requires_index_and_referenced_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-client-") as tmp:
            client_dir = Path(tmp) / "client"
            with self.assertRaisesRegex(PackagingError, "index.html"):
                validate_bundled_client_assets(client_dir)

            client_dir.mkdir(parents=True)
            (client_dir / "index.html").write_text("<html><body>empty</body></html>", encoding="utf-8")
            with self.assertRaisesRegex(PackagingError, "no local static assets"):
                validate_bundled_client_assets(client_dir)

            (client_dir / "index.html").write_text(
                '<script src="/assets/app.js"></script><link href="/assets/app.css">',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(PackagingError, "missing files"):
                validate_bundled_client_assets(client_dir)

            (client_dir / "assets").mkdir()
            (client_dir / "assets" / "app.js").write_text("console.log(1);", encoding="utf-8")
            (client_dir / "assets" / "app.css").write_text("body{}", encoding="utf-8")
            refs = validate_bundled_client_assets(client_dir)
            self.assertEqual(refs, ["assets/app.js", "assets/app.css"])

    def test_stage_isolated_app_fails_when_server_or_web_assets_missing(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-stage-") as tmp:
            root = Path(tmp)
            repo = _create_fake_repo(root)
            (repo / "apps" / "desktop" / "dist-electron").mkdir(parents=True)
            (repo / "apps" / "desktop" / "dist-electron" / "boot.cjs").write_text(
                "// boot\n", encoding="utf-8"
            )
            cfg = MasPackagingConfig(
                repo_root=repo,
                output_dir=root / "out",
                short_version="0.1.16",
                build_number="1",
                include_server=True,
                include_native_helpers=False,
            )
            with self.assertRaisesRegex(PackagingError, "bin.mjs"):
                _stage_isolated_app(cfg, root / "out" / "staging", electron_version="44.10.1")

            (repo / "apps" / "server" / "dist").mkdir(parents=True)
            (repo / "apps" / "server" / "dist" / "bin.mjs").write_text("// srv\n", encoding="utf-8")
            with self.assertRaisesRegex(PackagingError, "index.html"):
                _stage_isolated_app(cfg, root / "out" / "staging", electron_version="44.10.1")

            client_dir = repo / "apps" / "server" / "dist" / "client"
            client_dir.mkdir(parents=True)
            (client_dir / "index.html").write_text(
                '<script src="/assets/missing.js"></script>', encoding="utf-8"
            )
            with self.assertRaisesRegex(PackagingError, "missing files"):
                _stage_isolated_app(cfg, root / "out" / "staging", electron_version="44.10.1")

    def test_verify_mas_bundle_enforces_runtime_completeness_and_web_assets(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mas-rt-") as tmp:
            root = Path(tmp)

            # Complete bundle passes runtime checks
            full_app = _create_fake_mas_app(root / "full")
            res_full = verify_mas_bundle(
                full_app,
                expected_bundle_id="ai.mipmap.ultra",
                require_runtime_complete=True,
                require_native_helpers=True,
            )
            self.assertTrue(res_full.passed, res_full.errors)
            self.assertTrue(res_full.runtime_complete)
            self.assertTrue(res_full.server_bundle_present)
            self.assertTrue(res_full.web_assets_verified)
            self.assertEqual(res_full.web_asset_count, 2)
            self.assertTrue(res_full.server_dependencies_present)
            self.assertEqual(res_full.native_helpers_present, REQUIRED_NATIVE_HELPER_RELPATHS)

            # Missing server bin.mjs fails
            no_srv = _create_fake_mas_app(root / "no-srv", include_server=False)
            res_no_srv = verify_mas_bundle(no_srv, require_runtime_complete=True)
            self.assertFalse(res_no_srv.passed)
            self.assertFalse(res_no_srv.runtime_complete)
            self.assertTrue(any("bin.mjs" in e for e in res_no_srv.errors))

            # Missing referenced web asset fails
            bad_web = _create_fake_mas_app(root / "bad-web", include_web_asset_file=False)
            res_bad_web = verify_mas_bundle(bad_web, require_runtime_complete=True)
            self.assertFalse(res_bad_web.passed)
            self.assertFalse(res_bad_web.web_assets_verified)
            self.assertTrue(any("missing web client assets" in e for e in res_bad_web.errors))

            # Missing node_modules fails
            no_deps = _create_fake_mas_app(root / "no-deps", include_node_modules=False)
            res_no_deps = verify_mas_bundle(no_deps, require_runtime_complete=True)
            self.assertFalse(res_no_deps.passed)
            self.assertFalse(res_no_deps.server_dependencies_present)
            self.assertTrue(any("node_modules" in e for e in res_no_deps.errors))

            # Signed verification forces runtime completeness and native helpers even if require_runtime_complete=False
            incomplete_signed = _create_fake_mas_app(
                root / "inc-signed",
                include_embedded_profile=True,
                include_server=False,
                include_native_helpers=False,
            )
            fake_pkg = root / "inc-signed" / "Ultra.pkg"
            fake_pkg.write_bytes(b"pkg")
            res_inc = verify_mas_bundle(
                incomplete_signed,
                pkg_path=fake_pkg,
                require_signed=True,
                require_runtime_complete=False,
            )
            self.assertFalse(res_inc.passed)
            self.assertTrue(any("bin.mjs" in e for e in res_inc.errors))
            self.assertTrue(any("t3-resource-monitor" in e for e in res_inc.errors))

    def test_plan_reuses_production_staging_bridge_on_real_repo(self) -> None:
        real_repo = infer_repo_root()
        with tempfile.TemporaryDirectory(prefix="mas-real-plan-") as tmp:
            plan = plan_mas_packaging(
                MasPackagingConfig(
                    repo_root=real_repo,
                    output_dir=Path(tmp) / "out",
                    short_version="0.1.16",
                    build_number="1",
                    arch="arm64",
                )
            )
            self.assertTrue(plan["productionStagingBridgeAvailable"])
            self.assertTrue(plan["runtimeCompletenessRequired"])
            self.assertGreater(plan["stagedDependencyCount"], 10)
            self.assertEqual(plan["bundleId"], "ai.mipmap.ultra")
            eb = plan["electronBuilderConfig"]
            self.assertIn("!**/node_modules/@cursor/sdk-*/**/*", eb["files"])
            self.assertIn("**/node_modules/@transcribe-cpp/**/*.{dylib,so,so.*}", eb["asarUnpack"])


if __name__ == "__main__":
    unittest.main()
