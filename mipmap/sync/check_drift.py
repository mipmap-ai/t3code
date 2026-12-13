#!/usr/bin/env python3
"""Portable ongoing drift checker for the Mipmap T3 Code fork.

Compares a supplied t3-patcher repository at a target ref (default: origin/main)
against imported feature hashes and original manifest fields in mipmap/features.json,
independently verifies the pinned historical import anchor (including read-only tree
replay), tolerates unrelated patcher commits and downstream fork work, and separately
enumerates downstream divergence from the pinned verified import.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MANIFEST_PATH = "mipmap/features.json"
MANIFEST_SCHEMA_VERSION = 1
DEFAULT_PATCHER_REF = "origin/main"
ORDER_RULE_DEFAULT_ALPHA = "duplicate-view, journey-kit, then remaining alphabetical"


def _order_active_features(active_order: list[str], order_rule: str | None) -> list[str]:
    """Order active feature IDs according to the manifest's patcher.orderRule when declared."""
    if order_rule == ORDER_RULE_DEFAULT_ALPHA:
        seen = set(active_order)
        lead = [fid for fid in ("duplicate-view", "journey-kit") if fid in seen]
        rest = sorted(fid for fid in seen if fid not in ("duplicate-view", "journey-kit"))
        return lead + rest
    return list(active_order)


def _compute_json_diff(
    old_obj: dict[str, Any],
    new_obj: dict[str, Any],
) -> tuple[dict[str, Any], set[str], dict[str, Any]]:
    """Return (set_keys, removed_keys, prev_values_for_modified_or_removed)."""
    set_keys: dict[str, Any] = {}
    prev_vals: dict[str, Any] = {}
    for k, v in new_obj.items():
        if k not in old_obj or old_obj[k] != v:
            set_keys[k] = v
            if k in old_obj:
                prev_vals[k] = old_obj[k]
    removed_keys: set[str] = set()
    for k, old_v in old_obj.items():
        if k not in new_obj:
            removed_keys.add(k)
            prev_vals[k] = old_v
    return set_keys, removed_keys, prev_vals


def _compute_step_json_deltas(
    *,
    replay_repo: Path,
    src_path: str,
    prev_tree: str,
    cur_tree: str,
    step_feature_ids: list[str],
    prev_fid_trees: dict[str, tuple[str, str]] | None,
    cur_fid_trees: dict[str, tuple[str, str]],
) -> tuple[dict[str, dict[str, Any]], dict[str, Any] | None]:
    """Attribute JSON translation catalog key deltas in a step to individual features.

    Returns ({fid: {"setKeys": ..., "removedKeys": ..., "prevVals": ...}}, error_or_None).
    Fails closed if JSON is invalid, two features mutate the same key in one step, or
    per-feature deltas do not exactly account for the step's total prev_tree -> cur_tree delta.
    """
    total_old, old_err = _read_tree_json_object(replay_repo, None, prev_tree, src_path)
    total_new, new_err = _read_tree_json_object(replay_repo, None, cur_tree, src_path)
    if old_err == "missing":
        total_old = {}
        old_err = None
    if old_err is not None or new_err is not None or total_old is None or total_new is None:
        return {}, {
            "kind": "refresh_translation_source_invalid",
            "path": src_path,
            "detail": old_err or new_err,
        }

    total_set, total_del, total_prev_vals = _compute_json_diff(total_old, total_new)
    if len(step_feature_ids) == 1:
        fid = step_feature_ids[0]
        if not total_set and not total_del:
            return {}, None
        return {
            fid: {
                "setKeys": total_set,
                "removedKeys": total_del,
                "prevVals": total_prev_vals,
            }
        }, None

    per_fid: dict[str, dict[str, Any]] = {}
    key_owner: dict[str, str] = {}
    union_set: dict[str, Any] = {}
    union_del: set[str] = set()

    for sfid in step_feature_ids:
        if prev_fid_trees is not None and sfid in prev_fid_trees:
            p_bt, p_at = prev_fid_trees[sfid]
            p_old, p_err1 = _read_tree_json_object(replay_repo, None, p_bt, src_path)
            p_new, p_err2 = _read_tree_json_object(replay_repo, None, p_at, src_path)
            if p_err1 == "missing":
                p_old = {}
                p_err1 = None
            if p_err2 == "missing":
                p_new = {}
                p_err2 = None
            if p_err1 is not None or p_err2 is not None or p_old is None or p_new is None:
                return {}, {
                    "kind": "refresh_translation_source_invalid",
                    "path": src_path,
                    "featureId": sfid,
                    "detail": p_err1 or p_err2,
                }
            p_set, p_del, _ = _compute_json_diff(p_old, p_new)
        else:
            p_set, p_del = {}, set()

        if sfid in cur_fid_trees:
            c_bt, c_at = cur_fid_trees[sfid]
            c_old, c_err1 = _read_tree_json_object(replay_repo, None, c_bt, src_path)
            c_new, c_err2 = _read_tree_json_object(replay_repo, None, c_at, src_path)
            if c_err1 == "missing":
                c_old = {}
                c_err1 = None
            if c_err2 == "missing":
                c_new = {}
                c_err2 = None
            if c_err1 is not None or c_err2 is not None or c_old is None or c_new is None:
                return {}, {
                    "kind": "refresh_translation_source_invalid",
                    "path": src_path,
                    "featureId": sfid,
                    "detail": c_err1 or c_err2,
                }
            c_set, c_del, _ = _compute_json_diff(c_old, c_new)
        else:
            c_set, c_del = {}, set()

        fid_set = {k: v for k, v in c_set.items() if k not in p_set or p_set[k] != v}
        fid_del = {k for k in p_set if k not in c_set} | (c_del - p_del)
        if not fid_set and not fid_del:
            continue

        fid_prev_vals: dict[str, Any] = {}
        for k in set(fid_set) | fid_del:
            if k in key_owner:
                return {}, {
                    "kind": "refresh_moved_translation_key_conflict",
                    "path": src_path,
                    "key": k,
                    "featureIds": sorted({key_owner[k], sfid}),
                }
            key_owner[k] = sfid
            if k in p_set:
                fid_prev_vals[k] = p_set[k]
            elif k in total_prev_vals:
                fid_prev_vals[k] = total_prev_vals[k]

        union_set.update(fid_set)
        union_del.update(fid_del)
        per_fid[sfid] = {
            "setKeys": fid_set,
            "removedKeys": fid_del,
            "prevVals": fid_prev_vals,
        }

    if union_set != total_set or union_del != total_del:
        return {}, {
            "kind": "refresh_moved_translation_attribution_mismatch",
            "path": src_path,
            "featureIds": list(step_feature_ids),
            "unattributedSetKeys": sorted(k for k in total_set if k not in union_set or union_set[k] != total_set[k]),
            "unattributedRemovedKeys": sorted(total_del - union_del),
        }

    return per_fid, None


class DriftError(RuntimeError):
    """Structured error raised on invalid inputs or git failures."""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _is_hex_sha(value: Any, length: int) -> bool:
    return isinstance(value, str) and len(value) == length and all(c in "0123456789abcdef" for c in value)


def _is_post_import_added_feature(feat: Any) -> bool:
    if not isinstance(feat, dict):
        return False
    src = feat.get("source")
    if not isinstance(src, dict):
        return False
    added_rev = src.get("addedInRefreshRevision")
    return (
        isinstance(added_rev, str)
        and bool(added_rev.strip())
        and "importedCommit" not in src
        and "importedTree" not in src
    )


