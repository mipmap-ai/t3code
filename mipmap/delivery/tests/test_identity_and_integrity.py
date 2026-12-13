from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from mipmap.delivery.constants import ArtifactClass
from mipmap.delivery.errors import IdentityError, IntegrityError, PolicyViolationError
from mipmap.delivery.identity import enforce_local_artifact_policy, verify_app_identity
from mipmap.delivery.integrity import compute_bundle_manifest, verify_staged_artifact_integrity
from mipmap.delivery.tests.fixtures import create_fake_app_bundle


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


if __name__ == "__main__":
    unittest.main()
