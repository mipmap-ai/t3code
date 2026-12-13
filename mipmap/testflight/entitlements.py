from __future__ import annotations

import datetime
import plistlib
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_MAS_BUNDLE_ID = "ai.mipmap.ultra"
DEFAULT_MAS_PRODUCT_NAME = "Ultra Code"

BUNDLE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*)+$")
TEAM_ID_RE = re.compile(r"^[A-Z0-9]{10}$")
APP_GROUP_RE = re.compile(r"^[A-Z0-9]{10}\.[A-Za-z0-9][A-Za-z0-9.-]+$")
KEYCHAIN_GROUP_RE = re.compile(r"^[A-Z0-9]{10}\.[A-Za-z0-9][A-Za-z0-9.-]+$")
ASSOCIATED_DOMAIN_RE = re.compile(r"^[a-z0-9-]+:[A-Za-z0-9.-]+(?::\d+)?$")

FORBIDDEN_MAS_ENTITLEMENT_KEYS: frozenset[str] = frozenset(
    {
        "com.apple.security.cs.disable-library-validation",
        "com.apple.security.cs.allow-unsigned-executable-memory",
        "com.apple.security.cs.allow-jit",
        "com.apple.security.cs.allow-dyld-environment-variables",
        "com.apple.security.cs.debugger",
        "com.apple.security.automation.apple-events",
    }
)

FORBIDDEN_MAS_ENTITLEMENT_PREFIXES: tuple[str, ...] = (
    "com.apple.security.temporary-exception.",
)

REQUIRED_INHERIT_ENTITLEMENTS: dict[str, bool] = {
    "com.apple.security.app-sandbox": True,
    "com.apple.security.inherit": True,
}

REQUIRED_LOGIN_HELPER_ENTITLEMENTS: dict[str, bool] = {
    "com.apple.security.app-sandbox": True,
}


class EntitlementsError(ValueError):
    """Raised when MAS entitlements or provisioning profile metadata are invalid."""


@dataclass(frozen=True)
class MasEntitlementsConfig:
    bundle_id: str = DEFAULT_MAS_BUNDLE_ID
    team_id: str | None = None
    app_groups: tuple[str, ...] | None = None
    network_client: bool = True
    network_server: bool = True
    user_selected_files_rw: bool = True
    app_scoped_bookmarks: bool = True
    audio_input: bool = True
    camera: bool = False
    keychain_access_groups: tuple[str, ...] = ()
    associated_domains: tuple[str, ...] = ()
    extra_entitlements: tuple[tuple[str, Any], ...] = ()


@dataclass(frozen=True)
class EntitlementsFiles:
    main_plist: Path
    inherit_plist: Path
    login_helper_plist: Path

    def to_dict(self) -> dict[str, str]:
        return {
            "main": str(self.main_plist),
            "inherit": str(self.inherit_plist),
            "loginHelper": str(self.login_helper_plist),
        }


@dataclass(frozen=True)
class ProvisioningProfileSummary:
    """Safe, non-secret metadata parsed from a macOS .provisionprofile file."""

    path: str
    name: str | None
    uuid: str | None
    team_name: str | None
    team_identifiers: tuple[str, ...]
    platforms: tuple[str, ...]
    application_identifier: str | None
    application_groups: tuple[str, ...]
    keychain_access_groups: tuple[str, ...]
    associated_domains: tuple[str, ...]
    beta_reports_active: bool | None
    expiration_date_iso: str | None
    is_expired: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "name": self.name,
            "uuid": self.uuid,
            "teamName": self.team_name,
            "teamIdentifiers": list(self.team_identifiers),
            "platforms": list(self.platforms),
            "applicationIdentifier": self.application_identifier,
            "applicationGroups": list(self.application_groups),
            "keychainAccessGroups": list(self.keychain_access_groups),
            "associatedDomains": list(self.associated_domains),
            "betaReportsActive": self.beta_reports_active,
            "expirationDate": self.expiration_date_iso,
            "isExpired": self.is_expired,
        }


