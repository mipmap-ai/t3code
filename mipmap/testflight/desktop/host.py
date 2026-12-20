"""Run Ultra's full verification pipeline and retain the separate non-MAS host."""
from __future__ import annotations

from dataclasses import replace
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

from mipmap.delivery.channel import verify_channel
from mipmap.delivery.integrity import sha256_file
from mipmap.delivery.pipeline import PipelineConfig, default_repo_check_commands, run_pipeline

REPOSITORY = "https://github.com/mipmap-ai/t3code.git"
UPSTREAM = "https://github.com/pingdotgg/t3code.git"


def verify_base(repo: Path, commit: str) -> str:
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
        git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--deepen=512", REPOSITORY, commit)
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


def build_verified_desktop(repo: Path, work: Path, commit: str) -> Path:
    version = verify_base(repo, commit)
    shadow = work / "local-channel"
    browsers = shadow / "cache/ms-playwright"
    subprocess.run(
        ["pnpm", "--dir", "apps/web", "exec", "playwright", "install", "chromium"],
        cwd=repo, env={**os.environ, "PLAYWRIGHT_BROWSERS_PATH": str(browsers)}, check=True,
    )
    tools = work / "tools/bin"
    cargo = shutil.which("cargo")
    if not cargo:
        raise ValueError("Missing Rust toolchain")
    memory = int(subprocess.check_output(["/usr/sbin/sysctl", "-n", "hw.memsize"]))
    workers = min(3, max(1, memory // (6 * 1024**3)))
    print(f"Verifying Ultra at {commit} with {workers} workers", flush=True)
    checks = default_repo_check_commands(version)
    result = run_pipeline(PipelineConfig(
        repo_root=repo, shadow_root=shadow, build_version=version,
        expected_head_commit=commit, public_connect="required",
        node_bin_dir=tools, pnpm_bin_dir=tools, cargo_bin_dir=Path(cargo).parent,
        verify_workers=workers, check_timeout_seconds=3600,
        repo_check_commands=tuple(replace(c, run="export CHECK_CHANGED_TIMEOUT=2700; " + c.run) for c in checks),
    ))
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
