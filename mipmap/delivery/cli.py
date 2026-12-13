#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from mipmap.delivery.channel import (
    channel_status,
    rollback_channel,
    stage_and_promote,
    verify_channel,
)
from mipmap.delivery.constants import (
    DEFAULT_FEATURES_REL_PATH,
    DEFAULT_MAC_ARCH,
)
from mipmap.delivery.errors import DeliveryError, PolicyViolationError
from mipmap.delivery.features_adapter import load_feature_catalog
from mipmap.delivery.identity import validate_source_tree
from mipmap.delivery.pipeline import PipelineConfig, run_pipeline

_FORBIDDEN_CLI_FLAGS = frozenset({"--signed", "--notarize", "--publish", "--official-updater"})


def _reject_forbidden_flags(argv: Sequence[str]) -> None:
    subcommand = next((arg for arg in argv if not arg.startswith("-")), None)
    for arg in argv:
        flag = arg.split("=", 1)[0]
        if flag in _FORBIDDEN_CLI_FLAGS:
            raise PolicyViolationError(
                f"flag {flag!r} is forbidden in the isolated local shadow pipeline"
            )
        if flag == "--allow-dirty" and subcommand != "plan":
            raise PolicyViolationError(
                "--allow-dirty is only permitted for 'plan', never for 'run' or 'stage'"
            )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mipmap-delivery",
        description="Isolated local macOS shadow artifact pipeline for Mipmap Desktop.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_pipeline_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--repo-root", type=Path, required=True)
        p.add_argument("--shadow-root", type=Path, required=True)
        p.add_argument("--build-version", required=True)
        p.add_argument("--arch", default=DEFAULT_MAC_ARCH)
        p.add_argument("--features-file", default=DEFAULT_FEATURES_REL_PATH)
        p.add_argument("--cache-root", type=Path, default=None)
        p.add_argument("--expected-head", default=None)
        p.add_argument("--expected-feature-count", type=int, default=None)
        p.add_argument("--verify-workers", type=int, default=1)
        p.add_argument("--node-bin-dir", type=Path, default=None)
        p.add_argument("--pnpm-bin-dir", type=Path, default=None)
        p.add_argument("--cargo-bin-dir", type=Path, default=None)
        p.add_argument("--rustup-home", type=Path, default=None)

    p_plan = sub.add_parser("plan", help="Validate inputs and print isolated execution plan.")
    add_pipeline_args(p_plan)
    p_plan.add_argument("--allow-dirty", action="store_true")

    p_run = sub.add_parser("run", help="Run isolated build, checks, journeys, and optional staging.")
    add_pipeline_args(p_run)
    p_run.add_argument("--no-stage", action="store_true")
    p_run.add_argument("--release-id", default=None)

    p_stage = sub.add_parser("stage", help="Stage a verified pre-built .app and evidence bundle.")
    p_stage.add_argument("--repo-root", type=Path, required=True)
    p_stage.add_argument("--shadow-root", type=Path, required=True)
    p_stage.add_argument("--app", type=Path, required=True)
    p_stage.add_argument("--evidence-dir", type=Path, required=True)
    p_stage.add_argument("--features-file", default=DEFAULT_FEATURES_REL_PATH)
    p_stage.add_argument("--expected-head", default=None)
    p_stage.add_argument("--expected-version", default=None)
    p_stage.add_argument("--expected-feature-count", type=int, default=None)
    p_stage.add_argument("--release-id", default=None)

    p_rollback = sub.add_parser("rollback", help="Atomically roll back local shadow channel.")
    p_rollback.add_argument("--shadow-root", type=Path, required=True)
    p_rollback.add_argument("--release", default=None)

    p_verify = sub.add_parser("verify", help="Verify staged shadow channel integrity and identity.")
    p_verify.add_argument("--shadow-root", type=Path, required=True)
    p_verify.add_argument("--release", default=None)

    p_status = sub.add_parser("status", help="Show local shadow channel status.")
    p_status.add_argument("--shadow-root", type=Path, required=True)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    raw_args = list(sys.argv[1:] if argv is None else argv)
    try:
        _reject_forbidden_flags(raw_args)
        args = _build_parser().parse_args(raw_args)

        if args.command == "plan":
            result = run_pipeline(
                PipelineConfig(
                    repo_root=args.repo_root,
                    shadow_root=args.shadow_root,
                    build_version=args.build_version,
                    arch=args.arch,
                    features_rel_path=args.features_file,
                    cache_root=args.cache_root,
                    require_clean_tree=not args.allow_dirty,
                    expected_head_commit=args.expected_head,
                    expected_feature_count=args.expected_feature_count,
                    verify_workers=args.verify_workers,
                    node_bin_dir=args.node_bin_dir,
                    pnpm_bin_dir=args.pnpm_bin_dir,
                    cargo_bin_dir=args.cargo_bin_dir,
                    rustup_home=args.rustup_home,
                    dry_run=True,
                )
            )
            print(json.dumps(result.plan, indent=2, sort_keys=True))
            return 0

        if args.command == "run":
            result = run_pipeline(
                PipelineConfig(
                    repo_root=args.repo_root,
                    shadow_root=args.shadow_root,
                    build_version=args.build_version,
                    arch=args.arch,
                    features_rel_path=args.features_file,
                    cache_root=args.cache_root,
                    require_clean_tree=True,
                    expected_head_commit=args.expected_head,
                    expected_feature_count=args.expected_feature_count,
                    stage=not args.no_stage,
                    release_id=args.release_id,
                    verify_workers=args.verify_workers,
                    node_bin_dir=args.node_bin_dir,
                    pnpm_bin_dir=args.pnpm_bin_dir,
                    cargo_bin_dir=args.cargo_bin_dir,
                    rustup_home=args.rustup_home,
                    dry_run=False,
                )
            )
            output = {
                "runId": result.run_id,
                "repoHead": result.repo_head,
                "featuresDigest": result.features_digest,
                "featureCount": result.feature_count,
                "builtAppPath": str(result.built_app_path) if result.built_app_path else None,
                "bundleSha256": result.bundle_sha256,
                "evidenceDir": str(result.evidence_dir),
                "stagedReleaseId": result.staged_release.release_id if result.staged_release else None,
            }
            print(json.dumps(output, indent=2, sort_keys=True))
            return 0

        if args.command == "stage":
            tree = validate_source_tree(
                args.repo_root,
                require_clean=True,
                expected_head_commit=args.expected_head,
            )
            catalog = load_feature_catalog(
                tree.repo_root,
                features_rel_path=args.features_file,
                expected_feature_count=args.expected_feature_count,
            )
            staged = stage_and_promote(
                repo_root=tree.repo_root,
                shadow_root=args.shadow_root,
                app_path=args.app,
                evidence_dir=args.evidence_dir,
                catalog=catalog,
                repo_head=tree.head_commit,
                release_id=args.release_id,
                expected_version=args.expected_version,
            )
            print(
                json.dumps(
                    {
                        "releaseId": staged.release_id,
                        "bundleSha256": staged.bundle_sha256,
                        "artifactDir": str(staged.artifact_dir),
                        "appPath": str(staged.app_path),
                        "evidenceDir": str(staged.evidence_dir),
                        "statePath": str(staged.state_path),
                        "previousReleaseId": staged.previous_release_id,
                    },
                    indent=2,
                    sort_keys=True,
                )
            )
            return 0

        if args.command == "rollback":
            state = rollback_channel(shadow_root=args.shadow_root, target_release_id=args.release)
            print(json.dumps(state, indent=2, sort_keys=True))
            return 0

        if args.command == "verify":
            info = verify_channel(shadow_root=args.shadow_root, release_id=args.release)
            print(json.dumps(info, indent=2, sort_keys=True))
            return 0

        if args.command == "status":
            info = channel_status(shadow_root=args.shadow_root)
            print(json.dumps(info, indent=2, sort_keys=True))
            return 0

        raise PolicyViolationError(f"unknown command: {args.command!r}")
    except DeliveryError as exc:
        print(json.dumps({"error": type(exc).__name__, "message": str(exc)}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
