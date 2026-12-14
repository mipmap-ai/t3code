#!/usr/bin/env python3
from __future__ import annotations

import argparse
import datetime
import json
import os
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any

if __package__:
    from .entitlements import (
        DEFAULT_MAS_BUNDLE_ID,
        DEFAULT_MAS_PRODUCT_NAME,
        EntitlementsError,
        EntitlementsFiles,
        MasEntitlementsConfig,
        ProvisioningProfileSummary,
        build_inherit_entitlements,
        build_login_helper_entitlements,
        build_main_entitlements,
        inspect_provisioning_profile,
        validate_bundle_id,
        validate_inherit_entitlements,
        validate_main_entitlements,
        validate_provisioning_profile_for_mas,
        validate_team_id,
        write_entitlements_set,
    )
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from entitlements import (  # type: ignore[no-redef]
        DEFAULT_MAS_BUNDLE_ID,
        DEFAULT_MAS_PRODUCT_NAME,
        EntitlementsError,
        EntitlementsFiles,
        MasEntitlementsConfig,
        ProvisioningProfileSummary,
        build_inherit_entitlements,
        build_login_helper_entitlements,
        build_main_entitlements,
        inspect_provisioning_profile,
        validate_bundle_id,
        validate_inherit_entitlements,
        validate_main_entitlements,
        validate_provisioning_profile_for_mas,
        validate_team_id,
        write_entitlements_set,
    )


PACKAGING_SCHEMA_VERSION = "mipmap-testflight-mas-packaging/v1"
DEFAULT_MAS_CATEGORY = "public.app-category.developer-tools"
DEFAULT_MINIMUM_SYSTEM_VERSION = "13.0"
DEFAULT_MAC_ARCH = "arm64"
ALLOWED_MAC_ARCHES = frozenset({"arm64", "x64", "universal"})

SHORT_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
BUILD_NUMBER_RE = re.compile(r"^[0-9]+(\.[0-9]+){0,2}$")
SAFE_SLUG_RE = re.compile(r"[^a-z0-9-]+")
CLIENT_ASSET_REF_RE = re.compile(r"""\b(?:src|href)=["']([^"']+)["']""")

DESKTOP_MAIN_ENTRY = "apps/desktop/dist-electron/boot.cjs"
SERVER_BIN_ENTRY = "apps/server/dist/bin.mjs"
SERVER_CLIENT_INDEX_ENTRY = "apps/server/dist/client/index.html"

DEFAULT_ELECTRON_LANGUAGES: tuple[str, ...] = ("en-US",)
DEFAULT_ASAR_UNPACK: tuple[str, ...] = (
    "**/node_modules/@transcribe-cpp/**/*.{dylib,so,so.*}",
    "apps/server/dist/client/assets/*.{otf,ttf,woff,woff2,glb}",
)
DEFAULT_MAC_FILE_EXCLUSIONS: tuple[str, ...] = (
    "!**/node_modules/@cursor/sdk-*/**/*",
    "!apps/desktop/prod-resources/cursor-sdk",
    "!apps/desktop/prod-resources/cursor-sdk/**/*",
    "!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
    "!**/*.map",
    "!**/*.d.cts",
    "!apps/desktop/resources/browser-secret",
    "!apps/desktop/resources/browser-secret/**/*",
    "!apps/desktop/prod-resources/browser-secret",
    "!apps/desktop/prod-resources/browser-secret/**/*",
    "!apps/desktop/prod-resources/apple-speech",
    "!apps/desktop/prod-resources/apple-speech/**/*",
    "!apps/desktop/prod-resources/audio-tap",
    "!apps/desktop/prod-resources/audio-tap/**/*",
    "!apps/desktop/prod-resources/resource-monitor",
    "!apps/desktop/prod-resources/resource-monitor/**/*",
    "!apps/desktop/prod-resources/windows-server",
    "!apps/desktop/prod-resources/windows-server/**/*",
    "!apps/desktop/prod-resources/wsl-runtime.tar.gz",
    "!apps/desktop/prod-resources/wsl-runtime.tar.gz.sha256",
    "!apps/desktop/gnome-extension",
    "!apps/desktop/gnome-extension/**/*",
    "!**/node_modules/node-pty/prebuilds/win32-*/**/*",
    "!**/node_modules/node-pty/third_party/conpty/**/*",
    "!pnpm-workspace.yaml",
    "!patches",
    "!patches/**/*",
)
REQUIRED_NATIVE_HELPER_RELPATHS: tuple[str, ...] = (
    "resource-monitor/t3-resource-monitor",
    "apple-speech/t3-apple-speech",
    "audio-tap/t3-audio-tap",
)

FORBIDDEN_UPDATER_FILES: tuple[str, ...] = (
    "Contents/Resources/app-update.yml",
    "Contents/Resources/dev-app-update.yml",
)

FORBIDDEN_PLIST_KEYS: tuple[str, ...] = (
    "SUFeedURL",
    "SUPublicEDKey",
    "SUPublicDSAKeyFile",
)

FORBIDDEN_BRAND_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bt3\s*code\b", re.IGNORECASE),
    re.compile(r"\bt3\s*tools\b", re.IGNORECASE),
    re.compile(r"\bcom\.t3tools\b", re.IGNORECASE),
)

SECRET_ENV_PREFIXES: tuple[str, ...] = (
    "CSC_",
    "APPLE_",
    "NOTARIZE_",
    "AWS_",
    "AZURE_",
    "OPENAI_",
    "ANTHROPIC_",
    "SSH_",
    "T3CODE_CLERK_",
)

SECRET_ENV_KEYS: frozenset[str] = frozenset(
    {
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "NPM_TOKEN",
        "NODE_AUTH_TOKEN",
        "T3CODE_DESKTOP_SIGNED",
        "T3CODE_DESKTOP_MOCK_UPDATES",
        "T3CODE_PATCH_UPDATE_FEED",
    }
)

SANDBOX_HARD_CONSTRAINTS: tuple[dict[str, str], ...] = (
    {
        "id": "mas-electron-runtime",
        "severity": "blocking",
        "summary": "Must package with Electron's MAS runtime (no Squirrel.framework / private darwin APIs); never repurpose local unsigned darwin dir/dmg builds.",
    },
    {
        "id": "app-sandbox-filesystem-container",
        "severity": "runtime-behavior",
        "summary": "App Sandbox redirects HOME into ~/Library/Containers/<bundle-id>/Data; unprompted access to ~/.t3, ~/Code, ~/.ssh, or /opt/homebrew requires security-scoped bookmarks or a remote/companion server.",
    },
    {
        "id": "child-process-inherit-sandbox",
        "severity": "blocking",
        "summary": "All Electron helpers, ELECTRON_RUN_AS_NODE backend workers, and native helpers (t3-apple-speech, t3-audio-tap, t3-resource-monitor) must be signed with com.apple.security.app-sandbox + com.apple.security.inherit only.",
    },
    {
        "id": "external-cli-spawning",
        "severity": "runtime-behavior",
        "summary": "Spawning arbitrary external CLIs (claude, codex, git, ssh, tailscale, login shells) inside App Sandbox inherits sandbox restrictions and fails on unsigned/outside-container paths unless mediated outside the sandbox.",
    },
    {
        "id": "app-group-mach-ipc",
        "severity": "blocking",
        "summary": "Signed MAS Electron requires com.apple.security.application-groups (<TEAM_ID>.<BUNDLE_ID>) and Info.plist ElectronTeamID=<TEAM_ID> for Chromium Mach IPC.",
    },
    {
        "id": "no-self-updater",
        "severity": "blocking",
        "summary": "Mac App Store and TestFlight forbid self-updating (Squirrel.Mac / electron-updater); publish must be null and app-update.yml must be absent.",
    },
    {
        "id": "no-hardened-runtime-cs-exceptions",
        "severity": "blocking",
        "summary": "MAS uses App Sandbox (hardenedRuntime=false) and rejects com.apple.security.cs.disable-library-validation and temporary-exception entitlements.",
    },
)


class PackagingMode(StrEnum):
    UNSIGNED_SANITY = "unsigned-sanity"
    SIGNED_TESTFLIGHT = "signed-testflight"
    SIGNED_DEV = "signed-dev"


class MasArtifactClass(StrEnum):
    MAS_UNSIGNED_SANITY = "mas-unsigned-sanity"
    MAS_SIGNED_TESTFLIGHT = "mas-signed-testflight"
    MAS_SIGNED_DEV = "mas-signed-dev"


class PackagingError(RuntimeError):
    """Raised when MAS TestFlight packaging configuration, policy, or execution fails."""


@dataclass(frozen=True)
class SigningOptions:
    team_id: str | None = None
    provisioning_profile: Path | None = None
    app_signing_identity: str | None = None
    installer_signing_identity: str | None = None
    keychain_path: Path | None = None
    csc_link_env: str | None = None
    csc_key_password_env: str | None = None

    def to_redacted_dict(self) -> dict[str, Any]:
        return {
            "teamId": self.team_id,
            "provisioningProfile": str(self.provisioning_profile) if self.provisioning_profile else None,
            "appSigningIdentity": self.app_signing_identity,
            "installerSigningIdentity": self.installer_signing_identity,
            "keychainPath": str(self.keychain_path) if self.keychain_path else None,
            "cscLinkEnv": self.csc_link_env,
            "cscKeyPasswordEnv": self.csc_key_password_env,
        }


