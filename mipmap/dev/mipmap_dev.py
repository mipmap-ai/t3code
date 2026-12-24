#!/usr/bin/env python3
"""Phase 4 fast local iteration CLI for the downstream mipmap source fork.

Selects feature checks from tracked upstream-to-feature path ownership, includes
shared owners and transitive dependents, falls back to full on unknown/shared
infra/untracked/ambiguous changes, detects dirty state, deduplicates equivalent
checks, and reuses successful results only for identical full inputs (including
tools and config). Never modifies or bypasses release verification.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import pathlib
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, TypeVar

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

DEV_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_MAP_PATH = DEV_DIR / "ownership-map.json"
DEFAULT_REPO_ROOT = DEV_DIR.parent.parent
CACHE_SCHEMA_VERSION = 2

RELEVANT_ENV_VARS = (
    "PATH",
    "HOME",
    "CI",
    "NODE_ENV",
    "BSTACK_VERIFY_WORKERS",
    "VITEST_MAX_WORKERS",
    "TZ",
    "LANG",
    "LC_ALL",
)

ROOT_CONFIG_FILES = (
    ".pnpmfile.cjs",
    "knip.jsonc",
    "package.json",
    "patcher/check.mjs",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "scripts/check-changed-command.ts",
    "scripts/check-changed.ts",
    "scripts/i18n-check.ts",
    "t3.json",
    "third-party-licenses.config.json",
    "tsconfig.base.json",
    "tsconfig.effect.json",
    "vite.config.ts",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm/lock.yaml",
)

WORKSPACE_CONFIG_GLOBS = (
    "apps/*/package.json",
    "apps/*/tsconfig.json",
    "apps/*/vite.config.ts",
    "packages/*/package.json",
    "packages/*/tsconfig.json",
    "packages/*/vite.config.ts",
)

IGNORED_CHECK_INPUT_RE = re.compile(r"(^|/)\.(generated|astro)/|\.d\.ts$|(^|/)\.env[^/]*$")
SKIPPED_IGNORED_DIR_RE = re.compile(
    r"(^|/)(?:node_modules|release|release-mock)/|^apps/[^/]+/(?:dist|dist-electron)/|^native/[^/]+/build/"
)


@dataclass
class DirtyState:
    head: str
    branch: str
    is_dirty: bool
    staged: list[str] = field(default_factory=list)
    unstaged: list[str] = field(default_factory=list)
    untracked: list[str] = field(default_factory=list)
    unmerged: list[str] = field(default_factory=list)
    renamed: list[tuple[str, str]] = field(default_factory=list)
    submodules: list[str] = field(default_factory=list)
    ambiguous_reasons: list[str] = field(default_factory=list)
    raw_status_tokens: list[str] = field(default_factory=list)

    @property
    def all_tracked_dirty_paths(self) -> list[str]:
        paths = set(self.staged) | set(self.unstaged) | set(self.unmerged)
        for old_p, new_p in self.renamed:
            if old_p:
                paths.add(old_p)
            if new_p:
                paths.add(new_p)
        return sorted(paths)

    def to_dict(self) -> dict[str, Any]:
        return {
            "head": self.head,
            "branch": self.branch,
            "isDirty": self.is_dirty,
            "staged": self.staged,
            "unstaged": self.unstaged,
            "untracked": self.untracked,
            "unmerged": self.unmerged,
            "renamed": [{"from": a, "to": b} for a, b in self.renamed],
            "submodules": self.submodules,
            "ambiguousReasons": self.ambiguous_reasons,
        }


@dataclass
class CanonicalCheck:
    id: str
    kind: str
    target: str
    command: str
    requested_by: list[dict[str, str]] = field(default_factory=list)

    @property
    def deduped_count(self) -> int:
        return max(0, len(self.requested_by) - 1)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "target": self.target,
            "command": self.command,
            "requestedBy": self.requested_by,
            "dedupedCount": self.deduped_count,
        }


def _run_git(repo_root: pathlib.Path, args: list[str]) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["git", "-c", "core.quotePath=false", *args],
        cwd=str(repo_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )


def detect_dirty_state(repo_root: pathlib.Path) -> DirtyState:
    """Inspect git working tree and index using porcelain v2 -z."""
    res = _run_git(
        repo_root,
        ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
    )
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace").strip()
        return DirtyState(
            head="",
            branch="",
            is_dirty=True,
            ambiguous_reasons=[f"git-status-failed:{err or res.returncode}"],
        )

    raw = res.stdout.decode("utf-8", errors="surrogateescape")
    tokens = raw.split("\0")
    head = ""
    branch = ""
    staged: set[str] = set()
    unstaged: set[str] = set()
    untracked: set[str] = set()
    unmerged: set[str] = set()
    renamed: list[tuple[str, str]] = []
    submodules: set[str] = set()
    ambiguous: list[str] = []

    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        i += 1
        if not tok:
            continue
        if tok.startswith("# branch.oid "):
            head = tok[len("# branch.oid ") :].strip()
        elif tok.startswith("# branch.head "):
            branch = tok[len("# branch.head ") :].strip()
        elif tok.startswith("1 "):
            parts = tok.split(" ", 8)
            if len(parts) < 9:
                ambiguous.append(f"malformed-status-entry:{tok}")
                continue
            xy = parts[1]
            sub = parts[2]
            path = parts[8]
            if xy[0] != ".":
                staged.add(path)
            if xy[1] != ".":
                unstaged.add(path)
            if sub.startswith("S") and sub != "S...":
                submodules.add(path)
                ambiguous.append(f"dirty-submodule:{path}")
        elif tok.startswith("2 "):
            parts = tok.split(" ", 9)
            if len(parts) < 10 or i >= n:
                ambiguous.append(f"malformed-rename-entry:{tok}")
                continue
            xy = parts[1]
            sub = parts[2]
            new_path = parts[9]
            orig_path = tokens[i]
            i += 1
            renamed.append((orig_path, new_path))
            if xy[0] != ".":
                staged.add(new_path)
            if xy[1] != ".":
                unstaged.add(new_path)
            if sub.startswith("S") and sub != "S...":
                submodules.add(new_path)
                ambiguous.append(f"dirty-submodule:{new_path}")
        elif tok.startswith("u "):
            parts = tok.split(" ", 10)
            path = parts[10] if len(parts) >= 11 else tok
            unmerged.add(path)
            ambiguous.append(f"unmerged-conflict:{path}")
        elif tok.startswith("? "):
            path = tok[2:]
            untracked.add(path)
        elif tok.startswith("! "):
            continue

    if not head or head == "(initial)":
        ambiguous.append("unborn-head")

    is_dirty = bool(staged or unstaged or untracked or unmerged or renamed or submodules)
    return DirtyState(
        head=head,
        branch=branch,
        is_dirty=is_dirty,
        staged=sorted(staged),
        unstaged=sorted(unstaged),
        untracked=sorted(untracked),
        unmerged=sorted(unmerged),
        renamed=sorted(renamed),
        submodules=sorted(submodules),
        ambiguous_reasons=sorted(set(ambiguous)),
        raw_status_tokens=[t for t in tokens if t],
    )


def detect_committed_changes_since(
    repo_root: pathlib.Path, base_ref: str
) -> tuple[list[str], list[str]]:
    """Return (changed_paths, ambiguous_reasons) for git diff base_ref..HEAD."""
    verify = _run_git(repo_root, ["rev-parse", "--verify", f"{base_ref}^{{commit}}"])
    if verify.returncode != 0:
        return [], [f"invalid-base-ref:{base_ref}"]

    diff = _run_git(repo_root, ["diff", "--name-status", "-z", f"{base_ref}..HEAD"])
    if diff.returncode != 0:
        err = diff.stderr.decode("utf-8", errors="replace").strip()
        return [], [f"git-diff-failed:{err or diff.returncode}"]

    tokens = diff.stdout.decode("utf-8", errors="surrogateescape").split("\0")
    paths: set[str] = set()
    i = 0
    n = len(tokens)
    while i < n:
        status = tokens[i]
        i += 1
        if not status:
            continue
        code = status[0]
        if code in ("R", "C"):
            if i + 1 < n:
                paths.add(tokens[i])
                paths.add(tokens[i + 1])
                i += 2
        else:
            if i < n:
                paths.add(tokens[i])
                i += 1
    return sorted(paths), []


def load_ownership_map(map_path: pathlib.Path) -> dict[str, Any]:
    data = json.loads(map_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("schemaVersion") != 1:
        raise ValueError(f"Unsupported ownership map schema in {map_path}")
    if not isinstance(data.get("features"), dict) or not isinstance(data.get("pathToOwners"), dict):
        raise ValueError(f"Malformed ownership map in {map_path}")
    moved_path = map_path.parent.parent / "moved-tests.json"
    data["movedTests"] = json.loads(moved_path.read_text("utf-8")) if moved_path.exists() else {}
    return data


def _current_targets(target: str, moved: dict[str, list[str]], package_dir: str) -> list[str]:
    """Maps a test an imported check names to where upstream keeps it now."""
    successors = moved.get(package_dir + target)
    return [t.removeprefix(package_dir) for t in successors] if successors else [target]


def _normalize_rel_path(path: str) -> str:
    norm = path
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def is_shared_infra_path(path: str, rules: dict[str, Any]) -> bool:
    norm = _normalize_rel_path(path)
    if norm in rules.get("exactPaths", []):
        return True
    for prefix in rules.get("prefixes", []):
        if norm.startswith(prefix):
            return True
    basename = pathlib.PurePosixPath(norm).name
    for pattern in rules.get("basenameGlobs", []):
        if fnmatch.fnmatch(basename, pattern):
            return True
    return False


def expand_transitive_dependents(
    features: dict[str, dict[str, Any]],
    seed_features: set[str],
) -> tuple[list[str], list[str]]:
    """Return (direct_sorted, transitive_dependents_sorted) via cycle-safe BFS."""
    reverse_graph: dict[str, set[str]] = {fid: set() for fid in features}
    for fid, fdata in features.items():
        for dep in fdata.get("dependsOn", []):
            if dep in reverse_graph and dep != fid:
                reverse_graph[dep].add(fid)

    visited = set(seed_features)
    queue: deque[str] = deque(sorted(seed_features))
    transitive: set[str] = set()

    while queue:
        curr = queue.popleft()
        for dependent in sorted(reverse_graph.get(curr, ())):
            if dependent not in visited:
                visited.add(dependent)
                transitive.add(dependent)
                queue.append(dependent)

    return sorted(seed_features), sorted(transitive)


def deduplicate_checks(
    features: dict[str, dict[str, Any]],
    selected_feature_ids: list[str],
    moved_tests: dict[str, list[str]] | None = None,
) -> tuple[list[CanonicalCheck], dict[str, int]]:
    """Normalize and deduplicate equivalent checks across selected features."""
    by_id: dict[str, CanonicalCheck] = {}
    order: list[str] = []
    raw_check_count = 0
    raw_unit_count = 0

    for fid in selected_feature_ids:
        fdata = features[fid]
        for chk in fdata.get("checks", []):
            raw_check_count += 1
            kind = chk.get("kind", "raw")
            targets = [
                moved
                for target in chk.get("targets", [])
                for moved in _current_targets(
                    target, moved_tests or {}, "apps/mobile/" if kind == "mobile-vitest" else ""
                )
            ]
            cmd = chk.get("command", chk.get("run", ""))
            chk_name = chk.get("name", kind)

            if kind == "i18n":
                units = [("i18n", "i18n", "i18n", "node patcher/check.mjs i18n")]
            elif kind == "vitest":
                units = [
                    (f"vitest:{t}", "vitest", t, f"node patcher/check.mjs vitest {shlex.quote(t)}")
                    for t in targets
                ]
            elif kind == "mobile-vitest":
                units = [
                    (
                        f"mobile-vitest:{t}",
                        "mobile-vitest",
                        t,
                        f"pnpm --dir apps/mobile exec vp test run {shlex.quote(t)}",
                    )
                    for t in targets
                ]
            else:
                digest = hashlib.sha256(cmd.encode("utf-8")).hexdigest()[:12]
                units = [(f"raw:{digest}", "raw", cmd, cmd)]

            for uid, ukind, utarget, ucmd in units:
                raw_unit_count += 1
                if uid not in by_id:
                    by_id[uid] = CanonicalCheck(
                        id=uid,
                        kind=ukind,
                        target=utarget,
                        command=ucmd,
                        requested_by=[],
                    )
                    order.append(uid)
                by_id[uid].requested_by.append({"feature": fid, "checkName": chk_name})

    checks = [by_id[uid] for uid in order]
    stats = {
        "rawCheckCount": raw_check_count,
        "rawUnitCount": raw_unit_count,
        "dedupedUnitCount": len(checks),
        "dedupedSavedCount": raw_unit_count - len(checks),
    }
    return checks, stats


BATCHABLE_KINDS: dict[str, str] = {
    "vitest": "node patcher/check.mjs vitest",
    "mobile-vitest": "pnpm --dir apps/mobile exec vp test run",
}
MAX_BATCH_COMMAND_CHARS = 16384


def _is_batchable_target(target: str) -> bool:
    if not target or target.startswith("-"):
        return False
    return not any(tok in target for tok in ("&&", "||", ";", "|", ">", "<", "`", "$", "\n"))


def plan_execution_batches(
    checks: list[dict[str, Any]],
    max_cmd_chars: int = MAX_BATCH_COMMAND_CHARS,
) -> list[dict[str, Any]]:
    """Group compatible Vitest/mobile-Vitest checks into batched invocations while preserving semantics."""
    # Group batchable checks by kind in order of first appearance; keep non-batchable checks in place.
    grouped_by_kind: dict[str, list[dict[str, Any]]] = {}
    ordered_slots: list[tuple[str, Any]] = []

    for chk in checks:
        kind = chk.get("kind", "raw")
        target = chk.get("target", "")
        if kind in BATCHABLE_KINDS and isinstance(target, str) and _is_batchable_target(target):
            if kind not in grouped_by_kind:
                grouped_by_kind[kind] = []
                ordered_slots.append(("kind", kind))
            grouped_by_kind[kind].append(chk)
        else:
            ordered_slots.append(("single", chk))

    batches: list[dict[str, Any]] = []
    batch_index = 0
    for slot_type, payload in ordered_slots:
        if slot_type == "single":
            chk = payload
            batch_index += 1
            batches.append(
                {
                    "batchId": f"batch:{batch_index}:{chk['kind']}",
                    "kind": chk["kind"],
                    "targets": [chk["target"]],
                    "checkIds": [chk["id"]],
                    "command": chk["command"],
                }
            )
            continue

        kind = payload
        prefix = BATCHABLE_KINDS[kind]
        current_checks: list[dict[str, Any]] = []
        current_len = len(prefix)

        def flush() -> None:
            nonlocal batch_index, current_checks, current_len
            if not current_checks:
                return
            batch_index += 1
            targets = [c["target"] for c in current_checks]
            cmd = f"{prefix} {' '.join(shlex.quote(t) for t in targets)}"
            batches.append(
                {
                    "batchId": f"batch:{batch_index}:{kind}",
                    "kind": kind,
                    "targets": targets,
                    "checkIds": [c["id"] for c in current_checks],
                    "command": cmd,
                }
            )
            current_checks = []
            current_len = len(prefix)

        for chk in grouped_by_kind[kind]:
            quoted_len = len(shlex.quote(chk["target"])) + 1
            if current_checks and current_len + quoted_len > max_cmd_chars:
                flush()
            current_checks.append(chk)
            current_len += quoted_len
        flush()

    return batches


def select_checks(
    ownership_map: dict[str, Any],
    changed_tracked_paths: list[str],
    untracked_paths: list[str] | None = None,
    ambiguous_reasons: list[str] | None = None,
    force_full: bool = False,
) -> dict[str, Any]:
    """Select checks by feature ownership, shared owners, transitive dependents, or full fallback."""
    t0 = time.perf_counter()
    features = ownership_map["features"]
    path_to_owners = ownership_map["pathToOwners"]
    infra_rules = ownership_map.get("sharedInfraRules", {})

    untracked_paths = sorted(set(untracked_paths or []))
    ambiguous_reasons = sorted(set(ambiguous_reasons or []))
    tracked = sorted(set(_normalize_rel_path(p) for p in changed_tracked_paths if p))

    full_reasons: list[str] = []
    if force_full:
        full_reasons.append("explicit-full")
    for reason in ambiguous_reasons:
        full_reasons.append(f"ambiguous:{reason}")
    for path in untracked_paths:
        full_reasons.append(f"untracked:{path}")

    direct_owners: set[str] = set()
    shared_owner_paths: dict[str, list[str]] = {}
    matched_paths: dict[str, list[str]] = {}
    unknown_paths: list[str] = []
    shared_infra_paths: list[str] = []

    for path in tracked:
        if is_shared_infra_path(path, infra_rules):
            shared_infra_paths.append(path)
            full_reasons.append(f"shared-infra:{path}")
            continue
        owners = path_to_owners.get(path)
        if not owners:
            unknown_paths.append(path)
            full_reasons.append(f"unknown-path:{path}")
            continue
        matched_paths[path] = list(owners)
        direct_owners.update(owners)
        if len(owners) > 1:
            shared_owner_paths[path] = list(owners)

    if full_reasons:
        mode = "full"
        selected_features = sorted(features.keys())
        direct_list = sorted(direct_owners)
        transitive_list = sorted(set(selected_features) - set(direct_list))
    elif not tracked:
        mode = "clean"
        selected_features = []
        direct_list = []
        transitive_list = []
    else:
        direct_list, transitive_list = expand_transitive_dependents(features, direct_owners)
        selected_features = sorted(set(direct_list) | set(transitive_list))
        mode = "targeted"

    checks, dedup_stats = deduplicate_checks(
        features, selected_features, ownership_map.get("movedTests")
    )
    selection_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    return {
        "mode": mode,
        "fullFallbackReasons": full_reasons,
        "changedTrackedPaths": tracked,
        "untrackedPaths": untracked_paths,
        "sharedInfraPaths": shared_infra_paths,
        "unknownPaths": unknown_paths,
        "sharedOwnerPaths": shared_owner_paths,
        "matchedPaths": matched_paths,
        "directOwners": direct_list,
        "transitiveDependents": transitive_list,
        "selectedFeatures": selected_features,
        "checks": [c.to_dict() for c in checks],
        "deduplication": dedup_stats,
        "releaseVerificationNote": "Fast local check selection only; release journeys and full release verification are unchanged.",
        "timingMs": {"selection": selection_ms},
    }


def _probe_tool_version(binary: str | None, args: list[str]) -> str:
    if not binary:
        return "missing"
    try:
        res = subprocess.run(
            [binary, *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            check=False,
        )
        out = (res.stdout or res.stderr).decode("utf-8", errors="replace").strip()
        first_line = out.splitlines()[0] if out else f"rc={res.returncode}"
        return f"{binary}:{first_line}"
    except Exception as exc:  # pragma: no cover - defensive
        return f"{binary}:error:{type(exc).__name__}"


def collect_tool_fingerprint(repo_root: pathlib.Path) -> dict[str, str]:
    """Collect tool binary and version identifiers that affect check behavior."""
    local_vp = repo_root / "node_modules" / ".bin" / "vp"
    vp_bin = str(local_vp.resolve()) if local_vp.exists() else shutil.which("vp")
    return {
        "platform": f"{sys.platform}:{platform.machine()}",
        "python": f"{sys.executable}:{sys.version.splitlines()[0]}",
        "node": _probe_tool_version(shutil.which("node"), ["--version"]),
        "pnpm": _probe_tool_version(shutil.which("pnpm"), ["--version"]),
        "git": _probe_tool_version(shutil.which("git"), ["--version"]),
        "vp": _probe_tool_version(vp_bin, ["--version"]),
    }


def _hash_path_into(hasher: "hashlib._Hash", label: str, full_path: pathlib.Path) -> None:
    hasher.update(f"\0entry:{label}\0".encode("utf-8"))
    try:
        st = os.lstat(full_path)
    except OSError:
        hasher.update(b"missing\0")
        return

    if os.path.islink(full_path):
        hasher.update(b"symlink\0")
        hasher.update(os.readlink(full_path).encode("utf-8", errors="surrogateescape"))
    elif pathlib.Path(full_path).is_file():
        hasher.update(f"file:{st.st_mode & 0o777:o}\0".encode("utf-8"))
        with full_path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                hasher.update(chunk)
    else:
        hasher.update(f"other:{st.st_mode}\0".encode("utf-8"))


def _list_ignored_check_inputs(repo_root: pathlib.Path) -> list[str]:
    """List ignored files relevant to checks, walking folded ignored directories efficiently."""
    res = _run_git(
        repo_root,
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    )
    if res.returncode != 0:
        return []
    entries = [
        e for e in res.stdout.decode("utf-8", errors="surrogateescape").split("\0") if e
    ]
    out: set[str] = set()
    for entry in sorted(set(entries)):
        if SKIPPED_IGNORED_DIR_RE.search(entry):
            continue
        if not entry.endswith("/"):
            if IGNORED_CHECK_INPUT_RE.search(entry):
                out.add(entry)
            continue
        dir_path = repo_root / entry.rstrip("/")
        if not dir_path.is_dir() or dir_path.is_symlink():
            continue
        for dirpath, dirnames, filenames in os.walk(dir_path, topdown=True, followlinks=False):
            rel_dir = pathlib.Path(dirpath).relative_to(repo_root).as_posix()
            kept_dirs: list[str] = []
            for d in dirnames:
                if d == ".git":
                    continue
                sub_rel = f"{rel_dir}/{d}/" if rel_dir != "." else f"{d}/"
                if SKIPPED_IGNORED_DIR_RE.search(sub_rel):
                    continue
                kept_dirs.append(d)
            dirnames[:] = kept_dirs
            for fname in filenames:
                rel_file = f"{rel_dir}/{fname}" if rel_dir != "." else fname
                if not SKIPPED_IGNORED_DIR_RE.search(rel_file) and IGNORED_CHECK_INPUT_RE.search(
                    rel_file
                ):
                    out.add(rel_file)
    return sorted(out)


def compute_full_input_digest(
    repo_root: pathlib.Path,
    dirty_state: DirtyState,
    map_path: pathlib.Path,
    tool_fingerprint: dict[str, str] | None = None,
    env: dict[str, str] | None = None,
) -> tuple[str, dict[str, Any]]:
    """Compute a strict SHA-256 digest of ALL inputs (repo, dirty files, configs, tools, env)."""
    t0 = time.perf_counter()
    env_map = dict(os.environ) if env is None else dict(env)
    tools = tool_fingerprint if tool_fingerprint is not None else collect_tool_fingerprint(repo_root)

    h = hashlib.sha256()
    h.update(f"mipmap-dev-cache-v{CACHE_SCHEMA_VERSION}\0".encode("utf-8"))
    h.update(f"head:{dirty_state.head}\0".encode("utf-8"))

    # Tools
    for k in sorted(tools):
        h.update(f"tool:{k}={tools[k]}\0".encode("utf-8"))

    # Relevant env vars
    for k in RELEVANT_ENV_VARS:
        h.update(f"env:{k}={env_map.get(k, '')}\0".encode("utf-8"))
    patcher_env_path = env_map.get("T3_PATCHER_ENV", "").strip()
    h.update(f"env:T3_PATCHER_ENV={patcher_env_path}\0".encode("utf-8"))
    if patcher_env_path:
        _hash_path_into(h, "T3_PATCHER_ENV_FILE", pathlib.Path(patcher_env_path))

    # Full git status tokens (distinguishes staged vs unstaged vs untracked vs deleted)
    for tok in dirty_state.raw_status_tokens:
        h.update(f"status:{tok}\0".encode("utf-8", errors="surrogateescape"))

    # Own map & tool script
    _hash_path_into(h, "mipmap-dev:ownership-map", map_path)
    _hash_path_into(h, "mipmap-dev:self", pathlib.Path(__file__).resolve())

    # Repo config files + dirty/untracked files + ignored check inputs
    repo_files: set[str] = set(ROOT_CONFIG_FILES)
    repo_files.update(dirty_state.all_tracked_dirty_paths)
    repo_files.update(dirty_state.untracked)
    repo_files.update(_list_ignored_check_inputs(repo_root))

    for pattern in WORKSPACE_CONFIG_GLOBS:
        for match in repo_root.glob(pattern):
            try:
                repo_files.add(match.relative_to(repo_root).as_posix())
            except ValueError:
                pass

    for rel in sorted(repo_files):
        _hash_path_into(h, f"repo:{rel}", repo_root / rel)

    digest = h.hexdigest()
    fp_ms = round((time.perf_counter() - t0) * 1000.0, 3)
    return digest, {"tools": tools, "hashedRepoFilesCount": len(repo_files), "fingerprintMs": fp_ms}


def check_cache_key(full_input_digest: str, check: dict[str, Any]) -> str:
    payload = f"{CACHE_SCHEMA_VERSION}\0{full_input_digest}\0{check['id']}\0{check['kind']}\0{check['command']}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class ResultCache:
    """Content-addressed local cache that reuses only verified passing results."""

    def __init__(self, cache_dir: pathlib.Path) -> None:
        self.cache_dir = cache_dir

    def _entry_path(self, key: str) -> pathlib.Path:
        return self.cache_dir / "results" / f"{key}.json"

    def lookup(self, full_input_digest: str, check: dict[str, Any]) -> dict[str, Any] | None:
        key = check_cache_key(full_input_digest, check)
        path = self._entry_path(key)
        if not path.is_file():
            return None
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return None
        if not isinstance(record, dict):
            return None
        if (
            record.get("schemaVersion") != CACHE_SCHEMA_VERSION
            or record.get("status") != "passed"
            or record.get("exitCode") != 0
            or record.get("cacheKey") != key
            or record.get("fullInputDigest") != full_input_digest
            or record.get("checkId") != check["id"]
            or record.get("command") != check["command"]
        ):
            return None
        return record

    def store_pass(
        self,
        full_input_digest: str,
        check: dict[str, Any],
        duration_ms: float,
    ) -> dict[str, Any]:
        key = check_cache_key(full_input_digest, check)
        record = {
            "schemaVersion": CACHE_SCHEMA_VERSION,
            "cacheKey": key,
            "fullInputDigest": full_input_digest,
            "checkId": check["id"],
            "kind": check["kind"],
            "command": check["command"],
            "status": "passed",
            "exitCode": 0,
            "durationMs": round(duration_ms, 3),
            "recordedAtEpoch": round(time.time(), 3),
        }
        path = self._entry_path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".json.tmp.{os.getpid()}")
        tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
        return record

    def clear(self) -> int:
        results_dir = self.cache_dir / "results"
        if not results_dir.is_dir():
            return 0
        count = 0
        for item in results_dir.glob("*.json"):
            item.unlink(missing_ok=True)
            count += 1
        return count

    def status(self) -> dict[str, Any]:
        results_dir = self.cache_dir / "results"
        entries = list(results_dir.glob("*.json")) if results_dir.is_dir() else []
        total_bytes = sum(p.stat().st_size for p in entries if p.is_file())
        return {
            "cacheDir": str(self.cache_dir),
            "entryCount": len(entries),
            "totalBytes": total_bytes,
        }


_T = TypeVar("_T")


def _vitest_lock_path(repo_root: pathlib.Path) -> pathlib.Path:
    """Share patcher/check.mjs's Vitest flock when node_modules exists, else use a temp lock."""
    if (repo_root / "node_modules").is_dir():
        return repo_root / "node_modules" / ".cache" / "patcher-vitest.lock"
    repo_hash = hashlib.sha256(str(repo_root.resolve()).encode("utf-8")).hexdigest()[:16]
    return pathlib.Path(tempfile.gettempdir()) / f"mipmap-dev-vitest-{repo_hash}.lock"


