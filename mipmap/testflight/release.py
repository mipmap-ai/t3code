#!/usr/bin/env python3
from __future__ import annotations

import argparse
import datetime
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from mipmap.delivery.env import PUBLIC_CONNECT_ENV_KEYS, load_public_connect_env
from mipmap.delivery.errors import DeliveryError
from mipmap.delivery.identity import SourceTreeState, validate_source_tree
from mipmap.testflight import entitlements, ios, packaging

RELEASE_SCHEMA_VERSION = "mipmap-testflight-release/v1"
STATE_SCHEMA_VERSION = "mipmap-testflight-state/v1"

DEFAULT_BUNDLE_ID = "ai.mipmap.ultra"
DEFAULT_SHORT_VERSION = "1.0.0"
DEFAULT_PUBLISHED_REF = "origin/ultra"
ALLOWED_PUBLISHED_REFS: tuple[str, ...] = (
    DEFAULT_PUBLISHED_REF,
    "refs/remotes/origin/ultra",
)
CANONICAL_PUBLISHED_GIT_REF = "refs/remotes/origin/ultra"
RESOLVABLE_STATUSES: tuple[str, ...] = ("ambiguous", "uploading", "in_progress")
RESOLUTION_TARGETS: tuple[str, ...] = ("uploaded", "failed")

DEFAULT_IOS_MAIN_PROFILE = "Ultra iOS"
DEFAULT_IOS_WIDGET_PROFILE = "Ultra Widgets"
DEFAULT_IOS_SHARING_PROFILE = "Ultra Share"
DEFAULT_IOS_SIGNING_CERTIFICATE = "Apple Distribution"

DEFAULT_MAC_PROFILE_NAME = "Ultra Mac"
DEFAULT_MAC_ARCH = packaging.DEFAULT_MAC_ARCH

SUPPORTED_PLATFORMS: tuple[str, ...] = ("macos", "ios")
REDACTED = "[REDACTED]"

COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
BUILD_NUMBER_RE = re.compile(r"^[1-9][0-9]*$")
SAFE_DELIVERY_UUID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
API_KEY_ID_RE = re.compile(r"^[A-Z0-9]{8,16}$")

_PEM_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    re.DOTALL,
)
_CLI_SECRET_FLAG_RE = re.compile(
    r"(--apiKey|--apiIssuer|-p|--password)(?:=|\s+)(\S+)",
    re.IGNORECASE,
)
_KV_SECRET_RE = re.compile(
    r"\b(apiKey|apiIssuer|apiIssuerId|issuerId|password|passwd|secret|token)\s*[:=]\s*(['\"]?)([^\s'\",;}]+)\2",
    re.IGNORECASE,
)

_SAFE_BASE_ENV_KEYS: tuple[str, ...] = (
    "PATH",
    "HOME",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "DEVELOPER_DIR",
)

_AMBIGUOUS_ALTOOL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\btimed?\s*out\b", re.IGNORECASE),
    re.compile(r"\bconnection\s+reset\b", re.IGNORECASE),
    re.compile(r"\bbroken\s+pipe\b", re.IGNORECASE),
    re.compile(r"\bunexpected\s+eof\b", re.IGNORECASE),
    re.compile(r"\bnetwork\b.*\b(error|lost|dropped|unreachable)\b", re.IGNORECASE),
    re.compile(r"\bhttp\s*5\d\d\b|\bstatus\s*code\s*5\d\d\b", re.IGNORECASE),
    re.compile(r"\btemporarily\s+unavailable\b", re.IGNORECASE),
    re.compile(r"\balready\s+been\s+used\b", re.IGNORECASE),
    re.compile(r"\bpreviously\s+uploaded\b", re.IGNORECASE),
    re.compile(r"\bmust\s+be\s+higher\s+than\b.*\bversion\b", re.IGNORECASE),
    re.compile(r"\bredundant\s+binary\b", re.IGNORECASE),
    re.compile(r"\bduplicate\b.*\bupload\b", re.IGNORECASE),
)

_DEFINITIVE_CLIENT_ERROR_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "missing_file",
        re.compile(r"\bno\s+such\s+file\b|\bfile\s+not\s+found\b", re.IGNORECASE),
    ),
    (
        "missing_private_key",
        re.compile(
            r"\bprivate\s+key\b.*\bnot\s+found\b|\bcould\s+not\s+find\s+private\s+key\b",
            re.IGNORECASE,
        ),
    ),
    (
        "invalid_artifact",
        re.compile(
            r"\binvalid\s+(ipa|pkg|package|bundle|code\s*signature|entitlements)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "authentication_failed",
        re.compile(
            r"\bunauthorized\b|\bauthentication\s+failed\b|\binvalid\s+credentials\b",
            re.IGNORECASE,
        ),
    ),
    (
        "signing_error",
        re.compile(
            r"\bmissing\s+provisioning\s+profile\b|\bcode\s+signing\s+error\b",
            re.IGNORECASE,
        ),
    ),
)


class ReleaseError(RuntimeError):
    """Base error for deterministic local TestFlight releases."""


class GateError(ReleaseError):
    """Raised when source, identity, isolation, or settings gates fail."""


class LockHeldError(ReleaseError):
    """Raised when another release process already holds the state lock."""


class AmbiguousUploadError(ReleaseError):
    """Raised when an upload outcome is ambiguous and requires operator review."""


@dataclass(frozen=True)
class CommandResult:
    returncode: int | None
    stdout: str = ""
    stderr: str = ""
    timed_out: bool = False


@dataclass(frozen=True)
class PublishedHeadGate:
    repo_root: Path
    head_commit: str
    published_ref: str
    published_head: str
    is_clean: bool


@dataclass(frozen=True)
class ExternalReleaseSettings:
    settings_path: Path
    team_id: str
    api_issuer_id: str
    api_key_id: str
    api_private_keys_dir: Path
    keychain_path: Path | None = None
    mac_provisioning_profile: Path | None = None
    mac_profile_name: str = DEFAULT_MAC_PROFILE_NAME
    mac_app_signing_identity: str | None = None
    mac_installer_signing_identity: str | None = None
    mac_arch: str = DEFAULT_MAC_ARCH
    ios_main_profile: str = DEFAULT_IOS_MAIN_PROFILE
    ios_widget_profile: str = DEFAULT_IOS_WIDGET_PROFILE
    ios_sharing_profile: str = DEFAULT_IOS_SHARING_PROFILE
    ios_notification_profile: str | None = None
    ios_signing_certificate: str = DEFAULT_IOS_SIGNING_CERTIFICATE
    associated_domains: tuple[str, ...] = ()
    min_build_number: int = 1

    def secret_values(self) -> tuple[str, ...]:
        values: list[str] = []
        for candidate in (self.api_issuer_id, self.api_key_id):
            cleaned = candidate.strip()
            if cleaned:
                values.append(cleaned)
        return tuple(values)

    def to_redacted_dict(self) -> dict[str, Any]:
        return {
            "settingsPath": str(self.settings_path),
            "teamId": self.team_id,
            "apiIssuerId": REDACTED,
            "apiKeyId": REDACTED,
            "apiPrivateKeysDir": str(self.api_private_keys_dir),
            "keychainPath": str(self.keychain_path) if self.keychain_path else None,
            "macProvisioningProfile": (
                str(self.mac_provisioning_profile) if self.mac_provisioning_profile else None
            ),
            "macProfileName": self.mac_profile_name,
            "macAppSigningIdentity": self.mac_app_signing_identity,
            "macInstallerSigningIdentity": self.mac_installer_signing_identity,
            "macArch": self.mac_arch,
            "iosMainProfile": self.ios_main_profile,
            "iosWidgetProfile": self.ios_widget_profile,
            "iosSharingProfile": self.ios_sharing_profile,
            "iosNotificationProfile": self.ios_notification_profile,
            "iosSigningCertificate": self.ios_signing_certificate,
            "associatedDomains": list(self.associated_domains),
            "minBuildNumber": self.min_build_number,
        }


@dataclass(frozen=True)
class AltoolOutcome:
    status: str  # "uploaded" | "ambiguous" | "failed"
    reason: str
    delivery_uuid: str | None = None
    returncode: int | None = None
    timed_out: bool = False


def _default_run_command(
    argv: Sequence[str],
    *,
    cwd: Path,
    env: Mapping[str, str] | None,
    timeout_seconds: float,
) -> CommandResult:
    try:
        proc = subprocess.run(
            list(argv),
            cwd=str(cwd),
            env=dict(env) if env is not None else None,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            check=False,
        )
        return CommandResult(
            returncode=proc.returncode,
            stdout=proc.stdout or "",
            stderr=proc.stderr or "",
            timed_out=False,
        )
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout if isinstance(exc.stdout, str) else (
            exc.stdout.decode("utf-8", errors="replace") if exc.stdout else ""
        )
        stderr = exc.stderr if isinstance(exc.stderr, str) else (
            exc.stderr.decode("utf-8", errors="replace") if exc.stderr else ""
        )
        return CommandResult(
            returncode=None,
            stdout=stdout,
            stderr=stderr,
            timed_out=True,
        )


def _default_now_utc() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


