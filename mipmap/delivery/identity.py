from __future__ import annotations

import os
import plistlib
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .constants import (
    ACTIVE_DOTENV_SEARCH_DIRS,
    ALLOWED_BUNDLE_ID_PREFIXES,
    ALLOWED_DOTENV_FILENAMES,
    ArtifactClass,
    COMMIT_SHA_RE,
    DEFAULT_CODESIGN_TIMEOUT_SECONDS,
    DEFAULT_GIT_TIMEOUT_SECONDS,
    FORBIDDEN_BRAND_PATTERNS,
    FORBIDDEN_PLIST_UPDATER_KEYS,
    FORBIDDEN_UPDATER_RESOURCE_FILES,
    FORBIDDEN_UPDATER_URL_SUBSTRINGS,
    LEGACY_RELEASE_NAME,
    RELEASE_NAMES,
)
from .errors import IdentityError, IntegrityError, PolicyViolationError, TreeValidationError
from .paths import assert_no_symlink_escape


@dataclass(frozen=True)
class SourceTreeState:
    repo_root: Path
    head_commit: str
    is_clean: bool
    active_dotenv_files: tuple[str, ...] = ()


@dataclass(frozen=True)
class AppIdentity:
    app_path: Path
    bundle_id: str
    bundle_name: str
    display_name: str
    short_version: str
    bundle_version: str
    executable_name: str
    artifact_class: ArtifactClass


def enforce_local_artifact_policy(
    *,
    artifact_class: ArtifactClass = ArtifactClass.LOCAL_TEST_UNSIGNED,
    signed: bool = False,
    notarize: bool = False,
    publish: bool = False,
) -> None:
    if artifact_class != ArtifactClass.LOCAL_TEST_UNSIGNED:
        raise PolicyViolationError(
            f"local shadow pipeline only allows {ArtifactClass.LOCAL_TEST_UNSIGNED.value!r}, "
            f"got {artifact_class.value!r}; signed public releases are strictly separated"
        )
    if signed or notarize or publish:
        raise PolicyViolationError(
            "signing, notarization, and publishing are forbidden in the local shadow pipeline"
        )


def _is_active_dotenv_filename(name: str) -> bool:
    lowered = name.lower()
    if lowered in ALLOWED_DOTENV_FILENAMES:
        return False
    return lowered == ".env" or lowered.startswith(".env.")


def find_active_dotenv_files(repo_root: Path) -> tuple[str, ...]:
    resolved = repo_root.resolve(strict=False)
    found: list[str] = []
    for rel_dir in ACTIVE_DOTENV_SEARCH_DIRS:
        search_dir = resolved if not rel_dir else resolved / rel_dir
        if not search_dir.exists() and not search_dir.is_symlink():
            continue
        if not search_dir.is_dir():
            continue
        try:
            with os.scandir(search_dir) as entries:
                for entry in entries:
                    if _is_active_dotenv_filename(entry.name):
                        rel_path = entry.name if not rel_dir else f"{rel_dir}/{entry.name}"
                        found.append(rel_path)
        except OSError as exc:
            label = rel_dir or "."
            raise TreeValidationError(
                f"failed to inspect {label} for active dotenv files: {exc}"
            ) from exc
    return tuple(sorted(found))


