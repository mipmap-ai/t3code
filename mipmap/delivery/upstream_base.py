"""The upstream release this Ultra tree was last merged from."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import NamedTuple

from .constants import COMMIT_SHA_RE
from .errors import ManifestError

UPSTREAM_RECORD_PATH = "mipmap/upstream.json"
FEATURES_PATH = "mipmap/features.json"
_STABLE_VERSION_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


class UpstreamBase(NamedTuple):
    version: str
    commit: str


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