@dataclass(frozen=True)
class ReleaseAdapters:
    run_command: Callable[..., CommandResult] = _default_run_command
    run_macos_packaging: Callable[[packaging.MasPackagingConfig], dict[str, Any]] = (
        packaging.run_mas_packaging
    )
    sync_ios_versions: Callable[[Path, ios.UltraIosTestFlightConfig], dict[str, Any]] = (
        ios.sync_ios_bundle_versions
    )
    audit_ios_project: Callable[[Path, ios.UltraIosTestFlightConfig], dict[str, Any]] = (
        ios.audit_generated_ios_project
    )
    validate_tree: Callable[[Path, str | None], SourceTreeState] = (
        lambda repo_root, expected_head: validate_source_tree(
            repo_root,
            require_clean=True,
            expected_head_commit=expected_head,
            allow_active_dotenv=False,
        )
    )
    now_utc: Callable[[], datetime.datetime] = _default_now_utc


def repo_root_from_script() -> Path:
    return Path(__file__).resolve().parents[2]


def _utc_iso(now: datetime.datetime) -> str:
    return now.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _assert_outside_repo(path: Path, repo_root: Path, label: str) -> Path:
    resolved_repo = repo_root.resolve(strict=False)
    resolved_path = path.resolve(strict=False)
    if resolved_path == resolved_repo or resolved_repo in resolved_path.parents:
        raise GateError(
            f"{label} ({resolved_path}) must be external to repo_root ({resolved_repo})"
        )
    return resolved_path


def redact_text(text: str, secrets: Sequence[str] = ()) -> str:
    if not text:
        return text
    sanitized = _PEM_PRIVATE_KEY_RE.sub(REDACTED, text)
    for secret in sorted({s for s in secrets if s}, key=len, reverse=True):
        sanitized = sanitized.replace(secret, REDACTED)
    sanitized = _CLI_SECRET_FLAG_RE.sub(rf"\1 {REDACTED}", sanitized)
    sanitized = _KV_SECRET_RE.sub(rf"\1=\2{REDACTED}\2", sanitized)
    return sanitized


def redact_argv(argv: Sequence[str], secrets: Sequence[str] = ()) -> list[str]:
    result: list[str] = []
    redact_next = False
    for token in argv:
        if redact_next:
            result.append(REDACTED)
            redact_next = False
            continue
        if token in ("--apiKey", "--apiIssuer", "-p", "--password"):
            result.append(token)
            redact_next = True
            continue
        if any(
            token.startswith(prefix)
            for prefix in ("--apiKey=", "--apiIssuer=", "--password=")
        ):
            flag = token.split("=", 1)[0]
            result.append(f"{flag}={REDACTED}")
            continue
        result.append(redact_text(token, secrets))
    return result


def redact_payload(value: Any, secrets: Sequence[str] = ()) -> Any:
    if isinstance(value, str):
        return redact_text(value, secrets)
    if isinstance(value, list):
        return [redact_payload(item, secrets) for item in value]
    if isinstance(value, tuple):
        return [redact_payload(item, secrets) for item in value]
    if isinstance(value, dict):
        return {str(k): redact_payload(v, secrets) for k, v in value.items()}
    return value


def _resolve_external_path(raw: Any, *, base_dir: Path, repo_root: Path, label: str) -> Path:
    if not isinstance(raw, str) or not raw.strip():
        raise GateError(f"external settings missing required path field {label!r}")
    candidate = Path(raw.strip()).expanduser()
    if not candidate.is_absolute():
        candidate = base_dir / candidate
    return _assert_outside_repo(candidate, repo_root, label)


