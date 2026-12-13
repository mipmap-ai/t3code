#!/usr/bin/env python3
"""Exercise real selection timings and cache invalidation using isolated fixtures."""

from __future__ import annotations

import argparse
import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import time
from typing import Any

DEV_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_REPO_ROOT = DEV_DIR.parent.parent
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


mipmap_dev = _load_sibling("mipmap_dev")


def _git(cwd: pathlib.Path, *args: str) -> None:
    subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )


def _is_git_repo(path: pathlib.Path) -> bool:
    return path.is_dir() and (path / ".git").exists()


def run_selection_scenarios(repo_root: pathlib.Path | None = None) -> list[dict[str, Any]]:
    scenarios = [
        ("exclusive-work-timestamps", ["apps/web/src/components/chat/MessagesTimeline.logic.test.ts"]),
        ("exclusive-music-visualizer", ["apps/server/src/musicVisualizer/nowPlaying.test.ts"]),
        ("shared-owner-server-env", ["apps/server/src/environment/ServerEnvironment.ts"]),
        ("shared-owner-orchestrator", ["apps/server/src/orchestration-v2/Orchestrator.ts"]),
        ("transitive-picks-to-notif", ["apps/server/src/picks/PickRequests.ts"]),
        ("shared-infra-package-json", ["package.json"]),
        ("unknown-upstream-file", ["apps/web/src/unknownUpstream.ts"]),
    ]
    with tempfile.TemporaryDirectory() as td:
        tmp = pathlib.Path(td)
        if repo_root is not None and _is_git_repo(repo_root):
            target_repo = repo_root
        else:
            target_repo = tmp / "selection-fixture"
            target_repo.mkdir()
            _git(target_repo, "init", "-q", "-b", "main")
            _git(target_repo, "config", "user.email", "bench@mipmap.local")
            _git(target_repo, "config", "user.name", "Mipmap Bench")
            (target_repo / "package.json").write_text('{"name":"fixture"}\n', encoding="utf-8")
            _git(target_repo, "add", ".")
            _git(target_repo, "commit", "-q", "-m", "base")

        cache_dir = tmp / "cache"
        tools = mipmap_dev.collect_tool_fingerprint(target_repo)
        rows: list[dict[str, Any]] = []
        for label, files in scenarios:
            t0 = time.perf_counter()
            plan = mipmap_dev.plan_iteration(
                repo_root=target_repo,
                map_path=MAP_PATH,
                cache_dir=cache_dir,
                explicit_files=files,
                tool_fingerprint=tools,
            )
            wall_ms = round((time.perf_counter() - t0) * 1000.0, 3)
            rows.append(
                {
                    "scenario": label,
                    "files": files,
                    "mode": plan["mode"],
                    "authoritative": plan["authoritative"],
                    "cacheEligible": plan["cacheEligible"],
                    "features": len(plan["selectedFeatures"]),
                    "checks": len(plan["checks"]),
                    "batches": len(plan["executionBatches"]),
                    "dedupedSaved": plan["deduplication"]["dedupedSavedCount"],
                    "selectionMs": plan["timingMs"]["selection"],
                    "fingerprintMs": plan["timingMs"]["fingerprint"],
                    "wallMs": wall_ms,
                }
            )
        return rows


