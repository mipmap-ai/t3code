from __future__ import annotations

import hashlib
import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .constants import ArtifactClass, MANIFEST_SCHEMA_VERSION, SHA256_RE
from .errors import IntegrityError
from .paths import assert_no_symlink_escape, assert_safe_relative_path


@dataclass(frozen=True)
class BundleManifest:
    schema_version: str
    app_name: str
    bundle_sha256: str
    entries: tuple[dict[str, Any], ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "schemaVersion": self.schema_version,
            "appName": self.app_name,
            "bundleSha256": self.bundle_sha256,
            "entries": list(self.entries),
        }


def canonical_json_bytes(data: Any) -> bytes:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def compute_bundle_manifest(app_path: Path) -> BundleManifest:
    if app_path.is_symlink() or not app_path.is_dir():
        raise IntegrityError(f"bundle path must be a real directory: {app_path}")

    app_root = app_path.resolve(strict=True)
    entries: list[dict[str, Any]] = []

    for dirpath, dirnames, filenames in os.walk(app_root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        current_dir = Path(dirpath)

        for name in list(dirnames):
            candidate = current_dir / name
            if candidate.is_symlink():
                dirnames.remove(name)
                rel = candidate.relative_to(app_root).as_posix()
                link_target = os.readlink(candidate)
                if os.path.isabs(link_target):
                    raise IntegrityError(f"absolute symlink forbidden inside bundle: {rel} -> {link_target}")
                assert_no_symlink_escape(app_root, candidate)
                entries.append({"path": rel, "type": "symlink", "target": link_target})

        for name in filenames:
            candidate = current_dir / name
            rel = candidate.relative_to(app_root).as_posix()
            st = os.lstat(candidate)
            if stat.S_ISLNK(st.st_mode):
                link_target = os.readlink(candidate)
                if os.path.isabs(link_target):
                    raise IntegrityError(f"absolute symlink forbidden inside bundle: {rel} -> {link_target}")
                assert_no_symlink_escape(app_root, candidate)
                entries.append({"path": rel, "type": "symlink", "target": link_target})
            elif stat.S_ISREG(st.st_mode):
                is_exec = bool(st.st_mode & 0o111)
                entries.append(
                    {
                        "path": rel,
                        "type": "file",
                        "sha256": sha256_file(candidate),
                        "size": st.st_size,
                        "executable": is_exec,
                    }
                )
            else:
                raise IntegrityError(f"unsupported non-regular file inside bundle: {rel}")

    entries.sort(key=lambda item: item["path"])
    root_payload = {"appName": app_path.name, "entries": entries}
    bundle_sha256 = hashlib.sha256(canonical_json_bytes(root_payload)).hexdigest()

    return BundleManifest(
        schema_version=MANIFEST_SCHEMA_VERSION,
        app_name=app_path.name,
        bundle_sha256=bundle_sha256,
        entries=tuple(entries),
    )


def verify_staged_artifact_integrity(
    artifact_dir: Path,
    *,
    expected_bundle_sha256: str | None = None,
) -> tuple[Path, dict[str, Any], dict[str, Any]]:
    if not artifact_dir.is_dir() or artifact_dir.is_symlink():
        raise IntegrityError(f"staged artifact directory missing or invalid: {artifact_dir}")

    manifest_path = artifact_dir / "manifest.json"
    receipt_path = artifact_dir / "receipt.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise IntegrityError(f"missing staged manifest.json: {manifest_path}")
    if not receipt_path.is_file() or receipt_path.is_symlink():
        raise IntegrityError(f"missing staged receipt.json: {receipt_path}")

    try:
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        receipt_data = json.loads(receipt_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise IntegrityError(f"failed to read staged metadata in {artifact_dir}: {exc}") from exc

    if not isinstance(manifest_data, dict) or not isinstance(receipt_data, dict):
        raise IntegrityError("staged manifest.json and receipt.json must be JSON objects")

    stored_digest = manifest_data.get("bundleSha256")
    if not isinstance(stored_digest, str) or not SHA256_RE.match(stored_digest):
        raise IntegrityError(f"invalid bundleSha256 in manifest.json: {stored_digest!r}")

    if artifact_dir.name != stored_digest:
        raise IntegrityError(
            f"content-addressed directory name {artifact_dir.name!r} != manifest bundleSha256 {stored_digest!r}"
        )

    if expected_bundle_sha256 is not None and stored_digest != expected_bundle_sha256:
        raise IntegrityError(
            f"staged digest {stored_digest!r} != expected digest {expected_bundle_sha256!r}"
        )

    if receipt_data.get("bundleSha256") != stored_digest:
        raise IntegrityError("receipt.json bundleSha256 does not match manifest.json")

    if receipt_data.get("artifactClass") != ArtifactClass.LOCAL_TEST_UNSIGNED.value:
        raise IntegrityError(
            f"receipt.json has invalid artifactClass: {receipt_data.get('artifactClass')!r}"
        )
    if receipt_data.get("distributionAllowed") is not False:
        raise IntegrityError("receipt.json must declare distributionAllowed=false")
    if receipt_data.get("signedPublicRelease") is not False:
        raise IntegrityError("receipt.json must declare signedPublicRelease=false")

    manifest_sha_expected = receipt_data.get("manifestSha256")
    manifest_sha_actual = sha256_file(manifest_path)
    if manifest_sha_expected != manifest_sha_actual:
        raise IntegrityError(
            f"manifest.json tamper detected (expected {manifest_sha_expected!r}, got {manifest_sha_actual!r})"
        )

    app_name = manifest_data.get("appName")
    if not isinstance(app_name, str) or not app_name.endswith(".app"):
        raise IntegrityError(f"invalid appName in manifest.json: {app_name!r}")
    assert_safe_relative_path(app_name)

    app_path = artifact_dir / app_name
    recomputed = compute_bundle_manifest(app_path)
    if recomputed.bundle_sha256 != stored_digest:
        raise IntegrityError(
            f"bundle tamper detected in {app_path} (expected {stored_digest}, got {recomputed.bundle_sha256})"
        )
    if list(recomputed.entries) != manifest_data.get("entries"):
        raise IntegrityError(f"bundle entry table mismatch in {app_path}")

    return app_path, manifest_data, receipt_data