def run_git(
    args: list[str],
    *,
    git_dir: Path | None = None,
    cwd: Path | None = None,
    env_extra: dict[str, str] | None = None,
    input_bytes: bytes | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[bytes]:
    cmd = ["git"]
    if git_dir is not None:
        cmd.extend(["--git-dir", str(git_dir)])
    cmd.extend(args)

    env = os.environ.copy()
    for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_ALTERNATE_OBJECT_DIRECTORIES"):
        env.pop(key, None)
    if env_extra:
        env.update(env_extra)

    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        env=env,
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and proc.returncode != 0:
        raise DriftError(
            f"git {' '.join(args)} failed (exit {proc.returncode}): "
            f"{proc.stderr.decode('utf-8', errors='replace').strip() or proc.stdout.decode('utf-8', errors='replace').strip()}"
        )
    return proc


def git_text(
    args: list[str],
    *,
    git_dir: Path | None = None,
    cwd: Path | None = None,
    env_extra: dict[str, str] | None = None,
) -> str:
    return run_git(args, git_dir=git_dir, cwd=cwd, env_extra=env_extra).stdout.decode("utf-8").strip()


def repo_git_args(repo: Path) -> tuple[Path | None, Path | None]:
    if not repo.exists():
        raise DriftError(f"Repository path does not exist: {repo}")
    if (repo / "HEAD").is_file() and (repo / "objects").is_dir():
        return repo, None
    return None, repo


def detect_default_repo() -> Path:
    """Detect enclosing git repository from script location (mipmap/sync/check_drift.py) or cwd."""
    script_root = Path(__file__).resolve().parents[2]
    if (script_root / ".git").exists() and (script_root / MANIFEST_PATH).is_file():
        return script_root
    probe = run_git(["rev-parse", "--show-toplevel"], cwd=Path.cwd(), check=False)
    if probe.returncode == 0:
        return Path(probe.stdout.decode("utf-8").strip())
    return Path.cwd()


def init_replay_bare_repo(source_repo: Path, tmpdir: Path) -> Path:
    """Create a temporary bare repo referencing source_repo's objects read-only via alternates."""
    git_dir, cwd = repo_git_args(source_repo)
    objects_dir = Path(
        git_text(["rev-parse", "--path-format=absolute", "--git-path", "objects"], git_dir=git_dir, cwd=cwd)
    )
    alt_dirs: list[str] = [str(objects_dir)]
    existing_alts = objects_dir / "info" / "alternates"
    if existing_alts.is_file():
        for raw_line in existing_alts.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if line and not line.startswith("#"):
                alt_path = Path(line)
                if not alt_path.is_absolute():
                    alt_path = (objects_dir / alt_path).resolve()
                alt_str = str(alt_path)
                if alt_str not in alt_dirs:
                    alt_dirs.append(alt_str)

    replay_repo = tmpdir / "replay.git"
    run_git(["init", "--bare", "-q", str(replay_repo)])
    (replay_repo / "objects" / "info" / "alternates").write_text("\n".join(alt_dirs) + "\n", encoding="utf-8")
    return replay_repo


@dataclass(frozen=True)
class PatchSpec:
    patch_id: str
    manifest: dict[str, Any]
    patch_json_sha256: str
    changes_patch_sha256: str
    changes_patch_bytes: bytes


def load_patcher_state(patcher_repo: Path, patcher_ref: str) -> tuple[str, str, dict[str, PatchSpec]]:
    """Read patches/index.json (with sha256) and all patch manifests/diffs from patcher_repo@patcher_ref."""
    git_dir, cwd = repo_git_args(patcher_repo)
    full_rev = git_text(["rev-parse", f"{patcher_ref}^{{commit}}"], git_dir=git_dir, cwd=cwd)
    index_bytes = run_git(["show", f"{full_rev}:patches/index.json"], git_dir=git_dir, cwd=cwd).stdout
    index_sha256 = sha256_bytes(index_bytes)
    try:
        index_data = json.loads(index_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise DriftError(f"Invalid patches/index.json at {full_rev}: {exc}") from exc
    if not isinstance(index_data, dict) or not isinstance(index_data.get("patches"), list):
        raise DriftError(f"Malformed patches/index.json at {full_rev}: expected object with 'patches' list")

    specs: dict[str, PatchSpec] = {}
    for idx, entry in enumerate(index_data["patches"]):
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"].strip():
            raise DriftError(f"Malformed patch entry at index {idx} in patches/index.json")
        pid = entry["id"]
        if pid in specs:
            raise DriftError(f"Duplicate patch id {pid!r} in patches/index.json")
        pj_bytes = run_git(["show", f"{full_rev}:patches/{pid}/patch.json"], git_dir=git_dir, cwd=cwd).stdout
        cp_bytes = run_git(["show", f"{full_rev}:patches/{pid}/changes.patch"], git_dir=git_dir, cwd=cwd).stdout
        try:
            manifest = json.loads(pj_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise DriftError(f"Invalid patches/{pid}/patch.json at {full_rev}: {exc}") from exc
        if not isinstance(manifest, dict):
            raise DriftError(f"Malformed patches/{pid}/patch.json at {full_rev}: expected JSON object")
        if manifest.get("id") != pid:
            raise DriftError(f"Patch id mismatch in {pid}: patch.json has {manifest.get('id')!r}")
        specs[pid] = PatchSpec(
            patch_id=pid,
            manifest=manifest,
            patch_json_sha256=sha256_bytes(pj_bytes),
            changes_patch_sha256=sha256_bytes(cp_bytes),
            changes_patch_bytes=cp_bytes,
        )
    return full_rev, index_sha256, specs


def load_patcher_specs(patcher_repo: Path, patcher_ref: str) -> tuple[str, dict[str, PatchSpec]]:
    """Read patches/index.json and all patch manifests/diffs from patcher_repo@patcher_ref."""
    full_rev, _, specs = load_patcher_state(patcher_repo, patcher_ref)
    return full_rev, specs


def _resolve_optional_ref(
    git_dir: Path | None,
    cwd: Path | None,
    explicit_ref: str | None,
    fallback_refs: list[str],
) -> tuple[str | None, str | None, str | None]:
    """Return (resolved_commit, used_ref, error_detail)."""
    if explicit_ref is not None:
        try:
            sha = git_text(["rev-parse", f"{explicit_ref}^{{commit}}"], git_dir=git_dir, cwd=cwd)
            return sha, explicit_ref, None
        except DriftError as exc:
            return None, explicit_ref, str(exc)

    for candidate in fallback_refs:
        probe = run_git(
            ["rev-parse", "--verify", "--quiet", f"{candidate}^{{commit}}"],
            git_dir=git_dir,
            cwd=cwd,
            check=False,
        )
        if probe.returncode == 0:
            return probe.stdout.decode("utf-8").strip(), candidate, None
    return None, None, None


def _locate_import_anchor(
    git_dir: Path | None,
    cwd: Path | None,
    ref_commit: str,
    patches_tip_commit: str,
    explicit_anchor: str | None,
) -> tuple[str | None, dict[str, Any] | None]:
    if explicit_anchor:
        try:
            return git_text(["rev-parse", f"{explicit_anchor}^{{commit}}"], git_dir=git_dir, cwd=cwd), None
        except DriftError as exc:
            return None, {"kind": "invalid_import_anchor", "anchor": explicit_anchor, "detail": str(exc)}

    probe = run_git(
        ["rev-parse", "--verify", "--quiet", "refs/mipmap/import-tip^{commit}"],
        git_dir=git_dir,
        cwd=cwd,
        check=False,
    )
    if probe.returncode == 0:
        return probe.stdout.decode("utf-8").strip(), None

    if not patches_tip_commit:
        return None, {"kind": "missing_import_anchor", "detail": "Cannot locate anchor without patchesTipCommit"}

    rev_out = run_git(["rev-list", "--first-parent", "--parents", ref_commit], git_dir=git_dir, cwd=cwd, check=False)
    if rev_out.returncode != 0:
        return None, {"kind": "missing_import_anchor", "detail": rev_out.stderr.decode("utf-8", errors="replace")}

    for line in rev_out.stdout.decode("utf-8").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1:] == [patches_tip_commit]:
            return parts[0], None
        if parts and parts[0] == patches_tip_commit:
            break

    return None, {
        "kind": "missing_import_anchor",
        "detail": f"No first-parent commit on top of {patches_tip_commit} found in ancestry of {ref_commit}",
    }


def _replay_patch_tree(replay_repo: Path, parent_tree: str, changes_patch_bytes: bytes) -> str:
    with tempfile.TemporaryDirectory(prefix="mipmap-sync-idx-") as tmpdir:
        idx_env = {"GIT_INDEX_FILE": str(Path(tmpdir) / "index")}
        run_git(["read-tree", parent_tree], git_dir=replay_repo, env_extra=idx_env)
        proc = run_git(
            ["apply", "--cached", "--3way", "-"],
            git_dir=replay_repo,
            env_extra=idx_env,
            input_bytes=changes_patch_bytes,
            check=False,
        )
        if proc.returncode != 0:
            raise DriftError(proc.stderr.decode("utf-8", errors="replace").strip() or "git apply failed")
        return git_text(["write-tree"], git_dir=replay_repo, env_extra=idx_env)


def _parse_raw_diff_tree(raw_output: str) -> list[dict[str, str]]:
    entries: list[dict[str, str]] = []
    for line in raw_output.splitlines():
        if not line.strip() or "\t" not in line:
            continue
        meta, path = line.split("\t", 1)
        parts = meta.lstrip(":").split()
        if len(parts) < 5:
            continue
        old_mode, new_mode, old_blob, new_blob, status = parts[:5]
        entries.append(
            {
                "oldMode": old_mode,
                "newMode": new_mode,
                "oldBlob": old_blob,
                "newBlob": new_blob,
                "status": status,
                "path": path,
            }
        )
    return entries


def _read_tree_blobs(
    git_dir: Path | None,
    cwd: Path | None,
    tree_ref: str,
    paths: list[str],
) -> dict[str, str]:
    if not paths:
        return {}
    out = run_git(["ls-tree", "-z", tree_ref, "--", *paths], git_dir=git_dir, cwd=cwd).stdout.decode("utf-8")
    blobs: dict[str, str] = {}
    for entry in out.split("\0"):
        if not entry or "\t" not in entry:
            continue
        meta, path = entry.split("\t", 1)
        parts = meta.split()
        if len(parts) >= 3:
            blobs[path] = parts[2]
    return blobs


def _verify_pinned_import(
    *,
    repo: Path,
    git_dir: Path | None,
    cwd: Path | None,
    ref_commit: str,
    manifest: dict[str, Any],
    manifest_raw: bytes,
    patcher_repo: Path,
    trusted_fork_ref: str | None,
    trusted_upstream_ref: str | None,
    import_anchor: str | None,
    replay: bool,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Independently verify the pinned historical import and enumerate downstream divergence."""
    errors: list[dict[str, Any]] = []

    bases = manifest.get("bases")
    if not isinstance(bases, dict):
        errors.append({"kind": "invalid_manifest_section", "section": "bases"})
        bases = {}
    fork_meta = bases.get("fork") if isinstance(bases.get("fork"), dict) else {}
    upstream_meta = bases.get("upstream") if isinstance(bases.get("upstream"), dict) else {}
    sc = manifest.get("stackComparison") if isinstance(manifest.get("stackComparison"), dict) else {}
    patcher_meta = manifest.get("patcher") if isinstance(manifest.get("patcher"), dict) else {}

    fork_commit = fork_meta.get("commit") if isinstance(fork_meta.get("commit"), str) else None
    upstream_commit = upstream_meta.get("commit") if isinstance(upstream_meta.get("commit"), str) else None
    upstream_version = upstream_meta.get("version") if isinstance(upstream_meta.get("version"), str) else None
    merge_commit = bases.get("mergeCommit") if isinstance(bases.get("mergeCommit"), str) else None
    merge_tree_manifest = bases.get("mergeTree") if isinstance(bases.get("mergeTree"), str) else None
    merge_base_manifest = bases.get("mergeBase") if isinstance(bases.get("mergeBase"), str) else None
    import_patcher_rev = patcher_meta.get("revision") if isinstance(patcher_meta.get("revision"), str) else None

    # Resolve trusted fork and upstream refs independently of manifest.
    # Only auto-fallback to pinned refs (never a moving branch like origin/main unless explicitly requested).
    tf_commit, tf_ref, tf_err = _resolve_optional_ref(
        git_dir, cwd, trusted_fork_ref, ["refs/mipmap/fork-base"]
    )
    if tf_err:
        errors.append({"kind": "trusted_fork_ref_invalid", "ref": tf_ref, "detail": tf_err})
    elif tf_commit and fork_commit != tf_commit:
        errors.append({"kind": "untrusted_fork_commit", "trusted": tf_commit, "manifest": fork_commit})

    up_fallbacks = ["refs/mipmap/upstream-base"]
    if upstream_version:
        up_fallbacks.append(f"refs/tags/v{upstream_version}")
    tu_commit, tu_ref, tu_err = _resolve_optional_ref(git_dir, cwd, trusted_upstream_ref, up_fallbacks)
    if tu_err:
        errors.append({"kind": "trusted_upstream_ref_invalid", "ref": tu_ref, "detail": tu_err})
    elif tu_commit and upstream_commit != tu_commit:
        errors.append({"kind": "untrusted_upstream_commit", "trusted": tu_commit, "manifest": upstream_commit})

    # Verify merge commit parents, merge-base, and merge tree.
    merge_tree_actual: str | None = None
    if merge_commit:
        try:
            parents = git_text(["rev-list", "--parents", "-n", "1", merge_commit], git_dir=git_dir, cwd=cwd).split()[1:]
            exp_parents = [tf_commit or fork_commit, tu_commit or upstream_commit]
            if parents != exp_parents:
                errors.append({"kind": "merge_parents_drift", "expected": exp_parents, "actual": parents})
            merge_tree_actual = git_text(["rev-parse", f"{merge_commit}^{{tree}}"], git_dir=git_dir, cwd=cwd)
            if merge_tree_manifest and merge_tree_actual != merge_tree_manifest:
                errors.append({"kind": "merge_tree_drift", "expected": merge_tree_manifest, "actual": merge_tree_actual})
            if fork_commit and upstream_commit:
                actual_mb = git_text(["merge-base", fork_commit, upstream_commit], git_dir=git_dir, cwd=cwd)
                if merge_base_manifest and actual_mb != merge_base_manifest:
                    errors.append({"kind": "merge_base_drift", "expected": actual_mb, "actual": merge_base_manifest})
        except DriftError as exc:
            errors.append({"kind": "missing_merge_commit", "commit": merge_commit, "detail": str(exc)})
    else:
        errors.append({"kind": "missing_merge_commit"})

    # Verify linear imported feature commit chain & optional read-only tree replay from import_patcher_rev.
    features = manifest.get("features") if isinstance(manifest.get("features"), list) else []
    baseline_features = [feat for feat in features if not _is_post_import_added_feature(feat)]
    baseline_feature_ids = [
        feat["id"] for feat in baseline_features if isinstance(feat, dict) and isinstance(feat.get("id"), str)
    ]
    declared_patch_count = patcher_meta.get("patchCount")
    if isinstance(declared_patch_count, int) and len(baseline_features) != declared_patch_count:
        errors.append(
            {
                "kind": "baseline_patch_count_mismatch",
                "expected": declared_patch_count,
                "actual": len(baseline_features),
            }
        )

    prev_commit = merge_commit
    tree_replay_verified = False

    replay_specs: dict[str, PatchSpec] | None = None
    if replay and import_patcher_rev:
        try:
            _, replay_specs = load_patcher_specs(patcher_repo, import_patcher_rev)
        except DriftError as exc:
            errors.append(
                {
                    "kind": "import_patcher_revision_unavailable",
                    "revision": import_patcher_rev,
                    "detail": str(exc),
                }
            )

    with tempfile.TemporaryDirectory(prefix="mipmap-sync-replay-") as tmpdir:
        replay_repo = init_replay_bare_repo(repo, Path(tmpdir)) if replay_specs is not None else None
        replay_cur_tree = merge_tree_actual
        replay_ok = replay_repo is not None and replay_cur_tree is not None

        for idx, feat in enumerate(baseline_features, start=1):
            if not isinstance(feat, dict):
                errors.append({"kind": "invalid_feature_entry", "index": idx - 1})
                replay_ok = False
                continue
            fid = feat.get("id")
            src = feat.get("source")
            if not isinstance(src, dict):
                errors.append({"kind": "invalid_feature_source", "id": fid})
                replay_ok = False
                continue

            imp_commit = src.get("importedCommit") if isinstance(src.get("importedCommit"), str) else None
            imp_tree = src.get("importedTree") if isinstance(src.get("importedTree"), str) else None
            c_tree: str | None = None
            if imp_commit:
                try:
                    c_parents = git_text(["rev-list", "--parents", "-n", "1", imp_commit], git_dir=git_dir, cwd=cwd).split()[1:]
                    c_tree = git_text(["rev-parse", f"{imp_commit}^{{tree}}"], git_dir=git_dir, cwd=cwd)
                    if prev_commit and c_parents != [prev_commit]:
                        errors.append(
                            {
                                "kind": "commit_chain_drift",
                                "id": fid,
                                "expectedParent": prev_commit,
                                "actualParents": c_parents,
                            }
                        )
                    if imp_tree and c_tree != imp_tree:
                        errors.append({"kind": "commit_tree_drift", "id": fid, "expectedTree": imp_tree, "actualTree": c_tree})
                except DriftError as exc:
                    errors.append({"kind": "missing_imported_commit", "id": fid, "commit": imp_commit, "detail": str(exc)})
                prev_commit = imp_commit
            else:
                errors.append({"kind": "missing_imported_commit_field", "id": fid})

            if replay_repo is not None and replay_cur_tree is not None and replay_specs is not None:
                spec = replay_specs.get(fid) if isinstance(fid, str) else None
                if spec is None:
                    errors.append({"kind": "import_patch_missing_at_import_rev", "id": fid, "revision": import_patcher_rev})
                    replay_ok = False
                    replay_cur_tree = None
                else:
                    try:
                        replayed = _replay_patch_tree(replay_repo, replay_cur_tree, spec.changes_patch_bytes)
                        if c_tree and replayed != c_tree:
                            errors.append(
                                {
                                    "kind": "patch_tree_replay_mismatch",
                                    "id": fid,
                                    "replayedTree": replayed,
                                    "actualTree": c_tree,
                                }
                            )
                            replay_ok = False
                        if imp_tree and replayed != imp_tree:
                            errors.append(
                                {
                                    "kind": "manifest_tree_replay_mismatch",
                                    "id": fid,
                                    "replayedTree": replayed,
                                    "manifestTree": imp_tree,
                                }
                            )
                            replay_ok = False
                        replay_cur_tree = replayed
                    except DriftError as exc:
                        errors.append({"kind": "patch_replay_failed", "id": fid, "detail": str(exc)})
                        replay_ok = False
                        replay_cur_tree = None

        tree_replay_verified = bool(replay_ok and replay_cur_tree is not None and len(baseline_features) > 0)

    patches_tip_commit = prev_commit
    if patches_tip_commit and sc.get("importedPatchesTipCommit") != patches_tip_commit:
        errors.append(
            {
                "kind": "patches_tip_commit_drift",
                "expected": patches_tip_commit,
                "actual": sc.get("importedPatchesTipCommit"),
            }
        )

    # Locate and verify fixed import anchor.
    anchor_commit, anchor_err = _locate_import_anchor(
        git_dir, cwd, ref_commit, patches_tip_commit or "", import_anchor
    )
    downstream: dict[str, Any] = {
        "commitCount": 0,
        "commits": [],
        "changedFilesCount": 0,
        "changedFiles": [],
        "manifestBytesChanged": False,
        "manifestSemanticallyChanged": False,
    }

    anchor_manifest_loaded: dict[str, Any] | None = None
    if anchor_err is not None:
        errors.append(anchor_err)
    elif anchor_commit is not None:
        anc = run_git(
            ["merge-base", "--is-ancestor", anchor_commit, ref_commit],
            git_dir=git_dir,
            cwd=cwd,
            check=False,
        )
        if anc.returncode != 0:
            errors.append({"kind": "import_anchor_not_ancestor", "anchor": anchor_commit, "refCommit": ref_commit})

        anchor_parents = git_text(
            ["rev-list", "--parents", "-n", "1", anchor_commit], git_dir=git_dir, cwd=cwd
        ).split()[1:]
        if patches_tip_commit and anchor_parents != [patches_tip_commit]:
            errors.append(
                {
                    "kind": "import_anchor_parent_drift",
                    "anchor": anchor_commit,
                    "expectedParent": patches_tip_commit,
                    "actualParents": anchor_parents,
                }
            )

        if patches_tip_commit:
            try:
                anchor_diff = run_git(
                    [
                        "diff-tree",
                        "-r",
                        "--no-renames",
                        "--name-status",
                        f"{patches_tip_commit}^{{tree}}",
                        f"{anchor_commit}^{{tree}}",
                    ],
                    git_dir=git_dir,
                    cwd=cwd,
                ).stdout.decode("utf-8")
                anchor_changes = [tuple(line.split("\t", 1)) for line in anchor_diff.splitlines() if line.strip()]
                if anchor_changes != [("A", MANIFEST_PATH)]:
                    errors.append(
                        {
                            "kind": "import_anchor_tree_drift",
                            "anchor": anchor_commit,
                            "expected": [["A", MANIFEST_PATH]],
                            "actual": [list(c) for c in anchor_changes],
                        }
                    )
            except DriftError as exc:
                errors.append({"kind": "import_anchor_tree_check_failed", "detail": str(exc)})

        try:
            anchor_manifest_raw = run_git(
                ["show", f"{anchor_commit}:{MANIFEST_PATH}"], git_dir=git_dir, cwd=cwd
            ).stdout
            anchor_manifest = json.loads(anchor_manifest_raw.decode("utf-8"))
            if not isinstance(anchor_manifest, dict):
                errors.append({"kind": "import_anchor_manifest_invalid", "anchor": anchor_commit})
            else:
                anchor_manifest_loaded = anchor_manifest
                downstream["manifestBytesChanged"] = anchor_manifest_raw != manifest_raw
                downstream["manifestSemanticallyChanged"] = anchor_manifest != manifest
        except Exception as exc:
            errors.append({"kind": "import_anchor_manifest_invalid", "anchor": anchor_commit, "detail": str(exc)})

        # Enumerate downstream commits & file changes vs pinned import anchor.
        if anc.returncode == 0:
            log_out = run_git(
                ["log", "--format=%H%x09%s", f"{anchor_commit}..{ref_commit}"],
                git_dir=git_dir,
                cwd=cwd,
            ).stdout.decode("utf-8")
            commits = []
            for line in log_out.splitlines():
                if "\t" in line:
                    sha, subj = line.split("\t", 1)
                    commits.append({"commit": sha, "subject": subj})
            diff_out = run_git(
                ["diff-tree", "-r", "--no-renames", "--name-status", f"{anchor_commit}^{{tree}}", f"{ref_commit}^{{tree}}"],
                git_dir=git_dir,
                cwd=cwd,
            ).stdout.decode("utf-8")
            changed_files = []
            for line in diff_out.splitlines():
                if "\t" in line:
                    status, path = line.split("\t", 1)
                    changed_files.append({"status": status, "path": path})
            downstream["commitCount"] = len(commits)
            downstream["commits"] = commits
            downstream["changedFilesCount"] = len(changed_files)
            downstream["changedFiles"] = changed_files

    initial_tip_tree: str | None = None
    if patches_tip_commit:
        try:
            initial_tip_tree = git_text(["rev-parse", f"{patches_tip_commit}^{{tree}}"], git_dir=git_dir, cwd=cwd)
        except DriftError:
            initial_tip_tree = None

    upstream_tree: str | None = None
    effective_upstream_commit = tu_commit or upstream_commit
    if effective_upstream_commit:
        try:
            upstream_tree = git_text(["rev-parse", f"{effective_upstream_commit}^{{tree}}"], git_dir=git_dir, cwd=cwd)
        except DriftError:
            upstream_tree = None

    anchor_info = {
        "commit": anchor_commit,
        "verified": len(errors) == 0,
        "treeReplayVerified": tree_replay_verified,
        "patchesTipCommit": patches_tip_commit,
        "baseMergeCommit": merge_commit,
        "forkCommit": fork_commit,
        "upstreamCommit": upstream_commit,
        "trustedForkRef": tf_ref,
        "trustedUpstreamRef": tu_ref,
        "importPatcherRevision": import_patcher_rev,
        "verificationErrors": errors,
    }
    anchor_ctx = {
        "anchorManifest": anchor_manifest_loaded,
        "mergeTree": merge_tree_actual,
        "upstreamTree": upstream_tree,
        "initialTipTree": initial_tip_tree,
        "importSpecs": replay_specs,
        "baselineFeatureIds": baseline_feature_ids,
    }
    return anchor_info, downstream, anchor_ctx


def _read_tree_json_object(
    git_dir: Path | None,
    cwd: Path | None,
    tree_or_commit: str,
    path: str,
) -> tuple[dict[str, Any] | None, str | None]:
    """Read and parse a JSON object from git tree/commit. Returns (obj, error_kind_or_detail)."""
    probe = run_git(["show", f"{tree_or_commit}:{path}"], git_dir=git_dir, cwd=cwd, check=False)
    if probe.returncode != 0:
        return None, "missing"
    try:
        parsed = json.loads(probe.stdout.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return None, f"invalid_json: {exc}"
    if not isinstance(parsed, dict):
        return None, f"expected JSON object, got {type(parsed).__name__}"
    return parsed, None


def _patch_touched_paths(patch_bytes: bytes) -> set[str]:
    """Extract repo-relative paths touched by a unified git diff."""
    paths: set[str] = set()
    for line in patch_bytes.decode("utf-8", errors="replace").splitlines():
        if line.startswith("diff --git "):
            parts = line.split()
            if len(parts) >= 4:
                a_path = parts[2][2:] if parts[2].startswith("a/") else parts[2]
                b_path = parts[3][2:] if parts[3].startswith("b/") else parts[3]
                if a_path and a_path != "/dev/null":
                    paths.add(a_path)
                if b_path and b_path != "/dev/null":
                    paths.add(b_path)
    return paths


def _verify_refreshes(
    *,
    repo: Path,
    git_dir: Path | None,
    cwd: Path | None,
    ref_commit: str,
    manifest: dict[str, Any],
    anchor_manifest: dict[str, Any] | None,
    patcher_repo: Path,
    merge_tree: str | None,
    upstream_tree: str | None = None,
    initial_tip_tree: str | None,
    import_specs: dict[str, PatchSpec] | None,
    baseline_feature_ids: list[str] | None = None,
    replay: bool,
) -> dict[str, Any]:
    """Verify intentional reviewed refreshes while preserving historical provenance and catching stale/missing updates."""
    errors: list[dict[str, Any]] = []
    verified_paths: list[str] = []
    refreshed_feature_ids: list[str] = []
    latest_patcher_rev: str | None = None
    tree_replay_verified = False

    cur_features = manifest.get("features") if isinstance(manifest.get("features"), list) else []
    cur_by_id: dict[str, dict[str, Any]] = {
        f["id"]: f for f in cur_features if isinstance(f, dict) and isinstance(f.get("id"), str)
    }

    anchor_by_id: dict[str, dict[str, Any]] = {}
    anchor_order: list[str] = []
    changed_ids: set[str] = set()
    added_manifest_ids: set[str] = set()
    if isinstance(anchor_manifest, dict):
        # 1. Verify immutable historical provenance fields match the pinned import anchor manifest.
        for key in ("schemaVersion", "generatedBy", "patcher", "bases", "stackComparison"):
            if key in anchor_manifest and manifest.get(key) != anchor_manifest.get(key):
                errors.append({"kind": "historical_provenance_mutated", "field": key})

        extra_top_keys = sorted(set(manifest.keys()) - set(anchor_manifest.keys()) - {"refreshes"})
        if extra_top_keys:
            errors.append({"kind": "unexpected_manifest_top_level_keys", "keys": extra_top_keys})

        anchor_features = anchor_manifest.get("features") if isinstance(anchor_manifest.get("features"), list) else []
        anchor_order = [f["id"] for f in anchor_features if isinstance(f, dict) and isinstance(f.get("id"), str)]
        anchor_by_id = {
            f["id"]: f for f in anchor_features if isinstance(f, dict) and isinstance(f.get("id"), str)
        }
        for fid, anchor_feat in anchor_by_id.items():
            cur_feat = cur_by_id.get(fid)
            if cur_feat is None:
                changed_ids.add(fid)
                continue
            anchor_src = anchor_feat.get("source") if isinstance(anchor_feat.get("source"), dict) else {}
            cur_src = cur_feat.get("source") if isinstance(cur_feat.get("source"), dict) else {}
            for src_key in ("importedCommit", "importedTree"):
                if src_key in anchor_src and cur_src.get(src_key) != anchor_src.get(src_key):
                    errors.append(
                        {"kind": "historical_provenance_mutated", "id": fid, "field": f"source.{src_key}"}
                    )
            if "addedInRefreshRevision" in cur_src:
                errors.append(
                    {"kind": "historical_provenance_mutated", "id": fid, "field": "source.addedInRefreshRevision"}
                )
            if cur_feat != anchor_feat:
                changed_ids.add(fid)
        for fid in sorted(set(cur_by_id) - set(anchor_by_id)):
            changed_ids.add(fid)
            added_manifest_ids.add(fid)
            cur_src = cur_by_id[fid].get("source") if isinstance(cur_by_id[fid].get("source"), dict) else {}
            if "importedCommit" in cur_src or "importedTree" in cur_src:
                errors.append(
                    {
                        "kind": "invalid_added_feature_source",
                        "id": fid,
                        "detail": "Post-import added feature must not declare importedCommit/importedTree",
                    }
                )
            added_rev = cur_src.get("addedInRefreshRevision")
            if not isinstance(added_rev, str) or not added_rev.strip():
                errors.append(
                    {
                        "kind": "invalid_added_feature_source",
                        "id": fid,
                        "detail": "Post-import added feature must declare source.addedInRefreshRevision",
                    }
                )

    refreshes = manifest.get("refreshes")
    if refreshes is None:
        if changed_ids:
            errors.append({"kind": "untracked_manifest_feature_change", "featureIds": sorted(changed_ids)})
        return {
            "count": 0,
            "verified": len(errors) == 0,
            "treeReplayVerified": False,
            "latestPatcherRevision": None,
            "refreshedFeatureIds": [],
            "verifiedPaths": [],
            "verificationErrors": errors,
        }

    if not isinstance(refreshes, list) or len(refreshes) == 0:
        errors.append({"kind": "invalid_refreshes_section", "detail": "Expected non-empty 'refreshes' list"})
        return {
            "count": 0,
            "verified": False,
            "treeReplayVerified": False,
            "latestPatcherRevision": None,
            "refreshedFeatureIds": [],
            "verifiedPaths": [],
            "verificationErrors": errors,
        }

    covered_ids: set[str] = set()
    validated_steps: list[tuple[int, dict[str, Any], str, dict[str, PatchSpec]]] = []
    last_refresh_for_feature: dict[str, tuple[str, PatchSpec]] = {}
    added_in_refresh_rev: dict[str, str] = {}
    seen_active_ids: set[str] = set(anchor_order if anchor_order else (baseline_feature_ids or []))

    for idx, entry in enumerate(refreshes):
        if not isinstance(entry, dict):
            errors.append({"kind": "invalid_refresh_entry", "index": idx})
            continue
        rev_raw = entry.get("patcherRevision")
        feats = entry.get("features")
        if not isinstance(rev_raw, str) or not rev_raw.strip():
            errors.append({"kind": "invalid_refresh_entry", "index": idx, "field": "patcherRevision"})
            rev_raw = None
        if not isinstance(feats, list) or len(feats) == 0:
            errors.append({"kind": "invalid_refresh_entry", "index": idx, "field": "features"})
            feats = []
        else:
            for f_idx, f_entry in enumerate(feats):
                if not isinstance(f_entry, dict) or not isinstance(f_entry.get("id"), str) or not f_entry["id"].strip():
                    errors.append({"kind": "invalid_refresh_feature_entry", "index": idx, "featureIndex": f_idx})
                    continue
                covered_ids.add(f_entry["id"])

        if rev_raw is None:
            continue

        try:
            step_rev, step_index_sha, step_specs = load_patcher_state(patcher_repo, rev_raw)
        except DriftError as exc:
            errors.append(
                {
                    "kind": "refresh_patcher_revision_unavailable",
                    "index": idx,
                    "revision": rev_raw,
                    "detail": str(exc),
                }
            )
            continue

        latest_patcher_rev = step_rev
        if rev_raw != step_rev:
            errors.append(
                {
                    "kind": "refresh_revision_not_full_sha",
                    "index": idx,
                    "recorded": rev_raw,
                    "resolved": step_rev,
                }
            )
        rec_index_sha = entry.get("indexJsonSha256")
        if isinstance(rec_index_sha, str) and rec_index_sha != step_index_sha:
            errors.append(
                {
                    "kind": "refresh_index_sha256_mismatch",
                    "index": idx,
                    "expected": step_index_sha,
                    "recorded": rec_index_sha,
                }
            )

        for f_idx, f_entry in enumerate(feats):
            if not isinstance(f_entry, dict) or not isinstance(f_entry.get("id"), str) or not f_entry["id"].strip():
                continue
            fid = f_entry["id"]
            action = f_entry.get("action", "update")
            if action not in ("update", "add"):
                errors.append(
                    {
                        "kind": "invalid_refresh_feature_entry",
                        "index": idx,
                        "featureIndex": f_idx,
                        "id": fid,
                        "field": "action",
                        "recorded": action,
                    }
                )
                continue
            if action == "add":
                if fid in seen_active_ids:
                    errors.append({"kind": "refresh_duplicate_feature_add", "index": idx, "id": fid})
                elif "fromVersion" in f_entry and f_entry["fromVersion"] is not None:
                    errors.append(
                        {
                            "kind": "invalid_refresh_feature_entry",
                            "index": idx,
                            "featureIndex": f_idx,
                            "id": fid,
                            "field": "fromVersion",
                            "detail": "Added feature must have fromVersion null or omitted",
                        }
                    )
                else:
                    seen_active_ids.add(fid)
                    added_in_refresh_rev[fid] = step_rev
            else:
                if seen_active_ids and fid not in seen_active_ids:
                    errors.append({"kind": "refresh_unknown_feature_update", "index": idx, "id": fid})

            spec = step_specs.get(fid)
            if spec is None:
                errors.append(
                    {
                        "kind": "refresh_feature_missing_in_patcher",
                        "index": idx,
                        "id": fid,
                        "revision": step_rev,
                    }
                )
                continue
            if f_entry.get("patchJsonSha256") != spec.patch_json_sha256:
                errors.append(
                    {
                        "kind": "refresh_patch_json_sha256_mismatch",
                        "index": idx,
                        "id": fid,
                        "expected": spec.patch_json_sha256,
                        "recorded": f_entry.get("patchJsonSha256"),
                    }
                )
            if f_entry.get("changesPatchSha256") != spec.changes_patch_sha256:
                errors.append(
                    {
                        "kind": "refresh_changes_patch_sha256_mismatch",
                        "index": idx,
                        "id": fid,
                        "expected": spec.changes_patch_sha256,
                        "recorded": f_entry.get("changesPatchSha256"),
                    }
                )
            if "toVersion" in f_entry and f_entry["toVersion"] != spec.manifest.get("version"):
                errors.append(
                    {
                        "kind": "refresh_version_mismatch",
                        "index": idx,
                        "id": fid,
                        "expected": spec.manifest.get("version"),
                        "recorded": f_entry["toVersion"],
                    }
                )
            last_refresh_for_feature[fid] = (step_rev, spec)

        validated_steps.append((idx, entry, step_rev, step_specs))

    refreshed_feature_ids = sorted(covered_ids)
    uncovered = sorted(changed_ids - covered_ids)
    if uncovered:
        errors.append({"kind": "untracked_manifest_feature_change", "featureIds": uncovered})

    for fid in sorted(added_manifest_ids):
        if fid in covered_ids and fid not in added_in_refresh_rev:
            errors.append({"kind": "added_feature_missing_add_action", "id": fid})
        elif fid in added_in_refresh_rev:
            cur_src = cur_by_id[fid].get("source") if isinstance(cur_by_id[fid].get("source"), dict) else {}
            if cur_src.get("addedInRefreshRevision") != added_in_refresh_rev[fid]:
                errors.append(
                    {
                        "kind": "refresh_source_revision_mismatch",
                        "id": fid,
                        "field": "source.addedInRefreshRevision",
                        "expected": added_in_refresh_rev[fid],
                        "actual": cur_src.get("addedInRefreshRevision"),
                    }
                )

    for fid, (last_rev, last_spec) in sorted(last_refresh_for_feature.items()):
        cur_feat = cur_by_id.get(fid)
        if cur_feat is None:
            errors.append({"kind": "refresh_feature_missing_in_manifest", "id": fid})
            continue
        cur_src = cur_feat.get("source") if isinstance(cur_feat.get("source"), dict) else {}
        if cur_src.get("patcherRevision") != last_rev:
            errors.append(
                {
                    "kind": "refresh_source_revision_mismatch",
                    "id": fid,
                    "expected": last_rev,
                    "actual": cur_src.get("patcherRevision"),
                }
            )
        if cur_src.get("patchJsonSha256") != last_spec.patch_json_sha256:
            errors.append(
                {
                    "kind": "refresh_patch_json_sha256_mismatch",
                    "id": fid,
                    "expected": last_spec.patch_json_sha256,
                    "manifest": cur_src.get("patchJsonSha256"),
                }
            )
        if cur_src.get("changesPatchSha256") != last_spec.changes_patch_sha256:
            errors.append(
                {
                    "kind": "refresh_changes_patch_sha256_mismatch",
                    "id": fid,
                    "expected": last_spec.changes_patch_sha256,
                    "manifest": cur_src.get("changesPatchSha256"),
                }
            )

    if (
        replay
        and len(validated_steps) == len(refreshes)
        and len(validated_steps) > 0
        and merge_tree is not None
        and initial_tip_tree is not None
    ):
        replay_errors_before = len(errors)
        active_specs: dict[str, PatchSpec] = dict(import_specs) if import_specs is not None else {}
        if not active_specs:
            patcher_meta = manifest.get("patcher") if isinstance(manifest.get("patcher"), dict) else {}
            imp_rev = patcher_meta.get("revision") if isinstance(patcher_meta.get("revision"), str) else None
            if imp_rev:
                try:
                    _, loaded_imp_specs = load_patcher_specs(patcher_repo, imp_rev)
                    active_specs.update(loaded_imp_specs)
                except DriftError:
                    pass

        active_order: list[str] = list(anchor_order if anchor_order else (baseline_feature_ids or []))
        if not active_order:
            active_order = [
                f["id"]
                for f in cur_features
                if isinstance(f, dict) and isinstance(f.get("id"), str) and not _is_post_import_added_feature(f)
            ]
        patcher_meta = manifest.get("patcher") if isinstance(manifest.get("patcher"), dict) else {}
        order_rule = patcher_meta.get("orderRule") if isinstance(patcher_meta.get("orderRule"), str) else None

        with tempfile.TemporaryDirectory(prefix="mipmap-refresh-replay-") as tmpdir:
            replay_repo = init_replay_bare_repo(repo, Path(tmpdir))
            prev_tree = initial_tip_tree
            prev_fid_trees: dict[str, tuple[str, str]] | None = None
            step_trees: list[str] = [initial_tip_tree]
            touched_paths: set[str] = set()
            moved_src_paths: set[str] = set()
            moved_by_feature: dict[tuple[str, str], str] = {}
            target_owner: dict[str, tuple[str, str]] = {}
            target_deltas: dict[str, list[dict[str, Any]]] = {}
            step_unmoved_touches: list[tuple[int, str, list[str]]] = []
            active_merged_paths: dict[str, dict[str, Any]] = {}
            all_merged_paths: set[str] = set()
            replay_ok = True

            for idx, entry, step_rev, step_specs in validated_steps:
                prev_active_specs = dict(active_specs)
                prev_active_order = list(active_order)
                feats = entry.get("features") if isinstance(entry.get("features"), list) else []
                step_feature_ids: list[str] = []
                for f_entry in feats:
                    if isinstance(f_entry, dict) and isinstance(f_entry.get("id"), str):
                        fid = f_entry["id"]
                        if fid not in step_feature_ids:
                            step_feature_ids.append(fid)
                        if fid in step_specs:
                            active_specs[fid] = step_specs[fid]
                        if f_entry.get("action") == "add" and fid not in active_order:
                            active_order.append(fid)
                active_order = _order_active_features(active_order, order_rule)

                cur_tree: str | None = merge_tree
                cur_fid_trees: dict[str, tuple[str, str]] = {}
                for fid in active_order:
                    spec = active_specs.get(fid) or step_specs.get(fid)
                    if spec is None:
                        errors.append(
                            {
                                "kind": "refresh_patch_missing_at_rev",
                                "index": idx,
                                "id": fid,
                                "revision": step_rev,
                            }
                        )
                        cur_tree = None
                        break
                    try:
                        before_fid = cur_tree
                        cur_tree = _replay_patch_tree(replay_repo, cur_tree, spec.changes_patch_bytes)
                        cur_fid_trees[fid] = (before_fid, cur_tree)
                    except DriftError as exc:
                        errors.append(
                            {
                                "kind": "refresh_patch_replay_failed",
                                "index": idx,
                                "id": fid,
                                "detail": str(exc),
                            }
                        )
                        cur_tree = None
                        break

                if cur_tree is None:
                    replay_ok = False
                    break

                def _ensure_prev_fid_trees() -> dict[str, tuple[str, str]]:
                    nonlocal prev_fid_trees
                    if prev_fid_trees is not None:
                        return prev_fid_trees
                    rebuilt: dict[str, tuple[str, str]] = {}
                    t_cur = merge_tree
                    assert t_cur is not None
                    for pfid in prev_active_order:
                        pspec = prev_active_specs.get(pfid)
                        if pspec is None:
                            continue
                        p_bt = t_cur
                        t_cur = _replay_patch_tree(replay_repo, t_cur, pspec.changes_patch_bytes)
                        rebuilt[pfid] = (p_bt, t_cur)
                    prev_fid_trees = rebuilt
                    return rebuilt

                def _step_json_deltas(target_p: str) -> tuple[dict[str, dict[str, Any]], dict[str, Any] | None]:
                    p_trees = _ensure_prev_fid_trees() if len(step_feature_ids) > 1 else prev_fid_trees
                    return _compute_step_json_deltas(
                        replay_repo=replay_repo,
                        src_path=target_p,
                        prev_tree=prev_tree,
                        cur_tree=cur_tree,
                        step_feature_ids=step_feature_ids,
                        prev_fid_trees=p_trees,
                        cur_fid_trees=cur_fid_trees,
                    )

                rec_tree = entry.get("replayedTree")
                if isinstance(rec_tree, str) and rec_tree != cur_tree:
                    errors.append(
                        {
                            "kind": "refresh_replayed_tree_mismatch",
                            "index": idx,
                            "recorded": rec_tree,
                            "replayed": cur_tree,
                        }
                    )

                raw_step_diff = run_git(
                    ["diff-tree", "-r", "--no-renames", "--raw", prev_tree, cur_tree],
                    git_dir=replay_repo,
                ).stdout.decode("utf-8")
                step_entries = _parse_raw_diff_tree(raw_step_diff)
                step_paths = sorted(d["path"] for d in step_entries)
                step_path_set = set(step_paths)
                step_blobs_by_path = {d["path"]: (d["oldBlob"], d["newBlob"]) for d in step_entries}

                rec_paths = entry.get("updatedPaths")
                if isinstance(rec_paths, list) and sorted(rec_paths) != step_paths:
                    errors.append(
                        {
                            "kind": "refresh_updated_paths_mismatch",
                            "index": idx,
                            "expected": step_paths,
                            "recorded": sorted(rec_paths),
                        }
                    )

                step_moved_raw = entry.get("movedTranslations")
                step_merged_raw = entry.get("mergedPaths")
                step_merged_key_set = set(step_merged_raw.keys()) if isinstance(step_merged_raw, dict) else set()
                step_moved_keys: set[str] = set()
                if step_moved_raw is not None:
                    if not isinstance(step_moved_raw, dict):
                        errors.append({"kind": "invalid_refresh_moved_translations", "index": idx})
                    else:
                        for src_path, dst_spec in sorted(step_moved_raw.items()):
                            if not isinstance(src_path, str) or not src_path.strip():
                                errors.append(
                                    {"kind": "invalid_refresh_moved_translations", "index": idx, "path": src_path}
                                )
                                continue
                            is_str_dst = isinstance(dst_spec, str) and bool(dst_spec.strip())
                            is_map_dst = (
                                isinstance(dst_spec, dict)
                                and len(dst_spec) > 0
                                and all(
                                    isinstance(k, str)
                                    and bool(k.strip())
                                    and isinstance(v, str)
                                    and bool(v.strip())
                                    for k, v in dst_spec.items()
                                )
                            )
                            if not is_str_dst and not is_map_dst:
                                errors.append(
                                    {"kind": "invalid_refresh_moved_translations", "index": idx, "path": src_path}
                                )
                                continue
                            if src_path not in step_path_set:
                                errors.append(
                                    {
                                        "kind": "refresh_moved_translation_not_in_step",
                                        "index": idx,
                                        "path": src_path,
                                        "targetPath": dst_spec,
                                    }
                                )
                                continue
                            if src_path in all_merged_paths:
                                errors.append({"kind": "refresh_path_conflict", "index": idx, "path": src_path})
                                continue

                            per_fid_deltas, attr_err = _step_json_deltas(src_path)
                            if attr_err is not None:
                                errors.append({"index": idx, **attr_err})
                                continue
                            owners = sorted(per_fid_deltas.keys())
                            if is_str_dst:
                                if len(owners) != 1:
                                    errors.append(
                                        {
                                            "kind": "refresh_moved_translation_ambiguous_owner",
                                            "index": idx,
                                            "path": src_path,
                                            "targetPath": dst_spec,
                                            "featureIds": owners,
                                        }
                                    )
                                    continue
                                fid_to_dst = {owners[0]: dst_spec}
                            else:
                                assert isinstance(dst_spec, dict)
                                missing_owners = sorted(set(owners) - set(dst_spec.keys()))
                                extra_owners = sorted(set(dst_spec.keys()) - set(owners))
                                if missing_owners:
                                    errors.append(
                                        {
                                            "kind": "refresh_moved_translation_unreviewed",
                                            "index": idx,
                                            "path": src_path,
                                            "featureIds": missing_owners,
                                        }
                                    )
                                    continue
                                if extra_owners:
                                    errors.append(
                                        {
                                            "kind": "refresh_moved_translation_unexpected_owner",
                                            "index": idx,
                                            "path": src_path,
                                            "featureIds": extra_owners,
                                        }
                                    )
                                    continue
                                fid_to_dst = dict(dst_spec)

                            mapping_ok = True
                            for owner_fid, dst_path in sorted(fid_to_dst.items()):
                                prev_target = moved_by_feature.get((src_path, owner_fid))
                                if prev_target is not None and prev_target != dst_path:
                                    errors.append(
                                        {
                                            "kind": "refresh_moved_translation_target_changed",
                                            "index": idx,
                                            "path": src_path,
                                            "featureId": owner_fid,
                                            "previousTargetPath": prev_target,
                                            "targetPath": dst_path,
                                        }
                                    )
                                    mapping_ok = False
                                    continue
                                existing_owner = target_owner.get(dst_path)
                                if existing_owner is not None and existing_owner != (src_path, owner_fid):
                                    errors.append(
                                        {
                                            "kind": "refresh_moved_translation_target_conflict",
                                            "index": idx,
                                            "path": src_path,
                                            "featureId": owner_fid,
                                            "targetPath": dst_path,
                                            "existingSourcePath": existing_owner[0],
                                            "existingFeatureId": existing_owner[1],
                                        }
                                    )
                                    mapping_ok = False
                                    continue
                            if not mapping_ok:
                                continue

                            step_moved_keys.add(src_path)
                            moved_src_paths.add(src_path)
                            for owner_fid, dst_path in sorted(fid_to_dst.items()):
                                moved_by_feature[(src_path, owner_fid)] = dst_path
                                target_owner[dst_path] = (src_path, owner_fid)
                                fdelta = per_fid_deltas[owner_fid]
                                target_deltas.setdefault(dst_path, []).append(
                                    {
                                        "stepIndex": idx,
                                        "featureId": owner_fid,
                                        "srcPath": src_path,
                                        "dstPath": dst_path,
                                        "setKeys": fdelta["setKeys"],
                                        "removedKeys": fdelta["removedKeys"],
                                        "prevVals": fdelta["prevVals"],
                                    }
                                )

                for u_path in sorted(step_path_set - step_moved_keys):
                    if u_path in moved_src_paths:
                        if u_path in step_merged_key_set:
                            continue
                        per_fid_deltas, attr_err = _step_json_deltas(u_path)
                        if attr_err is not None:
                            errors.append({"index": idx, **attr_err})
                            continue
                        owners = sorted(per_fid_deltas.keys())
                        if owners and all((u_path, o_fid) in moved_by_feature for o_fid in owners):
                            for owner_fid in owners:
                                dst_path = moved_by_feature[(u_path, owner_fid)]
                                fdelta = per_fid_deltas[owner_fid]
                                target_deltas.setdefault(dst_path, []).append(
                                    {
                                        "stepIndex": idx,
                                        "featureId": owner_fid,
                                        "srcPath": u_path,
                                        "dstPath": dst_path,
                                        "setKeys": fdelta["setKeys"],
                                        "removedKeys": fdelta["removedKeys"],
                                        "prevVals": fdelta["prevVals"],
                                    }
                                )
                        else:
                            errors.append(
                                {
                                    "kind": "refresh_moved_translation_unreviewed",
                                    "index": idx,
                                    "path": u_path,
                                    "featureIds": owners,
                                }
                            )
                    else:
                        step_unmoved_touches.append((idx, u_path, list(step_feature_ids)))

                if step_merged_raw is not None:
                    if not isinstance(step_merged_raw, dict):
                        errors.append({"kind": "invalid_refresh_merged_path", "index": idx})
                    else:
                        for m_path, m_rec in sorted(step_merged_raw.items()):
                            if not isinstance(m_path, str) or not m_path.strip() or not isinstance(m_rec, dict):
                                errors.append({"kind": "invalid_refresh_merged_path", "index": idx, "path": m_path})
                                continue
                            if m_path not in step_path_set:
                                errors.append(
                                    {"kind": "refresh_merged_path_not_in_step", "index": idx, "path": m_path}
                                )
                                continue
                            if m_path in step_moved_keys or m_path in moved_src_paths:
                                errors.append({"kind": "refresh_path_conflict", "index": idx, "path": m_path})
                                continue
                            rep_blob = m_rec.get("replayedBlob")
                            nat_blob = m_rec.get("nativeBlob")
                            pre_blob = m_rec.get("preMergeBlob")
                            nat_sha = m_rec.get("nativeSha256")
                            if not _is_hex_sha(rep_blob, 40) or not _is_hex_sha(nat_blob, 40):
                                errors.append(
                                    {
                                        "kind": "invalid_refresh_merged_path",
                                        "index": idx,
                                        "path": m_path,
                                        "detail": "replayedBlob and nativeBlob must be 40-char lowercase hex SHAs",
                                    }
                                )
                                continue
                            if pre_blob is not None and not _is_hex_sha(pre_blob, 40):
                                errors.append(
                                    {
                                        "kind": "invalid_refresh_merged_path",
                                        "index": idx,
                                        "path": m_path,
                                        "detail": "preMergeBlob must be a 40-char lowercase hex SHA",
                                    }
                                )
                                continue
                            if nat_sha is not None and not _is_hex_sha(nat_sha, 64):
                                errors.append(
                                    {
                                        "kind": "invalid_refresh_merged_path",
                                        "index": idx,
                                        "path": m_path,
                                        "detail": "nativeSha256 must be a 64-char lowercase hex SHA",
                                    }
                                )
                                continue
                            step_old_blob, step_new_blob = step_blobs_by_path[m_path]
                            if rep_blob != step_new_blob:
                                errors.append(
                                    {
                                        "kind": "refresh_merged_replayed_blob_mismatch",
                                        "index": idx,
                                        "path": m_path,
                                        "expected": step_new_blob,
                                        "recorded": rep_blob,
                                    }
                                )
                                continue
                            if nat_blob == step_old_blob or (pre_blob is not None and nat_blob == pre_blob):
                                errors.append(
                                    {
                                        "kind": "refresh_merged_native_blob_stale",
                                        "index": idx,
                                        "path": m_path,
                                        "nativeBlob": nat_blob,
                                    }
                                )
                                continue
                            active_merged_paths[m_path] = m_rec
                            all_merged_paths.add(m_path)

                touched_paths.update(step_paths)
                step_trees.append(cur_tree)
                prev_tree = cur_tree
                prev_fid_trees = cur_fid_trees

            for u_idx, u_path, u_fids in step_unmoved_touches:
                if u_path in moved_src_paths:
                    errors.append(
                        {
                            "kind": "refresh_moved_translation_unreviewed",
                            "index": u_idx,
                            "path": u_path,
                            "featureIds": u_fids,
                        }
                    )

            if replay_ok and len(step_trees) >= 2:
                final_tree = step_trees[-1]
                sorted_touched = sorted(touched_paths)
                expected_blobs = _read_tree_blobs(replay_repo, None, final_tree, sorted_touched)
                stale_blobs_by_path: dict[str, set[str]] = {p: set() for p in sorted_touched}
                for prior_tree in step_trees[:-1]:
                    prior_blobs = _read_tree_blobs(replay_repo, None, prior_tree, sorted_touched)
                    for path, prior_blob in prior_blobs.items():
                        if prior_blob != expected_blobs.get(path):
                            stale_blobs_by_path[path].add(prior_blob)

                actual_blobs = _read_tree_blobs(git_dir, cwd, f"{ref_commit}^{{tree}}", sorted_touched)
                upstream_moved_blobs: dict[str, str] = (
                    _read_tree_blobs(git_dir, cwd, upstream_tree, sorted(moved_src_paths))
                    if (moved_src_paths and upstream_tree is not None)
                    else {}
                )
                targets_by_src: dict[str, list[str]] = {}
                for dst_path, (src_p, _fid) in target_owner.items():
                    targets_by_src.setdefault(src_p, []).append(dst_path)

                for path in sorted_touched:
                    expected_blob = expected_blobs.get(path)
                    actual_blob = actual_blobs.get(path)
                    stale_blobs = stale_blobs_by_path.get(path, set())

                    if path in moved_src_paths:
                        base_ok = True
                        if upstream_tree is None:
                            errors.append(
                                {
                                    "kind": "refresh_translation_base_unverifiable",
                                    "path": path,
                                    "detail": "Trusted upstream baseline tree unavailable",
                                }
                            )
                            base_ok = False
                        else:
                            baseline_blob = upstream_moved_blobs.get(path)
                            if baseline_blob is None:
                                if actual_blob is not None:
                                    errors.append(
                                        {
                                            "kind": "refresh_translation_base_mismatch",
                                            "path": path,
                                            "expectedBaseBlob": None,
                                            "actualBlob": actual_blob,
                                        }
                                    )
                                    base_ok = False
                            else:
                                if actual_blob is None:
                                    errors.append(
                                        {
                                            "kind": "refresh_translation_base_missing",
                                            "path": path,
                                            "expectedBaseBlob": baseline_blob,
                                        }
                                    )
                                    base_ok = False
                                elif actual_blob != baseline_blob:
                                    errors.append(
                                        {
                                            "kind": "refresh_translation_base_mismatch",
                                            "path": path,
                                            "expectedBaseBlob": baseline_blob,
                                            "actualBlob": actual_blob,
                                        }
                                    )
                                    base_ok = False

                        for target_path in sorted(targets_by_src.get(path, [])):
                            deltas = target_deltas.get(target_path, [])
                            owner_fid = target_owner[target_path][1]
                            expected_keys: dict[str, Any] = {}
                            removed_keys: set[str] = set()
                            prior_vals_by_key: dict[str, list[Any]] = {}

                            for delta in deltas:
                                d_prev_vals = delta.get("prevVals", {})
                                for k, v in delta["setKeys"].items():
                                    if k in d_prev_vals and d_prev_vals[k] != v:
                                        prior_vals_by_key.setdefault(k, []).append(d_prev_vals[k])
                                    if k in expected_keys and expected_keys[k] != v:
                                        prior_vals_by_key.setdefault(k, []).append(expected_keys[k])
                                    expected_keys[k] = v
                                    removed_keys.discard(k)
                                for k in delta["removedKeys"]:
                                    if k in expected_keys:
                                        prior_vals_by_key.setdefault(k, []).append(expected_keys.pop(k))
                                    elif k in d_prev_vals:
                                        prior_vals_by_key.setdefault(k, []).append(d_prev_vals[k])
                                    removed_keys.add(k)

                            target_obj, target_err = _read_tree_json_object(git_dir, cwd, ref_commit, target_path)
                            if target_err == "missing":
                                errors.append(
                                    {
                                        "kind": "refresh_translation_target_missing",
                                        "featureId": owner_fid,
                                        "path": path,
                                        "targetPath": target_path,
                                    }
                                )
                                continue
                            if target_err is not None or target_obj is None:
                                errors.append(
                                    {
                                        "kind": "refresh_translation_target_invalid",
                                        "featureId": owner_fid,
                                        "path": path,
                                        "targetPath": target_path,
                                        "detail": target_err,
                                    }
                                )
                                continue

                            target_ok = True
                            for k in sorted(expected_keys):
                                exp_val = expected_keys[k]
                                if k not in target_obj:
                                    errors.append(
                                        {
                                            "kind": "refresh_translation_key_missing",
                                            "featureId": owner_fid,
                                            "path": path,
                                            "targetPath": target_path,
                                            "key": k,
                                        }
                                    )
                                    target_ok = False
                                elif target_obj[k] != exp_val:
                                    if target_obj[k] in prior_vals_by_key.get(k, []):
                                        errors.append(
                                            {
                                                "kind": "refresh_translation_key_stale",
                                                "featureId": owner_fid,
                                                "path": path,
                                                "targetPath": target_path,
                                                "key": k,
                                            }
                                        )
                                    else:
                                        errors.append(
                                            {
                                                "kind": "refresh_translation_key_mismatch",
                                                "featureId": owner_fid,
                                                "path": path,
                                                "targetPath": target_path,
                                                "key": k,
                                            }
                                        )
                                    target_ok = False
                            for k in sorted(removed_keys):
                                if k in target_obj:
                                    errors.append(
                                        {
                                            "kind": "refresh_translation_key_not_deleted",
                                            "featureId": owner_fid,
                                            "path": path,
                                            "targetPath": target_path,
                                            "key": k,
                                        }
                                    )
                                    target_ok = False
                            if target_ok and base_ok:
                                verified_paths.append(target_path)
                        continue

                    if path in active_merged_paths:
                        merge_rec = active_merged_paths[path]
                        if merge_rec.get("replayedBlob") != expected_blob:
                            errors.append(
                                {
                                    "kind": "refresh_merged_replayed_blob_mismatch",
                                    "path": path,
                                    "expected": expected_blob,
                                    "recorded": merge_rec.get("replayedBlob"),
                                }
                            )
                            continue
                        if actual_blob is None:
                            errors.append(
                                {
                                    "kind": "refresh_file_missing",
                                    "path": path,
                                    "expectedBlob": merge_rec.get("nativeBlob"),
                                }
                            )
                            continue
                        pre_merge_blob = merge_rec.get("preMergeBlob")
                        if actual_blob in stale_blobs or (pre_merge_blob and actual_blob == pre_merge_blob):
                            errors.append(
                                {
                                    "kind": "refresh_file_stale",
                                    "path": path,
                                    "staleBlob": actual_blob,
                                    "expectedBlob": merge_rec.get("nativeBlob"),
                                }
                            )
                            continue
                        if actual_blob != merge_rec.get("nativeBlob"):
                            errors.append(
                                {
                                    "kind": "refresh_merged_file_mismatch",
                                    "path": path,
                                    "actualBlob": actual_blob,
                                    "expectedNativeBlob": merge_rec.get("nativeBlob"),
                                    "replayedBlob": expected_blob,
                                }
                            )
                            continue
                        exp_sha256 = merge_rec.get("nativeSha256")
                        if isinstance(exp_sha256, str):
                            actual_bytes = run_git(["show", f"{ref_commit}:{path}"], git_dir=git_dir, cwd=cwd).stdout
                            actual_sha256 = sha256_bytes(actual_bytes)
                            if actual_sha256 != exp_sha256:
                                errors.append(
                                    {
                                        "kind": "refresh_merged_sha256_mismatch",
                                        "path": path,
                                        "actualSha256": actual_sha256,
                                        "expectedSha256": exp_sha256,
                                    }
                                )
                                continue
                        verified_paths.append(path)
                        continue

                    if expected_blob is None:
                        if actual_blob is not None:
                            errors.append(
                                {
                                    "kind": "refresh_file_not_deleted",
                                    "path": path,
                                    "actualBlob": actual_blob,
                                }
                            )
                        else:
                            verified_paths.append(path)
                    else:
                        if actual_blob is None:
                            errors.append(
                                {
                                    "kind": "refresh_file_missing",
                                    "path": path,
                                    "expectedBlob": expected_blob,
                                }
                            )
                        elif actual_blob == expected_blob:
                            verified_paths.append(path)
                        elif actual_blob in stale_blobs:
                            errors.append(
                                {
                                    "kind": "refresh_file_stale",
                                    "path": path,
                                    "staleBlob": actual_blob,
                                    "expectedBlob": expected_blob,
                                }
                            )
                        else:
                            errors.append(
                                {
                                    "kind": "refresh_file_mismatch",
                                    "path": path,
                                    "actualBlob": actual_blob,
                                    "expectedBlob": expected_blob,
                                }
                            )

        tree_replay_verified = replay_ok and len(errors) == replay_errors_before

    return {
        "count": len(refreshes),
        "verified": len(errors) == 0,
        "treeReplayVerified": tree_replay_verified,
        "latestPatcherRevision": latest_patcher_rev,
        "refreshedFeatureIds": refreshed_feature_ids,
        "verifiedPaths": sorted(verified_paths),
        "verificationErrors": errors,
    }


def check_ongoing_drift(
    *,
    repo: Path,
    ref: str,
    patcher_repo: Path,
    patcher_ref: str = DEFAULT_PATCHER_REF,
    trusted_fork_ref: str | None = None,
    trusted_upstream_ref: str | None = None,
    import_anchor: str | None = None,
    replay: bool = True,
) -> dict[str, Any]:
    """Compare current patcher ref against imported feature hashes & original manifest fields."""

    def fail_early(kind: str, detail: str, **extra: Any) -> dict[str, Any]:
        return {
            "ok": False,
            "checkedRef": ref,
            "checkedCommit": None,
            "error": {"kind": kind, "detail": detail, **extra},
            "driftCount": 1,
            "added": [],
            "deleted": [],
            "changed": [],
        }

    try:
        git_dir, cwd = repo_git_args(repo)
        ref_commit = git_text(["rev-parse", f"{ref}^{{commit}}"], git_dir=git_dir, cwd=cwd)
    except Exception as exc:
        return fail_early("target_repo_or_ref_invalid", str(exc), repo=str(repo), ref=ref)

    try:
        manifest_raw = run_git(["show", f"{ref_commit}:{MANIFEST_PATH}"], git_dir=git_dir, cwd=cwd).stdout
        manifest = json.loads(manifest_raw.decode("utf-8"))
    except Exception as exc:
        return fail_early("manifest_missing_or_invalid", str(exc))

    if not isinstance(manifest, dict):
        return fail_early("manifest_missing_or_invalid", f"Expected JSON object in {MANIFEST_PATH}, got {type(manifest).__name__}")
    if manifest.get("schemaVersion") != MANIFEST_SCHEMA_VERSION:
        return fail_early(
            "schema_version_mismatch",
            f"Expected schemaVersion {MANIFEST_SCHEMA_VERSION}, got {manifest.get('schemaVersion')!r}",
        )
    if not isinstance(manifest.get("features"), list):
        return fail_early("invalid_manifest_section", "Expected 'features' list in manifest")

    try:
        current_patcher_rev, patcher_specs = load_patcher_specs(patcher_repo, patcher_ref)
    except Exception as exc:
        return fail_early("patcher_repo_or_ref_invalid", str(exc), patcherRepo=str(patcher_repo), patcherRef=patcher_ref)

    anchor_info, downstream, anchor_ctx = _verify_pinned_import(
        repo=repo,
        git_dir=git_dir,
        cwd=cwd,
        ref_commit=ref_commit,
        manifest=manifest,
        manifest_raw=manifest_raw,
        patcher_repo=patcher_repo,
        trusted_fork_ref=trusted_fork_ref,
        trusted_upstream_ref=trusted_upstream_ref,
        import_anchor=import_anchor,
        replay=replay,
    )

    refresh_info = _verify_refreshes(
        repo=repo,
        git_dir=git_dir,
        cwd=cwd,
        ref_commit=ref_commit,
        manifest=manifest,
        anchor_manifest=anchor_ctx["anchorManifest"],
        patcher_repo=patcher_repo,
        merge_tree=anchor_ctx["mergeTree"],
        upstream_tree=anchor_ctx["upstreamTree"],
        initial_tip_tree=anchor_ctx["initialTipTree"],
        import_specs=anchor_ctx["importSpecs"],
        baseline_feature_ids=anchor_ctx["baselineFeatureIds"],
        replay=replay,
    )

    imported_by_id: dict[str, dict[str, Any]] = {}
    manifest_errors: list[dict[str, Any]] = []
    for idx, feat in enumerate(manifest["features"]):
        if not isinstance(feat, dict) or not isinstance(feat.get("id"), str) or not feat["id"].strip():
            manifest_errors.append({"kind": "invalid_feature_entry", "index": idx})
            continue
        fid = feat["id"]
        if fid in imported_by_id:
            manifest_errors.append({"kind": "duplicate_imported_feature_id", "id": fid})
            continue
        imported_by_id[fid] = feat

    added: list[dict[str, Any]] = []
    deleted: list[dict[str, Any]] = []
    changed: list[dict[str, Any]] = []

    for pid in sorted(set(patcher_specs) - set(imported_by_id)):
        spec = patcher_specs[pid]
        added.append(
            {
                "id": pid,
                "version": spec.manifest.get("version"),
                "title": spec.manifest.get("title"),
                "patchJsonSha256": spec.patch_json_sha256,
                "changesPatchSha256": spec.changes_patch_sha256,
            }
        )

    for fid in sorted(set(imported_by_id) - set(patcher_specs)):
        feat = imported_by_id[fid]
        deleted.append({"id": fid, "version": feat.get("version"), "title": feat.get("title")})

    for fid in sorted(set(imported_by_id) & set(patcher_specs)):
        feat = imported_by_id[fid]
        spec = patcher_specs[fid]
        src = feat.get("source") if isinstance(feat.get("source"), dict) else {}
        reasons: list[dict[str, Any]] = []

        if src.get("changesPatchSha256") != spec.changes_patch_sha256:
            reasons.append(
                {
                    "kind": "changes_patch_sha256",
                    "imported": src.get("changesPatchSha256"),
                    "current": spec.changes_patch_sha256,
                }
            )
        if src.get("patchJsonSha256") != spec.patch_json_sha256:
            reasons.append(
                {
                    "kind": "patch_json_sha256",
                    "imported": src.get("patchJsonSha256"),
                    "current": spec.patch_json_sha256,
                }
            )

        # Compare all original manifest fields verbatim.
        all_manifest_keys = sorted((set(spec.manifest.keys()) | set(feat.keys())) - {"order", "source"})
        for key in all_manifest_keys:
            imp_val = feat.get(key)
            cur_val = spec.manifest.get(key)
            if key not in spec.manifest or key not in feat or imp_val != cur_val:
                reasons.append(
                    {
                        "kind": "manifest_field",
                        "field": key,
                        "imported": imp_val,
                        "current": cur_val,
                    }
                )

        if reasons:
            changed.append({"id": fid, "reasons": reasons})

    import_patcher_rev = anchor_info.get("importPatcherRevision")
    effective_patcher_rev = refresh_info.get("latestPatcherRevision") or import_patcher_rev
    feature_drift_count = len(added) + len(deleted) + len(changed)
    total_issues = (
        feature_drift_count
        + len(manifest_errors)
        + len(anchor_info["verificationErrors"])
        + len(refresh_info["verificationErrors"])
    )

    return {
        "ok": total_issues == 0,
        "checkedRef": ref,
        "checkedCommit": ref_commit,
        "patcher": {
            "ref": patcher_ref,
            "currentRevision": current_patcher_rev,
            "importedRevision": import_patcher_rev,
            "effectiveRevision": effective_patcher_rev,
            "revisionChanged": bool(effective_patcher_rev and current_patcher_rev != effective_patcher_rev),
            "featureCount": len(patcher_specs),
        },
        "importAnchor": anchor_info,
        "refresh": refresh_info,
        "featureDrift": {
            "driftCount": feature_drift_count,
            "added": added,
            "deleted": deleted,
            "changed": changed,
        },
        "manifestErrors": manifest_errors,
        "downstreamDivergence": downstream,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Compare current t3-patcher ref against Mipmap imported features and report downstream divergence."
    )
    parser.add_argument("--repo", default=None, help="Target Mipmap git repo (bare or non-bare; default: auto-detect)")
    parser.add_argument("--ref", default="HEAD", help="Target git ref to check (default: HEAD)")
    parser.add_argument("--patcher-repo", required=True, help="Path to supplied t3-patcher git repository")
    parser.add_argument("--patcher-ref", default=DEFAULT_PATCHER_REF, help="Patcher git ref (default: origin/main)")
    parser.add_argument("--import-anchor", default=None, help="Optional pinned import anchor commit/ref")
    parser.add_argument("--trusted-fork-ref", default=None, help="Optional trusted fork base ref/SHA")
    parser.add_argument("--trusted-upstream-ref", default=None, help="Optional trusted upstream base ref/SHA")
    parser.add_argument("--no-replay", action="store_true", help="Skip read-only tree replay of pinned import")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        repo = Path(args.repo).resolve() if args.repo else detect_default_repo()
        result = check_ongoing_drift(
            repo=repo,
            ref=args.ref,
            patcher_repo=Path(args.patcher_repo).resolve(),
            patcher_ref=args.patcher_ref,
            trusted_fork_ref=args.trusted_fork_ref,
            trusted_upstream_ref=args.trusted_upstream_ref,
            import_anchor=args.import_anchor,
            replay=not args.no_replay,
        )
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0 if result["ok"] else 1
    except (DriftError, ValueError, OSError, KeyError, TypeError) as exc:
        print(json.dumps({"ok": False, "error": {"kind": "runtime_error", "detail": str(exc)}}, indent=2))
        return 1


if __name__ == "__main__":
    sys.exit(main())