@dataclass(frozen=True)
class MasPackagingConfig:
    repo_root: Path
    output_dir: Path
    short_version: str
    build_number: str
    bundle_id: str = DEFAULT_MAS_BUNDLE_ID
    product_name: str = DEFAULT_MAS_PRODUCT_NAME
    arch: str = DEFAULT_MAC_ARCH
    mode: PackagingMode = PackagingMode.UNSIGNED_SANITY
    category: str = DEFAULT_MAS_CATEGORY
    minimum_system_version: str = DEFAULT_MINIMUM_SYSTEM_VERSION
    uses_non_exempt_encryption: bool = False
    electron_version: str | None = None
    cache_dir: Path | None = None
    include_server: bool = True
    include_native_helpers: bool = True
    signing: SigningOptions = field(default_factory=SigningOptions)
    entitlements: MasEntitlementsConfig = field(default_factory=MasEntitlementsConfig)

    @property
    def artifact_class(self) -> MasArtifactClass:
        if self.mode == PackagingMode.SIGNED_TESTFLIGHT:
            return MasArtifactClass.MAS_SIGNED_TESTFLIGHT
        if self.mode == PackagingMode.SIGNED_DEV:
            return MasArtifactClass.MAS_SIGNED_DEV
        return MasArtifactClass.MAS_UNSIGNED_SANITY

    @property
    def is_signed(self) -> bool:
        return self.mode in (PackagingMode.SIGNED_TESTFLIGHT, PackagingMode.SIGNED_DEV)

    @property
    def mas_target(self) -> str:
        return "mas-dev" if self.mode == PackagingMode.SIGNED_DEV else "mas"

    @property
    def mas_type(self) -> str:
        return "development" if self.mode == PackagingMode.SIGNED_DEV else "distribution"


@dataclass(frozen=True)
class ProductionStagingMetadata:
    stage_dependencies: dict[str, str]
    stage_patched_dependencies: dict[str, str]
    stage_workspace_yaml: str
    package_manager: str | None
    package_manager_user_agent: str | None
    file_exclusions: tuple[str, ...]
    electron_languages: tuple[str, ...]
    stage_install_args: tuple[str, ...]
    resource_monitor_rust_targets: tuple[str, ...]
    resource_monitor_executable_name: str
    reused_production_bridge: bool = True


@dataclass(frozen=True)
class BundleVerificationResult:
    app_path: Path
    pkg_path: Path | None
    passed: bool
    mas_runtime_verified: bool
    bundle_id: str | None
    product_name: str | None
    short_version: str | None
    build_number: str | None
    electron_team_id: str | None
    embedded_profile_present: bool
    errors: tuple[str, ...]
    runtime_complete: bool = False
    server_bundle_present: bool = False
    web_assets_verified: bool = False
    web_asset_count: int = 0
    server_dependencies_present: bool = False
    server_self_contained_verified: bool | None = None
    native_helpers_present: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "appPath": str(self.app_path),
            "pkgPath": str(self.pkg_path) if self.pkg_path else None,
            "passed": self.passed,
            "masRuntimeVerified": self.mas_runtime_verified,
            "bundleId": self.bundle_id,
            "productName": self.product_name,
            "shortVersion": self.short_version,
            "buildNumber": self.build_number,
            "electronTeamId": self.electron_team_id,
            "embeddedProfilePresent": self.embedded_profile_present,
            "runtimeComplete": self.runtime_complete,
            "serverBundlePresent": self.server_bundle_present,
            "webAssetsVerified": self.web_assets_verified,
            "webAssetCount": self.web_asset_count,
            "serverDependenciesPresent": self.server_dependencies_present,
            "serverSelfContainedVerified": self.server_self_contained_verified,
            "nativeHelpersPresent": list(self.native_helpers_present),
            "errors": list(self.errors),
        }


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def infer_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def read_electron_version(repo_root: Path) -> str:
    candidates = (
        repo_root / "apps" / "desktop" / "node_modules" / "electron" / "package.json",
        repo_root / "apps" / "desktop" / "package.json",
    )
    for candidate in candidates:
        if not candidate.is_file():
            continue
        data = json.loads(candidate.read_text(encoding="utf-8"))
        if candidate.parent.name == "electron" and isinstance(data.get("version"), str):
            return data["version"].strip()
        deps = data.get("dependencies")
        if isinstance(deps, dict) and isinstance(deps.get("electron"), str):
            ver = deps["electron"].strip().lstrip("^~")
            if ver:
                return ver
    raise PackagingError(
        f"unable to determine Electron version from {repo_root / 'apps' / 'desktop'}"
    )


def resolve_electron_builder_cli(repo_root: Path) -> Path:
    direct = repo_root / "apps" / "desktop" / "node_modules" / "electron-builder" / "cli.js"
    if direct.is_file():
        return direct
    bin_path = repo_root / "apps" / "desktop" / "node_modules" / ".bin" / "electron-builder"
    if bin_path.exists():
        return bin_path
    raise PackagingError(
        f"electron-builder CLI not found under {repo_root / 'apps' / 'desktop' / 'node_modules'}"
    )


def _assert_not_repurposing_unsigned_binary(path: Path) -> None:
    resolved = path.resolve(strict=False)
    if resolved.suffix == ".app" or any(parent.suffix == ".app" for parent in resolved.parents):
        raise PackagingError(
            f"refusing path inside an existing .app bundle ({resolved}): "
            "never repurpose a local unsigned binary as a MAS TestFlight release"
        )


def validate_packaging_config(
    config: MasPackagingConfig,
    *,
    now: datetime.datetime | None = None,
) -> tuple[dict[str, Any], ProvisioningProfileSummary | None]:
    bundle_id = validate_bundle_id(config.bundle_id)
    product_name = config.product_name.strip()
    if not product_name:
        raise PackagingError("product_name must be non-empty")
    for pattern in FORBIDDEN_BRAND_PATTERNS:
        if pattern.search(product_name) or pattern.search(bundle_id):
            raise PackagingError(
                f"forbidden legacy brand identifier in product_name={product_name!r} or bundle_id={bundle_id!r}"
            )

    if config.arch not in ALLOWED_MAC_ARCHES:
        raise PackagingError(
            f"unsupported macOS arch {config.arch!r}; expected one of {sorted(ALLOWED_MAC_ARCHES)}"
        )

    if not SHORT_VERSION_RE.match(config.short_version):
        raise PackagingError(
            f"MAS CFBundleShortVersionString {config.short_version!r} must be numeric major.minor.patch (e.g. 0.1.16)"
        )

    if not BUILD_NUMBER_RE.match(config.build_number):
        raise PackagingError(
            f"MAS CFBundleVersion {config.build_number!r} must be 1 to 3 dot-separated integers (e.g. 1 or 20261213.1)"
        )

    _assert_not_repurposing_unsigned_binary(config.output_dir)

    repo_root = config.repo_root.resolve(strict=False)
    out_dir = config.output_dir.resolve(strict=False)
    if out_dir == repo_root or repo_root in out_dir.parents:
        raise PackagingError(
            f"output_dir ({out_dir}) must be isolated outside repo_root ({repo_root}) "
            "so active repo sources are never modified"
        )

    team_id = validate_team_id(config.signing.team_id or config.entitlements.team_id)

    ent_config = MasEntitlementsConfig(
        bundle_id=bundle_id,
        team_id=team_id,
        app_groups=config.entitlements.app_groups,
        network_client=config.entitlements.network_client,
        network_server=config.entitlements.network_server,
        user_selected_files_rw=config.entitlements.user_selected_files_rw,
        app_scoped_bookmarks=config.entitlements.app_scoped_bookmarks,
        audio_input=config.entitlements.audio_input,
        camera=config.entitlements.camera,
        keychain_access_groups=config.entitlements.keychain_access_groups,
        associated_domains=config.entitlements.associated_domains,
        extra_entitlements=config.entitlements.extra_entitlements,
    )
    main_entitlements = build_main_entitlements(ent_config)
    ent_errors = validate_main_entitlements(
        main_entitlements,
        require_app_groups=config.is_signed,
    )
    if ent_errors:
        raise EntitlementsError("; ".join(ent_errors))

    inherit_errors = validate_inherit_entitlements(build_inherit_entitlements())
    if inherit_errors:
        raise EntitlementsError("; ".join(inherit_errors))

    profile_summary: ProvisioningProfileSummary | None = None
    if config.signing.provisioning_profile is not None:
        profile_summary = inspect_provisioning_profile(
            config.signing.provisioning_profile,
            now=now,
        )
        if team_id is not None:
            prof_errors = validate_provisioning_profile_for_mas(
                profile_summary,
                bundle_id=bundle_id,
                team_id=team_id,
                main_entitlements=main_entitlements,
                require_distribution_explicit_app_id=(config.mode == PackagingMode.SIGNED_TESTFLIGHT),
            )
            if prof_errors:
                raise PackagingError(
                    "provisioning profile validation failed: " + "; ".join(prof_errors)
                )

    if config.is_signed:
        if not config.include_server:
            raise PackagingError(
                f"{config.mode.value} requires complete server staging; "
                "--skip-server is forbidden in signed mode"
            )
        if not config.include_native_helpers:
            raise PackagingError(
                f"{config.mode.value} requires native helpers; "
                "--skip-native-helpers is forbidden in signed mode"
            )
        if team_id is None:
            raise PackagingError(
                f"--team-id is required for {config.mode.value} builds"
            )
        if config.signing.provisioning_profile is None:
            raise PackagingError(
                f"--provisioning-profile is required for {config.mode.value} builds"
            )
        has_signing_source = bool(
            config.signing.app_signing_identity
            or config.signing.csc_link_env
            or config.signing.keychain_path
        )
        if not has_signing_source:
            raise PackagingError(
                f"{config.mode.value} requires at least one signing reference: "
                "--app-signing-identity, --csc-link-env, or --keychain"
            )
        if config.signing.keychain_path is not None and not config.signing.keychain_path.is_file():
            raise PackagingError(
                f"keychain file not found: {config.signing.keychain_path}"
            )
    else:
        if config.signing.app_signing_identity or config.signing.installer_signing_identity:
            raise PackagingError(
                "signing identities must not be provided in unsigned-sanity mode"
            )

    return main_entitlements, profile_summary


