from __future__ import annotations

import ctypes
import json
import os
import secrets
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .channel import (
    _channel_lock,
    _copy_tree_safe,
    _fsync_dir,
    _utc_now_iso,
    _write_json_atomic,
    verify_channel,
)
from .constants import (
    ArtifactClass,
    DEFAULT_INSTALL_TARGET_APP,
    DEFAULT_PROCESS_CHECK_TIMEOUT_SECONDS,
    FALLBACK_SCHEMA_VERSION,
    INSTALL_STATE_SCHEMA_VERSION,
    RELEASE_ID_RE,
    SHA256_RE,
)
from .errors import DeliveryError, InstallError, IntegrityError
from .identity import (
    AppIdentity,
    enforce_local_artifact_policy,
    verify_app_codesign,
    verify_app_identity,
)
from .integrity import compute_bundle_manifest, sha256_file
from .paths import (
    assert_isolated_shadow_root,
    assert_valid_install_target,
    resolve_contained_path,
)

_RENAME_SWAP = 0x00000002

ProcessChecker = Callable[[Path], tuple[int, ...]]
CodesignVerifier = Callable[[Path], str]


@dataclass(frozen=True)
class InstallResult:
    release_id: str
    bundle_sha256: str
    target_app: Path
    bundle_id: str
    short_version: str
    fallback_id: str | None
    fallback_bundle_sha256: str | None
    state_path: Path


def find_running_app_pids(
    target_app: Path,
    *,
    timeout_seconds: float = DEFAULT_PROCESS_CHECK_TIMEOUT_SECONDS,
) -> tuple[int, ...]:
    """Return PIDs of any running process executing inside target_app/Contents/."""
    ps_bin = Path("/bin/ps")
    if not ps_bin.is_file() or not os.access(ps_bin, os.X_OK):
        raise InstallError(f"process inspection tool unavailable: {ps_bin}")

    prefixes: list[str] = []
    raw_candidates = [
        os.path.abspath(str(target_app)),
        str(target_app.resolve(strict=False)),
    ]
    for candidate in list(raw_candidates):
        if candidate.startswith("/private/var/"):
            raw_candidates.append(candidate[len("/private"):])
        elif candidate.startswith("/var/"):
            raw_candidates.append("/private" + candidate)
        elif candidate.startswith("/private/tmp/"):
            raw_candidates.append(candidate[len("/private"):])
        elif candidate.startswith("/tmp/"):
            raw_candidates.append("/private" + candidate)
    for candidate in raw_candidates:
        marker = f"{candidate.rstrip('/')}/Contents/"
        if marker not in prefixes:
            prefixes.append(marker)

    try:
        proc = subprocess.run(
            [str(ps_bin), "-axww", "-o", "pid=,args="],
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout_seconds,
        )
    except subprocess.TimeoutExpired as exc:
        raise InstallError(
            f"process check timed out after {timeout_seconds:g}s while checking {target_app}"
        ) from exc
    except OSError as exc:
        raise InstallError(f"failed to execute {ps_bin}: {exc}") from exc

    if proc.returncode != 0:
        raise InstallError(
            f"process check failed (exit {proc.returncode}): {proc.stderr.strip()}"
        )

    self_pid = os.getpid()
    pids: list[int] = []
    for raw_line in proc.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) < 2:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        if pid == self_pid:
            continue
        args_str = parts[1]
        if any(args_str.startswith((prefix, "/bin/sh " + prefix)) for prefix in prefixes):
            pids.append(pid)
    return tuple(sorted(set(pids)))


class AppRunningError(InstallError):
    """The app was still running at an installation guard."""


def assert_app_stopped(
    target_app: Path,
    *,
    process_checker: ProcessChecker | None = None,
) -> None:
    checker = find_running_app_pids if process_checker is None else process_checker
    running_pids = checker(target_app)
    if running_pids:
        raise AppRunningError(
            f"refusing to modify {target_app}: Ultra is currently running "
            f"(pids={list(running_pids)}); quit Ultra and retry"
        )


