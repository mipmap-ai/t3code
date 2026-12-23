"""Where the tests named by imported feature checks live now.

features.json keeps each imported command verbatim. mipmap/moved-tests.json maps the test files
upstream has moved since; patcher/check.mjs reads the same file.
"""

from __future__ import annotations

import json
import re
import shlex
from pathlib import Path

from .errors import ManifestError

MOVED_TESTS_PATH = "mipmap/moved-tests.json"
_TEST_COMMAND_RE = re.compile(
    r"(?P<runner>node patcher/check\.mjs vitest|pnpm --dir (?P<dir>[\w./-]+) exec vp test run)"
    r"(?P<targets>(?: +[\w./@-]+)+)"
)


def load_moved_tests(repo_root: Path) -> dict[str, tuple[str, ...]]:
    path = repo_root / MOVED_TESTS_PATH
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text("utf-8"))
        moved = {source: tuple(targets) for source, targets in raw.items()}
    except (OSError, ValueError, AttributeError, TypeError) as exc:
        raise ManifestError(f"invalid {MOVED_TESTS_PATH}: {exc}") from exc
    for source, targets in moved.items():
        if not targets or not all(isinstance(t, str) and t for t in targets):
            raise ManifestError(f"{MOVED_TESTS_PATH} has no target for {source}")
    return moved


def current_targets(
    target: str, moved: dict[str, tuple[str, ...]], package_dir: str = ""
) -> tuple[str, ...]:
    """Maps one test path, written relative to `package_dir`, to where it lives now."""
    prefix = f"{package_dir.rstrip('/')}/" if package_dir else ""
    return tuple(
        path.removeprefix(prefix) for path in moved.get(prefix + target, (prefix + target,))
    )


def resolve_test_command(run: str, repo_root: Path, moved: dict[str, tuple[str, ...]]) -> str:
    """Points a feature check at its moved tests and refuses any test path that does not exist.

    Vitest passes when at least one of its paths matches, so a missing one would go unnoticed.
    """

    def replace(match: re.Match[str]) -> str:
        package_dir = match["dir"] or ""
        words = match["targets"].split()
        flags_at = next((i for i, word in enumerate(words) if word.startswith("-")), len(words))
        targets = list(
            dict.fromkeys(
                path
                for word in words[:flags_at]
                for path in current_targets(word, moved, package_dir)
            )
        )
        missing = [t for t in targets if not (repo_root / package_dir / t).exists()]
        if missing:
            raise ManifestError(f"feature check names missing tests: {', '.join(missing)}")
        return " ".join([match["runner"], *map(shlex.quote, targets), *words[flags_at:]])

    return _TEST_COMMAND_RE.sub(replace, run)
