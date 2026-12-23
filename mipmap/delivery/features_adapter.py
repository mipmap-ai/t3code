from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from .constants import (
    COMMIT_SHA_RE,
    DEFAULT_FEATURES_REL_PATH,
    DEFAULT_UPSTREAM_VERSION,
    PATCH_ID_RE,
)
from .errors import ManifestError
from .paths import assert_safe_relative_path, resolve_contained_path


@dataclass(frozen=True)
class CommandSpec:
    name: str
    run: str


@dataclass(frozen=True)
class JourneySpec:
    name: str
    proves: str
    run: str


@dataclass(frozen=True)
class BaseSpec:
    version: str
    commit: str


@dataclass(frozen=True)
class FeatureSpec:
    id: str
    title: str
    summary: str
    version: int
    base: BaseSpec
    checks: tuple[CommandSpec, ...]
    journeys: tuple[JourneySpec, ...]
    theme_preset: str | None = None

    def to_patcher_payload(self) -> dict[str, object]:
        return {
            "id": self.id,
            "title": self.title,
            "summary": self.summary,
            "version": self.version,
        }


def _merged_upstream_version(features_path: Path) -> str | None:
    """Version of the last upstream release merged after the import.

    features.json keeps the import base unchanged because check_drift.py verifies it.
    """
    record = features_path.with_name("upstream.json")
    if not record.is_file():
        return None
    try:
        version = json.loads(record.read_text(encoding="utf-8"))["version"]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ManifestError(f"invalid upstream record {record}: {exc}") from exc
    if not isinstance(version, str) or not version.strip():
        raise ManifestError(f"invalid upstream version in {record}")
    return version.strip()


@dataclass(frozen=True)
class FeatureCatalog:
    schema_version: int | str
    source_path: Path
    digest_sha256: str
    features: tuple[FeatureSpec, ...]
    upstream_base_version: str = DEFAULT_UPSTREAM_VERSION

    def to_patcher_payload(self) -> list[dict[str, object]]:
        return [feature.to_patcher_payload() for feature in self.features]

    def feature_ids(self) -> tuple[str, ...]:
        return tuple(feature.id for feature in self.features)