def validate_source_tree(
    repo_root: Path,
    *,
    require_clean: bool = True,
    expected_head_commit: str | None = None,
    allow_active_dotenv: bool = False,
) -> SourceTreeState:
    resolved = repo_root.resolve(strict=False)
    if not resolved.is_dir():
        raise TreeValidationError(f"source repository directory does not exist: {resolved}")

    try:
        head_proc = subprocess.run(
            ["git", "-C", str(resolved), "rev-parse", "--verify", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
            timeout=DEFAULT_GIT_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as exc:
        raise TreeValidationError(f"git rev-parse timed out for {resolved}") from exc
    if head_proc.returncode != 0:
        raise TreeValidationError(
            f"source directory is not a valid git repository with HEAD: {resolved}"
        )
    head_commit = head_proc.stdout.strip()
    if not COMMIT_SHA_RE.match(head_commit):
        raise TreeValidationError(f"unexpected git HEAD sha: {head_commit!r}")

    if expected_head_commit is not None and head_commit != expected_head_commit:
        raise TreeValidationError(
            f"source HEAD {head_commit} does not match expected commit {expected_head_commit}"
        )

    try:
        status_proc = subprocess.run(
            ["git", "-C", str(resolved), "status", "--porcelain=v1", "--untracked-files=normal"],
            capture_output=True,
            text=True,
            check=False,
            timeout=DEFAULT_GIT_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as exc:
        raise TreeValidationError(f"git status timed out for {resolved}") from exc
    if status_proc.returncode != 0:
        raise TreeValidationError(f"git status failed for {resolved}: {status_proc.stderr.strip()}")

    is_clean = status_proc.stdout.strip() == ""
    if require_clean and not is_clean:
        raise TreeValidationError(
            f"source tree is dirty (refusing unverified build/stage): {resolved}"
        )

    active_dotenv_files = find_active_dotenv_files(resolved)
    if active_dotenv_files and not allow_active_dotenv:
        raise TreeValidationError(
            "source tree contains forbidden active dotenv file(s) "
            f"(refusing unverified build/stage): {', '.join(active_dotenv_files)}"
        )

    return SourceTreeState(
        repo_root=resolved,
        head_commit=head_commit,
        is_clean=is_clean,
        active_dotenv_files=active_dotenv_files,
    )


def _contains_forbidden_brand(text: str) -> str | None:
    for pattern in FORBIDDEN_BRAND_PATTERNS:
        if pattern.search(text):
            return pattern.pattern
    return None


def _scan_plist_for_forbidden_urls(value: Any, path_prefix: str = "") -> None:
    if isinstance(value, str):
        lowered = value.lower()
        for bad in FORBIDDEN_UPDATER_URL_SUBSTRINGS:
            if bad in lowered:
                raise IdentityError(
                    f"Info.plist contains forbidden official/updater reference at {path_prefix}: {value!r}"
                )
    elif isinstance(value, dict):
        for k, v in value.items():
            key_str = str(k)
            if key_str in FORBIDDEN_PLIST_UPDATER_KEYS:
                raise IdentityError(
                    f"Info.plist contains forbidden updater key {key_str!r}"
                )
            _scan_plist_for_forbidden_urls(v, f"{path_prefix}.{key_str}" if path_prefix else key_str)
    elif isinstance(value, (list, tuple)):
        for i, item in enumerate(value):
            _scan_plist_for_forbidden_urls(item, f"{path_prefix}[{i}]")


def verify_app_identity(
    app_path: Path,
    *,
    expected_version: str | None = None,
    allow_legacy_release: bool = False,
    allowed_bundle_id_prefixes: tuple[str, ...] = ALLOWED_BUNDLE_ID_PREFIXES,
) -> AppIdentity:
    if app_path.is_symlink():
        raise IdentityError(f"app bundle must be a real directory, not a symlink: {app_path}")
    if not app_path.is_dir() or app_path.suffix != ".app":
        raise IdentityError(f"invalid macOS .app bundle path: {app_path}")

    info_plist_path = app_path / "Contents" / "Info.plist"
    assert_no_symlink_escape(app_path, info_plist_path)
    if not info_plist_path.is_file():
        raise IdentityError(f"missing Info.plist in app bundle: {info_plist_path}")

    try:
        plist_data = plistlib.loads(info_plist_path.read_bytes())
    except Exception as exc:
        raise IdentityError(f"failed to parse Info.plist at {info_plist_path}: {exc}") from exc

    if not isinstance(plist_data, dict):
        raise IdentityError(f"Info.plist root must be a dictionary: {info_plist_path}")

    bundle_id = plist_data.get("CFBundleIdentifier")
    if not isinstance(bundle_id, str) or not bundle_id.strip():
        raise IdentityError("Info.plist missing CFBundleIdentifier")
    if _contains_forbidden_brand(bundle_id) is not None:
        raise IdentityError(f"CFBundleIdentifier violates fork branding policy: {bundle_id!r}")
    if not any(bundle_id.startswith(prefix) for prefix in allowed_bundle_id_prefixes):
        raise IdentityError(
            f"CFBundleIdentifier {bundle_id!r} must start with one of {allowed_bundle_id_prefixes}"
        )

    bundle_name = plist_data.get("CFBundleName")
    if not isinstance(bundle_name, str) or not bundle_name.strip():
        raise IdentityError("Info.plist missing CFBundleName")
    display_name = plist_data.get("CFBundleDisplayName", bundle_name)
    if not isinstance(display_name, str) or not display_name.strip():
        raise IdentityError("Info.plist CFBundleDisplayName must be a non-empty string")

    accepted_names = RELEASE_NAMES
    if allow_legacy_release:
        accepted_names = (*accepted_names, LEGACY_RELEASE_NAME)
    if bundle_name not in accepted_names or display_name != bundle_name:
        raise IdentityError(
            f"unexpected fork identity: bundle {bundle_name!r}, display {display_name!r}"
        )
    if app_path.name != f"{bundle_name}.app":
        raise IdentityError(f"bundle filename does not match {bundle_name!r}: {app_path.name!r}")

    short_version = plist_data.get("CFBundleShortVersionString")
    if not isinstance(short_version, str) or not short_version.strip():
        raise IdentityError("Info.plist missing CFBundleShortVersionString")
    if expected_version is not None and short_version != expected_version:
        raise IdentityError(
            f"CFBundleShortVersionString ({short_version!r}) != expected version ({expected_version!r})"
        )

    bundle_version = plist_data.get("CFBundleVersion", short_version)
    if not isinstance(bundle_version, str) or not bundle_version.strip():
        raise IdentityError("Info.plist CFBundleVersion must be a non-empty string")

    executable_name = plist_data.get("CFBundleExecutable")
    if not isinstance(executable_name, str) or not executable_name.strip():
        raise IdentityError("Info.plist missing CFBundleExecutable")
    if "/" in executable_name or "\\" in executable_name or executable_name in (".", ".."):
        raise IdentityError(f"invalid CFBundleExecutable: {executable_name!r}")

    executable_path = app_path / "Contents" / "MacOS" / executable_name
    assert_no_symlink_escape(app_path, executable_path)
    if not executable_path.is_file():
        raise IdentityError(f"missing bundle executable: {executable_path}")
    if not os.access(executable_path, os.X_OK):
        raise IdentityError(f"bundle executable is not executable: {executable_path}")

    for updater_rel in FORBIDDEN_UPDATER_RESOURCE_FILES:
        updater_path = app_path / updater_rel
        if updater_path.exists() or updater_path.is_symlink():
            raise IdentityError(
                f"forbidden official updater config bundled in local shadow app: {updater_rel}"
            )

    _scan_plist_for_forbidden_urls(plist_data)

    return AppIdentity(
        app_path=app_path.resolve(strict=False),
        bundle_id=bundle_id,
        bundle_name=bundle_name,
        display_name=display_name,
        short_version=short_version,
        bundle_version=bundle_version,
        executable_name=executable_name,
        artifact_class=ArtifactClass.LOCAL_TEST_UNSIGNED,
    )


def verify_app_codesign(
    app_path: Path,
    *,
    timeout_seconds: float = DEFAULT_CODESIGN_TIMEOUT_SECONDS,
) -> str:
    """Verify macOS codesign integrity (--verify --deep --strict) fail-closed."""
    if app_path.is_symlink() or not app_path.is_dir() or app_path.suffix != ".app":
        raise IntegrityError(f"invalid macOS .app bundle for codesign verification: {app_path}")
    codesign_bin = Path("/usr/bin/codesign")
    if not codesign_bin.is_file() or not os.access(codesign_bin, os.X_OK):
        raise IntegrityError(f"macOS codesign tool unavailable: {codesign_bin}")
    try:
        proc = subprocess.run(
            [str(codesign_bin), "--verify", "--deep", "--strict", "--verbose=2", str(app_path)],
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout_seconds,
        )
    except subprocess.TimeoutExpired as exc:
        raise IntegrityError(
            f"codesign verification timed out after {timeout_seconds:g}s for {app_path}"
        ) from exc
    except OSError as exc:
        raise IntegrityError(f"failed to execute codesign for {app_path}: {exc}") from exc

    combined = "\n".join(
        part for part in (proc.stdout.strip(), proc.stderr.strip()) if part
    ).strip()
    if proc.returncode != 0:
        raise IntegrityError(
            f"codesign verification failed for {app_path} (exit {proc.returncode}): {combined}"
        )
    return combined
