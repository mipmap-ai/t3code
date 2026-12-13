#!/usr/bin/env python3
"""Generate tracked upstream-to-feature path ownership map from baseline patch diffs."""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
import shlex
import subprocess
import sys
from collections import defaultdict
from typing import Any

SCHEMA_VERSION = 1

DEV_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_SOURCE_REPO = DEV_DIR.parent.parent
DEFAULT_OUTPUT = DEV_DIR / "ownership-map.json"

SHARED_INFRA_EXACT_PATHS = sorted(
    {
        ".pnpmfile.cjs",
        "knip.jsonc",
        "package.json",
        "patcher/check.mjs",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "scripts/check-changed-command.ts",
        "scripts/check-changed.ts",
        "scripts/i18n-check.ts",
        "scripts/test-cached.ts",
        "t3.json",
        "third-party-licenses.config.json",
        "tsconfig.base.json",
        "tsconfig.effect.json",
        "vite.config.ts",
    }
)

SHARED_INFRA_PREFIXES = sorted(
    {
        ".cargo/",
        ".github/",
        "infra/",
        "mipmap/",
        "native/",
        "oxlint-plugin-t3code/",
        "packaging/",
    }
)

SHARED_INFRA_BASENAME_GLOBS = sorted(
    {
        "package.json",
        "tsconfig*.json",
        "vite.config.*",
        "vitest.config.*",
    }
)

# Explicit semantic feature dependencies that are not always visible as direct
# imports between exclusively-added files (e.g., runtime event/alert coupling).
EXPLICIT_FEATURE_DEPENDENCIES: dict[str, list[str]] = {
    "notification-center": ["picks"],
}

