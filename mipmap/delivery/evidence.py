from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Iterable

from .constants import ArtifactClass, EVIDENCE_SCHEMA_VERSION, SHA256_RE
from .errors import EvidenceError
from .features_adapter import FeatureCatalog
from .integrity import sha256_file
from .paths import assert_safe_relative_path, resolve_contained_path

EVIDENCE_METADATA_FILES: tuple[str, ...] = (
    "summary.json",
    "build.json",
    "checks.json",
    "journeys.json",
)

_CACHE_HIT_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^\s*cache:\s*hit\b", re.MULTILINE),
    re.compile(r"patcher/check:\s+all\s+\d+\s+test file\(s\)\s+already passed in check:changed\b"),
    re.compile(r"patcher/check:\s+i18n catalogs already verified for\b"),
)
_CACHE_UPDATED_PATTERN = re.compile(r"^\s*cache:\s*updated\b", re.MULTILINE)


def classify_check_cache_hit(log_text: str) -> tuple[bool, str]:
    """Truthfully classify whether a check log represents a cache hit."""
    for pattern in _CACHE_HIT_PATTERNS:
        if pattern.search(log_text):
            return True, "hit"
    if _CACHE_UPDATED_PATTERN.search(log_text):
        return False, "updated"
    return False, "miss"


def summarize_check_cache(
    repo_checks: list[dict[str, Any]],
    feature_checks: list[dict[str, Any]],
) -> dict[str, int]:
    repo_hits = sum(1 for rec in repo_checks if rec.get("cacheHit") is True)
    feature_hits = sum(1 for rec in feature_checks if rec.get("cacheHit") is True)
    total = len(repo_checks) + len(feature_checks)
    total_hits = repo_hits + feature_hits
    return {
        "repoChecksTotal": len(repo_checks),
        "repoChecksCacheHits": repo_hits,
        "featureChecksTotal": len(feature_checks),
        "featureChecksCacheHits": feature_hits,
        "totalChecks": total,
        "totalCacheHits": total_hits,
        "executedFresh": total - total_hits,
    }


def compute_evidence_file_digests(evidence_dir: Path) -> dict[str, str]:
    digests: dict[str, str] = {}
    for filename in EVIDENCE_METADATA_FILES:
        path = resolve_contained_path(evidence_dir, Path(filename), reject_symlinks_outside=True)
        if not path.is_file() or path.is_symlink():
            raise EvidenceError(f"missing {filename}: {path}")
        digests[filename] = sha256_file(path)
    return digests


