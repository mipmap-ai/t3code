#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

IOS_TESTFLIGHT_SCHEMA_VERSION = "mipmap-testflight-ios/v1"

ULTRA_IOS_ASC_APP_ID = "6846850178"
ULTRA_IOS_BUNDLE_ID = "ai.mipmap.ultra"
ULTRA_IOS_DISPLAY_NAME = "Ultra"
ULTRA_IOS_LISTING_NAME = "Ultra Code"
ULTRA_IOS_URL_SCHEME = "ultra"
ULTRA_IOS_SCHEME_NAME = "Ultra"
ULTRA_IOS_WORKSPACE_NAME = "Ultra.xcworkspace"
ULTRA_IOS_DEPLOYMENT_TARGET = "18.0"
ULTRA_IOS_DEFAULT_MAIN_PROFILE = "Ultra iOS"
ULTRA_IOS_DEFAULT_WIDGET_PROFILE = "Ultra Widgets"
ULTRA_IOS_DEFAULT_SHARING_PROFILE = "Ultra Share"
NOTIFICATION_TARGET = "UltraNotifications"
ARCHIVE_XCCONFIG_NAME = "ArchiveSigning.xcconfig"

UPSTREAM_FORBIDDEN_TEAM_IDS: frozenset[str] = frozenset({"ARK85ZXQ4Z"})
UPSTREAM_FORBIDDEN_EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454"
UPSTREAM_FORBIDDEN_ASC_APP_ID = "6787819824"
UPSTREAM_FORBIDDEN_MARKERS: tuple[str, ...] = (
    "ARK85ZXQ4Z",
    "com.t3tools.t3code",
    UPSTREAM_FORBIDDEN_EAS_PROJECT_ID,
    "u.expo.dev/" + UPSTREAM_FORBIDDEN_EAS_PROJECT_ID,
    "pingdotgg",
)

BUNDLE_ID_RE = re.compile(r"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$")
TEAM_ID_RE = re.compile(r"^[A-Z0-9]{10}$")
VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
BUILD_NUMBER_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){0,2}$")
ASSOCIATED_DOMAIN_RE = re.compile(r"^[a-z0-9-]+:[A-Za-z0-9.-]+(?::\d+)?$")

SCRUBBED_UPSTREAM_ENV_KEYS: tuple[str, ...] = (
    "T3CODE_IOS_PERSONAL_TEAM",
    "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
    "T3CODE_MOBILE_UPDATES_ENABLED",
)


class IosTestFlightError(ValueError):
    """Raised when Ultra iOS TestFlight configuration or audit validation fails."""


@dataclass(frozen=True)
class TargetRequirement:
    target_name: str
    bundle_id: str
    role: str
    app_group_id: str | None
    entitlements_path: str | None
    capabilities: tuple[str, ...]
    profile_key: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "targetName": self.target_name,
            "bundleId": self.bundle_id,
            "role": self.role,
            "appGroupId": self.app_group_id,
            "entitlementsPath": self.entitlements_path,
            "capabilities": list(self.capabilities),
            "profileKey": self.profile_key,
        }


