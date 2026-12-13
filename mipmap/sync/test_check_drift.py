#!/usr/bin/env python3
"""Portable unit and integration tests for mipmap/sync/check_drift.py."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

SYNC_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SYNC_DIR))

import check_drift as cd  # noqa: E402


def _git(repo: Path, args: list[str], *, bare: bool = False, env_extra: dict[str, str] | None = None) -> str:
    proc = cd.run_git(args, git_dir=repo if bare else None, cwd=None if bare else repo, env_extra=env_extra)
    return proc.stdout.decode("utf-8").strip()


def _commit_files(repo: Path, files: dict[str, bytes | str], message: str) -> str:
    for rel, content in files.items():
        p = repo / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, str):
            p.write_text(content, encoding="utf-8")
        else:
            p.write_bytes(content)
    _git(repo, ["add", "-A"])
    env = {
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    _git(repo, ["commit", "-q", "-m", message], env_extra=env)
    return _git(repo, ["rev-parse", "HEAD"])


def _build_synthetic_fixture(root: Path) -> dict[str, Any]:
    """Create minimal synthetic fork repo (with verified 2-patch import) and patcher repo."""
    patcher = root / "patcher"
    patcher.mkdir()
    _git(patcher, ["init", "-q", "-b", "main"])

    alpha_patch = (
        "diff --git a/app.txt b/app.txt\n"
        "--- a/app.txt\n"
        "+++ b/app.txt\n"
        "@@ -1 +1,2 @@\n"
        " base\n"
        "+alpha\n"
    ).encode("utf-8")
    beta_patch = (
        "diff --git a/beta.txt b/beta.txt\n"
        "new file mode 100644\n"
        "--- /dev/null\n"
        "+++ b/beta.txt\n"
        "@@ -0,0 +1 @@\n"
        "+beta\n"
    ).encode("utf-8")

    alpha_manifest = {
        "id": "alpha",
        "title": "Alpha",
        "summary": "Alpha feature",
        "version": 1,
        "base": "0.1.0",
        "checks": ["alpha-check"],
        "journeys": ["alpha-journey"],
        "themePreset": "aurora",
    }
    beta_manifest = {
        "id": "beta",
        "title": "Beta",
        "summary": "Beta feature",
        "version": 2,
        "base": "0.1.0",
        "checks": ["beta-check"],
        "journeys": [],
    }
    alpha_pj = (json.dumps(alpha_manifest, indent=2) + "\n").encode("utf-8")
    beta_pj = (json.dumps(beta_manifest, indent=2) + "\n").encode("utf-8")
    index_bytes = (json.dumps({"patches": [{"id": "alpha"}, {"id": "beta"}]}, indent=2) + "\n").encode("utf-8")

    import_patcher_rev = _commit_files(
        patcher,
        {
            "patches/index.json": index_bytes,
            "patches/alpha/patch.json": alpha_pj,
            "patches/alpha/changes.patch": alpha_patch,
            "patches/beta/patch.json": beta_pj,
            "patches/beta/changes.patch": beta_patch,
        },
        "initial patches",
    )
    _git(patcher, ["update-ref", "refs/remotes/origin/main", import_patcher_rev])

    # Build target fork repo with merge-base, fork, upstream, 2-parent merge, 2 patch commits, and anchor commit.
    fork = root / "fork"
    fork.mkdir()
    _git(fork, ["init", "-q", "-b", "main"])
    merge_base = _commit_files(fork, {"app.txt": "base\n"}, "merge base")

    _git(fork, ["checkout", "-q", "-b", "upstream-branch"])
    upstream_commit = _commit_files(fork, {"upstream.txt": "up\n"}, "upstream commit")
    _git(fork, ["update-ref", "refs/mipmap/upstream-base", upstream_commit])

    _git(fork, ["checkout", "-q", "main"])
    fork_commit = _commit_files(fork, {"fork.txt": "fork\n"}, "fork commit")
    _git(fork, ["update-ref", "refs/mipmap/fork-base", fork_commit])

    env = {
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    _git(fork, ["merge", "--no-ff", "-q", "-m", "merge upstream", upstream_commit], env_extra=env)
    merge_commit = _git(fork, ["rev-parse", "HEAD"])
    merge_tree = _git(fork, ["rev-parse", "HEAD^{tree}"])

    c1 = _commit_files(fork, {"app.txt": "base\nalpha\n"}, "import alpha")
    t1 = _git(fork, ["rev-parse", f"{c1}^{{tree}}"])
    c2 = _commit_files(fork, {"beta.txt": "beta\n"}, "import beta")
    t2 = _git(fork, ["rev-parse", f"{c2}^{{tree}}"])

    manifest = {
        "schemaVersion": 1,
        "generatedBy": "test",
        "patcher": {
            "revision": import_patcher_rev,
            "shortRevision": import_patcher_rev[:7],
            "indexJsonSha256": cd.sha256_bytes(index_bytes),
            "patchCount": 2,
        },
        "bases": {
            "fork": {"ref": "origin/main", "commit": fork_commit},
            "upstream": {"version": "0.1.0", "commit": upstream_commit},
            "mergeBase": merge_base,
            "mergeCommit": merge_commit,
            "mergeTree": merge_tree,
        },
        "stackComparison": {
            "importedPatchesTipCommit": c2,
            "importedPatchesTipTree": t2,
            "unaccountedCount": 0,
        },
        "features": [
            {
                "order": 1,
                **alpha_manifest,
                "source": {
                    "patcherRevision": import_patcher_rev,
                    "patchJsonSha256": cd.sha256_bytes(alpha_pj),
                    "changesPatchSha256": cd.sha256_bytes(alpha_patch),
                    "importedCommit": c1,
                    "importedTree": t1,
                },
            },
            {
                "order": 2,
                **beta_manifest,
                "source": {
                    "patcherRevision": import_patcher_rev,
                    "patchJsonSha256": cd.sha256_bytes(beta_pj),
                    "changesPatchSha256": cd.sha256_bytes(beta_patch),
                    "importedCommit": c2,
                    "importedTree": t2,
                },
            },
        ],
    }
    anchor_commit = _commit_files(
        fork,
        {cd.MANIFEST_PATH: json.dumps(manifest, indent=2) + "\n"},
        "add mipmap/features.json",
    )
    _git(fork, ["update-ref", "refs/mipmap/import-tip", anchor_commit])

    return {
        "patcher": patcher,
        "fork": fork,
        "importPatcherRev": import_patcher_rev,
        "forkCommit": fork_commit,
        "upstreamCommit": upstream_commit,
        "mergeCommit": merge_commit,
        "c1": c1,
        "c2": c2,
        "anchorCommit": anchor_commit,
        "manifest": manifest,
    }


class OngoingDriftTests(unittest.TestCase):
    def test_baseline_unrelated_patcher_commits_and_downstream_divergence(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-test-") as tmpdir:
            fx = _build_synthetic_fixture(Path(tmpdir))
            fork, patcher = fx["fork"], fx["patcher"]

            # 1. Clean baseline.
            res = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertTrue(res["ok"], res)
            self.assertTrue(res["importAnchor"]["verified"])
            self.assertTrue(res["importAnchor"]["treeReplayVerified"])
            self.assertEqual(res["featureDrift"]["driftCount"], 0)
            self.assertEqual(res["downstreamDivergence"]["commitCount"], 0)
            self.assertFalse(res["patcher"]["revisionChanged"])

            # 2. Unrelated patcher commit on origin/main is tolerated.
            new_patcher_rev = _commit_files(patcher, {"README.md": "unrelated docs\n"}, "docs: update readme")
            _git(patcher, ["update-ref", "refs/remotes/origin/main", new_patcher_rev])

            res2 = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertTrue(res2["ok"], res2)
            self.assertTrue(res2["patcher"]["revisionChanged"])
            self.assertEqual(res2["patcher"]["currentRevision"], new_patcher_rev)
            self.assertEqual(res2["patcher"]["importedRevision"], fx["importPatcherRev"])
            self.assertEqual(res2["featureDrift"]["driftCount"], 0)

            # 3. Formatter-only commit + downstream product divergence are tolerated and enumerated separately.
            formatted = json.dumps(fx["manifest"], separators=(",", ":")) + "\n"
            c_fmt = _commit_files(fork, {cd.MANIFEST_PATH: formatted}, "Format manifest")
            c_down = _commit_files(
                fork,
                {"app.txt": "base\nalpha\ndownstream\n", "downstream.txt": "new file\n"},
                "feat: intentional downstream work",
            )

            res3 = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertTrue(res3["ok"], res3)
            self.assertTrue(res3["importAnchor"]["verified"])
            self.assertEqual(res3["importAnchor"]["commit"], fx["anchorCommit"])
            self.assertEqual(res3["featureDrift"]["driftCount"], 0)

            div = res3["downstreamDivergence"]
            self.assertEqual(div["commitCount"], 2)
            self.assertEqual([c["commit"] for c in div["commits"]], [c_down, c_fmt])
            self.assertTrue(div["manifestBytesChanged"])
            self.assertFalse(div["manifestSemanticallyChanged"])
            self.assertEqual(
                {(f["status"], f["path"]) for f in div["changedFiles"]},
                {("M", "app.txt"), ("A", "downstream.txt"), ("M", cd.MANIFEST_PATH)},
            )

    def test_detects_added_deleted_and_changed_features(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-drift-") as tmpdir:
            fx = _build_synthetic_fixture(Path(tmpdir))
            fork, patcher = fx["fork"], fx["patcher"]

            # Modify alpha (patch.json + changes.patch), delete beta, add gamma in patcher origin/main.
            alpha_v2 = {
                "id": "alpha",
                "title": "Alpha v2",
                "summary": "Alpha feature",
                "version": 2,
                "base": "0.1.0",
                "checks": ["alpha-check", "extra-check"],
                "journeys": ["alpha-journey"],
                "themePreset": "nova",
            }
            alpha_patch_v2 = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha-v2\n"
            )
            gamma_manifest = {
                "id": "gamma",
                "title": "Gamma",
                "summary": "New feature",
                "version": 1,
                "base": "0.1.0",
                "checks": [],
                "journeys": [],
            }
            new_rev = _commit_files(
                patcher,
                {
                    "patches/index.json": json.dumps({"patches": [{"id": "alpha"}, {"id": "gamma"}]}, indent=2) + "\n",
                    "patches/alpha/patch.json": json.dumps(alpha_v2, indent=2) + "\n",
                    "patches/alpha/changes.patch": alpha_patch_v2,
                    "patches/gamma/patch.json": json.dumps(gamma_manifest, indent=2) + "\n",
                    "patches/gamma/changes.patch": "diff --git a/g.txt b/g.txt\nnew file mode 100644\n",
                },
                "patcher drift: add gamma, delete beta, update alpha",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", new_rev])

            res = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertFalse(res["ok"])
            self.assertTrue(res["importAnchor"]["verified"])
            self.assertTrue(res["importAnchor"]["treeReplayVerified"])

            fd = res["featureDrift"]
            self.assertEqual(fd["driftCount"], 3)
            self.assertEqual([a["id"] for a in fd["added"]], ["gamma"])
            self.assertEqual([d["id"] for d in fd["deleted"]], ["beta"])
            self.assertEqual([c["id"] for c in fd["changed"]], ["alpha"])
            reason_kinds = {r["kind"] for r in fd["changed"][0]["reasons"]}
            self.assertEqual(reason_kinds, {"changes_patch_sha256", "patch_json_sha256", "manifest_field"})
            changed_fields = {r["field"] for r in fd["changed"][0]["reasons"] if r["kind"] == "manifest_field"}
            self.assertEqual(changed_fields, {"title", "version", "checks", "themePreset"})

    def test_corruption_tampering_and_bad_inputs_structured(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-corrupt-") as tmpdir:
            root = Path(tmpdir)
            fx = _build_synthetic_fixture(root)
            fork, patcher = fx["fork"], fx["patcher"]

            # 1. Missing patcher repo -> structured JSON, exit 1, empty stderr.
            proc = subprocess.run(
                [
                    sys.executable,
                    str(SYNC_DIR / "check_drift.py"),
                    "--repo",
                    str(fork),
                    "--patcher-repo",
                    str(root / "missing-patcher"),
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(proc.stderr, "")
            out = json.loads(proc.stdout)
            self.assertFalse(out["ok"])
            self.assertEqual(out["error"]["kind"], "patcher_repo_or_ref_invalid")

            # 2. Untrusted fork ref -> fails verification.
            res_untrusted = cd.check_ongoing_drift(
                repo=fork,
                ref="HEAD",
                patcher_repo=patcher,
                trusted_fork_ref=fx["upstreamCommit"],
            )
            self.assertFalse(res_untrusted["ok"])
            self.assertFalse(res_untrusted["importAnchor"]["verified"])
            self.assertIn("untrusted_fork_commit", {e["kind"] for e in res_untrusted["importAnchor"]["verificationErrors"]})

            # 3. Corrupted manifest JSON in downstream commit -> structured failure.
            _commit_files(fork, {cd.MANIFEST_PATH: "{broken json"}, "corrupt manifest")
            proc_corrupt = subprocess.run(
                [
                    sys.executable,
                    str(SYNC_DIR / "check_drift.py"),
                    "--repo",
                    str(fork),
                    "--patcher-repo",
                    str(patcher),
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc_corrupt.returncode, 1)
            self.assertEqual(proc_corrupt.stderr, "")
            out_corrupt = json.loads(proc_corrupt.stdout)
            self.assertFalse(out_corrupt["ok"])
            self.assertEqual(out_corrupt["error"]["kind"], "manifest_missing_or_invalid")

            # 4. Tampered feature tree caught by real tree replay.
            _git(fork, ["checkout", "-q", "-b", "forged", fx["c1"]])
            c2_forged = _commit_files(fork, {"beta.txt": "FORGED\n"}, "forged beta")
            t2_forged = _git(fork, ["rev-parse", f"{c2_forged}^{{tree}}"])
            forged_manifest = json.loads(json.dumps(fx["manifest"]))
            forged_manifest["features"][1]["source"]["importedCommit"] = c2_forged
            forged_manifest["features"][1]["source"]["importedTree"] = t2_forged
            forged_manifest["stackComparison"]["importedPatchesTipCommit"] = c2_forged
            forged_manifest["stackComparison"]["importedPatchesTipTree"] = t2_forged
            forged_anchor = _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(forged_manifest, indent=2) + "\n"},
                "forged anchor",
            )
            res_forged = cd.check_ongoing_drift(
                repo=fork,
                ref="forged",
                patcher_repo=patcher,
                import_anchor=forged_anchor,
            )
            self.assertFalse(res_forged["ok"])
            self.assertFalse(res_forged["importAnchor"]["treeReplayVerified"])
            self.assertIn(
                "patch_tree_replay_mismatch",
                {e["kind"] for e in res_forged["importAnchor"]["verificationErrors"]},
            )

    def test_preserves_target_and_patcher_repos(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-preserve-") as tmpdir:
            fx = _build_synthetic_fixture(Path(tmpdir))
            fork, patcher = fx["fork"], fx["patcher"]

            fork_refs_before = _git(fork, ["show-ref"])
            patcher_refs_before = _git(patcher, ["show-ref"])
            fork_objs_before = _git(fork, ["count-objects", "-v"])
            patcher_objs_before = _git(patcher, ["count-objects", "-v"])

            res = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertTrue(res["ok"])

            self.assertEqual(_git(fork, ["show-ref"]), fork_refs_before)
            self.assertEqual(_git(patcher, ["show-ref"]), patcher_refs_before)
            self.assertEqual(_git(fork, ["count-objects", "-v"]), fork_objs_before)
            self.assertEqual(_git(patcher, ["count-objects", "-v"]), patcher_objs_before)

    def test_reviewed_refresh_and_stale_missing_detection(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-refresh-") as tmpdir:
            fx = _build_synthetic_fixture(Path(tmpdir))
            fork, patcher = fx["fork"], fx["patcher"]

            # Update alpha from v1 -> v2 in patcher origin/main.
            alpha_v2_manifest = {
                "id": "alpha",
                "title": "Alpha",
                "summary": "Alpha feature v2",
                "version": 2,
                "base": "0.1.0",
                "checks": ["alpha-check"],
                "journeys": ["alpha-journey"],
                "themePreset": "aurora",
            }
            alpha_v2_patch = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha-v2\n"
            ).encode("utf-8")
            alpha_v2_pj = (json.dumps(alpha_v2_manifest, indent=2) + "\n").encode("utf-8")
            index_bytes = (patcher / "patches" / "index.json").read_bytes()

            refresh_patcher_rev = _commit_files(
                patcher,
                {
                    "patches/alpha/patch.json": alpha_v2_pj,
                    "patches/alpha/changes.patch": alpha_v2_patch,
                },
                "alpha v2",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", refresh_patcher_rev])

            # Before refresh: drift is detected.
            res_drift = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertFalse(res_drift["ok"])
            self.assertEqual(res_drift["featureDrift"]["driftCount"], 1)
            self.assertEqual(res_drift["featureDrift"]["changed"][0]["id"], "alpha")

            # Build a refreshed manifest preserving historical provenance.
            refreshed_manifest = json.loads(json.dumps(fx["manifest"]))
            refreshed_manifest["features"][0]["summary"] = alpha_v2_manifest["summary"]
            refreshed_manifest["features"][0]["version"] = 2
            refreshed_manifest["features"][0]["source"]["patcherRevision"] = refresh_patcher_rev
            refreshed_manifest["features"][0]["source"]["patchJsonSha256"] = cd.sha256_bytes(alpha_v2_pj)
            refreshed_manifest["features"][0]["source"]["changesPatchSha256"] = cd.sha256_bytes(alpha_v2_patch)
            refreshed_manifest["refreshes"] = [
                {
                    "patcherRevision": refresh_patcher_rev,
                    "shortRevision": refresh_patcher_rev[:7],
                    "indexJsonSha256": cd.sha256_bytes(index_bytes),
                    "features": [
                        {
                            "id": "alpha",
                            "fromVersion": 1,
                            "toVersion": 2,
                            "patchJsonSha256": cd.sha256_bytes(alpha_v2_pj),
                            "changesPatchSha256": cd.sha256_bytes(alpha_v2_patch),
                        }
                    ],
                    "updatedPaths": ["app.txt"],
                }
            ]

            # 1. Stale native source (manifest updated to v2, app.txt left at v1) -> rejected.
            _git(fork, ["checkout", "-q", "-b", "stale-refresh", fx["anchorCommit"]])
            _commit_files(fork, {cd.MANIFEST_PATH: json.dumps(refreshed_manifest, indent=2) + "\n"}, "stale refresh")
            res_stale = cd.check_ongoing_drift(repo=fork, ref="stale-refresh", patcher_repo=patcher)
            self.assertFalse(res_stale["ok"])
            self.assertEqual(res_stale["featureDrift"]["driftCount"], 0)
            self.assertFalse(res_stale["refresh"]["verified"])
            self.assertIn("refresh_file_stale", {e["kind"] for e in res_stale["refresh"]["verificationErrors"]})

            # 2. Missing native source (app.txt removed) -> rejected.
            _git(fork, ["checkout", "-q", "-b", "missing-refresh", fx["anchorCommit"]])
            (fork / "app.txt").unlink()
            _commit_files(fork, {cd.MANIFEST_PATH: json.dumps(refreshed_manifest, indent=2) + "\n"}, "missing refresh")
            res_missing = cd.check_ongoing_drift(repo=fork, ref="missing-refresh", patcher_repo=patcher)
            self.assertFalse(res_missing["ok"])
            self.assertFalse(res_missing["refresh"]["verified"])
            self.assertIn("refresh_file_missing", {e["kind"] for e in res_missing["refresh"]["verificationErrors"]})

            # 3. Mismatched native source (wrong content in app.txt) -> rejected.
            _git(fork, ["checkout", "-q", "-b", "mismatch-refresh", fx["anchorCommit"]])
            _commit_files(
                fork,
                {
                    "app.txt": "base\nwrong\n",
                    cd.MANIFEST_PATH: json.dumps(refreshed_manifest, indent=2) + "\n",
                },
                "mismatch refresh",
            )
            res_mismatch = cd.check_ongoing_drift(repo=fork, ref="mismatch-refresh", patcher_repo=patcher)
            self.assertFalse(res_mismatch["ok"])
            self.assertFalse(res_mismatch["refresh"]["verified"])
            self.assertIn("refresh_file_mismatch", {e["kind"] for e in res_mismatch["refresh"]["verificationErrors"]})

            # 4. Untracked manifest edit without refreshes section -> rejected.
            _git(fork, ["checkout", "-q", "-b", "untracked-refresh", fx["anchorCommit"]])
            untracked_manifest = json.loads(json.dumps(refreshed_manifest))
            del untracked_manifest["refreshes"]
            _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha-v2\n",
                    cd.MANIFEST_PATH: json.dumps(untracked_manifest, indent=2) + "\n",
                },
                "untracked refresh",
            )
            res_untracked = cd.check_ongoing_drift(repo=fork, ref="untracked-refresh", patcher_repo=patcher)
            self.assertFalse(res_untracked["ok"])
            self.assertIn(
                "untracked_manifest_feature_change",
                {e["kind"] for e in res_untracked["refresh"]["verificationErrors"]},
            )

            # 5. Mutated historical provenance -> rejected.
            _git(fork, ["checkout", "-q", "-b", "mutated-provenance", fx["anchorCommit"]])
            mutated_manifest = json.loads(json.dumps(refreshed_manifest))
            mutated_manifest["patcher"]["revision"] = refresh_patcher_rev
            _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha-v2\n",
                    cd.MANIFEST_PATH: json.dumps(mutated_manifest, indent=2) + "\n",
                },
                "mutated provenance",
            )
            res_mutated = cd.check_ongoing_drift(repo=fork, ref="mutated-provenance", patcher_repo=patcher)
            self.assertFalse(res_mutated["ok"])
            self.assertIn(
                "historical_provenance_mutated",
                {e["kind"] for e in res_mutated["refresh"]["verificationErrors"]},
            )

            # 6. Clean intentional reviewed refresh -> verified and ok.
            _git(fork, ["checkout", "-q", "-b", "clean-refresh", fx["anchorCommit"]])
            _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha-v2\n",
                    cd.MANIFEST_PATH: json.dumps(refreshed_manifest, indent=2) + "\n",
                },
                "apply reviewed alpha v2 refresh",
            )
            res_clean = cd.check_ongoing_drift(repo=fork, ref="clean-refresh", patcher_repo=patcher)
            self.assertTrue(res_clean["ok"], res_clean)
            self.assertTrue(res_clean["importAnchor"]["verified"])
            self.assertTrue(res_clean["importAnchor"]["treeReplayVerified"])
            self.assertTrue(res_clean["refresh"]["verified"])
            self.assertTrue(res_clean["refresh"]["treeReplayVerified"])
            self.assertEqual(res_clean["refresh"]["verifiedPaths"], ["app.txt"])
            self.assertEqual(res_clean["featureDrift"]["driftCount"], 0)
            self.assertTrue(res_clean["downstreamDivergence"]["manifestSemanticallyChanged"])

            # 7. Unrelated patcher commit + unrelated downstream commit after refresh -> still ok.
            unrelated_rev = _commit_files(patcher, {"NOTES.md": "unrelated\n"}, "docs: notes")
            _git(patcher, ["update-ref", "refs/remotes/origin/main", unrelated_rev])
            _commit_files(fork, {"downstream.txt": "fork work\n"}, "feat: downstream work")
            res_after = cd.check_ongoing_drift(repo=fork, ref="clean-refresh", patcher_repo=patcher)
            self.assertTrue(res_after["ok"], res_after)
            self.assertTrue(res_after["refresh"]["verified"])
            self.assertEqual(res_after["featureDrift"]["driftCount"], 0)

            # 8. Subsequent patch drift (alpha v2 -> v3) -> detected.
            alpha_v3_manifest = {**alpha_v2_manifest, "version": 3, "summary": "Alpha feature v3"}
            v3_rev = _commit_files(
                patcher,
                {"patches/alpha/patch.json": json.dumps(alpha_v3_manifest, indent=2) + "\n"},
                "alpha v3",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", v3_rev])
            res_v3 = cd.check_ongoing_drift(repo=fork, ref="clean-refresh", patcher_repo=patcher)
            self.assertFalse(res_v3["ok"])
            self.assertTrue(res_v3["refresh"]["verified"])
            self.assertEqual(res_v3["featureDrift"]["driftCount"], 1)
            self.assertEqual(res_v3["featureDrift"]["changed"][0]["id"], "alpha")

    def test_sequential_refreshes_and_stale_blob_detection(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-seq-refresh-") as tmpdir:
            fx = _build_synthetic_fixture(Path(tmpdir))
            fork, patcher = fx["fork"], fx["patcher"]
            index_bytes = (patcher / "patches" / "index.json").read_bytes()

            # Refresh 1: alpha v1 -> v2 touches app.txt and adds extra.txt.
            alpha_v2_manifest = {
                "id": "alpha",
                "title": "Alpha",
                "summary": "Alpha feature v2",
                "version": 2,
                "base": "0.1.0",
                "checks": ["alpha-check"],
                "journeys": ["alpha-journey"],
                "themePreset": "aurora",
            }
            alpha_v2_patch = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha-v2\n"
                "diff --git a/extra.txt b/extra.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/extra.txt\n"
                "@@ -0,0 +1 @@\n"
                "+extra-v2\n"
            ).encode("utf-8")
            alpha_v2_pj = (json.dumps(alpha_v2_manifest, indent=2) + "\n").encode("utf-8")
            rev_v2 = _commit_files(
                patcher,
                {
                    "patches/alpha/patch.json": alpha_v2_pj,
                    "patches/alpha/changes.patch": alpha_v2_patch,
                },
                "alpha v2",
            )

            # Refresh 2: alpha v2 -> v3 touches only app.txt (extra.txt stays at v2).
            alpha_v3_manifest = {**alpha_v2_manifest, "version": 3, "summary": "Alpha feature v3"}
            alpha_v3_patch = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha-v3\n"
                "diff --git a/extra.txt b/extra.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/extra.txt\n"
                "@@ -0,0 +1 @@\n"
                "+extra-v2\n"
            ).encode("utf-8")
            alpha_v3_pj = (json.dumps(alpha_v3_manifest, indent=2) + "\n").encode("utf-8")
            rev_v3 = _commit_files(
                patcher,
                {
                    "patches/alpha/patch.json": alpha_v3_pj,
                    "patches/alpha/changes.patch": alpha_v3_patch,
                },
                "alpha v3",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_v3])

            # Apply v2 first on fork.
            manifest_v2 = json.loads(json.dumps(fx["manifest"]))
            manifest_v2["features"][0]["summary"] = alpha_v2_manifest["summary"]
            manifest_v2["features"][0]["version"] = 2
            manifest_v2["features"][0]["source"]["patcherRevision"] = rev_v2
            manifest_v2["features"][0]["source"]["patchJsonSha256"] = cd.sha256_bytes(alpha_v2_pj)
            manifest_v2["features"][0]["source"]["changesPatchSha256"] = cd.sha256_bytes(alpha_v2_patch)
            manifest_v2["refreshes"] = [
                {
                    "patcherRevision": rev_v2,
                    "shortRevision": rev_v2[:7],
                    "indexJsonSha256": cd.sha256_bytes(index_bytes),
                    "features": [
                        {
                            "id": "alpha",
                            "fromVersion": 1,
                            "toVersion": 2,
                            "patchJsonSha256": cd.sha256_bytes(alpha_v2_pj),
                            "changesPatchSha256": cd.sha256_bytes(alpha_v2_patch),
                        }
                    ],
                    "updatedPaths": ["app.txt", "extra.txt"],
                }
            ]
            c_v2 = _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha-v2\n",
                    "extra.txt": "extra-v2\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_v2, indent=2) + "\n",
                },
                "apply alpha v2",
            )

            # Build v3 manifest appending to refreshes (preserving v2 provenance) with incremental updatedPaths.
            manifest_v3 = json.loads(json.dumps(manifest_v2))
            manifest_v3["features"][0]["summary"] = alpha_v3_manifest["summary"]
            manifest_v3["features"][0]["version"] = 3
            manifest_v3["features"][0]["source"]["patcherRevision"] = rev_v3
            manifest_v3["features"][0]["source"]["patchJsonSha256"] = cd.sha256_bytes(alpha_v3_pj)
            manifest_v3["features"][0]["source"]["changesPatchSha256"] = cd.sha256_bytes(alpha_v3_patch)
            manifest_v3["refreshes"].append(
                {
                    "patcherRevision": rev_v3,
                    "shortRevision": rev_v3[:7],
                    "indexJsonSha256": cd.sha256_bytes(index_bytes),
                    "features": [
                        {
                            "id": "alpha",
                            "fromVersion": 2,
                            "toVersion": 3,
                            "patchJsonSha256": cd.sha256_bytes(alpha_v3_pj),
                            "changesPatchSha256": cd.sha256_bytes(alpha_v3_patch),
                        }
                    ],
                    "updatedPaths": ["app.txt"],
                }
            )

            # 1. Clean sequential refresh -> verified without false positives.
            _git(fork, ["checkout", "-q", "-b", "seq-clean", c_v2])
            _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha-v3\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_v3, indent=2) + "\n",
                },
                "apply alpha v3",
            )
            res_clean = cd.check_ongoing_drift(repo=fork, ref="seq-clean", patcher_repo=patcher)
            self.assertTrue(res_clean["ok"], res_clean)
            self.assertEqual(res_clean["refresh"]["count"], 2)
            self.assertTrue(res_clean["refresh"]["verified"])
            self.assertTrue(res_clean["refresh"]["treeReplayVerified"])
            self.assertEqual(res_clean["refresh"]["verifiedPaths"], ["app.txt", "extra.txt"])
            self.assertEqual(res_clean["featureDrift"]["driftCount"], 0)

            # 2. Stale v2 blob left in app.txt -> caught as refresh_file_stale (not mismatch).
            _git(fork, ["checkout", "-q", "-b", "seq-stale-v2", c_v2])
            _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(manifest_v3, indent=2) + "\n"},
                "stale v2 app.txt",
            )
            res_stale_v2 = cd.check_ongoing_drift(repo=fork, ref="seq-stale-v2", patcher_repo=patcher)
            self.assertFalse(res_stale_v2["ok"])
            self.assertFalse(res_stale_v2["refresh"]["verified"])
            self.assertEqual(
                [(e["kind"], e["path"]) for e in res_stale_v2["refresh"]["verificationErrors"]],
                [("refresh_file_stale", "app.txt")],
            )

            # 3. File reverted in v4 back to v1 blob -> leaving v3 blob is caught as refresh_file_stale.
            alpha_v4_manifest = {**alpha_v3_manifest, "version": 4, "summary": "Alpha feature v4"}
            alpha_v4_patch = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha\n"
                "diff --git a/extra.txt b/extra.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/extra.txt\n"
                "@@ -0,0 +1 @@\n"
                "+extra-v2\n"
            ).encode("utf-8")
            alpha_v4_pj = (json.dumps(alpha_v4_manifest, indent=2) + "\n").encode("utf-8")
            rev_v4 = _commit_files(
                patcher,
                {
                    "patches/alpha/patch.json": alpha_v4_pj,
                    "patches/alpha/changes.patch": alpha_v4_patch,
                },
                "alpha v4 revert app.txt",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_v4])
            manifest_v4 = json.loads(json.dumps(manifest_v3))
            manifest_v4["features"][0]["summary"] = alpha_v4_manifest["summary"]
            manifest_v4["features"][0]["version"] = 4
            manifest_v4["features"][0]["source"]["patcherRevision"] = rev_v4
            manifest_v4["features"][0]["source"]["patchJsonSha256"] = cd.sha256_bytes(alpha_v4_pj)
            manifest_v4["features"][0]["source"]["changesPatchSha256"] = cd.sha256_bytes(alpha_v4_patch)
            manifest_v4["refreshes"].append(
                {
                    "patcherRevision": rev_v4,
                    "shortRevision": rev_v4[:7],
                    "indexJsonSha256": cd.sha256_bytes(index_bytes),
                    "features": [
                        {
                            "id": "alpha",
                            "fromVersion": 3,
                            "toVersion": 4,
                            "patchJsonSha256": cd.sha256_bytes(alpha_v4_pj),
                            "changesPatchSha256": cd.sha256_bytes(alpha_v4_patch),
                        }
                    ],
                    "updatedPaths": ["app.txt"],
                }
            )
            _git(fork, ["checkout", "-q", "-b", "seq-stale-revert", "seq-clean"])
            _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(manifest_v4, indent=2) + "\n"},
                "manifest v4 leaving stale v3 app.txt",
            )
            res_stale_rev = cd.check_ongoing_drift(repo=fork, ref="seq-stale-revert", patcher_repo=patcher)
            self.assertFalse(res_stale_rev["ok"])
            self.assertEqual(
                [(e["kind"], e["path"]) for e in res_stale_rev["refresh"]["verificationErrors"]],
                [("refresh_file_stale", "app.txt")],
            )

    def test_real_baseline_and_formatter_commit_when_present(self) -> None:
        shadow_env = os.environ.get("T3_MIPMAP_SHADOW_ROOT")
        shadow_root = Path(shadow_env).resolve() if shadow_env else Path(__file__).resolve().parents[4]
        bare_repo = shadow_root / "import" / "repo.git"
        integration_repo = shadow_root / "integration"
        patcher_env = os.environ.get("T3_PATCHER_REPO")
        patcher_repo: Path | None = Path(patcher_env).resolve() if patcher_env else None
        if patcher_repo is None:
            probe = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
            if probe.returncode == 0 and (Path(probe.stdout.strip()) / "patches" / "index.json").is_file():
                patcher_repo = Path(probe.stdout.strip())
        if patcher_repo is None or not bare_repo.is_dir() or not integration_repo.is_dir():
            self.skipTest("Shadow baseline/integration repos or patcher repo not available")

        # Pick a deterministic unrelated-commits patcher ref (4281568 is 3 unrelated commits ahead of f507e00).
        probe_4281 = cd.run_git(
            ["rev-parse", "--verify", "--quiet", "4281568d40ef20b70d57e1be11f9923d9d1cb447^{commit}"],
            cwd=patcher_repo,
            check=False,
        )
        clean_patcher_ref = (
            "4281568d40ef20b70d57e1be11f9923d9d1cb447"
            if probe_4281.returncode == 0
            else "f507e0019b97156a61d87a45759b8afc568b0cab"
        )

        # Baseline 33eccd3ad205a709f1b3319a6d87b4959de7c58c vs unrelated patcher commits.
        res_base = cd.check_ongoing_drift(
            repo=bare_repo,
            ref="refs/heads/main",
            patcher_repo=patcher_repo,
            patcher_ref=clean_patcher_ref,
        )
        self.assertTrue(res_base["ok"], res_base)
        self.assertTrue(res_base["importAnchor"]["treeReplayVerified"])
        self.assertEqual(res_base["importAnchor"]["commit"], "33eccd3ad205a709f1b3319a6d87b4959de7c58c")
        self.assertEqual(res_base["featureDrift"]["driftCount"], 0)
        self.assertEqual(res_base["downstreamDivergence"]["commitCount"], 0)

        # Subsequent formatter commit d06bfe0442 vs unrelated patcher commits.
        res_fmt = cd.check_ongoing_drift(
            repo=integration_repo,
            ref="d06bfe0442",
            patcher_repo=patcher_repo,
            patcher_ref=clean_patcher_ref,
            trusted_fork_ref="refs/remotes/origin/main",
            trusted_upstream_ref="refs/tags/v0.1.16",
        )
        self.assertTrue(res_fmt["ok"], res_fmt)
        self.assertTrue(res_fmt["importAnchor"]["treeReplayVerified"])
        self.assertEqual(res_fmt["importAnchor"]["commit"], "33eccd3ad205a709f1b3319a6d87b4959de7c58c")
        self.assertEqual(res_fmt["featureDrift"]["driftCount"], 0)
        self.assertEqual(res_fmt["downstreamDivergence"]["commitCount"], 1)
        self.assertTrue(res_fmt["downstreamDivergence"]["manifestBytesChanged"])
        self.assertFalse(res_fmt["downstreamDivergence"]["manifestSemanticallyChanged"])

        # Default origin/main check: import anchor remains verified regardless of live patcher updates.
        res_live = cd.check_ongoing_drift(
            repo=integration_repo,
            ref="d06bfe0442",
            patcher_repo=patcher_repo,
            trusted_fork_ref="refs/remotes/origin/main",
            trusted_upstream_ref="refs/tags/v0.1.16",
        )
        self.assertEqual(res_live["patcher"]["ref"], "origin/main")
        self.assertTrue(res_live["importAnchor"]["verified"])
        self.assertTrue(res_live["importAnchor"]["treeReplayVerified"])
        self.assertEqual(res_live["downstreamDivergence"]["commitCount"], 1)

        # Verify generated refresh/files overlay in a temporary bare repo (zero writes to integration).
        refresh_overlay = shadow_root / "refresh" / "files"
        refresh_rev = "ba18f1a61ecf613b681248cfe6380af1b7acf338"
        probe_refresh = cd.run_git(
            ["rev-parse", "--verify", "--quiet", f"{refresh_rev}^{{commit}}"],
            cwd=patcher_repo,
            check=False,
        )
        if refresh_overlay.is_dir() and probe_refresh.returncode == 0:
            baseline_commit = _git(integration_repo, ["rev-parse", "d06bfe0442^{commit}"])
            fork_base_commit = _git(integration_repo, ["rev-parse", "refs/remotes/origin/main^{commit}"])
            upstream_base_commit = _git(integration_repo, ["rev-parse", "refs/tags/v0.1.16^{commit}"])
            overlay_files = sorted(p for p in refresh_overlay.rglob("*") if p.is_file())
            with tempfile.TemporaryDirectory(prefix="mipmap-real-refresh-test-") as tmpdir:
                tmp_bare = cd.init_replay_bare_repo(integration_repo, Path(tmpdir))
                _git(tmp_bare, ["update-ref", "refs/mipmap/fork-base", fork_base_commit], bare=True)
                _git(tmp_bare, ["update-ref", "refs/mipmap/upstream-base", upstream_base_commit], bare=True)

                def _make_overlay_commit(files_to_apply: list[Path], msg: str) -> str:
                    idx_file = Path(tmpdir) / f"idx-{msg.replace(' ', '_')}"
                    idx_env = {
                        "GIT_INDEX_FILE": str(idx_file),
                        "GIT_AUTHOR_NAME": "Test",
                        "GIT_AUTHOR_EMAIL": "test@example.com",
                        "GIT_COMMITTER_NAME": "Test",
                        "GIT_COMMITTER_EMAIL": "test@example.com",
                    }
                    cd.run_git(["read-tree", f"{baseline_commit}^{{tree}}"], git_dir=tmp_bare, env_extra=idx_env)
                    for fpath in files_to_apply:
                        rel = fpath.relative_to(refresh_overlay).as_posix()
                        blob = cd.git_text(
                            ["hash-object", "-w", str(fpath)], git_dir=tmp_bare, env_extra=idx_env
                        )
                        cd.run_git(
                            ["update-index", "--add", "--cacheinfo", f"100644,{blob},{rel}"],
                            git_dir=tmp_bare,
                            env_extra=idx_env,
                        )
                    tree = cd.git_text(["write-tree"], git_dir=tmp_bare, env_extra=idx_env)
                    return cd.git_text(
                        ["commit-tree", tree, "-p", baseline_commit, "-m", msg],
                        git_dir=tmp_bare,
                        env_extra=idx_env,
                    )

                # Clean overlay commit (all 4 files) -> passes full verification against ba18f1a6.
                clean_commit = _make_overlay_commit(overlay_files, "apply music-visualizer v13 refresh")
                res_refresh = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=clean_commit,
                    patcher_repo=patcher_repo,
                    patcher_ref=refresh_rev,
                )
                self.assertTrue(res_refresh["ok"], res_refresh)
                self.assertTrue(res_refresh["importAnchor"]["verified"])
                self.assertTrue(res_refresh["importAnchor"]["treeReplayVerified"])
                self.assertTrue(res_refresh["refresh"]["verified"])
                self.assertTrue(res_refresh["refresh"]["treeReplayVerified"])
                self.assertEqual(res_refresh["featureDrift"]["driftCount"], 0)
                self.assertEqual(
                    res_refresh["refresh"]["verifiedPaths"],
                    [
                        "apps/web/src/components/chat/musicVisualizer/eventHorizon.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.test.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.ts",
                    ],
                )

                # Stale overlay commit (manifest only, omitting the 3 .ts files) -> fails with 3 stale errors.
                stale_commit = _make_overlay_commit(
                    [refresh_overlay / cd.MANIFEST_PATH], "manifest only stale refresh"
                )
                res_stale = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=stale_commit,
                    patcher_repo=patcher_repo,
                    patcher_ref=refresh_rev,
                )
                self.assertFalse(res_stale["ok"])
                self.assertFalse(res_stale["refresh"]["verified"])
                stale_paths = sorted(
                    e["path"]
                    for e in res_stale["refresh"]["verificationErrors"]
                    if e["kind"] == "refresh_file_stale"
                )
                self.assertEqual(
                    stale_paths,
                    [
                        "apps/web/src/components/chat/musicVisualizer/eventHorizon.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.test.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.ts",
                    ],
                )

        # Verify sequential refresh14/files overlay on top of integration@bea727160d (zero writes to integration).
        refresh14_overlay = shadow_root / "refresh14" / "files"
        refresh14_rev = "35fbccd8f5dd012eb18fcd6cdec282e0c566030e"
        probe_r14 = cd.run_git(
            ["rev-parse", "--verify", "--quiet", f"{refresh14_rev}^{{commit}}"],
            cwd=patcher_repo,
            check=False,
        )
        probe_integ = cd.run_git(
            ["rev-parse", "--verify", "--quiet", "bea727160d^{commit}"],
            cwd=integration_repo,
            check=False,
        )
        if refresh14_overlay.is_dir() and probe_r14.returncode == 0 and probe_integ.returncode == 0:
            integ_head = probe_integ.stdout.decode("utf-8").strip()
            fork_base_commit = _git(integration_repo, ["rev-parse", "refs/remotes/origin/main^{commit}"])
            upstream_base_commit = _git(integration_repo, ["rev-parse", "refs/tags/v0.1.16^{commit}"])
            r14_files = sorted(p for p in refresh14_overlay.rglob("*") if p.is_file())
            with tempfile.TemporaryDirectory(prefix="mipmap-real-refresh14-test-") as tmpdir:
                tmp_bare = cd.init_replay_bare_repo(integration_repo, Path(tmpdir))
                _git(tmp_bare, ["update-ref", "refs/mipmap/fork-base", fork_base_commit], bare=True)
                _git(tmp_bare, ["update-ref", "refs/mipmap/upstream-base", upstream_base_commit], bare=True)

                def _make_r14_commit(files_to_apply: list[Path], msg: str) -> str:
                    idx_file = Path(tmpdir) / f"idx-{msg.replace(' ', '_')}"
                    idx_env = {
                        "GIT_INDEX_FILE": str(idx_file),
                        "GIT_AUTHOR_NAME": "Test",
                        "GIT_AUTHOR_EMAIL": "test@example.com",
                        "GIT_COMMITTER_NAME": "Test",
                        "GIT_COMMITTER_EMAIL": "test@example.com",
                    }
                    cd.run_git(["read-tree", f"{integ_head}^{{tree}}"], git_dir=tmp_bare, env_extra=idx_env)
                    for fpath in files_to_apply:
                        rel = fpath.relative_to(refresh14_overlay).as_posix()
                        blob = cd.git_text(
                            ["hash-object", "-w", str(fpath)], git_dir=tmp_bare, env_extra=idx_env
                        )
                        cd.run_git(
                            ["update-index", "--add", "--cacheinfo", f"100644,{blob},{rel}"],
                            git_dir=tmp_bare,
                            env_extra=idx_env,
                        )
                    tree = cd.git_text(["write-tree"], git_dir=tmp_bare, env_extra=idx_env)
                    return cd.git_text(
                        ["commit-tree", tree, "-p", integ_head, "-m", msg],
                        git_dir=tmp_bare,
                        env_extra=idx_env,
                    )

                clean_r14 = _make_r14_commit(r14_files, "apply music-visualizer v14 refresh")
                res_r14 = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=clean_r14,
                    patcher_repo=patcher_repo,
                    patcher_ref=refresh14_rev,
                )
                self.assertTrue(res_r14["ok"], res_r14)
                self.assertEqual(res_r14["refresh"]["count"], 2)
                self.assertTrue(res_r14["refresh"]["verified"])
                self.assertTrue(res_r14["refresh"]["treeReplayVerified"])
                self.assertEqual(res_r14["featureDrift"]["driftCount"], 0)
                self.assertEqual(
                    res_r14["refresh"]["verifiedPaths"],
                    [
                        "apps/web/src/components/chat/musicVisualizer/eventHorizon.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.test.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.ts",
                    ],
                )

                stale_r14 = _make_r14_commit(
                    [refresh14_overlay / cd.MANIFEST_PATH], "manifest only stale v14 refresh"
                )
                res_stale_r14 = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=stale_r14,
                    patcher_repo=patcher_repo,
                    patcher_ref=refresh14_rev,
                )
                self.assertFalse(res_stale_r14["ok"])
                self.assertFalse(res_stale_r14["refresh"]["verified"])
                stale_r14_paths = sorted(
                    e["path"]
                    for e in res_stale_r14["refresh"]["verificationErrors"]
                    if e["kind"] == "refresh_file_stale"
                )
                self.assertEqual(
                    stale_r14_paths,
                    [
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.test.ts",
                        "apps/web/src/components/chat/musicVisualizer/musicVisualizerEngine.ts",
                    ],
                )


if __name__ == "__main__":
    unittest.main(verbosity=2)