def _default_mac_file_exclusions(arch: str) -> list[str]:
    exclusions = list(DEFAULT_MAC_FILE_EXCLUSIONS)
    if arch in ("arm64", "x64"):
        unused_arch = "x64" if arch == "arm64" else "arm64"
        exclusions.append(f"!**/node_modules/**/prebuilds/darwin-{unused_arch}/**/*")
    return exclusions


def build_electron_builder_mas_config(
    config: MasPackagingConfig,
    *,
    electron_version: str,
    entitlements_files: EntitlementsFiles,
    resources_dir: Path,
    dist_dir: Path,
    staged_extra_resources: list[dict[str, str]],
    staging_meta: ProductionStagingMetadata | None = None,
) -> dict[str, Any]:
    team_id = validate_team_id(config.signing.team_id or config.entitlements.team_id)
    product_name = config.product_name.strip()

    extend_info: dict[str, Any] = {
        "CFBundleShortVersionString": config.short_version,
        "CFBundleVersion": config.build_number,
        "LSApplicationCategoryType": config.category,
        "ITSAppUsesNonExemptEncryption": config.uses_non_exempt_encryption,
        "NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac": True,
        "NSLocalNetworkUsageDescription": (
            f"{product_name} connects to local and remote development services on your network."
        ),
        "NSMicrophoneUsageDescription": (
            f"{product_name} uses the microphone for dictation when requested."
        ),
        "NSSpeechRecognitionUsageDescription": (
            f"{product_name} transcribes your dictation on this Mac when Apple Speech is enabled."
        ),
    }
    if config.entitlements.camera:
        extend_info["NSCameraUsageDescription"] = (
            f"{product_name} uses the camera when requested."
        )
    if team_id is not None:
        extend_info["ElectronTeamID"] = team_id

    mas_section: dict[str, Any] = {
        "type": config.mas_type,
        "hardenedRuntime": False,
        "entitlements": str(entitlements_files.main_plist),
        "entitlementsInherit": str(entitlements_files.inherit_plist),
        "entitlementsLoginHelper": str(entitlements_files.login_helper_plist),
        "minimumSystemVersion": config.minimum_system_version,
        "artifactName": "${productName}-${version}-${arch}.${ext}",
    }
    if config.signing.provisioning_profile is not None:
        mas_section["provisioningProfile"] = str(config.signing.provisioning_profile.resolve())

    if config.is_signed:
        if config.signing.app_signing_identity:
            mas_section["identity"] = config.signing.app_signing_identity
    else:
        mas_section["identity"] = None

    mac_section: dict[str, Any] = {
        "target": [config.mas_target],
        "category": config.category,
        "icon": "icon.icns",
        "hardenedRuntime": False,
        "minimumSystemVersion": config.minimum_system_version,
        "extendInfo": extend_info,
    }
    if not config.is_signed:
        mac_section["identity"] = None
    elif config.signing.app_signing_identity:
        mac_section["identity"] = config.signing.app_signing_identity

    if staging_meta is not None:
        files_globs = list(
            dict.fromkeys(
                [
                    *staging_meta.file_exclusions,
                    "!apps/desktop/prod-resources/resource-monitor",
                    "!apps/desktop/prod-resources/resource-monitor/**/*",
                    "!pnpm-workspace.yaml",
                    "!patches",
                    "!patches/**/*",
                ]
            )
        )
        electron_languages = list(staging_meta.electron_languages)
    else:
        files_globs = _default_mac_file_exclusions(config.arch)
        electron_languages = list(DEFAULT_ELECTRON_LANGUAGES)

    builder_config: dict[str, Any] = {
        "appId": config.bundle_id,
        "productName": product_name,
        "buildVersion": config.build_number,
        "electronVersion": electron_version,
        "electronLanguages": electron_languages,
        "publish": None,
        "npmRebuild": False,
        "nodeGypRebuild": False,
        "buildDependenciesFromSource": False,
        "forceCodeSigning": config.is_signed,
        "asar": True,
        "asarUnpack": list(DEFAULT_ASAR_UNPACK),
        "directories": {
            "buildResources": str(resources_dir),
            "output": str(dist_dir),
        },
        "files": files_globs,
        "extraResources": staged_extra_resources,
        "electronFuses": {
            "enableNodeCliInspectArguments": False,
            "resetAdHocDarwinSignature": not config.is_signed,
        },
        "mac": mac_section,
        "mas": mas_section,
    }
    return builder_config


def build_packaging_env(
    config: MasPackagingConfig,
    *,
    base_env: dict[str, str] | None = None,
    package_manager_user_agent: str | None = None,
) -> dict[str, str]:
    source = dict(os.environ if base_env is None else base_env)
    env: dict[str, str] = {}

    allowed_pass_through: set[str] = set()
    if config.is_signed:
        if config.signing.csc_link_env:
            allowed_pass_through.add(config.signing.csc_link_env)
        if config.signing.csc_key_password_env:
            allowed_pass_through.add(config.signing.csc_key_password_env)

    for key, value in source.items():
        if value == "":
            continue
        if key in allowed_pass_through:
            continue
        if key in SECRET_ENV_KEYS or any(key.startswith(p) for p in SECRET_ENV_PREFIXES):
            continue
        env[key] = value

    if package_manager_user_agent:
        env["npm_config_user_agent"] = package_manager_user_agent

    if config.is_signed:
        if config.signing.csc_link_env:
            val = source.get(config.signing.csc_link_env)
            if not val:
                raise PackagingError(
                    f"configured --csc-link-env variable {config.signing.csc_link_env!r} is unset or empty"
                )
            env["CSC_LINK"] = val
        if config.signing.csc_key_password_env:
            val = source.get(config.signing.csc_key_password_env)
            if not val:
                raise PackagingError(
                    f"configured --csc-key-password-env variable {config.signing.csc_key_password_env!r} is unset or empty"
                )
            env["CSC_KEY_PASSWORD"] = val
        if config.signing.keychain_path is not None:
            env["CSC_KEYCHAIN"] = str(config.signing.keychain_path.resolve())
    else:
        env["CSC_IDENTITY_AUTO_DISCOVERY"] = "false"

    if config.cache_dir is not None:
        cache_root = config.cache_dir.resolve()
        for env_key, subdir in (
            ("XDG_CACHE_HOME", "xdg-cache"),
            ("ELECTRON_CACHE", "electron-cache"),
            ("ELECTRON_BUILDER_CACHE", "electron-builder-cache"),
            ("electron_config_cache", "electron-cache"),
        ):
            target = cache_root / subdir
            target.mkdir(parents=True, exist_ok=True)
            env[env_key] = str(target)

    return env


def _generate_icns_from_png(png_path: Path, icns_path: Path) -> None:
    if not png_path.is_file():
        raise PackagingError(f"source macOS icon PNG not found: {png_path}")
    icns_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ultra-mas-icon-") as tmp:
        iconset_dir = Path(tmp) / "icon.iconset"
        iconset_dir.mkdir(parents=True, exist_ok=True)
        sizes = (
            ("icon_16x16.png", 16),
            ("icon_16x16@2x.png", 32),
            ("icon_32x32.png", 32),
            ("icon_32x32@2x.png", 64),
            ("icon_128x128.png", 128),
            ("icon_128x128@2x.png", 256),
            ("icon_256x256.png", 256),
            ("icon_256x256@2x.png", 512),
            ("icon_512x512.png", 512),
            ("icon_512x512@2x.png", 1024),
        )
        for filename, px in sizes:
            out_png = iconset_dir / filename
            subprocess.run(
                ["sips", "-z", str(px), str(px), str(png_path), "--out", str(out_png)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset_dir), "-o", str(icns_path)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )


def _extract_local_client_asset_refs(index_html: str) -> list[str]:
    refs: list[str] = []
    seen: set[str] = set()
    for match in CLIENT_ASSET_REF_RE.finditer(index_html):
        raw = match.group(1)
        normalized = raw.split("#", 1)[0].split("?", 1)[0].strip()
        if not normalized:
            continue
        if normalized.startswith(("http://", "https://", "data:", "mailto:")):
            continue
        if not Path(normalized).suffix:
            continue
        rel = normalized.lstrip("/")
        if rel and rel not in seen:
            seen.add(rel)
            refs.append(rel)
    return refs


def validate_bundled_client_assets(client_dir: Path) -> list[str]:
    """Validate that server-bundled web client index.html and every referenced local asset exist."""
    index_path = client_dir / "index.html"
    if not index_path.is_file():
        raise PackagingError(
            f"bundled web client entry not found at {index_path}; "
            "build desktop/server/web bundles first"
        )
    index_html = index_path.read_text(encoding="utf-8")
    refs = _extract_local_client_asset_refs(index_html)
    if not refs:
        raise PackagingError(
            f"bundled web client {index_path} references no local static assets; "
            "refusing incomplete web client staging"
        )
    missing = [rel for rel in refs if not (client_dir / rel).is_file()]
    if missing:
        preview = ", ".join(missing[:8])
        suffix = f" (+{len(missing) - 8} more)" if len(missing) > 8 else ""
        raise PackagingError(
            f"bundled web client references missing files in {index_path}: {preview}{suffix}"
        )
    return refs


def _production_staging_bridge_available(repo_root: Path) -> bool:
    return (
        (repo_root / "scripts" / "build-desktop-artifact.ts").is_file()
        and (repo_root / "scripts" / "lib" / "resolve-catalog.ts").is_file()
        and (repo_root / "apps" / "server" / "package.json").is_file()
        and (repo_root / "apps" / "desktop" / "package.json").is_file()
        and (repo_root / "pnpm-workspace.yaml").is_file()
    )