@dataclass(frozen=True)
class UltraIosTestFlightConfig:
    bundle_id: str = ULTRA_IOS_BUNDLE_ID
    asc_app_id: str = ULTRA_IOS_ASC_APP_ID
    display_name: str = ULTRA_IOS_DISPLAY_NAME
    listing_name: str = ULTRA_IOS_LISTING_NAME
    url_scheme: str = ULTRA_IOS_URL_SCHEME
    team_id: str | None = None
    version: str | None = None
    build_number: str | None = None
    associated_domains: tuple[str, ...] = ()
    apple_sign_in: bool = True
    allow_unconfigured_mobile: bool = False
    signing_style: str = "automatic"
    signing_certificate: str = "Apple Distribution"
    main_profile: str | None = None
    widget_profile: str | None = None
    sharing_profile: str | None = None
    notification_profile: str | None = None
    enable_notification_extension: bool = False

    @property
    def includes_notifications(self) -> bool:
        return bool(self.notification_profile) or self.enable_notification_extension

    @property
    def notification_bundle_id(self) -> str:
        return f"{self.bundle_id}.notifications"

    @property
    def widget_bundle_id(self) -> str:
        return f"{self.bundle_id}.widgets"

    @property
    def sharing_bundle_id(self) -> str:
        return f"{self.bundle_id}.sharing"

    @property
    def app_group_id(self) -> str:
        return f"group.{self.bundle_id}"

    @property
    def keychain_access_group(self) -> str:
        return f"$(AppIdentifierPrefix){self.bundle_id}"

    def validate(self) -> None:
        if not BUNDLE_ID_RE.match(self.bundle_id):
            raise IosTestFlightError(f"Invalid bundle ID: {self.bundle_id!r}")
        if self.bundle_id.startswith("com.t3tools."):
            raise IosTestFlightError(
                f"Ultra iOS TestFlight bundle ID must not use upstream namespace: {self.bundle_id!r}"
            )
        if self.team_id is not None:
            if not TEAM_ID_RE.match(self.team_id):
                raise IosTestFlightError(
                    f"Apple Team ID must be 10 uppercase alphanumeric characters: {self.team_id!r}"
                )
            if self.team_id in UPSTREAM_FORBIDDEN_TEAM_IDS:
                raise IosTestFlightError(
                    f"Upstream Team ID {self.team_id!r} is forbidden for Ultra iOS TestFlight."
                )
        if self.version is not None and not VERSION_RE.match(self.version):
            raise IosTestFlightError(
                f"Version must be major.minor.patch (e.g. 2.5.0): {self.version!r}"
            )
        if self.build_number is not None and not BUILD_NUMBER_RE.match(self.build_number):
            raise IosTestFlightError(
                f"Build number must match CFBundleVersion format: {self.build_number!r}"
            )
        for domain in self.associated_domains:
            if not ASSOCIATED_DOMAIN_RE.match(domain):
                raise IosTestFlightError(f"Invalid associated domain entry: {domain!r}")
        if self.signing_style not in {"automatic", "manual"}:
            raise IosTestFlightError(
                f"signing_style must be 'automatic' or 'manual': {self.signing_style!r}"
            )
        if self.notification_profile is not None and not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}", self.notification_profile
        ):
            raise IosTestFlightError("Invalid notification service provisioning profile name.")
        if self.signing_style == "manual":
            if self.enable_notification_extension and not self.notification_profile:
                raise IosTestFlightError("Manual signing requires a notification service profile.")
            profiles = (
                ("main_profile", self.main_profile),
                ("widget_profile", self.widget_profile),
                ("sharing_profile", self.sharing_profile),
            )
            missing = [name for name, value in profiles if not value or not value.strip()]
            if missing:
                raise IosTestFlightError(
                    f"Manual signing requires provisioning profiles for these targets: {', '.join(missing)}"
                )
            for name, value in profiles:
                if value is not None and ("\n" in value or "\r" in value):
                    raise IosTestFlightError(
                        f"Provisioning profile {name} must not contain newline characters."
                    )
            if not self.signing_certificate or not self.signing_certificate.strip():
                raise IosTestFlightError("Manual signing requires a non-empty signing_certificate.")
            if "\n" in self.signing_certificate or "\r" in self.signing_certificate:
                raise IosTestFlightError(
                    "signing_certificate must not contain newline characters."
                )

    def target_profiles(self) -> dict[str, str]:
        self.validate()
        if self.signing_style != "manual":
            return {}
        assert self.main_profile is not None
        assert self.widget_profile is not None
        assert self.sharing_profile is not None
        return {
            ULTRA_IOS_SCHEME_NAME: self.main_profile.strip(),
            "ExpoWidgetsTarget": self.widget_profile.strip(),
            "expo-sharing-extension": self.sharing_profile.strip(),
            **({NOTIFICATION_TARGET: self.notification_profile} if self.notification_profile else {}),
        }

    def target_requirements(self) -> tuple[TargetRequirement, ...]:
        main_caps: list[str] = [
            "App Groups (" + self.app_group_id + ")",
            "Push Notifications (aps-environment=production)",
            "Keychain Sharing (" + self.keychain_access_group + ")",
        ]
        if self.apple_sign_in:
            main_caps.append("Sign In with Apple (com.apple.developer.applesignin)")
        if self.associated_domains:
            main_caps.append(
                "Associated Domains (" + ", ".join(self.associated_domains) + ")"
            )
        targets = (
            TargetRequirement(
                target_name=ULTRA_IOS_SCHEME_NAME,
                bundle_id=self.bundle_id,
                role="main-app",
                app_group_id=self.app_group_id,
                entitlements_path=f"{ULTRA_IOS_SCHEME_NAME}/{ULTRA_IOS_SCHEME_NAME}.entitlements",
                capabilities=tuple(main_caps),
                profile_key=self.bundle_id,
            ),
            TargetRequirement(
                target_name="ExpoWidgetsTarget",
                bundle_id=self.widget_bundle_id,
                role="widget-extension",
                app_group_id=self.app_group_id,
                entitlements_path="ExpoWidgetsTarget/ExpoWidgetsTarget.entitlements",
                capabilities=("App Groups (" + self.app_group_id + ")",),
                profile_key=self.widget_bundle_id,
            ),
            TargetRequirement(
                target_name="expo-sharing-extension",
                bundle_id=self.sharing_bundle_id,
                role="share-extension",
                app_group_id=self.app_group_id,
                entitlements_path="expo-sharing-extension/expo-sharing-extension.entitlements",
                capabilities=("App Groups (" + self.app_group_id + ")",),
                profile_key=self.sharing_bundle_id,
            ),
        )

        if self.includes_notifications:
            targets += (
                TargetRequirement(
                    target_name=NOTIFICATION_TARGET,
                    bundle_id=self.notification_bundle_id,
                    role="notification-service-extension",
                    app_group_id=None,
                    entitlements_path=None,
                    capabilities=(),
                    profile_key=self.notification_bundle_id,
                ),
            )
        return targets

    def opt_in_env_overrides(self) -> dict[str, str]:
        self.validate()
        overrides: dict[str, str] = {
            "APP_VARIANT": "production",
            "ULTRA_IOS_TESTFLIGHT": "1",
            "EXPO_PUBLIC_ULTRA_IOS": "1",
            "ULTRA_IOS_NOTIFICATION_EXTENSION": "1" if self.includes_notifications else "0",
            "ULTRA_IOS_BUNDLE_ID": self.bundle_id,
            "EXPO_NO_GIT_STATUS": "1",
            "ULTRA_IOS_APPLE_SIGN_IN": "1" if self.apple_sign_in else "0",
        }
        if self.team_id is not None:
            overrides["ULTRA_IOS_TEAM_ID"] = self.team_id
        if self.version is not None:
            overrides["ULTRA_IOS_VERSION"] = self.version
        if self.build_number is not None:
            overrides["ULTRA_IOS_BUILD_NUMBER"] = self.build_number
        if self.associated_domains:
            overrides["ULTRA_IOS_ASSOCIATED_DOMAINS"] = ",".join(self.associated_domains)
        if self.allow_unconfigured_mobile:
            overrides["T3CODE_ALLOW_UNCONFIGURED_MOBILE"] = "1"
        return overrides

    def prebuild_env(self, base_env: dict[str, str] | None = None) -> dict[str, str]:
        self.validate()
        env = dict(base_env) if base_env is not None else dict(os.environ)
        for key in SCRUBBED_UPSTREAM_ENV_KEYS:
            env.pop(key, None)
        if self.team_id is None:
            env.pop("ULTRA_IOS_TEAM_ID", None)
            env.pop("APPLE_TEAM_ID", None)
        if self.version is None:
            env.pop("ULTRA_IOS_VERSION", None)
        if self.build_number is None:
            env.pop("ULTRA_IOS_BUILD_NUMBER", None)
        if not self.associated_domains:
            env.pop("ULTRA_IOS_ASSOCIATED_DOMAINS", None)
        if not self.allow_unconfigured_mobile:
            env.pop("T3CODE_ALLOW_UNCONFIGURED_MOBILE", None)
        env.update(self.opt_in_env_overrides())
        env.setdefault("LANG", "en_US.UTF-8")
        return env

    def pod_install_env(self, base_env: dict[str, str] | None = None) -> dict[str, str]:
        return self.prebuild_env(base_env)

    def build_export_options(self) -> dict[str, Any]:
        self.validate()
        if self.team_id is None:
            raise IosTestFlightError(
                "ExportOptions.plist requires --team-id (or ULTRA_IOS_TEAM_ID / APPLE_TEAM_ID)."
            )
        options: dict[str, Any] = {
            "method": "app-store-connect",
            "destination": "export",
            "teamID": self.team_id,
            "signingStyle": self.signing_style,
            "stripSwiftSymbols": True,
            "uploadSymbols": True,
            "manageAppVersionAndBuildNumber": False,
        }
        if self.signing_style == "manual":
            options["signingCertificate"] = self.signing_certificate
            options["provisioningProfiles"] = {
                self.bundle_id: self.main_profile,
                self.widget_bundle_id: self.widget_profile,
                self.sharing_bundle_id: self.sharing_profile,
                **(
                    {self.notification_bundle_id: self.notification_profile}
                    if self.notification_profile else {}
                ),
            }
        return options


