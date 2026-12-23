"""Classifies the server's SQLite migrations for unattended host upgrades.

A host may promote a release on its own only when every migration it would apply is strictly
additive: the previous binary must keep working against the upgraded schema. Anything the analyzer
does not positively recognise as additive is "breaking", so a new kind of statement, a helper call or
an interpolated query always falls back to a human review.

Usage: python3 -m mipmap.delivery.migration_safety [--repo PATH]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

MIGRATIONS_INDEX = Path("apps/server/src/persistence/Migrations.ts")

Safety = Literal["additive", "breaking"]

# Entries load lazily; the formatter wraps the long ones over several lines.
_ENTRY = re.compile(
    r'^\s*\[\s*(\d+),\s*"([^"]+)",\s*\(\) => import\("\./(Migrations/[^"]+\.ts)"\),?\s*\],$', re.M
)
_ENTRY_ID = re.compile(r'^\s*\[\s*(\d+),\s*"', re.M)

# The only migration shape whose effect can be read without running it: a fixed list of
# `yield* sql\`...\`` statements. Any other code (loops, helpers, conditionals) is unanalyzable.
_COMMENTS = r"(?: (?: //[^\n]*\n | /\*[\s\S]*?\*/ ) \s* )*"
_FILE = re.compile(
    rf"""\A\s*
    import \s+ \* \s+ as \s+ Effect \s+ from \s+ "effect/Effect"; \s*
    import \s+ \* \s+ as \s+ SqlClient \s+ from \s+ "effect/sql/SqlClient"; \s*
    {_COMMENTS}
    export \s+ default \s+ Effect\.gen\(function\* \s* \(\) \s* \{{ \s*
    const \s+ sql \s* = \s* yield\* \s+ SqlClient\.SqlClient; \s*
    (?P<body>(?: {_COMMENTS} yield\* \s+ sql`[^`$]*`; \s* )+)
    {_COMMENTS}
    \}}\); \s*\Z""",
    re.X,
)
_STATEMENT = re.compile(r"yield\*\s+sql`([^`]*)`;")

_NAME = r'(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)'
_ADDITIVE = (
    # A new table cannot affect queries the previous binary already makes. CREATE TABLE ... AS
    # SELECT copies data and TEMP tables are connection-scoped, so neither qualifies.
    re.compile(rf"^CREATE TABLE (?:IF NOT EXISTS )?{_NAME} ?\((?!.* AS SELECT ).*\)(?: [A-Z ,]+)?$"),
    # A UNIQUE index can reject writes the previous binary makes, so only plain indexes qualify.
    re.compile(rf"^CREATE INDEX (?:IF NOT EXISTS )?{_NAME} ON {_NAME} ?\(.*$"),
    re.compile(rf"^ALTER TABLE {_NAME} ADD (?:COLUMN )?{_NAME} .*$"),
)


@dataclass(frozen=True)
class Migration:
    id: int
    name: str
    path: str
    safety: Safety
    reason: str | None

    def as_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "path": self.path,
            "safety": self.safety,
            **({} if self.reason is None else {"reason": self.reason}),
        }


def split_statements(sql: str) -> list[str]:
    """Splits SQL on top-level ';' and drops comments, respecting quoted text."""
    statements: list[str] = []
    current: list[str] = []
    quote: str | None = None
    i = 0
    while i < len(sql):
        char = sql[i]
        if quote is not None:
            current.append(char)
            if char == quote:
                quote = None
        elif char in "'\"`[":
            quote = "]" if char == "[" else char
            current.append(char)
        elif sql.startswith("--", i):
            end = sql.find("\n", i)
            i = len(sql) if end == -1 else end
            current.append(" ")
            continue
        elif sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            i = len(sql) if end == -1 else end + 2
            current.append(" ")
            continue
        elif char == ";":
            statements.append("".join(current))
            current = []
        else:
            current.append(char)
        i += 1
    if quote is not None:
        raise ValueError("unterminated quoted text")
    statements.append("".join(current))
    return [statement for statement in statements if statement.strip()]


def _normalize(statement: str) -> str:
    return re.sub(r"\s+", " ", statement).strip().upper()


def classify_statement(statement: str) -> str | None:
    """Returns why a single comment-free SQL statement is breaking, or None when it is additive."""
    normalized = _normalize(statement)
    if not normalized:
        return None
    if not any(pattern.match(normalized) for pattern in _ADDITIVE):
        return f"not strictly additive: {normalized[:120]}"
    # SQLite rejects NOT NULL without a default when adding a column; the check keeps a
    # future engine change from turning that into a silent rebuild.
    if normalized.startswith("ALTER TABLE") and " NOT NULL" in normalized and " DEFAULT " not in normalized:
        return f"NOT NULL column without DEFAULT: {normalized[:120]}"
    return None


def classify_source(source: str) -> str | None:
    """Returns why a migration file is breaking, or None when every statement is additive."""
    match = _FILE.match(source)
    if match is None:
        return "unrecognized migration shape (only fixed sql`...` statements are analyzable)"
    for literal in _STATEMENT.findall(match.group("body")):
        try:
            statements = split_statements(literal)
        except ValueError as error:
            return str(error)
        for statement in statements:
            reason = classify_statement(statement)
            if reason is not None:
                return reason
    return None


def load_migrations(repo_root: Path) -> list[Migration]:
    index_path = repo_root / MIGRATIONS_INDEX
    index = index_path.read_text(encoding="utf-8")
    entries = _ENTRY.findall(index)
    if not entries:
        raise ValueError(f"no migrations found in {MIGRATIONS_INDEX}")
    unread = set(_ENTRY_ID.findall(index)) - {raw_id for raw_id, _, _ in entries}
    if unread:
        raise ValueError(f"unrecognized migration entries: {', '.join(sorted(unread, key=int))}")
    migrations: list[Migration] = []
    for raw_id, name, relative in entries:
        path = index_path.parent / relative
        reason = classify_source(path.read_text(encoding="utf-8"))
        migrations.append(
            Migration(
                id=int(raw_id),
                name=name,
                path=str(path.relative_to(repo_root)),
                safety="breaking" if reason else "additive",
                reason=reason,
            )
        )
    ids = [migration.id for migration in migrations]
    if ids != sorted(set(ids)):
        raise ValueError("migration ids must be unique and ascending")
    return migrations


def summarize(migrations: list[Migration]) -> dict[str, Any]:
    """Release metadata for ultra-host.

    `additiveFromMigration` is the newest breaking migration: a host already at or past it applies
    only additive migrations to reach `databaseMigration`. `migrationSafety` says whether the head
    migration itself is additive.
    """
    head = migrations[-1]
    breaking = [migration.id for migration in migrations if migration.safety == "breaking"]
    additive_from = max(breaking, default=0)
    return {
        "databaseMigration": head.id,
        "migrationSafety": head.safety,
        "additiveFromMigration": additive_from,
    }


def analyze(repo_root: Path) -> dict[str, Any]:
    migrations = load_migrations(repo_root)
    return {**summarize(migrations), "migrations": [m.as_json() for m in migrations]}


def release_metadata(repo_root: Path) -> dict[str, Any]:
    """The fields a release record carries. Any analyzer failure yields "breaking"."""
    try:
        return summarize(load_migrations(repo_root))
    except (OSError, ValueError) as error:
        return {"migrationSafety": "breaking", "migrationSafetyError": str(error)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--summary", action="store_true", help="omit per-migration details")
    args = parser.parse_args(argv)
    result = analyze(args.repo.resolve())
    if args.summary:
        result.pop("migrations")
    json.dump(result, sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