def _atomic_swap_dirs(src: Path, dst: Path) -> None:
    """Atomically exchange two paths on the same macOS volume using renamex_np(RENAME_SWAP)."""
    try:
        libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        renamex_np = libc.renamex_np
        renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        renamex_np.restype = ctypes.c_int
    except OSError as exc:
        raise InstallError(f"macOS atomic swap (renamex_np) unavailable: {exc}") from exc

    rc = renamex_np(os.fsencode(src), os.fsencode(dst), _RENAME_SWAP)
    if rc != 0:
        err_no = ctypes.get_errno()
        raise InstallError(
            f"atomic swap failed between {src} and {dst}: {os.strerror(err_no)} (errno={err_no})"
        )
    _fsync_dir(dst.parent)


def _install_dir(shadow_resolved: Path) -> Path:
    return resolve_contained_path(shadow_resolved, Path("install"))


def _install_state_path(install_dir: Path) -> Path:
    return resolve_contained_path(install_dir, Path("install-state.json"))


def _read_install_state(install_dir: Path) -> dict[str, Any] | None:
    state_path = _install_state_path(install_dir)
    if not state_path.exists():
        return None
    if not state_path.is_file() or state_path.is_symlink():
        raise InstallError(f"invalid install-state.json: {state_path}")
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise InstallError(f"corrupt install-state.json: {exc}") from exc
    if not isinstance(data, dict):
        raise InstallError("install-state.json must be a JSON object")
    return data


def _save_fallback_bundle(
    *,
    fallbacks_dir: Path,
    fallback_id: str,
    old_app_path: Path,
    target_app: Path,
    replaced_by_release_id: str,
    previous_release_id: str | None,
) -> tuple[str, AppIdentity]:
    if not RELEASE_ID_RE.match(fallback_id):
        raise InstallError(f"invalid fallback_id: {fallback_id!r}")

    old_identity = verify_app_identity(old_app_path, allow_legacy_release=False)
    old_manifest = compute_bundle_manifest(old_app_path)
    old_digest = old_manifest.bundle_sha256

    fallbacks_dir.mkdir(parents=True, exist_ok=True)
    final_dir = resolve_contained_path(fallbacks_dir, Path(fallback_id))
    if final_dir.exists() or final_dir.is_symlink():
        raise InstallError(f"fallback_id already exists: {fallback_id!r}")

    tmp_dir = fallbacks_dir / f".tmp-{fallback_id}-{os.getpid()}-{secrets.token_hex(6)}"
    try:
        tmp_dir.mkdir(parents=True, exist_ok=False)
        saved_app = tmp_dir / old_manifest.app_name
        _copy_tree_safe(old_app_path, saved_app)

        recomputed = compute_bundle_manifest(saved_app)
        if recomputed.bundle_sha256 != old_digest:
            raise IntegrityError("preserved fallback bundle digest mismatch after copy")

        manifest_path = tmp_dir / "manifest.json"
        _write_json_atomic(manifest_path, old_manifest.to_dict())
        manifest_sha = sha256_file(manifest_path)

        fallback_record: dict[str, Any] = {
            "schemaVersion": FALLBACK_SCHEMA_VERSION,
            "fallbackId": fallback_id,
            "capturedAt": _utc_now_iso(),
            "targetApp": str(target_app),
            "appName": old_manifest.app_name,
            "bundleSha256": old_digest,
            "manifestSha256": manifest_sha,
            "bundleId": old_identity.bundle_id,
            "shortVersion": old_identity.short_version,
            "bundleVersion": old_identity.bundle_version,
            "previousReleaseId": previous_release_id,
            "replacedByReleaseId": replaced_by_release_id,
        }
        _write_json_atomic(tmp_dir / "fallback.json", fallback_record)

        os.replace(tmp_dir, final_dir)
        _fsync_dir(fallbacks_dir)
    except BaseException:
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    return old_digest, old_identity