def repo_root_from_script() -> Path:
    return Path(__file__).resolve().parents[2]


def mobile_dir(repo_root: Path) -> Path:
    return repo_root / "apps" / "mobile"


def default_output_dir(repo_root: Path) -> Path:
    return mobile_dir(repo_root) / "build" / "ultra-ios-testflight"


def build_prebuild_command(no_install: bool = False) -> list[str]:
    cmd = ["pnpm", "exec", "expo", "prebuild", "--clean", "--platform", "ios"]
    if no_install:
        cmd.insert(5, "--no-install")
    return cmd


def build_pod_install_command() -> list[str]:
    return ["pod", "install"]


def _xcconfig_target_key(target_name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_]", "_", target_name)


def render_archive_xcconfig(config: UltraIosTestFlightConfig) -> str:
    """Render target-scoped Xcode build settings so Pods targets remain untouched."""
    config.validate()
    target_names = tuple(req.target_name for req in config.target_requirements())
    lines: list[str] = [
        "// Generated by mipmap.testflight.ios — target-scoped Release archive overrides.",
        "// Uses $(TARGET_NAME:c99extidentifier) indirection so Pods targets remain untouched.",
        "",
    ]

    if config.team_id is not None:
        for name in target_names:
            lines.append(f"ULTRA_DEVELOPMENT_TEAM_{_xcconfig_target_key(name)} = {config.team_id}")
        lines.append("DEVELOPMENT_TEAM = $(ULTRA_DEVELOPMENT_TEAM_$(TARGET_NAME:c99extidentifier))")
        lines.append("")

    xcode_sign_style = "Manual" if config.signing_style == "manual" else "Automatic"
    for name in target_names:
        lines.append(f"ULTRA_CODE_SIGN_STYLE_{_xcconfig_target_key(name)} = {xcode_sign_style}")
    lines.append("CODE_SIGN_STYLE = $(ULTRA_CODE_SIGN_STYLE_$(TARGET_NAME:c99extidentifier))")
    lines.append("")

    if config.signing_style == "manual":
        cert = config.signing_certificate.strip()
        for name in target_names:
            lines.append(f"ULTRA_CODE_SIGN_IDENTITY_{_xcconfig_target_key(name)} = {cert}")
        lines.append(
            "CODE_SIGN_IDENTITY[sdk=iphoneos*] = $(ULTRA_CODE_SIGN_IDENTITY_$(TARGET_NAME:c99extidentifier))"
        )
        lines.append("")

        profiles = config.target_profiles()
        for name in target_names:
            lines.append(
                f"ULTRA_PROVISIONING_PROFILE_SPECIFIER_{_xcconfig_target_key(name)} = {profiles[name]}"
            )
        lines.append(
            "PROVISIONING_PROFILE_SPECIFIER = $(ULTRA_PROVISIONING_PROFILE_SPECIFIER_$(TARGET_NAME:c99extidentifier))"
        )
        lines.append("")

    if config.build_number is not None:
        for name in target_names:
            lines.append(
                f"ULTRA_CURRENT_PROJECT_VERSION_{_xcconfig_target_key(name)} = {config.build_number}"
            )
        lines.append(
            "CURRENT_PROJECT_VERSION = $(ULTRA_CURRENT_PROJECT_VERSION_$(TARGET_NAME:c99extidentifier))"
        )
        lines.append("")

    if config.version is not None:
        for name in target_names:
            lines.append(f"ULTRA_MARKETING_VERSION_{_xcconfig_target_key(name)} = {config.version}")
        lines.append(
            "MARKETING_VERSION = $(ULTRA_MARKETING_VERSION_$(TARGET_NAME:c99extidentifier))"
        )
        lines.append("")

    return "\n".join(lines)