def _read_json_object(path: Path, label: str) -> dict[str, Any]:
    if not path.is_file() or path.is_symlink():
        raise EvidenceError(f"missing {label}: {path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise EvidenceError(f"failed to parse {label} at {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise EvidenceError(f"{label} must be a JSON object: {path}")
    return data


def _verify_log_record(evidence_dir: Path, record: dict[str, Any], ctx: str) -> Path:
    if record.get("exitCode") != 0:
        raise EvidenceError(f"{ctx} did not pass (exitCode={record.get('exitCode')!r})")
    log_rel = record.get("logPath")
    log_sha = record.get("logSha256")
    if not isinstance(log_rel, str) or not log_rel:
        raise EvidenceError(f"{ctx} missing logPath")
    if not isinstance(log_sha, str) or not SHA256_RE.match(log_sha):
        raise EvidenceError(f"{ctx} missing or invalid logSha256")
    rel = assert_safe_relative_path(log_rel)
    log_path = resolve_contained_path(evidence_dir, rel, reject_symlinks_outside=True)
    if not log_path.is_file() or log_path.is_symlink():
        raise EvidenceError(f"{ctx} log file missing: {log_path}")
    actual_sha = sha256_file(log_path)
    if actual_sha != log_sha:
        raise EvidenceError(
            f"{ctx} log tamper detected for {log_rel} (expected {log_sha}, got {actual_sha})"
        )
    return log_path


def _verify_check_cache_truthfulness(
    record: dict[str, Any],
    log_path: Path,
    ctx: str,
) -> None:
    if "cacheHit" not in record:
        return
    recorded_hit = record.get("cacheHit")
    if not isinstance(recorded_hit, bool):
        raise EvidenceError(f"{ctx} cacheHit must be a boolean")
    log_text = log_path.read_text(encoding="utf-8", errors="replace")
    actual_hit, _status = classify_check_cache_hit(log_text)
    if recorded_hit != actual_hit:
        raise EvidenceError(
            f"{ctx} cacheHit mismatch (recorded={recorded_hit}, log indicates {actual_hit})"
        )


def verify_staged_evidence_bundle(
    evidence_dir: Path,
    *,
    expected_head_commit: str,
    expected_features_digest: str,
    expected_bundle_sha256: str,
    require_repo_checks: bool = True,
    required_feature_checks: Iterable[tuple[str, str]] | None = None,
    required_journeys: Iterable[tuple[str, str]] | None = None,
    expected_file_digests: dict[str, str] | None = None,
) -> dict[str, Any]:
    if not evidence_dir.is_dir() or evidence_dir.is_symlink():
        raise EvidenceError(f"evidence directory missing or invalid: {evidence_dir}")

    if expected_file_digests is not None:
        actual_digests = compute_evidence_file_digests(evidence_dir)
        for filename in EVIDENCE_METADATA_FILES:
            expected_sha = expected_file_digests.get(filename)
            if not isinstance(expected_sha, str) or not SHA256_RE.match(expected_sha):
                raise EvidenceError(f"release record missing valid digest for {filename}")
            if actual_digests[filename] != expected_sha:
                raise EvidenceError(
                    f"staged evidence {filename} tamper detected "
                    f"(expected {expected_sha}, got {actual_digests[filename]})"
                )

    summary = _read_json_object(evidence_dir / "summary.json", "summary.json")
    build = _read_json_object(evidence_dir / "build.json", "build.json")
    checks = _read_json_object(evidence_dir / "checks.json", "checks.json")
    journeys = _read_json_object(evidence_dir / "journeys.json", "journeys.json")

    if summary.get("schemaVersion") != EVIDENCE_SCHEMA_VERSION:
        raise EvidenceError(f"unexpected evidence schemaVersion: {summary.get('schemaVersion')!r}")
    if summary.get("passed") is not True:
        raise EvidenceError("evidence summary.json does not report passed=true")
    if summary.get("artifactClass") != ArtifactClass.LOCAL_TEST_UNSIGNED.value:
        raise EvidenceError(
            f"evidence summary.json has invalid artifactClass: {summary.get('artifactClass')!r}"
        )
    if summary.get("repoHead") != expected_head_commit:
        raise EvidenceError(
            f"evidence repoHead {summary.get('repoHead')!r} != expected {expected_head_commit!r}"
        )
    if summary.get("featuresDigest") != expected_features_digest:
        raise EvidenceError(
            f"evidence featuresDigest {summary.get('featuresDigest')!r} != expected {expected_features_digest!r}"
        )
    if summary.get("bundleSha256") != expected_bundle_sha256:
        raise EvidenceError(
            f"evidence bundleSha256 {summary.get('bundleSha256')!r} != bundle {expected_bundle_sha256!r}"
        )

    if build.get("bundleSha256") is not None and build.get("bundleSha256") != expected_bundle_sha256:
        raise EvidenceError(
            f"build.json bundleSha256 {build.get('bundleSha256')!r} != bundle {expected_bundle_sha256!r}"
        )

    build_steps = build.get("steps")
    if not isinstance(build_steps, list) or len(build_steps) == 0:
        raise EvidenceError("build.json must contain a non-empty steps list")
    for idx, step in enumerate(build_steps):
        if not isinstance(step, dict):
            raise EvidenceError(f"build.json steps[{idx}] must be an object")
        _verify_log_record(evidence_dir, step, f"build.steps[{idx}]")

    repo_check_records = checks.get("repoChecks")
    if not isinstance(repo_check_records, list):
        raise EvidenceError("checks.json repoChecks must be a list")
    if require_repo_checks and len(repo_check_records) == 0:
        raise EvidenceError("checks.json repoChecks must be non-empty")
    for idx, rec in enumerate(repo_check_records):
        if not isinstance(rec, dict):
            raise EvidenceError(f"checks.json repoChecks[{idx}] must be an object")
        log_path = _verify_log_record(evidence_dir, rec, f"checks.repoChecks[{idx}]")
        _verify_check_cache_truthfulness(rec, log_path, f"checks.repoChecks[{idx}]")

    feature_check_records = checks.get("featureChecks")
    if not isinstance(feature_check_records, list):
        raise EvidenceError("checks.json featureChecks must be a list")
    seen_checks: dict[tuple[str, str], dict[str, Any]] = {}
    for idx, rec in enumerate(feature_check_records):
        if not isinstance(rec, dict):
            raise EvidenceError(f"checks.json featureChecks[{idx}] must be an object")
        fid = rec.get("featureId")
        cname = rec.get("name")
        if not isinstance(fid, str) or not isinstance(cname, str):
            raise EvidenceError(f"checks.json featureChecks[{idx}] missing featureId/name")
        log_path = _verify_log_record(evidence_dir, rec, f"checks.featureChecks[{fid}:{cname}]")
        _verify_check_cache_truthfulness(rec, log_path, f"checks.featureChecks[{fid}:{cname}]")
        seen_checks[(fid, cname)] = rec

    if "cacheSummary" in checks:
        expected_cache_summary = summarize_check_cache(repo_check_records, feature_check_records)
        if checks.get("cacheSummary") != expected_cache_summary:
            raise EvidenceError("checks.json cacheSummary does not match verified check records")

    if required_feature_checks is not None:
        for fid, cname in required_feature_checks:
            if (fid, cname) not in seen_checks:
                raise EvidenceError(
                    f"missing required feature check evidence for {fid}:{cname}"
                )

    journey_records = journeys.get("journeys")
    if not isinstance(journey_records, list) or len(journey_records) == 0:
        raise EvidenceError("journeys.json journeys must be a non-empty list")
    seen_journeys: dict[tuple[str, str], dict[str, Any]] = {}
    for idx, rec in enumerate(journey_records):
        if not isinstance(rec, dict):
            raise EvidenceError(f"journeys.json journeys[{idx}] must be an object")
        fid = rec.get("featureId")
        jname = rec.get("name")
        if not isinstance(fid, str) or not isinstance(jname, str):
            raise EvidenceError(f"journeys.json journeys[{idx}] missing featureId/name")
        _verify_log_record(evidence_dir, rec, f"journeys[{fid}:{jname}]")

        ev_rel = rec.get("evidenceDir")
        if not isinstance(ev_rel, str) or not ev_rel:
            raise EvidenceError(f"journeys[{fid}:{jname}] missing evidenceDir")
        ev_path = resolve_contained_path(
            evidence_dir, assert_safe_relative_path(ev_rel), reject_symlinks_outside=True
        )
        if not ev_path.is_dir() or ev_path.is_symlink():
            raise EvidenceError(f"journeys[{fid}:{jname}] evidenceDir missing: {ev_path}")
        artifacts = rec.get("artifacts")
        if not isinstance(artifacts, list) or len(artifacts) == 0:
            raise EvidenceError(
                f"journeys[{fid}:{jname}] must record at least one evidence artifact"
            )
        for art in artifacts:
            if not isinstance(art, dict):
                raise EvidenceError(f"journeys[{fid}:{jname}] artifact entry must be an object")
            art_rel = art.get("path")
            art_sha = art.get("sha256")
            if not isinstance(art_rel, str) or not isinstance(art_sha, str) or not SHA256_RE.match(art_sha):
                raise EvidenceError(f"journeys[{fid}:{jname}] invalid artifact entry: {art!r}")
            art_path = resolve_contained_path(
                evidence_dir, assert_safe_relative_path(art_rel), reject_symlinks_outside=True
            )
            if not art_path.is_file() or art_path.is_symlink():
                raise EvidenceError(f"journeys[{fid}:{jname}] evidence file missing: {art_path}")
            if sha256_file(art_path) != art_sha:
                raise EvidenceError(
                    f"journeys[{fid}:{jname}] evidence file tampered: {art_rel}"
                )

        seen_journeys[(fid, jname)] = rec

    if required_journeys is not None:
        for fid, jname in required_journeys:
            if (fid, jname) not in seen_journeys:
                raise EvidenceError(
                    f"missing required journey evidence for {fid}:{jname}"
                )

    return summary


def verify_evidence_bundle(
    evidence_dir: Path,
    catalog: FeatureCatalog,
    *,
    expected_head_commit: str,
    expected_bundle_sha256: str,
    require_repo_checks: bool = True,
) -> dict[str, Any]:
    required_checks = [
        (feature.id, check.name)
        for feature in catalog.features
        for check in feature.checks
    ]
    required_journeys = [
        (feature.id, journey.name)
        for feature in catalog.features
        for journey in feature.journeys
    ]
    return verify_staged_evidence_bundle(
        evidence_dir,
        expected_head_commit=expected_head_commit,
        expected_features_digest=catalog.digest_sha256,
        expected_bundle_sha256=expected_bundle_sha256,
        require_repo_checks=require_repo_checks,
        required_feature_checks=required_checks,
        required_journeys=required_journeys,
    )
