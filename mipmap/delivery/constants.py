from __future__ import annotations

import re
from enum import StrEnum


class ArtifactClass(StrEnum):
    LOCAL_TEST_UNSIGNED = "local-test-unsigned"
    SIGNED_PUBLIC_RELEASE = "signed-public-release"


CHANNEL_NAME = "local-shadow"
CHANNEL_SCHEMA_VERSION = "mipmap-shadow-channel/v1"
MANIFEST_SCHEMA_VERSION = "mipmap-artifact-manifest/v1"
RECEIPT_SCHEMA_VERSION = "mipmap-artifact-receipt/v1"
EVIDENCE_SCHEMA_VERSION = "mipmap-evidence/v1"
INSTALL_STATE_SCHEMA_VERSION = "mipmap-install-state/v1"
FALLBACK_SCHEMA_VERSION = "mipmap-install-fallback/v1"

DEFAULT_INSTALL_TARGET_APP = "/Applications/Ultra.app"
DEFAULT_CODESIGN_TIMEOUT_SECONDS = 120.0
DEFAULT_PROCESS_CHECK_TIMEOUT_SECONDS = 10.0

PUBLIC_CONNECT_ENV_KEYS: tuple[str, ...] = (
    "T3CODE_RELAY_URL",
    "T3CODE_CLERK_JWT_TEMPLATE",
    "T3CODE_CLERK_PUBLISHABLE_KEY",
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
)
PUBLIC_CONNECT_PUBLISHABLE_KEY_RE = re.compile(r"^pk_live_[A-Za-z0-9=_-]+$")
PUBLIC_CONNECT_IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
PUBLIC_CONNECT_RELAY_URL_RE = re.compile(r"^https://[A-Za-z0-9.-]+(?::\d+)?(?:/[^\s]*)?$")

DEFAULT_FEATURES_REL_PATH = "mipmap/features.json"
DEFAULT_MAC_ARCH = "arm64"
ALLOWED_MAC_ARCHES = frozenset({"arm64", "x64"})
ALLOWED_BUILD_TARGETS = frozenset({"dir"})

PATCH_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
RELEASE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

ALLOWED_BUNDLE_ID_PREFIXES = (
    "ai.mipmap.",
    "com.mipmap.",
    "dev.mipmap.",
    "org.mipmap.",
    "app.mipmap.",
    "io.mipmap.",
)

PINNED_NODE_VERSION = "26.14.0"
PINNED_PNPM_VERSION = "12.26.0"
DEFAULT_UPSTREAM_VERSION = "0.1.17"

DEFAULT_BUILD_TIMEOUT_SECONDS = 1800.0
DEFAULT_CHECK_TIMEOUT_SECONDS = 900.0
DEFAULT_JOURNEY_TIMEOUT_SECONDS = 600.0
DEFAULT_GIT_TIMEOUT_SECONDS = 30.0

ALLOWED_AMBIENT_ENV_KEYS = frozenset(
    {
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "TZ",
        "USER",
        "LOGNAME",
        "SHELL",
        "COLORTERM",
        "NO_COLOR",
        "FORCE_COLOR",
        "CI",
        "DEVELOPER_DIR",
        "SDKROOT",
    }
)

RELEASE_NAMES = ("Ultra", "Ultra (Nightly)")
LEGACY_RELEASE_NAME = "Mipmap Desktop"

FORBIDDEN_BRAND_PATTERNS = (
    re.compile(r"\bt3\s*code\b", re.IGNORECASE),
    re.compile(r"\bt3\s*tools\b", re.IGNORECASE),
    re.compile(r"\bt3\s*connect\b", re.IGNORECASE),
    re.compile(r"\bt3code\b", re.IGNORECASE),
    re.compile(r"\bcom\.t3tools\b", re.IGNORECASE),
    re.compile(r"\bt3\.codes\b", re.IGNORECASE),
    re.compile(r"\bpingdotgg/t3code\b", re.IGNORECASE),
)

FORBIDDEN_UPDATER_RESOURCE_FILES = (
    "Contents/Resources/app-update.yml",
    "Contents/Resources/dev-app-update.yml",
)

FORBIDDEN_PLIST_UPDATER_KEYS = (
    "SUFeedURL",
    "SUPublicEDKey",
    "SUPublicDSAKeyFile",
)

FORBIDDEN_UPDATER_URL_SUBSTRINGS = (
    "t3.codes",
    "app.t3.codes",
    "github.com/pingdotgg/t3code",
    "api.github.com/repos/pingdotgg/t3code",
    "raw.githubusercontent.com/pingdotgg/t3code",
    "raw.githubusercontent.com/bretthamlin/t3-patcher",
)

FORBIDDEN_CREDENTIAL_ENV_KEYS = frozenset(
    {
        "CSC_LINK",
        "CSC_KEY_PASSWORD",
        "CSC_NAME",
        "WIN_CSC_LINK",
        "WIN_CSC_KEY_PASSWORD",
        "APPLE_ID",
        "APPLE_APP_SPECIFIC_PASSWORD",
        "APPLE_TEAM_ID",
        "APPLE_API_KEY",
        "APPLE_API_KEY_ID",
        "APPLE_API_ISSUER",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "NPM_TOKEN",
        "NODE_AUTH_TOKEN",
        "T3CODE_DESKTOP_SIGNED",
        "T3CODE_DESKTOP_MOCK_UPDATES",
        "T3CODE_CLERK_PUBLISHABLE_KEY",
        "T3CODE_CLERK_PASSKEY_RP_DOMAINS",
        "T3CODE_PATCH_UPDATE_FEED",
    }
)

FORBIDDEN_CREDENTIAL_ENV_PREFIXES = (
    "APPLE_",
    "AWS_",
    "AZURE_",
    "CSC_",
    "NOTARIZE_",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "OPENAI_",
    "ANTHROPIC_",
    "SSH_",
    "T3CODE_CLERK_",
)

ISOLATED_COMPILER_ENV: tuple[tuple[str, str], ...] = (
    ("CC", "/usr/bin/cc"),
    ("CXX", "/usr/bin/c++"),
    ("CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER", "/usr/bin/cc"),
    ("CARGO_TARGET_X86_64_APPLE_DARWIN_LINKER", "/usr/bin/cc"),
)

ISOLATED_CACHE_SUBDIRS: tuple[tuple[str, str], ...] = (
    ("XDG_CACHE_HOME", "xdg-cache"),
    ("ELECTRON_CACHE", "electron-cache"),
    ("ELECTRON_BUILDER_CACHE", "electron-builder-cache"),
    ("electron_config_cache", "electron-cache"),
    ("pnpm_config_store_dir", "pnpm-store"),
    ("pnpm_config_cache_dir", "pnpm-cache"),
    ("npm_config_cache", "npm-cache"),
    ("CARGO_HOME", "cargo-home"),
    ("COREPACK_HOME", "corepack"),
    ("PLAYWRIGHT_BROWSERS_PATH", "ms-playwright"),
)

ACTIVE_DOTENV_SEARCH_DIRS: tuple[str, ...] = (
    "",
    "apps/web",
    "apps/desktop",
    "apps/server",
)

ALLOWED_DOTENV_FILENAMES: frozenset[str] = frozenset({".env.example"})