def _resolve_production_staging_metadata(
    repo_root: Path,
    arch: str,
) -> ProductionStagingMetadata:
    """Reuse normal production staging resolution from scripts/build-desktop-artifact.ts."""
    if not _production_staging_bridge_available(repo_root):
        raise PackagingError(
            f"production staging bridge (scripts/build-desktop-artifact.ts) not found under {repo_root}"
        )

    bridge_js = r"""
import * as bda from "./build-desktop-artifact.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeServices from "@effect/platform-node/NodeServices";
import rootPkg from "../package.json" with { type: "json" };
import desktopPkg from "../apps/desktop/package.json" with { type: "json" };
import serverPkg from "../apps/server/package.json" with { type: "json" };

const arch = process.argv[1];
const prog = Effect.gen(function* () {
  const ws = yield* bda.readWorkspaceConfig();
  const catalog = ws.catalog ?? {};
  const resolvedOverrides = resolveCatalogDependencies(ws.overrides ?? {}, catalog, "apps/desktop");
  const resolvedServerDeps = resolveCatalogDependencies(serverPkg.dependencies ?? {}, catalog, "apps/server");
  const resolvedDesktopDeps = bda.resolveDesktopRuntimeDependencies(desktopPkg.dependencies, catalog);
  const stageDeps = bda.resolveMergedStageDependencies({
    platform: "mac",
    serverDependencies: resolvedServerDeps,
    desktopDependencies: resolvedDesktopDeps,
    arch,
    fffNodeVersion: serverPkg.dependencies["@ff-labs/fff-node"],
  });
  const stagePatches = bda.createStagePatchedDependencies(ws.patchedDependencies ?? {}, stageDeps);
  const stageWs = bda.createStageWorkspaceConfig({
    platform: "mac",
    arch,
    allowBuilds: ws.allowBuilds,
    patchedDependencies: stagePatches,
    overrides: resolvedOverrides,
  });
  const stageWorkspaceYaml = Schema.encodeSync(fromYaml(Schema.Any))(stageWs);
  return {
    stageDependencies: stageDeps,
    stagePatchedDependencies: stagePatches,
    stageWorkspaceYaml,
    packageManager: rootPkg.packageManager ?? null,
    packageManagerUserAgent: rootPkg.packageManager
      ? bda.resolvePackageManagerUserAgent(rootPkg.packageManager)
      : null,
    fileExclusions: [...bda.DESKTOP_FILE_EXCLUSIONS, ...bda.resolveMacFileExclusions(arch)],
    electronLanguages: [...bda.DESKTOP_ELECTRON_LANGUAGES],
    stageInstallArgs: [...bda.STAGE_INSTALL_ARGS],
    resourceMonitorRustTargets: [...bda.resolveResourceMonitorRustTargets("mac", arch)],
    resourceMonitorExecutableName: bda.resourceMonitorExecutableName("mac"),
  };
});

const out = await Effect.runPromise(prog.pipe(Effect.provide(NodeServices.layer)));
process.stdout.write(JSON.stringify(out));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", bridge_js, arch],
        cwd=str(repo_root / "scripts"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise PackagingError(
            "failed to resolve production staging metadata via scripts/build-desktop-artifact.ts: "
            f"{proc.stderr.strip() or proc.stdout.strip()}"
        )
    data = json.loads(proc.stdout)
    stage_deps = data.get("stageDependencies")
    if not isinstance(stage_deps, dict) or not stage_deps:
        raise PackagingError(
            "production staging bridge returned empty stageDependencies; refusing incomplete server staging"
        )
    return ProductionStagingMetadata(
        stage_dependencies={str(k): str(v) for k, v in stage_deps.items()},
        stage_patched_dependencies={
            str(k): str(v) for k, v in (data.get("stagePatchedDependencies") or {}).items()
        },
        stage_workspace_yaml=str(data["stageWorkspaceYaml"]),
        package_manager=data.get("packageManager"),
        package_manager_user_agent=data.get("packageManagerUserAgent"),
        file_exclusions=tuple(str(x) for x in data.get("fileExclusions") or ()),
        electron_languages=tuple(str(x) for x in data.get("electronLanguages") or DEFAULT_ELECTRON_LANGUAGES),
        stage_install_args=tuple(str(x) for x in data.get("stageInstallArgs") or ("install", "--prod")),
        resource_monitor_rust_targets=tuple(str(x) for x in data.get("resourceMonitorRustTargets") or ()),
        resource_monitor_executable_name=str(
            data.get("resourceMonitorExecutableName") or "t3-resource-monitor"
        ),
        reused_production_bridge=True,
    )


def _resolve_stage_installer_binary() -> str:
    for candidate in (
        shutil.which("vp"),
        str(Path.home() / ".local" / "share" / "vite-plus" / "bin" / "vp"),
        shutil.which("pnpm"),
        str(Path.home() / ".local" / "share" / "vite-plus" / "bin" / "pnpm"),
    ):
        if candidate and Path(candidate).is_file():
            return candidate
    raise PackagingError(
        "neither 'vp' nor 'pnpm' executable found to install staged production dependencies"
    )


def _run_production_post_install_staging(
    repo_root: Path,
    app_dir: Path,
    arch: str,
) -> Path:
    """Reuse build-desktop-artifact.ts native-binary staging, ONNX pruning, and Cursor SDK staging."""
    cursor_sdk_dst = app_dir / "apps" / "desktop" / "prod-resources" / "cursor-sdk"
    post_install_js = r"""
import * as fs from "node:fs";
import * as NodeModule from "node:module";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as bda from "./build-desktop-artifact.ts";

const [stageAppDir, arch, cursorSdkDst] = process.argv.slice(1);

function stageNestedNativeBinaries(packageEntryRelPath, artifacts, resolveDirectly) {
  const entryPath = fs.realpathSync(path.join(stageAppDir, packageEntryRelPath));
  const packageDir = path.dirname(entryPath);
  const pkgRequire = NodeModule.createRequire(entryPath);
  for (const artifact of artifacts) {
    const spec = resolveDirectly
      ? artifact.packageName
      : `${artifact.packageName}/${artifact.binaryFileName}`;
    const sourcePath = pkgRequire.resolve(spec);
    fs.copyFileSync(sourcePath, path.join(packageDir, artifact.binaryFileName));
  }
}

stageNestedNativeBinaries(
  path.join("node_modules", "@clerk", "electron-passkeys", "index.js"),
  bda.resolveClerkPasskeyNativeArtifacts("mac", arch),
  true,
);
stageNestedNativeBinaries(
  path.join("node_modules", "@napi-rs", "keyring", "index.js"),
  bda.resolveKeyringNativeArtifacts("mac", arch),
  false,
);