def validate_bundle_id(bundle_id: str) -> str:
    cleaned = bundle_id.strip()
    if not BUNDLE_ID_RE.match(cleaned):
        raise EntitlementsError(f"invalid macOS bundle identifier: {bundle_id!r}")
    return cleaned


def validate_team_id(team_id: str | None) -> str | None:
    if team_id is None:
        return None
    cleaned = team_id.strip()
    if not cleaned:
        return None
    if not TEAM_ID_RE.match(cleaned):
        raise EntitlementsError(
            f"invalid Apple Team ID {team_id!r}: expected 10 uppercase alphanumeric characters"
        )
    return cleaned


def resolve_app_groups(config: MasEntitlementsConfig) -> tuple[str, ...]:
    bundle_id = validate_bundle_id(config.bundle_id)
    team_id = validate_team_id(config.team_id)

    if config.app_groups is not None:
        groups = tuple(g.strip() for g in config.app_groups if g.strip())
    elif team_id is not None:
        groups = (f"{team_id}.{bundle_id}",)
    else:
        groups = ()

    for group in groups:
        if not APP_GROUP_RE.match(group):
            raise EntitlementsError(
                f"invalid macOS MAS application group {group!r}: expected <TEAM_ID>.<identifier>"
            )
        if team_id is not None and not group.startswith(f"{team_id}."):
            raise EntitlementsError(
                f"application group {group!r} does not start with Team ID {team_id!r}"
            )
    return groups


def _is_forbidden_key(key: str) -> bool:
    if key in FORBIDDEN_MAS_ENTITLEMENT_KEYS:
        return True
    return any(key.startswith(prefix) for prefix in FORBIDDEN_MAS_ENTITLEMENT_PREFIXES)


def build_main_entitlements(config: MasEntitlementsConfig) -> dict[str, Any]:
    validate_bundle_id(config.bundle_id)
    team_id = validate_team_id(config.team_id)
    app_groups = resolve_app_groups(config)

    entitlements: dict[str, Any] = {
        "com.apple.security.app-sandbox": True,
    }
    if app_groups:
        entitlements["com.apple.security.application-groups"] = list(app_groups)
    if config.network_client:
        entitlements["com.apple.security.network.client"] = True
    if config.network_server:
        entitlements["com.apple.security.network.server"] = True
    if config.user_selected_files_rw:
        entitlements["com.apple.security.files.user-selected.read-write"] = True
    if config.app_scoped_bookmarks:
        entitlements["com.apple.security.files.bookmarks.app-scope"] = True
    if config.audio_input:
        entitlements["com.apple.security.device.audio-input"] = True
    if config.camera:
        entitlements["com.apple.security.device.camera"] = True

    if config.keychain_access_groups:
        cleaned_groups: list[str] = []
        for group in config.keychain_access_groups:
            g = group.strip()
            if not KEYCHAIN_GROUP_RE.match(g):
                raise EntitlementsError(f"invalid keychain access group: {group!r}")
            if team_id is not None and not g.startswith(f"{team_id}."):
                raise EntitlementsError(
                    f"keychain access group {g!r} does not start with Team ID {team_id!r}"
                )
            cleaned_groups.append(g)
        entitlements["keychain-access-groups"] = cleaned_groups

    if config.associated_domains:
        cleaned_domains: list[str] = []
        for domain in config.associated_domains:
            d = domain.strip()
            if not ASSOCIATED_DOMAIN_RE.match(d):
                raise EntitlementsError(f"invalid associated domain: {domain!r}")
            cleaned_domains.append(d)
        entitlements["com.apple.developer.associated-domains"] = cleaned_domains

    for key, value in config.extra_entitlements:
        if _is_forbidden_key(key):
            raise EntitlementsError(f"forbidden MAS entitlement key: {key!r}")
        entitlements[key] = value

    errors = validate_main_entitlements(entitlements, require_app_groups=False)
    if errors:
        raise EntitlementsError("; ".join(errors))
    return entitlements


def build_inherit_entitlements() -> dict[str, bool]:
    return dict(REQUIRED_INHERIT_ENTITLEMENTS)