def _verify_fallback_bundle(
    fallbacks_dir: Path,
    fallback_id: str,
    *,
    expected_app_name: str,
    codesign_verifier: CodesignVerifier,
) -> tuple[Path, AppIdentity, dict[str, Any]]:
    if not RELEASE_ID_RE.match(fallback_id):
        raise InstallError(f"invalid fallback_id: {fallback_id!r}")
    fb_dir = resolve_contained_path(
        fallbacks_dir, Path(fallback_id), reject_symlinks_outside=True
    )
    if not fb_dir.is_dir() or fb_dir.is_symlink():
        raise InstallError(f"fallback directory not found: {fallback_id!r}")

    record_path = resolve_contained_path(fb_dir, Path("fallback.json"), reject_symlinks_outside=True)
    manifest_path = resolve_contained_path(fb_dir, Path("manifest.json"), reject_symlinks_outside=True)
    if not record_path.is_file() or record_path.is_symlink():
        raise InstallError(f"fallback record missing: {record_path}")
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise IntegrityError(f"fallback manifest missing: {manifest_path}")

    try:
        record = json.loads(record_path.read_text(encoding="utf-8"))
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise IntegrityError(f"failed to parse fallback metadata for {fallback_id!r}: {exc}") from exc

    if not isinstance(record, dict) or not isinstance(manifest_data, dict):
        raise IntegrityError(f"fallback metadata must be JSON objects for {fallback_id!r}")
    if record.get("fallbackId") != fallback_id:
        raise IntegrityError(f"fallbackId mismatch in {record_path}")

    expected_digest = record.get("bundleSha256")
    if not isinstance(expected_digest, str) or not SHA256_RE.match(expected_digest):
        raise IntegrityError(f"invalid bundleSha256 in {record_path}")

    if manifest_data.get("bundleSha256") != expected_digest:
        raise IntegrityError(f"fallback manifest bundleSha256 mismatch for {fallback_id!r}")
    if record.get("manifestSha256") != sha256_file(manifest_path):
        raise IntegrityError(f"fallback manifest.json tamper detected for {fallback_id!r}")

    app_name = record.get("appName")
    if app_name != expected_app_name or manifest_data.get("appName") != expected_app_name:
        raise InstallError(
            f"fallback appName {app_name!r} does not match expected {expected_app_name!r}"
        )

    fb_app = resolve_contained_path(fb_dir, Path(expected_app_name), reject_symlinks_outside=True)
    recomputed = compute_bundle_manifest(fb_app)
    if recomputed.bundle_sha256 != expected_digest:
        raise IntegrityError(
            f"fallback bundle tamper detected for {fallback_id!r} "
            f"(expected {expected_digest}, got {recomputed.bundle_sha256})"
        )
    if list(recomputed.entries) != manifest_data.get("entries"):
        raise IntegrityError(f"fallback bundle entry table mismatch for {fallback_id!r}")

    identity = verify_app_identity(
        fb_app,
        allow_legacy_release=False,
        expected_version=record.get("shortVersion")
        if isinstance(record.get("shortVersion"), str)
        else None,
    )
    codesign_verifier(fb_app)
    return fb_app, identity, record


