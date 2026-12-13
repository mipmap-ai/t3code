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
import update_refresh_digests as urd  # noqa: E402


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


def _build_synthetic_fixture(
    root: Path,
    *,
    upstream_extra_files: dict[str, bytes | str] | None = None,
) -> dict[str, Any]:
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
    upstream_files: dict[str, bytes | str] = {"upstream.txt": "up\n"}
    if upstream_extra_files:
        upstream_files.update(upstream_extra_files)
    upstream_commit = _commit_files(fork, upstream_files, "upstream commit")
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

    def test_reviewed_feature_addition_moved_translations_and_merged_shared_changes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-add-feature-") as tmpdir:
            base_en_json = json.dumps({"existing": "Existing"}, indent=2) + "\n"
            fx = _build_synthetic_fixture(Path(tmpdir), upstream_extra_files={"i18n/en.json": base_en_json})
            fork, patcher = fx["fork"], fx["patcher"]

            # Customize shared app.txt downstream while keeping native i18n/en.json at upstream baseline.
            c_down = _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha\nmipmap-downstream\n",
                },
                "downstream shared customization",
            )
            pre_merge_app_blob = _git(fork, ["rev-parse", f"{c_down}:app.txt"])

            # Patcher adds new feature gamma (v1): modifies shared app.txt, adds new gamma.txt,
            # and adds translation keys to upstream i18n/en.json.
            gamma_manifest = {
                "id": "gamma",
                "title": "Gamma",
                "summary": "Gamma feature",
                "version": 1,
                "base": "0.1.0",
                "checks": ["gamma-check"],
                "journeys": [],
            }
            gamma_patch_v1 = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1,2 +1,3 @@\n"
                " base\n"
                " alpha\n"
                "+gamma\n"
                "diff --git a/gamma.txt b/gamma.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/gamma.txt\n"
                "@@ -0,0 +1 @@\n"
                "+gamma-body\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,5 @@\n"
                " {\n"
                "-  \"existing\": \"Existing\"\n"
                "+  \"existing\": \"Existing\",\n"
                "+  \"g.title\": \"Gamma\",\n"
                "+  \"g.label\": \"Active\"\n"
                " }\n"
            ).encode("utf-8")
            gamma_pj_v1 = (json.dumps(gamma_manifest, indent=2) + "\n").encode("utf-8")
            idx_v1 = (
                json.dumps({"patches": [{"id": "alpha"}, {"id": "beta"}, {"id": "gamma"}]}, indent=2) + "\n"
            ).encode("utf-8")
            rev_add = _commit_files(
                patcher,
                {
                    "patches/index.json": idx_v1,
                    "patches/gamma/patch.json": gamma_pj_v1,
                    "patches/gamma/changes.patch": gamma_patch_v1,
                },
                "add gamma v1",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_add])

            merged_app_content = "base\nalpha\nmipmap-downstream\ngamma\n"
            merged_app_bytes = merged_app_content.encode("utf-8")
            merged_app_blob = cd.run_git(
                ["hash-object", "--stdin"], cwd=fork, input_bytes=merged_app_bytes
            ).stdout.decode("utf-8").strip()
            replayed_app_blob = cd.run_git(
                ["hash-object", "--stdin"], cwd=fork, input_bytes=b"base\nalpha\ngamma\n"
            ).stdout.decode("utf-8").strip()

            manifest_add = json.loads(json.dumps(fx["manifest"]))
            manifest_add["features"].append(
                {
                    "order": 3,
                    **gamma_manifest,
                    "source": {
                        "patcherRevision": rev_add,
                        "patchJsonSha256": cd.sha256_bytes(gamma_pj_v1),
                        "changesPatchSha256": cd.sha256_bytes(gamma_patch_v1),
                        "addedInRefreshRevision": rev_add,
                    },
                }
            )
            manifest_add["refreshes"] = [
                {
                    "patcherRevision": rev_add,
                    "shortRevision": rev_add[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx_v1),
                    "features": [
                        {
                            "id": "gamma",
                            "action": "add",
                            "fromVersion": None,
                            "toVersion": 1,
                            "patchJsonSha256": cd.sha256_bytes(gamma_pj_v1),
                            "changesPatchSha256": cd.sha256_bytes(gamma_patch_v1),
                        }
                    ],
                    "updatedPaths": ["app.txt", "gamma.txt", "i18n/en.json"],
                    "movedTranslations": {
                        "i18n/en.json": "i18n/features/gamma/en.json",
                    },
                    "mergedPaths": {
                        "app.txt": {
                            "replayedBlob": replayed_app_blob,
                            "preMergeBlob": pre_merge_app_blob,
                            "nativeBlob": merged_app_blob,
                            "nativeSha256": cd.sha256_bytes(merged_app_bytes),
                            "reason": "Merged gamma into downstream app.txt.",
                        }
                    },
                }
            ]

            # 1. Clean reviewed addition with moved translation catalog and merged shared file.
            _git(fork, ["checkout", "-q", "-b", "add-clean", c_down])
            c_add_clean = _commit_files(
                fork,
                {
                    "app.txt": merged_app_content,
                    "gamma.txt": "gamma-body\n",
                    "i18n/features/gamma/en.json": json.dumps({"g.title": "Gamma", "g.label": "Active"}, indent=2) + "\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_add, indent=2) + "\n",
                },
                "apply reviewed gamma v1 addition",
            )
            res_clean = cd.check_ongoing_drift(repo=fork, ref="add-clean", patcher_repo=patcher)
            self.assertTrue(res_clean["ok"], res_clean)
            self.assertTrue(res_clean["importAnchor"]["verified"])
            self.assertTrue(res_clean["importAnchor"]["treeReplayVerified"])
            self.assertTrue(res_clean["refresh"]["verified"])
            self.assertTrue(res_clean["refresh"]["treeReplayVerified"])
            self.assertEqual(res_clean["featureDrift"]["driftCount"], 0)
            self.assertEqual(
                res_clean["refresh"]["verifiedPaths"],
                ["app.txt", "gamma.txt", "i18n/features/gamma/en.json"],
            )

            # 2. Stale pre-merge shared file left untouched -> caught as refresh_file_stale.
            _git(fork, ["checkout", "-q", "-b", "add-stale-shared", c_down])
            _commit_files(
                fork,
                {
                    "gamma.txt": "gamma-body\n",
                    "i18n/features/gamma/en.json": json.dumps({"g.title": "Gamma", "g.label": "Active"}, indent=2) + "\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_add, indent=2) + "\n",
                },
                "forgot to merge app.txt",
            )
            res_stale_shared = cd.check_ongoing_drift(repo=fork, ref="add-stale-shared", patcher_repo=patcher)
            self.assertFalse(res_stale_shared["ok"])
            self.assertEqual(
                [(e["kind"], e["path"]) for e in res_stale_shared["refresh"]["verificationErrors"]],
                [("refresh_file_stale", "app.txt")],
            )

            # 3. Tampered merged shared file -> caught as refresh_merged_file_mismatch.
            _git(fork, ["checkout", "-q", "-b", "add-bad-shared", c_add_clean])
            _commit_files(fork, {"app.txt": "base\nalpha\nmipmap-downstream\nWRONG\n"}, "tamper merged app.txt")
            res_bad_shared = cd.check_ongoing_drift(repo=fork, ref="add-bad-shared", patcher_repo=patcher)
            self.assertFalse(res_bad_shared["ok"])
            self.assertEqual(
                [(e["kind"], e["path"]) for e in res_bad_shared["refresh"]["verificationErrors"]],
                [("refresh_merged_file_mismatch", "app.txt")],
            )

            # 4. Missing moved translation catalog -> caught as refresh_translation_target_missing.
            _git(fork, ["checkout", "-q", "-b", "add-missing-i18n", c_down])
            _commit_files(
                fork,
                {
                    "app.txt": merged_app_content,
                    "gamma.txt": "gamma-body\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_add, indent=2) + "\n",
                },
                "missing moved translation catalog",
            )
            res_miss_i18n = cd.check_ongoing_drift(repo=fork, ref="add-missing-i18n", patcher_repo=patcher)
            self.assertFalse(res_miss_i18n["ok"])
            self.assertEqual(
                [(e["kind"], e["targetPath"]) for e in res_miss_i18n["refresh"]["verificationErrors"]],
                [("refresh_translation_target_missing", "i18n/features/gamma/en.json")],
            )

            # 5. Missing key in moved translation catalog -> caught as refresh_translation_key_missing.
            _git(fork, ["checkout", "-q", "-b", "add-missing-key", c_add_clean])
            _commit_files(
                fork,
                {"i18n/features/gamma/en.json": json.dumps({"g.title": "Gamma"}, indent=2) + "\n"},
                "drop g.label key",
            )
            res_miss_key = cd.check_ongoing_drift(repo=fork, ref="add-missing-key", patcher_repo=patcher)
            self.assertFalse(res_miss_key["ok"])
            self.assertEqual(
                [(e["kind"], e["key"]) for e in res_miss_key["refresh"]["verificationErrors"]],
                [("refresh_translation_key_missing", "g.label")],
            )

            # 6. Subsequent v2 update of gamma modifies translation key + app.txt:
            #    stale translation key caught as refresh_translation_key_stale, and un-updated mergedPaths
            #    replayedBlob caught as refresh_merged_replayed_blob_mismatch.
            gamma_manifest_v2 = {**gamma_manifest, "version": 2}
            gamma_patch_v2 = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1,2 +1,3 @@\n"
                " base\n"
                " alpha\n"
                "+gamma-v2\n"
                "diff --git a/gamma.txt b/gamma.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/gamma.txt\n"
                "@@ -0,0 +1 @@\n"
                "+gamma-body\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,5 @@\n"
                " {\n"
                "-  \"existing\": \"Existing\"\n"
                "+  \"existing\": \"Existing\",\n"
                "+  \"g.title\": \"Gamma\",\n"
                "+  \"g.label\": \"Running\"\n"
                " }\n"
            ).encode("utf-8")
            gamma_pj_v2 = (json.dumps(gamma_manifest_v2, indent=2) + "\n").encode("utf-8")
            rev_v2 = _commit_files(
                patcher,
                {
                    "patches/gamma/patch.json": gamma_pj_v2,
                    "patches/gamma/changes.patch": gamma_patch_v2,
                },
                "update gamma v2",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_v2])
            manifest_v2 = json.loads(json.dumps(manifest_add))
            manifest_v2["features"][2]["version"] = 2
            manifest_v2["features"][2]["source"]["patcherRevision"] = rev_v2
            manifest_v2["features"][2]["source"]["patchJsonSha256"] = cd.sha256_bytes(gamma_pj_v2)
            manifest_v2["features"][2]["source"]["changesPatchSha256"] = cd.sha256_bytes(gamma_patch_v2)
            manifest_v2["refreshes"].append(
                {
                    "patcherRevision": rev_v2,
                    "shortRevision": rev_v2[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx_v1),
                    "features": [
                        {
                            "id": "gamma",
                            "fromVersion": 1,
                            "toVersion": 2,
                            "patchJsonSha256": cd.sha256_bytes(gamma_pj_v2),
                            "changesPatchSha256": cd.sha256_bytes(gamma_patch_v2),
                        }
                    ],
                    "updatedPaths": ["app.txt", "i18n/en.json"],
                }
            )
            _git(fork, ["checkout", "-q", "-b", "add-v2-stale", c_add_clean])
            _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(manifest_v2, indent=2) + "\n"},
                "v2 manifest leaving stale translation key and stale merged app.txt",
            )
            res_v2_stale = cd.check_ongoing_drift(repo=fork, ref="add-v2-stale", patcher_repo=patcher)
            self.assertFalse(res_v2_stale["ok"])
            err_kinds = {e["kind"] for e in res_v2_stale["refresh"]["verificationErrors"]}
            self.assertIn("refresh_translation_key_stale", err_kinds)
            self.assertIn("refresh_merged_replayed_blob_mismatch", err_kinds)

    def test_moved_translations_step_feature_binding_successive_moves_and_base_guard(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-moved-guard-") as tmpdir:
            root = Path(tmpdir)
            base_en = json.dumps({"base.ok": "OK"}, indent=2) + "\n"
            # Build fixture where upstream has i18n/en.json, and imported alpha also adds a key
            # to i18n/en.json so initial_tip_tree is a composite while upstream_commit is the real base.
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
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,4 @@\n"
                " {\n"
                "-  \"base.ok\": \"OK\"\n"
                "+  \"base.ok\": \"OK\",\n"
                "+  \"alpha.imported\": \"Alpha\"\n"
                " }\n"
            ).encode("utf-8")
            alpha_manifest = {
                "id": "alpha",
                "title": "Alpha",
                "summary": "Alpha feature",
                "version": 1,
                "base": "0.1.0",
                "checks": [],
                "journeys": [],
            }
            alpha_pj = (json.dumps(alpha_manifest, indent=2) + "\n").encode("utf-8")
            index_v0 = (json.dumps({"patches": [{"id": "alpha"}]}, indent=2) + "\n").encode("utf-8")
            imp_rev = _commit_files(
                patcher,
                {
                    "patches/index.json": index_v0,
                    "patches/alpha/patch.json": alpha_pj,
                    "patches/alpha/changes.patch": alpha_patch,
                },
                "initial alpha",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", imp_rev])

            fork = root / "fork"
            fork.mkdir()
            _git(fork, ["init", "-q", "-b", "main"])
            merge_base = _commit_files(fork, {"app.txt": "base\n"}, "merge base")
            _git(fork, ["checkout", "-q", "-b", "upstream-branch"])
            upstream_commit = _commit_files(fork, {"upstream.txt": "up\n", "i18n/en.json": base_en}, "upstream")
            _git(fork, ["update-ref", "refs/mipmap/upstream-base", upstream_commit])
            _git(fork, ["checkout", "-q", "main"])
            fork_commit = _commit_files(fork, {"fork.txt": "fork\n"}, "fork")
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
            alpha_composite_en = json.dumps({"base.ok": "OK", "alpha.imported": "Alpha"}, indent=2) + "\n"
            c1 = _commit_files(fork, {"app.txt": "base\nalpha\n", "i18n/en.json": alpha_composite_en}, "import alpha")
            t1 = _git(fork, ["rev-parse", f"{c1}^{{tree}}"])

            manifest0: dict[str, Any] = {
                "schemaVersion": 1,
                "generatedBy": "test",
                "patcher": {
                    "revision": imp_rev,
                    "shortRevision": imp_rev[:7],
                    "indexJsonSha256": cd.sha256_bytes(index_v0),
                    "patchCount": 1,
                },
                "bases": {
                    "fork": {"ref": "origin/main", "commit": fork_commit},
                    "upstream": {"version": "0.1.0", "commit": upstream_commit},
                    "mergeBase": merge_base,
                    "mergeCommit": merge_commit,
                    "mergeTree": merge_tree,
                },
                "stackComparison": {
                    "importedPatchesTipCommit": c1,
                    "importedPatchesTipTree": t1,
                    "unaccountedCount": 0,
                },
                "features": [
                    {
                        "order": 1,
                        **alpha_manifest,
                        "source": {
                            "patcherRevision": imp_rev,
                            "patchJsonSha256": cd.sha256_bytes(alpha_pj),
                            "changesPatchSha256": cd.sha256_bytes(alpha_patch),
                            "importedCommit": c1,
                            "importedTree": t1,
                        },
                    }
                ],
            }
            anchor = _commit_files(fork, {cd.MANIFEST_PATH: json.dumps(manifest0, indent=2) + "\n"}, "anchor")
            _git(fork, ["update-ref", "refs/mipmap/import-tip", anchor])

            # Downstream extracts alpha's keys, restoring native i18n/en.json to trusted upstream base (not composite).
            c_extracted = _commit_files(
                fork,
                {
                    "i18n/en.json": base_en,
                    "i18n/features/alpha/en.json": json.dumps({"alpha.imported": "Alpha"}, indent=2) + "\n",
                },
                "extract alpha translations",
            )

            # Step 1: add feature gamma modifying i18n/en.json.
            gamma_m = {"id": "gamma", "title": "Gamma", "summary": "G", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            gamma_pj = (json.dumps(gamma_m, indent=2) + "\n").encode("utf-8")
            gamma_patch = (
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,4 +1,5 @@\n"
                " {\n"
                "   \"base.ok\": \"OK\",\n"
                "-  \"alpha.imported\": \"Alpha\"\n"
                "+  \"alpha.imported\": \"Alpha\",\n"
                "+  \"g.title\": \"Gamma\"\n"
                " }\n"
            ).encode("utf-8")
            idx_g = (json.dumps({"patches": [{"id": "alpha"}, {"id": "gamma"}]}, indent=2) + "\n").encode("utf-8")
            rev_g = _commit_files(
                patcher,
                {"patches/index.json": idx_g, "patches/gamma/patch.json": gamma_pj, "patches/gamma/changes.patch": gamma_patch},
                "add gamma",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_g])

            manifest_g = json.loads(json.dumps(manifest0))
            manifest_g["features"].append(
                {
                    "order": 2,
                    **gamma_m,
                    "source": {
                        "patcherRevision": rev_g,
                        "patchJsonSha256": cd.sha256_bytes(gamma_pj),
                        "changesPatchSha256": cd.sha256_bytes(gamma_patch),
                        "addedInRefreshRevision": rev_g,
                    },
                }
            )
            manifest_g["refreshes"] = [
                {
                    "patcherRevision": rev_g,
                    "shortRevision": rev_g[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx_g),
                    "features": [
                        {
                            "id": "gamma",
                            "action": "add",
                            "fromVersion": None,
                            "toVersion": 1,
                            "patchJsonSha256": cd.sha256_bytes(gamma_pj),
                            "changesPatchSha256": cd.sha256_bytes(gamma_patch),
                        }
                    ],
                    "updatedPaths": ["i18n/en.json"],
                    "movedTranslations": {"i18n/en.json": "i18n/features/gamma/en.json"},
                }
            ]

            # 1a. Native base matches upstream (not composite) + target has gamma key -> passes.
            _git(fork, ["checkout", "-q", "-b", "gamma-clean", c_extracted])
            c_gamma_clean = _commit_files(
                fork,
                {
                    "i18n/features/gamma/en.json": json.dumps({"g.title": "Gamma"}, indent=2) + "\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_g, indent=2) + "\n",
                },
                "apply gamma",
            )
            res_g = cd.check_ongoing_drift(repo=fork, ref="gamma-clean", patcher_repo=patcher)
            self.assertTrue(res_g["ok"], res_g)
            self.assertEqual(res_g["refresh"]["verifiedPaths"], ["i18n/features/gamma/en.json"])

            # 1b. Native base left at prior replay's composite -> fails closed with refresh_translation_base_mismatch.
            _git(fork, ["checkout", "-q", "-b", "gamma-composite-base", c_gamma_clean])
            _commit_files(fork, {"i18n/en.json": alpha_composite_en}, "leave composite in base")
            res_comp = cd.check_ongoing_drift(repo=fork, ref="gamma-composite-base", patcher_repo=patcher)
            self.assertFalse(res_comp["ok"])
            self.assertEqual(
                [(e["kind"], e["path"]) for e in res_comp["refresh"]["verificationErrors"]],
                [("refresh_translation_base_mismatch", "i18n/en.json")],
            )

            # 1c. Native base deleted -> fails closed with refresh_translation_base_missing.
            _git(fork, ["checkout", "-q", "-b", "gamma-missing-base", c_gamma_clean])
            (fork / "i18n" / "en.json").unlink()
            _commit_files(fork, {}, "delete base catalog")
            res_del_base = cd.check_ongoing_drift(repo=fork, ref="gamma-missing-base", patcher_repo=patcher)
            self.assertFalse(res_del_base["ok"])
            self.assertEqual(
                [(e["kind"], e["path"]) for e in res_del_base["refresh"]["verificationErrors"]],
                [("refresh_translation_base_missing", "i18n/en.json")],
            )

            # Step 2: add second feature delta ALSO modifying i18n/en.json.
            delta_m = {"id": "delta", "title": "Delta", "summary": "D", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            delta_pj = (json.dumps(delta_m, indent=2) + "\n").encode("utf-8")
            delta_patch = (
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,5 +1,6 @@\n"
                " {\n"
                "   \"base.ok\": \"OK\",\n"
                "   \"alpha.imported\": \"Alpha\",\n"
                "-  \"g.title\": \"Gamma\"\n"
                "+  \"g.title\": \"Gamma\",\n"
                "+  \"d.title\": \"Delta\"\n"
                " }\n"
            ).encode("utf-8")
            idx_d = (json.dumps({"patches": [{"id": "alpha"}, {"id": "gamma"}, {"id": "delta"}]}, indent=2) + "\n").encode("utf-8")
            rev_d = _commit_files(
                patcher,
                {"patches/index.json": idx_d, "patches/delta/patch.json": delta_pj, "patches/delta/changes.patch": delta_patch},
                "add delta",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_d])

            # 2a. Unrelated feature delta touches i18n/en.json WITHOUT movedTranslations -> fails closed!
            manifest_unreviewed = json.loads(json.dumps(manifest_g))
            manifest_unreviewed["features"].append(
                {
                    "order": 3,
                    **delta_m,
                    "source": {
                        "patcherRevision": rev_d,
                        "patchJsonSha256": cd.sha256_bytes(delta_pj),
                        "changesPatchSha256": cd.sha256_bytes(delta_patch),
                        "addedInRefreshRevision": rev_d,
                    },
                }
            )
            manifest_unreviewed["refreshes"].append(
                {
                    "patcherRevision": rev_d,
                    "shortRevision": rev_d[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx_d),
                    "features": [
                        {
                            "id": "delta",
                            "action": "add",
                            "fromVersion": None,
                            "toVersion": 1,
                            "patchJsonSha256": cd.sha256_bytes(delta_pj),
                            "changesPatchSha256": cd.sha256_bytes(delta_patch),
                        }
                    ],
                    "updatedPaths": ["i18n/en.json"],
                }
            )
            _git(fork, ["checkout", "-q", "-b", "delta-unreviewed", c_gamma_clean])
            _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(manifest_unreviewed, indent=2) + "\n"},
                "unreviewed delta touching moved i18n/en.json",
            )
            res_unrev = cd.check_ongoing_drift(repo=fork, ref="delta-unreviewed", patcher_repo=patcher)
            self.assertFalse(res_unrev["ok"])
            self.assertIn(
                "refresh_moved_translation_unreviewed",
                {e["kind"] for e in res_unrev["refresh"]["verificationErrors"]},
            )

            # 2b. Successive move to same base for delta -> BOTH gamma and delta catalogs + native base verified.
            manifest_both = json.loads(json.dumps(manifest_unreviewed))
            manifest_both["refreshes"][-1]["movedTranslations"] = {"i18n/en.json": "i18n/features/delta/en.json"}
            _git(fork, ["checkout", "-q", "-b", "both-clean", c_gamma_clean])
            c_both_clean = _commit_files(
                fork,
                {
                    "i18n/features/delta/en.json": json.dumps({"d.title": "Delta"}, indent=2) + "\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_both, indent=2) + "\n",
                },
                "apply delta moved translations",
            )
            res_both = cd.check_ongoing_drift(repo=fork, ref="both-clean", patcher_repo=patcher)
            self.assertTrue(res_both["ok"], res_both)
            self.assertEqual(
                res_both["refresh"]["verifiedPaths"],
                ["i18n/features/delta/en.json", "i18n/features/gamma/en.json"],
            )

            # 2c. Regression: breaking earlier feature gamma's catalog AFTER delta moved same base is still caught.
            _git(fork, ["checkout", "-q", "-b", "both-break-gamma", c_both_clean])
            _commit_files(fork, {"i18n/features/gamma/en.json": "{}\n"}, "break gamma catalog")
            res_break_g = cd.check_ongoing_drift(repo=fork, ref="both-break-gamma", patcher_repo=patcher)
            self.assertFalse(res_break_g["ok"])
            self.assertEqual(
                [(e["kind"], e["targetPath"], e["key"]) for e in res_break_g["refresh"]["verificationErrors"]],
                [("refresh_translation_key_missing", "i18n/features/gamma/en.json", "g.title")],
            )

    def test_update_refresh_digests_write_clears_stale_moved_and_merged(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-urd-") as tmpdir:
            root = Path(tmpdir)
            base_en = json.dumps({"existing": "Existing"}, indent=2) + "\n"
            fx = _build_synthetic_fixture(root, upstream_extra_files={"i18n/en.json": base_en})
            fork, patcher = fx["fork"], fx["patcher"]

            c_down = _commit_files(fork, {"app.txt": "base\nalpha\ndownstream\n"}, "downstream app")
            gamma_m = {"id": "gamma", "title": "Gamma", "summary": "G", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            gamma_pj = (json.dumps(gamma_m, indent=2) + "\n").encode("utf-8")
            gamma_patch = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1,2 +1,3 @@\n"
                " base\n"
                " alpha\n"
                "+gamma\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,4 @@\n"
                " {\n"
                "-  \"existing\": \"Existing\"\n"
                "+  \"existing\": \"Existing\",\n"
                "+  \"g.title\": \"Gamma\"\n"
                " }\n"
            ).encode("utf-8")
            idx_g = (json.dumps({"patches": [{"id": "alpha"}, {"id": "beta"}, {"id": "gamma"}]}, indent=2) + "\n").encode("utf-8")
            rev_g = _commit_files(
                patcher,
                {"patches/index.json": idx_g, "patches/gamma/patch.json": gamma_pj, "patches/gamma/changes.patch": gamma_patch},
                "add gamma",
            )

            overlay = root / "overlay"
            (overlay / "i18n" / "features" / "gamma").mkdir(parents=True)
            (overlay / "app.txt").write_text("base\nalpha\ndownstream\ngamma\n", encoding="utf-8")
            (overlay / "i18n" / "features" / "gamma" / "en.json").write_text(
                json.dumps({"g.title": "Gamma"}, indent=2) + "\n", encoding="utf-8"
            )

            manifest_path = root / "features.json"
            manifest = json.loads(json.dumps(fx["manifest"]))
            manifest["features"].append(
                {
                    "order": 3,
                    **gamma_m,
                    "source": {
                        "patcherRevision": rev_g,
                        "patchJsonSha256": cd.sha256_bytes(gamma_pj),
                        "changesPatchSha256": cd.sha256_bytes(gamma_patch),
                        "addedInRefreshRevision": rev_g,
                    },
                }
            )
            manifest["refreshes"] = [
                {
                    "patcherRevision": rev_g,
                    "shortRevision": rev_g[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx_g),
                    "features": [
                        {
                            "id": "gamma",
                            "action": "add",
                            "fromVersion": None,
                            "toVersion": 1,
                            "patchJsonSha256": cd.sha256_bytes(gamma_pj),
                            "changesPatchSha256": cd.sha256_bytes(gamma_patch),
                        }
                    ],
                    "movedTranslations": {
                        "i18n/en.json": "i18n/features/gamma/en.json",
                        "i18n/stale.json": "i18n/features/gamma/stale.json",
                    },
                    "mergedPaths": {
                        "stale.txt": {
                            "replayedBlob": "0" * 40,
                            "nativeBlob": "1" * 40,
                            "reason": "stale",
                        }
                    },
                }
            ]
            manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

            # 1. --write writes verified movedTranslations & mergedPaths and drops stale records.
            rc = urd.main(
                [
                    "--base-repo",
                    str(fork),
                    "--base-ref",
                    c_down,
                    "--overlay-dir",
                    str(overlay),
                    "--manifest",
                    str(manifest_path),
                    "--patcher-repo",
                    str(patcher),
                    "--write",
                ]
            )
            self.assertEqual(rc, 0)
            written = json.loads(manifest_path.read_text(encoding="utf-8"))
            entry = written["refreshes"][0]
            self.assertEqual(entry["movedTranslations"], {"i18n/en.json": "i18n/features/gamma/en.json"})
            self.assertEqual(sorted(entry["mergedPaths"].keys()), ["app.txt"])

            # 2. When overlay matches replayed app.txt exactly and no movedTranslations apply, --write clears both keys.
            (overlay / "app.txt").write_text("base\nalpha\ngamma\n", encoding="utf-8")
            (overlay / "i18n").mkdir(exist_ok=True)
            (overlay / "i18n" / "en.json").write_text(
                json.dumps({"existing": "Existing", "g.title": "Gamma"}, indent=2) + "\n", encoding="utf-8"
            )
            written["refreshes"][0]["movedTranslations"] = {"i18n/stale.json": "i18n/features/gamma/stale.json"}
            manifest_path.write_text(json.dumps(written, indent=2) + "\n", encoding="utf-8")

            rc2 = urd.main(
                [
                    "--base-repo",
                    str(fork),
                    "--base-ref",
                    c_down,
                    "--overlay-dir",
                    str(overlay),
                    "--manifest",
                    str(manifest_path),
                    "--patcher-repo",
                    str(patcher),
                    "--write",
                ]
            )
            self.assertEqual(rc2, 0)
            cleared = json.loads(manifest_path.read_text(encoding="utf-8"))
            entry2 = cleared["refreshes"][0]
            self.assertNotIn("movedTranslations", entry2)
            self.assertNotIn("mergedPaths", entry2)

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

        # Verify reviewed feature addition (tstack-loops v1) combining loops/files + loops-sync/files
        # on top of integration@b6edb18064 against feed-mirror.git@9f3f4e0 (zero writes to integration/feed-mirror).
        loops_overlay = shadow_root / "loops" / "files"
        loops_sync_overlay = shadow_root / "loops-sync" / "files"
        feed_mirror_repo = shadow_root / "feed-mirror.git"
        loops_rev = "9f3f4e0d3af012467b745b11344dcdd1caf05083"
        probe_b6 = cd.run_git(
            ["rev-parse", "--verify", "--quiet", "b6edb18064^{commit}"],
            cwd=integration_repo,
            check=False,
        )
        probe_loops_rev = (
            cd.run_git(
                ["rev-parse", "--verify", "--quiet", f"{loops_rev}^{{commit}}"],
                git_dir=feed_mirror_repo,
                check=False,
            )
            if feed_mirror_repo.is_dir()
            else None
        )
        if (
            loops_overlay.is_dir()
            and loops_sync_overlay.is_dir()
            and probe_b6.returncode == 0
            and probe_loops_rev is not None
            and probe_loops_rev.returncode == 0
        ):
            base_head = probe_b6.stdout.decode("utf-8").strip()
            fork_base_commit = _git(integration_repo, ["rev-parse", "refs/remotes/origin/main^{commit}"])
            upstream_base_commit = _git(integration_repo, ["rev-parse", "refs/tags/v0.1.16^{commit}"])
            combined_entries: list[tuple[str, Path]] = []
            for root_dir in (loops_overlay, loops_sync_overlay):
                for fpath in sorted(p for p in root_dir.rglob("*") if p.is_file()):
                    combined_entries.append((fpath.relative_to(root_dir).as_posix(), fpath))

            with tempfile.TemporaryDirectory(prefix="mipmap-real-loops-test-") as tmpdir:
                tmp_bare = cd.init_replay_bare_repo(integration_repo, Path(tmpdir))
                _git(tmp_bare, ["update-ref", "refs/mipmap/fork-base", fork_base_commit], bare=True)
                _git(tmp_bare, ["update-ref", "refs/mipmap/upstream-base", upstream_base_commit], bare=True)

                def _make_loops_commit(entries: list[tuple[str, Path]], msg: str) -> str:
                    idx_file = Path(tmpdir) / f"idx-{msg.replace(' ', '_')}"
                    idx_env = {
                        "GIT_INDEX_FILE": str(idx_file),
                        "GIT_AUTHOR_NAME": "Test",
                        "GIT_AUTHOR_EMAIL": "test@example.com",
                        "GIT_COMMITTER_NAME": "Test",
                        "GIT_COMMITTER_EMAIL": "test@example.com",
                    }
                    cd.run_git(["read-tree", f"{base_head}^{{tree}}"], git_dir=tmp_bare, env_extra=idx_env)
                    for rel, fpath in entries:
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
                        ["commit-tree", tree, "-p", base_head, "-m", msg],
                        git_dir=tmp_bare,
                        env_extra=idx_env,
                    )

                # 1. Clean combined overlay -> full pass against feed-mirror.git@9f3f4e0.
                clean_loops = _make_loops_commit(combined_entries, "apply tstack-loops v1")
                res_loops = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=clean_loops,
                    patcher_repo=feed_mirror_repo,
                    patcher_ref=loops_rev,
                )
                self.assertTrue(res_loops["ok"], res_loops)
                self.assertEqual(res_loops["patcher"]["featureCount"], 16)
                self.assertEqual(res_loops["refresh"]["count"], 3)
                self.assertTrue(res_loops["importAnchor"]["verified"])
                self.assertTrue(res_loops["importAnchor"]["treeReplayVerified"])
                self.assertTrue(res_loops["refresh"]["verified"])
                self.assertTrue(res_loops["refresh"]["treeReplayVerified"])
                self.assertEqual(res_loops["featureDrift"]["driftCount"], 0)
                self.assertEqual(len(res_loops["refresh"]["verifiedPaths"]), 34)
                self.assertIn("apps/web/src/components/sidebar/SidebarChrome.tsx", res_loops["refresh"]["verifiedPaths"])
                self.assertIn("apps/web/src/i18n/features/tstack-loops/en.json", res_loops["refresh"]["verifiedPaths"])

                # 2. Omitting merged SidebarChrome.tsx -> caught as refresh_file_stale (preMergeBlob).
                stale_chrome = _make_loops_commit(
                    [(r, p) for r, p in combined_entries if r != "apps/web/src/components/sidebar/SidebarChrome.tsx"],
                    "stale sidebar chrome",
                )
                res_stale_chrome = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=stale_chrome,
                    patcher_repo=feed_mirror_repo,
                    patcher_ref=loops_rev,
                )
                self.assertFalse(res_stale_chrome["ok"])
                self.assertEqual(
                    [(e["kind"], e["path"]) for e in res_stale_chrome["refresh"]["verificationErrors"]],
                    [("refresh_file_stale", "apps/web/src/components/sidebar/SidebarChrome.tsx")],
                )

                # 3. Omitting moved translation catalog en.json -> caught as refresh_translation_target_missing.
                missing_en = _make_loops_commit(
                    [(r, p) for r, p in combined_entries if r != "apps/web/src/i18n/features/tstack-loops/en.json"],
                    "missing moved en translation",
                )
                res_missing_en = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=missing_en,
                    patcher_repo=feed_mirror_repo,
                    patcher_ref=loops_rev,
                )
                self.assertFalse(res_missing_en["ok"])
                self.assertEqual(
                    [(e["kind"], e["targetPath"]) for e in res_missing_en["refresh"]["verificationErrors"]],
                    [("refresh_translation_target_missing", "apps/web/src/i18n/features/tstack-loops/en.json")],
                )

                # 4. Omitting exact-match new file parser.ts -> caught as refresh_file_missing.
                missing_parser = _make_loops_commit(
                    [(r, p) for r, p in combined_entries if r != "apps/server/src/tstackLoops/parser.ts"],
                    "missing parser",
                )
                res_missing_parser = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=missing_parser,
                    patcher_repo=feed_mirror_repo,
                    patcher_ref=loops_rev,
                )
                self.assertFalse(res_missing_parser["ok"])
                self.assertEqual(
                    [(e["kind"], e["path"]) for e in res_missing_parser["refresh"]["verificationErrors"]],
                    [("refresh_file_missing", "apps/server/src/tstackLoops/parser.ts")],
                )

                # 5. Tampering with native base catalog en.json -> caught as refresh_translation_base_mismatch.
                tampered_en = Path(tmpdir) / "tampered-en.json"
                tampered_en.write_text(json.dumps({"tampered": "yes"}, indent=2) + "\n", encoding="utf-8")
                bad_base_en = _make_loops_commit(
                    [*combined_entries, ("apps/web/src/i18n/translations/en.json", tampered_en)],
                    "tamper native base en.json",
                )
                res_bad_base = cd.check_ongoing_drift(
                    repo=tmp_bare,
                    ref=bad_base_en,
                    patcher_repo=feed_mirror_repo,
                    patcher_ref=loops_rev,
                )
                self.assertFalse(res_bad_base["ok"])
                self.assertIn(
                    ("refresh_translation_base_mismatch", "apps/web/src/i18n/translations/en.json"),
                    [(e["kind"], e.get("path")) for e in res_bad_base["refresh"]["verificationErrors"]],
                )

    def test_multi_feature_translation_moves_and_per_feature_attribution(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-multi-i18n-") as tmpdir:
            root = Path(tmpdir)
            base_en = json.dumps({"base.ok": "OK"}, indent=2) + "\n"
            patcher = root / "patcher"
            patcher.mkdir()
            _git(patcher, ["init", "-q", "-b", "main"])

            alpha_m1 = {"id": "alpha", "title": "Alpha", "summary": "A", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            beta_m1 = {"id": "beta", "title": "Beta", "summary": "B", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            alpha_pj1 = (json.dumps(alpha_m1, indent=2) + "\n").encode("utf-8")
            beta_pj1 = (json.dumps(beta_m1, indent=2) + "\n").encode("utf-8")
            alpha_p1 = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha1\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,4 @@\n"
                " {\n"
                '-  "base.ok": "OK"\n'
                '+  "base.ok": "OK",\n'
                '+  "a.v1": "Alpha1"\n'
                " }\n"
            ).encode("utf-8")
            beta_p1 = (
                "diff --git a/beta.txt b/beta.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/beta.txt\n"
                "@@ -0,0 +1 @@\n"
                "+beta1\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,4 +1,5 @@\n"
                " {\n"
                '   "base.ok": "OK",\n'
                '-  "a.v1": "Alpha1"\n'
                '+  "a.v1": "Alpha1",\n'
                '+  "b.v1": "Beta1"\n'
                " }\n"
            ).encode("utf-8")
            idx0 = (json.dumps({"patches": [{"id": "alpha"}, {"id": "beta"}]}, indent=2) + "\n").encode("utf-8")
            imp_rev = _commit_files(
                patcher,
                {
                    "patches/index.json": idx0,
                    "patches/alpha/patch.json": alpha_pj1,
                    "patches/alpha/changes.patch": alpha_p1,
                    "patches/beta/patch.json": beta_pj1,
                    "patches/beta/changes.patch": beta_p1,
                },
                "initial alpha and beta",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", imp_rev])

            fork = root / "fork"
            fork.mkdir()
            _git(fork, ["init", "-q", "-b", "main"])
            merge_base = _commit_files(fork, {"app.txt": "base\n"}, "merge base")
            _git(fork, ["checkout", "-q", "-b", "upstream-branch"])
            upstream_commit = _commit_files(fork, {"upstream.txt": "up\n", "i18n/en.json": base_en}, "upstream")
            _git(fork, ["update-ref", "refs/mipmap/upstream-base", upstream_commit])
            _git(fork, ["checkout", "-q", "main"])
            fork_commit = _commit_files(fork, {"fork.txt": "fork\n"}, "fork")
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
            c1 = _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha1\n",
                    "i18n/en.json": json.dumps({"base.ok": "OK", "a.v1": "Alpha1"}, indent=2) + "\n",
                },
                "import alpha",
            )
            t1 = _git(fork, ["rev-parse", f"{c1}^{{tree}}"])
            c2 = _commit_files(
                fork,
                {
                    "beta.txt": "beta1\n",
                    "i18n/en.json": json.dumps({"base.ok": "OK", "a.v1": "Alpha1", "b.v1": "Beta1"}, indent=2) + "\n",
                },
                "import beta",
            )
            t2 = _git(fork, ["rev-parse", f"{c2}^{{tree}}"])

            manifest0: dict[str, Any] = {
                "schemaVersion": 1,
                "generatedBy": "test",
                "patcher": {
                    "revision": imp_rev,
                    "shortRevision": imp_rev[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx0),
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
                        **alpha_m1,
                        "source": {
                            "patcherRevision": imp_rev,
                            "patchJsonSha256": cd.sha256_bytes(alpha_pj1),
                            "changesPatchSha256": cd.sha256_bytes(alpha_p1),
                            "importedCommit": c1,
                            "importedTree": t1,
                        },
                    },
                    {
                        "order": 2,
                        **beta_m1,
                        "source": {
                            "patcherRevision": imp_rev,
                            "patchJsonSha256": cd.sha256_bytes(beta_pj1),
                            "changesPatchSha256": cd.sha256_bytes(beta_p1),
                            "importedCommit": c2,
                            "importedTree": t2,
                        },
                    },
                ],
            }
            anchor = _commit_files(fork, {cd.MANIFEST_PATH: json.dumps(manifest0, indent=2) + "\n"}, "anchor")
            _git(fork, ["update-ref", "refs/mipmap/import-tip", anchor])

            # Downstream extracts translations to per-feature catalogs, leaving base i18n/en.json at upstream.
            c_ext = _commit_files(
                fork,
                {
                    "i18n/en.json": base_en,
                    "i18n/features/alpha/en.json": json.dumps({"a.v1": "Alpha1"}, indent=2) + "\n",
                    "i18n/features/beta/en.json": json.dumps({"b.v1": "Beta1"}, indent=2) + "\n",
                },
                "extract translations",
            )

            # Step 1 (multi-feature update where ONLY alpha changes translation keys; beta only changes beta.txt).
            alpha_m2 = {**alpha_m1, "version": 2}
            beta_m2 = {**beta_m1, "version": 2}
            alpha_pj2 = (json.dumps(alpha_m2, indent=2) + "\n").encode("utf-8")
            beta_pj2 = (json.dumps(beta_m2, indent=2) + "\n").encode("utf-8")
            alpha_p2 = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha2\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,4 @@\n"
                " {\n"
                '-  "base.ok": "OK"\n'
                '+  "base.ok": "OK",\n'
                '+  "a.v2": "Alpha2"\n'
                " }\n"
            ).encode("utf-8")
            beta_p2 = (
                "diff --git a/beta.txt b/beta.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/beta.txt\n"
                "@@ -0,0 +1 @@\n"
                "+beta2\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,4 +1,5 @@\n"
                " {\n"
                '   "base.ok": "OK",\n'
                '-  "a.v2": "Alpha2"\n'
                '+  "a.v2": "Alpha2",\n'
                '+  "b.v1": "Beta1"\n'
                " }\n"
            ).encode("utf-8")
            rev_s1 = _commit_files(
                patcher,
                {
                    "patches/alpha/patch.json": alpha_pj2,
                    "patches/alpha/changes.patch": alpha_p2,
                    "patches/beta/patch.json": beta_pj2,
                    "patches/beta/changes.patch": beta_p2,
                },
                "step1 alpha+beta only alpha changes i18n",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_s1])

            manifest_s1 = json.loads(json.dumps(manifest0))
            manifest_s1["features"][0]["version"] = 2
            manifest_s1["features"][0]["source"].update(
                {"patcherRevision": rev_s1, "patchJsonSha256": cd.sha256_bytes(alpha_pj2), "changesPatchSha256": cd.sha256_bytes(alpha_p2)}
            )
            manifest_s1["features"][1]["version"] = 2
            manifest_s1["features"][1]["source"].update(
                {"patcherRevision": rev_s1, "patchJsonSha256": cd.sha256_bytes(beta_pj2), "changesPatchSha256": cd.sha256_bytes(beta_p2)}
            )
            manifest_s1["refreshes"] = [
                {
                    "patcherRevision": rev_s1,
                    "shortRevision": rev_s1[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx0),
                    "features": [
                        {
                            "id": "alpha",
                            "fromVersion": 1,
                            "toVersion": 2,
                            "patchJsonSha256": cd.sha256_bytes(alpha_pj2),
                            "changesPatchSha256": cd.sha256_bytes(alpha_p2),
                        },
                        {
                            "id": "beta",
                            "fromVersion": 1,
                            "toVersion": 2,
                            "patchJsonSha256": cd.sha256_bytes(beta_pj2),
                            "changesPatchSha256": cd.sha256_bytes(beta_p2),
                        },
                    ],
                    "updatedPaths": ["app.txt", "beta.txt", "i18n/en.json"],
                    "movedTranslations": {"i18n/en.json": "i18n/features/alpha/en.json"},
                }
            ]
            _git(fork, ["checkout", "-q", "-b", "s1-clean", c_ext])
            c_s1_clean = _commit_files(
                fork,
                {
                    "app.txt": "base\nalpha2\n",
                    "beta.txt": "beta2\n",
                    "i18n/features/alpha/en.json": json.dumps({"a.v2": "Alpha2"}, indent=2) + "\n",
                    cd.MANIFEST_PATH: json.dumps(manifest_s1, indent=2) + "\n",
                },
                "apply s1",
            )
            res_s1 = cd.check_ongoing_drift(repo=fork, ref="s1-clean", patcher_repo=patcher)
            self.assertTrue(res_s1["ok"], res_s1)

            # Step 2: BOTH alpha and beta change different keys in i18n/en.json in the SAME step!
            alpha_m3 = {**alpha_m2, "version": 3}
            beta_m3 = {**beta_m2, "version": 3}
            alpha_pj3 = (json.dumps(alpha_m3, indent=2) + "\n").encode("utf-8")
            beta_pj3 = (json.dumps(beta_m3, indent=2) + "\n").encode("utf-8")
            alpha_p3 = (
                "diff --git a/app.txt b/app.txt\n"
                "--- a/app.txt\n"
                "+++ b/app.txt\n"
                "@@ -1 +1,2 @@\n"
                " base\n"
                "+alpha2\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,3 +1,5 @@\n"
                " {\n"
                '-  "base.ok": "OK"\n'
                '+  "base.ok": "OK",\n'
                '+  "a.v2": "Alpha2",\n'
                '+  "a.v3": "Alpha3"\n'
                " }\n"
            ).encode("utf-8")
            beta_p3 = (
                "diff --git a/beta.txt b/beta.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/beta.txt\n"
                "@@ -0,0 +1 @@\n"
                "+beta2\n"
                "diff --git a/i18n/en.json b/i18n/en.json\n"
                "--- a/i18n/en.json\n"
                "+++ b/i18n/en.json\n"
                "@@ -1,5 +1,7 @@\n"
                " {\n"
                '   "base.ok": "OK",\n'
                '   "a.v2": "Alpha2",\n'
                '-  "a.v3": "Alpha3"\n'
                '+  "a.v3": "Alpha3",\n'
                '+  "b.v1": "Beta1",\n'
                '+  "b.v2": "Beta2"\n'
                " }\n"
            ).encode("utf-8")
            rev_s2 = _commit_files(
                patcher,
                {
                    "patches/alpha/patch.json": alpha_pj3,
                    "patches/alpha/changes.patch": alpha_p3,
                    "patches/beta/patch.json": beta_pj3,
                    "patches/beta/changes.patch": beta_p3,
                },
                "step2 both alpha and beta add i18n keys",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev_s2])

            def _make_s2_manifest(moved_spec: Any) -> dict[str, Any]:
                m = json.loads(json.dumps(manifest_s1))
                m["features"][0]["version"] = 3
                m["features"][0]["source"].update(
                    {"patcherRevision": rev_s2, "patchJsonSha256": cd.sha256_bytes(alpha_pj3), "changesPatchSha256": cd.sha256_bytes(alpha_p3)}
                )
                m["features"][1]["version"] = 3
                m["features"][1]["source"].update(
                    {"patcherRevision": rev_s2, "patchJsonSha256": cd.sha256_bytes(beta_pj3), "changesPatchSha256": cd.sha256_bytes(beta_p3)}
                )
                m["refreshes"].append(
                    {
                        "patcherRevision": rev_s2,
                        "shortRevision": rev_s2[:7],
                        "indexJsonSha256": cd.sha256_bytes(idx0),
                        "features": [
                            {
                                "id": "alpha",
                                "fromVersion": 2,
                                "toVersion": 3,
                                "patchJsonSha256": cd.sha256_bytes(alpha_pj3),
                                "changesPatchSha256": cd.sha256_bytes(alpha_p3),
                            },
                            {
                                "id": "beta",
                                "fromVersion": 2,
                                "toVersion": 3,
                                "patchJsonSha256": cd.sha256_bytes(beta_pj3),
                                "changesPatchSha256": cd.sha256_bytes(beta_p3),
                            },
                        ],
                        "updatedPaths": ["i18n/en.json"],
                        "movedTranslations": moved_spec,
                    }
                )
                return m

            # 2a. Clean multi-feature movedTranslations dict -> PASSES.
            m_s2_clean = _make_s2_manifest(
                {
                    "i18n/en.json": {
                        "alpha": "i18n/features/alpha/en.json",
                        "beta": "i18n/features/beta/en.json",
                    }
                }
            )
            _git(fork, ["checkout", "-q", "-b", "s2-clean", c_s1_clean])
            c_s2_clean = _commit_files(
                fork,
                {
                    "i18n/features/alpha/en.json": json.dumps({"a.v2": "Alpha2", "a.v3": "Alpha3"}, indent=2) + "\n",
                    "i18n/features/beta/en.json": json.dumps({"b.v1": "Beta1", "b.v2": "Beta2"}, indent=2) + "\n",
                    cd.MANIFEST_PATH: json.dumps(m_s2_clean, indent=2) + "\n",
                },
                "apply s2 multi-feature i18n",
            )
            res_s2 = cd.check_ongoing_drift(repo=fork, ref="s2-clean", patcher_repo=patcher)
            self.assertTrue(res_s2["ok"], res_s2)
            self.assertIn("i18n/features/alpha/en.json", res_s2["refresh"]["verifiedPaths"])
            self.assertIn("i18n/features/beta/en.json", res_s2["refresh"]["verifiedPaths"])

            # 2b. Single-string movedTranslations when 2 features changed keys -> fails closed as ambiguous.
            _git(fork, ["checkout", "-q", "-b", "s2-ambiguous", c_s2_clean])
            _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(_make_s2_manifest({"i18n/en.json": "i18n/features/alpha/en.json"}), indent=2) + "\n"},
                "ambiguous string mapping",
            )
            res_amb = cd.check_ongoing_drift(repo=fork, ref="s2-ambiguous", patcher_repo=patcher)
            self.assertFalse(res_amb["ok"])
            self.assertIn(
                "refresh_moved_translation_ambiguous_owner",
                [e["kind"] for e in res_amb["refresh"]["verificationErrors"]],
            )

            # 2c. Omitting beta from movedTranslations dict -> fails closed as unreviewed.
            _git(fork, ["checkout", "-q", "-b", "s2-missing-owner", c_s2_clean])
            _commit_files(
                fork,
                {cd.MANIFEST_PATH: json.dumps(_make_s2_manifest({"i18n/en.json": {"alpha": "i18n/features/alpha/en.json"}}), indent=2) + "\n"},
                "omit beta owner",
            )
            res_mo = cd.check_ongoing_drift(repo=fork, ref="s2-missing-owner", patcher_repo=patcher)
            self.assertFalse(res_mo["ok"])
            self.assertIn(
                "refresh_moved_translation_unreviewed",
                [e["kind"] for e in res_mo["refresh"]["verificationErrors"]],
            )

            # 2d. Putting beta's key in alpha's file instead of beta's -> caught as missing key on beta.
            _git(fork, ["checkout", "-q", "-b", "s2-swapped-keys", c_s2_clean])
            _commit_files(
                fork,
                {
                    "i18n/features/alpha/en.json": json.dumps({"a.v2": "Alpha2", "a.v3": "Alpha3", "b.v2": "Beta2"}, indent=2) + "\n",
                    "i18n/features/beta/en.json": json.dumps({"b.v1": "Beta1"}, indent=2) + "\n",
                },
                "misattribute b.v2 to alpha",
            )
            res_sw = cd.check_ongoing_drift(repo=fork, ref="s2-swapped-keys", patcher_repo=patcher)
            self.assertFalse(res_sw["ok"])
            self.assertEqual(
                [(e["kind"], e["targetPath"], e["key"]) for e in res_sw["refresh"]["verificationErrors"]],
                [("refresh_translation_key_missing", "i18n/features/beta/en.json", "b.v2")],
            )

            # 2e. Verify update_refresh_digests.py --from-index 0 works across multi-feature range.
            m_path = root / "range-manifest.json"
            m_path.write_text(json.dumps(m_s2_clean, indent=2) + "\n", encoding="utf-8")
            _git(fork, ["checkout", "-q", "s2-clean"])
            rc_urd = urd.main(
                [
                    "--base-repo",
                    str(fork),
                    "--base-ref",
                    c_ext,
                    "--manifest",
                    str(m_path),
                    "--patcher-repo",
                    str(patcher),
                    "--from-index",
                    "0",
                    "--write",
                ]
            )
            self.assertEqual(rc_urd, 0)
            updated_m = json.loads(m_path.read_text(encoding="utf-8"))
            self.assertEqual(
                updated_m["refreshes"][1]["movedTranslations"]["i18n/en.json"],
                {"alpha": "i18n/features/alpha/en.json", "beta": "i18n/features/beta/en.json"},
            )

    def test_order_rule_replay_for_added_feature_sorting_before_existing(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-sync-order-rule-") as tmpdir:
            root = Path(tmpdir)
            patcher = root / "patcher"
            patcher.mkdir()
            _git(patcher, ["init", "-q", "-b", "main"])

            tt_m1 = {"id": "thread-tags", "title": "Thread tags", "summary": "T", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            tt_pj1 = (json.dumps(tt_m1, indent=2) + "\n").encode("utf-8")
            tt_p1 = (
                "diff --git a/tags.txt b/tags.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/tags.txt\n"
                "@@ -0,0 +1 @@\n"
                "+tags1\n"
            ).encode("utf-8")
            idx0 = (json.dumps({"patches": [{"id": "thread-tags"}]}, indent=2) + "\n").encode("utf-8")
            imp_rev = _commit_files(
                patcher,
                {"patches/index.json": idx0, "patches/thread-tags/patch.json": tt_pj1, "patches/thread-tags/changes.patch": tt_p1},
                "initial thread-tags",
            )

            fork = root / "fork"
            fork.mkdir()
            _git(fork, ["init", "-q", "-b", "main"])
            mb = _commit_files(fork, {"base.txt": "base\n"}, "mb")
            _git(fork, ["checkout", "-q", "-b", "up"])
            up_c = _commit_files(fork, {"up.txt": "up\n"}, "up")
            _git(fork, ["update-ref", "refs/mipmap/upstream-base", up_c])
            _git(fork, ["checkout", "-q", "main"])
            fk_c = _commit_files(fork, {"fk.txt": "fk\n"}, "fk")
            _git(fork, ["update-ref", "refs/mipmap/fork-base", fk_c])
            env = {
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }
            _git(fork, ["merge", "--no-ff", "-q", "-m", "merge", up_c], env_extra=env)
            mc = _git(fork, ["rev-parse", "HEAD"])
            mt = _git(fork, ["rev-parse", "HEAD^{tree}"])
            c1 = _commit_files(fork, {"tags.txt": "tags1\n"}, "import thread-tags")
            t1 = _git(fork, ["rev-parse", f"{c1}^{{tree}}"])

            manifest0: dict[str, Any] = {
                "schemaVersion": 1,
                "generatedBy": "test",
                "patcher": {
                    "revision": imp_rev,
                    "shortRevision": imp_rev[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx0),
                    "orderRule": cd.ORDER_RULE_DEFAULT_ALPHA,
                    "patchCount": 1,
                },
                "bases": {
                    "fork": {"ref": "origin/main", "commit": fk_c},
                    "upstream": {"version": "0.1.0", "commit": up_c},
                    "mergeBase": mb,
                    "mergeCommit": mc,
                    "mergeTree": mt,
                },
                "stackComparison": {"importedPatchesTipCommit": c1, "importedPatchesTipTree": t1, "unaccountedCount": 0},
                "features": [
                    {
                        "order": 1,
                        **tt_m1,
                        "source": {
                            "patcherRevision": imp_rev,
                            "patchJsonSha256": cd.sha256_bytes(tt_pj1),
                            "changesPatchSha256": cd.sha256_bytes(tt_p1),
                            "importedCommit": c1,
                            "importedTree": t1,
                        },
                    }
                ],
            }
            anchor = _commit_files(fork, {cd.MANIFEST_PATH: json.dumps(manifest0, indent=2) + "\n"}, "anchor")
            _git(fork, ["update-ref", "refs/mipmap/import-tip", anchor])

            # Step 1: add supernova-mobile (sorts BEFORE thread-tags alphabetically) creating mobile_tags.txt.
            sm_m1 = {"id": "supernova-mobile", "title": "Supernova mobile", "summary": "SM", "version": 1, "base": "0.1.0", "checks": [], "journeys": []}
            sm_pj1 = (json.dumps(sm_m1, indent=2) + "\n").encode("utf-8")
            sm_p1 = (
                "diff --git a/mobile_tags.txt b/mobile_tags.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/mobile_tags.txt\n"
                "@@ -0,0 +1 @@\n"
                "+sm1\n"
            ).encode("utf-8")
            idx1 = (json.dumps({"patches": [{"id": "supernova-mobile"}, {"id": "thread-tags"}]}, indent=2) + "\n").encode("utf-8")
            rev1 = _commit_files(
                patcher,
                {"patches/index.json": idx1, "patches/supernova-mobile/patch.json": sm_pj1, "patches/supernova-mobile/changes.patch": sm_p1},
                "add supernova-mobile",
            )

            # Step 2: update thread-tags to patch mobile_tags.txt (requires supernova-mobile applied first!).
            tt_m2 = {**tt_m1, "version": 2}
            tt_pj2 = (json.dumps(tt_m2, indent=2) + "\n").encode("utf-8")
            tt_p2 = (
                "diff --git a/mobile_tags.txt b/mobile_tags.txt\n"
                "--- a/mobile_tags.txt\n"
                "+++ b/mobile_tags.txt\n"
                "@@ -1 +1,2 @@\n"
                " sm1\n"
                "+tt2\n"
                "diff --git a/tags.txt b/tags.txt\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/tags.txt\n"
                "@@ -0,0 +1 @@\n"
                "+tags1\n"
            ).encode("utf-8")
            rev2 = _commit_files(
                patcher,
                {"patches/thread-tags/patch.json": tt_pj2, "patches/thread-tags/changes.patch": tt_p2},
                "update thread-tags patching mobile_tags.txt",
            )
            _git(patcher, ["update-ref", "refs/remotes/origin/main", rev2])

            manifest2 = json.loads(json.dumps(manifest0))
            manifest2["features"][0]["version"] = 2
            manifest2["features"][0]["source"].update(
                {"patcherRevision": rev2, "patchJsonSha256": cd.sha256_bytes(tt_pj2), "changesPatchSha256": cd.sha256_bytes(tt_p2)}
            )
            manifest2["features"].append(
                {
                    "order": 2,
                    **sm_m1,
                    "source": {
                        "patcherRevision": rev1,
                        "patchJsonSha256": cd.sha256_bytes(sm_pj1),
                        "changesPatchSha256": cd.sha256_bytes(sm_p1),
                        "addedInRefreshRevision": rev1,
                    },
                }
            )
            manifest2["refreshes"] = [
                {
                    "patcherRevision": rev1,
                    "shortRevision": rev1[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx1),
                    "features": [
                        {
                            "id": "supernova-mobile",
                            "action": "add",
                            "fromVersion": None,
                            "toVersion": 1,
                            "patchJsonSha256": cd.sha256_bytes(sm_pj1),
                            "changesPatchSha256": cd.sha256_bytes(sm_p1),
                        }
                    ],
                    "updatedPaths": ["mobile_tags.txt"],
                },
                {
                    "patcherRevision": rev2,
                    "shortRevision": rev2[:7],
                    "indexJsonSha256": cd.sha256_bytes(idx1),
                    "features": [
                        {
                            "id": "thread-tags",
                            "fromVersion": 1,
                            "toVersion": 2,
                            "patchJsonSha256": cd.sha256_bytes(tt_pj2),
                            "changesPatchSha256": cd.sha256_bytes(tt_p2),
                        }
                    ],
                    "updatedPaths": ["mobile_tags.txt"],
                },
            ]
            _commit_files(
                fork,
                {"mobile_tags.txt": "sm1\ntt2\n", cd.MANIFEST_PATH: json.dumps(manifest2, indent=2) + "\n"},
                "apply ordered refreshes",
            )
            res = cd.check_ongoing_drift(repo=fork, ref="HEAD", patcher_repo=patcher)
            self.assertTrue(res["ok"], res)
            self.assertTrue(res["refresh"]["treeReplayVerified"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