def load_external_settings(
    settings_path: Path,
    repo_root: Path,
    *,
    platforms: Sequence[str] = SUPPORTED_PLATFORMS,
    now: datetime.datetime | None = None,
) -> tuple[ExternalReleaseSettings, entitlements.ProvisioningProfileSummary | None]:
    resolved_settings = _assert_outside_repo(settings_path, repo_root, "settings_path")
    if not resolved_settings.is_file():
        raise GateError(f"external settings file not found: {resolved_settings}")

    try:
        raw_data = json.loads(resolved_settings.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GateError(f"failed to load external settings {resolved_settings}: {exc}") from exc

    if not isinstance(raw_data, dict):
        raise GateError(f"external settings must be a JSON object: {resolved_settings}")

    team_id_raw = raw_data.get("teamId")
    if not isinstance(team_id_raw, str) or not team_id_raw.strip():
        raise GateError("external settings missing required 'teamId'")
    team_id = team_id_raw.strip()
    if not ios.TEAM_ID_RE.match(team_id):
        raise GateError(f"invalid Apple Team ID in external settings: {team_id!r}")
    if team_id in ios.UPSTREAM_FORBIDDEN_TEAM_IDS:
        raise GateError(f"upstream Team ID {team_id!r} is forbidden for Ultra TestFlight")

    issuer_raw = raw_data.get("apiIssuerId") or raw_data.get("issuerId")
    if not isinstance(issuer_raw, str) or not UUID_RE.match(issuer_raw.strip()):
        raise GateError("external settings missing valid UUID 'apiIssuerId' (or 'issuerId')")
    api_issuer_id = issuer_raw.strip()

    key_id_raw = raw_data.get("apiKeyId")
    if not isinstance(key_id_raw, str) or not API_KEY_ID_RE.match(key_id_raw.strip()):
        raise GateError("external settings missing valid 'apiKeyId'")
    api_key_id = key_id_raw.strip()

    base_dir = resolved_settings.parent
    api_keys_dir = _resolve_external_path(
        raw_data.get("apiPrivateKeysDir"),
        base_dir=base_dir,
        repo_root=repo_root,
        label="apiPrivateKeysDir",
    )
    if not api_keys_dir.is_dir():
        raise GateError(f"API_PRIVATE_KEYS_DIR does not exist as a directory: {api_keys_dir}")
    key_file = _assert_outside_repo(
        api_keys_dir / f"AuthKey_{api_key_id}.p8",
        repo_root,
        "App Store Connect private key file",
    )
    if not key_file.is_file():
        raise GateError(
            "App Store Connect private key file not found in external API_PRIVATE_KEYS_DIR"
        )

    mac_profile_name = str(raw_data.get("macProfileName") or DEFAULT_MAC_PROFILE_NAME).strip()
    if not mac_profile_name:
        raise GateError("macProfileName must be non-empty")

    mac_arch = str(raw_data.get("macArch") or DEFAULT_MAC_ARCH).strip()
    if mac_arch not in packaging.ALLOWED_MAC_ARCHES:
        raise GateError(
            f"unsupported macArch {mac_arch!r}; expected one of {sorted(packaging.ALLOWED_MAC_ARCHES)}"
        )

    keychain_path: Path | None = None
    if raw_data.get("keychainPath"):
        keychain_path = _resolve_external_path(
            raw_data.get("keychainPath"),
            base_dir=base_dir,
            repo_root=repo_root,
            label="keychainPath",
        )
        if not keychain_path.is_file():
            raise GateError(f"keychain file not found: {keychain_path}")

    mac_profile_path: Path | None = None
    mac_profile_summary: entitlements.ProvisioningProfileSummary | None = None
    if raw_data.get("macProvisioningProfile"):
        mac_profile_path = _resolve_external_path(
            raw_data.get("macProvisioningProfile"),
            base_dir=base_dir,
            repo_root=repo_root,
            label="macProvisioningProfile",
        )
        if not mac_profile_path.is_file():
            raise GateError(f"macOS provisioning profile not found: {mac_profile_path}")

    associated_domains_raw = raw_data.get("associatedDomains") or []
    if not isinstance(associated_domains_raw, list) or not all(
        isinstance(d, str) and d.strip() for d in associated_domains_raw
    ):
        raise GateError("associatedDomains must be a list of non-empty strings")
    associated_domains = tuple(d.strip() for d in associated_domains_raw)

    if "minBuildNumber" not in raw_data or raw_data.get("minBuildNumber") is None:
        raise GateError(
            "external settings missing required explicit 'minBuildNumber' (integer >= 1) "
            "for monotonic state recovery"
        )
    min_build_raw = raw_data.get("minBuildNumber")
    if isinstance(min_build_raw, bool) or not isinstance(min_build_raw, int) or min_build_raw < 1:
        raise GateError("minBuildNumber must be an integer >= 1")

    if "macos" in platforms:
        if keychain_path is None:
            raise GateError("external settings missing required 'keychainPath' for macOS signing")
        if mac_profile_path is None:
            raise GateError(
                "external settings missing required 'macProvisioningProfile' for macOS signing"
            )
        try:
            mac_profile_summary = entitlements.inspect_provisioning_profile(
                mac_profile_path,
                now=now,
            )
            if mac_profile_summary.name != mac_profile_name:
                raise GateError(
                    f"macOS provisioning profile name {mac_profile_summary.name!r} "
                    f"does not match required profile {mac_profile_name!r}"
                )
            main_ent = entitlements.build_main_entitlements(
                entitlements.MasEntitlementsConfig(
                    bundle_id=DEFAULT_BUNDLE_ID,
                    team_id=team_id,
                    associated_domains=associated_domains,
                )
            )
            prof_errors = entitlements.validate_provisioning_profile_for_mas(
                mac_profile_summary,
                bundle_id=DEFAULT_BUNDLE_ID,
                team_id=team_id,
                main_entitlements=main_ent,
                require_distribution_explicit_app_id=True,
            )
            if prof_errors:
                raise GateError(
                    "macOS provisioning profile validation failed: " + "; ".join(prof_errors)
                )
        except entitlements.EntitlementsError as exc:
            raise GateError(f"macOS provisioning profile error: {exc}") from exc

    ios_main_profile = str(raw_data.get("iosMainProfile") or DEFAULT_IOS_MAIN_PROFILE).strip()
    ios_widget_profile = str(
        raw_data.get("iosWidgetProfile") or DEFAULT_IOS_WIDGET_PROFILE
    ).strip()
    ios_sharing_profile = str(
        raw_data.get("iosSharingProfile") or DEFAULT_IOS_SHARING_PROFILE
    ).strip()
    ios_notification_profile = raw_data.get("iosNotificationProfile")
    if ios_notification_profile is not None and not isinstance(ios_notification_profile, str):
        raise GateError("iosNotificationProfile must be the notification service profile name")
    ios_signing_cert = str(
        raw_data.get("iosSigningCertificate") or DEFAULT_IOS_SIGNING_CERTIFICATE
    ).strip()

    settings = ExternalReleaseSettings(
        settings_path=resolved_settings,
        team_id=team_id,
        api_issuer_id=api_issuer_id,
        api_key_id=api_key_id,
        api_private_keys_dir=api_keys_dir,
        keychain_path=keychain_path,
        mac_provisioning_profile=mac_profile_path,
        mac_profile_name=mac_profile_name,
        mac_app_signing_identity=(
            str(raw_data["macAppSigningIdentity"]).strip()
            if raw_data.get("macAppSigningIdentity")
            else None
        ),
        mac_installer_signing_identity=(
            str(raw_data["macInstallerSigningIdentity"]).strip()
            if raw_data.get("macInstallerSigningIdentity")
            else None
        ),
        mac_arch=mac_arch,
        ios_main_profile=ios_main_profile,
        ios_widget_profile=ios_widget_profile,
        ios_sharing_profile=ios_sharing_profile,
        ios_notification_profile=ios_notification_profile,
        ios_signing_certificate=ios_signing_cert,
        associated_domains=associated_domains,
        min_build_number=min_build_raw,
    )
    return settings, mac_profile_summary


def _validate_published_ref(published_ref: str) -> str:
    cleaned = published_ref.strip() if isinstance(published_ref, str) else ""
    if cleaned not in ALLOWED_PUBLISHED_REFS:
        raise GateError(
            f"arbitrary published ref {published_ref!r} is forbidden for live TestFlight releases; "
            f"expected {DEFAULT_PUBLISHED_REF!r}"
        )
    return DEFAULT_PUBLISHED_REF


def verify_published_head_gate(
    repo_root: Path,
    *,
    published_ref: str = DEFAULT_PUBLISHED_REF,
    expected_head_commit: str | None = None,
    adapters: ReleaseAdapters = ReleaseAdapters(),
) -> PublishedHeadGate:
    canonical_display_ref = _validate_published_ref(published_ref)
    resolved_repo = repo_root.resolve(strict=False)
    try:
        tree_state = adapters.validate_tree(resolved_repo, expected_head_commit)
    except DeliveryError as exc:
        raise GateError(str(exc)) from exc

    if not tree_state.is_clean:
        raise GateError(f"source tree is dirty: {resolved_repo}")

    ref_proc = adapters.run_command(
        [
            "git",
            "-C",
            str(resolved_repo),
            "rev-parse",
            "--verify",
            f"{CANONICAL_PUBLISHED_GIT_REF}^{{commit}}",
        ],
        cwd=resolved_repo,
        env=None,
        timeout_seconds=30.0,
    )
    if ref_proc.timed_out or ref_proc.returncode != 0:
        raise GateError(
            f"failed to resolve published ref {canonical_display_ref!r} in {resolved_repo}: "
            f"{ref_proc.stderr.strip() or 'git rev-parse failed'}"
        )
    published_head = ref_proc.stdout.strip()
    if not COMMIT_SHA_RE.match(published_head):
        raise GateError(f"invalid commit SHA for {canonical_display_ref!r}: {published_head!r}")

    if tree_state.head_commit != published_head:
        raise GateError(
            f"HEAD ({tree_state.head_commit}) does not match exact published head "
            f"{canonical_display_ref} ({published_head})"
        )

    return PublishedHeadGate(
        repo_root=resolved_repo,
        head_commit=tree_state.head_commit,
        published_ref=canonical_display_ref,
        published_head=published_head,
        is_clean=True,
    )


class ExclusiveFileLock:
    """Non-blocking exclusive file lock to prevent concurrent unattended release runs."""

    def __init__(self, lock_path: Path) -> None:
        self.lock_path = lock_path
        self._fd: int | None = None

    def acquire(self) -> None:
        self.lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            os.close(fd)
            raise LockHeldError(
                f"TestFlight release lock is already held: {self.lock_path}"
            ) from exc
        except OSError as exc:
            os.close(fd)
            raise ReleaseError(f"failed to acquire lock {self.lock_path}: {exc}") from exc
        self._fd = fd

    def release(self) -> None:
        if self._fd is not None:
            try:
                fcntl.flock(self._fd, fcntl.LOCK_UN)
            finally:
                os.close(self._fd)
                self._fd = None

    def __enter__(self) -> ExclusiveFileLock:
        self.acquire()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.release()


def _atomic_write_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    serialized = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(serialized)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _empty_state() -> dict[str, Any]:
    return {
        "schemaVersion": STATE_SCHEMA_VERSION,
        "bundleId": DEFAULT_BUNDLE_ID,
        "shortVersion": DEFAULT_SHORT_VERSION,
        "lastBuildNumber": 0,
        "platforms": {
            platform: {
                "lastBuildNumber": 0,
                "lastUploadedRevision": None,
                "lastUploadedBuildNumber": None,
            }
            for platform in SUPPORTED_PLATFORMS
        },
        "revisions": {},
    }


def load_state(state_dir: Path) -> dict[str, Any]:
    state_path = state_dir / "state.json"
    if not state_path.exists():
        return _empty_state()
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ReleaseError(f"corrupt or unreadable state file {state_path}: {exc}") from exc
    if not isinstance(data, dict) or data.get("schemaVersion") != STATE_SCHEMA_VERSION:
        raise ReleaseError(f"unsupported or corrupt state schema in {state_path}")
    last_build = data.get("lastBuildNumber")
    if isinstance(last_build, bool) or not isinstance(last_build, int) or last_build < 0:
        raise ReleaseError(f"invalid lastBuildNumber in {state_path}")
    if not isinstance(data.get("revisions"), dict) or not isinstance(data.get("platforms"), dict):
        raise ReleaseError(f"missing revisions/platforms map in {state_path}")
    return data


def save_state(state_dir: Path, state: Mapping[str, Any]) -> Path:
    state_path = state_dir / "state.json"
    _atomic_write_json(state_path, state)
    return state_path


def _allocate_next_build_number(
    state: dict[str, Any],
    platform: str,
    *,
    min_build_number: int = 1,
    mutate: bool,
) -> str:
    current = int(state.get("lastBuildNumber", 0))
    next_num = max(current, min_build_number - 1) + 1
    if mutate:
        state["lastBuildNumber"] = next_num
        plat_entry = state.setdefault("platforms", {}).setdefault(
            platform,
            {
                "lastBuildNumber": 0,
                "lastUploadedRevision": None,
                "lastUploadedBuildNumber": None,
            },
        )
        plat_entry["lastBuildNumber"] = next_num
    return str(next_num)


def _get_revision_platform_record(
    state: Mapping[str, Any],
    revision: str,
    platform: str,
) -> dict[str, Any] | None:
    revisions = state.get("revisions", {})
    if not isinstance(revisions, dict):
        return None
    rev_entry = revisions.get(revision)
    if not isinstance(rev_entry, dict):
        return None
    plat_entry = rev_entry.get(platform)
    return plat_entry if isinstance(plat_entry, dict) else None


def _set_revision_platform_record(
    state: dict[str, Any],
    revision: str,
    platform: str,
    record: dict[str, Any],
) -> None:
    revisions = state.setdefault("revisions", {})
    rev_entry = revisions.setdefault(revision, {})
    rev_entry[platform] = record


def build_sanitized_env(
    *,
    base_env: Mapping[str, str] | None = None,
    extra: Mapping[str, str] | None = None,
) -> dict[str, str]:
    source = os.environ if base_env is None else base_env
    env = {key: source[key] for key in _SAFE_BASE_ENV_KEYS if key in source}
    if extra:
        env.update(extra)
    return env


def build_altool_upload_command(
    artifact_path: Path,
    *,
    platform: str,
    api_key_id: str,
    api_issuer_id: str,
) -> list[str]:
    if platform not in SUPPORTED_PLATFORMS:
        raise ReleaseError(f"unsupported TestFlight upload platform: {platform!r}")
    expected_suffix = ".ipa" if platform == "ios" else ".pkg"
    if artifact_path.suffix != expected_suffix:
        raise ReleaseError(
            f"TestFlight {platform} upload requires {expected_suffix} artifact, got {artifact_path}"
        )
    return [
        "xcrun",
        "altool",
        "--upload-app",
        "-f",
        str(artifact_path),
        "-t",
        platform,
        "--apiKey",
        api_key_id,
        "--apiIssuer",
        api_issuer_id,
        "--output-format",
        "json",
    ]


def build_altool_env(
    api_private_keys_dir: Path,
    *,
    base_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    return build_sanitized_env(
        base_env=base_env,
        extra={"API_PRIVATE_KEYS_DIR": str(api_private_keys_dir)},
    )


def _parse_altool_json(raw: str) -> dict[str, Any] | None:
    stripped = raw.strip()
    if not stripped:
        return None
    try:
        candidate = json.loads(stripped)
        return candidate if isinstance(candidate, dict) else None
    except json.JSONDecodeError:
        pass
    # Real xcrun altool occasionally prefixes stdout with CoreFoundation/OSLog lines
    # before emitting a single JSON object. Accept only a clean trailing JSON object.
    decoder = json.JSONDecoder()
    for idx, ch in enumerate(stripped):
        if ch != "{":
            continue
        if idx > 0 and stripped[idx - 1] != "\n":
            continue
        try:
            candidate, end_idx = decoder.raw_decode(stripped, idx)
        except json.JSONDecodeError:
            continue
        if isinstance(candidate, dict) and not stripped[end_idx:].strip():
            return candidate
    return None


def _altool_payload_containers(parsed: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    containers: list[Mapping[str, Any]] = [parsed]
    for key in ("upload-app", "upload-package"):
        nested = parsed.get(key)
        if isinstance(nested, Mapping):
            containers.append(nested)
    return containers


def _extract_altool_product_errors(parsed: Mapping[str, Any]) -> list[dict[str, Any]]:
    errors: list[dict[str, Any]] = []
    for container in _altool_payload_containers(parsed):
        raw_errors = container.get("product-errors")
        if isinstance(raw_errors, list):
            for item in raw_errors:
                if isinstance(item, dict):
                    errors.append(item)
                else:
                    errors.append({"message": str(item)})
    return errors


def _extract_altool_confirmation(parsed: Mapping[str, Any]) -> tuple[str | None, bool]:
    delivery_uuid: str | None = None
    has_delivery_uuid = False
    has_success_message = False
    for container in _altool_payload_containers(parsed):
        raw_uuid = container.get("delivery-uuid")
        if isinstance(raw_uuid, str):
            cleaned_uuid = raw_uuid.strip()
            if cleaned_uuid and SAFE_DELIVERY_UUID_RE.match(cleaned_uuid):
                has_delivery_uuid = True
                if delivery_uuid is None:
                    delivery_uuid = cleaned_uuid
        raw_msg = container.get("success-message")
        if isinstance(raw_msg, str) and raw_msg.strip():
            has_success_message = True
    return delivery_uuid, (has_success_message or has_delivery_uuid)


def _extract_altool_error_texts(err: Mapping[str, Any]) -> list[str]:
    texts: list[str] = []
    msg = err.get("message")
    if isinstance(msg, str) and msg.strip():
        texts.append(msg.strip())
    user_info = err.get("userInfo")
    if isinstance(user_info, Mapping):
        for field_name in (
            "NSLocalizedDescription",
            "NSLocalizedFailureReason",
            "NSLocalizedRecoverySuggestion",
        ):
            val = user_info.get(field_name)
            if isinstance(val, str) and val.strip():
                texts.append(val.strip())
    return texts


def classify_altool_result(result: CommandResult) -> AltoolOutcome:
    """
    Fail-closed classifier for xcrun altool --upload-app --output-format json.

    Recognizes real altool JSON response envelopes (both flat and nested under
    'upload-app' / 'upload-package', including structured product-errors with
    userInfo) without echoing raw altool stdout/stderr/message text into
    AltoolOutcome.reason.

    Only returns 'uploaded' when exit code is 0 AND structured JSON positively
    confirms upload without product-errors. Any timeout, signal kill, unparseable
    output, missing confirmation, or network/5xx/redundant error returns 'ambiguous'.
    """
    if result.timed_out:
        return AltoolOutcome(
            status="ambiguous",
            reason="xcrun altool timed out; remote TestFlight upload state is unknown",
            returncode=result.returncode,
            timed_out=True,
        )

    if result.returncode is None or result.returncode < 0:
        return AltoolOutcome(
            status="ambiguous",
            reason=(
                f"xcrun altool terminated abnormally (returncode={result.returncode}); "
                "remote upload state is unknown"
            ),
            returncode=result.returncode,
        )

    parsed_stdout = _parse_altool_json(result.stdout)
    combined = f"{result.stdout}\n{result.stderr}"

    if result.returncode == 0:
        if parsed_stdout is None:
            return AltoolOutcome(
                status="ambiguous",
                reason="xcrun altool exited 0 without valid JSON confirmation",
                returncode=0,
            )
        product_errors = _extract_altool_product_errors(parsed_stdout)
        if product_errors:
            return AltoolOutcome(
                status="ambiguous",
                reason="xcrun altool exited 0 but reported product-errors",
                returncode=0,
            )
        delivery_uuid, confirmed = _extract_altool_confirmation(parsed_stdout)
        if confirmed:
            return AltoolOutcome(
                status="uploaded",
                reason="TestFlight upload confirmed by xcrun altool",
                delivery_uuid=delivery_uuid,
                returncode=0,
            )
        return AltoolOutcome(
            status="ambiguous",
            reason="xcrun altool exited 0 without positive upload confirmation fields",
            returncode=0,
        )

    # Non-zero exit code: check ambiguous indicators first (fail closed).
    for pattern in _AMBIGUOUS_ALTOOL_PATTERNS:
        if pattern.search(combined):
            return AltoolOutcome(
                status="ambiguous",
                reason=(
                    "xcrun altool failed with ambiguous transport/duplicate indicator "
                    f"(exit {result.returncode})"
                ),
                returncode=result.returncode,
            )

    parsed_error = parsed_stdout if parsed_stdout is not None else _parse_altool_json(result.stderr)
    if parsed_error is not None:
        product_errors = _extract_altool_product_errors(parsed_error)
        if product_errors:
            error_texts: list[str] = []
            error_codes: list[int] = []
            for err in product_errors:
                error_texts.extend(_extract_altool_error_texts(err))
                raw_code = err.get("code")
                if isinstance(raw_code, int) and not isinstance(raw_code, bool):
                    if raw_code not in error_codes:
                        error_codes.append(raw_code)
            joined = "\n".join(error_texts)
            if joined and all(
                not any(pat.search(text) for pat in _AMBIGUOUS_ALTOOL_PATTERNS)
                for text in error_texts
            ):
                matched_categories = [
                    category
                    for category, pat in _DEFINITIVE_CLIENT_ERROR_RULES
                    if pat.search(joined)
                ]
                if matched_categories:
                    codes_part = (
                        f", codes={','.join(str(c) for c in error_codes)}" if error_codes else ""
                    )
                    return AltoolOutcome(
                        status="failed",
                        reason=(
                            "xcrun altool rejected artifact before upload "
                            f"(exit {result.returncode}, "
                            f"categories={','.join(matched_categories)}{codes_part})"
                        ),
                        returncode=result.returncode,
                    )

    return AltoolOutcome(
        status="ambiguous",
        reason=(
            f"xcrun altool exited {result.returncode} without a definitive pre-upload rejection; "
            "failing closed as ambiguous"
        ),
        returncode=result.returncode,
    )


def build_ios_config(
    settings: ExternalReleaseSettings,
    *,
    build_number: str,
) -> ios.UltraIosTestFlightConfig:
    cfg = ios.UltraIosTestFlightConfig(
        bundle_id=DEFAULT_BUNDLE_ID,
        team_id=settings.team_id,
        version=DEFAULT_SHORT_VERSION,
        build_number=build_number,
        associated_domains=settings.associated_domains,
        apple_sign_in=True,
        allow_unconfigured_mobile=False,
        signing_style="manual",
        signing_certificate=settings.ios_signing_certificate,
        main_profile=settings.ios_main_profile,
        widget_profile=settings.ios_widget_profile,
        sharing_profile=settings.ios_sharing_profile,
        notification_profile=settings.ios_notification_profile,
    )
    cfg.validate()
    return cfg


def build_macos_packaging_config(
    repo_root: Path,
    output_dir: Path,
    settings: ExternalReleaseSettings,
    *,
    build_number: str,
) -> packaging.MasPackagingConfig:
    return packaging.MasPackagingConfig(
        repo_root=repo_root,
        output_dir=output_dir,
        short_version=DEFAULT_SHORT_VERSION,
        build_number=build_number,
        bundle_id=DEFAULT_BUNDLE_ID,
        product_name=entitlements.DEFAULT_MAS_PRODUCT_NAME,
        arch=settings.mac_arch,
        mode=packaging.PackagingMode.SIGNED_TESTFLIGHT,
        include_server=True,
        include_native_helpers=True,
        signing=packaging.SigningOptions(
            team_id=settings.team_id,
            provisioning_profile=settings.mac_provisioning_profile,
            app_signing_identity=settings.mac_app_signing_identity,
            installer_signing_identity=settings.mac_installer_signing_identity,
            keychain_path=settings.keychain_path,
        ),
        entitlements=entitlements.MasEntitlementsConfig(
            bundle_id=DEFAULT_BUNDLE_ID,
            team_id=settings.team_id,
            associated_domains=settings.associated_domains,
        ),
    )


def _ultra_pipeline_commands(repo_root: Path) -> list[dict[str, Any]]:
    ultra_script = str(repo_root / "ultra")
    return [
        {"step": "ultra-build", "cwd": str(repo_root), "argv": [sys.executable, ultra_script, "build"]},
        {"step": "ultra-verify", "cwd": str(repo_root), "argv": [sys.executable, ultra_script, "verify"]},
    ]


def _normalize_platforms(platforms: Sequence[str] | None) -> tuple[str, ...]:
    if not platforms or "all" in platforms:
        return SUPPORTED_PLATFORMS
    ordered: list[str] = []
    for plat in platforms:
        if plat not in SUPPORTED_PLATFORMS:
            raise GateError(f"unsupported platform {plat!r}; expected 'macos', 'ios', or 'all'")
        if plat not in ordered:
            ordered.append(plat)
    return tuple(ordered)


def _discover_single_ipa(export_dir: Path) -> Path:
    if not export_dir.is_dir():
        raise ReleaseError(f"iOS export directory does not exist: {export_dir}")
    ipas = sorted(export_dir.glob("*.ipa"))
    if len(ipas) != 1:
        raise ReleaseError(
            f"expected exactly 1 .ipa in {export_dir}, found {len(ipas)}: {[p.name for p in ipas]}"
        )
    return ipas[0]


def _evaluate_platform_decisions(
    state: Mapping[str, Any],
    revision: str,
    platforms: Sequence[str],
    *,
    min_build_number: int,
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    decisions: dict[str, dict[str, Any]] = {}
    blocked_errors: list[str] = []
    preview_state = {
        "lastBuildNumber": int(state.get("lastBuildNumber", 0)),
        "platforms": {},
    }

    for platform in platforms:
        existing = _get_revision_platform_record(state, revision, platform)
        status = existing.get("status") if existing else None
        if status == "uploaded":
            decisions[platform] = {
                "action": "skip_already_uploaded",
                "priorStatus": status,
                "buildNumber": existing.get("buildNumber"),
                "deliveryUuid": existing.get("deliveryUuid"),
            }
        elif status in ("ambiguous", "in_progress", "uploading"):
            msg = (
                f"platform {platform!r} for revision {revision} is in {status!r} state "
                f"(build {existing.get('buildNumber') if existing else None}); "
                "failing closed until manually resolved"
            )
            blocked_errors.append(msg)
            decisions[platform] = {
                "action": "blocked_ambiguous",
                "priorStatus": status,
                "buildNumber": existing.get("buildNumber") if existing else None,
                "reason": msg,
            }
        else:
            next_bn = _allocate_next_build_number(
                preview_state,
                platform,
                min_build_number=min_build_number,
                mutate=True,
            )
            decisions[platform] = {
                "action": "build_and_upload",
                "priorStatus": status,
                "buildNumber": next_bn,
            }

    return decisions, blocked_errors


def plan_release(
    *,
    repo_root: Path,
    settings_path: Path,
    state_dir: Path,
    work_dir: Path | None = None,
    published_ref: str = DEFAULT_PUBLISHED_REF,
    expected_head_commit: str | None = None,
    platforms: Sequence[str] | None = None,
    adapters: ReleaseAdapters = ReleaseAdapters(),
) -> dict[str, Any]:
    selected_platforms = _normalize_platforms(platforms)
    resolved_repo = repo_root.resolve(strict=False)
    resolved_state_dir = _assert_outside_repo(state_dir, resolved_repo, "state_dir")
    resolved_work_dir = _assert_outside_repo(
        work_dir or (resolved_state_dir / "work"),
        resolved_repo,
        "work_dir",
    )

    now = adapters.now_utc()
    gate = verify_published_head_gate(
        resolved_repo,
        published_ref=published_ref,
        expected_head_commit=expected_head_commit,
        adapters=adapters,
    )
    try:
        public_connect_env = load_public_connect_env(resolved_repo, required=True)
    except DeliveryError as exc:
        raise GateError(f"public Connect config validation failed: {exc}") from exc

    settings, mac_profile_summary = load_external_settings(
        settings_path,
        resolved_repo,
        platforms=selected_platforms,
        now=now,
    )
    secrets = settings.secret_values()
    state = load_state(resolved_state_dir)
    decisions, blocked_errors = _evaluate_platform_decisions(
        state,
        gate.head_commit,
        selected_platforms,
        min_build_number=settings.min_build_number,
    )

    platform_plans: dict[str, Any] = {}
    for platform in selected_platforms:
        decision = dict(decisions[platform])
        if decision["action"] == "build_and_upload":
            bn = str(decision["buildNumber"])
            if platform == "macos":
                mac_out = resolved_work_dir / gate.head_commit[:12] / "macos" / f"build-{bn}"
                mac_cfg = build_macos_packaging_config(
                    resolved_repo,
                    mac_out,
                    settings,
                    build_number=bn,
                )
                try:
                    packaging.validate_packaging_config(mac_cfg, now=now)
                except (packaging.PackagingError, entitlements.EntitlementsError) as exc:
                    raise GateError(f"macOS packaging config invalid: {exc}") from exc
                decision["packaging"] = {
                    "mode": mac_cfg.mode.value,
                    "bundleId": mac_cfg.bundle_id,
                    "shortVersion": mac_cfg.short_version,
                    "buildNumber": mac_cfg.build_number,
                    "arch": mac_cfg.arch,
                    "outputDir": str(mac_out),
                    "profileName": settings.mac_profile_name,
                    "provisioningProfile": (
                        mac_profile_summary.to_dict() if mac_profile_summary else None
                    ),
                    "keychainPath": str(settings.keychain_path),
                }
                decision["uploadCommand"] = redact_argv(
                    build_altool_upload_command(
                        mac_out / "dist" / f"Ultra-{DEFAULT_SHORT_VERSION}.pkg",
                        platform="macos",
                        api_key_id=settings.api_key_id,
                        api_issuer_id=settings.api_issuer_id,
                    ),
                    secrets,
                )
            elif platform == "ios":
                ios_out = resolved_work_dir / gate.head_commit[:12] / "ios" / f"build-{bn}"
                ios_cfg = build_ios_config(settings, build_number=bn)
                ios_dir = ios.mobile_dir(resolved_repo) / "ios"
                archive_path = ios_out / f"{ios.ULTRA_IOS_SCHEME_NAME}.xcarchive"
                archive_xcconfig_path = ios_out / ios.ARCHIVE_XCCONFIG_NAME
                export_options_path = ios_out / "ExportOptions.plist"
                export_dir = ios_out / "ipa"
                decision["iosPlan"] = {
                    "schemaVersion": ios.IOS_TESTFLIGHT_SCHEMA_VERSION,
                    "identity": {
                        "ascAppId": ios_cfg.asc_app_id,
                        "displayName": ios_cfg.display_name,
                        "bundleId": ios_cfg.bundle_id,
                        "widgetBundleId": ios_cfg.widget_bundle_id,
                        "sharingBundleId": ios_cfg.sharing_bundle_id,
                        "notificationBundleId": (
                            ios_cfg.notification_bundle_id if ios_cfg.notification_profile else None
                        ),
                        "teamId": ios_cfg.team_id,
                        "version": ios_cfg.version,
                        "buildNumber": ios_cfg.build_number,
                    },
                    "targets": [req.to_dict() for req in ios_cfg.target_requirements()],
                    "commands": {
                        "prebuild": {
                            "cwd": str(ios.mobile_dir(resolved_repo)),
                            "argv": ios.build_prebuild_command(no_install=True),
                        },
                        "podInstall": {
                            "cwd": str(ios_dir),
                            "argv": ios.build_pod_install_command(),
                        },
                        "archive": {
                            "cwd": str(ios.mobile_dir(resolved_repo)),
                            "argv": ios.build_archive_command(
                                ios_dir,
                                archive_path,
                                ios_cfg,
                                xcconfig_path=archive_xcconfig_path,
                                allow_provisioning_updates=False,
                            ),
                        },
                        "exportArchive": {
                            "cwd": str(ios.mobile_dir(resolved_repo)),
                            "argv": ios.build_export_archive_command(
                                archive_path,
                                export_options_path,
                                export_dir,
                                allow_provisioning_updates=False,
                            ),
                        },
                    },
                    "artifacts": {
                        "outputDir": str(ios_out),
                        "archivePath": str(archive_path),
                        "archiveXcconfig": str(archive_xcconfig_path),
                        "exportOptionsPlist": str(export_options_path),
                        "exportDir": str(export_dir),
                    },
                    "exportOptionsPreview": ios_cfg.build_export_options(),
                }
                decision["uploadCommand"] = redact_argv(
                    build_altool_upload_command(
                        ios_out / "ipa" / "Ultra.ipa",
                        platform="ios",
                        api_key_id=settings.api_key_id,
                        api_issuer_id=settings.api_issuer_id,
                    ),
                    secrets,
                )
        platform_plans[platform] = decision

    run_ultra_pipeline = (
        "macos" in platform_plans and platform_plans["macos"]["action"] == "build_and_upload"
    )

    plan = {
        "schemaVersion": RELEASE_SCHEMA_VERSION,
        "mode": "plan",
        "generatedAt": _utc_iso(now),
        "identity": {
            "bundleId": DEFAULT_BUNDLE_ID,
            "shortVersion": DEFAULT_SHORT_VERSION,
            "repoHead": gate.head_commit,
            "publishedRef": gate.published_ref,
            "publishedHead": gate.published_head,
            "treeClean": gate.is_clean,
        },
        "publicConnectKeys": sorted(public_connect_env.keys()),
        "settings": settings.to_redacted_dict(),
        "stateDir": str(resolved_state_dir),
        "workDir": str(resolved_work_dir),
        "ultraPipeline": {
            "required": run_ultra_pipeline,
            "commands": _ultra_pipeline_commands(resolved_repo) if run_ultra_pipeline else [],
        },
        "platforms": platform_plans,
        "blocked": len(blocked_errors) > 0,
        "errors": blocked_errors,
    }
    return redact_payload(plan, secrets)


def _write_receipt(
    state_dir: Path,
    run_id: str,
    payload: Mapping[str, Any],
    secrets: Sequence[str],
) -> Path:
    receipts_dir = state_dir / "receipts"
    receipts_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    receipt_path = receipts_dir / f"{run_id}.json"
    suffix = 2
    while receipt_path.exists():
        receipt_path = receipts_dir / f"{run_id}-{suffix}.json"
        suffix += 1
    redacted = redact_payload(dict(payload), secrets)
    _atomic_write_json(receipt_path, redacted)
    return receipt_path


def _run_ultra_desktop_pipeline(
    repo_root: Path,
    *,
    adapters: ReleaseAdapters,
    timeout_seconds: float,
    secrets: Sequence[str],
) -> list[dict[str, Any]]:
    step_results: list[dict[str, Any]] = []
    ultra_env = build_sanitized_env()
    for step in _ultra_pipeline_commands(repo_root):
        res = adapters.run_command(
            step["argv"],
            cwd=Path(step["cwd"]),
            env=ultra_env,
            timeout_seconds=timeout_seconds,
        )
        step_results.append(
            {
                "step": step["step"],
                "argv": redact_argv(step["argv"], secrets),
                "returncode": res.returncode,
                "timedOut": res.timed_out,
            }
        )
        if res.timed_out or res.returncode != 0:
            detail = redact_text((res.stderr or res.stdout)[-2000:], secrets)
            raise ReleaseError(
                f"{step['step']} failed (returncode={res.returncode}, timed_out={res.timed_out}): {detail}"
            )
    return step_results


def _run_ios_build(
    repo_root: Path,
    ios_cfg: ios.UltraIosTestFlightConfig,
    ios_out: Path,
    public_connect_env: Mapping[str, str],
    *,
    adapters: ReleaseAdapters,
    timeout_seconds: float,
    secrets: Sequence[str],
) -> tuple[Path, list[dict[str, Any]]]:
    ios_dir = ios.mobile_dir(repo_root) / "ios"
    archive_path = ios_out / f"{ios.ULTRA_IOS_SCHEME_NAME}.xcarchive"
    archive_xcconfig_path = ios_out / ios.ARCHIVE_XCCONFIG_NAME
    export_options_path = ios_out / "ExportOptions.plist"
    export_dir = ios_out / "ipa"
    ios_out.mkdir(parents=True, exist_ok=True)

    sanitized_base = build_sanitized_env(extra=public_connect_env)
    prebuild_env = ios_cfg.prebuild_env(base_env=sanitized_base)
    pod_env = ios_cfg.pod_install_env(base_env=sanitized_base)
    build_env = prebuild_env

    steps: list[dict[str, Any]] = []

    prebuild_cmd = ios.build_prebuild_command(no_install=True)
    res = adapters.run_command(
        prebuild_cmd,
        cwd=ios.mobile_dir(repo_root),
        env=prebuild_env,
        timeout_seconds=timeout_seconds,
    )
    steps.append({"step": "ios-prebuild", "argv": prebuild_cmd, "returncode": res.returncode})
    if res.timed_out or res.returncode != 0:
        raise ReleaseError(
            f"iOS prebuild failed (returncode={res.returncode}): "
            f"{redact_text((res.stderr or res.stdout)[-2000:], secrets)}"
        )

    sync_report = adapters.sync_ios_versions(ios_dir, ios_cfg)
    steps.append({"step": "ios-sync-versions", "updatedTargets": sync_report.get("updatedTargets", [])})

    audit_report = adapters.audit_ios_project(ios_dir, ios_cfg)
    steps.append({"step": "ios-audit", "ok": bool(audit_report.get("ok"))})
    if not audit_report.get("ok"):
        raise ReleaseError(
            "iOS generated project audit failed: "
            + "; ".join(str(e) for e in audit_report.get("errors", []))
        )

    pod_cmd = ios.build_pod_install_command()
    res = adapters.run_command(
        pod_cmd,
        cwd=ios_dir,
        env=pod_env,
        timeout_seconds=timeout_seconds,
    )
    steps.append({"step": "ios-pod-install", "argv": pod_cmd, "returncode": res.returncode})
    if res.timed_out or res.returncode != 0:
        raise ReleaseError(
            f"iOS pod install failed (returncode={res.returncode}): "
            f"{redact_text((res.stderr or res.stdout)[-2000:], secrets)}"
        )

    ios.write_archive_xcconfig(ios_cfg, archive_xcconfig_path)
    ios.write_export_options_plist(ios_cfg, export_options_path)

    archive_cmd = ios.build_archive_command(
        ios_dir,
        archive_path,
        ios_cfg,
        xcconfig_path=archive_xcconfig_path,
        allow_provisioning_updates=False,
    )
    res = adapters.run_command(
        archive_cmd,
        cwd=ios.mobile_dir(repo_root),
        env=build_env,
        timeout_seconds=timeout_seconds,
    )
    steps.append({"step": "ios-archive", "argv": archive_cmd, "returncode": res.returncode})
    if res.timed_out or res.returncode != 0:
        raise ReleaseError(
            f"iOS xcodebuild archive failed (returncode={res.returncode}): "
            f"{redact_text((res.stderr or res.stdout)[-2000:], secrets)}"
        )

    export_cmd = ios.build_export_archive_command(
        archive_path,
        export_options_path,
        export_dir,
        allow_provisioning_updates=False,
    )
    res = adapters.run_command(
        export_cmd,
        cwd=ios.mobile_dir(repo_root),
        env=build_env,
        timeout_seconds=timeout_seconds,
    )
    steps.append({"step": "ios-export-archive", "argv": export_cmd, "returncode": res.returncode})
    if res.timed_out or res.returncode != 0:
        raise ReleaseError(
            f"iOS xcodebuild exportArchive failed (returncode={res.returncode}): "
            f"{redact_text((res.stderr or res.stdout)[-2000:], secrets)}"
        )

    ipa_path = _discover_single_ipa(export_dir)
    return ipa_path, steps


def run_release(
    *,
    repo_root: Path,
    settings_path: Path,
    state_dir: Path,
    work_dir: Path | None = None,
    published_ref: str = DEFAULT_PUBLISHED_REF,
    expected_head_commit: str | None = None,
    platforms: Sequence[str] | None = None,
    build_timeout_seconds: float = 3600.0,
    upload_timeout_seconds: float = 1800.0,
    adapters: ReleaseAdapters = ReleaseAdapters(),
) -> tuple[dict[str, Any], int]:
    selected_platforms = _normalize_platforms(platforms)
    resolved_repo = repo_root.resolve(strict=False)
    resolved_state_dir = _assert_outside_repo(state_dir, resolved_repo, "state_dir")
    resolved_work_dir = _assert_outside_repo(
        work_dir or (resolved_state_dir / "work"),
        resolved_repo,
        "work_dir",
    )

    now = adapters.now_utc()
    gate = verify_published_head_gate(
        resolved_repo,
        published_ref=published_ref,
        expected_head_commit=expected_head_commit,
        adapters=adapters,
    )
    try:
        public_connect_env = load_public_connect_env(resolved_repo, required=True)
    except DeliveryError as exc:
        raise GateError(f"public Connect config validation failed: {exc}") from exc

    settings, _ = load_external_settings(
        settings_path,
        resolved_repo,
        platforms=selected_platforms,
        now=now,
    )
    secrets = settings.secret_values()
    run_id = f"{now.strftime('%Y%m%dT%H%M%SZ')}-{gate.head_commit[:12]}"

    with ExclusiveFileLock(resolved_state_dir / "release.lock"):
        state = load_state(resolved_state_dir)
        decisions, blocked_errors = _evaluate_platform_decisions(
            state,
            gate.head_commit,
            selected_platforms,
            min_build_number=settings.min_build_number,
        )

        receipt: dict[str, Any] = {
            "schemaVersion": RELEASE_SCHEMA_VERSION,
            "mode": "run",
            "runId": run_id,
            "startedAt": _utc_iso(now),
            "identity": {
                "bundleId": DEFAULT_BUNDLE_ID,
                "shortVersion": DEFAULT_SHORT_VERSION,
                "repoHead": gate.head_commit,
                "publishedRef": gate.published_ref,
                "publishedHead": gate.published_head,
            },
            "publicConnectKeys": sorted(public_connect_env.keys()),
            "settings": settings.to_redacted_dict(),
            "ultraPipeline": [],
            "platforms": {},
            "errors": [],
        }

        if blocked_errors:
            receipt["status"] = "blocked_ambiguous"
            receipt["errors"] = blocked_errors
            for plat in selected_platforms:
                receipt["platforms"][plat] = decisions[plat]
            receipt["completedAt"] = _utc_iso(adapters.now_utc())
            receipt_path = _write_receipt(resolved_state_dir, run_id, receipt, secrets)
            receipt["receiptPath"] = str(receipt_path)
            return redact_payload(receipt, secrets), 2

        pending_platforms = [
            plat
            for plat in selected_platforms
            if decisions[plat]["action"] == "build_and_upload"
        ]
        if not pending_platforms:
            receipt["status"] = "noop_already_uploaded"
            for plat in selected_platforms:
                receipt["platforms"][plat] = decisions[plat]
            receipt["completedAt"] = _utc_iso(adapters.now_utc())
            receipt_path = _write_receipt(resolved_state_dir, run_id, receipt, secrets)
            receipt["receiptPath"] = str(receipt_path)
            return redact_payload(receipt, secrets), 0

        # Re-verify published head gate right before starting any build work.
        verify_published_head_gate(
            resolved_repo,
            published_ref=published_ref,
            expected_head_commit=gate.head_commit,
            adapters=adapters,
        )

        # Record already-uploaded platforms immediately in receipt.
        for plat in selected_platforms:
            if decisions[plat]["action"] == "skip_already_uploaded":
                receipt["platforms"][plat] = decisions[plat]

        # Run ./ultra build + ./ultra verify first to generate desktop inputs for macOS.
        ultra_pipeline_ok = True
        if "macos" in pending_platforms:
            try:
                receipt["ultraPipeline"] = _run_ultra_desktop_pipeline(
                    resolved_repo,
                    adapters=adapters,
                    timeout_seconds=build_timeout_seconds,
                    secrets=secrets,
                )
            except ReleaseError as exc:
                ultra_pipeline_ok = False
                err_msg = redact_text(str(exc), secrets)
                receipt["errors"].append(err_msg)
                receipt["platforms"]["macos"] = {
                    "status": "failed",
                    "stage": "ultra-pipeline",
                    "reason": err_msg,
                }

        had_failure = not ultra_pipeline_ok
        had_ambiguous = False

        for platform in pending_platforms:
            if platform == "macos" and not ultra_pipeline_ok:
                continue

            build_number = _allocate_next_build_number(
                state,
                platform,
                min_build_number=settings.min_build_number,
                mutate=True,
            )
            _set_revision_platform_record(
                state,
                gate.head_commit,
                platform,
                {
                    "status": "failed",
                    "stage": "building",
                    "buildNumber": build_number,
                    "shortVersion": DEFAULT_SHORT_VERSION,
                    "bundleId": DEFAULT_BUNDLE_ID,
                    "updatedAt": _utc_iso(adapters.now_utc()),
                    "runId": run_id,
                },
            )
            save_state(resolved_state_dir, state)

            artifact_path: Path
            build_meta: dict[str, Any]
            try:
                if platform == "macos":
                    mac_out = (
                        resolved_work_dir
                        / gate.head_commit[:12]
                        / "macos"
                        / f"build-{build_number}"
                    )
                    mac_cfg = build_macos_packaging_config(
                        resolved_repo,
                        mac_out,
                        settings,
                        build_number=build_number,
                    )
                    pkg_receipt = adapters.run_macos_packaging(mac_cfg)
                    if not pkg_receipt.get("uploadEligible"):
                        raise ReleaseError(
                            "macOS packaging receipt is not marked uploadEligible for TestFlight"
                        )
                    raw_pkg_path = pkg_receipt.get("pkgPath")
                    if not isinstance(raw_pkg_path, str) or not raw_pkg_path:
                        raise ReleaseError("macOS packaging receipt missing pkgPath")
                    artifact_path = Path(raw_pkg_path)
                    if not artifact_path.is_file():
                        raise ReleaseError(f"packaged macOS .pkg not found: {artifact_path}")
                    build_meta = {
                        "packagingReceiptPath": pkg_receipt.get("receiptPath"),
                        "pkgPath": str(artifact_path),
                    }
                else:
                    ios_out = (
                        resolved_work_dir
                        / gate.head_commit[:12]
                        / "ios"
                        / f"build-{build_number}"
                    )
                    ios_cfg = build_ios_config(settings, build_number=build_number)
                    ipa_path, ios_steps = _run_ios_build(
                        resolved_repo,
                        ios_cfg,
                        ios_out,
                        public_connect_env,
                        adapters=adapters,
                        timeout_seconds=build_timeout_seconds,
                        secrets=secrets,
                    )
                    artifact_path = ipa_path
                    build_meta = {
                        "ipaPath": str(artifact_path),
                        "steps": ios_steps,
                    }
            except (ReleaseError, packaging.PackagingError, ios.IosTestFlightError, entitlements.EntitlementsError) as exc:
                err_msg = redact_text(str(exc), secrets)
                had_failure = True
                receipt["errors"].append(f"{platform} build failed: {err_msg}")
                fail_rec = {
                    "status": "failed",
                    "stage": "build",
                    "buildNumber": build_number,
                    "shortVersion": DEFAULT_SHORT_VERSION,
                    "bundleId": DEFAULT_BUNDLE_ID,
                    "updatedAt": _utc_iso(adapters.now_utc()),
                    "runId": run_id,
                    "reason": err_msg,
                }
                _set_revision_platform_record(state, gate.head_commit, platform, fail_rec)
                save_state(resolved_state_dir, state)
                receipt["platforms"][platform] = fail_rec
                continue

            verify_published_head_gate(
                resolved_repo,
                published_ref=published_ref,
                expected_head_commit=gate.head_commit,
                adapters=adapters,
            )
            # Persist 'uploading' state before calling xcrun altool so crashes fail closed.
            _set_revision_platform_record(
                state,
                gate.head_commit,
                platform,
                {
                    "status": "uploading",
                    "stage": "upload",
                    "buildNumber": build_number,
                    "shortVersion": DEFAULT_SHORT_VERSION,
                    "bundleId": DEFAULT_BUNDLE_ID,
                    "updatedAt": _utc_iso(adapters.now_utc()),
                    "runId": run_id,
                    "artifactPath": str(artifact_path),
                },
            )
            save_state(resolved_state_dir, state)

            altool_cmd = build_altool_upload_command(
                artifact_path,
                platform=platform,
                api_key_id=settings.api_key_id,
                api_issuer_id=settings.api_issuer_id,
            )
            altool_env = build_altool_env(settings.api_private_keys_dir)
            upload_res = adapters.run_command(
                altool_cmd,
                cwd=resolved_work_dir,
                env=altool_env,
                timeout_seconds=upload_timeout_seconds,
            )
            outcome = classify_altool_result(upload_res)

            final_rec: dict[str, Any] = {
                "status": outcome.status,
                "stage": "upload",
                "buildNumber": build_number,
                "shortVersion": DEFAULT_SHORT_VERSION,
                "bundleId": DEFAULT_BUNDLE_ID,
                "updatedAt": _utc_iso(adapters.now_utc()),
                "runId": run_id,
                "artifactPath": str(artifact_path),
                "uploadCommand": redact_argv(altool_cmd, secrets),
                "returncode": outcome.returncode,
                "timedOut": outcome.timed_out,
                "deliveryUuid": outcome.delivery_uuid,
                "reason": redact_text(outcome.reason, secrets),
                "build": build_meta,
            }
            _set_revision_platform_record(state, gate.head_commit, platform, final_rec)
            if outcome.status == "uploaded":
                plat_summary = state.setdefault("platforms", {}).setdefault(platform, {})
                plat_summary["lastUploadedRevision"] = gate.head_commit
                plat_summary["lastUploadedBuildNumber"] = build_number
            elif outcome.status == "ambiguous":
                had_ambiguous = True
                receipt["errors"].append(f"{platform} upload ambiguous: {final_rec['reason']}")
            else:
                had_failure = True
                receipt["errors"].append(f"{platform} upload failed: {final_rec['reason']}")

            save_state(resolved_state_dir, state)
            receipt["platforms"][platform] = final_rec

        if had_ambiguous:
            receipt["status"] = "ambiguous"
            exit_code = 2
        elif had_failure:
            receipt["status"] = "failed"
            exit_code = 1
        else:
            receipt["status"] = "uploaded"
            exit_code = 0

        receipt["completedAt"] = _utc_iso(adapters.now_utc())
        receipt_path = _write_receipt(resolved_state_dir, run_id, receipt, secrets)
        receipt["receiptPath"] = str(receipt_path)
        return redact_payload(receipt, secrets), exit_code


def status_report(state_dir: Path, *, revision: str | None = None) -> dict[str, Any]:
    state = load_state(state_dir)
    revisions = state.get("revisions", {})
    payload: dict[str, Any] = {
        "schemaVersion": RELEASE_SCHEMA_VERSION,
        "mode": "status",
        "stateDir": str(state_dir),
        "bundleId": state.get("bundleId", DEFAULT_BUNDLE_ID),
        "shortVersion": state.get("shortVersion", DEFAULT_SHORT_VERSION),
        "lastBuildNumber": state.get("lastBuildNumber", 0),
        "platforms": state.get("platforms", {}),
    }
    if revision is not None:
        payload["revision"] = revision
        payload["revisionRecord"] = revisions.get(revision)
    else:
        payload["revisionCount"] = len(revisions)
    return redact_payload(payload)


def resolve_release_state(
    *,
    state_dir: Path,
    revision: str,
    platform: str,
    build_number: str,
    resolution: str,
    reason: str,
    delivery_uuid: str | None = None,
    repo_root: Path | None = None,
    adapters: ReleaseAdapters = ReleaseAdapters(),
) -> dict[str, Any]:
    """
    User-invoked locked operator resolution for an ambiguous or interrupted
    'uploading' state record. Requires exact revision, platform, build number,
    target outcome ('uploaded' or 'failed'), and non-empty Apple evidence reason.
    """
    resolved_state_dir = (
        _assert_outside_repo(state_dir, repo_root, "state_dir")
        if repo_root is not None
        else state_dir.resolve(strict=False)
    )

    cleaned_revision = revision.strip() if isinstance(revision, str) else ""
    if not COMMIT_SHA_RE.match(cleaned_revision):
        raise GateError(f"resolve requires exact 40-char commit SHA --revision, got {revision!r}")

    if platform not in SUPPORTED_PLATFORMS:
        raise GateError(
            f"resolve requires a single platform in {SUPPORTED_PLATFORMS}, got {platform!r}"
        )

    cleaned_build_number = str(build_number).strip() if build_number is not None else ""
    if not BUILD_NUMBER_RE.match(cleaned_build_number):
        raise GateError(
            f"resolve requires exact positive integer --build-number, got {build_number!r}"
        )

    if resolution not in RESOLUTION_TARGETS:
        raise GateError(
            f"resolve requires --resolution in {RESOLUTION_TARGETS}, got {resolution!r}"
        )

    if not isinstance(reason, str) or not reason.strip():
        raise GateError("resolve requires a non-empty Apple evidence --reason")
    sanitized_reason = redact_text(reason.strip())

    cleaned_delivery_uuid: str | None = None
    if delivery_uuid is not None:
        if resolution != "uploaded":
            raise GateError("--delivery-uuid is only allowed when --resolution is 'uploaded'")
        candidate_uuid = delivery_uuid.strip() if isinstance(delivery_uuid, str) else ""
        if not candidate_uuid or not SAFE_DELIVERY_UUID_RE.match(candidate_uuid):
            raise GateError(f"invalid --delivery-uuid: {delivery_uuid!r}")
        cleaned_delivery_uuid = candidate_uuid

    with ExclusiveFileLock(resolved_state_dir / "release.lock"):
        state_path = resolved_state_dir / "state.json"
        if not state_path.is_file():
            raise GateError(f"no release state file found to resolve in {resolved_state_dir}")

        state = load_state(resolved_state_dir)
        existing = _get_revision_platform_record(state, cleaned_revision, platform)
        if existing is None:
            raise GateError(
                f"no state record found for revision {cleaned_revision} platform {platform!r}"
            )

        prior_status = existing.get("status")
        if prior_status not in RESOLVABLE_STATUSES:
            raise GateError(
                f"revision {cleaned_revision} platform {platform!r} is in status {prior_status!r}; "
                f"only {RESOLVABLE_STATUSES} records can be manually resolved"
            )

        stored_build = str(existing.get("buildNumber") or "")
        if stored_build != cleaned_build_number:
            raise GateError(
                f"build number mismatch for revision {cleaned_revision} platform {platform!r}: "
                f"state has {stored_build!r}, requested {cleaned_build_number!r}"
            )

        now = adapters.now_utc()
        resolved_at = _utc_iso(now)
        resolution_meta = {
            "resolvedAt": resolved_at,
            "previousStatus": prior_status,
            "resolvedStatus": resolution,
            "buildNumber": cleaned_build_number,
            "evidenceReason": sanitized_reason,
            "deliveryUuid": cleaned_delivery_uuid,
        }

        updated_rec = dict(existing)
        updated_rec["status"] = resolution
        updated_rec["updatedAt"] = resolved_at
        updated_rec["reason"] = sanitized_reason
        if cleaned_delivery_uuid is not None:
            updated_rec["deliveryUuid"] = cleaned_delivery_uuid
        updated_rec["resolution"] = resolution_meta
        _set_revision_platform_record(state, cleaned_revision, platform, updated_rec)

        bn_int = int(cleaned_build_number)
        state["lastBuildNumber"] = max(int(state.get("lastBuildNumber", 0)), bn_int)
        plat_summary = state.setdefault("platforms", {}).setdefault(
            platform,
            {
                "lastBuildNumber": 0,
                "lastUploadedRevision": None,
                "lastUploadedBuildNumber": None,
            },
        )
        plat_summary["lastBuildNumber"] = max(int(plat_summary.get("lastBuildNumber", 0)), bn_int)
        if resolution == "uploaded":
            plat_summary["lastUploadedRevision"] = cleaned_revision
            plat_summary["lastUploadedBuildNumber"] = cleaned_build_number

        save_state(resolved_state_dir, state)

        resolve_id = (
            f"{now.strftime('%Y%m%dT%H%M%SZ')}-resolve-"
            f"{cleaned_revision[:12]}-{platform}-b{cleaned_build_number}"
        )
        receipt_payload: dict[str, Any] = {
            "schemaVersion": RELEASE_SCHEMA_VERSION,
            "mode": "resolve",
            "resolvedAt": resolved_at,
            "stateDir": str(resolved_state_dir),
            "revision": cleaned_revision,
            "platform": platform,
            "buildNumber": cleaned_build_number,
            "previousStatus": prior_status,
            "status": resolution,
            "evidenceReason": sanitized_reason,
            "deliveryUuid": cleaned_delivery_uuid,
        }
        receipt_path = _write_receipt(resolved_state_dir, resolve_id, receipt_payload, ())
        receipt_payload["receiptPath"] = str(receipt_path)
        return redact_payload(receipt_payload)


def build_cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mipmap.testflight.release",
        description=(
            "Deterministic local Mac mini TestFlight release CLI for newly integrated "
            "origin/ultra revisions (macOS + iOS)."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--repo-root", type=Path, default=repo_root_from_script())
        p.add_argument("--settings", type=Path, required=True)
        p.add_argument("--state-dir", type=Path, required=True)
        p.add_argument("--work-dir", type=Path, default=None)
        p.add_argument("--published-ref", default=DEFAULT_PUBLISHED_REF)
        p.add_argument("--expected-head", default=None)
        p.add_argument(
            "--platform",
            action="append",
            choices=("macos", "ios", "all"),
            dest="platforms",
            default=None,
        )

    p_plan = sub.add_parser(
        "plan",
        help="Validate gates and emit redacted TestFlight release plan JSON without executing builds.",
    )
    add_common_args(p_plan)

    p_run = sub.add_parser(
        "run",
        help="Run unattended deterministic local TestFlight build, verification, and upload.",
    )
    add_common_args(p_run)
    p_run.add_argument("--build-timeout-seconds", type=float, default=3600.0)
    p_run.add_argument("--upload-timeout-seconds", type=float, default=1800.0)

    p_status = sub.add_parser("status", help="Inspect persistent TestFlight release state.")
    p_status.add_argument("--state-dir", type=Path, required=True)
    p_status.add_argument("--revision", default=None)

    p_resolve = sub.add_parser(
        "resolve",
        help=(
            "User-invoked locked resolution of an ambiguous or interrupted uploading "
            "state record using verified App Store Connect evidence."
        ),
    )
    p_resolve.add_argument("--state-dir", type=Path, required=True)
    p_resolve.add_argument("--repo-root", type=Path, default=None)
    p_resolve.add_argument("--revision", required=True)
    p_resolve.add_argument("--platform", choices=SUPPORTED_PLATFORMS, required=True)
    p_resolve.add_argument("--build-number", required=True)
    p_resolve.add_argument("--resolution", choices=RESOLUTION_TARGETS, required=True)
    p_resolve.add_argument(
        "--reason",
        required=True,
        help="Verified Apple / App Store Connect evidence justifying this resolution.",
    )
    p_resolve.add_argument("--delivery-uuid", default=None)

    return parser


def main(
    argv: Sequence[str] | None = None,
    *,
    adapters: ReleaseAdapters = ReleaseAdapters(),
) -> int:
    parser = build_cli_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        if args.command == "plan":
            plan = plan_release(
                repo_root=args.repo_root,
                settings_path=args.settings,
                state_dir=args.state_dir,
                work_dir=args.work_dir,
                published_ref=args.published_ref,
                expected_head_commit=args.expected_head,
                platforms=args.platforms,
                adapters=adapters,
            )
            print(json.dumps(plan, indent=2, sort_keys=True))
            return 2 if plan.get("blocked") else 0

        if args.command == "run":
            receipt, code = run_release(
                repo_root=args.repo_root,
                settings_path=args.settings,
                state_dir=args.state_dir,
                work_dir=args.work_dir,
                published_ref=args.published_ref,
                expected_head_commit=args.expected_head,
                platforms=args.platforms,
                build_timeout_seconds=args.build_timeout_seconds,
                upload_timeout_seconds=args.upload_timeout_seconds,
                adapters=adapters,
            )
            print(json.dumps(receipt, indent=2, sort_keys=True))
            return code

        if args.command == "status":
            report = status_report(args.state_dir, revision=args.revision)
            print(json.dumps(report, indent=2, sort_keys=True))
            return 0

        if args.command == "resolve":
            resolved = resolve_release_state(
                state_dir=args.state_dir,
                revision=args.revision,
                platform=args.platform,
                build_number=args.build_number,
                resolution=args.resolution,
                reason=args.reason,
                delivery_uuid=args.delivery_uuid,
                repo_root=args.repo_root,
                adapters=adapters,
            )
            print(json.dumps(resolved, indent=2, sort_keys=True))
            return 0

        parser.error(f"unknown command: {args.command}")
        return 2
    except (GateError, LockHeldError, AmbiguousUploadError) as exc:
        print(json.dumps({"error": redact_text(str(exc))}, indent=2), file=sys.stderr)
        return 2
    except ReleaseError as exc:
        print(json.dumps({"error": redact_text(str(exc))}, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
