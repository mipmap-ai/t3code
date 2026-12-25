"""./ultra migrations: give unshipped server migrations the ids after the last one Ultra shipped.

A database runs only the ids above its last recorded one, so a shipped id never changes meaning. A
migration's name is its identity and its id is derived. Before a merge, `align` rewrites both sides
and their base into one numbering, so an id means the same migration everywhere.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, NamedTuple

from mipmap.delivery.errors import DeliveryError
from mipmap.delivery.migration_safety import _ENTRY, _ENTRY_ID, MIGRATIONS_INDEX

REGISTRY = MIGRATIONS_INDEX.as_posix()
FILES = MIGRATIONS_INDEX.with_suffix("").as_posix() + "/"
LIST_START = "const migrationEntries = ["
LIST_END = "\n] as const;"

GAP_RE = re.compile(r"(?:\s|//[^\n]*|/\*[\s\S]*?\*/)*")
CONFLICT_RE = re.compile(r"^(?:<{7}|={7}|>{7}|\|{7})(?: |$)", re.M)
FILE_RE = re.compile(re.escape(FILES) + r"(\d+)_(\w+)\.(?:[^/]+\.)?ts")

TOKEN_RE = re.compile(r"(?<!\d)()(\d{3,})(_([A-Z]\w*))")
PAIR_RE = re.compile(r'(\[\s*)(\d+)(,\s*"(\w+)")')
# Each starts with fixed text, which keeps the search fast on large files.
NUMBER_RES = (
    re.compile(r"(toMigrationInclusive:\s*)(\d+)\b"),
    re.compile(r"(migration_id\s*(?:<>|[<>]=?|!==?|={1,3})\s*)(\d+)\b"),
    re.compile(r"(igration )(?<=\b[Mm]igration )(\d+)\b"),
)
REGISTRY_NUMBER_RE = re.compile(r"(\bid\s*===\s*|_MIGRATION_ID\s*=\s*)(\d+)\b")
LONG_IDS_RE = re.compile(r"(\bLONG_MIGRATION_IDS\b[^\[;]*\[)([^\]]*)")
# What git grep looks for first: names anywhere, bare numbers only in the server's TypeScript.
TOKEN_SEARCH = r"[0-9]{3,}_[A-Z]\w*"
NUMBER_SEARCH = (
    r"(toMigrationInclusive:\s*|migration_id\s*[<>=!]+\s*|[Mm]igration )[0-9]+"
    r'|\[[0-9]+(?=, ")'
)

IDENTITY = {
    f"GIT_{role}_{key}": value
    for role in ("AUTHOR", "COMMITTER")
    for key, value in (
        ("NAME", "Ultra migrations"),
        ("EMAIL", "migrations@invalid"),
        ("DATE", "2000-01-01T00:00:00Z"),
    )
}

# The matches in a path's blob. Successive merge steps share nearly every blob.
_searched: dict[tuple[str, str], set[str]] = {}
# They share the base too, so its translation is kept by checkout, commit and registry text.
_translated: dict[tuple[Path, str, str], str] = {}


@dataclass(frozen=True)
class Sides:
    base: str
    ours: str
    theirs: str


class Entry(NamedTuple):
    id: int
    name: str
    path: str
    text: str  # with the comments above it


class Registry(NamedTuple):
    head: str
    entries: list[Entry]
    tail: str

    @property
    def ids(self) -> dict[str, int]:
        return {entry.name: entry.id for entry in self.entries}

    @property
    def text(self) -> str:
        return self.head + "".join(entry.text for entry in self.entries) + self.tail


class Change(NamedTuple):
    old: str
    new: str
    mode: str
    blob: str
    content: bytes | None  # None when only the path changes


def _git(root: Path, *args: str, data: bytes | None = None, ok=(0,), env=None) -> bytes:
    # An exported GIT_DIR or GIT_INDEX_FILE would act on a different checkout.
    inherited = {
        k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")
    }
    result = subprocess.run(
        ["git", *args],
        check=False,
        cwd=root,
        env={**inherited, **(env or {})},
        input=data,
        capture_output=True,
    )
    if result.returncode not in ok:
        raise DeliveryError(f"git {args[0]} failed: {(result.stderr or result.stdout).decode().strip()}")
    return result.stdout


def _output(root: Path, *args: str, **options) -> str:
    return _git(root, *args, **options).decode().strip()


def _read(root: Path, objects: Iterable[str]) -> list[bytes | None]:
    objects = list(objects)
    stream = _git(root, "cat-file", "--batch", data="".join(f"{name}\n" for name in objects).encode())
    contents: list[bytes | None] = []
    at = 0
    for _ in objects:
        end = stream.index(b"\n", at)
        header = stream[at:end]
        at = end + 1
        if header.endswith(b" missing"):
            contents.append(None)
            continue
        size = int(header.rsplit(b" ", 1)[1])
        contents.append(stream[at : at + size])
        at += size + 1
    return contents


def _decode(content: bytes) -> str:
    return content.decode("utf-8", "surrogateescape")


def _encode(text: str) -> bytes:
    return text.encode("utf-8", "surrogateescape")


def _parse(text: str, where: str) -> Registry:
    if CONFLICT_RE.search(text):
        raise DeliveryError(f"{where}: Migrations.ts still has conflict markers.")
    start = text.find(LIST_START)
    end = text.find(LIST_END, start)
    if start < 0 or end < 0:
        raise DeliveryError(f"{where}: cannot find the migration list in Migrations.ts.")
    start += len(LIST_START)
    body = text[start:end]
    entries = []
    at = 0
    for match in _ENTRY.finditer(body):
        if not GAP_RE.fullmatch(body, at, match.start()):
            break
        entries.append(Entry(int(match[1]), match[2], match[3], body[at : match.end()]))
        at = match.end()
    if not entries or not GAP_RE.fullmatch(body, at) or len(entries) != len(_ENTRY_ID.findall(body)):
        after = f" after {entries[-1].id} {entries[-1].name}" if entries else ""
        raise DeliveryError(f"{where}: cannot read the migration list in Migrations.ts{after}.")
    return Registry(text[:start], entries, body[at:] + text[end:])


def _faults(entries: list[Entry]) -> list[str]:
    faults = [
        f"Migration {kind} {value} is used {count} times."
        for kind, values in (("id", [e.id for e in entries]), ("name", [e.name for e in entries]))
        for value, count in Counter(values).items()
        if count > 1
    ]
    return faults + [
        f"Migration {entry.id} {entry.name} is listed after {before.id} {before.name}."
        for before, entry in zip(entries, entries[1:])
        if entry.id < before.id
    ]


def _registries(root: Path, commits: Iterable[str]) -> list[Registry | None]:
    commits = list(commits)
    registries: list[Registry | None] = []
    for commit, content in zip(commits, _read(root, [f"{commit}:{REGISTRY}" for commit in commits])):
        registry = None if content is None else _parse(_decode(content), commit[:10])
        if registry and (faults := _faults(registry.entries)):
            raise DeliveryError(f"{commit[:10]}: {' '.join(faults)}")
        registries.append(registry)
    return registries


def _check_shipped(root: Path, commit: str, own: Registry, shipped: str, published: Registry) -> None:
    ids = own.ids
    for entry in published.entries:
        if ids.get(entry.name, entry.id) != entry.id:
            raise DeliveryError(
                f"Migration {entry.name} shipped as {entry.id}, but {commit[:10]} has it as {ids[entry.name]}."
            )
    # A shipped migration missing here is either newer than this branch or was removed or renamed on it.
    fork = _output(root, "merge-base", commit, shipped, ok=(0, 1))
    known = _registries(root, [fork])[0] if fork else None
    for name, number in published.ids.items():
        if known and name in known.ids and name not in ids:
            raise DeliveryError(
                f"Migration {number} {name} has shipped, but {commit[:10]} removed or renamed it."
            )


def _numbering(published: Registry, *sides: Registry) -> dict[str, int]:
    ids = published.ids
    last = max(ids.values())
    for side in sides:
        for entry in side.entries:
            if entry.name not in ids:
                last += 1
                ids[entry.name] = last
    return ids


def _moves(own: Registry, ids: dict[str, int]) -> dict[str, tuple[int, int]]:
    return {e.name: (e.id, ids[e.name]) for e in own.entries if e.id != ids[e.name]}


def _is_server(path: str) -> bool:
    return path.startswith("apps/server/") and path.endswith(".ts")


def _rewrite(path: str, text: str, moves: dict[str, tuple[int, int]]) -> str:
    numbers = dict(moves.values())

    def renumber(old: str) -> str:
        return str(numbers.get(int(old), int(old))).zfill(len(old))

    def named(match: re.Match) -> str:
        if moves.get(match[4], (None,))[0] != int(match[2]):
            return match[0]
        return match[1] + renumber(match[2]) + match[3]

    def numbered(match: re.Match) -> str:
        return match[1] + renumber(match[2])

    # The patterns never match the same digits, so no id is mapped twice.
    text = TOKEN_RE.sub(named, text)
    if _is_server(path):
        text = PAIR_RE.sub(named, text)
        for pattern in NUMBER_RES:
            text = pattern.sub(numbered, text)
    if path == REGISTRY:
        text = REGISTRY_NUMBER_RE.sub(numbered, text)
        text = LONG_IDS_RE.sub(lambda m: m[1] + re.sub(r"\d+", lambda n: renumber(n[0]), m[2]), text)
    return text


def _candidates(
    root: Path, commit: str, tree: dict[str, tuple[str, str]], moves: dict[str, tuple[int, int]]
) -> list[str]:
    """The files of a commit that may mention a migration that moves."""
    unknown = [path for path, (_, blob) in tree.items() if (path, blob) not in _searched]

    def grep(flag: str, pattern: str, *scope: str) -> str:
        options = [] if flag == "-l" else ["--literal-pathspecs"]
        return _decode(
            _git(
                root,
                *options,
                "grep",
                flag,
                "-zIP",
                "--full-name",
                "-e",
                pattern,
                commit,
                "--",
                *scope,
                ok=(0, 1),
            )
        )

    def search(pattern: str, paths: list[str], everywhere: str) -> list[tuple[str, str]]:
        # More paths may not fit on a command line, and listing files is much faster than matches.
        if len(paths) > 1000:
            listed = grep("-l", pattern, everywhere).split("\0")
            paths = [name.split(":", 1)[1] for name in listed if name]
        if not paths:
            return []
        rows = (line.split("\0", 1) for line in grep("-o", pattern, *paths).split("\n") if line)
        return [(name.split(":", 1)[1], match) for name, match in rows]

    with ThreadPoolExecutor(max_workers=2) as pool:
        tokens = pool.submit(search, TOKEN_SEARCH, unknown, ":(top,exclude).repos")
        numbers = pool.submit(
            search, NUMBER_SEARCH, list(filter(_is_server, unknown)), ":(top)apps/server/*.ts"
        )
        # The formatter wraps long [id, name] pairs, so any such pair makes the file worth reading.
        rows = tokens.result() + [
            (path, "[" if match[0] == "[" else re.search(r"\d+$", match)[0].lstrip("0"))
            for path, match in numbers.result()
        ]
    matches: dict[str, set[str]] = {}
    for path, match in rows:
        matches.setdefault(path, set()).add(match)
    for path in unknown:
        _searched[path, tree[path][1]] = matches.get(path, set())
    wanted = {"[", *(match for name, (old, _) in moves.items() for match in (str(old), f"{old:03d}_{name}"))}
    return [path for path, (_, blob) in tree.items() if not wanted.isdisjoint(_searched[path, blob])]


def _changes(root: Path, commit: str, moves: dict[str, tuple[int, int]], registry: str) -> list[Change]:
    tree = {}
    for row in _git(root, "ls-tree", "-r", "-z", "--full-tree", commit).split(b"\0"):
        if row:
            meta, name = row.split(b"\t", 1)
            mode, _, blob = meta.decode().split()
            if mode.startswith("100") and not name.startswith(b".repos/"):
                tree[_decode(name)] = (mode, blob)
    contents: dict[str, bytes] = {}
    if moves:
        paths = _candidates(root, commit, tree, moves)
        for path, content in zip(paths, _read(root, [tree[path][1] for path in paths])):
            rewritten = _encode(_rewrite(path, _decode(content), moves))
            if rewritten != content:
                contents[path] = rewritten
    contents[REGISTRY] = _encode(registry)
    changes = []
    for path, (mode, blob) in tree.items():
        new = path
        match = FILE_RE.fullmatch(path)
        if match and moves.get(match[2], (None,))[0] == int(match[1]):
            new = f"{FILES}{moves[match[2]][1]:03d}{path[match.end(1) :]}"
        if new != path or path in contents:
            changes.append(Change(path, new, mode, blob, contents.get(path)))
    return changes


def _commit(root: Path, commit: str, changes: list[Change]) -> str:
    with tempfile.TemporaryDirectory() as temporary:
        written = [change for change in changes if change.content is not None]
        files = [Path(temporary) / str(n) for n in range(len(written))]
        for file, change in zip(files, written):
            file.write_bytes(change.content)
        blobs = _output(
            root,
            "hash-object",
            "-w",
            "--no-filters",
            "--stdin-paths",
            data="".join(f"{f}\n" for f in files).encode(),
        ).split()
        new_blobs = {change.old: blob for change, blob in zip(written, blobs)}
        env = {"GIT_INDEX_FILE": str(Path(temporary) / "index")}
        rows = [f"0 {'0' * len(commit)}\t{change.old}" for change in changes]
        rows += [f"{c.mode} {new_blobs.get(c.old, c.blob)}\t{c.new}" for c in changes]
        _git(root, "read-tree", commit, env=env)
        _git(root, "update-index", "-z", "--index-info", data=_encode("\0".join(rows) + "\0"), env=env)
        tree = _output(root, "write-tree", env=env)
    message = f"{commit} with aligned migration ids"
    return _output(root, "commit-tree", tree, "-p", commit, "-m", message, env=IDENTITY)


def align(root: Path, ours: str, theirs: str, shipped: str) -> Sides:
    """The commits to use for a three-way merge of ours and theirs, all in one numbering."""
    ours, theirs, shipped = (
        _output(root, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
        for ref in (ours, theirs, shipped)
    )
    bases = _output(root, "merge-base", "--all", ours, theirs, ok=(0, 1)).split()
    if len(bases) != 1:
        raise DeliveryError(f"{ours[:10]} and {theirs[:10]} have {len(bases)} merge bases instead of one.")
    commits = (bases[0], ours, theirs)
    registries = _registries(root, (*commits, shipped))
    if None in registries:
        return Sides(*commits)
    base, own, other, published = registries
    _check_shipped(root, ours, own, shipped, published)
    ids = _numbering(published, own, other, base)
    moves = [_moves(side, ids) for side in (base, own, other)]
    lists = [
        _parse(_rewrite(REGISTRY, side.text, moved), commit[:10])
        for side, moved, commit in zip((base, own, other), moves, commits)
    ]
    # Every side lists every entry except the ones this merge brings in, so git sees only those as added.
    settled = {e.name: e for e in lists[2].entries if e.name in published.ids}
    settled.update((e.name, e) for e in lists[1].entries)
    result = []
    for commit, side, moved, listed in zip(commits, (base, own, other), moves, lists):
        missing = [entry for name, entry in settled.items() if name not in side.ids]
        entries = sorted([*listed.entries, *missing], key=lambda entry: entry.id)
        text = listed._replace(entries=entries).text
        if text != side.text:
            key = (root, commit, text)
            if key not in _translated:
                _translated[key] = _commit(root, commit, _changes(root, commit, moved, text))
            commit = _translated[key]
        result.append(commit)
    return Sides(*result)


def problems(root: Path, shipped: str) -> list[str]:
    """What is wrong with the staged migrations, in plain English."""
    staged = _decode(_git(root, "ls-files", "--stage", "-z", "--full-name", "--", REGISTRY, FILES)).split(
        "\0"
    )
    stages = [(row.split("\t", 1)[1], row.split("\t", 1)[0].split()[2]) for row in staged if row]
    files = {path for path, _ in stages}
    if REGISTRY not in files:
        return []
    unmerged = sorted({path for path, stage in stages if stage != "0"})
    if unmerged:
        return [f"{path} has unresolved conflicts." for path in unmerged]
    try:
        entries = _parse(_decode(_git(root, "show", f":{REGISTRY}")), "Staged files").entries
        published = _registries(root, [shipped])[0]
    except DeliveryError as error:
        return [str(error)]
    found = _faults(entries)
    known = published.ids if published else {}
    present = {(entry.id, entry.name) for entry in entries}
    found += [
        f"Migration {number} {name} has shipped, but is missing or changed here."
        for name, number in known.items()
        if (number, name) not in present
    ]
    last = max(known.values(), default=0)
    waiting = [entry for entry in entries if entry.name not in known]
    found += [
        f"Migration {entry.id} {entry.name} has not shipped and should be {number}."
        for number, entry in enumerate(waiting, last + 1)
        if entry.id != number
    ]
    for entry in entries:
        expected = f"Migrations/{entry.id:03d}_{entry.name}.ts"
        if entry.path != expected:
            found.append(f"Migration {entry.id} {entry.name} loads {entry.path} instead of {expected}.")
        if FILES + expected.split("/", 1)[1] not in files:
            found.append(f"Migration {entry.id} {entry.name} has no file {expected}.")
    for path in sorted(files):
        match = FILE_RE.fullmatch(path)
        if match and (int(match[1]), match[2]) not in present:
            found.append(f"{path} does not belong to a listed migration.")
    return found


def _renumber(root: Path, shipped: str) -> None:
    if _output(root, "status", "--porcelain"):
        raise DeliveryError("Commit your changes before renumbering migrations.")
    head = _output(root, "rev-parse", "HEAD")
    own, published = _registries(root, [head, shipped])
    if own is None or published is None:
        print("There are no migrations to renumber.")
        return
    _check_shipped(root, head, own, shipped, published)
    moves = _moves(own, _numbering(published, own))
    if not moves:
        print(f"Nothing to renumber. Ultra last shipped migration {max(published.ids.values())}.")
        return
    changes = _changes(root, head, moves, _rewrite(REGISTRY, own.text, moves))
    writes = []
    for change in changes:
        path = root / change.old
        content = path.read_bytes() if change.content is None else change.content
        writes.append((root / change.new, content, path.stat().st_mode & 0o777))
    for change in changes:
        if change.new != change.old:
            (root / change.old).unlink()
    for path, content, mode in writes:
        path.write_bytes(content)
        path.chmod(mode)
    paths = sorted({path for change in changes for path in (change.old, change.new)})
    pathspecs = _encode("\0".join(paths))
    _git(
        root,
        "--literal-pathspecs",
        "add",
        "-A",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
        data=pathspecs,
    )
    for name, (old, new) in moves.items():
        print(f"{old} -> {new} {name}")
    print("The changes are staged. Review and commit them.")


def main(root: Path, argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="./ultra migrations", description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="only report problems with the staged migrations"
    )
    flags = parser.parse_args(argv)
    # prepare_update imports this module.
    from mipmap.sync.prepare_update import published_ultra

    shipped = published_ultra(root)
    if not flags.check:
        _renumber(root, shipped)
        return 0
    found = problems(root, shipped)
    print("\n".join(found) or "Migration ids are in order.")
    return 1 if found else 0
