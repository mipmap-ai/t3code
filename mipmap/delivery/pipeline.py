from __future__ import annotations

import datetime
import json
import os
import re
import secrets
import shlex
import signal
import subprocess
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from .channel import StagedRelease, stage_and_promote
from .constants import (
    ALLOWED_BUILD_TARGETS,
    ALLOWED_MAC_ARCHES,
    ArtifactClass,
    COMMIT_SHA_RE,
    DEFAULT_BUILD_TIMEOUT_SECONDS,
    DEFAULT_CHECK_TIMEOUT_SECONDS,
    DEFAULT_FEATURES_REL_PATH,
    DEFAULT_JOURNEY_TIMEOUT_SECONDS,
    DEFAULT_MAC_ARCH,
    EVIDENCE_SCHEMA_VERSION,
)
from .env import (
    IsolatedEnvironment,
    build_isolated_environment,
    load_public_connect_env,
    write_build_env_script,
)
from .errors import CommandExecutionError, IdentityError, PolicyViolationError, TreeValidationError
from .evidence import (
    classify_check_cache_hit,
    summarize_check_cache,
    verify_evidence_bundle,
)
from .features_adapter import CommandSpec, FeatureCatalog, load_feature_catalog
from .identity import (
    SourceTreeState,
    enforce_local_artifact_policy,
    validate_source_tree,
    verify_app_identity,
)
from .integrity import compute_bundle_manifest, sha256_file
from .moved_tests import load_moved_tests, resolve_test_command
from .paths import assert_isolated_shadow_root, resolve_contained_path
from .upstream_base import UPSTREAM, verify_upstream_base

_SAFE_LOG_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _slug(name: str) -> str:
    return _SAFE_LOG_RE.sub("-", name).strip("-") or "step"


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class PipelineConfig:
    repo_root: Path
    shadow_root: Path
    build_version: str
    arch: str = DEFAULT_MAC_ARCH
    target: str = "dir"
    features_rel_path: str = DEFAULT_FEATURES_REL_PATH
    cache_root: Path | None = None
    require_clean_tree: bool = True
    expected_head_commit: str | None = None
    expected_feature_count: int | None = None
    stage: bool = True
    release_id: str | None = None
    verify_workers: int = 1
    dry_run: bool = False
    artifact_class: ArtifactClass = ArtifactClass.LOCAL_TEST_UNSIGNED
    signed: bool = False
    notarize: bool = False
    publish: bool = False
    build_commands: tuple[CommandSpec, ...] | None = None
    repo_check_commands: tuple[CommandSpec, ...] | None = None
    built_app_rel_path: str | None = None
    build_timeout_seconds: float = DEFAULT_BUILD_TIMEOUT_SECONDS
    check_timeout_seconds: float = DEFAULT_CHECK_TIMEOUT_SECONDS
    journey_timeout_seconds: float = DEFAULT_JOURNEY_TIMEOUT_SECONDS
    node_bin_dir: Path | None = None
    pnpm_bin_dir: Path | None = None
    cargo_bin_dir: Path | None = None
    rustup_home: Path | None = None
    public_connect: str = "auto"


@dataclass(frozen=True)
class PipelineResult:
    run_id: str
    dry_run: bool
    repo_head: str
    features_digest: str
    feature_count: int
    evidence_dir: Path
    built_app_path: Path | None = None
    bundle_sha256: str | None = None
    staged_release: StagedRelease | None = None
    plan: dict[str, Any] = field(default_factory=dict)


def default_build_commands(output_dir: Path, arch: str, build_version: str) -> tuple[CommandSpec, ...]:
    cmd = (
        '. "$T3_PATCHER_ENV" && '
        f"node scripts/build-desktop-artifact.ts --platform mac --target dir "
        f"--arch {shlex.quote(arch)} --build-version {shlex.quote(build_version)} "
        f"--output-dir {shlex.quote(str(output_dir))}"
    )
    return (CommandSpec(name="build-mipmap-desktop-mac", run=cmd),)


