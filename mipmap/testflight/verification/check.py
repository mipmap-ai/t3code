"""Verify the proposed Ultra merge in Xcode Cloud without building a release."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path

from mipmap.delivery.env import build_isolated_environment
from mipmap.delivery.errors import CommandExecutionError
from mipmap.delivery.features_adapter import CommandSpec, load_feature_catalog
from mipmap.delivery.identity import validate_source_tree
from mipmap.delivery.pipeline import _run_shell_command, default_repo_check_commands
from mipmap.testflight.desktop.host import install_chromium, report_failed_command, verify_base
from mipmap.testflight.mobile.prepare import check_clerk_pin


def verification_checks(version: str) -> tuple[CommandSpec, ...]:
    # Conversation routing spans three different directories. The patcher
    # only runs files the upstream comparison didn't already pass on this tree.
    routing = CommandSpec(
        name="bot-routing",
        run='. "$T3_PATCHER_ENV" && node patcher/check.mjs vitest '
            "apps/server/src/bots/BotAvatarService.test.ts "
            "apps/server/src/orchestration-v2/ThreadLaunchService.test.ts "
            "apps/server/src/scheduledTasks/UltraBots.test.ts",
    )
    return (*default_repo_check_commands(version), routing)


def expected_parents(env, head: str) -> tuple[str, ...]:
    commit = env["CI_COMMIT"].lower()
    if not env.get("CI_PULL_REQUEST_NUMBER"):
        if env.get("CI_START_CONDITION") in ("pr_open", "pr_update") or any(
            env.get(key) for key in ("CI_PULL_REQUEST_SOURCE_COMMIT", "CI_PULL_REQUEST_TARGET_COMMIT")
        ):
            raise ValueError("Missing pull request number for verification")
        if head != commit:
            raise ValueError("Unexpected manual checkout")
        return ()
    source = env["CI_PULL_REQUEST_SOURCE_COMMIT"].lower()
    target = env["CI_PULL_REQUEST_TARGET_COMMIT"].lower()
    if (
        env["CI_PULL_REQUEST_TARGET_REPO"] != "mipmap-ai/t3code"
        or env["CI_PULL_REQUEST_TARGET_BRANCH"] != "ultra"
        or commit not in (head, source)
        or not all(re.fullmatch(r"[0-9a-f]{40}", value) for value in (source, target))
    ):
        raise ValueError("Unexpected pull request checkout")
    return source, target


def check(work: Path) -> None:
    repo = Path.cwd()
    head = validate_source_tree(repo).head_commit
    parents = expected_parents(os.environ, head)
    version = verify_base(repo, head, parents=parents)
    check_clerk_pin(repo)
    print(f"Verifying {head} against v{version} with parents {parents}", flush=True)
    shadow = work / "checks"
    isolated = build_isolated_environment(
        repo_root=repo, shadow_root=shadow, version=version, run_id="verification",
        features_payload=load_feature_catalog(repo).to_patcher_payload(),
        node_bin_dir=work / "tools/bin", pnpm_bin_dir=work / "tools/bin", verify_workers=1,
    )
    install_chromium(repo, shadow)
    evidence = isolated.run_root / "evidence"
    for command in verification_checks(version):
        log = evidence / "logs/repo-checks" / f"{command.name}.log"
        try:
            _run_shell_command(
                repo_root=repo, command=command, env={**isolated.env, "CHECK_CHANGED_TIMEOUT": "2700"},
                log_path=log, evidence_dir=evidence, timeout_seconds=3600,
                # Xcode Cloud stops a build after 15 minutes without output.
                heartbeat_seconds=60,
            )
        except CommandExecutionError:
            report_failed_command(shadow)
            raise SystemExit("Ultra verification failed. See the diagnostics above.") from None
        print(f"Passed {command.name} for {head}", flush=True)
        for line in log.read_text(errors="replace").splitlines():
            if re.match(r"^\s*(?:PASS\s\s|Tests\s+\d+|Test Files\s+\d+)", line):
                print(line[:180])
    validate_source_tree(repo, expected_head_commit=head)
    receipt = Path(__file__).resolve().parent / ".work/verified"
    receipt.parent.mkdir(exist_ok=True)
    receipt.write_text(head + "\n")


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve(strict=True))
