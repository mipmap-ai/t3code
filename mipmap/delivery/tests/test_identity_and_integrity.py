from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from mipmap.delivery.channel import stage_and_promote
from mipmap.delivery.constants import ArtifactClass
from mipmap.delivery.errors import (
    IdentityError,
    IntegrityError,
    PolicyViolationError,
    TreeValidationError,
)
from mipmap.delivery.features_adapter import CommandSpec, load_feature_catalog
from mipmap.delivery.identity import (
    enforce_local_artifact_policy,
    validate_source_tree,
    verify_app_identity,
)
from mipmap.delivery.integrity import compute_bundle_manifest, verify_staged_artifact_integrity
from mipmap.delivery.pipeline import PipelineConfig, run_pipeline
from mipmap.delivery.tests.fixtures import (
    create_fake_app_bundle,
    init_temp_git_repo,
    make_features_document,
)


class IdentityAndIntegrityTests(unittest.TestCase):
    def test_valid_mipmap_app_passes_identity_and_deterministic_hashing(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-id-") as tmp:
            app = create_fake_app_bundle(Path(tmp), short_version="0.1.16-shadow.1")
            identity = verify_app_identity(app, expected_version="0.1.16-shadow.1")
            self.assertEqual(identity.bundle_id, "com.mipmap.desktop.shadow")
            self.assertEqual(identity.artifact_class, ArtifactClass.LOCAL_TEST_UNSIGNED)

            m1 = compute_bundle_manifest(app)
            m2 = compute_bundle_manifest(app)
            self.assertEqual(m1.bundle_sha256, m2.bundle_sha256)
            self.assertEqual(len(m1.bundle_sha256), 64)

            ai_app = create_fake_app_bundle(
                Path(tmp) / "ai-id",
                bundle_id="ai.mipmap.desktop",
                short_version="0.1.16-shadow.1",
            )
            ai_identity = verify_app_identity(ai_app, expected_version="0.1.16-shadow.1")
            self.assertEqual(ai_identity.bundle_id, "ai.mipmap.desktop")

    def test_ultra_requires_matching_names_and_keeps_previous_releases_verifiable(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = create_fake_app_bundle(
                root, app_name="Mipmap Desktop.app", bundle_name="Mipmap Desktop",
                display_name="Mipmap Desktop", executable_name="Mipmap Desktop",
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(old)
            self.assertEqual(
                verify_app_identity(old, allow_legacy_release=True).display_name, "Mipmap Desktop"
            )
            for name in ("Ultra (Nightly).app", "UltraClone.app"):
                with self.assertRaises(IdentityError):
                    verify_app_identity(create_fake_app_bundle(root, app_name=name))

    def test_rejects_t3_branding_and_official_updater_configs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-id-") as tmp:
            root = Path(tmp)

            bad_bundle_id = create_fake_app_bundle(
                root / "case1", bundle_id="com.t3tools.t3code"
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(bad_bundle_id)

            bad_name = create_fake_app_bundle(
                root / "case2", bundle_name="T3 Code (Beta)", display_name="T3 Code (Beta)"
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(bad_name)

            bad_app_filename = create_fake_app_bundle(
                root / "case3", app_name="T3 Code.app"
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(bad_app_filename)

            with_updater = create_fake_app_bundle(
                root / "case4", include_app_update_yml=True
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(with_updater)

            with_sparkle = create_fake_app_bundle(
                root / "case5", extra_plist={"SUFeedURL": "https://example.com/feed.xml"}
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(with_sparkle)

            with_official_url = create_fake_app_bundle(
                root / "case6",
                extra_plist={"CFBundleURL": "https://github.com/pingdotgg/t3code/releases"},
            )
            with self.assertRaises(IdentityError):
                verify_app_identity(with_official_url)

            non_exec = create_fake_app_bundle(root / "case7", make_executable=False)
            with self.assertRaises(IdentityError):
                verify_app_identity(non_exec)

            wrong_ver = create_fake_app_bundle(root / "case8", short_version="0.1.15")
            with self.assertRaises(IdentityError):
                verify_app_identity(wrong_ver, expected_version="0.1.16-shadow.1")

    def test_separates_local_unsigned_from_signed_public_releases(self) -> None:
        enforce_local_artifact_policy()
        with self.assertRaises(PolicyViolationError):
            enforce_local_artifact_policy(artifact_class=ArtifactClass.SIGNED_PUBLIC_RELEASE)
        with self.assertRaises(PolicyViolationError):
            enforce_local_artifact_policy(signed=True)
        with self.assertRaises(PolicyViolationError):
            enforce_local_artifact_policy(notarize=True)
        with self.assertRaises(PolicyViolationError):
            enforce_local_artifact_policy(publish=True)

    def test_rejects_escaping_symlink_and_detects_tampering(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-tamper-") as tmp:
            root = Path(tmp)
            outside = root / "outside.txt"
            outside.write_text("escape", encoding="utf-8")

            app = create_fake_app_bundle(root / "src")
            (app / "Contents" / "Resources" / "bad-link").symlink_to(outside)
            with self.assertRaises(IntegrityError):
                compute_bundle_manifest(app)

            # Remove bad link and build a valid staged artifact directory to test tamper detection
            (app / "Contents" / "Resources" / "bad-link").unlink()
            manifest = compute_bundle_manifest(app)
            art_dir = root / "artifacts" / manifest.bundle_sha256
            art_dir.mkdir(parents=True)
            app.rename(art_dir / app.name)
            manifest_path = art_dir / "manifest.json"
            manifest_path.write_text(json.dumps(manifest.to_dict()), encoding="utf-8")
            from mipmap.delivery.integrity import sha256_file

            receipt_path = art_dir / "receipt.json"
            receipt_path.write_text(
                json.dumps(
                    {
                        "bundleSha256": manifest.bundle_sha256,
                        "manifestSha256": sha256_file(manifest_path),
                        "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
                        "distributionAllowed": False,
                        "signedPublicRelease": False,
                    }
                ),
                encoding="utf-8",
            )

            # Baseline valid
            verify_staged_artifact_integrity(art_dir, expected_bundle_sha256=manifest.bundle_sha256)

            # Tamper with app payload
            asar = art_dir / app.name / "Contents" / "Resources" / "app.asar"
            asar.write_bytes(b"tampered-bytes")
            with self.assertRaises(IntegrityError):
                verify_staged_artifact_integrity(art_dir)

    def test_preserves_valid_internal_relative_symlinks_and_rejects_relative_escape(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-symlink-") as tmp:
            root = Path(tmp)
            app = create_fake_app_bundle(root / "src")
            versions_a = app / "Contents" / "Frameworks" / "Foo.framework" / "Versions" / "A"
            versions_a.mkdir(parents=True)
            (versions_a / "Foo").write_bytes(b"framework-bin")
            current = versions_a.parent / "Current"
            current.symlink_to("A")

            manifest = compute_bundle_manifest(app)
            symlink_entries = [e for e in manifest.entries if e["type"] == "symlink"]
            self.assertEqual(len(symlink_entries), 1)
            self.assertEqual(symlink_entries[0]["target"], "A")

            # Relative symlink escaping bundle root must fail closed
            escape_link = app / "Contents" / "Resources" / "escape"
            escape_link.symlink_to("../../../../outside")
            with self.assertRaises(Exception):
                compute_bundle_manifest(app)

    def _init_dotenv_repo(self, repo: Path) -> str:
        init_temp_git_repo(repo, make_features_document(("picks",)))
        (repo / ".gitignore").write_text(".env*\n!.env.example\n", encoding="utf-8")
        for rel in ("apps/web", "apps/desktop", "apps/server"):
            target = repo / rel
            target.mkdir(parents=True, exist_ok=True)
            (target / ".gitkeep").write_text("", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(repo), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "add gitignore and app dirs"], cwd=str(repo), check=True)
        head = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(repo),
            capture_output=True,
            text=True,
            check=True,
        )
        return head.stdout.strip()

    def test_rejects_clean_ignored_active_dotenv_across_build_recheck_and_stage_while_keeping_plan_usable(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-dotenv-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            head = self._init_dotenv_repo(repo)
            secret_token = "SUPER_SECRET_SHOULD_NEVER_APPEAR_IN_OUTPUT"

            # Ignored active dotenv files across repo root and app dirs (git remains clean)
            cases = (
                ".env",
                "apps/web/.env.local",
                "apps/desktop/.env.production",
                "apps/server/.env.production.local",
            )
            for rel in cases:
                dotenv_path = repo / rel
                dotenv_path.write_text(f"API_KEY={secret_token}\n", encoding="utf-8")
                with self.assertRaises(TreeValidationError) as ctx:
                    validate_source_tree(repo, require_clean=True, expected_head_commit=head)
                self.assertIn(rel, str(ctx.exception))
                self.assertNotIn(secret_token, str(ctx.exception))
                dotenv_path.unlink()

            # Pre-build enforcement and plan usability with ignored .env present
            root_env = repo / ".env"
            root_env.write_text(f"SECRET={secret_token}\n", encoding="utf-8")
            marker = root / "build-ran.marker"
            with self.assertRaises(TreeValidationError) as pre_ctx:
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        expected_head_commit=head,
                        build_commands=(CommandSpec(name="touch-marker", run=f"touch {marker}"),),
                        repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                        dry_run=False,
                    )
                )
            self.assertFalse(marker.exists())
            self.assertIn(".env", str(pre_ctx.exception))
            self.assertNotIn(secret_token, str(pre_ctx.exception))

            # Plan stays usable and reports only relative paths, never contents
            plan_res = run_pipeline(
                PipelineConfig(
                    repo_root=repo,
                    shadow_root=shadow,
                    build_version="0.1.16-shadow.1",
                    expected_head_commit=head,
                    dry_run=True,
                )
            )
            self.assertEqual(plan_res.plan["activeDotenvFiles"], [".env"])
            self.assertNotIn(secret_token, json.dumps(plan_res.plan))

            # Staging fails closed when ignored active dotenv exists
            app = create_fake_app_bundle(root / "prebuilt", short_version="0.1.16-shadow.1")
            ev_dir = root / "ev"
            ev_dir.mkdir()
            catalog = load_feature_catalog(repo)
            with self.assertRaises(TreeValidationError) as stage_ctx:
                stage_and_promote(
                    repo_root=repo,
                    shadow_root=shadow,
                    app_path=app,
                    evidence_dir=ev_dir,
                    catalog=catalog,
                    repo_head=head,
                    expected_version="0.1.16-shadow.1",
                )
            self.assertIn(".env", str(stage_ctx.exception))
            self.assertNotIn(secret_token, str(stage_ctx.exception))
            root_env.unlink()

            # Source recheck after build fails closed if build drops an ignored active dotenv
            with self.assertRaises(TreeValidationError) as recheck_ctx:
                run_pipeline(
                    PipelineConfig(
                        repo_root=repo,
                        shadow_root=shadow,
                        build_version="0.1.16-shadow.1",
                        expected_head_commit=head,
                        build_commands=(
                            CommandSpec(
                                name="drop-env",
                                run=f'printf "TOKEN={secret_token}\\n" > apps/web/.env.local',
                            ),
                        ),
                        repo_check_commands=(CommandSpec(name="repo-check", run="echo ok"),),
                        dry_run=False,
                    )
                )
            self.assertIn("apps/web/.env.local", str(recheck_ctx.exception))
            self.assertNotIn(secret_token, str(recheck_ctx.exception))

    def test_rejects_symlink_active_dotenv_without_reading_contents(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-dotenv-symlink-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            head = self._init_dotenv_repo(repo)
            secret_token = "SYMLINK_SECRET_VALUE_MUST_NOT_LEAK"

            outside_secret = root / "external.env"
            outside_secret.write_text(f"SECRET={secret_token}\n", encoding="utf-8")

            link_path = repo / "apps" / "web" / ".env.local"
            link_path.symlink_to(outside_secret)
            with self.assertRaises(TreeValidationError) as ctx:
                validate_source_tree(repo, require_clean=True, expected_head_commit=head)
            self.assertIn("apps/web/.env.local", str(ctx.exception))
            self.assertNotIn(secret_token, str(ctx.exception))
            link_path.unlink()

            # Dangling symlink must also fail closed
            dangling = repo / "apps" / "server" / ".env.production"
            dangling.symlink_to(root / "does-not-exist.env")
            with self.assertRaises(TreeValidationError) as dangling_ctx:
                validate_source_tree(repo, require_clean=True, expected_head_commit=head)
            self.assertIn("apps/server/.env.production", str(dangling_ctx.exception))

    def test_allows_safe_dotenv_example_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-dotenv-example-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            self._init_dotenv_repo(repo)
            for rel in (
                ".env.example",
                "apps/web/.env.example",
                "apps/desktop/.env.example",
                "apps/server/.env.example",
            ):
                (repo / rel).write_text("EXAMPLE_KEY=placeholder\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=str(repo), check=True)
            subprocess.run(["git", "commit", "-q", "-m", "add safe env examples"], cwd=str(repo), check=True)
            head = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=str(repo),
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()

            state = validate_source_tree(repo, require_clean=True, expected_head_commit=head)
            self.assertTrue(state.is_clean)
            self.assertEqual(state.active_dotenv_files, ())


if __name__ == "__main__":
    unittest.main()