def default_repo_check_commands(upstream: str) -> tuple[CommandSpec, ...]:
    """Checks what changed since `upstream`, a release version or a full commit."""
    ref = upstream if upstream.startswith("v") or COMMIT_SHA_RE.fullmatch(upstream) else f"v{upstream}"
    return (
        CommandSpec(
            name="changed-files",
            run=f'. "$T3_PATCHER_ENV" && pnpm exec vp run check:changed {shlex.quote(ref)}',
        ),
    )


def _discover_built_app(build_output_dir: Path, built_app_rel_path: str | None) -> Path:
    if built_app_rel_path is not None:
        candidate = resolve_contained_path(
            build_output_dir, Path(built_app_rel_path), reject_symlinks_outside=True
        )
        if not candidate.is_dir() or candidate.suffix != ".app":
            raise IdentityError(f"configured built app not found: {candidate}")
        return candidate

    matches = sorted(
        p for p in build_output_dir.rglob("*.app") if p.is_dir() and not p.is_symlink()
    )
    # Exclude nested helper .app bundles inside Frameworks/Helpers of a parent .app
    top_level = [
        p
        for p in matches
        if not any(parent.suffix == ".app" for parent in p.parents if parent != p)
    ]
    if len(top_level) != 1:
        raise IdentityError(
            f"expected exactly 1 built .app bundle under {build_output_dir}, found {len(top_level)}: "
            f"{[str(p) for p in top_level]}"
        )
    return top_level[0]


def _process_group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _terminate_process_group(pgid: int, grace_seconds: float = 0.5) -> None:
    if pgid <= 0:
        return
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except PermissionError:
        return

    deadline = time.monotonic() + grace_seconds
    while time.monotonic() < deadline:
        if not _process_group_alive(pgid):
            return
        time.sleep(0.02)

    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _wait_with_heartbeat(
    proc: subprocess.Popen[bytes],
    *,
    name: str,
    log_path: Path,
    timeout_seconds: float,
    heartbeat_seconds: float | None,
) -> int:
    if heartbeat_seconds is None or heartbeat_seconds <= 0:
        return proc.wait(timeout=timeout_seconds)
    started = time.monotonic()
    while True:
        remaining = max(0.0, timeout_seconds - (time.monotonic() - started))
        try:
            return proc.wait(timeout=min(remaining, heartbeat_seconds))
        except subprocess.TimeoutExpired:
            if remaining <= heartbeat_seconds:
                raise
        # Size only: the log can hold private values, and CI output is shared.
        print(
            f"Still running {name}: {time.monotonic() - started:.0f}s elapsed, "
            f"{log_path.stat().st_size} log bytes",
            flush=True,
        )


def _run_shell_command(
    *,
    repo_root: Path,
    command: CommandSpec,
    env: dict[str, str],
    log_path: Path,
    evidence_dir: Path,
    timeout_seconds: float,
    heartbeat_seconds: float | None = None,
) -> dict[str, Any]:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    started_at = _utc_now_iso()
    timed_out = False
    returncode = -1

    with log_path.open("wb") as log_handle:
        proc = subprocess.Popen(
            ["/bin/sh", "-c", command.run],
            cwd=str(repo_root),
            env=env,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        pgid = proc.pid
        try:
            returncode = _wait_with_heartbeat(
                proc,
                name=command.name,
                log_path=log_path,
                timeout_seconds=timeout_seconds,
                heartbeat_seconds=heartbeat_seconds,
            )
        except subprocess.TimeoutExpired:
            timed_out = True
            _terminate_process_group(pgid)
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                pass
        except BaseException:
            _terminate_process_group(pgid)
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                pass
            raise
        finally:
            if _process_group_alive(pgid):
                _terminate_process_group(pgid)

    finished_at = _utc_now_iso()
    log_rel = log_path.relative_to(evidence_dir).as_posix()
    log_sha = sha256_file(log_path)

    if timed_out:
        raise CommandExecutionError(
            f"command {command.name!r} timed out after {timeout_seconds:g}s (log={log_path})"
        )

    record = {
        "name": command.name,
        "command": command.run,
        "exitCode": returncode,
        "startedAt": started_at,
        "finishedAt": finished_at,
        "logPath": log_rel,
        "logSha256": log_sha,
    }
    if returncode != 0:
        tail = log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-10:]
        raise CommandExecutionError(
            f"command {command.name!r} failed (exit {returncode}; log={log_path}): "
            + " | ".join(tail)
        )
    return record


