#!/usr/bin/env python3
"""Comprehensive tests for Phase 4 fast local iteration (mipmap_dev)."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Any

DEV_DIR = pathlib.Path(__file__).resolve().parent
MAP_PATH = DEV_DIR / "ownership-map.json"


def _load_sibling(name: str) -> Any:
    if name in sys.modules:
        return sys.modules[name]
    path = DEV_DIR / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load sibling module {name} from {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


gen_map = _load_sibling("generate_ownership_map")
mipmap_dev = _load_sibling("mipmap_dev")


def _git(cwd: pathlib.Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )


def _init_fixture_repo(root: pathlib.Path, files: dict[str, str]) -> pathlib.Path:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.email", "fixture@mipmap.local")
    _git(root, "config", "user.name", "Mipmap Fixture")
    for rel, content in files.items():
        fp = root / rel
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(content, encoding="utf-8")
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "fixture base")
    return root


def _write_fixture_map(path: pathlib.Path) -> pathlib.Path:
    data = {
        "schemaVersion": 1,
        "generatedBy": "test_mipmap_dev.py",
        "provenance": {"featureCount": 3, "trackedPathCount": 4, "sharedPathCount": 1},
        "sharedInfraRules": {
            "exactPaths": ["package.json", "pnpm-lock.yaml", "vite.config.ts", "tsconfig.base.json"],
            "prefixes": [".github/", "mipmap/"],
            "basenameGlobs": ["package.json", "tsconfig*.json", "vite.config.*"],
        },
        "features": {
            "feat-a": {
                "id": "feat-a",
                "title": "Feature A",
                "version": 1,
                "ownedPaths": ["src/a.ts", "src/shared.ts"],
                "addedPaths": ["src/a.ts"],
                "dependsOn": [],
                "checks": [
                    {
                        "name": "a unit",
                        "run": "echo pass-a",
                        "kind": "raw",
                        "targets": ["echo pass-a"],
                        "command": "echo pass-a",
                    },
                    {
                        "name": "shared check",
                        "run": "echo pass-shared",
                        "kind": "raw",
                        "targets": ["echo pass-shared"],
                        "command": "echo pass-shared",
                    },
                ],
                "releaseJourneyCount": 1,
            },
            "feat-b": {
                "id": "feat-b",
                "title": "Feature B",
                "version": 1,
                "ownedPaths": ["src/b.ts", "src/shared.ts"],
                "addedPaths": ["src/b.ts"],
                "dependsOn": ["feat-a"],
                "checks": [
                    {
                        "name": "b unit",
                        "run": "echo pass-b",
                        "kind": "raw",
                        "targets": ["echo pass-b"],
                        "command": "echo pass-b",
                    },
                    {
                        "name": "shared check",
                        "run": "echo pass-shared",
                        "kind": "raw",
                        "targets": ["echo pass-shared"],
                        "command": "echo pass-shared",
                    },
                ],
                "releaseJourneyCount": 1,
            },
            "feat-c": {
                "id": "feat-c",
                "title": "Feature C",
                "version": 1,
                "ownedPaths": ["src/c.ts"],
                "addedPaths": ["src/c.ts"],
                "dependsOn": ["feat-b"],
                "checks": [
                    {
                        "name": "c unit",
                        "run": "echo pass-c",
                        "kind": "raw",
                        "targets": ["echo pass-c"],
                        "command": "echo pass-c",
                    }
                ],
                "releaseJourneyCount": 0,
            },
        },
        "pathToOwners": {
            "src/a.ts": ["feat-a"],
            "src/b.ts": ["feat-b"],
            "src/c.ts": ["feat-c"],
            "src/shared.ts": ["feat-a", "feat-b"],
        },
    }
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


class TestOwnershipMapGeneration(unittest.TestCase):
    def test_checked_in_map_schema_and_invariants(self) -> None:
        self.assertTrue(MAP_PATH.is_file(), f"Missing {MAP_PATH}")
        on_disk = mipmap_dev.load_ownership_map(MAP_PATH)
        self.assertEqual(on_disk["provenance"]["featureCount"], 18)
        self.assertEqual(on_disk["provenance"]["trackedPathCount"], 672)
        self.assertEqual(on_disk["provenance"]["sharedPathCount"], 74)
        self.assertIn("supernova-mobile", on_disk["features"])
        self.assertIn("workspace-shortcuts", on_disk["features"])
        # Verify release journey counts are preserved as metadata (never bypassed)
        for fid, fdata in on_disk["features"].items():
            self.assertGreaterEqual(fdata["releaseJourneyCount"], 1, f"{fid} missing journey count")

    def test_build_ownership_map_from_fixture_patches_and_cli_requires_patcher_root(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            patcher_root = tmp / "patcher"
            patches_dir = patcher_root / "patches"
            (patches_dir / "feat-alpha").mkdir(parents=True)
            (patches_dir / "feat-beta").mkdir(parents=True)

            (patches_dir / "index.json").write_text(
                json.dumps(
                    {
                        "patches": [
                            {"id": "feat-alpha", "title": "Alpha", "version": 1},
                            {"id": "feat-beta", "title": "Beta", "version": 1},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (patches_dir / "feat-alpha" / "patch.json").write_text(
                json.dumps(
                    {
                        "title": "Alpha",
                        "version": 1,
                        "checks": [
                            {
                                "name": "alpha vitest",
                                "run": '. "$T3_PATCHER_ENV" && node patcher/check.mjs vitest src/alpha.test.ts',
                            },
                            {
                                "name": "flagged vitest stays raw",
                                "run": '. "$T3_PATCHER_ENV" && node patcher/check.mjs vitest --project web src/alpha.test.ts',
                            },
                        ],
                        "journeys": [{"run": "node patcher/journeys/alpha.mjs"}],
                    }
                ),
                encoding="utf-8",
            )
            (patches_dir / "feat-alpha" / "changes.patch").write_text(
                "diff --git a/src/alpha.ts b/src/alpha.ts\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/src/alpha.ts\n"
                "@@ -0,0 +1 @@\n"
                "+export const alpha = 1;\n",
                encoding="utf-8",
            )
            (patches_dir / "feat-beta" / "patch.json").write_text(
                json.dumps(
                    {
                        "title": "Beta",
                        "version": 1,
                        "checks": [
                            {
                                "name": "beta mobile",
                                "run": '. "$T3_PATCHER_ENV" && pnpm --dir apps/mobile exec vp test run src/beta.test.ts',
                            },
                            {
                                "name": "shell chained stays raw",
                                "run": '. "$T3_PATCHER_ENV" && node patcher/check.mjs vitest src/beta.test.ts && echo ok',
                            },
                        ],
                        "journeys": [],
                    }
                ),
                encoding="utf-8",
            )
            (patches_dir / "feat-beta" / "changes.patch").write_text(
                "diff --git a/src/beta.ts b/src/beta.ts\n"
                "new file mode 100644\n"
                "--- /dev/null\n"
                "+++ b/src/beta.ts\n"
                "@@ -0,0 +1 @@\n"
                '+import { alpha } from "./alpha";\n',
                encoding="utf-8",
            )

            source_repo = tmp / "source"
            (source_repo / "src").mkdir(parents=True)
            (source_repo / "src" / "alpha.ts").write_text("export const alpha = 1;\n", encoding="utf-8")
            (source_repo / "src" / "beta.ts").write_text(
                'import { alpha } from "./alpha";\nexport const beta = alpha;\n',
                encoding="utf-8",
            )

            built = gen_map.build_ownership_map(patcher_root, source_repo)
            self.assertEqual(built["provenance"]["featureCount"], 2)
            self.assertEqual(built["features"]["feat-beta"]["dependsOn"], ["feat-alpha"])
            self.assertEqual(built["features"]["feat-alpha"]["checks"][0]["kind"], "vitest")
            self.assertEqual(built["features"]["feat-alpha"]["checks"][1]["kind"], "raw")
            self.assertEqual(built["features"]["feat-beta"]["checks"][0]["kind"], "mobile-vitest")
            self.assertEqual(built["features"]["feat-beta"]["checks"][1]["kind"], "raw")

            # CLI requires explicit --patcher-root
            missing_arg = subprocess.run(
                [sys.executable, "-I", str(DEV_DIR / "generate_ownership_map.py")],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                check=False,
            )
            self.assertNotEqual(missing_arg.returncode, 0)

            out_path = tmp / "out-map.json"
            gen_cli = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(DEV_DIR / "generate_ownership_map.py"),
                    "--patcher-root",
                    str(patcher_root),
                    "--source-repo",
                    str(source_repo),
                    "--output",
                    str(out_path),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                check=True,
            )
            self.assertIn("2 features", gen_cli.stdout)
            self.assertEqual(json.loads(out_path.read_text(encoding="utf-8")), built)


class TestSelectionAndDeduplication(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.real_map = mipmap_dev.load_ownership_map(MAP_PATH)

    def test_feature_exclusive_selection(self) -> None:
        plan = mipmap_dev.select_checks(
            self.real_map,
            ["apps/web/src/components/chat/MessagesTimeline.logic.test.ts"],
        )
        self.assertEqual(plan["mode"], "targeted")
        self.assertEqual(plan["selectedFeatures"], ["work-timestamps"])
        self.assertEqual(plan["directOwners"], ["work-timestamps"])
        self.assertEqual(plan["transitiveDependents"], [])
        self.assertEqual(len(plan["checks"]), 3)
        self.assertEqual(plan["fullFallbackReasons"], [])

    def test_shared_owners_and_deduplication(self) -> None:
        plan = mipmap_dev.select_checks(
            self.real_map,
            ["apps/server/src/environment/ServerEnvironment.ts"],
        )
        self.assertEqual(plan["mode"], "targeted")
        self.assertEqual(plan["directOwners"], ["environment-patches", "thread-tags"])
        self.assertEqual(plan["selectedFeatures"], ["environment-patches", "thread-tags"])
        self.assertEqual(
            plan["sharedOwnerPaths"],
            {"apps/server/src/environment/ServerEnvironment.ts": ["environment-patches", "thread-tags"]},
        )
        # Both features request i18n -> deduplicated to 1
        i18n_checks = [c for c in plan["checks"] if c["id"] == "i18n"]
        self.assertEqual(len(i18n_checks), 1)
        self.assertEqual(i18n_checks[0]["dedupedCount"], 1)
        self.assertEqual(plan["deduplication"]["dedupedSavedCount"], 1)

    def test_shared_owner_plus_transitive_dependents_and_vitest_dedup(self) -> None:
        plan = mipmap_dev.select_checks(
            self.real_map,
            ["apps/server/src/orchestration-v2/Orchestrator.ts"],
        )
        self.assertEqual(plan["mode"], "targeted")
        self.assertEqual(
            plan["directOwners"],
            ["model-routing", "picks", "thread-move", "thread-tags", "thread-visibility"],
        )
        self.assertEqual(plan["transitiveDependents"], ["notification-center"])
        self.assertEqual(
            plan["selectedFeatures"],
            [
                "model-routing",
                "notification-center",
                "picks",
                "thread-move",
                "thread-tags",
                "thread-visibility",
            ],
        )
        budget = [
            c
            for c in plan["checks"]
            if c["id"] == "vitest:apps/server/src/provider/AgentContextBudget.test.ts"
        ]
        self.assertEqual(len(budget), 1)
        self.assertEqual(budget[0]["dedupedCount"], 3)

    def test_multihop_transitive_closure_and_cycle_safety(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            mpath = _write_fixture_map(pathlib.Path(td) / "map.json")
            fmap = mipmap_dev.load_ownership_map(mpath)
            # Multi-hop: feat-a -> feat-b -> feat-c
            plan = mipmap_dev.select_checks(fmap, ["src/a.ts"])
            self.assertEqual(plan["mode"], "targeted")
            self.assertEqual(plan["directOwners"], ["feat-a"])
            self.assertEqual(plan["transitiveDependents"], ["feat-b", "feat-c"])
            self.assertEqual(plan["selectedFeatures"], ["feat-a", "feat-b", "feat-c"])
            # Shared check between feat-a and feat-b deduplicated
            self.assertEqual(plan["deduplication"]["dedupedSavedCount"], 1)

            # Introduce a cycle feat-a -> feat-c and ensure termination
            fmap["features"]["feat-a"]["dependsOn"] = ["feat-c"]
            plan_cycle = mipmap_dev.select_checks(fmap, ["src/c.ts"])
            self.assertEqual(plan_cycle["selectedFeatures"], ["feat-a", "feat-b", "feat-c"])

    def test_tstack_loop_parser_invalidation(self) -> None:
        plan = mipmap_dev.select_checks(self.real_map, ["apps/server/src/tstackLoops/parser.ts"])
        self.assertIn("tstack-loops", plan["selectedFeatures"])
        self.assertEqual(plan["mode"], "targeted")

    def test_full_fallback_triggers(self) -> None:
        # Unknown path
        p_unknown = mipmap_dev.select_checks(self.real_map, ["apps/web/src/unmappedFile.ts"])
        self.assertEqual(p_unknown["mode"], "full")
        self.assertEqual(len(p_unknown["selectedFeatures"]), 18)
        self.assertIn("unknown-path:apps/web/src/unmappedFile.ts", p_unknown["fullFallbackReasons"])
        self.assertEqual(p_unknown["deduplication"]["dedupedSavedCount"], 20)

        # Shared infra paths (including ones also touched by journey-kit!)
        for infra_path in [
            "package.json",
            "pnpm-lock.yaml",
            "vite.config.ts",
            "patcher/check.mjs",
            "apps/desktop/vite.config.ts",
            ".github/workflows/ci.yml",
            "mipmap/dev/mipmap_dev.py",
        ]:
            p = mipmap_dev.select_checks(self.real_map, [infra_path])
            self.assertEqual(p["mode"], "full", f"Expected full for {infra_path}")
            self.assertIn(f"shared-infra:{infra_path}", p["fullFallbackReasons"])

        # Untracked file
        p_untracked = mipmap_dev.select_checks(
            self.real_map,
            ["apps/web/src/components/chat/MessagesTimeline.logic.test.ts"],
            untracked_paths=["scratch.tmp"],
        )
        self.assertEqual(p_untracked["mode"], "full")
        self.assertIn("untracked:scratch.tmp", p_untracked["fullFallbackReasons"])

        # Ambiguous reason
        p_amb = mipmap_dev.select_checks(
            self.real_map,
            ["apps/web/src/components/chat/MessagesTimeline.logic.test.ts"],
            ambiguous_reasons=["unmerged-conflict:apps/web/src/foo.ts"],
        )
        self.assertEqual(p_amb["mode"], "full")
        self.assertIn(
            "ambiguous:unmerged-conflict:apps/web/src/foo.ts",
            p_amb["fullFallbackReasons"],
        )

    def test_batching_reduces_startups_and_preserves_command_semantics(self) -> None:
        full_plan = mipmap_dev.select_checks(self.real_map, ["package.json"])
        batches = mipmap_dev.plan_execution_batches(full_plan["checks"])
        self.assertGreater(len(full_plan["checks"]), 50)
        # All ~68 checks batch into 3 invocations: vitest, i18n, mobile-vitest
        self.assertEqual(len(batches), 3)
        kinds = [b["kind"] for b in batches]
        self.assertEqual(sorted(kinds), ["i18n", "mobile-vitest", "vitest"])
        vitest_batch = next(b for b in batches if b["kind"] == "vitest")
        mobile_batch = next(b for b in batches if b["kind"] == "mobile-vitest")
        i18n_batch = next(b for b in batches if b["kind"] == "i18n")
        self.assertTrue(vitest_batch["command"].startswith("node patcher/check.mjs vitest "))
        self.assertGreater(len(vitest_batch["targets"]), 40)
        self.assertTrue(
            mobile_batch["command"].startswith("pnpm --dir apps/mobile exec vp test run ")
        )
        self.assertGreaterEqual(len(mobile_batch["targets"]), 5)
        self.assertEqual(i18n_batch["command"], "node patcher/check.mjs i18n")

        # Raw and flagged checks are never merged into batches
        mixed = [
            {
                "id": "vitest:a.test.ts",
                "kind": "vitest",
                "target": "a.test.ts",
                "command": "node patcher/check.mjs vitest a.test.ts",
            },
            {
                "id": "raw:1",
                "kind": "raw",
                "target": "node patcher/check.mjs vitest --project web x.test.ts",
                "command": "node patcher/check.mjs vitest --project web x.test.ts",
            },
            {
                "id": "vitest:b.test.ts",
                "kind": "vitest",
                "target": "b.test.ts",
                "command": "node patcher/check.mjs vitest b.test.ts",
            },
        ]
        mixed_batches = mipmap_dev.plan_execution_batches(mixed)
        self.assertEqual(len(mixed_batches), 2)
        self.assertEqual(
            mixed_batches[0]["command"], "node patcher/check.mjs vitest a.test.ts b.test.ts"
        )
        self.assertEqual(
            mixed_batches[1]["command"], "node patcher/check.mjs vitest --project web x.test.ts"
        )


class TestDirtyStateAndCacheInvalidation(unittest.TestCase):
    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self.td.name)
        self.repo = _init_fixture_repo(
            self.tmp / "repo",
            {
                "package.json": '{"name":"fixture","version":"1.0.0"}\n',
                "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
                "vite.config.ts": "export default {};\n",
                "tsconfig.base.json": '{"compilerOptions":{}}\n',
                "src/a.ts": "export const a = 1;\n",
                "src/b.ts": "export const b = 2;\n",
                "src/c.ts": "export const c = 3;\n",
                "src/shared.ts": "export const s = 0;\n",
            },
        )
        self.map_path = _write_fixture_map(self.tmp / "ownership-map.json")
        self.cache_dir = self.tmp / "cache"
        self.base_tools = {
            "platform": "darwin:arm64",
            "python": "python3:3.14.8",
            "node": "/usr/local/bin/node:v26.13.1",
            "pnpm": "/usr/local/bin/pnpm:12.26.0",
            "git": "/usr/bin/git:git version 2.47.0",
            "vp": "vp:1.0.0",
        }
        self.base_env = {
            "PATH": "/usr/bin:/bin",
            "HOME": "/tmp/mipmap-test-home",
            "CI": "",
            "NODE_ENV": "test",
        }

    def tearDown(self) -> None:
        self.td.cleanup()

    def test_dirty_state_clean_unstaged_staged_untracked_and_base_diff(self) -> None:
        # Clean repo
        clean_plan = mipmap_dev.plan_iteration(
            self.repo, self.map_path, self.cache_dir, tool_fingerprint=self.base_tools, env=self.base_env
        )
        self.assertFalse(clean_plan["dirtyState"]["isDirty"])
        self.assertEqual(clean_plan["mode"], "clean")
        self.assertEqual(clean_plan["checks"], [])

        # Unstaged edit to src/c.ts -> targeted feat-c
        (self.repo / "src/c.ts").write_text("export const c = 30;\n", encoding="utf-8")
        unstaged = mipmap_dev.plan_iteration(
            self.repo, self.map_path, self.cache_dir, tool_fingerprint=self.base_tools, env=self.base_env
        )
        self.assertTrue(unstaged["dirtyState"]["isDirty"])
        self.assertEqual(unstaged["dirtyState"]["unstaged"], ["src/c.ts"])
        self.assertEqual(unstaged["dirtyState"]["staged"], [])
        self.assertEqual(unstaged["mode"], "targeted")
        self.assertEqual(unstaged["selectedFeatures"], ["feat-c"])

        # Stage src/c.ts -> still targeted feat-c, now in staged
        _git(self.repo, "add", "src/c.ts")
        staged = mipmap_dev.plan_iteration(
            self.repo, self.map_path, self.cache_dir, tool_fingerprint=self.base_tools, env=self.base_env
        )
        self.assertTrue(staged["dirtyState"]["isDirty"])
        self.assertEqual(staged["dirtyState"]["staged"], ["src/c.ts"])
        self.assertEqual(staged["dirtyState"]["unstaged"], [])
        self.assertEqual(staged["selectedFeatures"], ["feat-c"])

        # Commit and check with --base HEAD~1
        _git(self.repo, "commit", "-q", "-m", "edit c")
        since_base = mipmap_dev.plan_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            base_ref="HEAD~1",
            tool_fingerprint=self.base_tools,
            env=self.base_env,
        )
        self.assertFalse(since_base["dirtyState"]["isDirty"])
        self.assertEqual(since_base["mode"], "targeted")
        self.assertEqual(since_base["selectedFeatures"], ["feat-c"])

        # Invalid --base -> full fallback
        bad_base = mipmap_dev.plan_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            base_ref="nonexistent-ref",
            tool_fingerprint=self.base_tools,
            env=self.base_env,
        )
        self.assertEqual(bad_base["mode"], "full")
        self.assertIn("ambiguous:invalid-base-ref:nonexistent-ref", bad_base["fullFallbackReasons"])

        # Untracked file -> full fallback
        (self.repo / "untracked.txt").write_text("hi\n", encoding="utf-8")
        untracked = mipmap_dev.plan_iteration(
            self.repo, self.map_path, self.cache_dir, tool_fingerprint=self.base_tools, env=self.base_env
        )
        self.assertTrue(untracked["dirtyState"]["isDirty"])
        self.assertEqual(untracked["mode"], "full")
        self.assertIn("untracked:untracked.txt", untracked["fullFallbackReasons"])

    def test_ambiguous_merge_conflict_and_rename_to_unknown(self) -> None:
        # Rename src/c.ts -> src/unknown_renamed.ts triggers full
        _git(self.repo, "mv", "src/c.ts", "src/unknown_renamed.ts")
        renamed_plan = mipmap_dev.plan_iteration(
            self.repo, self.map_path, self.cache_dir, tool_fingerprint=self.base_tools, env=self.base_env
        )
        self.assertEqual(renamed_plan["mode"], "full")
        self.assertIn("unknown-path:src/unknown_renamed.ts", renamed_plan["fullFallbackReasons"])
        _git(self.repo, "reset", "-q", "--hard", "HEAD")

        # Create a real merge conflict -> ambiguous -> full + cacheEligible=False
        _git(self.repo, "checkout", "-q", "-b", "branch-1")
        (self.repo / "src/c.ts").write_text("export const c = 100;\n", encoding="utf-8")
        _git(self.repo, "commit", "-q", "-am", "branch-1 edit")
        _git(self.repo, "checkout", "-q", "main")
        (self.repo / "src/c.ts").write_text("export const c = 200;\n", encoding="utf-8")
        _git(self.repo, "commit", "-q", "-am", "main edit")
        res = subprocess.run(
            ["git", "merge", "branch-1"],
            cwd=str(self.repo),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        self.assertNotEqual(res.returncode, 0)
        conflict_plan = mipmap_dev.plan_iteration(
            self.repo, self.map_path, self.cache_dir, tool_fingerprint=self.base_tools, env=self.base_env
        )
        self.assertEqual(conflict_plan["mode"], "full")
        self.assertFalse(conflict_plan["cacheEligible"])
        self.assertIn("ambiguous:unmerged-conflict:src/c.ts", conflict_plan["fullFallbackReasons"])

    def test_strict_cache_reuse_and_full_invalidation_matrix(self) -> None:
        (self.repo / "src/c.ts").write_text("export const c = 42;\n", encoding="utf-8")
        executed_calls: list[str] = []

        def counting_runner(
            repo_root: pathlib.Path, chk: dict, env: dict
        ) -> tuple[int, str, str]:
            executed_calls.append(chk["id"])
            time.sleep(0.01)
            return (0, "ok\n", "")

        # 1. Cold run executes and caches
        r1 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertTrue(r1["ok"])
        self.assertEqual(
            r1["executionSummary"],
            {"total": 1, "cached": 0, "executed": 1, "failed": 0, "invocations": 1},
        )
        self.assertEqual(len(executed_calls), 1)

        # 2. Warm run with identical inputs reuses cache
        r2 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertTrue(r2["ok"])
        self.assertEqual(
            r2["executionSummary"],
            {"total": 1, "cached": 1, "executed": 0, "failed": 0, "invocations": 0},
        )
        self.assertEqual(len(executed_calls), 1)

        # 3. Tool version change invalidates cache
        tools_v2 = dict(self.base_tools, node="/usr/local/bin/node:v26.14.0")
        r3 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=tools_v2,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertEqual(r3["executionSummary"]["executed"], 1)
        self.assertEqual(r3["executionSummary"]["cached"], 0)

        # 4. Config file change invalidates cache (and triggers full)
        (self.repo / "tsconfig.base.json").write_text('{"compilerOptions":{"strict":true}}\n', encoding="utf-8")
        r4 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertEqual(r4["mode"], "full")
        self.assertEqual(r4["executionSummary"]["cached"], 0)
        self.assertEqual(r4["executionSummary"]["executed"], 4)
        _git(self.repo, "checkout", "--", "tsconfig.base.json")

        # 5. Relevant env var change invalidates cache
        env_ci = dict(self.base_env, CI="true")
        r5 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=env_ci,
            command_runner=counting_runner,
        )
        self.assertEqual(r5["executionSummary"]["executed"], 1)
        self.assertEqual(r5["executionSummary"]["cached"], 0)

        # 6. Staging the identical file content changes git index state -> invalidates cache
        _git(self.repo, "add", "src/c.ts")
        r6 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertEqual(r6["executionSummary"]["executed"], 1)
        self.assertEqual(r6["executionSummary"]["cached"], 0)

        # 7. 1-byte file content edit invalidates cache
        (self.repo / "src/c.ts").write_text("export const c = 43;\n", encoding="utf-8")
        r7 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertEqual(r7["executionSummary"]["executed"], 1)

        # 8. --no-cache bypasses warm cache
        r8 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            no_cache=True,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=counting_runner,
        )
        self.assertEqual(r8["executionSummary"]["executed"], 1)
        self.assertEqual(r8["executionSummary"]["cached"], 0)

    def test_folded_ignored_directories_invalidate_cache_and_hide_secrets(self) -> None:
        (self.repo / ".gitignore").write_text(
            ".generated/\napps/web/.astro/\nignored-types/\n.env*\nnode_modules/\n",
            encoding="utf-8",
        )
        _git(self.repo, "add", ".gitignore")
        _git(self.repo, "commit", "-q", "-m", "add gitignore")

        (self.repo / ".generated").mkdir()
        (self.repo / ".generated" / "schema.ts").write_text("export type S = 1;\n", encoding="utf-8")
        (self.repo / "apps" / "web" / ".astro").mkdir(parents=True)
        (self.repo / "apps" / "web" / ".astro" / "env.d.ts").write_text(
            "declare const x: 1;\n", encoding="utf-8"
        )
        (self.repo / "ignored-types").mkdir()
        (self.repo / "ignored-types" / "api.d.ts").write_text(
            "export type Api = 1;\n", encoding="utf-8"
        )
        secret_token = "SECRET_TOKEN=super-secret-do-not-log-999"
        (self.repo / ".env.local").write_text(f"{secret_token}\n", encoding="utf-8")
        (self.repo / "node_modules" / "pkg").mkdir(parents=True)
        (self.repo / "node_modules" / "pkg" / "index.d.ts").write_text(
            "export const p = 1;\n", encoding="utf-8"
        )
        (self.repo / "src/c.ts").write_text("export const c = 50;\n", encoding="utf-8")

        def ok_runner(repo_root: pathlib.Path, chk: dict, env: dict) -> tuple[int, str, str]:
            return (0, "ok\n", "")

        r1 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r1["executionSummary"]["executed"], 1)

        # Warm hit
        r2 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r2["executionSummary"]["cached"], 1)

        # Mutating file inside folded .generated/ directory invalidates cache
        (self.repo / ".generated" / "schema.ts").write_text("export type S = 2;\n", encoding="utf-8")
        r3 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r3["executionSummary"]["executed"], 1)
        self.assertEqual(r3["executionSummary"]["cached"], 0)

        # Mutating file inside folded apps/web/.astro/ invalidates cache
        (self.repo / "apps" / "web" / ".astro" / "env.d.ts").write_text(
            "declare const x: 2;\n", encoding="utf-8"
        )
        r4 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r4["executionSummary"]["executed"], 1)

        # Mutating .d.ts inside another folded ignored directory invalidates cache
        (self.repo / "ignored-types" / "api.d.ts").write_text(
            "export type Api = 2;\n", encoding="utf-8"
        )
        r5 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r5["executionSummary"]["executed"], 1)

        # Mutating ignored .env.local invalidates cache
        (self.repo / ".env.local").write_text(f"{secret_token}-v2\n", encoding="utf-8")
        r6 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r6["executionSummary"]["executed"], 1)

        # Mutating file inside skipped node_modules/ does NOT invalidate warm cache
        (self.repo / "node_modules" / "pkg" / "index.d.ts").write_text(
            "export const p = 2;\n", encoding="utf-8"
        )
        r7 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r7["executionSummary"]["cached"], 1)

        # Ensure ignored secrets and env values are never leaked into JSON, summary, or cache files
        serialized = json.dumps(r6) + mipmap_dev._format_human_summary(r6, is_run=True)
        for p in (self.cache_dir / "results").glob("*.json"):
            serialized += p.read_text(encoding="utf-8")
        self.assertNotIn(".env.local", serialized)
        self.assertNotIn("super-secret-do-not-log", serialized)
        self.assertNotIn("/tmp/mipmap-test-home", serialized)

    def test_path_and_home_env_changes_invalidate_cache(self) -> None:
        (self.repo / "src/c.ts").write_text("export const c = 51;\n", encoding="utf-8")

        def ok_runner(repo_root: pathlib.Path, chk: dict, env: dict) -> tuple[int, str, str]:
            return (0, "ok\n", "")

        r1 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r1["executionSummary"]["executed"], 1)

        # Changing PATH invalidates cache
        r_path = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=dict(self.base_env, PATH="/opt/custom/bin:/usr/bin:/bin"),
            command_runner=ok_runner,
        )
        self.assertEqual(r_path["executionSummary"]["executed"], 1)
        self.assertEqual(r_path["executionSummary"]["cached"], 0)

        # Changing HOME invalidates cache
        r_home = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=dict(self.base_env, HOME="/tmp/other-home"),
            command_runner=ok_runner,
        )
        self.assertEqual(r_home["executionSummary"]["executed"], 1)
        self.assertEqual(r_home["executionSummary"]["cached"], 0)

    def test_explicit_files_preview_is_non_authoritative_and_disables_caching(self) -> None:
        # Dirty repo with src/a.ts modified, then preview only src/c.ts via --files
        (self.repo / "src/a.ts").write_text("export const a = 999;\n", encoding="utf-8")
        calls: list[str] = []

        def ok_runner(repo_root: pathlib.Path, chk: dict, env: dict) -> tuple[int, str, str]:
            calls.append(chk["id"])
            return (0, "ok\n", "")

        preview = mipmap_dev.plan_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            explicit_files=["src/c.ts"],
            tool_fingerprint=self.base_tools,
            env=self.base_env,
        )
        self.assertFalse(preview["authoritative"])
        self.assertTrue(preview["previewOnly"])
        self.assertEqual(preview["nonAuthoritativeReason"], "explicit-files-preview")
        self.assertFalse(preview["cacheEligible"])
        self.assertTrue(preview["dirtyState"]["isDirty"])

        # Running with explicit_files executes without writing to or reading from cache
        r1 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            explicit_files=["src/c.ts"],
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertFalse(r1["authoritative"])
        self.assertFalse(r1["cacheEligible"])
        self.assertFalse(r1["results"][0]["cachedOnPass"])
        self.assertEqual(mipmap_dev.ResultCache(self.cache_dir).status()["entryCount"], 0)

        # Second preview run still does not hit cache
        r2 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            explicit_files=["src/c.ts"],
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=ok_runner,
        )
        self.assertEqual(r2["executionSummary"]["cached"], 0)
        self.assertEqual(r2["executionSummary"]["executed"], 1)
        self.assertEqual(len(calls), 2)

    def test_batched_vitest_execution_and_partial_cache_reuse(self) -> None:
        batch_map = self.tmp / "batch-map.json"
        batch_map.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "sharedInfraRules": {"exactPaths": [], "prefixes": [], "basenameGlobs": []},
                    "features": {
                        "f1": {
                            "id": "f1",
                            "ownedPaths": ["src/a.ts"],
                            "dependsOn": [],
                            "checks": [
                                {
                                    "name": "v1",
                                    "run": "node patcher/check.mjs vitest a1.test.ts a2.test.ts",
                                    "kind": "vitest",
                                    "targets": ["a1.test.ts", "a2.test.ts"],
                                    "command": "node patcher/check.mjs vitest a1.test.ts a2.test.ts",
                                },
                                {
                                    "name": "m1",
                                    "run": "pnpm --dir apps/mobile exec vp test run m1.test.ts m2.test.ts",
                                    "kind": "mobile-vitest",
                                    "targets": ["m1.test.ts", "m2.test.ts"],
                                    "command": "pnpm --dir apps/mobile exec vp test run m1.test.ts m2.test.ts",
                                },
                            ],
                        },
                    },
                    "pathToOwners": {"src/a.ts": ["f1"]},
                }
            ),
            encoding="utf-8",
        )
        (self.repo / "src/a.ts").write_text("export const a = 77;\n", encoding="utf-8")
        commands_run: list[str] = []

        def recording_runner(repo_root: pathlib.Path, chk: dict, env: dict) -> tuple[int, str, str]:
            commands_run.append(chk["command"])
            return (0, "ok\n", "")

        res = mipmap_dev.run_iteration(
            self.repo,
            batch_map,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=recording_runner,
        )
        self.assertTrue(res["ok"])
        # 4 logical checks executed in only 2 batched invocations
        self.assertEqual(
            res["executionSummary"],
            {"total": 4, "cached": 0, "executed": 4, "failed": 0, "invocations": 2},
        )
        self.assertEqual(
            commands_run,
            [
                "node patcher/check.mjs vitest a1.test.ts a2.test.ts",
                "pnpm --dir apps/mobile exec vp test run m1.test.ts m2.test.ts",
            ],
        )

        # Warm run reuses all 4 per-target cache entries with 0 invocations
        res2 = mipmap_dev.run_iteration(
            self.repo,
            batch_map,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=recording_runner,
        )
        self.assertEqual(
            res2["executionSummary"],
            {"total": 4, "cached": 4, "executed": 0, "failed": 0, "invocations": 0},
        )
        self.assertEqual(len(commands_run), 2)

    def test_mobile_vitest_serialized_by_vitest_lock(self) -> None:
        intervals: list[tuple[float, float]] = []
        intervals_lock = threading.Lock()
        cmd = (
            f"{sys.executable} -c "
            "'import time; t0=time.monotonic(); time.sleep(0.12); print(t0, time.monotonic())'"
        )
        chk = {"id": "mobile-vitest:m.test.ts", "kind": "mobile-vitest", "command": cmd}

        def worker() -> None:
            rc, out, _ = mipmap_dev.default_command_runner(self.repo, chk, self.base_env)
            self.assertEqual(rc, 0)
            t0_s, t1_s = out.strip().split()
            with intervals_lock:
                intervals.append((float(t0_s), float(t1_s)))

        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
        self.assertEqual(len(intervals), 2)
        intervals.sort()
        # Second execution must not start until first finishes (non-overlapping)
        self.assertGreaterEqual(intervals[1][0], intervals[0][1] - 0.005)

    def test_failed_checks_and_mid_run_mutations_are_never_cached(self) -> None:
        (self.repo / "src/c.ts").write_text("export const c = 99;\n", encoding="utf-8")

        def failing_runner(repo_root: pathlib.Path, chk: dict, env: dict) -> tuple[int, str, str]:
            return (1, "", "boom\n")

        r1 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=failing_runner,
        )
        self.assertFalse(r1["ok"])
        self.assertEqual(r1["executionSummary"]["failed"], 1)
        # Cache must remain empty
        self.assertEqual(mipmap_dev.ResultCache(self.cache_dir).status()["entryCount"], 0)

        # Mid-run mutation: file changes during check execution -> must NOT cache
        def mutating_runner(repo_root: pathlib.Path, chk: dict, env: dict) -> tuple[int, str, str]:
            (repo_root / "src/c.ts").write_text("export const c = 100;\n", encoding="utf-8")
            return (0, "ok\n", "")

        r2 = mipmap_dev.run_iteration(
            self.repo,
            self.map_path,
            self.cache_dir,
            tool_fingerprint=self.base_tools,
            env=self.base_env,
            command_runner=mutating_runner,
        )
        self.assertTrue(r2["ok"])
        self.assertFalse(r2["results"][0]["cachedOnPass"])
        self.assertEqual(mipmap_dev.ResultCache(self.cache_dir).status()["entryCount"], 0)

    def test_cli_subprocess_and_isolated_sys_path_independence(self) -> None:
        (self.repo / "src/c.ts").write_text("export const c = 777;\n", encoding="utf-8")
        # Real CLI check run (cold) in isolated mode (-I) from /tmp
        p1 = subprocess.run(
            [
                sys.executable,
                "-I",
                str(DEV_DIR / "mipmap_dev.py"),
                "check",
                "--repo",
                str(self.repo),
                "--map",
                str(self.map_path),
                "--cache-dir",
                str(self.cache_dir),
                "--json",
            ],
            cwd=str(self.tmp),
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        d1 = json.loads(p1.stdout)
        self.assertTrue(d1["ok"])
        self.assertEqual(
            d1["executionSummary"],
            {"total": 1, "cached": 0, "executed": 1, "failed": 0, "invocations": 1},
        )

        # Real CLI check run (warm)
        p2 = subprocess.run(
            [
                sys.executable,
                "-I",
                str(DEV_DIR / "mipmap_dev.py"),
                "check",
                "--repo",
                str(self.repo),
                "--map",
                str(self.map_path),
                "--cache-dir",
                str(self.cache_dir),
                "--json",
            ],
            cwd=str(self.tmp),
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        d2 = json.loads(p2.stdout)
        self.assertTrue(d2["ok"])
        self.assertEqual(
            d2["executionSummary"],
            {"total": 1, "cached": 1, "executed": 0, "failed": 0, "invocations": 0},
        )

        # Cache status & clear CLI
        p_st = subprocess.run(
            [
                sys.executable,
                "-I",
                str(DEV_DIR / "mipmap_dev.py"),
                "cache",
                "status",
                "--cache-dir",
                str(self.cache_dir),
                "--json",
            ],
            cwd=str(self.tmp),
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        self.assertEqual(json.loads(p_st.stdout)["entryCount"], 1)

        p_cl = subprocess.run(
            [
                sys.executable,
                "-I",
                str(DEV_DIR / "mipmap_dev.py"),
                "cache",
                "clear",
                "--cache-dir",
                str(self.cache_dir),
                "--json",
            ],
            cwd=str(self.tmp),
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        self.assertEqual(json.loads(p_cl.stdout)["cleared"], 1)

        # Non-authoritative --files preview CLI with real ownership-map.json against fixture repo
        p_prev = subprocess.run(
            [
                sys.executable,
                "-I",
                str(DEV_DIR / "mipmap_dev.py"),
                "plan",
                "--repo",
                str(self.repo),
                "--map",
                str(MAP_PATH),
                "--cache-dir",
                str(self.tmp / "preview-cache"),
                "--files",
                "apps/web/src/components/chat/MessagesTimeline.logic.test.ts",
                "--json",
            ],
            cwd=str(self.tmp),
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        d_prev = json.loads(p_prev.stdout)
        self.assertEqual(d_prev["mode"], "targeted")
        self.assertFalse(d_prev["authoritative"])
        self.assertFalse(d_prev["cacheEligible"])
        self.assertEqual(d_prev["selectedFeatures"], ["work-timestamps"])
        self.assertEqual(len(d_prev["executionBatches"]), 2)
        self.assertIsInstance(d_prev["dirtyState"]["isDirty"], bool)

    def test_native_feature_i18n_targeting_and_standalone_fallback_without_patcher(self) -> None:
        real_map = mipmap_dev.load_ownership_map(MAP_PATH)

        # Native split feature translation edits target only their owning feature (no full fallback).
        web_plan = mipmap_dev.select_checks(
            real_map,
            ["apps/web/src/i18n/features/workspace-shortcuts/en.json"],
        )
        self.assertEqual(web_plan["mode"], "targeted")
        self.assertEqual(web_plan["selectedFeatures"], ["workspace-shortcuts"])
        self.assertEqual(web_plan["fullFallbackReasons"], [])

        mobile_plan = mipmap_dev.select_checks(
            real_map,
            ["apps/mobile/src/i18n/features/supernova-mobile/en.json"],
        )
        self.assertEqual(mobile_plan["mode"], "targeted")
        self.assertEqual(mobile_plan["selectedFeatures"], ["supernova-mobile"])
        self.assertEqual(mobile_plan["fullFallbackReasons"], [])

        # Standalone command resolution falls back to direct vp / i18n-check when patcher/check.mjs is absent.
        with tempfile.TemporaryDirectory() as td:
            repo_no_patcher = pathlib.Path(td)
            v_cmd, v_lock = mipmap_dev._resolve_standalone_command(
                repo_no_patcher,
                {"kind": "vitest", "command": "node patcher/check.mjs vitest apps/web/src/a.test.ts"},
            )
            self.assertEqual(v_cmd, "vp test run apps/web/src/a.test.ts")
            self.assertTrue(v_lock)

            i_cmd, i_lock = mipmap_dev._resolve_standalone_command(
                repo_no_patcher,
                {"kind": "i18n", "command": "node patcher/check.mjs i18n"},
            )
            self.assertEqual(i_cmd, "node scripts/i18n-check.ts")
            self.assertFalse(i_lock)

            # When patcher/check.mjs is present, preserve its exact command (still no T3_PATCHER_ENV needed).
            (repo_no_patcher / "patcher").mkdir()
            (repo_no_patcher / "patcher" / "check.mjs").write_text("// stub\n", encoding="utf-8")
            v_cmd2, v_lock2 = mipmap_dev._resolve_standalone_command(
                repo_no_patcher,
                {"kind": "vitest", "command": "node patcher/check.mjs vitest apps/web/src/a.test.ts"},
            )
            self.assertEqual(v_cmd2, "node patcher/check.mjs vitest apps/web/src/a.test.ts")
            self.assertFalse(v_lock2)

    def test_generate_ownership_map_from_git_ref_without_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            patcher_git = _init_fixture_repo(
                tmp / "patcher-git",
                {
                    "patches/index.json": json.dumps({"patches": [{"id": "feat-one", "title": "One", "version": 1}]}),
                    "patches/feat-one/patch.json": json.dumps(
                        {
                            "title": "One",
                            "version": 1,
                            "checks": [{"name": "i18n", "run": '. "$T3_PATCHER_ENV" && node patcher/check.mjs i18n'}],
                            "journeys": [],
                        }
                    ),
                    "patches/feat-one/changes.patch": (
                        "diff --git a/src/one.ts b/src/one.ts\n"
                        "new file mode 100644\n"
                        "--- /dev/null\n"
                        "+++ b/src/one.ts\n"
                        "@@ -0,0 +1 @@\n"
                        "+export const one = 1;\n"
                    ),
                },
            )
            v1_sha = _git(patcher_git, "rev-parse", "HEAD").stdout.strip()
            # Advance HEAD to v2 in working tree, then read v1 via --patcher-ref without checkout.
            (patcher_git / "patches" / "feat-one" / "patch.json").write_text(
                json.dumps({"title": "One v2", "version": 2, "checks": [], "journeys": []}),
                encoding="utf-8",
            )
            _git(patcher_git, "add", ".")
            _git(patcher_git, "commit", "-q", "-m", "v2")

            built_v1 = gen_map.build_ownership_map(patcher_git, source_repo=None, patcher_ref=v1_sha)
            self.assertEqual(built_v1["features"]["feat-one"]["version"], 1)
            self.assertEqual(built_v1["features"]["feat-one"]["title"], "One")
            self.assertEqual(_git(patcher_git, "rev-parse", "HEAD").stdout.strip() != v1_sha, True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
