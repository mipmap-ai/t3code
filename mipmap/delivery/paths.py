from __future__ import annotations

import os
from pathlib import Path

from .errors import PathGuardError

_SYSTEM_ROOTS = (
    Path("/"),
    Path("/Applications"),
    Path("/System"),
    Path("/Library"),
    Path("/usr"),
    Path("/bin"),
    Path("/sbin"),
    Path("/etc"),
    Path("/private/etc"),
    Path("/private/var"),
    Path("/var"),
)

_FORBIDDEN_HOME_SUBPATHS = (
    "Applications",
    "Library",
    "Desktop",
    "Documents",
    "Downloads",
    ".t3",
    ".ssh",
    ".gnupg",
    ".aws",
    ".config",
)


def _is_within(child: Path, parent: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def _real_user_homes() -> tuple[Path, ...]:
    homes: list[Path] = []
    for candidate in (Path.home(), Path(os.path.expanduser("~"))):
        resolved = candidate.resolve(strict=False)
        if resolved not in homes:
            homes.append(resolved)
    return tuple(homes)


def assert_safe_relative_path(raw: str) -> Path:
    if not raw or "\x00" in raw:
        raise PathGuardError(f"invalid relative path: {raw!r}")
    rel = Path(raw)
    if rel.is_absolute():
        raise PathGuardError(f"expected relative path, got absolute path: {raw!r}")
    if any(part in ("..", "") for part in rel.parts):
        raise PathGuardError(f"relative path contains forbidden traversal: {raw!r}")
    return rel


def assert_not_production_path(path: Path) -> None:
    if "\x00" in str(path):
        raise PathGuardError("path contains NUL byte")
    raw_abs = Path(os.path.abspath(str(path)))
    resolved = path.resolve(strict=False)
    candidates = (raw_abs, resolved)

    for cand in candidates:
        if cand in (Path("/"), Path("/tmp"), Path("/private/tmp")):
            raise PathGuardError(f"refusing root or bare temp path: {cand}")
        for forbidden in (
            Path("/Applications"),
            Path("/System"),
            Path("/Library"),
            Path("/usr"),
            Path("/bin"),
            Path("/sbin"),
            Path("/etc"),
            Path("/private/etc"),
        ):
            if _is_within(cand, forbidden):
                raise PathGuardError(f"refusing production/system path: {cand}")

        parts = cand.parts
        if len(parts) >= 3 and parts[1] == "Users":
            sub = parts[3:]
            if not sub:
                raise PathGuardError(f"refusing user home root: {cand}")
            if sub[0] in _FORBIDDEN_HOME_SUBPATHS:
                raise PathGuardError(f"refusing user production path: {cand}")

        for home in _real_user_homes():
            if cand == home:
                raise PathGuardError(f"refusing user home root: {cand}")
            for rel_sub in _FORBIDDEN_HOME_SUBPATHS:
                if _is_within(cand, home / rel_sub):
                    raise PathGuardError(f"refusing user production path: {cand}")


def assert_no_symlink_escape(root: Path, target: Path) -> Path:
    root_resolved = root.resolve(strict=False)
    cur = root_resolved
    try:
        rel = Path(os.path.abspath(str(target))).relative_to(Path(os.path.abspath(str(root))))
    except ValueError:
        try:
            rel = target.resolve(strict=False).relative_to(root_resolved)
        except ValueError as exc:
            raise PathGuardError(f"path {target} escapes root {root}") from exc

    for part in rel.parts:
        cur = cur / part
        if cur.is_symlink():
            link_target = cur.resolve(strict=False)
            if not _is_within(link_target, root_resolved):
                raise PathGuardError(
                    f"symlink {cur} points outside root {root_resolved}: {link_target}"
                )
    final_resolved = target.resolve(strict=False)
    if not _is_within(final_resolved, root_resolved):
        raise PathGuardError(f"resolved path {final_resolved} escapes root {root_resolved}")
    return final_resolved


def resolve_contained_path(
    base_dir: Path,
    target: Path,
    *,
    allow_equal: bool = False,
    reject_symlinks_outside: bool = True,
) -> Path:
    base_resolved = base_dir.resolve(strict=False)
    candidate = target if target.is_absolute() else base_resolved / target
    resolved = candidate.resolve(strict=False)
    if not _is_within(resolved, base_resolved):
        raise PathGuardError(f"path {target} escapes base directory {base_resolved}")
    if not allow_equal and resolved == base_resolved:
        raise PathGuardError(f"path {target} must be strictly inside {base_resolved}")
    if reject_symlinks_outside:
        assert_no_symlink_escape(base_resolved, candidate)
    return resolved


def assert_isolated_shadow_root(shadow_root: Path, repo_root: Path | None = None) -> Path:
    if not shadow_root.is_absolute():
        raise PathGuardError(f"shadow_root must be an absolute path: {shadow_root}")
    assert_not_production_path(shadow_root)
    resolved = shadow_root.resolve(strict=False)
    assert_not_production_path(resolved)
    if resolved in _SYSTEM_ROOTS:
        raise PathGuardError(f"shadow_root cannot be a system root: {resolved}")
    if repo_root is not None:
        repo_resolved = repo_root.resolve(strict=False)
        if resolved == repo_resolved:
            raise PathGuardError(f"shadow_root cannot equal repo_root: {resolved}")
        if _is_within(repo_resolved, resolved):
            raise PathGuardError(
                f"shadow_root ({resolved}) cannot be an ancestor of repo_root ({repo_resolved})"
            )
    return resolved


def assert_valid_install_target(
    target_app: Path,
    *,
    shadow_root: Path | None = None,
    expected_app_name: str = "Ultra.app",
) -> Path:
    if "\x00" in str(target_app):
        raise PathGuardError("target_app contains NUL byte")
    if not target_app.is_absolute():
        raise PathGuardError(f"target_app must be an absolute path: {target_app}")
    if target_app.name != expected_app_name:
        raise PathGuardError(
            f"target_app must target {expected_app_name!r}, got {target_app.name!r} ({target_app})"
        )
    if target_app.is_symlink():
        raise PathGuardError(f"target_app must not be a symlink: {target_app}")

    parent = target_app.parent
    if parent.is_symlink() or not parent.is_dir():
        raise PathGuardError(f"target_app parent directory must be a real existing directory: {parent}")

    resolved_parent = parent.resolve(strict=True)
    resolved_target = resolved_parent / target_app.name

    for cand in (Path(os.path.abspath(str(target_app))), resolved_target):
        if cand in (Path("/"), Path("/tmp"), Path("/private/tmp"), Path("/Applications")):
            raise PathGuardError(f"refusing invalid install target: {cand}")
        for forbidden in (
            Path("/System"),
            Path("/Library"),
            Path("/usr"),
            Path("/bin"),
            Path("/sbin"),
            Path("/etc"),
            Path("/private/etc"),
        ):
            if _is_within(cand, forbidden):
                raise PathGuardError(f"refusing system path as install target: {cand}")

        parts = cand.parts
        if len(parts) >= 3 and parts[1] == "Users":
            sub = parts[3:]
            if not sub or sub[0] in _FORBIDDEN_HOME_SUBPATHS:
                raise PathGuardError(f"refusing user data path as install target: {cand}")

        for home in _real_user_homes():
            if cand == home:
                raise PathGuardError(f"refusing user home root as install target: {cand}")
            for rel_sub in _FORBIDDEN_HOME_SUBPATHS:
                if _is_within(cand, home / rel_sub):
                    raise PathGuardError(f"refusing user data path as install target: {cand}")

    if shadow_root is not None:
        shadow_resolved = shadow_root.resolve(strict=False)
        if _is_within(resolved_target, shadow_resolved) or _is_within(shadow_resolved, resolved_target):
            raise PathGuardError(
                f"target_app ({resolved_target}) must not overlap shadow_root ({shadow_resolved})"
            )

    return resolved_target
