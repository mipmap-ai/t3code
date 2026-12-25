"""./ultra updates: check for a stable T3 release, merge it on a feature branch, review the merge."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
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
from mipmap.sync.migration_numbers import Sides, align, problems

SHARED_BRANCHES = {"ultra", "main", "master"}
OWNERSHIP_PATH = "mipmap/dev/ownership-map.json"
STEP_SUBJECT = "chore(ultra): merge upstream T3 Code step"
STEP_CONFLICTS = 25
ULTRA_SUBJECT = "chore(ultra): bring published Ultra into the upstream update"
PUBLISHED = "refs/remotes/origin/ultra"
# Releases have been cut up to six hours after their commit. Staying a day behind keeps the branch short of them.
FOLLOW_DELAY = 24 * 60 * 60
# In every Ultra commit since the fork began and in no upstream commit.
ULTRA_MARKER = ".github/mipmap"
STABLE_TAG_RE = re.compile(r"refs/tags/v(\d+\.\d+\.\d+)")


class Review(NamedTuple):
    conflicts: dict[str, str]
    automatic: list[str]
    sides: Sides
    tree: str


class Goal(NamedTuple):
    commit: str
    name: str
    release: UpstreamBase | None = None


class Merge(NamedTuple):
    ours: str
    theirs: str
    commit: str | None


def git(
    root: Path, *args: str, ok: tuple[int, ...] = (0,), extra: dict[str, str] | None = None, **options
) -> subprocess.CompletedProcess:
    # An exported GIT_DIR would send the merge to a different checkout.
    env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")}
    env |= extra or {}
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


def is_ancestor(root: Path, commit: str, of: str) -> bool:
    return git(root, "merge-base", "--is-ancestor", commit, of, ok=(0, 1)).returncode == 0


def contains(root: Path, commit: str) -> bool:
    return is_ancestor(root, commit, "HEAD")


def is_ultra(root: Path, commit: str) -> bool:
    return bool(output(root, "ls-tree", "--name-only", commit, "--", ULTRA_MARKER))


def upstream_beyond(root: Path, release: str, head: str = "HEAD") -> list[str]:
    """Upstream commits in head that are not part of the release."""
    commits = output(root, "rev-list", head, f"^{release}").splitlines()
    rows = git(
        root, "cat-file", "--batch-check", input="".join(f"{commit}:{ULTRA_MARKER}\n" for commit in commits)
    ).stdout.splitlines()
    return [commit for commit, row in zip(commits, rows, strict=True) if row.endswith(" missing")]


def shipped_for(root: Path, ours: str, theirs: str) -> str:
    """The published Ultra whose migration numbers are fixed in this merge."""
    if is_ultra(root, theirs):
        return theirs
    # Ultra may have moved on since the merge began, so take the newest one that ours already has.
    newer = output(root, "rev-list", "--first-parent", PUBLISHED, f"^{ours}").splitlines()
    return output(root, "rev-parse", f"{newer[-1]}^" if newer else PUBLISHED)


def published_ultra(root: Path) -> str:
    git(
        root,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        f"refs/heads/ultra:{PUBLISHED}",
        timeout=90,
    )
    return output(root, "rev-parse", PUBLISHED)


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


def published_base(root: Path, published: str) -> UpstreamBase:
    if output(root, "ls-tree", "--name-only", published, "--", UPSTREAM_RECORD_PATH):
        return parse_upstream_base("", output(root, "show", f"{published}:{UPSTREAM_RECORD_PATH}"))
    return parse_upstream_base(output(root, "show", f"{published}:{FEATURES_PATH}"), None)


def status(root: Path) -> None:
    # The scheduler can run from an old checkout, even while a newer candidate is on disk.
    published = published_ultra(root)
    base = published_base(root, published)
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


def check_ignored_files(root: Path, commit: str) -> None:
    """Git replaces ignored files without asking when a merge adds the same path."""
    added = names(root, "diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", "HEAD", commit)
    present = [name for name in added if os.path.lexists(root / name)]
    if not present:
        return
    listed = git(root, "check-ignore", "-z", "--stdin", ok=(0, 1), input="\0".join(present) + "\0").stdout
    if ignored := [name for name in listed.split("\0") if name]:
        raise DeliveryError(
            "The update would replace ignored local files. Move them first:\n  " + "\n  ".join(ignored)
        )


def next_step(root: Path, goal: str, limit: int) -> str:
    """The furthest commit toward goal whose merge conflicts in at most limit files, at least one commit on."""

    head = output(root, "rev-parse", "HEAD")

    def fits(commit: str) -> bool:
        return len(compare(root, head, commit).conflicts) <= limit

    if fits(goal):
        return goal
    commits = output(root, "rev-list", "--first-parent", "--reverse", goal, "^HEAD").splitlines()
    low, high = 0, len(commits) - 1
    while high - low > 1:
        middle = (low + high) // 2
        low, high = (middle, high) if fits(commits[middle]) else (low, middle)
    if low == 0 and not fits(commits[0]):
        print(f"The next upstream commit alone conflicts in more than {limit} files.")
    return commits[low]


def open_step(root: Path) -> Merge | None:
    """The last step merged into this branch while its release is not complete."""
    base = read_upstream_base(root).commit
    rows = output(
        root, "log", "--merges", "--fixed-strings", f"--grep={STEP_SUBJECT}", "--format=%P %H", f"{base}..HEAD"
    ).splitlines()
    for row in map(str.split, rows):
        if len(row) == 3 and not is_ancestor(root, row[1], base):
            return Merge(*row)
    return None


def release_goal(root: Path, version: str, releases: dict[str, str]) -> Goal:
    target = UpstreamBase(version, releases[version])
    git(root, "fetch", "--no-tags", "--no-write-fetch-head", UPSTREAM, f"refs/tags/v{version}")
    check_checkout(target, lambda *args: run_git(root, *args), target.commit)
    return Goal(target.commit, f"T3 Code v{version}", target)


def follow_goal(root: Path, releases: dict[str, str]) -> Goal:
    """A release newer than the recorded one, or else upstream main as it was a day ago."""
    base = read_upstream_base(root)
    latest = max(releases, key=order)
    if order(latest) > order(base.version):
        return release_goal(root, latest, releases)
    tip = run_git(root, "ls-remote", "--exit-code", UPSTREAM, "refs/heads/main").split()[0]
    git(root, "fetch", "--no-tags", "--no-write-fetch-head", UPSTREAM, "refs/heads/main")
    until = int(time.time()) - FOLLOW_DELAY
    commit = output(root, "rev-list", "--first-parent", "-1", f"--min-age={until}", tip)
    return Goal(commit or base.commit, "T3 Code main")


def check_clean(root: Path) -> None:
    if names(root, "status", "--porcelain", "--untracked-files=normal", "-z"):
        raise DeliveryError("The checkout has uncommitted or untracked files. Commit or move them first.")


def check_overshoot(root: Path, target: UpstreamBase) -> None:
    """Refuses a branch that cannot end up with exactly this release."""
    if contains(root, target.commit):
        recorded = read_upstream_base(root).version
        problem = f"already contains {target.version}, but {UPSTREAM_RECORD_PATH} says {recorded}"
    elif extra := upstream_beyond(root, target.commit):
        problem = f"has {len(extra)} upstream commits that are not in {target.version}"
    else:
        return
    origin = "origin/ultra. No merge on this branch stops short of the release"
    rows = output(root, "rev-list", "--first-parent", "--merges", "--parents", "HEAD", f"^{PUBLISHED}")
    for commit, _, *merged in map(str.split, rows.splitlines()):
        # A merge of the tagged commit itself would leave nothing to complete the release with.
        if (
            any(
                parent != target.commit
                and is_ancestor(root, parent, target.commit)
                and not is_ultra(root, parent)
                for parent in merged
            )
            and not is_ancestor(root, target.commit, commit)
            and not upstream_beyond(root, target.commit, commit)
        ):
            origin = f"{commit[:12]}, the last merge that stops short of the release"
            break
    raise DeliveryError(
        f"This branch {problem}. Nothing was changed.\n"
        f"Start a release branch from {origin}. "
        "It takes this branch's place: run ./ultra updates --prepare BRANCH --follow there."
    )


def begin(root: Path, commit: str) -> None:
    """Leaves the merge of commit uncommitted in the checkout, as git merge --no-commit does."""
    head = output(root, "rev-parse", "HEAD")
    sides = align(root, head, commit, shipped_for(root, head, commit))
    for side in {sides.ours, sides.theirs}:
        check_ignored_files(root, side)
    if (sides.ours, sides.theirs) == (head, commit):
        result = git(root, "merge", "--no-ff", "--no-commit", "--no-overwrite-ignore", commit, ok=(0, 1))
        if merging(root) != commit:
            raise DeliveryError(f"Git did not start the merge: {(result.stderr or result.stdout).strip()}")
        return
    state = Path(output(root, "rev-parse", "--absolute-git-dir"))
    # Finding the step can take minutes, and undoing a failed merge below would erase edits made meanwhile.
    git(root, "update-index", "-q", "--refresh", ok=(0, 1))
    check_clean(root)
    try:
        git(root, "read-tree", "-m", "-u", head, sides.ours)
        git(
            root,
            "merge-recursive",
            sides.base,
            "--",
            sides.ours,
            sides.theirs,
            ok=(0, 1),
            extra={f"GITHEAD_{sides.ours}": "HEAD", f"GITHEAD_{sides.theirs}": commit},
        )
        unresolved = names(root, "diff", "--name-only", "--diff-filter=U", "-z")
        message = f"Merge commit '{commit}' into {output(root, 'branch', '--show-current')}\n"
        if unresolved:
            message += "\n# Conflicts:\n" + "".join(f"#\t{name}\n" for name in unresolved)
        git(root, "update-ref", "ORIG_HEAD", head)
        (state / "MERGE_MSG").write_text(message, "utf-8")
        (state / "MERGE_MODE").write_text("no-ff", "utf-8")
        (state / "MERGE_HEAD").write_text(commit + "\n", "utf-8")
    except BaseException:
        git(root, "reset", "--hard", head)
        raise


def start(
    root: Path, version: str | None, releases: dict[str, str], limit: int | None
) -> tuple[Goal, str] | None:
    """Starts the merge without committing it. None when the release is already in."""
    base = verify_upstream_base(root)
    version = version or max(releases, key=order)
    if order(version) < order(base.version):
        raise DeliveryError(f"Ultra is already on {base.version}, which is newer than {version}.")
    if version == base.version:
        return None
    check_clean(root)
    goal = release_goal(root, version, releases)
    published = published_ultra(root)
    if not contains(root, published):
        raise DeliveryError(
            f"This branch lacks the published Ultra commit {published[:10]}. Merge origin/ultra first."
        )
    check_overshoot(root, goal.release)
    commit = goal.commit if limit is None else next_step(root, goal.commit, limit)
    begin(root, commit)
    return goal, commit


def start_follow(root: Path, releases: dict[str, str], limit: int) -> tuple[Goal, str] | None:
    """Starts one merge: published Ultra if the branch lacks it, otherwise the next upstream step."""
    check_clean(root)
    verify_upstream_base(root)
    published = published_ultra(root)
    if not contains(root, published):
        begin(root, published)
        return Goal(published, "published Ultra"), published
    recorded = read_upstream_base(root).version
    if order(recorded) > order(published_base(root, published).version):
        print(f"T3 Code v{recorded} is complete on this branch. Merge the branch into ultra before going on.")
        return None
    goal = follow_goal(root, releases)
    if goal.release:
        check_overshoot(root, goal.release)
    elif contains(root, goal.commit):
        print("This branch has published Ultra and everything on T3 Code main older than a day.")
        return None
    commit = next_step(root, goal.commit, limit)
    begin(root, commit)
    return goal, commit


def resume(
    root: Path, version: str | None, releases: dict[str, str], head: str, limit: int | None
) -> tuple[Goal, str]:
    if limit is not None:
        latest = version or max(releases, key=order)
        if latest != read_upstream_base(root).version:
            # A release newer than the one this step was started for is not in the checkout yet.
            git(root, "fetch", "--no-tags", "--no-write-fetch-head", UPSTREAM, f"refs/tags/v{latest}")
        if is_ancestor(root, head, releases[latest]):
            target = UpstreamBase(latest, releases[latest])
            return Goal(target.commit, f"T3 Code v{latest}", target), head
    matches = [v for v, commit in releases.items() if commit == head and version in (None, v)]
    if not matches:
        raise DeliveryError(
            f"A merge of {head[:10]} is in progress, which is not stable release {version or 'tag'}."
        )
    target = UpstreamBase(max(matches, key=order), head)
    if contains(root, head):
        raise DeliveryError("This release is already an ancestor of the current branch.")
    return Goal(head, f"T3 Code v{target.version}", target), head


def resume_follow(root: Path, releases: dict[str, str], head: str) -> tuple[Goal, str]:
    if is_ultra(root, head) and is_ancestor(root, head, PUBLISHED):
        return Goal(head, "published Ultra"), head
    goal = follow_goal(root, releases)
    if not is_ancestor(root, head, goal.commit):
        raise DeliveryError(
            f"A merge of {head[:10]} is in progress, which is not part of {goal.name}. "
            "Drop it with git merge --abort, then run this again."
        )
    return goal, head


def finish(root: Path, goal: Goal, commit: str, conflicts: dict[str, str]) -> None:
    """Commits the merge once every resolution is staged."""
    entries = names(root, "status", "--porcelain", "--no-renames", "--untracked-files=normal", "-z")
    if unstaged := [entry[3:] for entry in entries if entry[1] != " "]:
        raise DeliveryError("Stage or move these files, then run this again:\n  " + "\n  ".join(unstaged))
    ours = output(root, "rev-parse", "HEAD")
    from_ultra = is_ultra(root, commit)
    release = goal.release if commit == goal.commit else None
    if not from_ultra:
        if names(root, "diff", "--cached", "--name-only", "-z", "HEAD", "--", FEATURES_PATH):
            raise DeliveryError(f"{FEATURES_PATH} is the import history. Keep it unchanged in this merge.")
        if not release and names(
            root, "diff", "--cached", "--name-only", "-z", "HEAD", "--", UPSTREAM_RECORD_PATH
        ):
            raise DeliveryError(
                f"Only the complete release changes {UPSTREAM_RECORD_PATH}. Unstage it first."
            )
    if conflicts:
        check = git(
            root, "--literal-pathspecs", "diff", "--cached", "--check", "HEAD", "--", *conflicts, ok=(0, 2)
        ).stdout
        if markers := [line for line in check.splitlines() if line.endswith("leftover conflict marker")]:
            raise DeliveryError("Conflict markers are still staged:\n  " + "\n  ".join(markers))
    if found := problems(root, shipped_for(root, ours, commit)):
        raise DeliveryError("Fix the migration numbers, then run this again:\n  " + "\n  ".join(found))
    recorded = release or read_upstream_base(root)
    if from_ultra:
        message = ULTRA_SUBJECT
    elif release:
        message = f"chore(ultra): merge upstream T3 Code v{release.version}"
    else:
        message = f"{STEP_SUBJECT} {commit[:12]} toward {goal.name.removeprefix('T3 Code ')}"
    git(root, "commit", "-m", message)
    if output(root, "log", "-1", "--format=%P").split() != [ours, commit]:
        raise DeliveryError("The merge commit does not have the expected two parents.")
    if read_upstream_base(root) != recorded:
        raise DeliveryError(f"{UPSTREAM_RECORD_PATH} does not match the merged release.")


def prepare(
    root: Path, branch: str, version: str | None, limit: int | None = None, follow: bool = False
) -> int:
    check_branch(root, branch)
    releases = stable_releases(root)
    if version and version not in releases:
        raise DeliveryError(f"Upstream has no stable release {version}.")
    if head := merging(root):
        merge = (
            resume_follow(root, releases, head) if follow else resume(root, version, releases, head, limit)
        )
        if merge[0].release:
            check_overshoot(root, merge[0].release)
    elif follow:
        merge = start_follow(root, releases, limit)
    else:
        merge = start(root, version, releases, limit)
    if merge is None:
        if not follow:
            print(f"Already on T3 Code v{read_upstream_base(root).version}.", end=" ")
        print("Nothing to do.")
        return 0
    goal, commit = merge
    from_ultra = is_ultra(root, commit)
    if from_ultra:
        print("Merging published Ultra into this branch.")
    elif limit is not None:
        print(f"Stepping toward {goal.name}.")
    if goal.release and commit == goal.commit:
        write_record(root, goal.release)
    ours = output(root, "rev-parse", "HEAD")
    found = compare(root, ours, commit)
    unresolved = names(root, "diff", "--name-only", "--diff-filter=U", "-z")
    if not unresolved:
        finish(root, goal, commit, found.conflicts)
    show(root, Merge(ours, commit, None if unresolved else "HEAD"), found, unresolved, None)
    if unresolved:
        print("\nResolve and git add the open files, then run the same command again.")
        return 1
    merged = output(root, "rev-parse", "--short", "HEAD")
    if from_ultra:
        print(
            f"\nMerged published Ultra as {merged}. "
            "Run the same command again for the next upstream step. Nothing was pushed."
        )
    elif goal.release and commit == goal.commit:
        print(f"\nMerged {goal.name} as {merged}. Nothing was pushed.")
    else:
        left = output(root, "rev-list", "--first-parent", "--count", goal.commit, "^HEAD")
        print(
            f"\nMerged a step toward {goal.name} as {merged}. "
            f"{left} upstream commits are left. Check this step, then run the same command again. Nothing was pushed."
        )
    return 0


def compare(root: Path, ours: str, theirs: str) -> Review:
    """Replays the merge in memory. Neither the checkout nor its resolutions are touched."""
    sides = align(root, ours, theirs, shipped_for(root, ours, theirs))
    fields = git(
        root,
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--messages",
        "-z",
        f"--merge-base={sides.base}",
        sides.ours,
        sides.theirs,
        ok=(0, 1),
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
    return Review(conflicts, sorted(automatic - conflicts.keys()), sides, fields[0])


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
    aligned = (found.sides.ours, found.sides.theirs) != (merge.ours, merge.theirs)
    if aligned:
        # Paths and numbers in the real commits differ from the ones being resolved.
        base, ours, theirs = found.sides.base[:12], found.sides.ours[:12], found.sides.theirs[:12]
        changes = f"{base} {theirs}", f"{base} {ours}"
    else:
        ours, theirs = merge.ours[:12], merge.theirs[:12]
        changes = f"{ours}...{theirs}", f"{theirs}...{ours}"
    incoming, current = ("Ultra", "Branch") if is_ultra(root, merge.theirs) else ("Upstream", "Ultra")
    print(f"\n{incoming + chr(39) + 's changes':18}  git diff {changes[0]} -- PATH")
    print(f"{current + chr(39) + 's changes':18}  git diff {changes[1]} -- PATH")
    if merge.commit and aligned:
        print(f"Resolutions         git diff {found.tree[:12]} {merge.commit[:12]} -- PATH")
    elif merge.commit:
        print(f"Resolutions         git show --remerge-diff {merge.commit[:12]} -- PATH")


def review(root: Path, area: str | None) -> int:
    """Shows the update being merged, or the one this branch last merged."""
    if head := merging(root):
        merge = Merge(output(root, "rev-parse", "HEAD"), head, None)
    elif not (merge := open_step(root)):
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
    parser.add_argument(
        "--step",
        metavar="FILES",
        type=int,
        nargs="?",
        const=STEP_CONFLICTS,
        help=f"with --prepare, merge only as much of the release as conflicts in at most FILES files (default {STEP_CONFLICTS})",
    )
    parser.add_argument(
        "--follow",
        action="store_true",
        help="with --prepare, merge published Ultra or one step toward a day-old upstream main, "
        "and complete a stable release once there is one",
    )
    parser.add_argument("--version", metavar="X.Y.Z", help="stable release to prepare instead of the latest")
    flags = parser.parse_args(argv)
    if flags.version and flags.prepare is None:
        parser.error("--version needs --prepare")
    if flags.step is not None and (flags.prepare is None or flags.step < 0):
        parser.error("--step needs --prepare and a count of 0 or more")
    if flags.follow and (flags.prepare is None or flags.version):
        parser.error("--follow needs --prepare and takes no --version")
    if flags.verify:
        base = read_upstream_base(root)
        if extra := upstream_beyond(root, base.commit):
            raise DeliveryError(
                f"This branch has part of a release: {len(extra)} upstream commits that are not in "
                f"T3 Code v{base.version}. Complete the release with --prepare before verifying."
            )
        from mipmap.sync.verify_update import verify

        return verify(root)
    if flags.prepare is not None:
        limit = STEP_CONFLICTS if flags.follow and flags.step is None else flags.step
        version = flags.version and flags.version.removeprefix("v")
        return prepare(root, flags.prepare, version, limit, flags.follow)
    if flags.review is not None:
        return review(root, flags.review or None)
    return status(root)