def write_archive_xcconfig(config: UltraIosTestFlightConfig, path: Path) -> Path:
    content = render_archive_xcconfig(config)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def build_archive_command(
    ios_dir: Path,
    archive_path: Path,
    config: UltraIosTestFlightConfig,
    *,
    xcconfig_path: Path | None = None,
    allow_provisioning_updates: bool = False,
) -> list[str]:
    config.validate()
    if config.signing_style == "manual" and xcconfig_path is None:
        raise IosTestFlightError(
            "Manual archive signing requires an archive xcconfig path (to map profiles per target without overriding Pods)."
        )
    cmd = [
        "xcodebuild",
        "-workspace",
        str(ios_dir / ULTRA_IOS_WORKSPACE_NAME),
        "-scheme",
        ULTRA_IOS_SCHEME_NAME,
        "-configuration",
        "Release",
        "-destination",
        "generic/platform=iOS",
        "-derivedDataPath",
        str(archive_path.parent / "DerivedData"),
        "-archivePath",
        str(archive_path),
    ]
    if xcconfig_path is not None:
        cmd.extend(["-xcconfig", str(xcconfig_path)])
    if config.signing_style == "automatic" and allow_provisioning_updates:
        cmd.append("-allowProvisioningUpdates")
    cmd.append("archive")
    return cmd


def build_export_archive_command(
    archive_path: Path,
    export_options_plist: Path,
    export_dir: Path,
    *,
    allow_provisioning_updates: bool = False,
) -> list[str]:
    cmd = [
        "xcodebuild",
        "-exportArchive",
        "-archivePath",
        str(archive_path),
        "-exportOptionsPlist",
        str(export_options_plist),
        "-exportPath",
        str(export_dir),
    ]
    if allow_provisioning_updates:
        cmd.append("-allowProvisioningUpdates")
    return cmd


def write_export_options_plist(config: UltraIosTestFlightConfig, path: Path) -> Path:
    payload = config.build_export_options()
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as fh:
        plistlib.dump(payload, fh, fmt=plistlib.FMT_XML, sort_keys=True)
    return path


def _load_plist(path: Path) -> dict[str, Any]:
    with path.open("rb") as fh:
        data = plistlib.load(fh)
    if not isinstance(data, dict):
        raise IosTestFlightError(f"Expected dict plist at {path}")
    return data