def build_login_helper_entitlements() -> dict[str, bool]:
    return dict(REQUIRED_LOGIN_HELPER_ENTITLEMENTS)


def validate_main_entitlements(
    entitlements: dict[str, Any],
    *,
    require_app_groups: bool = False,
) -> list[str]:
    errors: list[str] = []
    if entitlements.get("com.apple.security.app-sandbox") is not True:
        errors.append("main MAS entitlements must set com.apple.security.app-sandbox = true")
    if "com.apple.security.inherit" in entitlements:
        errors.append("main MAS entitlements must not set com.apple.security.inherit")
    for key in sorted(entitlements):
        if _is_forbidden_key(key):
            errors.append(f"forbidden MAS entitlement present: {key}")
    if require_app_groups:
        groups = entitlements.get("com.apple.security.application-groups")
        if not isinstance(groups, list) or not groups:
            errors.append(
                "signed MAS Electron builds require com.apple.security.application-groups "
                "(<TEAM_ID>.<BUNDLE_ID>) for Chromium sandbox IPC"
            )
    return errors


def validate_inherit_entitlements(entitlements: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if entitlements != REQUIRED_INHERIT_ENTITLEMENTS:
        errors.append(
            "inherit MAS entitlements must contain ONLY "
            "com.apple.security.app-sandbox=true and com.apple.security.inherit=true"
        )
    return errors


def render_plist_bytes(data: dict[str, Any]) -> bytes:
    return plistlib.dumps(data, fmt=plistlib.FMT_XML, sort_keys=True)


def write_entitlements_set(
    output_dir: Path,
    config: MasEntitlementsConfig,
) -> EntitlementsFiles:
    output_dir.mkdir(parents=True, exist_ok=True)
    main_data = build_main_entitlements(config)
    inherit_data = build_inherit_entitlements()
    login_helper_data = build_login_helper_entitlements()

    main_path = output_dir / "entitlements.mas.plist"
    inherit_path = output_dir / "entitlements.mas.inherit.plist"
    login_helper_path = output_dir / "entitlements.mas.loginhelper.plist"

    main_path.write_bytes(render_plist_bytes(main_data))
    inherit_path.write_bytes(render_plist_bytes(inherit_data))
    login_helper_path.write_bytes(render_plist_bytes(login_helper_data))

    return EntitlementsFiles(
        main_plist=main_path,
        inherit_plist=inherit_path,
        login_helper_plist=login_helper_path,
    )


def _extract_plist_xml_bytes(raw: bytes) -> bytes:
    start = raw.find(b"<?xml")
    if start == -1:
        start = raw.find(b"<plist")
    end = raw.find(b"</plist>", start if start != -1 else 0)
    if start == -1 or end == -1:
        raise EntitlementsError("provisioning profile does not contain an embedded XML plist")
    return raw[start : end + len(b"</plist>")]


def _as_str_tuple(value: Any) -> tuple[str, ...]:
    if isinstance(value, (list, tuple)):
        return tuple(str(v) for v in value if isinstance(v, str))
    return ()


def inspect_provisioning_profile(
    profile_path: Path,
    *,
    now: datetime.datetime | None = None,
) -> ProvisioningProfileSummary:
    if not profile_path.is_file():
        raise EntitlementsError(f"provisioning profile not found: {profile_path}")

    raw = profile_path.read_bytes()
    xml_bytes = _extract_plist_xml_bytes(raw)
    try:
        parsed = plistlib.loads(xml_bytes)
    except Exception as exc:
        raise EntitlementsError(f"failed to parse provisioning profile plist: {exc}") from exc

    if not isinstance(parsed, dict):
        raise EntitlementsError("provisioning profile plist root is not a dict")

    ent = parsed.get("Entitlements")
    ent_dict: dict[str, Any] = ent if isinstance(ent, dict) else {}

    exp = parsed.get("ExpirationDate")
    exp_iso: str | None = None
    is_expired = False
    if isinstance(exp, datetime.datetime):
        exp_utc = (
            exp.replace(tzinfo=datetime.timezone.utc)
            if exp.tzinfo is None
            else exp.astimezone(datetime.timezone.utc)
        )
        exp_iso = exp_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
        ref_now = now or datetime.datetime.now(datetime.timezone.utc)
        if ref_now.tzinfo is None:
            ref_now = ref_now.replace(tzinfo=datetime.timezone.utc)
        is_expired = exp_utc <= ref_now

    app_id = ent_dict.get("com.apple.application-identifier")
    if not isinstance(app_id, str):
        alt = ent_dict.get("application-identifier")
        app_id = alt if isinstance(alt, str) else None

    beta = ent_dict.get("beta-reports-active")
    beta_flag = beta if isinstance(beta, bool) else None

    return ProvisioningProfileSummary(
        path=str(profile_path),
        name=parsed.get("Name") if isinstance(parsed.get("Name"), str) else None,
        uuid=parsed.get("UUID") if isinstance(parsed.get("UUID"), str) else None,
        team_name=parsed.get("TeamName") if isinstance(parsed.get("TeamName"), str) else None,
        team_identifiers=_as_str_tuple(parsed.get("TeamIdentifier")),
        platforms=_as_str_tuple(parsed.get("Platform")),
        application_identifier=app_id,
        application_groups=_as_str_tuple(ent_dict.get("com.apple.security.application-groups")),
        keychain_access_groups=_as_str_tuple(ent_dict.get("keychain-access-groups")),
        associated_domains=_as_str_tuple(ent_dict.get("com.apple.developer.associated-domains")),
        beta_reports_active=beta_flag,
        expiration_date_iso=exp_iso,
        is_expired=is_expired,
    )


def _matches_apple_pattern(pattern: str, value: str) -> bool:
    if pattern == value:
        return True
    if pattern.endswith("*"):
        return value.startswith(pattern[:-1])
    return False


def validate_provisioning_profile_for_mas(
    summary: ProvisioningProfileSummary,
    *,
    bundle_id: str,
    team_id: str,
    main_entitlements: dict[str, Any],
    require_distribution_explicit_app_id: bool = True,
) -> list[str]:
    errors: list[str] = []
    expected_app_id = f"{team_id}.{bundle_id}"

    if summary.is_expired:
        errors.append(
            f"provisioning profile is expired (ExpirationDate={summary.expiration_date_iso})"
        )

    if summary.platforms and "OSX" not in summary.platforms:
        errors.append(f"provisioning profile Platform {list(summary.platforms)} does not include OSX")

    if summary.team_identifiers and team_id not in summary.team_identifiers:
        errors.append(
            f"provisioning profile TeamIdentifier {list(summary.team_identifiers)} "
            f"does not include {team_id!r}"
        )

    if not summary.application_identifier:
        errors.append("provisioning profile is missing com.apple.application-identifier")
    elif require_distribution_explicit_app_id:
        if summary.application_identifier != expected_app_id:
            errors.append(
                f"MAS distribution provisioning profile com.apple.application-identifier "
                f"{summary.application_identifier!r} must exactly match {expected_app_id!r}"
            )
    elif not _matches_apple_pattern(summary.application_identifier, expected_app_id):
        errors.append(
            f"provisioning profile com.apple.application-identifier "
            f"{summary.application_identifier!r} does not authorize {expected_app_id!r}"
        )

    requested_groups = main_entitlements.get("com.apple.security.application-groups") or []
    if requested_groups and summary.application_groups:
        for group in requested_groups:
            if not any(_matches_apple_pattern(p, group) for p in summary.application_groups):
                errors.append(
                    f"application group {group!r} is not authorized by provisioning profile "
                    f"(profile allows {list(summary.application_groups)})"
                )

    requested_keychain = main_entitlements.get("keychain-access-groups") or []
    if requested_keychain and summary.keychain_access_groups:
        for group in requested_keychain:
            if not any(_matches_apple_pattern(p, group) for p in summary.keychain_access_groups):
                errors.append(
                    f"keychain access group {group!r} is not authorized by provisioning profile"
                )

    return errors