const prog = Effect.gen(function* () {
  yield* bda.pruneOnnxBindings(stageAppDir, "mac", arch);
  yield* bda.stageCursorSdkPlatformPackages(path.join(stageAppDir, "node_modules"), cursorSdkDst);
});
await Effect.runPromise(prog.pipe(Effect.provide(NodeServices.layer)));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", post_install_js, str(app_dir), arch, str(cursor_sdk_dst)],
        cwd=str(repo_root / "scripts"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise PackagingError(
            "production post-install native staging failed: "
            f"{proc.stderr.strip() or proc.stdout.strip()}"
        )
    return cursor_sdk_dst


def _stage_native_helpers(
    config: MasPackagingConfig,
    app_dir: Path,
    staging_meta: ProductionStagingMetadata | None,
) -> list[dict[str, str]]:
    prod_resources = app_dir / "apps" / "desktop" / "prod-resources"
    extra_resources: list[dict[str, str]] = []

    # 1. t3-resource-monitor (Rust binary)
    rm_name = (
        staging_meta.resource_monitor_executable_name
        if staging_meta is not None
        else "t3-resource-monitor"
    )
    rust_targets = (
        staging_meta.resource_monitor_rust_targets
        if staging_meta is not None and staging_meta.resource_monitor_rust_targets
        else (("aarch64-apple-darwin", "x86_64-apple-darwin") if config.arch == "universal" else (
            ("aarch64-apple-darwin",) if config.arch == "arm64" else ("x86_64-apple-darwin",)
        ))
    )
    rm_sources: list[Path] = []
    for target in rust_targets:
        candidate = (
            config.repo_root
            / "native"
            / "resource-monitor"
            / "target"
            / target
            / "release"
            / rm_name
        )
        if not candidate.is_file():
            raise PackagingError(
                f"required native helper not found at {candidate}; "
                "build native resource-monitor before MAS packaging"
            )
        rm_sources.append(candidate)

    rm_dst_dir = prod_resources / "resource-monitor"
    rm_dst_dir.mkdir(parents=True, exist_ok=True)
    rm_dst = rm_dst_dir / rm_name
    if len(rm_sources) == 1:
        shutil.copy2(rm_sources[0], rm_dst)
    else:
        subprocess.run(
            ["lipo", "-create", *[str(p) for p in rm_sources], "-output", str(rm_dst)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
    rm_dst.chmod(0o755)
    extra_resources.append(
        {"from": "apps/desktop/prod-resources/resource-monitor", "to": "resource-monitor"}
    )

    # 2. t3-apple-speech and t3-audio-tap (macOS Swift helpers)
    helper_specs = (
        (
            config.repo_root / "native" / "apple-speech" / "build" / config.arch / "t3-apple-speech",
            "apple-speech",
            "t3-apple-speech",
        ),
        (
            config.repo_root / "native" / "audio-tap" / "build" / config.arch / "t3-audio-tap",
            "audio-tap",
            "t3-audio-tap",
        ),
    )
    for src_bin, subdir, bin_name in helper_specs:
        if not src_bin.is_file():
            raise PackagingError(
                f"required native helper not found at {src_bin}; "
                f"build {bin_name} for {config.arch} before MAS packaging"
            )
        dst_dir = prod_resources / subdir
        dst_dir.mkdir(parents=True, exist_ok=True)
        dst_bin = dst_dir / bin_name
        shutil.copy2(src_bin, dst_bin)
        dst_bin.chmod(0o755)
        extra_resources.append(
            {"from": f"apps/desktop/prod-resources/{subdir}", "to": subdir}
        )

    return extra_resources


def _stage_isolated_app(
    config: MasPackagingConfig,
    staging_dir: Path,
    *,
    electron_version: str,
    install_log_path: Path | None = None,
) -> tuple[Path, Path, list[dict[str, str]], ProductionStagingMetadata | None, list[str]]:
    app_dir = staging_dir / "app"
    resources_dir = staging_dir / "resources"
    if staging_dir.exists():
        shutil.rmtree(staging_dir)
    app_dir.mkdir(parents=True, exist_ok=True)
    resources_dir.mkdir(parents=True, exist_ok=True)

    dist_electron_src = config.repo_root / "apps" / "desktop" / "dist-electron"
    if not (dist_electron_src / "boot.cjs").is_file():
        raise PackagingError(
            f"prebuilt desktop bundle not found at {dist_electron_src / 'boot.cjs'}; "
            "build desktop bundles first without modifying active repo sources during MAS packaging"
        )
    shutil.copytree(
        dist_electron_src,
        app_dir / "apps" / "desktop" / "dist-electron",
        ignore=shutil.ignore_patterns("*.map"),
    )

    staging_meta: ProductionStagingMetadata | None = None
    verified_web_assets: list[str] = []
    staged_extra_resources: list[dict[str, str]] = []

    if config.include_server:
        server_dist_src = config.repo_root / "apps" / "server" / "dist"
        server_entry_src = server_dist_src / "bin.mjs"
        if not server_entry_src.is_file():
            raise PackagingError(
                f"prebuilt server bundle not found at {server_entry_src}; "
                "build desktop/server bundles first (server staging is required)"
            )
        verified_web_assets = validate_bundled_client_assets(server_dist_src / "client")
        shutil.copytree(
            server_dist_src,
            app_dir / "apps" / "server" / "dist",
            ignore=shutil.ignore_patterns("*.map"),
        )
        staging_meta = _resolve_production_staging_metadata(config.repo_root, config.arch)

    pkg_slug = SAFE_SLUG_RE.sub("-", config.bundle_id.lower()).strip("-") or "ultra-mas"
    staged_pkg_json: dict[str, Any] = {
        "name": pkg_slug,
        "version": config.short_version,
        "productName": config.product_name.strip(),
        "description": f"{config.product_name.strip()} macOS App Store / TestFlight package",
        "author": "Mipmap",
        "private": True,
        "main": DESKTOP_MAIN_ENTRY,
        "dependencies": dict(staging_meta.stage_dependencies) if staging_meta is not None else {},
        "devDependencies": {"electron": electron_version},
    }
    if staging_meta is not None and staging_meta.package_manager:
        staged_pkg_json["packageManager"] = staging_meta.package_manager

    (app_dir / "package.json").write_text(
        json.dumps(staged_pkg_json, indent=2) + "\n",
        encoding="utf-8",
    )

    if config.include_server and staging_meta is not None:
        (app_dir / "pnpm-workspace.yaml").write_text(
            staging_meta.stage_workspace_yaml,
            encoding="utf-8",
        )
        if staging_meta.stage_patched_dependencies:
            patches_src = config.repo_root / "patches"
            if not patches_src.is_dir():
                raise PackagingError(
                    f"patchedDependencies declared ({sorted(staging_meta.stage_patched_dependencies)}) "
                    f"but {patches_src} directory is missing"
                )
            shutil.copytree(patches_src, app_dir / "patches")

        installer_bin = _resolve_stage_installer_binary()
        install_cmd = [installer_bin, *staging_meta.stage_install_args]
        install_env = build_packaging_env(
            config,
            package_manager_user_agent=staging_meta.package_manager_user_agent,
        )
        if install_log_path is not None:
            install_log_path.parent.mkdir(parents=True, exist_ok=True)
            with install_log_path.open("wb") as log_handle:
                proc = subprocess.run(
                    install_cmd,
                    cwd=str(app_dir),
                    env=install_env,
                    stdout=log_handle,
                    stderr=subprocess.STDOUT,
                    check=False,
                )
            if proc.returncode != 0:
                tail = install_log_path.read_text(encoding="utf-8", errors="replace")[-4000:]
                raise PackagingError(
                    f"staged production dependency install failed with exit code {proc.returncode} "
                    f"(log={install_log_path}):\n{tail}"
                )
        else:
            proc = subprocess.run(
                install_cmd,
                cwd=str(app_dir),
                env=install_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                check=False,
            )
            if proc.returncode != 0:
                raise PackagingError(
                    f"staged production dependency install failed with exit code {proc.returncode}:\n"
                    f"{proc.stdout[-4000:]}"
                )

        if not (app_dir / "node_modules").is_dir():
            raise PackagingError(
                f"staged production dependency install did not create {app_dir / 'node_modules'}"
            )
        cursor_sdk_dst = _run_production_post_install_staging(config.repo_root, app_dir, config.arch)
        if cursor_sdk_dst.is_dir():
            staged_extra_resources.append(
                {"from": "apps/desktop/prod-resources/cursor-sdk", "to": "node_modules/@cursor"}
            )

    icon_png = config.repo_root / "assets" / "mipmap" / "mipmap-macos-1024.png"
    _generate_icns_from_png(icon_png, resources_dir / "icon.icns")

    if config.include_native_helpers:
        staged_extra_resources.extend(
            _stage_native_helpers(config, app_dir, staging_meta)
        )

    return app_dir, resources_dir, staged_extra_resources, staging_meta, verified_web_assets


def _read_asar_header(asar_path: Path) -> tuple[dict[str, Any], int]:
    """Parse an Electron ASAR archive header and return (header_dict, data_offset)."""
    with asar_path.open("rb") as fh:
        prefix = fh.read(16)
        if len(prefix) < 16:
            raise PackagingError(f"invalid ASAR archive (truncated header): {asar_path}")
        size_pickle_len, header_size, _header_pickle_len, json_len = struct.unpack("<IIII", prefix)
        if size_pickle_len != 4 or json_len == 0 or header_size < json_len + 8:
            raise PackagingError(f"invalid ASAR header structure in {asar_path}")
        json_bytes = fh.read(json_len)
        if len(json_bytes) != json_len:
            raise PackagingError(f"truncated ASAR header JSON in {asar_path}")
    header = json.loads(json_bytes.decode("utf-8"))
    if not isinstance(header, dict) or not isinstance(header.get("files"), dict):
        raise PackagingError(f"invalid ASAR header root object in {asar_path}")
    return header, 8 + header_size


def _asar_lookup(header: dict[str, Any], rel_path: str) -> dict[str, Any] | None:
    node: Any = header
    parts = [p for p in rel_path.strip("/").split("/") if p]
    for part in parts:
        if not isinstance(node, dict):
            return None
        files = node.get("files")
        if not isinstance(files, dict) or part not in files:
            return None
        node = files[part]
    return node if isinstance(node, dict) else None


def _asar_read_bytes(asar_path: Path, header: dict[str, Any], data_offset: int, rel_path: str) -> bytes | None:
    entry = _asar_lookup(header, rel_path)
    if entry is None or "files" in entry:
        return None
    if entry.get("unpacked"):
        unpacked_path = asar_path.parent / f"{asar_path.name}.unpacked" / rel_path
        return unpacked_path.read_bytes() if unpacked_path.is_file() else None
    offset_raw = entry.get("offset")
    size_raw = entry.get("size")
    if offset_raw is None or size_raw is None:
        return None
    offset = int(offset_raw)
    size = int(size_raw)
    with asar_path.open("rb") as fh:
        fh.seek(data_offset + offset)
        return fh.read(size)


def verify_packaged_server_self_contained(
    asar_path: Path,
    repo_root: Path,
    *,
    timeout_seconds: float = 120.0,
) -> tuple[bool, str | None]:
    """Run scripts/build-desktop-artifact.ts verifyPackagedBundleIsSelfContained against app.asar."""
    if not _production_staging_bridge_available(repo_root):
        return False, f"production verification bridge not found under {repo_root / 'scripts'}"
    verify_js = r"""
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as bda from "./build-desktop-artifact.ts";

const asarPath = process.argv[1];
const prog = bda.verifyPackagedBundleIsSelfContained({ asarPath, verbose: false });
await Effect.runPromise(prog.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", verify_js, str(asar_path.resolve())],
        cwd=str(repo_root / "scripts"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout_seconds,
        check=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[-2000:]
        return False, f"packaged server self-containment probe failed: {detail}"
    return True, None


def discover_packaged_outputs(dist_dir: Path) -> tuple[Path, Path | None]:
    apps = sorted(
        p for p in dist_dir.rglob("*.app") if p.is_dir() and not p.is_symlink()
    )
    top_level_apps = [
        p
        for p in apps
        if not any(parent.suffix == ".app" for parent in p.parents if parent != p)
    ]
    if len(top_level_apps) != 1:
        raise PackagingError(
            f"expected exactly 1 packaged MAS .app under {dist_dir}, found {len(top_level_apps)}: "
            f"{[str(p) for p in top_level_apps]}"
        )
    pkgs = sorted(p for p in dist_dir.rglob("*.pkg") if p.is_file() and not p.is_symlink())
    if len(pkgs) > 1:
        raise PackagingError(
            f"expected at most 1 packaged MAS .pkg under {dist_dir}, found {len(pkgs)}: "
            f"{[str(p) for p in pkgs]}"
        )
    return top_level_apps[0], (pkgs[0] if pkgs else None)


def verify_mas_bundle(
    app_path: Path,
    *,
    pkg_path: Path | None = None,
    expected_bundle_id: str | None = None,
    expected_product_name: str | None = None,
    expected_short_version: str | None = None,
    expected_build_number: str | None = None,
    expected_team_id: str | None = None,
    require_signed: bool = False,
    require_pkg: bool | None = None,
    require_runtime_complete: bool = True,
    require_native_helpers: bool = False,
    verify_server_self_contained: bool = False,
    repo_root: Path | None = None,
) -> BundleVerificationResult:
    errors: list[str] = []
    effective_require_runtime = require_runtime_complete or require_signed
    effective_require_native_helpers = require_native_helpers or require_signed
    effective_require_pkg = require_signed if require_pkg is None else require_pkg

    info_plist_path = app_path / "Contents" / "Info.plist"
    if not app_path.is_dir() or app_path.suffix != ".app":
        return BundleVerificationResult(
            app_path=app_path,
            pkg_path=pkg_path,
            passed=False,
            mas_runtime_verified=False,
            bundle_id=None,
            product_name=None,
            short_version=None,
            build_number=None,
            electron_team_id=None,
            embedded_profile_present=False,
            errors=(f"not a valid .app bundle directory: {app_path}",),
        )

    if not info_plist_path.is_file():
        errors.append(f"missing Info.plist at {info_plist_path}")
        plist_data: dict[str, Any] = {}
    else:
        with info_plist_path.open("rb") as fh:
            loaded = plistlib.load(fh)
        plist_data = loaded if isinstance(loaded, dict) else {}

    bundle_id = plist_data.get("CFBundleIdentifier")
    product_name = plist_data.get("CFBundleDisplayName") or plist_data.get("CFBundleName")
    short_version = plist_data.get("CFBundleShortVersionString")
    build_number = plist_data.get("CFBundleVersion")
    electron_team_id = plist_data.get("ElectronTeamID")

    if expected_bundle_id and bundle_id != expected_bundle_id:
        errors.append(f"CFBundleIdentifier mismatch: expected {expected_bundle_id!r}, got {bundle_id!r}")
    if expected_product_name and product_name != expected_product_name:
        errors.append(f"CFBundleName mismatch: expected {expected_product_name!r}, got {product_name!r}")
    if expected_short_version and short_version != expected_short_version:
        errors.append(
            f"CFBundleShortVersionString mismatch: expected {expected_short_version!r}, got {short_version!r}"
        )
    if expected_build_number and build_number != expected_build_number:
        errors.append(
            f"CFBundleVersion mismatch: expected {expected_build_number!r}, got {build_number!r}"
        )
    if expected_team_id and electron_team_id != expected_team_id:
        errors.append(
            f"ElectronTeamID mismatch: expected {expected_team_id!r}, got {electron_team_id!r}"
        )

    # MAS Electron runtime check: Squirrel.framework is present in darwin Electron, absent in MAS Electron.
    frameworks_dir = app_path / "Contents" / "Frameworks"
    electron_fw = frameworks_dir / "Electron Framework.framework"
    squirrel_fw = frameworks_dir / "Squirrel.framework"
    mas_runtime_verified = electron_fw.is_dir() and not squirrel_fw.exists()
    if not electron_fw.is_dir():
        errors.append(f"missing Electron Framework.framework in {frameworks_dir}")
    if squirrel_fw.exists():
        errors.append(
            "Squirrel.framework is present inside Contents/Frameworks: "
            "this bundle used the standard darwin Electron runtime instead of the MAS Electron runtime"
        )

    for rel_file in FORBIDDEN_UPDATER_FILES:
        if (app_path / rel_file).exists():
            errors.append(f"forbidden auto-updater resource present in MAS bundle: {rel_file}")

    for key in FORBIDDEN_PLIST_KEYS:
        if key in plist_data:
            errors.append(f"forbidden updater Info.plist key present in MAS bundle: {key}")

    for field_name in ("CFBundleIdentifier", "CFBundleName", "CFBundleDisplayName"):
        raw_val = plist_data.get(field_name)
        if isinstance(raw_val, str):
            for pat in FORBIDDEN_BRAND_PATTERNS:
                if pat.search(raw_val):
                    errors.append(f"forbidden legacy brand string in {field_name}: {raw_val!r}")

    embedded_profile_present = (app_path / "Contents" / "embedded.provisionprofile").is_file()
    if require_signed and not embedded_profile_present:
        errors.append("signed MAS bundle is missing Contents/embedded.provisionprofile")
    if effective_require_pkg and (pkg_path is None or not pkg_path.is_file()):
        errors.append("signed TestFlight distribution build must produce a .pkg installer")

    # Runtime completeness check (desktop entry, server bundle, web client assets, server dependencies)
    resources_dir = app_path / "Contents" / "Resources"
    asar_path = resources_dir / "app.asar"
    desktop_entry_present = False
    server_bundle_present = False
    web_assets_verified = False
    web_asset_count = 0
    server_dependencies_present = False
    server_self_contained_verified: bool | None = None
    runtime_errors: list[str] = []

    if asar_path.is_file():
        try:
            asar_header, data_offset = _read_asar_header(asar_path)
            pkg_bytes = _asar_read_bytes(asar_path, asar_header, data_offset, "package.json")
            if pkg_bytes is None:
                runtime_errors.append("packaged app.asar is missing package.json")
            else:
                pkg_data = json.loads(pkg_bytes.decode("utf-8"))
                main_entry = pkg_data.get("main") if isinstance(pkg_data, dict) else None
                if not isinstance(main_entry, str) or not main_entry.strip():
                    runtime_errors.append("packaged app.asar package.json is missing 'main'")
                elif _asar_lookup(asar_header, main_entry) is None:
                    runtime_errors.append(
                        f"packaged app.asar is missing declared main entry {main_entry!r}"
                    )
                else:
                    desktop_entry_present = True

            if _asar_lookup(asar_header, SERVER_BIN_ENTRY) is not None:
                server_bundle_present = True
            else:
                runtime_errors.append(f"packaged app.asar is missing server entry {SERVER_BIN_ENTRY}")

            nm_node = _asar_lookup(asar_header, "node_modules")
            if isinstance(nm_node, dict) and isinstance(nm_node.get("files"), dict) and len(nm_node["files"]) > 0:
                server_dependencies_present = True
            else:
                runtime_errors.append(
                    "packaged app.asar is missing production runtime dependencies under node_modules/"
                )

            index_bytes = _asar_read_bytes(
                asar_path, asar_header, data_offset, SERVER_CLIENT_INDEX_ENTRY
            )
            if index_bytes is None:
                runtime_errors.append(
                    f"packaged app.asar is missing bundled web client {SERVER_CLIENT_INDEX_ENTRY}"
                )
            else:
                index_html = index_bytes.decode("utf-8", errors="replace")
                refs = _extract_local_client_asset_refs(index_html)
                if not refs:
                    runtime_errors.append(
                        f"packaged web client {SERVER_CLIENT_INDEX_ENTRY} references no local static assets"
                    )
                else:
                    missing_assets = [
                        rel
                        for rel in refs
                        if _asar_lookup(asar_header, f"apps/server/dist/client/{rel}") is None
                    ]
                    if missing_assets:
                        preview = ", ".join(missing_assets[:8])
                        suffix = f" (+{len(missing_assets) - 8} more)" if len(missing_assets) > 8 else ""
                        runtime_errors.append(
                            f"packaged app.asar is missing web client assets referenced by index.html: {preview}{suffix}"
                        )
                    else:
                        web_assets_verified = True
                        web_asset_count = len(refs)
        except (PackagingError, ValueError, OSError) as exc:
            runtime_errors.append(f"failed to inspect packaged app.asar: {exc}")
    else:
        runtime_errors.append(f"missing packaged Electron archive at {asar_path}")

    if verify_server_self_contained:
        if not asar_path.is_file():
            server_self_contained_verified = False
            runtime_errors.append("cannot run server self-containment probe: app.asar is missing")
        else:
            effective_repo = repo_root or infer_repo_root()
            ok, probe_err = verify_packaged_server_self_contained(asar_path, effective_repo)
            server_self_contained_verified = ok
            if not ok and probe_err:
                runtime_errors.append(probe_err)

    native_helpers_present = tuple(
        rel for rel in REQUIRED_NATIVE_HELPER_RELPATHS if (resources_dir / rel).is_file()
    )
    if effective_require_native_helpers:
        for rel in REQUIRED_NATIVE_HELPER_RELPATHS:
            if rel not in native_helpers_present:
                errors.append(f"missing required native helper in Contents/Resources: {rel}")

    runtime_complete = (
        desktop_entry_present
        and server_bundle_present
        and web_assets_verified
        and server_dependencies_present
        and (server_self_contained_verified is not False)
    )
    if effective_require_runtime:
        errors.extend(runtime_errors)

    return BundleVerificationResult(
        app_path=app_path,
        pkg_path=pkg_path,
        passed=(len(errors) == 0),
        mas_runtime_verified=mas_runtime_verified,
        bundle_id=bundle_id if isinstance(bundle_id, str) else None,
        product_name=product_name if isinstance(product_name, str) else None,
        short_version=short_version if isinstance(short_version, str) else None,
        build_number=build_number if isinstance(build_number, str) else None,
        electron_team_id=electron_team_id if isinstance(electron_team_id, str) else None,
        embedded_profile_present=embedded_profile_present,
        errors=tuple(errors),
        runtime_complete=runtime_complete,
        server_bundle_present=server_bundle_present,
        web_assets_verified=web_assets_verified,
        web_asset_count=web_asset_count,
        server_dependencies_present=server_dependencies_present,
        server_self_contained_verified=server_self_contained_verified,
        native_helpers_present=native_helpers_present,
    )


def plan_mas_packaging(
    config: MasPackagingConfig,
    *,
    now: datetime.datetime | None = None,
) -> dict[str, Any]:
    main_entitlements, profile_summary = validate_packaging_config(config, now=now)
    electron_version = config.electron_version or read_electron_version(config.repo_root)
    builder_cli = resolve_electron_builder_cli(config.repo_root)
    staging_dir = config.output_dir / "staging"
    entitlements_dir = staging_dir / "entitlements"
    resources_dir = staging_dir / "resources"
    dist_dir = config.output_dir / "dist"

    bridge_available = _production_staging_bridge_available(config.repo_root)
    staging_meta: ProductionStagingMetadata | None = None
    if config.include_server and bridge_available:
        staging_meta = _resolve_production_staging_metadata(config.repo_root, config.arch)

    preview_files = EntitlementsFiles(
        main_plist=entitlements_dir / "entitlements.mas.plist",
        inherit_plist=entitlements_dir / "entitlements.mas.inherit.plist",
        login_helper_plist=entitlements_dir / "entitlements.mas.loginhelper.plist",
    )
    builder_config = build_electron_builder_mas_config(
        config,
        electron_version=electron_version,
        entitlements_files=preview_files,
        resources_dir=resources_dir,
        dist_dir=dist_dir,
        staged_extra_resources=[],
        staging_meta=staging_meta,
    )

    return {
        "schemaVersion": PACKAGING_SCHEMA_VERSION,
        "generatedAt": _utc_now_iso(),
        "mode": config.mode.value,
        "artifactClass": config.artifact_class.value,
        "signed": config.is_signed,
        "uploadEligible": config.mode == PackagingMode.SIGNED_TESTFLIGHT,
        "runtimeCompletenessRequired": config.is_signed or config.include_server,
        "productionStagingBridgeAvailable": bridge_available,
        "stagedDependencyCount": len(staging_meta.stage_dependencies) if staging_meta else 0,
        "bundleId": config.bundle_id,
        "productName": config.product_name,
        "shortVersion": config.short_version,
        "buildNumber": config.build_number,
        "arch": config.arch,
        "masTarget": config.mas_target,
        "masType": config.mas_type,
        "electronVersion": electron_version,
        "electronBuilderCli": str(builder_cli),
        "outputDir": str(config.output_dir),
        "signing": config.signing.to_redacted_dict(),
        "provisioningProfile": profile_summary.to_dict() if profile_summary else None,
        "entitlements": {
            "main": main_entitlements,
            "inherit": build_inherit_entitlements(),
            "loginHelper": build_login_helper_entitlements(),
        },
        "electronBuilderConfig": builder_config,
        "sandboxConstraints": list(SANDBOX_HARD_CONSTRAINTS),
    }


def normalize_installer_payload(app: Path) -> bool:
    """Make only shipped files readable after the installer assigns root ownership."""
    changed = False
    for entry in (app, *app.rglob("*")):
        if entry.is_symlink():
            if entry.lstat().st_mode & 0o777 != 0o755 and hasattr(os, "lchmod"):
                os.lchmod(entry, 0o755)
                changed = True
            continue
        mode = entry.stat().st_mode & 0o777
        required = 0o755 if entry.is_dir() or mode & 0o100 else 0o644
        if mode != required:
            entry.chmod(required)
            changed = True
    return changed


def rebuild_installer(app: Path, pkg: Path, team: str, keychain: Path | None) -> None:
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)], check=True)
    identities = ["/usr/bin/security", "find-identity", "-v"]
    if keychain:
        identities.append(str(keychain))
    lines = subprocess.check_output(identities, text=True).splitlines()
    names = [line.split('"')[1] for line in lines
             if '"3rd Party Mac Developer Installer:' in line and f'({team})"' in line]
    if len(names) != 1:
        raise PackagingError("Expected one valid Mac Installer identity for this team")
    tmp = pkg.with_suffix(".fixed.pkg")
    cmd = ["/usr/bin/productbuild", "--component", str(app), "/Applications",
           "--sign", names[0]]
    if keychain:
        cmd.extend(["--keychain", str(keychain)])
    subprocess.run([*cmd, str(tmp)], check=True, capture_output=True, timeout=600)
    subprocess.run(["/usr/sbin/pkgutil", "--check-signature", str(tmp)], check=True, capture_output=True)
    tmp.replace(pkg)


def run_mas_packaging(
    config: MasPackagingConfig,
    *,
    timeout_seconds: float = 900.0,
) -> dict[str, Any]:
    main_entitlements, profile_summary = validate_packaging_config(config)
    electron_version = config.electron_version or read_electron_version(config.repo_root)
    builder_cli = resolve_electron_builder_cli(config.repo_root)

    config.output_dir.mkdir(parents=True, exist_ok=True)
    staging_dir = config.output_dir / "staging"
    dist_dir = config.output_dir / "dist"
    if dist_dir.exists():
        shutil.rmtree(dist_dir)
    dist_dir.mkdir(parents=True, exist_ok=True)

    install_log_path = config.output_dir / "stage-install.log"
    (
        app_dir,
        resources_dir,
        staged_extra_resources,
        staging_meta,
        verified_web_assets,
    ) = _stage_isolated_app(
        config,
        staging_dir,
        electron_version=electron_version,
        install_log_path=install_log_path,
    )
    entitlements_dir = staging_dir / "entitlements"
    team_id = validate_team_id(config.signing.team_id or config.entitlements.team_id)
    ent_config = MasEntitlementsConfig(
        bundle_id=config.bundle_id,
        team_id=team_id,
        app_groups=config.entitlements.app_groups,
        network_client=config.entitlements.network_client,
        network_server=config.entitlements.network_server,
        user_selected_files_rw=config.entitlements.user_selected_files_rw,
        app_scoped_bookmarks=config.entitlements.app_scoped_bookmarks,
        audio_input=config.entitlements.audio_input,
        camera=config.entitlements.camera,
        keychain_access_groups=config.entitlements.keychain_access_groups,
        associated_domains=config.entitlements.associated_domains,
        extra_entitlements=config.entitlements.extra_entitlements,
    )
    entitlements_files = write_entitlements_set(entitlements_dir, ent_config)

    builder_config = build_electron_builder_mas_config(
        config,
        electron_version=electron_version,
        entitlements_files=entitlements_files,
        resources_dir=resources_dir,
        dist_dir=dist_dir,
        staged_extra_resources=staged_extra_resources,
        staging_meta=staging_meta,
    )
    builder_config_path = staging_dir / "electron-builder.mas.json"
    builder_config_path.write_text(
        json.dumps(builder_config, indent=2) + "\n",
        encoding="utf-8",
    )

    cmd = [
        "node",
        str(builder_cli),
        "--projectDir",
        str(app_dir),
        "--config",
        str(builder_config_path),
        "--mac",
        config.mas_target,
        f"--{config.arch}",
        "--publish",
        "never",
    ]
    env = build_packaging_env(
        config,
        package_manager_user_agent=(
            staging_meta.package_manager_user_agent if staging_meta is not None else None
        ),
    )
    log_path = config.output_dir / "electron-builder-mas.log"

    with log_path.open("wb") as log_handle:
        proc = subprocess.run(
            cmd,
            cwd=str(staging_dir),
            env=env,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            timeout=timeout_seconds,
            check=False,
        )

    if proc.returncode != 0:
        tail = log_path.read_text(encoding="utf-8", errors="replace")[-4000:]
        raise PackagingError(
            f"electron-builder MAS packaging failed with exit code {proc.returncode} "
            f"(log={log_path}):\n{tail}"
        )

    app_path, pkg_path = discover_packaged_outputs(dist_dir)
    if not config.is_signed and pkg_path is not None:
        raise PackagingError(
            f"unsigned-sanity mode unexpectedly produced a .pkg installer ({pkg_path}); "
            "refusing unsigned installer"
        )

    if config.mode == PackagingMode.SIGNED_TESTFLIGHT and pkg_path and team_id:
        if normalize_installer_payload(app_path):
            rebuild_installer(app_path, pkg_path, team_id, config.signing.keychain_path)
    require_runtime = config.is_signed or config.include_server
    verification = verify_mas_bundle(
        app_path,
        pkg_path=pkg_path,
        expected_bundle_id=config.bundle_id,
        expected_product_name=config.product_name,
        expected_short_version=config.short_version,
        expected_build_number=config.build_number,
        expected_team_id=team_id,
        require_signed=config.is_signed,
        require_pkg=(config.mode == PackagingMode.SIGNED_TESTFLIGHT),
        require_runtime_complete=require_runtime,
        require_native_helpers=(config.is_signed or config.include_native_helpers),
        verify_server_self_contained=require_runtime,
        repo_root=config.repo_root,
    )
    if not verification.passed:
        raise PackagingError(
            "packaged MAS bundle verification failed: " + "; ".join(verification.errors)
        )

    receipt: dict[str, Any] = {
        "schemaVersion": PACKAGING_SCHEMA_VERSION,
        "generatedAt": _utc_now_iso(),
        "mode": config.mode.value,
        "artifactClass": config.artifact_class.value,
        "signed": config.is_signed,
        "uploadEligible": config.mode == PackagingMode.SIGNED_TESTFLIGHT,
        "bundleId": config.bundle_id,
        "productName": config.product_name,
        "shortVersion": config.short_version,
        "buildNumber": config.build_number,
        "arch": config.arch,
        "electronVersion": electron_version,
        "appPath": str(app_path),
        "pkgPath": str(pkg_path) if pkg_path else None,
        "logPath": str(log_path),
        "stageInstallLogPath": str(install_log_path) if install_log_path.is_file() else None,
        "productionStaging": {
            "reusedBridge": bool(staging_meta and staging_meta.reused_production_bridge),
            "stagedDependencyCount": len(staging_meta.stage_dependencies) if staging_meta else 0,
            "verifiedWebAssetCount": len(verified_web_assets),
        },
        "entitlementsFiles": entitlements_files.to_dict(),
        "mainEntitlements": main_entitlements,
        "signing": config.signing.to_redacted_dict(),
        "provisioningProfile": profile_summary.to_dict() if profile_summary else None,
        "verification": verification.to_dict(),
        "sandboxConstraints": list(SANDBOX_HARD_CONSTRAINTS),
    }

    receipt_path = config.output_dir / "mas-packaging-receipt.json"
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    receipt["receiptPath"] = str(receipt_path)
    return receipt


def _add_common_packaging_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--repo-root", type=Path, default=infer_repo_root())
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--bundle-id", default=DEFAULT_MAS_BUNDLE_ID)
    parser.add_argument("--product-name", default=DEFAULT_MAS_PRODUCT_NAME)
    parser.add_argument("--short-version", required=True)
    parser.add_argument("--build-number", required=True)
    parser.add_argument("--arch", choices=sorted(ALLOWED_MAC_ARCHES), default=DEFAULT_MAC_ARCH)
    parser.add_argument(
        "--mode",
        choices=[m.value for m in PackagingMode],
        default=PackagingMode.UNSIGNED_SANITY.value,
    )
    parser.add_argument("--team-id", default=None)
    parser.add_argument("--app-group", action="append", dest="app_groups", default=None)
    parser.add_argument("--keychain-group", action="append", dest="keychain_groups", default=[])
    parser.add_argument("--associated-domain", action="append", dest="associated_domains", default=[])
    parser.add_argument("--category", default=DEFAULT_MAS_CATEGORY)
    parser.add_argument("--minimum-system-version", default=DEFAULT_MINIMUM_SYSTEM_VERSION)
    parser.add_argument("--uses-non-exempt-encryption", action="store_true", default=False)
    parser.add_argument("--camera", action="store_true", default=False)
    parser.add_argument("--no-audio-input", action="store_true", default=False)
    parser.add_argument("--no-network-server", action="store_true", default=False)
    parser.add_argument("--electron-version", default=None)
    parser.add_argument("--cache-dir", type=Path, default=None)
    parser.add_argument("--skip-server", action="store_true", default=False)
    parser.add_argument("--skip-native-helpers", action="store_true", default=False)
    parser.add_argument("--provisioning-profile", type=Path, default=None)
    parser.add_argument("--app-signing-identity", default=None)
    parser.add_argument("--installer-signing-identity", default=None)
    parser.add_argument("--keychain", type=Path, default=None)
    parser.add_argument("--csc-link-env", default=None)
    parser.add_argument("--csc-key-password-env", default=None)


def _config_from_args(args: argparse.Namespace) -> MasPackagingConfig:
    ent_config = MasEntitlementsConfig(
        bundle_id=args.bundle_id,
        team_id=args.team_id,
        app_groups=tuple(args.app_groups) if args.app_groups is not None else None,
        network_client=True,
        network_server=not args.no_network_server,
        user_selected_files_rw=True,
        app_scoped_bookmarks=True,
        audio_input=not args.no_audio_input,
        camera=args.camera,
        keychain_access_groups=tuple(args.keychain_groups or ()),
        associated_domains=tuple(args.associated_domains or ()),
    )
    signing = SigningOptions(
        team_id=args.team_id,
        provisioning_profile=args.provisioning_profile,
        app_signing_identity=args.app_signing_identity,
        installer_signing_identity=args.installer_signing_identity,
        keychain_path=args.keychain,
        csc_link_env=args.csc_link_env,
        csc_key_password_env=args.csc_key_password_env,
    )
    return MasPackagingConfig(
        repo_root=args.repo_root.resolve(),
        output_dir=args.output_dir.resolve(),
        short_version=args.short_version,
        build_number=args.build_number,
        bundle_id=args.bundle_id,
        product_name=args.product_name,
        arch=args.arch,
        mode=PackagingMode(args.mode),
        category=args.category,
        minimum_system_version=args.minimum_system_version,
        uses_non_exempt_encryption=args.uses_non_exempt_encryption,
        electron_version=args.electron_version,
        cache_dir=args.cache_dir.resolve() if args.cache_dir else None,
        include_server=not args.skip_server,
        include_native_helpers=not args.skip_native_helpers,
        signing=signing,
        entitlements=ent_config,
    )


def build_cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mipmap.testflight.packaging",
        description="Isolated macOS TestFlight / MAS Electron packaging and entitlements CLI.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_ent = sub.add_parser("render-entitlements", help="Render and validate MAS entitlements plists.")
    p_ent.add_argument("--output-dir", type=Path, required=True)
    p_ent.add_argument("--bundle-id", default=DEFAULT_MAS_BUNDLE_ID)
    p_ent.add_argument("--team-id", default=None)
    p_ent.add_argument("--app-group", action="append", dest="app_groups", default=None)
    p_ent.add_argument("--keychain-group", action="append", dest="keychain_groups", default=[])
    p_ent.add_argument("--associated-domain", action="append", dest="associated_domains", default=[])
    p_ent.add_argument("--camera", action="store_true", default=False)
    p_ent.add_argument("--no-audio-input", action="store_true", default=False)
    p_ent.add_argument("--no-network-server", action="store_true", default=False)

    p_prof = sub.add_parser(
        "inspect-profile",
        help="Inspect and optionally validate a macOS .provisionprofile (no secret bytes).",
    )
    p_prof.add_argument("--provisioning-profile", type=Path, required=True)
    p_prof.add_argument("--bundle-id", default=None)
    p_prof.add_argument("--team-id", default=None)
    p_prof.add_argument("--allow-wildcard", action="store_true", default=False)

    p_plan = sub.add_parser(
        "plan",
        help="Validate configuration and emit the MAS packaging plan JSON without invoking electron-builder.",
    )
    _add_common_packaging_args(p_plan)

    p_pkg = sub.add_parser(
        "package",
        help="Run isolated MAS Electron packaging (unsigned-sanity, signed-testflight, or signed-dev).",
    )
    _add_common_packaging_args(p_pkg)
    p_pkg.add_argument("--timeout-seconds", type=float, default=900.0)

    p_ver = sub.add_parser("verify", help="Verify an already-packaged MAS .app bundle.")
    p_ver.add_argument("--app-path", type=Path, required=True)
    p_ver.add_argument("--pkg-path", type=Path, default=None)
    p_ver.add_argument("--bundle-id", default=DEFAULT_MAS_BUNDLE_ID)
    p_ver.add_argument("--product-name", default=DEFAULT_MAS_PRODUCT_NAME)
    p_ver.add_argument("--short-version", default=None)
    p_ver.add_argument("--build-number", default=None)
    p_ver.add_argument("--team-id", default=None)
    p_ver.add_argument("--repo-root", type=Path, default=infer_repo_root())
    p_ver.add_argument("--require-signed", action="store_true", default=False)
    p_ver.add_argument("--require-native-helpers", action="store_true", default=False)
    p_ver.add_argument("--verify-server-self-contained", action="store_true", default=False)
    p_ver.add_argument("--allow-incomplete-runtime", action="store_true", default=False)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_cli_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "render-entitlements":
            ent_cfg = MasEntitlementsConfig(
                bundle_id=args.bundle_id,
                team_id=args.team_id,
                app_groups=tuple(args.app_groups) if args.app_groups is not None else None,
                network_client=True,
                network_server=not args.no_network_server,
                user_selected_files_rw=True,
                app_scoped_bookmarks=True,
                audio_input=not args.no_audio_input,
                camera=args.camera,
                keychain_access_groups=tuple(args.keychain_groups or ()),
                associated_domains=tuple(args.associated_domains or ()),
            )
            files = write_entitlements_set(args.output_dir.resolve(), ent_cfg)
            payload = {
                "files": files.to_dict(),
                "main": build_main_entitlements(ent_cfg),
                "inherit": build_inherit_entitlements(),
                "loginHelper": build_login_helper_entitlements(),
            }
            print(json.dumps(payload, indent=2))
            return 0

        if args.command == "inspect-profile":
            summary = inspect_provisioning_profile(args.provisioning_profile.resolve())
            validation_errors: list[str] = []
            if args.bundle_id and args.team_id:
                main_ent = build_main_entitlements(
                    MasEntitlementsConfig(bundle_id=args.bundle_id, team_id=args.team_id)
                )
                validation_errors = validate_provisioning_profile_for_mas(
                    summary,
                    bundle_id=args.bundle_id,
                    team_id=args.team_id,
                    main_entitlements=main_ent,
                    require_distribution_explicit_app_id=not args.allow_wildcard,
                )
            payload = {
                "profile": summary.to_dict(),
                "valid": len(validation_errors) == 0,
                "errors": validation_errors,
            }
            print(json.dumps(payload, indent=2))
            return 0 if not validation_errors else 2

        if args.command == "plan":
            config = _config_from_args(args)
            plan = plan_mas_packaging(config)
            print(json.dumps(plan, indent=2))
            return 0

        if args.command == "package":
            config = _config_from_args(args)
            receipt = run_mas_packaging(config, timeout_seconds=args.timeout_seconds)
            print(json.dumps(receipt, indent=2))
            return 0

        if args.command == "verify":
            result = verify_mas_bundle(
                args.app_path.resolve(),
                pkg_path=args.pkg_path.resolve() if args.pkg_path else None,
                expected_bundle_id=args.bundle_id,
                expected_product_name=args.product_name,
                expected_short_version=args.short_version,
                expected_build_number=args.build_number,
                expected_team_id=args.team_id,
                require_signed=args.require_signed,
                require_runtime_complete=not args.allow_incomplete_runtime,
                require_native_helpers=args.require_native_helpers,
                verify_server_self_contained=args.verify_server_self_contained,
                repo_root=args.repo_root.resolve(),
            )
            print(json.dumps(result.to_dict(), indent=2))
            return 0 if result.passed else 2

        parser.error(f"unknown command: {args.command}")
        return 2
    except (EntitlementsError, PackagingError) as exc:
        print(json.dumps({"error": str(exc)}, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