def _write_plist(path: Path, payload: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as fh:
        plistlib.dump(payload, fh, fmt=plistlib.FMT_XML, sort_keys=True)
    return path


def _is_xcode_build_var(value: Any) -> bool:
    return isinstance(value, str) and "$(" in value


def sync_ios_bundle_versions(
    ios_dir: Path,
    config: UltraIosTestFlightConfig,
) -> dict[str, Any]:
    """Ensure CFBundleVersion (and CFBundleShortVersionString) match across all targets."""
    config.validate()
    target_plists = (
        (req.target_name, ios_dir / req.target_name / "Info.plist")
        for req in config.target_requirements()
    )
    loaded: dict[str, tuple[Path, dict[str, Any]]] = {}
    for target_name, plist_path in target_plists:
        if not plist_path.is_file():
            raise IosTestFlightError(
                f"Missing expected Info.plist for {target_name}: {plist_path}"
            )
        loaded[target_name] = (plist_path, _load_plist(plist_path))

    main_info = loaded[ULTRA_IOS_SCHEME_NAME][1]
    effective_build_number = config.build_number
    if effective_build_number is None:
        main_build = main_info.get("CFBundleVersion")
        if isinstance(main_build, str) and main_build and not _is_xcode_build_var(main_build):
            effective_build_number = main_build

    effective_short_version = config.version
    if effective_short_version is None:
        main_short = main_info.get("CFBundleShortVersionString")
        if isinstance(main_short, str) and main_short and not _is_xcode_build_var(main_short):
            effective_short_version = main_short

    updated_targets: list[str] = []
    target_versions: dict[str, dict[str, Any]] = {}
    for target_name, (plist_path, data) in loaded.items():
        changed = False
        if effective_build_number is not None and data.get("CFBundleVersion") != effective_build_number:
            data["CFBundleVersion"] = effective_build_number
            changed = True
        if (
            effective_short_version is not None
            and data.get("CFBundleShortVersionString") != effective_short_version
        ):
            data["CFBundleShortVersionString"] = effective_short_version
            changed = True
        if changed:
            _write_plist(plist_path, data)
            updated_targets.append(target_name)
        target_versions[target_name] = {
            "CFBundleShortVersionString": data.get("CFBundleShortVersionString"),
            "CFBundleVersion": data.get("CFBundleVersion"),
        }

    return {
        "buildNumber": effective_build_number,
        "shortVersion": effective_short_version,
        "updatedTargets": updated_targets,
        "targets": target_versions,
    }


def audit_generated_ios_project(
    ios_dir: Path,
    config: UltraIosTestFlightConfig,
) -> dict[str, Any]:
    config.validate()
    errors: list[str] = []
    checks: dict[str, Any] = {}

    if not ios_dir.is_dir():
        return {
            "schemaVersion": IOS_TESTFLIGHT_SCHEMA_VERSION,
            "ok": False,
            "iosDir": str(ios_dir),
            "errors": [f"iOS project directory does not exist: {ios_dir}"],
            "checks": checks,
        }

    main_info_path = ios_dir / ULTRA_IOS_SCHEME_NAME / "Info.plist"
    main_ent_path = ios_dir / ULTRA_IOS_SCHEME_NAME / f"{ULTRA_IOS_SCHEME_NAME}.entitlements"
    expo_plist_path = ios_dir / ULTRA_IOS_SCHEME_NAME / "Supporting" / "Expo.plist"
    widget_info_path = ios_dir / "ExpoWidgetsTarget" / "Info.plist"
    widget_ent_path = ios_dir / "ExpoWidgetsTarget" / "ExpoWidgetsTarget.entitlements"
    share_info_path = ios_dir / "expo-sharing-extension" / "Info.plist"
    share_ent_path = ios_dir / "expo-sharing-extension" / "expo-sharing-extension.entitlements"
    pbxproj_path = ios_dir / f"{ULTRA_IOS_SCHEME_NAME}.xcodeproj" / "project.pbxproj"

    required_files = [
        main_info_path,
        main_ent_path,
        expo_plist_path,
        widget_info_path,
        widget_ent_path,
        share_info_path,
        share_ent_path,
        pbxproj_path,
    ]
    notification_dir = ios_dir / NOTIFICATION_TARGET
    if config.includes_notifications:
        required_files.extend(
            [notification_dir / "Info.plist", notification_dir / "NotificationService.swift"]
        )
    elif notification_dir.exists():
        errors.append("Unexpected notification service without a configured profile.")
    for required in required_files:
        if not required.is_file():
            errors.append(f"Missing expected generated file: {required.relative_to(ios_dir)}")

    if errors:
        return {
            "schemaVersion": IOS_TESTFLIGHT_SCHEMA_VERSION,
            "ok": False,
            "iosDir": str(ios_dir),
            "errors": errors,
            "checks": checks,
        }

    main_info = _load_plist(main_info_path)
    main_ent = _load_plist(main_ent_path)
    expo_plist = _load_plist(expo_plist_path)
    widget_info = _load_plist(widget_info_path)
    widget_ent = _load_plist(widget_ent_path)
    share_info = _load_plist(share_info_path)
    share_ent = _load_plist(share_ent_path)
    pbxproj_text = pbxproj_path.read_text(encoding="utf-8")

    # 1. Main app Info.plist
    display_name = main_info.get("CFBundleDisplayName")
    if display_name != config.display_name:
        errors.append(
            f"Main Info.plist CFBundleDisplayName={display_name!r}, expected {config.display_name!r}"
        )

    url_schemes: list[str] = []
    for entry in main_info.get("CFBundleURLTypes", []):
        if isinstance(entry, dict):
            schemes = entry.get("CFBundleURLSchemes", [])
            if isinstance(schemes, list):
                url_schemes.extend(str(s) for s in schemes)
    if config.url_scheme not in url_schemes:
        errors.append(f"Main Info.plist missing URL scheme {config.url_scheme!r}: {url_schemes}")
    upstream_schemes = [s for s in url_schemes if s.startswith("t3code")]
    if upstream_schemes:
        errors.append(f"Main Info.plist contains upstream URL schemes: {upstream_schemes}")

    if main_info.get("ITSAppUsesNonExemptEncryption") is not False:
        errors.append("Main Info.plist ITSAppUsesNonExemptEncryption must be False")
    if main_info.get("ExpoWidgetsAppGroupIdentifier") != config.app_group_id:
        errors.append(
            f"Main Info.plist ExpoWidgetsAppGroupIdentifier={main_info.get('ExpoWidgetsAppGroupIdentifier')!r}, expected {config.app_group_id!r}"
        )
    if main_info.get("ExpoShareIntoAppGroupId") != config.app_group_id:
        errors.append(
            f"Main Info.plist ExpoShareIntoAppGroupId={main_info.get('ExpoShareIntoAppGroupId')!r}, expected {config.app_group_id!r}"
        )

    checks["mainInfo"] = {
        "displayName": display_name,
        "urlSchemes": url_schemes,
        "appGroupWidget": main_info.get("ExpoWidgetsAppGroupIdentifier"),
        "appGroupShare": main_info.get("ExpoShareIntoAppGroupId"),
    }

    # 2. Main app entitlements
    if main_ent.get("aps-environment") != "production":
        errors.append(
            f"Main entitlements aps-environment={main_ent.get('aps-environment')!r}, expected 'production'"
        )
    main_groups = main_ent.get("com.apple.security.application-groups", [])
    if main_groups != [config.app_group_id]:
        errors.append(
            f"Main entitlements application-groups={main_groups!r}, expected {[config.app_group_id]!r}"
        )
    keychain_groups = main_ent.get("keychain-access-groups", [])
    if keychain_groups != [config.keychain_access_group]:
        errors.append(
            f"Main entitlements keychain-access-groups={keychain_groups!r}, expected {[config.keychain_access_group]!r}"
        )
    has_apple_sign_in = "com.apple.developer.applesignin" in main_ent
    if has_apple_sign_in != config.apple_sign_in:
        errors.append(
            f"Main entitlements com.apple.developer.applesignin present={has_apple_sign_in}, expected {config.apple_sign_in}"
        )
    actual_domains = main_ent.get("com.apple.developer.associated-domains")
    if config.associated_domains:
        if actual_domains != list(config.associated_domains):
            errors.append(
                f"Main entitlements associated-domains={actual_domains!r}, expected {list(config.associated_domains)!r}"
            )
    elif actual_domains is not None:
        errors.append(
            f"Main entitlements must omit com.apple.developer.associated-domains when unconfigured, got {actual_domains!r}"
        )

    checks["mainEntitlements"] = main_ent

    # 3. Expo.plist OTA isolation
    if expo_plist.get("EXUpdatesEnabled") is not False:
        errors.append(f"Expo.plist EXUpdatesEnabled={expo_plist.get('EXUpdatesEnabled')!r}, expected False")
    if "EXUpdatesURL" in expo_plist:
        errors.append(f"Expo.plist must not configure EXUpdatesURL: {expo_plist.get('EXUpdatesURL')!r}")
    checks["expoPlist"] = expo_plist

    # 4. Widget extension
    if widget_info.get("ExpoWidgetsAppGroupIdentifier") != config.app_group_id:
        errors.append(
            f"Widget Info.plist ExpoWidgetsAppGroupIdentifier={widget_info.get('ExpoWidgetsAppGroupIdentifier')!r}, expected {config.app_group_id!r}"
        )
    if widget_ent.get("com.apple.security.application-groups") != [config.app_group_id]:
        errors.append(
            f"Widget entitlements application-groups={widget_ent.get('com.apple.security.application-groups')!r}, expected {[config.app_group_id]!r}"
        )
    checks["widgetEntitlements"] = widget_ent

    # 5. Share extension
    if share_info.get("CFBundleDisplayName") != config.display_name:
        errors.append(
            f"Share extension CFBundleDisplayName={share_info.get('CFBundleDisplayName')!r}, expected {config.display_name!r}"
        )
    if share_info.get("AppGroupId") != config.app_group_id:
        errors.append(
            f"Share extension AppGroupId={share_info.get('AppGroupId')!r}, expected {config.app_group_id!r}"
        )
    if share_info.get("MainTargetUrlScheme") != config.url_scheme:
        errors.append(
            f"Share extension MainTargetUrlScheme={share_info.get('MainTargetUrlScheme')!r}, expected {config.url_scheme!r}"
        )
    if share_ent.get("com.apple.security.application-groups") != [config.app_group_id]:
        errors.append(
            f"Share extension entitlements application-groups={share_ent.get('com.apple.security.application-groups')!r}, expected {[config.app_group_id]!r}"
        )
    checks["shareEntitlements"] = share_ent

    # 6. Xcode project bundle IDs and upstream leak scan
    for req in config.target_requirements():
        expected_bundle_id = req.bundle_id
        token = f'PRODUCT_BUNDLE_IDENTIFIER = "{expected_bundle_id}";'
        bare_token = f"PRODUCT_BUNDLE_IDENTIFIER = {expected_bundle_id};"
        if token not in pbxproj_text and bare_token not in pbxproj_text:
            errors.append(
                f"project.pbxproj missing PRODUCT_BUNDLE_IDENTIFIER for {expected_bundle_id}"
            )

    for marker in UPSTREAM_FORBIDDEN_MARKERS:
        if marker in pbxproj_text:
            errors.append(f"project.pbxproj contains forbidden upstream marker: {marker}")

    if config.team_id is None and "DEVELOPMENT_TEAM =" in pbxproj_text:
        errors.append("project.pbxproj unexpectedly contains DEVELOPMENT_TEAM when team_id is unset")

    # 7. Bundle version consistency across all targets
    target_info_map = {
        ULTRA_IOS_SCHEME_NAME: main_info,
        "ExpoWidgetsTarget": widget_info,
        "expo-sharing-extension": share_info,
    }
    if config.includes_notifications:
        info = _load_plist(notification_dir / "Info.plist")
        target_info_map[NOTIFICATION_TARGET] = info
        if info.get("NSExtension") != {
            "NSExtensionPointIdentifier": "com.apple.usernotifications.service",
            "NSExtensionPrincipalClass": "$(PRODUCT_MODULE_NAME).NotificationService",
        }:
            errors.append("Invalid notification service entry point.")
        if "UltraNotifications.appex in Copy Files" not in pbxproj_text:
            errors.append("The notification service is not embedded in the Ultra app.")
    bundle_versions_summary: dict[str, dict[str, Any]] = {}
    literal_build_numbers: dict[str, str] = {}
    literal_short_versions: dict[str, str] = {}
    for target_name, info in target_info_map.items():
        cf_build = info.get("CFBundleVersion")
        cf_short = info.get("CFBundleShortVersionString")
        bundle_versions_summary[target_name] = {
            "CFBundleShortVersionString": cf_short,
            "CFBundleVersion": cf_build,
        }
        if config.build_number is not None and cf_build != config.build_number:
            errors.append(
                f"{target_name} Info.plist CFBundleVersion={cf_build!r}, expected {config.build_number!r}"
            )
        if config.version is not None and cf_short != config.version:
            errors.append(
                f"{target_name} Info.plist CFBundleShortVersionString={cf_short!r}, expected {config.version!r}"
            )
        if isinstance(cf_build, str) and cf_build and not _is_xcode_build_var(cf_build):
            literal_build_numbers[target_name] = cf_build
        if isinstance(cf_short, str) and cf_short and not _is_xcode_build_var(cf_short):
            literal_short_versions[target_name] = cf_short

    if len(set(literal_build_numbers.values())) > 1:
        errors.append(
            f"Mismatched literal CFBundleVersion across targets: {literal_build_numbers}"
        )
    if len(set(literal_short_versions.values())) > 1:
        errors.append(
            f"Mismatched literal CFBundleShortVersionString across targets: {literal_short_versions}"
        )
    checks["bundleVersions"] = bundle_versions_summary

    return {
        "schemaVersion": IOS_TESTFLIGHT_SCHEMA_VERSION,
        "ok": len(errors) == 0,
        "iosDir": str(ios_dir),
        "errors": errors,
        "checks": checks,
    }


def build_plan(
    repo_root: Path,
    config: UltraIosTestFlightConfig,
    output_dir: Path,
    *,
    no_install: bool = False,
    allow_provisioning_updates: bool = False,
) -> dict[str, Any]:
    config.validate()
    ios_dir = mobile_dir(repo_root) / "ios"
    archive_path = output_dir / f"{ULTRA_IOS_SCHEME_NAME}.xcarchive"
    archive_xcconfig_path = output_dir / ARCHIVE_XCCONFIG_NAME
    export_options_path = output_dir / "ExportOptions.plist"
    export_dir = output_dir / "ipa"
    opt_in_env = config.opt_in_env_overrides()
    effective_allow_updates = allow_provisioning_updates and config.signing_style == "automatic"

    export_options_preview: dict[str, Any] | None = None
    if config.team_id is not None:
        export_options_preview = config.build_export_options()

    return {
        "schemaVersion": IOS_TESTFLIGHT_SCHEMA_VERSION,
        "identity": {
            "ascAppId": config.asc_app_id,
            "displayName": config.display_name,
            "listingName": config.listing_name,
            "bundleId": config.bundle_id,
            "widgetBundleId": config.widget_bundle_id,
            "sharingBundleId": config.sharing_bundle_id,
            "notificationBundleId": config.notification_bundle_id if config.includes_notifications else None,
            "appGroupId": config.app_group_id,
            "urlScheme": config.url_scheme,
            "deploymentTarget": ULTRA_IOS_DEPLOYMENT_TARGET,
            "teamId": config.team_id,
            "version": config.version,
            "buildNumber": config.build_number,
        },
        "signing": {
            "style": config.signing_style,
            "certificate": config.signing_certificate if config.signing_style == "manual" else None,
            "targetProfiles": config.target_profiles(),
        },
        "isolation": {
            "otaUpdatesDisabled": True,
            "upstreamEasProjectOmitted": True,
            "upstreamAscAppIdAvoided": UPSTREAM_FORBIDDEN_ASC_APP_ID,
            "upstreamTeamIdAvoided": sorted(UPSTREAM_FORBIDDEN_TEAM_IDS),
            "associatedDomains": list(config.associated_domains),
            "appleSignInEnabled": config.apple_sign_in,
        },
        "targets": [req.to_dict() for req in config.target_requirements()],
        "commands": {
            "prebuild": {
                "cwd": str(mobile_dir(repo_root)),
                "argv": build_prebuild_command(no_install=no_install),
                "env": opt_in_env,
            },
            "podInstall": {
                "cwd": str(ios_dir),
                "argv": build_pod_install_command(),
                "env": opt_in_env,
            },
            "archive": {
                "cwd": str(mobile_dir(repo_root)),
                "argv": build_archive_command(
                    ios_dir,
                    archive_path,
                    config,
                    xcconfig_path=archive_xcconfig_path,
                    allow_provisioning_updates=effective_allow_updates,
                ),
                "env": opt_in_env,
            },
            "exportArchive": {
                "cwd": str(mobile_dir(repo_root)),
                "argv": build_export_archive_command(
                    archive_path,
                    export_options_path,
                    export_dir,
                    allow_provisioning_updates=effective_allow_updates,
                ),
            },
        },
        "artifacts": {
            "outputDir": str(output_dir),
            "archivePath": str(archive_path),
            "archiveXcconfig": str(archive_xcconfig_path),
            "exportOptionsPlist": str(export_options_path),
            "exportDir": str(export_dir),
        },
        "archiveXcconfigPreview": render_archive_xcconfig(config),
        "exportOptionsPreview": export_options_preview,
    }


def _add_common_config_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--bundle-id", default=ULTRA_IOS_BUNDLE_ID)
    parser.add_argument(
        "--team-id",
        default=os.environ.get("ULTRA_IOS_TEAM_ID") or os.environ.get("APPLE_TEAM_ID") or None,
        help="10-character Apple Team ID (never stored in public source).",
    )
    parser.add_argument("--version", default=os.environ.get("ULTRA_IOS_VERSION") or None)
    parser.add_argument(
        "--build-number", default=os.environ.get("ULTRA_IOS_BUILD_NUMBER") or None
    )
    parser.add_argument(
        "--associated-domain",
        action="append",
        default=[],
        help="Optional associated domain (repeatable, e.g. applinks:app.mipmap.ai).",
    )
    parser.add_argument(
        "--no-apple-sign-in",
        action="store_true",
        help="Disable Sign In with Apple entitlement.",
    )
    parser.add_argument(
        "--allow-unconfigured-mobile",
        action="store_true",
        help="Allow prebuild without T3 Connect public config (for offline verification only).",
    )
    parser.add_argument(
        "--signing-style",
        choices=("automatic", "manual"),
        default="automatic",
    )
    parser.add_argument("--signing-certificate", default="Apple Distribution")
    parser.add_argument(
        "--main-profile",
        default=os.environ.get("ULTRA_IOS_MAIN_PROFILE") or ULTRA_IOS_DEFAULT_MAIN_PROFILE,
    )
    parser.add_argument(
        "--widget-profile",
        default=os.environ.get("ULTRA_IOS_WIDGET_PROFILE") or ULTRA_IOS_DEFAULT_WIDGET_PROFILE,
    )
    parser.add_argument(
        "--sharing-profile",
        default=os.environ.get("ULTRA_IOS_SHARING_PROFILE") or ULTRA_IOS_DEFAULT_SHARING_PROFILE,
    )
    parser.add_argument(
        "--notification-profile",
        default=os.environ.get("ULTRA_IOS_NOTIFICATION_PROFILE"),
        help="Include the image attachment service using this distribution profile.",
    )
    parser.add_argument("--output-dir", type=Path, default=None)


def _config_from_args(args: argparse.Namespace) -> UltraIosTestFlightConfig:
    return UltraIosTestFlightConfig(
        bundle_id=args.bundle_id,
        team_id=args.team_id,
        version=args.version,
        build_number=args.build_number,
        associated_domains=tuple(args.associated_domain),
        apple_sign_in=not args.no_apple_sign_in,
        allow_unconfigured_mobile=args.allow_unconfigured_mobile,
        signing_style=args.signing_style,
        signing_certificate=args.signing_certificate,
        main_profile=args.main_profile,
        widget_profile=args.widget_profile,
        sharing_profile=args.sharing_profile,
        notification_profile=args.notification_profile,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Isolated opt-in Ultra iOS TestFlight prebuild, audit, and local Xcode archive/export helper."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_plan = sub.add_parser("plan", help="Print resolved config, capabilities, and local commands.")
    _add_common_config_args(p_plan)
    p_plan.add_argument("--no-install", action="store_true")
    p_plan.add_argument("--allow-provisioning-updates", action="store_true")

    p_prebuild = sub.add_parser("prebuild", help="Run isolated Expo iOS prebuild and audit output.")
    _add_common_config_args(p_prebuild)
    p_prebuild.add_argument(
        "--no-install",
        action="store_true",
        help="Pass --no-install to expo prebuild (skip pod install).",
    )

    p_pod_install = sub.add_parser(
        "pod-install",
        help="Run CocoaPods pod install with the isolated opt-in Ultra iOS TestFlight environment.",
    )
    _add_common_config_args(p_pod_install)
    p_pod_install.add_argument("--ios-dir", type=Path, default=None)

    p_audit = sub.add_parser("audit", help="Audit an existing apps/mobile/ios directory.")
    _add_common_config_args(p_audit)
    p_audit.add_argument("--ios-dir", type=Path, default=None)

    p_export_opts = sub.add_parser("export-options", help="Write ExportOptions.plist.")
    _add_common_config_args(p_export_opts)
    p_export_opts.add_argument("--out", type=Path, required=True)

    p_archive = sub.add_parser(
        "archive",
        help="Run local xcodebuild archive and -exportArchive (use --dry-run to print commands only).",
    )
    _add_common_config_args(p_archive)
    p_archive.add_argument("--allow-provisioning-updates", action="store_true")
    p_archive.add_argument("--dry-run", action="store_true")

    args = parser.parse_args(argv)
    repo_root = repo_root_from_script()
    output_dir = args.output_dir or default_output_dir(repo_root)

    try:
        config = _config_from_args(args)
        config.validate()
    except IosTestFlightError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.command == "plan":
        plan = build_plan(
            repo_root,
            config,
            output_dir,
            no_install=args.no_install,
            allow_provisioning_updates=args.allow_provisioning_updates,
        )
        print(json.dumps(plan, indent=2))
        return 0

    if args.command == "prebuild":
        ios_dir = mobile_dir(repo_root) / "ios"
        env = config.prebuild_env()
        cmd = build_prebuild_command(no_install=args.no_install)
        subprocess.run(cmd, cwd=mobile_dir(repo_root), env=env, check=True)
        try:
            sync_ios_bundle_versions(ios_dir, config)
        except IosTestFlightError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        report = audit_generated_ios_project(ios_dir, config)
        print(json.dumps(report, indent=2))
        return 0 if report["ok"] else 1

    if args.command == "pod-install":
        ios_dir = args.ios_dir or (mobile_dir(repo_root) / "ios")
        if not (ios_dir / "Podfile").is_file():
            print(
                f"error: {ios_dir / 'Podfile'} not found. Run prebuild first.",
                file=sys.stderr,
            )
            return 2
        env = config.pod_install_env()
        subprocess.run(build_pod_install_command(), cwd=ios_dir, env=env, check=True)
        return 0

    if args.command == "audit":
        ios_dir = args.ios_dir or (mobile_dir(repo_root) / "ios")
        report = audit_generated_ios_project(ios_dir, config)
        print(json.dumps(report, indent=2))
        return 0 if report["ok"] else 1

    if args.command == "export-options":
        try:
            written = write_export_options_plist(config, args.out)
        except IosTestFlightError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        print(str(written))
        return 0

    if args.command == "archive":
        ios_dir = mobile_dir(repo_root) / "ios"
        archive_path = output_dir / f"{ULTRA_IOS_SCHEME_NAME}.xcarchive"
        archive_xcconfig_path = output_dir / ARCHIVE_XCCONFIG_NAME
        export_options_path = output_dir / "ExportOptions.plist"
        export_dir = output_dir / "ipa"
        effective_allow_updates = (
            args.allow_provisioning_updates and config.signing_style == "automatic"
        )
        archive_cmd = build_archive_command(
            ios_dir,
            archive_path,
            config,
            xcconfig_path=archive_xcconfig_path,
            allow_provisioning_updates=effective_allow_updates,
        )
        export_cmd = build_export_archive_command(
            archive_path,
            export_options_path,
            export_dir,
            allow_provisioning_updates=effective_allow_updates,
        )
        if args.dry_run:
            print(
                json.dumps(
                    {
                        "dryRun": True,
                        "archiveXcconfigPath": str(archive_xcconfig_path),
                        "archiveXcconfig": render_archive_xcconfig(config),
                        "archiveCommand": archive_cmd,
                        "exportCommand": export_cmd,
                        "exportOptions": config.build_export_options()
                        if config.team_id is not None
                        else None,
                        "env": config.opt_in_env_overrides(),
                    },
                    indent=2,
                )
            )
            return 0
        if not (ios_dir / ULTRA_IOS_WORKSPACE_NAME).exists():
            print(
                f"error: {ios_dir / ULTRA_IOS_WORKSPACE_NAME} not found. Run prebuild and pod install first.",
                file=sys.stderr,
            )
            return 2
        try:
            sync_ios_bundle_versions(ios_dir, config)
            write_archive_xcconfig(config, archive_xcconfig_path)
            write_export_options_plist(config, export_options_path)
        except IosTestFlightError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        if archive_path.exists():
            shutil.rmtree(archive_path)
        env = config.prebuild_env()
        subprocess.run(archive_cmd, cwd=mobile_dir(repo_root), env=env, check=True)
        subprocess.run(export_cmd, cwd=mobile_dir(repo_root), env=env, check=True)
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