def install_release(
    *,
    shadow_root: Path,
    target_app: Path = Path(DEFAULT_INSTALL_TARGET_APP),
    release_id: str | None = None,
    process_checker: ProcessChecker | None = None,
    codesign_verifier: CodesignVerifier | None = None,
    progress: Callable[[str], None] | None = None,
) -> InstallResult:
    """
    Explicitly install a verified local release from <shadow_root>/channel into target_app
    (default /Applications/Ultra.app).

    Fail-closed guarantees:
    - Target app must be stopped before and at swap time.
    - Source release is fully verified (channel, manifest, receipt, evidence, identity, codesign).
    - Bundle is staged on the target volume and re-verified (identity, digest, codesign) before swap.
    - Existing Ultra.app is atomically swapped via macOS renamex_np(RENAME_SWAP) and preserved as a
      verified fallback under <shadow_root>/install/fallbacks/.
    """
    enforce_local_artifact_policy(
        artifact_class=ArtifactClass.LOCAL_TEST_UNSIGNED,
        signed=False,
        notarize=False,
        publish=False,
    )
    shadow_resolved = assert_isolated_shadow_root(shadow_root)
    target_resolved = assert_valid_install_target(target_app, shadow_root=shadow_resolved)
    install_dir = _install_dir(shadow_resolved)
    fallbacks_dir = resolve_contained_path(install_dir, Path("fallbacks"))
    verify_codesign = verify_app_codesign if codesign_verifier is None else codesign_verifier

    with _channel_lock(install_dir):
        assert_app_stopped(target_resolved, process_checker=process_checker)

        verified = verify_channel(shadow_root=shadow_resolved, release_id=release_id)
        resolved_release_id = str(verified["releaseId"])
        expected_digest = str(verified["bundleSha256"])
        expected_version = str(verified["shortVersion"])
        source_app = Path(str(verified["appPath"]))

        if source_app.name != target_resolved.name:
            raise InstallError(
                f"verified release bundle name {source_app.name!r} does not match "
                f"install target {target_resolved.name!r}"
            )

        source_identity = verify_app_identity(
            source_app,
            allow_legacy_release=False,
            expected_version=expected_version,
        )
        if target_resolved == Path(DEFAULT_INSTALL_TARGET_APP) and source_identity.bundle_id != "ai.mipmap.desktop":
            raise InstallError("release does not have the installed Ultra bundle identifier")
        verify_codesign(source_app)

        had_existing = target_resolved.exists() or target_resolved.is_symlink()
        if had_existing:
            if target_resolved.is_symlink() or not target_resolved.is_dir():
                raise InstallError(
                    f"existing install target must be a real .app directory, not symlink/file: {target_resolved}"
                )
            # Refuse to overwrite an unrelated non-Ultra bundle at target_app.
            existing = verify_app_identity(target_resolved, allow_legacy_release=False)
            if existing.bundle_id != source_identity.bundle_id:
                raise InstallError("existing application has a different bundle identifier")
            verify_codesign(target_resolved)

        prev_state = _read_install_state(install_dir)
        prev_release_id = (
            prev_state.get("activeReleaseId")
            if isinstance(prev_state, dict) and isinstance(prev_state.get("activeReleaseId"), str)
            else None
        )
        fallback_history = (
            list(prev_state.get("fallbackHistory", []))
            if isinstance(prev_state, dict) and isinstance(prev_state.get("fallbackHistory"), list)
            else []
        )
        install_history = (
            list(prev_state.get("installHistory", []))
            if isinstance(prev_state, dict) and isinstance(prev_state.get("installHistory"), list)
            else []
        )
        rollbacks = (
            list(prev_state.get("rollbacks", []))
            if isinstance(prev_state, dict) and isinstance(prev_state.get("rollbacks"), list)
            else []
        )

        staging_dir = (
            target_resolved.parent
            / f".{target_resolved.name}.staging.{os.getpid()}.{secrets.token_hex(6)}"
        )
        preserve_stage = False
        swapped = False
        moved_fresh = False
        fallback_id: str | None = None
        fallback_digest: str | None = None

        try:
            staging_dir.mkdir(parents=True, exist_ok=False)
            staged_app = staging_dir / target_resolved.name
            if progress is not None:
                progress("Copying the new version…")
            _copy_tree_safe(source_app, staged_app)

            if progress is not None:
                progress("Checking the copy…")
            staged_identity = verify_app_identity(
                staged_app,
                allow_legacy_release=False,
                expected_version=expected_version,
            )
            staged_manifest = compute_bundle_manifest(staged_app)
            if staged_manifest.bundle_sha256 != expected_digest:
                raise IntegrityError(
                    f"staged install bundle digest mismatch before swap "
                    f"(expected {expected_digest}, got {staged_manifest.bundle_sha256})"
                )
            verify_codesign(staged_app)

            if progress is not None:
                progress("Installing Ultra…")
            assert_app_stopped(target_resolved, process_checker=process_checker)
            if had_existing:
                _atomic_swap_dirs(staged_app, target_resolved)
                swapped = True
            else:
                os.replace(staged_app, target_resolved)
                _fsync_dir(target_resolved.parent)
                moved_fresh = True

            if progress is not None:
                progress("Verifying the installed app…")
            # Verify installed target after atomic swap/move.
            post_identity = verify_app_identity(
                target_resolved,
                allow_legacy_release=False,
                expected_version=expected_version,
            )
            post_manifest = compute_bundle_manifest(target_resolved)
            if post_manifest.bundle_sha256 != expected_digest:
                raise IntegrityError(
                    f"installed bundle digest mismatch after swap "
                    f"(expected {expected_digest}, got {post_manifest.bundle_sha256})"
                )
            verify_codesign(target_resolved)

            if swapped:
                if progress is not None:
                    progress("Saving the previous version…")
                stamp = _utc_now_iso().replace(":", "").replace("-", "")
                fallback_id = f"fallback-{stamp}-{secrets.token_hex(4)}"
                fallback_digest, _old_identity = _save_fallback_bundle(
                    fallbacks_dir=fallbacks_dir,
                    fallback_id=fallback_id,
                    old_app_path=staged_app,
                    target_app=target_resolved,
                    replaced_by_release_id=resolved_release_id,
                    previous_release_id=prev_release_id,
                )
                fallback_history.append(fallback_id)

            install_history.append(
                {
                    "releaseId": resolved_release_id,
                    "bundleSha256": expected_digest,
                    "shortVersion": post_identity.short_version,
                    "bundleId": post_identity.bundle_id,
                    "fallbackId": fallback_id,
                    "installedAt": _utc_now_iso(),
                }
            )
            state_path = _install_state_path(install_dir)
            _write_json_atomic(
                state_path,
                {
                    "schemaVersion": INSTALL_STATE_SCHEMA_VERSION,
                    "targetApp": str(target_resolved),
                    "activeReleaseId": resolved_release_id,
                    "activeBundleSha256": expected_digest,
                    "activeBundleId": staged_identity.bundle_id,
                    "activeShortVersion": staged_identity.short_version,
                    "activeFallbackId": fallback_id
                    if fallback_id is not None
                    else (fallback_history[-1] if fallback_history else None),
                    "fallbackHistory": fallback_history,
                    "installHistory": install_history,
                    "rollbacks": rollbacks,
                    "updatedAt": _utc_now_iso(),
                },
            )
        except BaseException:
            if swapped:
                try:
                    _atomic_swap_dirs(staged_app, target_resolved)
                except BaseException as recovery_error:
                    preserve_stage = True
                    raise InstallError(f"automatic recovery failed; previous app retained in {staging_dir}") from recovery_error
            elif moved_fresh and target_resolved.exists():
                shutil.rmtree(target_resolved, ignore_errors=True)
            raise
        finally:
            if not preserve_stage and staging_dir.exists():
                shutil.rmtree(staging_dir, ignore_errors=True)

        return InstallResult(
            release_id=resolved_release_id,
            bundle_sha256=expected_digest,
            target_app=target_resolved,
            bundle_id=source_identity.bundle_id,
            short_version=source_identity.short_version,
            fallback_id=fallback_id,
            fallback_bundle_sha256=fallback_digest,
            state_path=state_path,
        )