def _require_non_empty_str(obj: dict[str, Any], key: str, ctx: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ManifestError(f"{ctx}.{key} must be a non-empty string")
    return value


def _require_patch_id(raw: Any, ctx: str) -> str:
    if not isinstance(raw, str) or not PATCH_ID_RE.match(raw):
        raise ManifestError(f"{ctx} must be a valid patch/feature id, got {raw!r}")
    return raw


def _parse_command(raw: Any, ctx: str) -> CommandSpec:
    if not isinstance(raw, dict):
        raise ManifestError(f"{ctx} must be an object")
    return CommandSpec(
        name=_require_non_empty_str(raw, "name", ctx),
        run=_require_non_empty_str(raw, "run", ctx),
    )


def _parse_journey(raw: Any, ctx: str) -> JourneySpec:
    if not isinstance(raw, dict):
        raise ManifestError(f"{ctx} must be an object")
    return JourneySpec(
        name=_require_non_empty_str(raw, "name", ctx),
        proves=_require_non_empty_str(raw, "proves", ctx),
        run=_require_non_empty_str(raw, "run", ctx),
    )


def _parse_base(raw: Any, ctx: str) -> BaseSpec:
    if not isinstance(raw, dict):
        raise ManifestError(f"{ctx}.base must be an object")
    version = _require_non_empty_str(raw, "version", f"{ctx}.base")
    commit = _require_non_empty_str(raw, "commit", f"{ctx}.base")
    if not COMMIT_SHA_RE.match(commit):
        raise ManifestError(f"{ctx}.base.commit must be a 40-char lowercase hex SHA, got {commit!r}")
    return BaseSpec(version=version, commit=commit)


def _parse_feature_entry(raw: Any, index: int) -> FeatureSpec:
    ctx = f"features[{index}]"
    if not isinstance(raw, dict):
        raise ManifestError(f"{ctx} must be an object")

    feature_id = _require_patch_id(raw.get("id"), f"{ctx}.id")
    title = _require_non_empty_str(raw, "title", ctx)
    summary = _require_non_empty_str(raw, "summary", ctx)

    raw_version = raw.get("version", 1)
    if isinstance(raw_version, bool) or not isinstance(raw_version, int) or raw_version < 1:
        raise ManifestError(f"{ctx}.version must be a positive integer, got {raw_version!r}")

    theme_preset_raw = raw.get("themePreset")
    theme_preset: str | None = None
    if theme_preset_raw is not None:
        theme_preset = _require_patch_id(theme_preset_raw, f"{ctx}.themePreset")

    base = _parse_base(raw.get("base"), ctx)

    raw_checks = raw.get("checks")
    if not isinstance(raw_checks, list):
        raise ManifestError(f"{ctx}.checks must be an array")
    checks = tuple(_parse_command(item, f"{ctx}.checks[{i}]") for i, item in enumerate(raw_checks))

    if len({check.name for check in checks}) != len(checks):
        raise ManifestError(f"{ctx}.checks contains duplicate check names")

    raw_journeys = raw.get("journeys")
    if not isinstance(raw_journeys, list) or len(raw_journeys) == 0:
        raise ManifestError(f"{ctx}.journeys must be a non-empty array")
    journeys = tuple(_parse_journey(item, f"{ctx}.journeys[{i}]") for i, item in enumerate(raw_journeys))

    if feature_id == "supernova-mobile":
        journeys = tuple(
            replace(journey, run=journey.run + ' --reporter=default --reporter=json --outputFile.json="$MIPMAP_EVIDENCE/react-compiler.json"')
            if "vp test run src/reactCompilerCoverage.test.ts " in journey.run
            else journey
            for journey in journeys
        )

    seen_journeys: set[str] = set()
    for journey in journeys:
        if journey.name in seen_journeys:
            raise ManifestError(f"{ctx}.journeys contains duplicate journey name {journey.name!r}")
        seen_journeys.add(journey.name)

    return FeatureSpec(
        id=feature_id,
        title=title,
        summary=summary,
        version=raw_version,
        base=base,
        checks=checks,
        journeys=journeys,
        theme_preset=theme_preset,
    )


def load_feature_catalog(
    repo_root: Path,
    *,
    features_rel_path: str = DEFAULT_FEATURES_REL_PATH,
    expected_feature_count: int | None = None,
    expected_feature_ids: tuple[str, ...] | None = None,
) -> FeatureCatalog:
    """
    Isolated adapter for mipmap/features.json.

    Expects a JSON object containing a non-empty `features` array where each entry
    carries the original patch manifest fields (`id`, `title`, `summary`, `version`,
    `base`, `checks`, `journeys`, optional `themePreset`).
    """
    rel_path = assert_safe_relative_path(features_rel_path)
    resolved_path = resolve_contained_path(repo_root, rel_path, reject_symlinks_outside=True)
    if not resolved_path.is_file():
        raise ManifestError(f"feature catalog not found: {resolved_path}")

    raw_bytes = resolved_path.read_bytes()
    digest_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ManifestError(f"failed to parse {resolved_path} as UTF-8 JSON: {exc}") from exc

    if not isinstance(parsed, dict):
        raise ManifestError(f"{resolved_path} must contain a top-level JSON object")

    raw_features = parsed.get("features")
    if not isinstance(raw_features, list) or len(raw_features) == 0:
        raise ManifestError(f"{resolved_path} must contain a non-empty 'features' array")

    schema_version = parsed.get("schemaVersion", 1)
    if isinstance(schema_version, bool):
        raise ManifestError(f"{resolved_path} schemaVersion must be a positive integer or non-empty string")
    if isinstance(schema_version, int):
        if schema_version < 1:
            raise ManifestError(f"{resolved_path} schemaVersion must be >= 1, got {schema_version!r}")
    elif isinstance(schema_version, str):
        if not schema_version.strip():
            raise ManifestError(f"{resolved_path} schemaVersion must be a non-empty string")
    else:
        raise ManifestError(
            f"{resolved_path} schemaVersion must be a positive integer or non-empty string, got {schema_version!r}"
        )

    features: list[FeatureSpec] = []
    seen_ids: set[str] = set()
    for idx, entry in enumerate(raw_features):
        spec = _parse_feature_entry(entry, idx)
        if spec.id in seen_ids:
            raise ManifestError(f"duplicate feature id in {resolved_path}: {spec.id!r}")
        seen_ids.add(spec.id)
        features.append(spec)

    has_feature_controls_journey = any(
        journey.name in ("feature-controls", "feature_controls")
        or "patcher/journeys/feature-controls.mjs" in journey.run
        for feature in features
        for journey in feature.journeys
    )
    feature_controls_script = repo_root.resolve(strict=False) / "patcher" / "journeys" / "feature-controls.mjs"
    if not has_feature_controls_journey and (
        parsed.get("generatedBy") == "import_mipmap.py" or feature_controls_script.is_file()
    ):
        controls = JourneySpec(
            name="feature-controls",
            proves="Independent local feature controls persist and reset without data loss.",
            run='. "$T3_PATCHER_ENV" && node patcher/journeys/feature-controls.mjs',
        )
        for idx, spec in enumerate(features):
            if spec.id == "journey-kit":
                features[idx] = replace(spec, journeys=(*spec.journeys, controls))
                break

    upstream_base_version = features[0].base.version
    bases = parsed.get("bases")
    if isinstance(bases, dict):
        upstream = bases.get("upstream")
        if isinstance(upstream, dict):
            raw_upstream_ver = upstream.get("version")
            if isinstance(raw_upstream_ver, str) and raw_upstream_ver.strip():
                upstream_base_version = raw_upstream_ver.strip()
    upstream_base_version = _merged_upstream_version(resolved_path) or upstream_base_version

    if expected_feature_count is not None and len(features) != expected_feature_count:
        raise ManifestError(
            f"expected {expected_feature_count} features in {resolved_path}, found {len(features)}"
        )

    if expected_feature_ids is not None:
        actual_set = set(seen_ids)
        expected_set = set(expected_feature_ids)
        if actual_set != expected_set:
            missing = sorted(expected_set - actual_set)
            extra = sorted(actual_set - expected_set)
            raise ManifestError(
                f"feature id mismatch in {resolved_path} (missing={missing}, extra={extra})"
            )

    return FeatureCatalog(
        schema_version=schema_version,
        source_path=resolved_path,
        digest_sha256=digest_sha256,
        features=tuple(features),
        upstream_base_version=upstream_base_version,
    )
