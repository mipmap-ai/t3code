from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from mipmap.delivery import cli
from mipmap.delivery.errors import ManifestError, PathGuardError
from mipmap.delivery.features_adapter import load_feature_catalog
from mipmap.delivery.moved_tests import load_moved_tests, resolve_test_command
from mipmap.delivery.tests.fixtures import (
    EIGHTEEN_FEATURE_IDS,
    FIFTEEN_FEATURE_IDS,
    make_feature_entry,
    make_features_document,
)


def _resolve_reference_repo() -> Path:
    env_repo = os.environ.get("MIPMAP_REFERENCE_REPO", "").strip()
    if env_repo:
        return Path(env_repo).expanduser().resolve(strict=False)
    here = Path(__file__).resolve()
    candidates: list[Path] = []
    if len(here.parents) > 3:
        candidates.append(here.parents[3])
    if len(here.parents) > 5:
        candidates.append(here.parents[5] / "integration")
    for candidate in candidates:
        if (candidate / "mipmap" / "features.json").is_file():
            return candidate
    raise AssertionError(
        "real reference manifest not found; set MIPMAP_REFERENCE_REPO or run adjacent to a fork root "
        f"(checked {[str(c) for c in candidates]})"
    )


class FeaturesAdapterTests(unittest.TestCase):
    def test_mobile_compiler_emits_a_journey_artifact(self) -> None:
        catalog = load_feature_catalog(_resolve_reference_repo(), expected_feature_count=None)
        mobile = next(f for f in catalog.features if f.id == "supernova-mobile")
        self.assertIn('--outputFile.json="$MIPMAP_EVIDENCE/react-compiler.json"', mobile.journeys[0].run)
        self.assertIn("ThreadBookmarksSheet", mobile.journeys[0].run)

    def test_loads_valid_15_feature_catalog(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            repo = Path(tmp) / "repo"
            doc = make_features_document(FIFTEEN_FEATURE_IDS)
            path = repo / "mipmap" / "features.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(doc), encoding="utf-8")

            catalog = load_feature_catalog(
                repo,
                expected_feature_count=15,
                expected_feature_ids=FIFTEEN_FEATURE_IDS,
            )
            self.assertEqual(len(catalog.features), 15)
            self.assertEqual(catalog.feature_ids(), FIFTEEN_FEATURE_IDS)
            self.assertEqual(len(catalog.digest_sha256), 64)

    def test_rejects_missing_file(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

    def test_rejects_invalid_json_and_empty_features(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            repo = Path(tmp) / "repo"
            path = repo / "mipmap" / "features.json"
            path.parent.mkdir(parents=True)

            path.write_text("{not-json", encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

            path.write_text(json.dumps({"features": []}), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

    def test_rejects_duplicate_ids_and_invalid_fields(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            repo = Path(tmp) / "repo"
            path = repo / "mipmap" / "features.json"
            path.parent.mkdir(parents=True)

            dup = {"features": [make_feature_entry("picks"), make_feature_entry("picks")]}
            path.write_text(json.dumps(dup), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

            repeated = make_feature_entry("picks")
            repeated["checks"] *= 2
            path.write_text(json.dumps({"features": [repeated]}), encoding="utf-8")
            with self.assertRaisesRegex(ManifestError, "duplicate check names"):
                load_feature_catalog(repo)

            bad_id = make_feature_entry("picks")
            bad_id["id"] = "Invalid_ID"
            path.write_text(json.dumps({"features": [bad_id]}), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

            bad_commit = make_feature_entry("picks")
            bad_commit["base"]["commit"] = "not-a-sha"
            path.write_text(json.dumps({"features": [bad_commit]}), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

            no_journeys = make_feature_entry("picks")
            no_journeys["journeys"] = []
            path.write_text(json.dumps({"features": [no_journeys]}), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo)

    def test_moved_tests_keep_flags_and_refuse_missing_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            repo = Path(tmp)
            for path in ("apps/mobile/src/new.test.ts", "apps/mobile/src/kept.test.ts", "a.story.ts", "b.story.ts"):
                (repo / path).parent.mkdir(parents=True, exist_ok=True)
                (repo / path).touch()
            moved = {
                "apps/mobile/src/old.test.ts": ("apps/mobile/src/new.test.ts",),
                "old.test.ts": ("a.story.ts", "b.story.ts"),
            }
            mobile = '. "$T3_PATCHER_ENV" && pnpm --dir apps/mobile exec vp test run'
            shared = '. "$T3_PATCHER_ENV" && node patcher/check.mjs vitest'
            for run, expected in (
                (f'{mobile} src/old.test.ts src/kept.test.ts -t "a|b"', f'{mobile} src/new.test.ts src/kept.test.ts -t "a|b"'),
                (f"{shared} old.test.ts", f"{shared} a.story.ts b.story.ts"),
                ("printf ok", "printf ok"),
            ):
                self.assertEqual(resolve_test_command(run, repo, moved), expected)
            # Vitest alone would pass this one on kept.test.ts.
            with self.assertRaisesRegex(ManifestError, "src/gone.test.ts"):
                resolve_test_command(f"{mobile} src/gone.test.ts src/kept.test.ts", repo, moved)

    def test_rejects_count_mismatch_and_escaping_symlink(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            outside = root / "outside.json"
            outside.write_text(json.dumps(make_features_document(("picks",))), encoding="utf-8")

            link_path = repo / "mipmap" / "features.json"
            link_path.parent.mkdir(parents=True)
            link_path.symlink_to(outside)
            with self.assertRaises(PathGuardError):
                load_feature_catalog(repo)

            link_path.unlink()
            link_path.write_text(json.dumps(make_features_document(("picks",))), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_feature_catalog(repo, expected_feature_count=15)

    def test_accepts_numeric_schema_version_and_rejects_invalid_schema_versions(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-") as tmp:
            repo = Path(tmp) / "repo"
            path = repo / "mipmap" / "features.json"
            path.parent.mkdir(parents=True)

            doc = make_features_document(("picks",))
            doc["schemaVersion"] = 1
            path.write_text(json.dumps(doc), encoding="utf-8")
            catalog = load_feature_catalog(repo)
            self.assertEqual(catalog.schema_version, 1)
            self.assertEqual(catalog.upstream_base_version, "0.1.16")

            for bad_ver in (0, -1, True, "", "   ", ["v1"]):
                doc["schemaVersion"] = bad_ver
                path.write_text(json.dumps(doc), encoding="utf-8")
                with self.subTest(schemaVersion=bad_ver):
                    with self.assertRaises(ManifestError):
                        load_feature_catalog(repo)

    def test_loads_18_feature_catalog_with_feature_controls_without_duplication(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-feat-18-") as tmp:
            repo = Path(tmp) / "repo"
            doc = make_features_document(EIGHTEEN_FEATURE_IDS)
            doc["generatedBy"] = "import_mipmap.py"
            path = repo / "mipmap" / "features.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(doc), encoding="utf-8")

            catalog = load_feature_catalog(
                repo,
                expected_feature_count=18,
                expected_feature_ids=EIGHTEEN_FEATURE_IDS,
            )
            self.assertEqual(len(catalog.features), 18)
            all_journeys = [
                (f.id, j.name) for f in catalog.features for j in f.journeys
            ]
            self.assertEqual(len(all_journeys), 19)
            self.assertIn(("journey-kit", "feature-controls"), all_journeys)

            # When features.json already declares feature-controls explicitly, do not duplicate or fail.
            for entry in doc["features"]:
                if entry["id"] == "journey-kit":
                    entry["journeys"].append(
                        {
                            "name": "feature-controls",
                            "proves": "Declared explicitly in features.json.",
                            "run": '. "$T3_PATCHER_ENV" && node patcher/journeys/feature-controls.mjs',
                        }
                    )
            path.write_text(json.dumps(doc), encoding="utf-8")
            catalog_explicit = load_feature_catalog(repo, expected_feature_count=18)
            controls_count = sum(
                1
                for f in catalog_explicit.features
                for j in f.journeys
                if j.name == "feature-controls"
            )
            self.assertEqual(controls_count, 1)

    def test_plan_against_real_integration_source_manifest(self) -> None:
        reference_repo = _resolve_reference_repo()
        manifest_path = reference_repo / "mipmap" / "features.json"
        self.assertTrue(manifest_path.is_file(), f"missing real manifest at {manifest_path}")

        raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        actual_count = len(raw_manifest["features"])
        self.assertGreaterEqual(actual_count, 16)

        catalog = load_feature_catalog(reference_repo, expected_feature_count=actual_count)
        self.assertEqual(catalog.schema_version, 1)
        self.assertEqual(catalog.upstream_base_version, "0.1.17")
        self.assertEqual(len(catalog.features), actual_count)
        moved = load_moved_tests(reference_repo)
        resolved = " ".join(
            resolve_test_command(command.run, reference_repo, moved)
            for feature in catalog.features
            for command in (*feature.checks, *feature.journeys)
        ).split()
        for successors in moved.values():
            for path in successors:
                self.assertIn(path.removeprefix("apps/mobile/"), resolved)
        self.assertIn("src/lib/mobileTheme.test.ts", resolved)
        self.assertIn("packages/client-runtime/src/picks.test.ts", resolved)
        self.assertTrue(
            any(
                j.name in ("feature-controls", "feature_controls")
                for f in catalog.features
                for j in f.journeys
            )
        )

        with tempfile.TemporaryDirectory(prefix="mipmap-real-plan-") as tmp:
            shadow = Path(tmp) / "shadow"
            out = io.StringIO()
            with redirect_stdout(out):
                rc = cli.main(
                    [
                        "plan",
                        "--repo-root",
                        str(reference_repo),
                        "--shadow-root",
                        str(shadow),
                        "--build-version",
                        "0.1.16-shadow.1",
                        "--expected-feature-count",
                        str(actual_count),
                        "--public-connect",
                        "--allow-dirty",
                    ]
                )
            self.assertEqual(rc, 0)
            plan = json.loads(out.getvalue())
            self.assertEqual(plan["featuresSchemaVersion"], 1)
            self.assertEqual(plan["featureCount"], actual_count)
            self.assertEqual(
                plan["manifestJourneyCount"],
                sum(len(f.journeys) for f in catalog.features),
            )
            self.assertEqual(plan["upstreamBaseVersion"], "0.1.17")
            self.assertTrue(plan["publicConnect"]["enabled"])
            self.assertEqual(plan["publicConnect"]["source"], ".env.example")
            self.assertEqual(plan["publicConnect"]["relayUrl"], "https://relay.t3.codes")
            self.assertEqual(plan["publicConnect"]["jwtTemplate"], "t3-relay")
            self.assertEqual(
                plan["repoChecks"][0]["run"],
                '. "$T3_PATCHER_ENV" && pnpm exec vp run check:changed v0.1.17',
            )


if __name__ == "__main__":
    unittest.main()