def rollback_install(
    *,
    shadow_root: Path,
    target_app: Path = Path(DEFAULT_INSTALL_TARGET_APP),
    fallback_id: str | None = None,
    process_checker: ProcessChecker | None = None,
    codesign_verifier: CodesignVerifier | None = None,
) -> dict[str, Any]:
    """
    Atomically roll back target_app (default /Applications/Ultra.app) to a preserved,
    verified fallback bundle under <shadow_root>/install/fallbacks/.
    """
    shadow_resolved = assert_isolated_shadow_root(shadow_root)
    target_resolved = assert_valid_install_target(target_app, shadow_root=shadow_resolved)
    install_dir = _install_dir(shadow_resolved)
    fallbacks_dir = resolve_contained_path(install_dir, Path("fallbacks"))
    verify_codesign = verify_app_codesign if codesign_verifier is None else codesign_verifier

    with _channel_lock(install_dir):
        assert_app_stopped(target_resolved, process_checker=process_checker)

        state = _read_install_state(install_dir)
        if state is None:
            raise InstallError("cannot rollback install: no install state exists")

        fallback_history = state.get("fallbackHistory")
        if not isinstance(fallback_history, list) or not all(
            isinstance(item, str) for item in fallback_history
        ):
            raise InstallError("corrupt install-state.json: invalid fallbackHistory")

        if fallback_id is None:
            active_fb = state.get("activeFallbackId")
            if not isinstance(active_fb, str) or not active_fb:
                raise InstallError("cannot rollback install: no preserved fallback exists")
            target_fallback_id = active_fb
        else:
            target_fallback_id = fallback_id

        fb_app, fb_identity, fb_record = _verify_fallback_bundle(
            fallbacks_dir,
            target_fallback_id,
            expected_app_name=target_resolved.name,
            codesign_verifier=verify_codesign,
        )
        fb_digest = str(fb_record["bundleSha256"])
        if state.get("targetApp") != str(target_resolved) or fb_record.get("targetApp") != str(target_resolved):
            raise InstallError("fallback belongs to another target")
        if target_resolved.exists():
            existing = verify_app_identity(target_resolved, allow_legacy_release=False)
            if existing.bundle_id != fb_identity.bundle_id or compute_bundle_manifest(target_resolved).bundle_sha256 != state.get("activeBundleSha256"):
                raise IntegrityError("installed application changed since last install")

        had_existing = target_resolved.exists() or target_resolved.is_symlink()
        if had_existing and (target_resolved.is_symlink() or not target_resolved.is_dir()):
            raise InstallError(
                f"existing install target must be a real .app directory: {target_resolved}"
            )

        staging_dir = (
            target_resolved.parent
            / f".{target_resolved.name}.rollback.{os.getpid()}.{secrets.token_hex(6)}"
        )
        preserve_stage = False
        swapped = False
        moved_fresh = False

        try:
            staging_dir.mkdir(parents=True, exist_ok=False)
            staged_fb = staging_dir / target_resolved.name
            _copy_tree_safe(fb_app, staged_fb)

            verify_app_identity(
                staged_fb,
                allow_legacy_release=False,
                expected_version=fb_identity.short_version,
            )
            staged_manifest = compute_bundle_manifest(staged_fb)
            if staged_manifest.bundle_sha256 != fb_digest:
                raise IntegrityError(
                    f"staged fallback digest mismatch before rollback swap "
                    f"(expected {fb_digest}, got {staged_manifest.bundle_sha256})"
                )
            verify_codesign(staged_fb)

            assert_app_stopped(target_resolved, process_checker=process_checker)

            if had_existing:
                _atomic_swap_dirs(staged_fb, target_resolved)
                swapped = True
            else:
                os.replace(staged_fb, target_resolved)
                _fsync_dir(target_resolved.parent)
                moved_fresh = True

            verify_app_identity(
                target_resolved,
                allow_legacy_release=False,
                expected_version=fb_identity.short_version,
            )
            post_manifest = compute_bundle_manifest(target_resolved)
            if post_manifest.bundle_sha256 != fb_digest:
                raise IntegrityError(
                    f"restored bundle digest mismatch after rollback swap "
                    f"(expected {fb_digest}, got {post_manifest.bundle_sha256})"
                )
            verify_codesign(target_resolved)

            matching = [i for i, fid in enumerate(fallback_history) if fid == target_fallback_id]
            if matching:
                remaining_fallbacks = fallback_history[: matching[-1]]
            else:
                remaining_fallbacks = list(fallback_history)

            rollbacks = (
                list(state.get("rollbacks", []))
                if isinstance(state.get("rollbacks"), list)
                else []
            )
            rollbacks.append(
                {
                    "fromReleaseId": state.get("activeReleaseId"),
                    "fromBundleSha256": state.get("activeBundleSha256"),
                    "toFallbackId": target_fallback_id,
                    "toReleaseId": fb_record.get("previousReleaseId"),
                    "toBundleSha256": fb_digest,
                    "rolledBackAt": _utc_now_iso(),
                }
            )
            new_state: dict[str, Any] = {
                "schemaVersion": INSTALL_STATE_SCHEMA_VERSION,
                "targetApp": str(target_resolved),
                "activeReleaseId": fb_record.get("previousReleaseId"),
                "activeBundleSha256": fb_digest,
                "activeBundleId": fb_identity.bundle_id,
                "activeShortVersion": fb_identity.short_version,
                "activeFallbackId": remaining_fallbacks[-1] if remaining_fallbacks else None,
                "fallbackHistory": remaining_fallbacks,
                "installHistory": state.get("installHistory", []),
                "rollbacks": rollbacks,
                "updatedAt": _utc_now_iso(),
            }
            _write_json_atomic(_install_state_path(install_dir), new_state)
            return new_state
        except BaseException:
            if swapped:
                try:
                    _atomic_swap_dirs(staged_fb, target_resolved)
                except BaseException as recovery_error:
                    preserve_stage = True
                    raise InstallError(f"automatic recovery failed; previous app retained in {staging_dir}") from recovery_error
            elif moved_fresh and target_resolved.exists():
                shutil.rmtree(target_resolved, ignore_errors=True)
            raise
        finally:
            if not preserve_stage and staging_dir.exists():
                shutil.rmtree(staging_dir, ignore_errors=True)


