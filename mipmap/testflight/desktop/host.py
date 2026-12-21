"""Verify Ultra's desktop, then retain the separate non-MAS host."""
from __future__ import annotations

from dataclasses import replace
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys

from mipmap.delivery.channel import verify_channel
from mipmap.delivery.errors import CommandExecutionError
from mipmap.delivery.features_adapter import CommandSpec
from mipmap.delivery.integrity import sha256_file
from mipmap.delivery.pipeline import PipelineConfig, default_repo_check_commands, run_pipeline
from mipmap.testflight.release import redact_text

REPOSITORY = "https://github.com/mipmap-ai/t3code.git"
UPSTREAM = "https://github.com/pingdotgg/t3code.git"
DESKTOP_WORKFLOW = "7ab160cb-d06b-4220-bbfc-334c07361276"


def verify_base(repo: Path, commit: str, *, parents: tuple[str, ...] = ()) -> str:
    base = json.loads((repo / "mipmap/features.json").read_text())["bases"]["upstream"]
    tag = "v" + base["version"]
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag) or not re.fullmatch(r"[a-f0-9]{40}", base["commit"]):
        raise ValueError("Invalid Ultra upstream version or revision")

    def git(*args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=repo, text=True, timeout=300).strip()

    if git("rev-parse", "HEAD") != commit:
        raise ValueError("Unexpected checkout")
    ref = f"refs/tags/{tag}"
    refs = git("ls-remote", "--exit-code", UPSTREAM, ref, ref + "^{}")
    targets = {name: sha for sha, name in (row.split() for row in refs.splitlines())}
    if targets.get(ref + "^{}", targets.get(ref)) != base["commit"]:
        raise ValueError("Upstream tag differs from the Ultra feature manifest")
    # Cloud can start from a shallow checkout. Fetch ancestry, never change HEAD.
    if git("rev-parse", "--is-shallow-repository") == "true":
        # Apple's temporary PR merge does not exist on the remote.
        git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--deepen=512", REPOSITORY, *(parents or (commit,)))
    for parent in parents:
        git("merge-base", "--is-ancestor", parent, commit)
    git("merge-base", "--is-ancestor", base["commit"], commit)
    if not git("tag", "--list", tag):
        git("tag", tag, base["commit"])
    if git("rev-parse", ref + "^{commit}") != base["commit"]:
        raise ValueError("Checkout tag differs from upstream")
    return base["version"]


def check_channel(shadow: Path, commit: str, digest: str) -> None:
    channel = verify_channel(shadow_root=shadow)
    if not (
        channel["verified"] and channel["evidenceSummaryPassed"]
        and channel["repoHead"] == commit and channel["bundleSha256"] == digest
        and channel["artifactClass"] == "local-test-unsigned"
    ):
        raise ValueError("Host channel does not match the verified desktop")


def report_failed_command(shadow: Path) -> None:
    """Preserve test names and assertions before post-clone removes the private logs."""
    logs = (shadow / "work").glob("*/evidence/logs/**/*.log")
    failed = max(logs, key=lambda p: p.stat().st_mtime_ns, default=None)
    if failed is None:
        return
    text = re.sub(r"\x1b\[[0-9;]*m", "", failed.read_text(errors="replace"))
    text = redact_text(text, [os.environ.get("ULTRA_SIGNING_TEAM_ID", "")])
    text = re.sub(r"(?i)https?://\S+|bearer\s+\S+", "[redacted]", text)
    lines = text.splitlines()
    # Vitest prints its full failures after the browser console output. Budget
    # those blocks first so a noisy suite cannot hide the actual assertion.
    selected: set[int] = set()
    for marker in (
        re.compile(r"^\s*FAIL\s+.*(?:\||\.test\.|\.spec\.)"),
        re.compile(r"^\s*AssertionError:"),
        re.compile(r"^\s*(?:[×✗✕] |FAIL\b|TIMEOUT\b|\w*Error:)"),
    ):
        for i, line in enumerate(lines):
            if len(selected) >= 72:
                break
            if marker.search(line) and i not in selected:
                selected.update(range(i, min(i + 24, len(lines))))
        if selected:
            break
    selected.update(range(max(0, len(lines) - 12), len(lines)))
    print(f"Failed verification step: {failed.name}", file=sys.stderr)
    for i in sorted(selected):
        print(lines[i][:500], file=sys.stderr)


def install_chromium(repo: Path, shadow: Path) -> None:
    browsers = shadow / "cache/ms-playwright"
    subprocess.run(
        ["pnpm", "--dir", "apps/web", "exec", "playwright", "install", "chromium"],
        cwd=repo, env={**os.environ, "PLAYWRIGHT_BROWSERS_PATH": str(browsers)}, check=True,
    )


def desktop_checks(version: str, env) -> tuple[CommandSpec, ...]:
    # GitHub requires Ultra Verification on the proposed merge into ultra.
    # Keep manual archives and any other workflow on the full suite.
    protected_push = (
        env.get("CI_WORKFLOW_ID", "").lower() == DESKTOP_WORKFLOW
        and env.get("CI_START_CONDITION") == "push"
        and env.get("CI_BRANCH") == "ultra"
        and not env.get("CI_PULL_REQUEST_NUMBER")
    )
    checks = (CommandSpec(
        name="desktop-release-contracts",
        run=f"{shlex.quote(sys.executable)} -B -m unittest mipmap.testflight.desktop.host_test "
            "mipmap.testflight.packaging_test",
    ),)
    if protected_push:
        return checks
    return checks + tuple(
        replace(c, run="export CHECK_CHANGED_TIMEOUT=2700; " + c.run)
        for c in default_repo_check_commands(version)
    )


def build_verified_desktop(repo: Path, work: Path, commit: str) -> Path:
    version = verify_base(repo, commit)
    shadow = work / "local-channel"
    install_chromium(repo, shadow)
    tools = work / "tools/bin"
    cargo = shutil.which("cargo")
    if not cargo:
        raise ValueError("Missing Rust toolchain")
    checks = desktop_checks(version, os.environ)
    print(f"Verifying Ultra at {commit} with {', '.join(c.name for c in checks)} and all feature checks and journeys",
          flush=True)
    config = PipelineConfig(
        repo_root=repo, shadow_root=shadow, build_version=version,
        expected_head_commit=commit, public_connect="required",
        node_bin_dir=tools, pnpm_bin_dir=tools, cargo_bin_dir=Path(cargo).parent,
        # Single-worker mode gives the browser suite its own group in apps/web/vite.config.ts.
        verify_workers=1, check_timeout_seconds=3600,
        repo_check_commands=checks,
    )
    try:
        result = run_pipeline(config)
    except CommandExecutionError:
        report_failed_command(shadow)
        raise SystemExit("Desktop verification failed. See the step diagnostics above.") from None
    if not result.bundle_sha256 or result.repo_head != commit:
        raise ValueError("Missing verified desktop")
    check_channel(shadow, commit, result.bundle_sha256)
    output = work / "UltraHost.tar.gz"
    subprocess.run(
        ["/usr/bin/tar", "--no-xattrs", "-czf", output, "-C", shadow, "channel"],
        env={**os.environ, "COPYFILE_DISABLE": "1"}, check=True,
    )
    print(f"Verified Ultra host {commit} bundle {result.bundle_sha256} archive {sha256_file(output)}")
    return output
