"""./ultra updates: check for a stable T3 release, merge it on a feature branch, review the merge."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
from collections import defaultdict
from pathlib import Path
from typing import NamedTuple

from mipmap.delivery.errors import DeliveryError
from mipmap.delivery.upstream_base import (
    FEATURES_PATH,
    UPSTREAM,
    UPSTREAM_RECORD_PATH,
    UpstreamBase,
    check_checkout,
    parse_upstream_base,
    read_upstream_base,
    run_git,
    verify_upstream_base,
)

SHARED_BRANCHES = {"ultra", "main", "master"}
OWNERSHIP_PATH = "mipmap/dev/ownership-map.json"
STABLE_TAG_RE = re.compile(r"refs/tags/v(\d+\.\d+\.\d+)")


class Review(NamedTuple):
    conflicts: dict[str, str]
    automatic: list[str]


class Merge(NamedTuple):
    ours: str
    theirs: str
    commit: str | None


def git(root: Path, *args: str, ok: tuple[int, ...] = (0,), **options) -> subprocess.CompletedProcess:
    # An exported GIT_DIR would send the merge to a different checkout.
    env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")}
    result = subprocess.run(
        ["git", *args], check=False, cwd=root, env=env, capture_output=True, text=True, **options
    )
    if result.returncode not in ok:
        raise DeliveryError(f"git {args[0]} failed: {(result.stderr or result.stdout).strip()}")
    return result


def output(root: Path, *args: str) -> str:
    return git(root, *args).stdout.strip()


def names(root: Path, *args: str) -> list[str]:
    return [name for name in git(root, *args).stdout.split("\0") if name]


def order(version: str) -> tuple[int, ...]:
    return tuple(map(int, version.split(".")))


def merging(root: Path) -> str | None:
    return git(root, "rev-parse", "-q", "--verify", "MERGE_HEAD", ok=(0, 1)).stdout.strip() or None


def contains(root: Path, commit: str) -> bool:
    return git(root, "merge-base", "--is-ancestor", commit, "HEAD", ok=(0, 1)).returncode == 0


def published_ultra(root: Path) -> str:
    git(
        root,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        "refs/heads/ultra:refs/remotes/origin/ultra",
        timeout=90,
    )
    return output(root, "rev-parse", "refs/remotes/origin/ultra")


def stable_releases(root: Path) -> dict[str, str]:
    """Every stable version upstream has published, with the commit its tag points to."""
    rows = run_git(root, "ls-remote", "--tags", UPSTREAM, "refs/tags/v*").splitlines()
    refs = {ref: sha for sha, ref in (row.split() for row in rows)}
    releases = {
        match[1]: refs.get(ref + "^{}", sha)
        for ref, sha in refs.items()
        if (match := STABLE_TAG_RE.fullmatch(ref))
    }
    if not releases:
        raise DeliveryError("No stable upstream tags were returned.")
    return releases


def status(root: Path) -> None:
    # The scheduler can run from an old checkout, even while a newer candidate is on disk.
    published = published_ultra(root)
    if output(root, "ls-tree", "--name-only", published, "--", UPSTREAM_RECORD_PATH):
        base = parse_upstream_base("", output(root, "show", f"{published}:{UPSTREAM_RECORD_PATH}"))
    else:
        base = parse_upstream_base(output(root, "show", f"{published}:{FEATURES_PATH}"), None)
    releases = stable_releases(root)
    if releases.get(base.version) != base.commit:
        raise DeliveryError("Published Ultra's base does not match the upstream release tag.")
    git(root, "merge-base", "--is-ancestor", base.commit, published)
    latest = max(releases, key=order)
    print(f"Published Ultra branch {published}")
    print(f"Upstream base {base.version}, latest stable {latest} ({releases[latest]})")
    if order(latest) > order(base.version):
        print(
            "A stable upgrade is available. On a clean feature branch, run ./ultra updates --prepare BRANCH"
        )


def write_record(root: Path, target: UpstreamBase) -> None:
    path = root / UPSTREAM_RECORD_PATH
    if path.is_symlink() or path.parent.is_symlink():
        raise DeliveryError(f"Refusing to write a linked {UPSTREAM_RECORD_PATH}.")
    content = json.dumps(target._asdict(), indent=2) + "\n"
    changed = names(root, "status", "--porcelain", "-z", "--ignored", "--", UPSTREAM_RECORD_PATH)
    if changed and (
        any(entry[1] != " " for entry in changed) or not path.is_file() or path.read_text() != content
    ):
        raise DeliveryError(f"Keep your edits to {UPSTREAM_RECORD_PATH} safe before continuing.")
    if not changed:
        path.write_text(content, "utf-8")
        git(root, "add", "--", UPSTREAM_RECORD_PATH)


def check_branch(root: Path, branch: str) -> None:
    if Path(output(root, "rev-parse", "--show-toplevel")).resolve() != root.resolve():
        raise DeliveryError(f"{root} is not the top of a Git checkout.")
    if branch in SHARED_BRANCHES:
        raise DeliveryError(f"{branch} is a shared branch. Prepare the update on a feature branch.")
    current = output(root, "branch", "--show-current")
    if not current or current != branch:
        raise DeliveryError(
            f"{root} is on {current or 'a detached commit'}, not {branch}. Switch to {branch} there first."
        )


def check_ignored_files(root: Path, target: UpstreamBase) -> None:
    """Git replaces ignored files without asking when a merge adds the same path."""
    added = names(root, "diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", "HEAD", target.commit)
    present = [name for name in added if os.path.lexists(root / name)]
    if not present:
        return
    listed = git(root, "check-ignore", "-z", "--stdin", ok=(0, 1), input="\0".join(present) + "\0").stdout
    if ignored := [name for name in listed.split("\0") if name]:
        raise DeliveryError(
            "The update would replace ignored local files. Move them first:\n  " + "\n  ".join(ignored)
        )


def start(root: Path, version: str | None, releases: dict[str, str]) -> UpstreamBase | None:
    """Starts the merge without committing it. None when the release is already in."""
    base = verify_upstream_base(root)
    version = version or max(releases, key=order)
    target = UpstreamBase(version, releases[version])
    if order(version) < order(base.version):
        raise DeliveryError(f"Ultra is already on {base.version}, which is newer than {version}.")
    if version == base.version:
        return None
    if names(root, "status", "--porcelain", "--untracked-files=normal", "-z"):
        raise DeliveryError("The checkout has uncommitted or untracked files. Commit or move them first.")
    git(root, "fetch", "--no-tags", "--no-write-fetch-head", UPSTREAM, f"refs/tags/v{version}")
    check_checkout(target, lambda *args: run_git(root, *args), target.commit)
    if contains(root, target.commit):
        raise DeliveryError(
            f"This branch already contains {version}, but {UPSTREAM_RECORD_PATH} says {base.version}."
        )
    check_ignored_files(root, target)
    published = published_ultra(root)
    if not contains(root, published):
        raise DeliveryError(
            f"This branch lacks the published Ultra commit {published[:10]}. Merge origin/ultra first."
        )
    result = git(root, "merge", "--no-ff", "--no-commit", "--no-overwrite-ignore", target.commit, ok=(0, 1))
    if merging(root) != target.commit:
        raise DeliveryError(f"Git did not start the merge: {(result.stderr or result.stdout).strip()}")
    return target


def resume(root: Path, version: str | None, releases: dict[str, str], head: str) -> UpstreamBase:
    matches = [v for v, commit in releases.items() if commit == head and version in (None, v)]
    if not matches:
        raise DeliveryError(
            f"A merge of {head[:10]} is in progress, which is not stable release {version or 'tag'}."
        )
    target = UpstreamBase(max(matches, key=order), head)
    if contains(root, head):
        raise DeliveryError("This release is already an ancestor of the current branch.")
    return target


def finish(root: Path, target: UpstreamBase, conflicts: dict[str, str]) -> None:
    """Commits the merge once every resolution is staged."""
    entries = names(root, "status", "--porcelain", "--no-renames", "--untracked-files=normal", "-z")
    if unstaged := [entry[3:] for entry in entries if entry[1] != " "]:
        raise DeliveryError("Stage or move these files, then run this again:\n  " + "\n  ".join(unstaged))
    if names(root, "diff", "--cached", "--name-only", "-z", "HEAD", "--", FEATURES_PATH):
        raise DeliveryError(f"{FEATURES_PATH} is the import history. Keep it unchanged in this merge.")
    if conflicts:
        check = git(
            root, "--literal-pathspecs", "diff", "--cached", "--check", "HEAD", "--", *conflicts, ok=(0, 2)
        ).stdout
        if markers := [line for line in check.splitlines() if line.endswith("leftover conflict marker")]:
            raise DeliveryError("Conflict markers are still staged:\n  " + "\n  ".join(markers))
    ours = output(root, "rev-parse", "HEAD")
    message = f"chore(ultra): merge upstream T3 Code v{target.version}"
    git(root, "commit", "-m", message)
    if output(root, "log", "-1", "--format=%P").split() != [ours, target.commit]:
        raise DeliveryError("The merge commit does not have the expected two parents.")
    if read_upstream_base(root) != target:
        raise DeliveryError(f"{UPSTREAM_RECORD_PATH} does not match the merged release.")


def prepare(root: Path, branch: str, version: str | None) -> int:
    check_branch(root, branch)
    releases = stable_releases(root)
    if version and version not in releases:
        raise DeliveryError(f"Upstream has no stable release {version}.")
    head = merging(root)
    target = resume(root, version, releases, head) if head else start(root, version, releases)
    if target is None:
        print(f"Already on T3 Code v{read_upstream_base(root).version}. Nothing to do.")
        return 0
    write_record(root, target)
    ours = output(root, "rev-parse", "HEAD")
    found = compare(root, ours, target.commit)
    unresolved = names(root, "diff", "--name-only", "--diff-filter=U", "-z")
    if not unresolved:
        finish(root, target, found.conflicts)
    show(root, Merge(ours, target.commit, None if unresolved else "HEAD"), found, unresolved, None)
    if unresolved:
        print(f"\nResolve and git add the open files, then run ./ultra updates --prepare {branch} again.")
        return 1
    print(
        f"\nMerged T3 Code v{target.version} as {output(root, 'rev-parse', '--short', 'HEAD')}. Nothing was pushed."
    )
    return 0


def compare(root: Path, ours: str, theirs: str) -> Review:
    """Replays the merge in memory. Neither the checkout nor its resolutions are touched."""
    fields = git(
        root, "merge-tree", "--write-tree", "--name-only", "--messages", "-z", ours, theirs, ok=(0, 1)
    ).stdout.split("\0")
    end = fields.index("", 1) if "" in fields[1:] else len(fields)
    conflicts = dict.fromkeys(fields[1:end], "conflict")
    automatic = set()
    at = end + 1
    while at < len(fields) and fields[at]:
        count = int(fields[at])
        paths, kind = fields[at + 1 : at + 1 + count], fields[at + 1 + count]
        if kind == "Auto-merging":
            automatic.update(paths)
        elif match := re.fullmatch(r"CONFLICT \((.+)\)", kind):
            conflicts.update((path, match[1]) for path in paths if path in conflicts)
        at += count + 3
    return Review(conflicts, sorted(automatic - conflicts.keys()))


def area_of(path: str) -> str:
    return "/".join(path.split("/")[:-1][:2]) or "."


def owners(root: Path) -> dict[str, list[str]]:
    path = root / OWNERSHIP_PATH
    found = defaultdict(list)
    if path.exists():
        for feature, entry in json.loads(path.read_text("utf-8"))["features"].items():
            for owned in entry["ownedPaths"]:
                found[owned].append(feature)
    return found


def show(root: Path, merge: Merge, found: Review, unresolved: list[str], area: str | None) -> None:
    owned = owners(root)
    print(
        f"Conflicts {len(found.conflicts)} ({len(unresolved)} open). Automatic merges {len(found.automatic)}."
    )
    if area is None:
        areas = defaultdict(lambda: ([], [], []))
        for index, paths in enumerate((found.conflicts, unresolved, found.automatic)):
            for path in paths:
                areas[area_of(path)][index].append(path)
        if areas:
            width = max(map(len, areas))
            print(f"\n{'Area':{width}}  Conflicts  Open  Automatic  Ultra features")
            for name, (conflicts, still_open, automatic) in sorted(areas.items()):
                features = sorted({f for path in conflicts + automatic for f in owned.get(path, ())})
                print(
                    f"{name:{width}}  {len(conflicts):9}  {len(still_open):4}  {len(automatic):9}  {', '.join(features)}".rstrip()
                )
            print("\nList one area's files with ./ultra updates --review AREA")
        return
    area = area.rstrip("/")
    for path in sorted([*found.conflicts, *found.automatic]):
        if area_of(path) != area and not (path + "/").startswith(area + "/"):
            continue
        state = "automatic"
        if path in found.conflicts:
            state = f"{'open' if path in unresolved else 'resolved'}, {found.conflicts[path]}"
        features = owned.get(path)
        print(f"  {path} ({state}){' for ' + ', '.join(features) if features else ''}")
    ours, theirs = merge.ours[:12], merge.theirs[:12]
    print(f"\nUpstream's changes  git diff {ours}...{theirs} -- PATH")
    print(f"Ultra's changes     git diff {theirs}...{ours} -- PATH")
    if merge.commit:
        print(f"Resolutions         git show --remerge-diff {merge.commit[:12]} -- PATH")


def review(root: Path, area: str | None) -> int:
    """Shows the update being merged, or the one this branch last merged."""
    if head := merging(root):
        merge = Merge(output(root, "rev-parse", "HEAD"), head, None)
    else:
        target = read_upstream_base(root).commit
        history = output(root, "rev-list", "--merges", "--parents", f"{target}..HEAD").splitlines()
        merges = [Merge(row[1], row[2], row[0]) for row in map(str.split, history) if row[2:] == [target]]
        if not merges:
            raise DeliveryError("This branch has no merge of its recorded upstream release to review.")
        merge = merges[-1]
    show(
        root,
        merge,
        compare(root, merge.ours, merge.theirs),
        names(root, "diff", "--name-only", "--diff-filter=U", "-z"),
        area,
    )
    return 0


def main(root: Path, argv: list[str]) -> int | None:
    parser = argparse.ArgumentParser(prog="./ultra updates", description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument(
        "--verify",
        action="store_true",
        help="test the committed candidate on desktop and mobile before publishing",
    )
    action.add_argument(
        "--prepare",
        metavar="BRANCH",
        help="merge the release into this checked-out feature branch, or continue that merge",
    )
    action.add_argument(
        "--review",
        metavar="AREA",
        nargs="?",
        const="",
        help="show conflicts and automatic overlaps, optionally in one area such as apps/web",
    )
    parser.add_argument("--version", metavar="X.Y.Z", help="stable release to prepare instead of the latest")
    flags = parser.parse_args(argv)
    if flags.version and flags.prepare is None:
        parser.error("--version needs --prepare")
    if flags.verify:
        from mipmap.sync.verify_update import verify

        return verify(root)
    if flags.prepare is not None:
        return prepare(root, flags.prepare, flags.version and flags.version.removeprefix("v"))
    if flags.review is not None:
        return review(root, flags.review or None)
    return status(root)