def _run_with_vitest_lock(repo_root: pathlib.Path, fn: Callable[[], _T]) -> _T:
    if fcntl is None:
        return fn()
    lock_path = _vitest_lock_path(repo_root)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return fn()
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _resolve_standalone_command(repo_root: pathlib.Path, check: dict[str, Any]) -> tuple[str, bool]:
    """Return (command, needs_vitest_lock) so checks work standalone even without patcher/check.mjs."""
    cmd = check["command"]
    kind = check.get("kind")
    has_patcher_check = (repo_root / "patcher" / "check.mjs").is_file()

    if not has_patcher_check:
        if cmd == "node patcher/check.mjs i18n" or kind == "i18n":
            return "node scripts/i18n-check.ts", False
        if cmd.startswith("node patcher/check.mjs vitest "):
            rest = cmd[len("node patcher/check.mjs vitest ") :].strip()
            if rest:
                return f"vp test run {rest}", True

    return cmd, kind == "mobile-vitest"


def default_command_runner(
    repo_root: pathlib.Path,
    check: dict[str, Any],
    env: dict[str, str],
) -> tuple[int, str, str]:
    """Execute a check command in the downstream repo without stack replay or external patcher."""
    run_env = dict(env)
    bin_dir = str(repo_root / "node_modules" / ".bin")
    run_env["PATH"] = f"{bin_dir}:{run_env.get('PATH', '')}" if run_env.get("PATH") else bin_dir

    if check.get("kind") == "mobile-vitest":
        # Vitest passes while any one of its paths matches.
        missing = [t for t in check.get("targets", []) if not (repo_root / "apps/mobile" / t).exists()]
        if missing:
            return 1, "", f"Missing mobile tests: {', '.join(missing)}\n"

    cmd, needs_lock = _resolve_standalone_command(repo_root, check)
    patcher_env = run_env.get("T3_PATCHER_ENV", "").strip()
    if patcher_env and pathlib.Path(patcher_env).is_file():
        shell_cmd = f'. {shlex.quote(patcher_env)} && {cmd}'
    else:
        shell_cmd = cmd

    def _exec() -> subprocess.CompletedProcess[bytes]:
        return subprocess.run(
            ["/bin/sh", "-c", shell_cmd],
            cwd=str(repo_root),
            env=run_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )

    # node patcher/check.mjs vitest already acquires patcher-vitest.lock internally;
    # mobile-vitest and standalone vp fallback run vp directly, so serialize on the same lock.
    if needs_lock:
        res = _run_with_vitest_lock(repo_root, _exec)
    else:
        res = _exec()
    return (
        res.returncode,
        res.stdout.decode("utf-8", errors="replace"),
        res.stderr.decode("utf-8", errors="replace"),
    )