def run_cache_invalidation_timings() -> list[dict[str, Any]]:
    with tempfile.TemporaryDirectory() as td:
        tmp = pathlib.Path(td)
        repo = tmp / "fixture-repo"
        repo.mkdir()
        _git(repo, "init", "-q", "-b", "main")
        _git(repo, "config", "user.email", "bench@mipmap.local")
        _git(repo, "config", "user.name", "Mipmap Bench")
        for rel, content in {
            "package.json": '{"name":"bench","version":"1.0.0"}\n',
            "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
            "vite.config.ts": "export default {};\n",
            "src/a.ts": "export const a = 1;\n",
            "src/b.ts": "export const b = 2;\n",
        }.items():
            fp = repo / rel
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(content, encoding="utf-8")
        _git(repo, "add", ".")
        _git(repo, "commit", "-q", "-m", "base")

        map_path = tmp / "map.json"
        map_path.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "sharedInfraRules": {
                        "exactPaths": ["package.json", "pnpm-lock.yaml", "vite.config.ts"],
                        "prefixes": [],
                        "basenameGlobs": ["package.json", "vite.config.*"],
                    },
                    "features": {
                        "feat-a": {
                            "id": "feat-a",
                            "ownedPaths": ["src/a.ts"],
                            "dependsOn": [],
                            "checks": [
                                {
                                    "name": "a-check",
                                    "run": "python3 -c 'import time; time.sleep(0.05)'",
                                    "kind": "raw",
                                    "targets": ["python3 -c 'import time; time.sleep(0.05)'"],
                                    "command": "python3 -c 'import time; time.sleep(0.05)'",
                                }
                            ],
                        },
                        "feat-b": {
                            "id": "feat-b",
                            "ownedPaths": ["src/b.ts"],
                            "dependsOn": ["feat-a"],
                            "checks": [
                                {
                                    "name": "b-check",
                                    "run": "python3 -c 'import time; time.sleep(0.05)'",
                                    "kind": "raw",
                                    "targets": ["python3 -c 'import time; time.sleep(0.05)'"],
                                    "command": "python3 -c 'import time; time.sleep(0.05)'",
                                }
                            ],
                        },
                    },
                    "pathToOwners": {"src/a.ts": ["feat-a"], "src/b.ts": ["feat-b"]},
                }
            ),
            encoding="utf-8",
        )
        cache_dir = tmp / "cache"
        tools = {
            "platform": "darwin:arm64",
            "python": "python3:3.14.8",
            "node": "node:v26.13.1",
            "pnpm": "pnpm:12.26.0",
            "git": "git:2.47.0",
            "vp": "vp:1.0.0",
        }
        env = {"PATH": "/usr/bin:/bin", "CI": ""}

        (repo / "src/a.ts").write_text("export const a = 2;\n", encoding="utf-8")

        steps: list[dict[str, Any]] = []

        def record(label: str, res: dict[str, Any]) -> None:
            steps.append(
                {
                    "step": label,
                    "mode": res["mode"],
                    "ok": res["ok"],
                    "cached": res["executionSummary"]["cached"],
                    "executed": res["executionSummary"]["executed"],
                    "totalMs": res["timingMs"]["total"],
                    "executionMs": res["timingMs"]["execution"],
                    "digest": res["fullInputDigest"][:16],
                }
            )

        record("cold-run-targeted", mipmap_dev.run_iteration(repo, map_path, cache_dir, tool_fingerprint=tools, env=env))
        record("warm-run-identical", mipmap_dev.run_iteration(repo, map_path, cache_dir, tool_fingerprint=tools, env=env))

        # Invalidate via tool version change
        tools_bump = dict(tools, node="node:v26.14.0")
        record("invalidate-tool-version", mipmap_dev.run_iteration(repo, map_path, cache_dir, tool_fingerprint=tools_bump, env=env))

        # Invalidate via config change (vite.config.ts -> also triggers full)
        (repo / "vite.config.ts").write_text("export default { base: '/' };\n", encoding="utf-8")
        record("invalidate-config-edit", mipmap_dev.run_iteration(repo, map_path, cache_dir, tool_fingerprint=tools, env=env))

        # Revert config, restore warm hit for original inputs
        _git(repo, "checkout", "--", "vite.config.ts")
        record("warm-after-config-revert", mipmap_dev.run_iteration(repo, map_path, cache_dir, tool_fingerprint=tools, env=env))

        # Invalidate via source file content change
        (repo / "src/a.ts").write_text("export const a = 3;\n", encoding="utf-8")
        record("invalidate-source-edit", mipmap_dev.run_iteration(repo, map_path, cache_dir, tool_fingerprint=tools, env=env))

        return steps


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Exercise real selection timings and cache invalidation using isolated fixtures."
    )
    parser.add_argument(
        "--repo",
        type=pathlib.Path,
        default=DEFAULT_REPO_ROOT,
        help="Optional git repository root for selection scenarios (defaults to temp fixture if not a git repo).",
    )
    args = parser.parse_args(argv)
    report = {
        "selectionScenarios": run_selection_scenarios(args.repo),
        "cacheInvalidationTimings": run_cache_invalidation_timings(),
    }
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