IMPORT_RE = re.compile(r"""(?:from|import)\s+["']([^"']+)["']""")
CODE_SUFFIXES = {".ts", ".tsx", ".js", ".mjs", ".cjs"}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _read_patcher_file(
    patcher_root: pathlib.Path,
    rel_path: str,
    patcher_ref: str | None,
) -> bytes:
    if patcher_ref is None:
        full = patcher_root / rel_path
        if not full.is_file():
            raise FileNotFoundError(f"Missing patcher file: {full}")
        return full.read_bytes()
    res = subprocess.run(
        ["git", "-C", str(patcher_root), "show", f"{patcher_ref}:{rel_path}"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace").strip()
        raise FileNotFoundError(f"Missing {patcher_ref}:{rel_path} in {patcher_root}: {err}")
    return res.stdout


def _unquote_git_path(raw: str) -> str:
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        inner = raw[1:-1]
        return bytes(inner, "utf-8").decode("unicode_escape")
    return raw


def _strip_ab_prefix(path_str: str) -> str:
    if path_str in ("/dev/null", "dev/null"):
        return ""
    if path_str.startswith(("a/", "b/")):
        return path_str[2:]
    return path_str


def parse_patch_diff_paths(diff_text: str) -> tuple[list[str], list[str]]:
    """Return (all_touched_paths, newly_added_paths) parsed from a unified git diff."""
    touched: set[str] = set()
    added: set[str] = set()
    lines = diff_text.splitlines()
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        if line.startswith("diff --git "):
            rest = line[len("diff --git ") :]
            try:
                parts = shlex.split(rest)
            except ValueError:
                parts = rest.split()
            a_path = _strip_ab_prefix(_unquote_git_path(parts[0])) if len(parts) >= 1 else ""
            b_path = _strip_ab_prefix(_unquote_git_path(parts[1])) if len(parts) >= 2 else ""
            is_new = False
            j = i + 1
            while j < n and not lines[j].startswith("diff --git "):
                header = lines[j]
                if header.startswith("new file mode "):
                    is_new = True
                elif header == "--- /dev/null":
                    is_new = True
                elif header.startswith("rename from "):
                    rf = _unquote_git_path(header[len("rename from ") :])
                    if rf:
                        a_path = rf
                elif header.startswith("rename to "):
                    rt = _unquote_git_path(header[len("rename to ") :])
                    if rt:
                        b_path = rt
                elif header.startswith("@@ "):
                    break
                j += 1
            if a_path:
                touched.add(a_path)
            if b_path:
                touched.add(b_path)
                if is_new:
                    added.add(b_path)
            i = j
            continue
        i += 1
    return sorted(touched), sorted(added)


SHELL_META_TOKENS = ("&&", "||", ";", "|", ">", "<", "`", "$", "(", ")")


def _parse_plain_file_targets(rest: str) -> list[str] | None:
    if any(tok in rest for tok in SHELL_META_TOKENS):
        return None
    try:
        tokens = shlex.split(rest)
    except ValueError:
        return None
    if not tokens or any(not tok or tok.startswith("-") for tok in tokens):
        return None
    return sorted(set(tokens))


def normalize_check_run(run_cmd: str) -> dict[str, Any]:
    """Parse a patch.json check command into a canonical descriptor."""
    stripped = run_cmd.strip()
    prefix = '. "$T3_PATCHER_ENV" && '
    inner = stripped[len(prefix) :].strip() if stripped.startswith(prefix) else stripped

    if inner == "node patcher/check.mjs i18n":
        return {
            "kind": "i18n",
            "targets": ["i18n"],
            "command": inner,
        }
    if inner.startswith("node patcher/check.mjs vitest "):
        files = _parse_plain_file_targets(inner[len("node patcher/check.mjs vitest ") :])
        if files is not None:
            return {
                "kind": "vitest",
                "targets": files,
                "command": inner,
            }
    if inner.startswith("pnpm --dir apps/mobile exec vp test run "):
        files = _parse_plain_file_targets(
            inner[len("pnpm --dir apps/mobile exec vp test run ") :]
        )
        if files is not None:
            return {
                "kind": "mobile-vitest",
                "targets": files,
                "command": inner,
            }
    return {
        "kind": "raw",
        "targets": [inner],
        "command": inner,
    }


def _resolve_relative_import(from_file: str, spec: str) -> str:
    base_dir = str(pathlib.PurePosixPath(from_file).parent)
    parts: list[str] = []
    for part in f"{base_dir}/{spec}".split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if parts:
                parts.pop()
        else:
            parts.append(part)
    norm = "/".join(parts)
    for ext in CODE_SUFFIXES:
        if norm.endswith(ext):
            norm = norm[: -len(ext)]
            break
    return norm


def discover_direct_import_deps(
    source_repo: pathlib.Path,
    added_by_feature: dict[str, list[str]],
) -> dict[str, set[str]]:
    """Find feature A -> feature B edges where an A-added file imports a B-added file."""
    stem_to_owner: dict[str, str] = {}
    for fid, paths in added_by_feature.items():
        for rel in paths:
            p = pathlib.PurePosixPath(rel)
            if p.suffix in CODE_SUFFIXES:
                stem_to_owner[str(p.with_suffix(""))] = fid

    deps: dict[str, set[str]] = defaultdict(set)
    for fid, paths in added_by_feature.items():
        for rel in paths:
            full = source_repo / rel
            if not full.is_file() or full.suffix not in CODE_SUFFIXES:
                continue
            text = full.read_text(encoding="utf-8", errors="replace")
            for match in IMPORT_RE.finditer(text):
                spec = match.group(1)
                if not spec.startswith("."):
                    continue
                norm = _resolve_relative_import(rel, spec)
                for candidate in (norm, f"{norm}/index"):
                    target_owner = stem_to_owner.get(candidate)
                    if target_owner and target_owner != fid:
                        deps[fid].add(target_owner)
    return deps


def build_ownership_map(
    patcher_root: pathlib.Path,
    source_repo: pathlib.Path | None = None,
    patcher_ref: str | None = None,
) -> dict[str, Any]:
    index_bytes = _read_patcher_file(patcher_root, "patches/index.json", patcher_ref)
    index_data = json.loads(index_bytes.decode("utf-8"))
    patch_entries = index_data.get("patches", [])
    if not isinstance(patch_entries, list) or not patch_entries:
        raise ValueError(f"No patches listed in patches/index.json at {patcher_root}")

    features: dict[str, dict[str, Any]] = {}
    path_to_owners: dict[str, set[str]] = defaultdict(set)
    added_by_feature: dict[str, list[str]] = {}

    for entry in patch_entries:
        fid = entry["id"]
        patch_json_rel = f"patches/{fid}/patch.json"
        diff_rel = f"patches/{fid}/changes.patch"
        patch_json_bytes = _read_patcher_file(patcher_root, patch_json_rel, patcher_ref)
        diff_bytes = _read_patcher_file(patcher_root, diff_rel, patcher_ref)

        manifest = json.loads(patch_json_bytes.decode("utf-8"))
        diff_text = diff_bytes.decode("utf-8", errors="replace")
        owned_paths, added_paths = parse_patch_diff_paths(diff_text)

        # Include native per-feature split translation catalogs so routine i18n edits stay targeted.
        if source_repo is not None and source_repo.is_dir():
            native_i18n_paths: set[str] = set()
            for app_name in ("web", "mobile"):
                feat_i18n_dir = source_repo / "apps" / app_name / "src" / "i18n" / "features" / fid
                if feat_i18n_dir.is_dir():
                    for json_file in sorted(feat_i18n_dir.glob("*.json")):
                        if json_file.is_file():
                            native_i18n_paths.add(json_file.relative_to(source_repo).as_posix())
            if native_i18n_paths:
                owned_paths = sorted(set(owned_paths) | native_i18n_paths)
                added_paths = sorted(set(added_paths) | native_i18n_paths)

        added_by_feature[fid] = added_paths

        for rel in owned_paths:
            path_to_owners[rel].add(fid)

        checks_out = []
        uses_journey_kit = False
        for chk in manifest.get("checks", []):
            run_cmd = chk["run"]
            if "patcher/check.mjs" in run_cmd:
                uses_journey_kit = True
            parsed = normalize_check_run(run_cmd)
            checks_out.append(
                {
                    "name": chk["name"],
                    "run": run_cmd,
                    "kind": parsed["kind"],
                    "targets": parsed["targets"],
                    "command": parsed["command"],
                }
            )

        journeys = manifest.get("journeys", [])
        for j in journeys:
            if "patcher/journeys/" in j.get("run", ""):
                uses_journey_kit = True

        depends_on: set[str] = set()
        if uses_journey_kit and fid != "journey-kit":
            depends_on.add("journey-kit")
        for explicit_dep in EXPLICIT_FEATURE_DEPENDENCIES.get(fid, []):
            if explicit_dep != fid:
                depends_on.add(explicit_dep)

        features[fid] = {
            "id": fid,
            "title": manifest.get("title", entry.get("title", fid)),
            "version": manifest.get("version", entry.get("version")),
            "base": manifest.get("base", {}),
            "ownedPaths": owned_paths,
            "addedPaths": added_paths,
            "dependsOn": sorted(depends_on),
            "checks": checks_out,
            "releaseJourneyCount": len(journeys),
            "provenance": {
                "patchJsonPath": patch_json_rel,
                "patchJsonSha256": sha256_bytes(patch_json_bytes),
                "changesPatchPath": diff_rel,
                "changesPatchSha256": sha256_bytes(diff_bytes),
            },
        }

    if source_repo is not None and source_repo.is_dir():
        import_deps = discover_direct_import_deps(source_repo, added_by_feature)
        for fid, discovered in import_deps.items():
            merged = set(features[fid]["dependsOn"]) | {
                d for d in discovered if d in features and d != fid
            }
            features[fid]["dependsOn"] = sorted(merged)

    # Validate dependency targets exist
    for fid, fdata in features.items():
        fdata["dependsOn"] = sorted(d for d in fdata["dependsOn"] if d in features and d != fid)

    sorted_path_to_owners = {
        path: sorted(owners) for path, owners in sorted(path_to_owners.items())
    }
    shared_paths = [p for p, owners in sorted_path_to_owners.items() if len(owners) > 1]

    return {
        "schemaVersion": SCHEMA_VERSION,
        "generatedBy": "mipmap/dev/generate_ownership_map.py",
        "provenance": {
            "indexJsonPath": "patches/index.json",
            "indexJsonSha256": sha256_bytes(index_bytes),
            "featureCount": len(features),
            "trackedPathCount": len(sorted_path_to_owners),
            "sharedPathCount": len(shared_paths),
        },
        "sharedInfraRules": {
            "exactPaths": SHARED_INFRA_EXACT_PATHS,
            "prefixes": SHARED_INFRA_PREFIXES,
            "basenameGlobs": SHARED_INFRA_BASENAME_GLOBS,
        },
        "features": {fid: features[fid] for fid in sorted(features)},
        "pathToOwners": sorted_path_to_owners,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate tracked path ownership map from baseline patch diffs."
    )
    parser.add_argument(
        "--patcher-root",
        type=pathlib.Path,
        required=True,
        help="Explicit read-only path to t3-patcher repository containing patches/.",
    )
    parser.add_argument(
        "--patcher-ref",
        type=str,
        default=None,
        help="Optional git ref/commit in --patcher-root to read patches/ from without checkout.",
    )
    parser.add_argument(
        "--source-repo",
        type=pathlib.Path,
        default=DEFAULT_SOURCE_REPO,
        help="Optional read-only downstream source repo for direct import dependency discovery.",
    )
    parser.add_argument(
        "--output",
        type=pathlib.Path,
        default=DEFAULT_OUTPUT,
        help="Output JSON file path.",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify existing output matches regenerated map without writing.",
    )
    args = parser.parse_args(argv)

    source_repo = args.source_repo if args.source_repo and args.source_repo.is_dir() else None
    ownership_map = build_ownership_map(args.patcher_root, source_repo, patcher_ref=args.patcher_ref)
    rendered = json.dumps(ownership_map, indent=2, sort_keys=False) + "\n"

    if args.check:
        if not args.output.is_file():
            print(f"MISSING: {args.output}", file=sys.stderr)
            return 1
        existing = args.output.read_text(encoding="utf-8")
        if json.loads(existing) != ownership_map:
            print(f"DRIFT: {args.output} does not match regenerated map.", file=sys.stderr)
            return 1
        print(f"OK: {args.output} matches baseline patch diffs.")
        return 0

    args.output.parent.mkdir(parents=True, exist_ok=True)
    tmp = args.output.with_suffix(f".json.tmp.{hashlib.sha256(rendered.encode()).hexdigest()[:8]}")
    tmp.write_text(rendered, encoding="utf-8")
    tmp.replace(args.output)
    prov = ownership_map["provenance"]
    print(
        f"Wrote {args.output} "
        f"({prov['featureCount']} features, {prov['trackedPathCount']} tracked paths, "
        f"{prov['sharedPathCount']} shared paths)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
