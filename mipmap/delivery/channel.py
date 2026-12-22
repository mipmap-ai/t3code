from __future__ import annotations

import contextlib
import datetime
import fcntl
import json
import os
import secrets
import shutil
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

from .constants import (
    ArtifactClass,
    CHANNEL_NAME,
    CHANNEL_SCHEMA_VERSION,
    COMMIT_SHA_RE,
    RECEIPT_SCHEMA_VERSION,
    RELEASE_ID_RE,
    SHA256_RE,
)
from .errors import ChannelError, EvidenceError, IntegrityError, TreeValidationError
from .evidence import (
    compute_evidence_file_digests,
    verify_evidence_bundle,
    verify_staged_evidence_bundle,
)
from .features_adapter import FeatureCatalog
from .identity import (
    AppIdentity,
    enforce_local_artifact_policy,
    validate_source_tree,
    verify_app_identity,
)
from .integrity import compute_bundle_manifest, sha256_file, verify_staged_artifact_integrity
from .migration_safety import release_metadata as migration_release_metadata
from .paths import assert_isolated_shadow_root, assert_no_symlink_escape, resolve_contained_path


@dataclass(frozen=True)
class StagedRelease:
    release_id: str
    bundle_sha256: str
    artifact_dir: Path
    app_path: Path
    evidence_dir: Path
    state_path: Path
    previous_release_id: str | None


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _fsync_dir(directory: Path) -> None:
    try:
        fd = os.open(str(directory), os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.parent / f".{path.name}.tmp.{os.getpid()}.{secrets.token_hex(6)}"
    data = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    try:
        with tmp_path.open("wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
        _fsync_dir(path.parent)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def _copy_tree_safe(src: Path, dst: Path) -> None:
    src_root = src.resolve(strict=True)
    if dst.exists() or dst.is_symlink():
        raise ChannelError(f"destination already exists: {dst}")
    dst.mkdir(parents=True, exist_ok=False)

    for dirpath, dirnames, filenames in os.walk(src_root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        cur_src = Path(dirpath)
        rel_dir = cur_src.relative_to(src_root)
        cur_dst = dst / rel_dir
        cur_dst.mkdir(parents=True, exist_ok=True)

        for name in list(dirnames):
            cand = cur_src / name
            if cand.is_symlink():
                dirnames.remove(name)
                link_target = os.readlink(cand)
                if os.path.isabs(link_target):
                    raise IntegrityError(
                        f"refusing absolute symlink during staging: {cand} -> {link_target}"
                    )
                assert_no_symlink_escape(src_root, cand)
                os.symlink(link_target, cur_dst / name)

        for name in filenames:
            cand = cur_src / name
            target_file = cur_dst / name
            st = os.lstat(cand)
            if stat.S_ISLNK(st.st_mode):
                link_target = os.readlink(cand)
                if os.path.isabs(link_target):
                    raise IntegrityError(
                        f"refusing absolute symlink during staging: {cand} -> {link_target}"
                    )
                assert_no_symlink_escape(src_root, cand)
                os.symlink(link_target, target_file)
            elif stat.S_ISREG(st.st_mode):
                shutil.copy2(cand, target_file, follow_symlinks=False)
            else:
                raise IntegrityError(f"unsupported non-regular file during staging: {cand}")


@contextlib.contextmanager
def _channel_lock(channel_dir: Path) -> Iterator[None]:
    channel_dir.mkdir(parents=True, exist_ok=True)
    lock_path = channel_dir / ".lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _ensure_channel_metadata(channel_dir: Path) -> None:
    meta_path = channel_dir / "channel.json"
    if meta_path.is_file():
        data = json.loads(meta_path.read_text(encoding="utf-8"))
        if data.get("channel") != CHANNEL_NAME:
            raise ChannelError(f"unexpected channel name in {meta_path}: {data.get('channel')!r}")
        if data.get("artifactClass") != ArtifactClass.LOCAL_TEST_UNSIGNED.value:
            raise ChannelError(
                f"unexpected artifactClass in {meta_path}: {data.get('artifactClass')!r}"
            )
        if data.get("distributionAllowed") is not False:
            raise ChannelError(f"channel.json must forbid distribution: {meta_path}")
        return
    _write_json_atomic(
        meta_path,
        {
            "schemaVersion": CHANNEL_SCHEMA_VERSION,
            "channel": CHANNEL_NAME,
            "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
            "distributionAllowed": False,
            "signedPublicRelease": False,
            "officialUpdaterAllowed": False,
            "createdAt": _utc_now_iso(),
        },
    )


def _current_state_path(channel_dir: Path) -> Path:
    return channel_dir / "current-release.json"


def _read_current_state(channel_dir: Path) -> dict[str, Any] | None:
    state_path = _current_state_path(channel_dir)
    if not state_path.exists():
        return None
    if not state_path.is_file() or state_path.is_symlink():
        raise ChannelError(f"invalid current-release.json: {state_path}")
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ChannelError(f"corrupt current-release.json: {exc}") from exc
    if not isinstance(data, dict):
        raise ChannelError("current-release.json must be a JSON object")
    return data


def _release_dir(channel_dir: Path, release_id: str) -> Path:
    if not RELEASE_ID_RE.match(release_id):
        raise ChannelError(f"invalid release_id: {release_id!r}")
    return resolve_contained_path(
        channel_dir, Path("releases") / release_id, reject_symlinks_outside=True
    )


def _read_release_record(channel_dir: Path, release_id: str) -> tuple[Path, dict[str, Any]]:
    rel_dir = _release_dir(channel_dir, release_id)
    rel_path = resolve_contained_path(rel_dir, Path("release.json"), reject_symlinks_outside=True)
    if not rel_path.is_file() or rel_path.is_symlink():
        raise ChannelError(f"release record not found: {release_id!r}")
    try:
        data = json.loads(rel_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ChannelError(f"corrupt release record {release_id!r}: {exc}") from exc
    if not isinstance(data, dict):
        raise ChannelError(f"release record {release_id!r} must be a JSON object")
    return rel_dir, data


def _parse_pair_list(raw: Any, label: str) -> tuple[tuple[str, str], ...]:
    if not isinstance(raw, list):
        raise EvidenceError(f"release record missing {label} list")
    pairs: list[tuple[str, str]] = []
    for item in raw:
        if (
            not isinstance(item, list)
            or len(item) != 2
            or not isinstance(item[0], str)
            or not isinstance(item[1], str)
        ):
            raise EvidenceError(f"invalid entry in release record {label}: {item!r}")
        pairs.append((item[0], item[1]))
    return tuple(pairs)


def _verify_release_complete(
    channel_dir: Path,
    release_id: str,
) -> tuple[Path, Path, AppIdentity, dict[str, Any], dict[str, Any]]:
    rel_dir, record = _read_release_record(channel_dir, release_id)

    if record.get("releaseId") != release_id:
        raise ChannelError(f"release record releaseId mismatch for {release_id!r}")

    digest = record.get("bundleSha256")
    if not isinstance(digest, str) or not SHA256_RE.match(digest):
        raise ChannelError(f"invalid bundleSha256 in release record {release_id!r}")

    repo_head = record.get("repoHead")
    if not isinstance(repo_head, str) or not COMMIT_SHA_RE.match(repo_head):
        raise EvidenceError(f"invalid repoHead in release record {release_id!r}")

    features_digest = record.get("featuresDigest")
    if not isinstance(features_digest, str) or not SHA256_RE.match(features_digest):
        raise EvidenceError(f"invalid featuresDigest in release record {release_id!r}")

    artifact_dir = resolve_contained_path(
        channel_dir, Path("artifacts") / digest, reject_symlinks_outside=True
    )
    app_path, _manifest, _receipt = verify_staged_artifact_integrity(
        artifact_dir, expected_bundle_sha256=digest
    )
    identity = verify_app_identity(
        app_path,
        allow_legacy_release=True,
        expected_version=record.get("shortVersion")
        if isinstance(record.get("shortVersion"), str)
        else None,
    )

    staged_evidence_dir = resolve_contained_path(
        rel_dir, Path("evidence"), reject_symlinks_outside=True
    )
    file_digests = record.get("evidenceFileDigests")
    if not isinstance(file_digests, dict):
        raise EvidenceError(f"release record {release_id!r} missing evidenceFileDigests")

    required_checks = _parse_pair_list(record.get("requiredFeatureChecks"), "requiredFeatureChecks")
    required_journeys = _parse_pair_list(record.get("requiredJourneys"), "requiredJourneys")
    require_repo_checks = record.get("requireRepoChecks")
    if not isinstance(require_repo_checks, bool):
        raise EvidenceError(f"release record {release_id!r} missing requireRepoChecks boolean")

    summary = verify_staged_evidence_bundle(
        staged_evidence_dir,
        expected_head_commit=repo_head,
        expected_features_digest=features_digest,
        expected_bundle_sha256=digest,
        require_repo_checks=require_repo_checks,
        required_feature_checks=required_checks,
        required_journeys=required_journeys,
        expected_file_digests=file_digests,
    )
    return app_path, staged_evidence_dir, identity, record, summary


def stage_and_promote(
    *,
    repo_root: Path,
    shadow_root: Path,
    app_path: Path,
    evidence_dir: Path,
    catalog: FeatureCatalog,
    repo_head: str | None = None,
    release_id: str | None = None,
    expected_version: str | None = None,
    require_repo_checks: bool = True,
) -> StagedRelease:
    enforce_local_artifact_policy(
        artifact_class=ArtifactClass.LOCAL_TEST_UNSIGNED,
        signed=False,
        notarize=False,
        publish=False,
    )
    tree = validate_source_tree(
        repo_root,
        require_clean=True,
        expected_head_commit=repo_head,
    )
    catalog_path = resolve_contained_path(
        tree.repo_root,
        catalog.source_path,
        reject_symlinks_outside=True,
    )
    if not catalog_path.is_file() or sha256_file(catalog_path) != catalog.digest_sha256:
        raise TreeValidationError(
            f"feature catalog does not match verified source tree at stage: {catalog.source_path}"
        )
    verified_head = tree.head_commit
    shadow_resolved = assert_isolated_shadow_root(shadow_root, repo_root=tree.repo_root)
    channel_dir = resolve_contained_path(shadow_resolved, Path("channel"))

    identity: AppIdentity = verify_app_identity(app_path, expected_version=expected_version)
    bundle_manifest = compute_bundle_manifest(app_path)
    bundle_sha256 = bundle_manifest.bundle_sha256

    verify_evidence_bundle(
        evidence_dir,
        catalog,
        expected_head_commit=verified_head,
        expected_bundle_sha256=bundle_sha256,
        require_repo_checks=require_repo_checks,
    )

    if release_id is None:
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        release_id = f"shadow-{identity.short_version}-{stamp}-{bundle_sha256[:12]}"
    if not RELEASE_ID_RE.match(release_id):
        raise ChannelError(f"invalid release_id: {release_id!r}")

    required_checks = [
        [feature.id, check.name] for feature in catalog.features for check in feature.checks
    ]
    required_journeys = [
        [feature.id, journey.name] for feature in catalog.features for journey in feature.journeys
    ]

    with _channel_lock(channel_dir):
        _ensure_channel_metadata(channel_dir)
        artifacts_dir = resolve_contained_path(channel_dir, Path("artifacts"))
        releases_dir = resolve_contained_path(channel_dir, Path("releases"))
        artifacts_dir.mkdir(parents=True, exist_ok=True)
        releases_dir.mkdir(parents=True, exist_ok=True)

        final_release_dir = resolve_contained_path(releases_dir, Path(release_id))
        if final_release_dir.exists() or final_release_dir.is_symlink():
            raise ChannelError(f"release_id already exists: {release_id!r}")

        # 1. Content-addressed app bundle slot (immutable by bundleSha256).
        final_artifact_dir = resolve_contained_path(artifacts_dir, Path(bundle_sha256))
        if final_artifact_dir.exists():
            verify_staged_artifact_integrity(
                final_artifact_dir, expected_bundle_sha256=bundle_sha256
            )
            verify_app_identity(
                final_artifact_dir / bundle_manifest.app_name,
                expected_version=identity.short_version,
            )
        else:
            tmp_stage = (
                artifacts_dir / f".tmp-{bundle_sha256}-{os.getpid()}-{secrets.token_hex(6)}"
            )
            try:
                tmp_stage.mkdir(parents=True, exist_ok=False)
                staged_app_tmp = tmp_stage / bundle_manifest.app_name
                _copy_tree_safe(app_path, staged_app_tmp)

                manifest_path = tmp_stage / "manifest.json"
                _write_json_atomic(manifest_path, bundle_manifest.to_dict())
                manifest_sha256 = sha256_file(manifest_path)

                receipt_payload: dict[str, Any] = {
                    "schemaVersion": RECEIPT_SCHEMA_VERSION,
                    "channel": CHANNEL_NAME,
                    "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
                    "distributionAllowed": False,
                    "signedPublicRelease": False,
                    "signingRequired": False,
                    "officialUpdaterAllowed": False,
                    "stagedAt": _utc_now_iso(),
                    "bundleSha256": bundle_sha256,
                    "manifestSha256": manifest_sha256,
                    "identity": {
                        "bundleId": identity.bundle_id,
                        "bundleName": identity.bundle_name,
                        "displayName": identity.display_name,
                        "shortVersion": identity.short_version,
                        "bundleVersion": identity.bundle_version,
                        "executableName": identity.executable_name,
                    },
                }
                _write_json_atomic(tmp_stage / "receipt.json", receipt_payload)

                recomputed = compute_bundle_manifest(staged_app_tmp)
                if recomputed.bundle_sha256 != bundle_sha256:
                    raise IntegrityError("staged app copy digest mismatch before promotion")

                os.replace(tmp_stage, final_artifact_dir)
                _fsync_dir(artifacts_dir)
                verify_staged_artifact_integrity(
                    final_artifact_dir, expected_bundle_sha256=bundle_sha256
                )
                verify_app_identity(
                    final_artifact_dir / bundle_manifest.app_name,
                    expected_version=identity.short_version,
                )
            except BaseException:
                if tmp_stage.exists():
                    shutil.rmtree(tmp_stage, ignore_errors=True)
                raise

        prev_state = _read_current_state(channel_dir)
        previous_release_id = (
            prev_state.get("activeReleaseId")
            if isinstance(prev_state, dict) and isinstance(prev_state.get("activeReleaseId"), str)
            else None
        )
        history = (
            list(prev_state.get("history", []))
            if isinstance(prev_state, dict) and isinstance(prev_state.get("history"), list)
            else []
        )
        rollbacks = (
            list(prev_state.get("rollbacks", []))
            if isinstance(prev_state, dict) and isinstance(prev_state.get("rollbacks"), list)
            else []
        )

        # 2. Release-scoped immutable evidence & release record bound to exact (repoHead, featuresDigest, bundleSha256).
        tmp_release = (
            releases_dir / f".tmp-{release_id}-{os.getpid()}-{secrets.token_hex(6)}"
        )
        try:
            tmp_release.mkdir(parents=True, exist_ok=False)
            staged_evidence_tmp = tmp_release / "evidence"
            _copy_tree_safe(evidence_dir, staged_evidence_tmp)

            verify_evidence_bundle(
                staged_evidence_tmp,
                catalog,
                expected_head_commit=verified_head,
                expected_bundle_sha256=bundle_sha256,
                require_repo_checks=require_repo_checks,
            )
            evidence_digests = compute_evidence_file_digests(staged_evidence_tmp)

            release_record: dict[str, Any] = {
                "releaseId": release_id,
                "bundleSha256": bundle_sha256,
                "appName": bundle_manifest.app_name,
                "bundleId": identity.bundle_id,
                "shortVersion": identity.short_version,
                "repoHead": verified_head,
                "featuresDigest": catalog.digest_sha256,
                "featureIds": list(catalog.feature_ids()),
                "requireRepoChecks": require_repo_checks,
                "requiredFeatureChecks": required_checks,
                "requiredJourneys": required_journeys,
                "evidenceFileDigests": evidence_digests,
                "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
                "distributionAllowed": False,
                "signedPublicRelease": False,
                "stagedAt": _utc_now_iso(),
                "previousReleaseId": previous_release_id,
                # Read from the verified clean tree, so it describes exactly this bundle's schema.
                **migration_release_metadata(tree.repo_root),
            }
            _write_json_atomic(tmp_release / "release.json", release_record)
            os.replace(tmp_release, final_release_dir)
            _fsync_dir(releases_dir)
        except BaseException:
            if tmp_release.exists():
                shutil.rmtree(tmp_release, ignore_errors=True)
            raise

        # Verify complete staged release before atomic promotion.
        _verify_release_complete(channel_dir, release_id)

        # 3. Single atomic source of truth for the active release.
        state_path = _current_state_path(channel_dir)
        new_history = list(history)
        new_history.append(release_id)
        _write_json_atomic(
            state_path,
            {
                "channel": CHANNEL_NAME,
                "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
                "activeReleaseId": release_id,
                "activeBundleSha256": bundle_sha256,
                "updatedAt": _utc_now_iso(),
                "history": new_history,
                "rollbacks": rollbacks,
            },
        )

        return StagedRelease(
            release_id=release_id,
            bundle_sha256=bundle_sha256,
            artifact_dir=final_artifact_dir,
            app_path=final_artifact_dir / bundle_manifest.app_name,
            evidence_dir=final_release_dir / "evidence",
            state_path=state_path,
            previous_release_id=previous_release_id,
        )


def rollback_channel(
    *,
    shadow_root: Path,
    target_release_id: str | None = None,
) -> dict[str, Any]:
    shadow_resolved = assert_isolated_shadow_root(shadow_root)
    channel_dir = resolve_contained_path(shadow_resolved, Path("channel"))

    with _channel_lock(channel_dir):
        _ensure_channel_metadata(channel_dir)
        state = _read_current_state(channel_dir)
        if state is None:
            raise ChannelError("cannot rollback: no active release in shadow channel")

        active_release_id = state.get("activeReleaseId")
        history = state.get("history")
        if (
            not isinstance(active_release_id, str)
            or not isinstance(history, list)
            or not all(isinstance(item, str) for item in history)
        ):
            raise ChannelError("corrupt current-release.json: missing activeReleaseId or history")

        if target_release_id is None:
            if len(history) < 2 or history[-1] != active_release_id:
                raise ChannelError(
                    "cannot rollback: no previous release exists in channel history"
                )
            target_release_id = history[-2]
            new_history = history[:-1]
        else:
            if target_release_id == active_release_id:
                raise ChannelError(f"cannot rollback: {target_release_id!r} is already active")
            # If target is earlier in the active stack, walk backwards to it; otherwise append explicitly.
            matching_indices = [i for i, rid in enumerate(history) if rid == target_release_id]
            if matching_indices:
                new_history = history[: matching_indices[-1] + 1]
            else:
                new_history = list(history) + [target_release_id]

        # Fail closed: fully verify app integrity, identity, and ALL evidence logs/screenshots BEFORE flipping state.
        _app_path, _ev_dir, _identity, target_record, _summary = _verify_release_complete(
            channel_dir, target_release_id
        )
        target_digest = str(target_record["bundleSha256"])

        rollbacks = (
            list(state.get("rollbacks", [])) if isinstance(state.get("rollbacks"), list) else []
        )
        rollbacks.append(
            {
                "fromReleaseId": active_release_id,
                "toReleaseId": target_release_id,
                "toBundleSha256": target_digest,
                "rolledBackAt": _utc_now_iso(),
            }
        )

        new_state = {
            "channel": CHANNEL_NAME,
            "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
            "activeReleaseId": target_release_id,
            "activeBundleSha256": target_digest,
            "updatedAt": _utc_now_iso(),
            "history": new_history,
            "rollbacks": rollbacks,
        }
        _write_json_atomic(_current_state_path(channel_dir), new_state)
        return new_state


def verify_channel(
    *,
    shadow_root: Path,
    release_id: str | None = None,
) -> dict[str, Any]:
    shadow_resolved = assert_isolated_shadow_root(shadow_root)
    channel_dir = resolve_contained_path(shadow_resolved, Path("channel"))
    if not channel_dir.is_dir():
        raise ChannelError(f"shadow channel does not exist: {channel_dir}")

    _ensure_channel_metadata(channel_dir)
    state = _read_current_state(channel_dir)
    if state is None:
        raise ChannelError("shadow channel has no active release")

    if release_id is None:
        target_release_id = state.get("activeReleaseId")
        if not isinstance(target_release_id, str):
            raise ChannelError("current-release.json missing activeReleaseId")
        expected_digest = state.get("activeBundleSha256")
        if not isinstance(expected_digest, str) or not SHA256_RE.match(expected_digest):
            raise ChannelError("current-release.json missing valid activeBundleSha256")
    else:
        target_release_id = release_id
        expected_digest = None

    app_path, staged_evidence_dir, identity, record, summary = _verify_release_complete(
        channel_dir, target_release_id
    )
    digest = str(record["bundleSha256"])
    if expected_digest is not None and digest != expected_digest:
        raise ChannelError(
            f"activeBundleSha256 {expected_digest!r} != release record bundleSha256 {digest!r}"
        )

    return {
        "verified": True,
        "channel": CHANNEL_NAME,
        "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
        "releaseId": target_release_id,
        "bundleSha256": digest,
        "appPath": str(app_path),
        "evidenceDir": str(staged_evidence_dir),
        "bundleId": identity.bundle_id,
        "shortVersion": identity.short_version,
        "repoHead": record["repoHead"],
        "featuresDigest": record["featuresDigest"],
        "evidenceSummaryPassed": summary.get("passed"),
        # ultra-host auto-promotes only "additive" releases; records from before this field read as None.
        "migrationSafety": record.get("migrationSafety"),
        "additiveFromMigration": record.get("additiveFromMigration"),
    }


def channel_status(*, shadow_root: Path) -> dict[str, Any]:
    shadow_resolved = assert_isolated_shadow_root(shadow_root)
    channel_dir = resolve_contained_path(shadow_resolved, Path("channel"))
    if not channel_dir.is_dir():
        return {
            "initialized": False,
            "channel": CHANNEL_NAME,
            "shadowRoot": str(shadow_resolved),
            "activeReleaseId": None,
            "activeBundleSha256": None,
            "history": [],
        }
    state = _read_current_state(channel_dir)
    if state is None:
        return {
            "initialized": True,
            "channel": CHANNEL_NAME,
            "shadowRoot": str(shadow_resolved),
            "activeReleaseId": None,
            "activeBundleSha256": None,
            "history": [],
        }
    return {
        "initialized": True,
        "channel": CHANNEL_NAME,
        "shadowRoot": str(shadow_resolved),
        "artifactClass": state.get("artifactClass"),
        "activeReleaseId": state.get("activeReleaseId"),
        "activeBundleSha256": state.get("activeBundleSha256"),
        "updatedAt": state.get("updatedAt"),
        "history": state.get("history", []),
        "rollbacks": state.get("rollbacks", []),
    }
