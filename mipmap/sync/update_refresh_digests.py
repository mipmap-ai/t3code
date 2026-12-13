#!/usr/bin/env python3
"""Generate and verify native digest mappings for reviewed refresh entries in mipmap/features.json.

Computes exact replayedBlob, preMergeBlob, nativeBlob, and nativeSha256 values for any
shared files merged with downstream Mipmap changes, while verifying single-feature and
multi-feature moved translation catalogs against the real Git replay delta and refusing
to record stale blobs.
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

ZERO_SHA = "0" * 40


def _read_overlay_bytes(
    *,
    overlay_dir: Path,
    path: str,
    git_dir: Path | None,
    cwd: Path | None,
    base_commit: str,
    report_sha_by_path: dict[str, str],
) -> tuple[bytes | None, bool]:
    """Read file bytes from overlay_dir, falling back to base_commit when overlay_dir != base_repo."""
    overlay_file = overlay_dir / path
    if overlay_file.is_file():
        data = overlay_file.read_bytes()
        if path in report_sha_by_path and cd.sha256_bytes(data) != report_sha_by_path[path]:
            raise cd.DriftError(f"SHA-256 mismatch vs files-report.json for {path}")
        return data, True
    if cwd is not None and overlay_dir.resolve() == cwd.resolve():
        # Working tree IS the overlay: missing on disk means absent/deleted.
        return None, False
    probe = cd.run_git(["show", f"{base_commit}:{path}"], git_dir=git_dir, cwd=cwd, check=False)
    if probe.returncode != 0:
        return None, False
    data = probe.stdout
    if path in report_sha_by_path and cd.sha256_bytes(data) != report_sha_by_path[path]:
        raise cd.DriftError(f"SHA-256 mismatch vs files-report.json for {path}")
    return data, False


def _hash_bytes_blob(replay_repo: Path, data: bytes) -> str:
    return cd.run_git(["hash-object", "--stdin"], git_dir=replay_repo, input_bytes=data).stdout.decode("utf-8").strip()


def _verify_moved_target(
    *,
    overlay_dir: Path,
    git_dir: Path | None,
    cwd: Path | None,
    base_commit: str,
    dst_path: str,
    expected_set: dict[str, Any],
    removed_keys: set[str],
    report_sha_by_path: dict[str, str],
) -> None:
    dst_bytes, _ = _read_overlay_bytes(
        overlay_dir=overlay_dir,
        path=dst_path,
        git_dir=git_dir,
        cwd=cwd,
        base_commit=base_commit,
        report_sha_by_path=report_sha_by_path,
    )
    if dst_bytes is None:
        raise cd.DriftError(f"Moved translation target missing in overlay and base repo: {dst_path}")
    actual_obj = json.loads(dst_bytes.decode("utf-8"))
    if not isinstance(actual_obj, dict):
        raise cd.DriftError(f"Moved translation target must be a JSON object: {dst_path}")
    for k, exp_v in sorted(expected_set.items()):
        if k not in actual_obj or actual_obj[k] != exp_v:
            raise cd.DriftError(f"Translation key {k!r} mismatch in {dst_path}")
    for k in sorted(removed_keys):
        if k in actual_obj:
            raise cd.DriftError(f"Removed translation key {k!r} still present in {dst_path}")


def _replay_all_steps(
    *,
    base_repo: Path,
    manifest: dict[str, Any],
    patcher_repo: Path,
    max_idx: int,
    replay_repo: Path,
) -> list[dict[str, Any]]:
    merge_tree = manifest["bases"]["mergeTree"]
    initial_tip_tree = manifest["stackComparison"]["importedPatchesTipTree"]
    imp_rev = manifest["patcher"]["revision"]
    patcher_meta = manifest.get("patcher") if isinstance(manifest.get("patcher"), dict) else {}
    order_rule = patcher_meta.get("orderRule") if isinstance(patcher_meta.get("orderRule"), str) else None

    _, active_specs = cd.load_patcher_specs(patcher_repo, imp_rev)
    active_order = [
        f["id"]
        for f in manifest.get("features", [])
        if isinstance(f, dict) and isinstance(f.get("id"), str) and not cd._is_post_import_added_feature(f)
    ]

    refreshes = manifest.get("refreshes", [])
    prev_tree = initial_tip_tree
    prev_fid_trees: dict[str, tuple[str, str]] | None = None
    step_records: list[dict[str, Any]] = []

    for idx in range(max_idx + 1):
        entry = refreshes[idx]
        prev_active_specs = dict(active_specs)
        prev_active_order = list(active_order)
        step_rev = entry["patcherRevision"]
        _, step_specs = cd.load_patcher_specs(patcher_repo, step_rev)
        step_feature_ids: list[str] = []
        for f_entry in entry.get("features", []):
            fid = f_entry["id"]
            if fid not in step_feature_ids:
                step_feature_ids.append(fid)
            active_specs[fid] = step_specs[fid]
            if f_entry.get("action") == "add" and fid not in active_order:
                active_order.append(fid)
        active_order = cd._order_active_features(active_order, order_rule)

        cur_tree = merge_tree
        cur_fid_trees: dict[str, tuple[str, str]] = {}
        for fid in active_order:
            bt = cur_tree
            cur_tree = cd._replay_patch_tree(replay_repo, cur_tree, active_specs[fid].changes_patch_bytes)
            cur_fid_trees[fid] = (bt, cur_tree)

        if len(step_feature_ids) > 1 and prev_fid_trees is None:
            rebuilt: dict[str, tuple[str, str]] = {}
            t_cur = merge_tree
            for pfid in prev_active_order:
                p_bt = t_cur
                t_cur = cd._replay_patch_tree(replay_repo, t_cur, prev_active_specs[pfid].changes_patch_bytes)
                rebuilt[pfid] = (p_bt, t_cur)
            prev_fid_trees = rebuilt

        raw_diff = cd.run_git(
            ["diff-tree", "-r", "--no-renames", "--raw", prev_tree, cur_tree],
            git_dir=replay_repo,
        ).stdout.decode("utf-8")
        step_entries = cd._parse_raw_diff_tree(raw_diff)
        step_records.append(
            {
                "index": idx,
                "entry": entry,
                "prevTree": prev_tree,
                "curTree": cur_tree,
                "prevFidTrees": prev_fid_trees,
                "curFidTrees": cur_fid_trees,
                "stepFeatureIds": step_feature_ids,
                "stepEntries": step_entries,
                "stepPaths": sorted(d["path"] for d in step_entries),
            }
        )
        prev_tree = cur_tree
        prev_fid_trees = cur_fid_trees

    return step_records


def compute_refresh_native_digests_range(
    *,
    base_repo: Path,
    base_ref: str,
    overlay_dir: Path,
    manifest: dict[str, Any],
    patcher_repo: Path,
    from_index: int,
    to_index: int | None = None,
    files_report: Path | None = None,
) -> list[dict[str, Any]]:
    refreshes = manifest.get("refreshes")
    if not isinstance(refreshes, list) or not refreshes:
        raise cd.DriftError("Manifest has no 'refreshes' entries")
    start_idx = from_index if from_index >= 0 else len(refreshes) + from_index
    end_idx = (len(refreshes) - 1) if to_index is None else (to_index if to_index >= 0 else len(refreshes) + to_index)
    if start_idx < 0 or end_idx >= len(refreshes) or start_idx > end_idx:
        raise cd.DriftError(f"Invalid refresh index range {from_index}..{to_index} (len={len(refreshes)})")

    report_sha_by_path: dict[str, str] = {}
    if files_report is not None:
        report_data = json.loads(files_report.read_text(encoding="utf-8"))
        for item in report_data.get("files", []):
            if isinstance(item, dict) and isinstance(item.get("path"), str) and isinstance(item.get("sha256"), str):
                report_sha_by_path[item["path"]] = item["sha256"]

    git_dir, cwd = cd.repo_git_args(base_repo)
    base_commit = cd.git_text(["rev-parse", f"{base_ref}^{{commit}}"], git_dir=git_dir, cwd=cwd)
    upstream_commit = (manifest.get("bases") or {}).get("upstream", {}).get("commit")

    with tempfile.TemporaryDirectory(prefix="mipmap-digest-helper-") as tmpdir:
        replay_repo = cd.init_replay_bare_repo(base_repo, Path(tmpdir))
        step_records = _replay_all_steps(
            base_repo=base_repo,
            manifest=manifest,
            patcher_repo=patcher_repo,
            max_idx=end_idx,
            replay_repo=replay_repo,
        )

        # Determine the last step in [start_idx..end_idx] that touches each path.
        last_touch_idx: dict[str, int] = {}
        all_range_paths: set[str] = set()
        for rec in step_records[start_idx : end_idx + 1]:
            for p in rec["stepPaths"]:
                last_touch_idx[p] = rec["index"]
                all_range_paths.add(p)

        all_sorted_paths = sorted(all_range_paths)
        pre_merge_blobs = cd._read_tree_blobs(git_dir, cwd, f"{base_commit}^{{tree}}", all_sorted_paths)
        upstream_blobs = (
            cd._read_tree_blobs(git_dir, cwd, f"{upstream_commit}^{{tree}}", all_sorted_paths)
            if isinstance(upstream_commit, str) and upstream_commit.strip()
            else None
        )

        # Track cumulative moved translation deltas per (src_path, fid) -> dst_path across steps up to end_idx.
        moved_by_feature: dict[tuple[str, str], str] = {}
        target_expected_set: dict[str, dict[str, Any]] = {}
        target_removed_keys: dict[str, set[str]] = {}
        moved_src_paths: set[str] = set()

        # Seed prior movedTranslations from steps before start_idx.
        for rec in step_records[:start_idx]:
            entry_moved = rec["entry"].get("movedTranslations")
            if isinstance(entry_moved, dict):
                for src_path, dst_spec in entry_moved.items():
                    per_fid, attr_err = cd._compute_step_json_deltas(
                        replay_repo=replay_repo,
                        src_path=src_path,
                        prev_tree=rec["prevTree"],
                        cur_tree=rec["curTree"],
                        step_feature_ids=rec["stepFeatureIds"],
                        prev_fid_trees=rec["prevFidTrees"],
                        cur_fid_trees=rec["curFidTrees"],
                    )
                    if attr_err is not None:
                        continue
                    owners = sorted(per_fid.keys())
                    fid_to_dst = {owners[0]: dst_spec} if isinstance(dst_spec, str) and len(owners) == 1 else (
                        dict(dst_spec) if isinstance(dst_spec, dict) else {}
                    )
                    for fid, dst_path in fid_to_dst.items():
                        moved_src_paths.add(src_path)
                        moved_by_feature[(src_path, fid)] = dst_path
                        fdelta = per_fid.get(fid, {"setKeys": {}, "removedKeys": set()})
                        t_set = target_expected_set.setdefault(dst_path, {})
                        t_rem = target_removed_keys.setdefault(dst_path, set())
                        for k, v in fdelta["setKeys"].items():
                            t_set[k] = v
                            t_rem.discard(k)
                        for k in fdelta["removedKeys"]:
                            t_set.pop(k, None)
                            t_rem.add(k)

        results: list[dict[str, Any]] = []
        for rec in step_records[start_idx : end_idx + 1]:
            idx = rec["index"]
            target_entry = rec["entry"]
            step_entries = rec["stepEntries"]
            step_paths = rec["stepPaths"]
            moved_translations: dict[str, Any] = dict(target_entry.get("movedTranslations") or {})
            existing_merged: dict[str, dict[str, Any]] = dict(target_entry.get("mergedPaths") or {})

            merged_paths: dict[str, dict[str, Any]] = {}
            exact_paths: list[str] = []
            superseded_paths: list[str] = []
            verified_moved: dict[str, Any] = {}

            for entry_diff in step_entries:
                path = entry_diff["path"]
                old_blob = entry_diff["oldBlob"]
                new_blob = entry_diff["newBlob"]
                is_deleted = entry_diff["status"] == "D" or new_blob == ZERO_SHA

                if path in moved_translations or path in moved_src_paths:
                    per_fid, attr_err = cd._compute_step_json_deltas(
                        replay_repo=replay_repo,
                        src_path=path,
                        prev_tree=rec["prevTree"],
                        cur_tree=rec["curTree"],
                        step_feature_ids=rec["stepFeatureIds"],
                        prev_fid_trees=rec["prevFidTrees"],
                        cur_fid_trees=rec["curFidTrees"],
                    )
                    if attr_err is not None:
                        raise cd.DriftError(f"Failed to attribute moved translation {path} at step {idx}: {attr_err}")
                    owners = sorted(per_fid.keys())
                    if path in moved_translations:
                        dst_spec = moved_translations[path]
                        if isinstance(dst_spec, str):
                            if len(owners) != 1:
                                raise cd.DriftError(
                                    f"Ambiguous moved translation owners for {path} at step {idx}: {owners}"
                                )
                            fid_to_dst = {owners[0]: dst_spec}
                        elif isinstance(dst_spec, dict):
                            if set(dst_spec.keys()) != set(owners):
                                raise cd.DriftError(
                                    f"Moved translation owner mismatch for {path} at step {idx}: "
                                    f"declared={sorted(dst_spec.keys())} actual={owners}"
                                )
                            fid_to_dst = dict(dst_spec)
                        else:
                            raise cd.DriftError(f"Invalid movedTranslations entry for {path} at step {idx}")
                    else:
                        if not owners or not all((path, fid) in moved_by_feature for fid in owners):
                            raise cd.DriftError(
                                f"Unreviewed moved translation touch for {path} at step {idx} (owners={owners})"
                            )
                        fid_to_dst = {fid: moved_by_feature[(path, fid)] for fid in owners}

                    for fid, dst_path in sorted(fid_to_dst.items()):
                        moved_src_paths.add(path)
                        moved_by_feature[(path, fid)] = dst_path
                        fdelta = per_fid[fid]
                        t_set = target_expected_set.setdefault(dst_path, {})
                        t_rem = target_removed_keys.setdefault(dst_path, set())
                        for k, v in fdelta["setKeys"].items():
                            t_set[k] = v
                            t_rem.discard(k)
                        for k in fdelta["removedKeys"]:
                            t_set.pop(k, None)
                            t_rem.add(k)

                    if path in moved_translations:
                        verified_moved[path] = (
                            moved_translations[path]
                            if isinstance(moved_translations[path], str)
                            else dict(sorted(fid_to_dst.items()))
                        )
                    continue

                # Non-moved path: only record mergedPaths on the last step touching this path in range.
                if last_touch_idx[path] != idx:
                    superseded_paths.append(path)
                    continue

                native_bytes, _ = _read_overlay_bytes(
                    overlay_dir=overlay_dir,
                    path=path,
                    git_dir=git_dir,
                    cwd=cwd,
                    base_commit=base_commit,
                    report_sha_by_path=report_sha_by_path,
                )
                if is_deleted:
                    if native_bytes is not None:
                        raise cd.DriftError(f"Deleted refresh file still present in overlay: {path}")
                    exact_paths.append(path)
                    continue

                if native_bytes is None:
                    raise cd.DriftError(f"Required refresh file missing from overlay and base repo: {path}")
                native_sha256 = cd.sha256_bytes(native_bytes)
                native_blob = _hash_bytes_blob(replay_repo, native_bytes)

                if native_blob == new_blob:
                    exact_paths.append(path)
                else:
                    pre_blob = pre_merge_blobs.get(path)
                    if native_blob == old_blob or (pre_blob is not None and native_blob == pre_blob):
                        raise cd.DriftError(f"Refusing to record stale native blob for {path}: {native_blob}")
                    rec_out: dict[str, Any] = {
                        "replayedBlob": new_blob,
                        "nativeBlob": native_blob,
                        "nativeSha256": native_sha256,
                    }
                    if pre_blob is not None:
                        rec_out["preMergeBlob"] = pre_blob
                    prior_reason = existing_merged.get(path, {}).get("reason")
                    rec_out["reason"] = (
                        prior_reason
                        if isinstance(prior_reason, str) and prior_reason.strip()
                        else "Merged upstream patch changes with downstream Mipmap customization."
                    )
                    merged_paths[path] = rec_out

            results.append(
                {
                    "refreshIndex": idx,
                    "replayedTree": rec["curTree"],
                    "updatedPaths": step_paths,
                    "exactPaths": sorted(exact_paths),
                    "supersededPaths": sorted(superseded_paths),
                    "movedTranslations": dict(sorted(verified_moved.items())),
                    "mergedPaths": dict(sorted(merged_paths.items())),
                }
            )

        # Verify all moved translation targets and upstream baselines once cumulative deltas are built.
        for dst_path in sorted(target_expected_set.keys()):
            _verify_moved_target(
                overlay_dir=overlay_dir,
                git_dir=git_dir,
                cwd=cwd,
                base_commit=base_commit,
                dst_path=dst_path,
                expected_set=target_expected_set[dst_path],
                removed_keys=target_removed_keys.get(dst_path, set()),
                report_sha_by_path=report_sha_by_path,
            )

        if upstream_blobs is not None:
            for src_path in sorted(moved_src_paths & all_range_paths):
                base_bytes, _ = _read_overlay_bytes(
                    overlay_dir=overlay_dir,
                    path=src_path,
                    git_dir=git_dir,
                    cwd=cwd,
                    base_commit=base_commit,
                    report_sha_by_path=report_sha_by_path,
                )
                effective_base_blob = _hash_bytes_blob(replay_repo, base_bytes) if base_bytes is not None else None
                expected_base_blob = upstream_blobs.get(src_path)
                if effective_base_blob != expected_base_blob:
                    raise cd.DriftError(
                        f"Native base translation catalog {src_path} ({effective_base_blob}) "
                        f"does not match trusted upstream baseline ({expected_base_blob})"
                    )

        return results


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
    results = compute_refresh_native_digests_range(
        base_repo=base_repo,
        base_ref=base_ref,
        overlay_dir=overlay_dir,
        manifest=manifest,
        patcher_repo=patcher_repo,
        from_index=refresh_index,
        to_index=refresh_index,
        files_report=files_report,
    )
    out = dict(results[0])
    out.pop("supersededPaths", None)
    return out


def _apply_result_to_entry(entry: dict[str, Any], result: dict[str, Any]) -> None:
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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Compute and verify native digest mappings for reviewed refreshes in mipmap/features.json."
    )
    parser.add_argument("--base-repo", required=True, help="Base Mipmap git repository (e.g. integration)")
    parser.add_argument("--base-ref", default="HEAD", help="Base git ref (default: HEAD)")
    parser.add_argument(
        "--overlay-dir",
        default=None,
        help="Assembled native overlay directory (defaults to --base-repo working tree)",
    )
    parser.add_argument("--manifest", required=True, help="Path to mipmap/features.json")
    parser.add_argument("--patcher-repo", required=True, help="Path to t3-patcher git repository")
    parser.add_argument("--refresh-index", type=int, default=-1, help="Single refresh entry index to update (default: -1)")
    parser.add_argument(
        "--from-index",
        type=int,
        default=None,
        help="Finalize a contiguous range of refreshes starting at this index through --to-index (default: last).",
    )
    parser.add_argument("--to-index", type=int, default=None, help="Inclusive end index for --from-index.")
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
        base_repo = Path(args.base_repo).resolve()
        overlay_dir = Path(args.overlay_dir).resolve() if args.overlay_dir else base_repo
        manifest_path = Path(args.manifest).resolve()
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        files_report = Path(args.files_report).resolve() if args.files_report else None

        if args.from_index is not None:
            results = compute_refresh_native_digests_range(
                base_repo=base_repo,
                base_ref=args.base_ref,
                overlay_dir=overlay_dir,
                manifest=manifest,
                patcher_repo=Path(args.patcher_repo).resolve(),
                from_index=args.from_index,
                to_index=args.to_index,
                files_report=files_report,
            )
            if args.write:
                for res in results:
                    _apply_result_to_entry(manifest["refreshes"][res["refreshIndex"]], res)
                manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            print(json.dumps({"ok": True, "results": results}, indent=2, ensure_ascii=False))
            return 0

        result = compute_refresh_native_digests(
            base_repo=base_repo,
            base_ref=args.base_ref,
            overlay_dir=overlay_dir,
            manifest=manifest,
            patcher_repo=Path(args.patcher_repo).resolve(),
            refresh_index=args.refresh_index,
            files_report=files_report,
        )
        if args.write:
            _apply_result_to_entry(manifest["refreshes"][result["refreshIndex"]], result)
            manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({"ok": True, **result}, indent=2, ensure_ascii=False))
        return 0
    except (cd.DriftError, ValueError, OSError, KeyError, TypeError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1


if __name__ == "__main__":
    sys.exit(main())
