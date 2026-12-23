"""The upstream release this Ultra tree was last merged from."""

from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import NamedTuple

from .constants import COMMIT_SHA_RE
from .errors import DeliveryError, ManifestError

UPSTREAM = "https://github.com/pingdotgg/t3code.git"
UPSTREAM_RECORD_PATH = "mipmap/upstream.json"
FEATURES_PATH = "mipmap/features.json"
_STABLE_VERSION_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


class UpstreamBase(NamedTuple):
    version: str
    commit: str


class UpstreamTagError(ManifestError, ValueError):
    """Raised when a T3 release tag is not the commit Ultra recorded."""


Git = Callable[..., str]


def run_git(root: Path, *args: str) -> str:
    env = dict(
        PATH="/usr/bin:/bin",
        HOME=str(Path.home()),
        GIT_TERMINAL_PROMPT="0",
        GIT_CONFIG_GLOBAL="/dev/null",
        GIT_CONFIG_NOSYSTEM="1",
    )
    result = subprocess.run(
        ["/usr/bin/git", *args], cwd=root, env=env, capture_output=True, text=True, timeout=90
    )
    if result.returncode:
        raise DeliveryError(
            "Could not verify Ultra history. Check the source volume and GitHub connection."
        )
    return result.stdout.strip()


def check_published_tag(base: UpstreamBase, git: Git, upstream: str) -> None:
    ref = f"refs/tags/v{base.version}"
    rows = git("ls-remote", "--exit-code", upstream, ref, ref + "^{}").splitlines()
    targets = {name: sha for sha, name in (row.split() for row in rows)}
    if targets.get(ref + "^{}", targets.get(ref)) != base.commit:
        raise UpstreamTagError("Upstream tag differs from the Ultra upstream record")


def check_checkout(base: UpstreamBase, git: Git, head: str) -> bool:
    """Whether the checkout has the release's tag. A tag on another commit is refused."""
    git("merge-base", "--is-ancestor", base.commit, head)
    tag = f"v{base.version}"
    if not git("tag", "--list", tag):
        return False
    if git("rev-parse", f"refs/tags/{tag}^{{commit}}") != base.commit:
        raise UpstreamTagError("Checkout tag differs from the Ultra upstream record")
    return True


def verify_upstream_base(repo_root: Path, upstream: str = UPSTREAM) -> UpstreamBase:
    """The recorded release, once upstream and this checkout agree on its commit."""

    def git(*args: str) -> str:
        return run_git(repo_root, *args)

    base = read_upstream_base(repo_root)
    check_published_tag(base, git, upstream)
    check_checkout(base, git, "HEAD")
    return base


def parse_upstream_base(features_text: str, record_text: str | None) -> UpstreamBase:
    """Reads the pair from upstream.json, or from features.json in trees that predate it.

    features.json keeps the import's own base, which check_drift.py verifies as history.
    """
    source = UPSTREAM_RECORD_PATH if record_text is not None else FEATURES_PATH
    try:
        raw = (
            json.loads(record_text)
            if record_text is not None
            else json.loads(features_text)["bases"]["upstream"]
        )
        version, commit = raw["version"], raw["commit"]
    except (ValueError, KeyError, TypeError) as exc:
        raise ManifestError(f"invalid upstream base in {source}: {exc!r}") from exc
    if not isinstance(version, str) or not _STABLE_VERSION_RE.fullmatch(version):
        raise ManifestError(f"{source} upstream version is not a stable release: {version!r}")
    if not isinstance(commit, str) or not COMMIT_SHA_RE.fullmatch(commit):
        raise ManifestError(f"{source} upstream commit is not a full SHA: {commit!r}")
    return UpstreamBase(version, commit)


def read_upstream_base(repo_root: Path, features_path: str = FEATURES_PATH) -> UpstreamBase:
    try:
        record = repo_root / UPSTREAM_RECORD_PATH
        # A dangling link is a broken record, not a tree that predates it.
        record_text = record.read_text("utf-8") if record.is_symlink() or record.exists() else None
        features_text = (repo_root / features_path).read_text("utf-8") if record_text is None else ""
    except (OSError, UnicodeDecodeError) as exc:
        raise ManifestError(f"cannot read the upstream base in {repo_root}: {exc}") from exc
    return parse_upstream_base(features_text, record_text)