def install_status(
    *,
    shadow_root: Path,
    target_app: Path = Path(DEFAULT_INSTALL_TARGET_APP),
    process_checker: ProcessChecker | None = None,
) -> dict[str, Any]:
    """Read-only status of target_app and <shadow_root>/install/."""
    shadow_resolved = assert_isolated_shadow_root(shadow_root)
    target_resolved = assert_valid_install_target(target_app, shadow_root=shadow_resolved)
    install_dir = _install_dir(shadow_resolved)
    fallbacks_dir = resolve_contained_path(install_dir, Path("fallbacks"))

    checker = find_running_app_pids if process_checker is None else process_checker
    running_pids = checker(target_resolved)

    target_exists = target_resolved.exists()
    target_identity: dict[str, Any] | None = None
    target_identity_error: str | None = None
    if target_exists:
        try:
            ident = verify_app_identity(target_resolved, allow_legacy_release=False)
            target_identity = {
                "bundleId": ident.bundle_id,
                "bundleName": ident.bundle_name,
                "displayName": ident.display_name,
                "shortVersion": ident.short_version,
                "bundleVersion": ident.bundle_version,
                "executableName": ident.executable_name,
            }
        except DeliveryError as exc:
            target_identity_error = str(exc)

    state = _read_install_state(install_dir) if install_dir.is_dir() else None
    available_fallbacks: list[str] = []
    if fallbacks_dir.is_dir():
        available_fallbacks = sorted(
            entry.name
            for entry in fallbacks_dir.iterdir()
            if entry.is_dir() and not entry.is_symlink() and not entry.name.startswith(".")
        )

    return {
        "targetApp": str(target_resolved),
        "targetExists": target_exists,
        "targetRunning": bool(running_pids),
        "runningPids": list(running_pids),
        "targetIdentity": target_identity,
        "targetIdentityError": target_identity_error,
        "installedState": state,
        "availableFallbacks": available_fallbacks,
    }
