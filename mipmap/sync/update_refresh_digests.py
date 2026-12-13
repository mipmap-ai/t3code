#!/usr/bin/env python3
"""Generate and verify native digest mappings for reviewed refresh entries in mipmap/features.json.

Computes exact replayedBlob, preMergeBlob, nativeBlob, and nativeSha256 values for any
shared files merged with downstream Mipmap changes, while verifying moved translation
catalogs against the real Git replay delta and refusing to record stale blobs.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path
from typing import Any

SYNC_DIR = Path(__file__).resolve().parent
if str(SYNC_DIR) not in sys.path:
    sys.path.insert(0, str(SYNC_DIR))

import check_drift as cd  # noqa: E402


def compute_refresh_native_digests(
    *,
    base_repo: Path,
    base_ref: str,
    overlay_dir: Path,
    manifest: dict[str, Any],
    patcher_repo: Path,
    refresh_index: int = -1,
    files_report: Path | None = None,
) -> dict[str, Any]:
    refreshes = manifest.get("refreshes")
    if not isinstance(refreshes, list) or not refreshes:
        raise cd.DriftError("Manifest has no 'refreshes' entries")
    target_idx = refresh_index if refresh_index >= 0 else len(refreshes) + refresh_index
    if target_idx < 0 or target_idx >= len(refreshes):
        raise cd.DriftError(f"Refresh index {refresh_index} out of range (len={len(refreshes)})")

    report_sha_by_path: dict[str, str] = {}
    if files_report is not None:
        report_data = json.loads(files_report.read_text(encoding="utf-8"))
        for item in report_data.get("files", []):
            if isinstance(item, dict) and isinstance(item.get("path"), str) and isinstance(item.get("sha256"), str):
                report_sha_by_path[item["path"]] = item["sha256"]

    git_dir, cwd = cd.repo_git_args(base_repo)
    base_commit = cd.git_text(["rev-parse", f"{base_ref}^{{commit}}"], git_dir=git_dir, cwd=cwd)
    merge_tree = manifest["bases"]["mergeTree"]
    initial_tip_tree = manifest["stackComparison"]["importedPatchesTipTree"]
    imp_rev = manifest["patcher"]["revision"]

    _, active_specs = cd.load_patcher_specs(patcher_repo, imp_rev)
    active_order = [
        f["id"]
        for f in manifest.get("features", [])
        if isinstance(f, dict) and isinstance(f.get("id"), str) and not cd._is_post_import_added_feature(f)
    ]

    with tempfile.TemporaryDirectory(prefix="mipmap-digest-helper-") as tmpdir:
        replay_repo = cd.init_replay_bare_repo(base_repo, Path(tmpdir))
        prev_tree = initial_tip_tree
        target_prev_tree: str | None = None
        target_cur_tree: str | None = None

        for idx, entry in enumerate(refreshes):
            step_rev = entry["patcherRevision"]
            _, step_specs = cd.load_patcher_specs(patcher_repo, step_rev)
            for f_entry in entry.get("features", []):
                fid = f_entry["id"]
                active_specs[fid] = step_specs[fid]
                if f_entry.get("action") == "add" and fid not in active_order:
                    active_order.append(fid)

            cur_tree = merge_tree
            for fid in active_order:
                cur_tree = cd._replay_patch_tree(replay_repo, cur_tree, active_specs[fid].changes_patch_bytes)

            if idx == target_idx:
                target_prev_tree = prev_tree
                target_cur_tree = cur_tree
                break
            prev_tree = cur_tree

        assert target_prev_tree is not None and target_cur_tree is not None
        raw_diff = cd.run_git(
            ["diff-tree", "-r", "--no-renames", "--raw", target_prev_tree, target_cur_tree],
            git_dir=replay_repo,
        ).stdout.decode("utf-8")
        step_entries = cd._parse_raw_diff_tree(raw_diff)
        step_paths = sorted(d["path"] for d in step_entries)

        target_entry = refreshes[target_idx]
        moved_translations: dict[str, str] = dict(target_entry.get("movedTranslations") or {})
        existing_merged: dict[str, dict[str, Any]] = dict(target_entry.get("mergedPaths") or {})
        pre_merge_blobs = cd._read_tree_blobs(git_dir, cwd, f"{base_commit}^{{tree}}", step_paths)
        upstream_commit = (manifest.get("bases") or {}).get("upstream", {}).get("commit")
        upstream_blobs = (
            cd._read_tree_blobs(git_dir, cwd, f"{upstream_commit}^{{tree}}", step_paths)
            if isinstance(upstream_commit, str) and upstream_commit.strip()
            else None
        )

        merged_paths: dict[str, dict[str, Any]] = {}
        exact_paths: list[str] = []
        verified_moved: dict[str, str] = {}

        for entry_diff in step_entries:
            path = entry_diff["path"]
            old_blob = entry_diff["oldBlob"]
            new_blob = entry_diff["newBlob"]

            if path in moved_translations:
                dst_path = moved_translations[path]
                dst_file = overlay_dir / dst_path
                if dst_file.is_file():
                    dst_bytes = dst_file.read_bytes()
                else:
                    probe_dst = cd.run_git(["show", f"{base_commit}:{dst_path}"], git_dir=git_dir, cwd=cwd, check=False)
                    if probe_dst.returncode != 0:
                        raise cd.DriftError(f"Moved translation target missing in overlay and base repo: {dst_path}")
                    dst_bytes = probe_dst.stdout
                if dst_path in report_sha_by_path and cd.sha256_bytes(dst_bytes) != report_sha_by_path[dst_path]:
                    raise cd.DriftError(f"SHA-256 mismatch vs files-report.json for {dst_path}")
                old_obj, old_err = cd._read_tree_json_object(replay_repo, None, target_prev_tree, path)
                new_obj, new_err = cd._read_tree_json_object(replay_repo, None, target_cur_tree, path)
                if old_err == "missing":
                    old_obj = {}
                    old_err = None
                if old_err is not None or new_err is not None or old_obj is None or new_obj is None:
                    raise cd.DriftError(f"Invalid source translation JSON for {path}: {old_err or new_err}")
                expected_delta = {k: v for k, v in new_obj.items() if k not in old_obj or old_obj[k] != v}
                removed_keys = [k for k in old_obj if k not in new_obj]
                actual_obj = json.loads(dst_bytes.decode("utf-8"))
                if not isinstance(actual_obj, dict):
                    raise cd.DriftError(f"Moved translation target must be a JSON object: {dst_path}")
                for k, exp_v in expected_delta.items():
                    if k not in actual_obj or actual_obj[k] != exp_v:
                        raise cd.DriftError(f"Translation key {k!r} mismatch in {dst_path}")
                for k in removed_keys:
                    if k in actual_obj:
                        raise cd.DriftError(f"Removed translation key {k!r} still present in {dst_path}")
                if upstream_blobs is not None:
                    overlay_base = overlay_dir / path
                    effective_base_blob = (
                        cd.git_text(["hash-object", str(overlay_base)], git_dir=replay_repo)
                        if overlay_base.is_file()
                        else pre_merge_blobs.get(path)
                    )
                    expected_base_blob = upstream_blobs.get(path)
                    if effective_base_blob != expected_base_blob:
                        raise cd.DriftError(
                            f"Native base translation catalog {path} ({effective_base_blob}) "
                            f"does not match trusted upstream baseline ({expected_base_blob})"
                        )
                verified_moved[path] = dst_path
                continue

            overlay_file = overlay_dir / path
            if overlay_file.is_file():
                native_bytes = overlay_file.read_bytes()
                native_sha256 = cd.sha256_bytes(native_bytes)
                if path in report_sha_by_path and native_sha256 != report_sha_by_path[path]:
                    raise cd.DriftError(f"SHA-256 mismatch vs files-report.json for {path}")
                native_blob = cd.git_text(["hash-object", str(overlay_file)], git_dir=replay_repo)
            else:
                native_blob = pre_merge_blobs.get(path)
                if native_blob is None:
                    raise cd.DriftError(f"Required refresh file missing from overlay and base repo: {path}")
                native_bytes = cd.run_git(["show", f"{base_commit}:{path}"], git_dir=git_dir, cwd=cwd).stdout
                native_sha256 = cd.sha256_bytes(native_bytes)

            if native_blob == new_blob:
                exact_paths.append(path)
            else:
                pre_blob = pre_merge_blobs.get(path)
                if native_blob == old_blob or (pre_blob is not None and native_blob == pre_blob):
                    raise cd.DriftError(f"Refusing to record stale native blob for {path}: {native_blob}")
                rec: dict[str, Any] = {
                    "replayedBlob": new_blob,
                    "nativeBlob": native_blob,
                    "nativeSha256": native_sha256,
                }
                if pre_blob is not None:
                    rec["preMergeBlob"] = pre_blob
                prior_reason = existing_merged.get(path, {}).get("reason")
                rec["reason"] = (
                    prior_reason
                    if isinstance(prior_reason, str) and prior_reason.strip()
                    else "Merged upstream patch changes with downstream Mipmap customization."
                )
                merged_paths[path] = rec

        return {
            "refreshIndex": target_idx,
            "replayedTree": target_cur_tree,
            "updatedPaths": step_paths,
            "exactPaths": sorted(exact_paths),
            "movedTranslations": dict(sorted(verified_moved.items())),
            "mergedPaths": dict(sorted(merged_paths.items())),
        }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Compute and verify native digest mappings for reviewed refreshes in mipmap/features.json."
    )
    parser.add_argument("--base-repo", required=True, help="Base Mipmap git repository (e.g. integration)")
    parser.add_argument("--base-ref", default="HEAD", help="Base git ref (default: HEAD)")
    parser.add_argument("--overlay-dir", required=True, help="Assembled native overlay directory (e.g. loops/files)")
    parser.add_argument("--manifest", required=True, help="Path to mipmap/features.json")
    parser.add_argument("--patcher-repo", required=True, help="Path to t3-patcher git repository")
    parser.add_argument("--refresh-index", type=int, default=-1, help="Refresh entry index to update (default: -1)")
    parser.add_argument("--files-report", default=None, help="Optional sibling files-report.json to cross-check SHA-256")
    parser.add_argument(
        "--write",
        action="store_true",
        help="Write updated replayedTree/updatedPaths/movedTranslations/mergedPaths into manifest",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        manifest_path = Path(args.manifest).resolve()
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        result = compute_refresh_native_digests(
            base_repo=Path(args.base_repo).resolve(),
            base_ref=args.base_ref,
            overlay_dir=Path(args.overlay_dir).resolve(),
            manifest=manifest,
            patcher_repo=Path(args.patcher_repo).resolve(),
            refresh_index=args.refresh_index,
            files_report=Path(args.files_report).resolve() if args.files_report else None,
        )
        if args.write:
            entry = manifest["refreshes"][result["refreshIndex"]]
            entry["replayedTree"] = result["replayedTree"]
            entry["updatedPaths"] = result["updatedPaths"]
            if result["movedTranslations"]:
                entry["movedTranslations"] = result["movedTranslations"]
            else:
                entry.pop("movedTranslations", None)
            if result["mergedPaths"]:
                entry["mergedPaths"] = result["mergedPaths"]
            else:
                entry.pop("mergedPaths", None)
            manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({"ok": True, **result}, indent=2, ensure_ascii=False))
        return 0
    except (cd.DriftError, ValueError, OSError, KeyError, TypeError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1


if __name__ == "__main__":
    sys.exit(main())