def plan_iteration(
    repo_root: pathlib.Path,
    map_path: pathlib.Path = DEFAULT_MAP_PATH,
    cache_dir: pathlib.Path | None = None,
    base_ref: str | None = None,
    explicit_files: list[str] | None = None,
    force_full: bool = False,
    tool_fingerprint: dict[str, str] | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Build a complete selection + cache plan without executing checks."""
    ownership_map = load_ownership_map(map_path)
    dirty_state = detect_dirty_state(repo_root)

    ambiguous = list(dirty_state.ambiguous_reasons)
    is_preview = explicit_files is not None
    if explicit_files is not None:
        tracked_changes = list(explicit_files)
        untracked_changes: list[str] = []
    else:
        tracked_changes = list(dirty_state.all_tracked_dirty_paths)
        untracked_changes = list(dirty_state.untracked)
        if base_ref:
            committed, base_amb = detect_committed_changes_since(repo_root, base_ref)
            tracked_changes.extend(committed)
            ambiguous.extend(base_amb)

    plan = select_checks(
        ownership_map=ownership_map,
        changed_tracked_paths=tracked_changes,
        untracked_paths=untracked_changes,
        ambiguous_reasons=ambiguous,
        force_full=force_full,
    )

    full_digest, fp_meta = compute_full_input_digest(
        repo_root=repo_root,
        dirty_state=dirty_state,
        map_path=map_path,
        tool_fingerprint=tool_fingerprint,
        env=env,
    )

    resolved_cache_dir = cache_dir or (repo_root / "node_modules" / ".cache" / "mipmap-dev")
    cache = ResultCache(resolved_cache_dir)
    # Explicit --files is a non-authoritative preview; disable caching so partial scopes never pollute or falsely hit cache.
    can_cache = (not is_preview) and (not dirty_state.ambiguous_reasons)
    cache_hits = 0
    for chk in plan["checks"]:
        hit = cache.lookup(full_digest, chk) if can_cache else None
        chk["cacheStatus"] = "hit" if hit is not None else "miss"
        if hit is not None:
            cache_hits += 1

    plan["authoritative"] = not is_preview
    plan["previewOnly"] = is_preview
    plan["nonAuthoritativeReason"] = "explicit-files-preview" if is_preview else None
    plan["executionBatches"] = plan_execution_batches(plan["checks"])
    plan["repoRoot"] = str(repo_root)
    plan["mapPath"] = str(map_path)
    plan["cacheDir"] = str(resolved_cache_dir)
    plan["cacheEligible"] = can_cache
    plan["dirtyState"] = dirty_state.to_dict()
    plan["fullInputDigest"] = full_digest
    plan["fingerprint"] = fp_meta
    plan["cacheSummary"] = {
        "hits": cache_hits,
        "misses": len(plan["checks"]) - cache_hits,
    }
    plan["timingMs"]["fingerprint"] = fp_meta["fingerprintMs"]
    return plan


def run_iteration(
    repo_root: pathlib.Path,
    map_path: pathlib.Path = DEFAULT_MAP_PATH,
    cache_dir: pathlib.Path | None = None,
    base_ref: str | None = None,
    explicit_files: list[str] | None = None,
    force_full: bool = False,
    no_cache: bool = False,
    fail_fast: bool = False,
    tool_fingerprint: dict[str, str] | None = None,
    env: dict[str, str] | None = None,
    command_runner: Callable[
        [pathlib.Path, dict[str, Any], dict[str, str]], tuple[int, str, str]
    ] = default_command_runner,
) -> dict[str, Any]:
    """Plan and execute checks, reusing cached passes only for identical full inputs."""
    t_total = time.perf_counter()
    env_map = dict(os.environ) if env is None else dict(env)
    plan = plan_iteration(
        repo_root=repo_root,
        map_path=map_path,
        cache_dir=cache_dir,
        base_ref=base_ref,
        explicit_files=explicit_files,
        force_full=force_full,
        tool_fingerprint=tool_fingerprint,
        env=env_map,
    )

    cache = ResultCache(pathlib.Path(plan["cacheDir"]))
    full_digest = plan["fullInputDigest"]
    can_cache = bool(plan.get("cacheEligible", False))
    probed_tools = plan["fingerprint"]["tools"]
    results: list[dict[str, Any]] = []
    executed_batches: list[dict[str, Any]] = []
    t_exec = time.perf_counter()
    overall_ok = True
    executed_count = 0
    cached_count = 0
    failed_count = 0
    invocation_count = 0

    checks_by_id = {chk["id"]: chk for chk in plan["checks"]}
    pending_checks: list[dict[str, Any]] = []

    for chk in plan["checks"]:
        if not no_cache and can_cache and chk["cacheStatus"] == "hit":
            cached_count += 1
            results.append(
                {
                    "id": chk["id"],
                    "kind": chk["kind"],
                    "command": chk["command"],
                    "status": "cached",
                    "exitCode": 0,
                    "durationMs": 0.0,
                }
            )
        else:
            pending_checks.append(chk)

    runtime_batches = plan_execution_batches(pending_checks)
    for batch in runtime_batches:
        batch_checks = [checks_by_id[cid] for cid in batch["checkIds"]]
        invocation_count += 1
        executed_count += len(batch_checks)
        batch_check = {
            "id": batch["batchId"] if len(batch_checks) > 1 else batch_checks[0]["id"],
            "kind": batch["kind"],
            "target": batch["targets"][0] if len(batch["targets"]) == 1 else batch["targets"],
            "targets": batch["targets"],
            "checkIds": batch["checkIds"],
            "command": batch["command"],
        }
        t0 = time.perf_counter()
        rc, stdout, stderr = command_runner(repo_root, batch_check, env_map)
        dur_ms = round((time.perf_counter() - t0) * 1000.0, 3)

        if rc == 0:
            # Re-verify full input digest after execution before caching
            stored = False
            if can_cache:
                post_dirty = detect_dirty_state(repo_root)
                post_digest, _ = compute_full_input_digest(
                    repo_root=repo_root,
                    dirty_state=post_dirty,
                    map_path=map_path,
                    tool_fingerprint=probed_tools,
                    env=env_map,
                )
                if not post_dirty.ambiguous_reasons and post_digest == full_digest:
                    for chk in batch_checks:
                        cache.store_pass(full_digest, chk, dur_ms)
                    stored = True
            executed_batches.append(
                {
                    "batchId": batch["batchId"],
                    "kind": batch["kind"],
                    "checkCount": len(batch_checks),
                    "command": batch["command"],
                    "status": "passed",
                    "exitCode": 0,
                    "durationMs": dur_ms,
                    "cachedOnPass": stored,
                }
            )
            for chk in batch_checks:
                results.append(
                    {
                        "id": chk["id"],
                        "kind": chk["kind"],
                        "command": chk["command"],
                        "batchId": batch["batchId"],
                        "status": "passed",
                        "exitCode": 0,
                        "durationMs": dur_ms,
                        "cachedOnPass": stored,
                    }
                )
        else:
            overall_ok = False
            failed_count += len(batch_checks)
            executed_batches.append(
                {
                    "batchId": batch["batchId"],
                    "kind": batch["kind"],
                    "checkCount": len(batch_checks),
                    "command": batch["command"],
                    "status": "failed",
                    "exitCode": rc,
                    "durationMs": dur_ms,
                }
            )
            for chk in batch_checks:
                results.append(
                    {
                        "id": chk["id"],
                        "kind": chk["kind"],
                        "command": chk["command"],
                        "batchId": batch["batchId"],
                        "status": "failed",
                        "exitCode": rc,
                        "durationMs": dur_ms,
                        "stdoutTail": stdout[-1000:],
                        "stderrTail": stderr[-1000:],
                    }
                )
            if fail_fast:
                break

    plan["ok"] = overall_ok
    plan["results"] = results
    plan["executedBatches"] = executed_batches
    plan["executionSummary"] = {
        "total": len(plan["checks"]),
        "cached": cached_count,
        "executed": executed_count,
        "failed": failed_count,
        "invocations": invocation_count,
    }
    plan["timingMs"]["execution"] = round((time.perf_counter() - t_exec) * 1000.0, 3)
    plan["timingMs"]["total"] = round((time.perf_counter() - t_total) * 1000.0, 3)
    return plan


def _format_human_summary(data: dict[str, Any], is_run: bool) -> str:
    lines = [
        f"mipmap-dev: mode={data['mode']} dirty={data['dirtyState']['isDirty']} "
        f"features={len(data['selectedFeatures'])} checks={len(data['checks'])} "
        f"batches={len(data.get('executionBatches', []))} "
        f"(deduped {data['deduplication']['dedupedSavedCount']} duplicate unit(s))",
        f"  digest={data['fullInputDigest'][:16]} "
        f"selection={data['timingMs']['selection']}ms "
        f"fingerprint={data['timingMs']['fingerprint']}ms",
    ]
    if not data.get("authoritative", True):
        lines.append(
            f"  preview=non-authoritative ({data.get('nonAuthoritativeReason')}, caching disabled)"
        )
    if data["fullFallbackReasons"]:
        lines.append(f"  full-reasons: {', '.join(data['fullFallbackReasons'][:5])}")
    if data["selectedFeatures"]:
        lines.append(f"  features: {', '.join(data['selectedFeatures'])}")
    if is_run and "executionSummary" in data:
        ex = data["executionSummary"]
        lines.append(
            f"  run: ok={data['ok']} cached={ex['cached']} executed={ex['executed']} "
            f"invocations={ex.get('invocations', ex['executed'])} "
            f"failed={ex['failed']} total={data['timingMs']['total']}ms"
        )
    else:
        cs = data["cacheSummary"]
        lines.append(f"  cache-preview: hits={cs['hits']} misses={cs['misses']}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="mipmap-dev",
        description="Fast local feature check selection and strict result caching.",
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--repo", type=pathlib.Path, default=DEFAULT_REPO_ROOT)
        p.add_argument("--map", type=pathlib.Path, default=DEFAULT_MAP_PATH)
        p.add_argument("--cache-dir", type=pathlib.Path, default=None)
        p.add_argument("--base", type=str, default=None, help="Git base ref to diff against HEAD.")
        p.add_argument(
            "--files",
            nargs="*",
            default=None,
            help="Explicit repo-relative paths to evaluate instead of git working tree changes.",
        )
        p.add_argument("--full", action="store_true", help="Force full feature check selection.")
        p.add_argument("--json", action="store_true", help="Emit structured JSON output.")

    p_plan = sub.add_parser("plan", help="Select checks and preview cache hits without running.")
    add_common(p_plan)

    p_check = sub.add_parser("check", help="Run selected checks with strict full-input caching.")
    add_common(p_check)
    p_check.add_argument("--no-cache", action="store_true", help="Ignore cached passing results.")
    p_check.add_argument("--fail-fast", action="store_true", help="Stop on first failing check.")

    p_cache = sub.add_parser("cache", help="Inspect or clear the local dev result cache.")
    p_cache.add_argument("action", choices=["status", "clear"])
    p_cache.add_argument("--repo", type=pathlib.Path, default=DEFAULT_REPO_ROOT)
    p_cache.add_argument("--cache-dir", type=pathlib.Path, default=None)
    p_cache.add_argument("--json", action="store_true")

    args = parser.parse_args(argv)

    if args.subcommand == "cache":
        cdir = args.cache_dir or (args.repo / "node_modules" / ".cache" / "mipmap-dev")
        cache = ResultCache(cdir)
        if args.action == "clear":
            removed = cache.clear()
            out = {"cacheDir": str(cdir), "cleared": removed}
        else:
            out = cache.status()
        print(json.dumps(out, indent=2) if args.json else str(out))
        return 0

    if args.subcommand == "plan":
        plan = plan_iteration(
            repo_root=args.repo,
            map_path=args.map,
            cache_dir=args.cache_dir,
            base_ref=args.base,
            explicit_files=args.files,
            force_full=args.full,
        )
        print(json.dumps(plan, indent=2) if args.json else _format_human_summary(plan, is_run=False))
        return 0

    if args.subcommand == "check":
        result = run_iteration(
            repo_root=args.repo,
            map_path=args.map,
            cache_dir=args.cache_dir,
            base_ref=args.base,
            explicit_files=args.files,
            force_full=args.full,
            no_cache=args.no_cache,
            fail_fast=args.fail_fast,
        )
        print(
            json.dumps(result, indent=2)
            if args.json
            else _format_human_summary(result, is_run=True)
        )
        return 0 if result["ok"] else 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