def _recheck_source_integrity(
    tree: SourceTreeState,
    catalog: FeatureCatalog,
    *,
    require_clean: bool,
    step_label: str,
) -> None:
    try:
        validate_source_tree(
            tree.repo_root,
            require_clean=require_clean,
            expected_head_commit=tree.head_commit,
        )
    except TreeValidationError as exc:
        raise TreeValidationError(
            f"source tree integrity changed after {step_label}: {exc}"
        ) from exc
    if not catalog.source_path.is_file() or sha256_file(catalog.source_path) != catalog.digest_sha256:
        raise TreeValidationError(
            f"feature catalog changed on disk after {step_label}: {catalog.source_path}"
        )


def _collect_journey_artifacts(journey_ev_dir: Path, evidence_dir: Path) -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = []
    if not journey_ev_dir.is_dir():
        return artifacts
    for dirpath, dirnames, filenames in os.walk(journey_ev_dir, followlinks=False):
        dirnames.sort()
        filenames.sort()
        cur = Path(dirpath)
        for name in filenames:
            candidate = cur / name
            if candidate.is_file() and not candidate.is_symlink():
                artifacts.append(
                    {
                        "path": candidate.relative_to(evidence_dir).as_posix(),
                        "sha256": sha256_file(candidate),
                        "size": candidate.stat().st_size,
                    }
                )
    artifacts.sort(key=lambda item: item["path"])
    return artifacts


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def run_pipeline(config: PipelineConfig) -> PipelineResult:
    enforce_local_artifact_policy(
        artifact_class=config.artifact_class,
        signed=config.signed,
        notarize=config.notarize,
        publish=config.publish,
    )
    if not config.dry_run and not config.require_clean_tree:
        raise PolicyViolationError(
            "allow-dirty / require_clean_tree=False is only permitted during plan (dry_run=True)"
        )
    if config.arch not in ALLOWED_MAC_ARCHES:
        raise PolicyViolationError(
            f"unsupported macOS arch {config.arch!r}; allowed: {sorted(ALLOWED_MAC_ARCHES)}"
        )
    if config.target not in ALLOWED_BUILD_TARGETS:
        raise PolicyViolationError(
            f"unsupported local shadow build target {config.target!r}; allowed: {sorted(ALLOWED_BUILD_TARGETS)}"
        )
    if not config.build_version.strip():
        raise PolicyViolationError("build_version must be a non-empty string")
    if config.public_connect not in ("auto", "required", "disabled"):
        raise PolicyViolationError(
            f"unsupported public_connect mode {config.public_connect!r}; "
            "allowed: 'auto', 'required', 'disabled'"
        )
    for label, timeout_val in (
        ("build_timeout_seconds", config.build_timeout_seconds),
        ("check_timeout_seconds", config.check_timeout_seconds),
        ("journey_timeout_seconds", config.journey_timeout_seconds),
    ):
        if timeout_val <= 0:
            raise PolicyViolationError(f"{label} must be > 0, got {timeout_val!r}")

    shadow_resolved = assert_isolated_shadow_root(config.shadow_root, repo_root=config.repo_root)
    tree = validate_source_tree(
        config.repo_root,
        require_clean=config.require_clean_tree,
        expected_head_commit=config.expected_head_commit,
        allow_active_dotenv=config.dry_run,
    )
    catalog: FeatureCatalog = load_feature_catalog(
        tree.repo_root,
        features_rel_path=config.features_rel_path,
        expected_feature_count=config.expected_feature_count,
    )
    moved_tests = load_moved_tests(tree.repo_root)
    features = tuple(
        replace(
            feature,
            checks=tuple(
                replace(c, run=resolve_test_command(c.run, tree.repo_root, moved_tests))
                for c in feature.checks
            ),
            journeys=tuple(
                replace(j, run=resolve_test_command(j.run, tree.repo_root, moved_tests))
                for j in feature.journeys
            ),
        )
        for feature in catalog.features
    )
    public_connect_env: dict[str, str] = (
        {}
        if config.public_connect == "disabled"
        else load_public_connect_env(
            tree.repo_root,
            required=(config.public_connect == "required"),
        )
    )

    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    run_id = f"run-{stamp}-{secrets.token_hex(4)}"

    isolated: IsolatedEnvironment = build_isolated_environment(
        repo_root=tree.repo_root,
        shadow_root=shadow_resolved,
        run_id=run_id,
        version=config.build_version,
        features_payload=catalog.to_patcher_payload(),
        cache_root=config.cache_root,
        verify_workers=config.verify_workers,
        node_bin_dir=config.node_bin_dir,
        pnpm_bin_dir=config.pnpm_bin_dir,
        cargo_bin_dir=config.cargo_bin_dir,
        rustup_home=config.rustup_home,
    )

    build_output_dir = resolve_contained_path(isolated.run_root, Path("build-output"))
    evidence_dir = resolve_contained_path(isolated.run_root, Path("evidence"))
    build_output_dir.mkdir(parents=True, exist_ok=True)
    evidence_dir.mkdir(parents=True, exist_ok=True)

    build_cmds = (
        config.build_commands
        if config.build_commands is not None
        else default_build_commands(build_output_dir, config.arch, config.build_version)
    )
    repo_check_cmds = (
        config.repo_check_commands
        if config.repo_check_commands is not None
        else default_repo_check_commands(
            catalog.upstream_base_commit or catalog.upstream_base_version
        )
    )

    plan_dict: dict[str, Any] = {
        "runId": run_id,
        "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
        "distributionAllowed": False,
        "signedPublicRelease": False,
        "repoRoot": str(tree.repo_root),
        "repoHead": tree.head_commit,
        "repoClean": tree.is_clean,
        "activeDotenvFiles": list(tree.active_dotenv_files),
        "shadowRoot": str(shadow_resolved),
        "cacheRoot": str(isolated.cache_root),
        "buildVersion": config.build_version,
        "arch": config.arch,
        "target": config.target,
        "featuresSchemaVersion": catalog.schema_version,
        "upstreamBaseVersion": catalog.upstream_base_version,
        "featuresPath": str(catalog.source_path),
        "featuresDigest": catalog.digest_sha256,
        "featureCount": len(catalog.features),
        "featureIds": list(catalog.feature_ids()),
        "envScript": str(isolated.env_script_path),
        "buildOutputDir": str(build_output_dir),
        "evidenceDir": str(evidence_dir),
        "buildCommands": [{"name": c.name, "run": c.run} for c in build_cmds],
        "repoChecks": [{"name": c.name, "run": c.run} for c in repo_check_cmds],
        "featureChecks": [
            {"featureId": f.id, "name": c.name, "run": c.run} for f in features for c in f.checks
        ],
        "manifestCheckCount": sum(len(f.checks) for f in catalog.features),
        "manifestJourneyCount": sum(len(f.journeys) for f in catalog.features),
        "timeouts": {
            "buildSeconds": config.build_timeout_seconds,
            "checkSeconds": config.check_timeout_seconds,
            "journeySeconds": config.journey_timeout_seconds,
        },
        "publicConnect": {
            "mode": config.public_connect,
            "enabled": bool(public_connect_env),
            "source": ".env.example" if public_connect_env else None,
            "keys": sorted(public_connect_env.keys()),
            "relayUrl": public_connect_env.get("T3CODE_RELAY_URL"),
            "jwtTemplate": public_connect_env.get("T3CODE_CLERK_JWT_TEMPLATE"),
        },
        "stage": config.stage,
    }

    if config.dry_run:
        return PipelineResult(
            run_id=run_id,
            dry_run=True,
            repo_head=tree.head_commit,
            features_digest=catalog.digest_sha256,
            feature_count=len(catalog.features),
            evidence_dir=evidence_dir,
            plan=plan_dict,
        )

    # The default checks compare with the recorded release, so prove the record before building.
    if config.repo_check_commands is None and catalog.upstream_base_commit is not None:
        verify_upstream_base(tree.repo_root, UPSTREAM)

    build_env = dict(isolated.env)
    build_env["MIPMAP_BUILD_OUTPUT_DIR"] = str(build_output_dir)
    if public_connect_env:
        build_env_script = write_build_env_script(isolated, public_connect_env)
        build_env.update(public_connect_env)
        build_env["T3_PATCHER_ENV"] = str(build_env_script)
        build_env["MIPMAP_DELIVERY_ENV"] = str(build_env_script)

    build_records: list[dict[str, Any]] = []
    for idx, cmd in enumerate(build_cmds):
        log_path = evidence_dir / "logs" / "build" / f"{idx:02d}-{_slug(cmd.name)}.log"
        build_records.append(
            _run_shell_command(
                repo_root=tree.repo_root,
                command=cmd,
                env=build_env,
                log_path=log_path,
                evidence_dir=evidence_dir,
                timeout_seconds=config.build_timeout_seconds,
            )
        )
        _recheck_source_integrity(
            tree,
            catalog,
            require_clean=config.require_clean_tree,
            step_label=f"build:{cmd.name}",
        )

    built_app_path = _discover_built_app(build_output_dir, config.built_app_rel_path)
    identity = verify_app_identity(built_app_path, expected_version=config.build_version)
    bundle_manifest = compute_bundle_manifest(built_app_path)
    bundle_sha256 = bundle_manifest.bundle_sha256

    _write_json(
        evidence_dir / "build.json",
        {
            "schemaVersion": EVIDENCE_SCHEMA_VERSION,
            "builtAppPath": str(built_app_path),
            "bundleId": identity.bundle_id,
            "shortVersion": identity.short_version,
            "bundleSha256": bundle_sha256,
            "publicConnectSource": ".env.example" if public_connect_env else None,
            "publicConnectKeys": sorted(public_connect_env.keys()),
            "steps": build_records,
        },
    )

    repo_check_records: list[dict[str, Any]] = []
    for idx, cmd in enumerate(repo_check_cmds):
        log_path = evidence_dir / "logs" / "repo-checks" / f"{idx:02d}-{_slug(cmd.name)}.log"
        rec = _run_shell_command(
            repo_root=tree.repo_root,
            command=cmd,
            env=dict(isolated.env),
            log_path=log_path,
            evidence_dir=evidence_dir,
            timeout_seconds=config.check_timeout_seconds,
        )
        cache_hit, cache_status = classify_check_cache_hit(
            log_path.read_text(encoding="utf-8", errors="replace")
        )
        rec["cacheHit"] = cache_hit
        rec["cacheStatus"] = cache_status
        repo_check_records.append(rec)
        _recheck_source_integrity(
            tree,
            catalog,
            require_clean=config.require_clean_tree,
            step_label=f"repo-check:{cmd.name}",
        )

    feature_check_records: list[dict[str, Any]] = []
    for feature in features:
        for idx, check in enumerate(feature.checks):
            log_path = (
                evidence_dir
                / "logs"
                / "feature-checks"
                / feature.id
                / f"{idx:02d}-{_slug(check.name)}.log"
            )
            rec = _run_shell_command(
                repo_root=tree.repo_root,
                command=check,
                env=dict(isolated.env),
                log_path=log_path,
                evidence_dir=evidence_dir,
                timeout_seconds=config.check_timeout_seconds,
            )
            cache_hit, cache_status = classify_check_cache_hit(
                log_path.read_text(encoding="utf-8", errors="replace")
            )
            rec["featureId"] = feature.id
            rec["cacheHit"] = cache_hit
            rec["cacheStatus"] = cache_status
            feature_check_records.append(rec)
            _recheck_source_integrity(
                tree,
                catalog,
                require_clean=config.require_clean_tree,
                step_label=f"feature-check:{feature.id}:{check.name}",
            )

    cache_summary = summarize_check_cache(repo_check_records, feature_check_records)
    _write_json(
        evidence_dir / "checks.json",
        {
            "schemaVersion": EVIDENCE_SCHEMA_VERSION,
            "repoChecks": repo_check_records,
            "featureChecks": feature_check_records,
            "cacheSummary": cache_summary,
        },
    )

    journey_records: list[dict[str, Any]] = []
    for feature in features:
        for idx, journey in enumerate(feature.journeys):
            journey_ev_dir = evidence_dir / "journeys" / feature.id / _slug(journey.name)
            journey_ev_dir.mkdir(parents=True, exist_ok=True)
            log_path = (
                evidence_dir
                / "logs"
                / "journeys"
                / feature.id
                / f"{idx:02d}-{_slug(journey.name)}.log"
            )
            journey_env = dict(isolated.env)
            journey_env["T3_PATCHER_APP"] = str(built_app_path)
            journey_env["MIPMAP_APP"] = str(built_app_path)
            journey_env["T3_PATCHER_EVIDENCE"] = str(journey_ev_dir)
            journey_env["MIPMAP_EVIDENCE"] = str(journey_ev_dir)

            rec = _run_shell_command(
                repo_root=tree.repo_root,
                command=CommandSpec(name=f"{feature.id}:{journey.name}", run=journey.run),
                env=journey_env,
                log_path=log_path,
                evidence_dir=evidence_dir,
                timeout_seconds=config.journey_timeout_seconds,
            )
            rec["featureId"] = feature.id
            rec["name"] = journey.name
            rec["proves"] = journey.proves
            rec["evidenceDir"] = journey_ev_dir.relative_to(evidence_dir).as_posix()
            rec["artifacts"] = _collect_journey_artifacts(journey_ev_dir, evidence_dir)
            journey_records.append(rec)
            _recheck_source_integrity(
                tree,
                catalog,
                require_clean=config.require_clean_tree,
                step_label=f"journey:{feature.id}:{journey.name}",
            )

    _write_json(
        evidence_dir / "journeys.json",
        {
            "schemaVersion": EVIDENCE_SCHEMA_VERSION,
            "journeys": journey_records,
        },
    )

    _write_json(
        evidence_dir / "summary.json",
        {
            "schemaVersion": EVIDENCE_SCHEMA_VERSION,
            "runId": run_id,
            "completedAt": _utc_now_iso(),
            "passed": True,
            "artifactClass": ArtifactClass.LOCAL_TEST_UNSIGNED.value,
            "distributionAllowed": False,
            "signedPublicRelease": False,
            "repoHead": tree.head_commit,
            "featuresDigest": catalog.digest_sha256,
            "bundleSha256": bundle_sha256,
            "bundleId": identity.bundle_id,
            "shortVersion": identity.short_version,
            "checkCacheSummary": cache_summary,
        },
    )

    verify_evidence_bundle(
        evidence_dir,
        catalog,
        expected_head_commit=tree.head_commit,
        expected_bundle_sha256=bundle_sha256,
        require_repo_checks=len(repo_check_cmds) > 0,
    )

    _recheck_source_integrity(
        tree,
        catalog,
        require_clean=config.require_clean_tree,
        step_label="pre-stage",
    )

    staged: StagedRelease | None = None
    if config.stage:
        staged = stage_and_promote(
            repo_root=tree.repo_root,
            shadow_root=shadow_resolved,
            app_path=built_app_path,
            evidence_dir=evidence_dir,
            catalog=catalog,
            repo_head=tree.head_commit,
            release_id=config.release_id,
            expected_version=config.build_version,
            require_repo_checks=len(repo_check_cmds) > 0,
        )

    return PipelineResult(
        run_id=run_id,
        dry_run=False,
        repo_head=tree.head_commit,
        features_digest=catalog.digest_sha256,
        feature_count=len(catalog.features),
        evidence_dir=evidence_dir,
        built_app_path=built_app_path,
        bundle_sha256=bundle_sha256,
        staged_release=staged,
        plan=plan_dict,
    )
