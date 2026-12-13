from __future__ import annotations

import json
import os
import shlex
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

from .constants import (
    ALLOWED_AMBIENT_ENV_KEYS,
    ArtifactClass,
    CHANNEL_NAME,
    FORBIDDEN_CREDENTIAL_ENV_KEYS,
    FORBIDDEN_CREDENTIAL_ENV_PREFIXES,
    ISOLATED_CACHE_SUBDIRS,
    ISOLATED_COMPILER_ENV,
    PINNED_NODE_VERSION,
    PINNED_PNPM_VERSION,
    PUBLIC_CONNECT_ENV_KEYS,
    PUBLIC_CONNECT_IDENTIFIER_RE,
    PUBLIC_CONNECT_PUBLISHABLE_KEY_RE,
    PUBLIC_CONNECT_RELAY_URL_RE,
)
from .errors import PolicyViolationError
from .paths import assert_isolated_shadow_root, assert_not_production_path, resolve_contained_path

_KNOWN_SYSTEM_PATH_DIRS: tuple[str, ...] = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")


@dataclass(frozen=True)
class IsolatedEnvironment:
    run_root: Path
    cache_root: Path
    home_dir: Path
    tmp_dir: Path
    app_home_dir: Path
    env_script_path: Path
    env: dict[str, str]


def is_forbidden_credential_key(key: str) -> bool:
    if key in FORBIDDEN_CREDENTIAL_ENV_KEYS:
        return True
    upper = key.upper()
    return any(upper.startswith(prefix) for prefix in FORBIDDEN_CREDENTIAL_ENV_PREFIXES)


def _is_executable_file(path: Path) -> bool:
    return path.is_file() and os.access(path, os.X_OK)


def _has_non_system_cc_shim(directory: Path) -> bool:
    resolved = directory.resolve(strict=False)
    if resolved == Path("/usr/bin"):
        return False
    cc_candidate = directory / "cc"
    return cc_candidate.exists() or cc_candidate.is_symlink()


def _candidate_host_homes(source_env: Mapping[str, str]) -> tuple[Path, ...]:
    homes: list[Path] = []
    raw_home = source_env.get("HOME", "").strip()
    if raw_home:
        homes.append(Path(raw_home))
    real_home = Path.home()
    if real_home not in homes:
        homes.append(real_home)
    return tuple(homes)


def _discover_pinned_node_bin(
    source_env: Mapping[str, str],
    override: Path | None = None,
) -> Path | None:
    if override is not None:
        resolved = override.resolve(strict=False)
        if not resolved.is_dir() or not _is_executable_file(resolved / "node"):
            raise PolicyViolationError(
                f"configured node_bin_dir does not contain executable 'node': {resolved}"
            )
        return resolved
    candidates: list[Path] = []
    for home in _candidate_host_homes(source_env):
        candidates.extend(
            [
                home / ".local/share/vite-plus/js_runtime/node" / PINNED_NODE_VERSION / "bin",
                home / ".local/share/mise/installs/node" / PINNED_NODE_VERSION / "bin",
                home / ".nvm/versions/node" / f"v{PINNED_NODE_VERSION}" / "bin",
            ]
        )
    for cand in candidates:
        if cand.is_dir() and _is_executable_file(cand / "node"):
            return cand.resolve(strict=False)
    return None


def _discover_pinned_pnpm_bin(
    source_env: Mapping[str, str],
    override: Path | None = None,
) -> Path | None:
    if override is not None:
        resolved = override.resolve(strict=False)
        if not resolved.is_dir() or not _is_executable_file(resolved / "pnpm"):
            raise PolicyViolationError(
                f"configured pnpm_bin_dir does not contain executable 'pnpm': {resolved}"
            )
        return resolved
    candidates: list[Path] = []
    for home in _candidate_host_homes(source_env):
        candidates.append(
            home / ".local/share/vite-plus/package_manager/pnpm" / PINNED_PNPM_VERSION / "pnpm/bin"
        )
    for cand in candidates:
        if cand.is_dir() and _is_executable_file(cand / "pnpm"):
            return cand.resolve(strict=False)
    return None


def _discover_cargo_bin(
    source_env: Mapping[str, str],
    override: Path | None = None,
) -> Path | None:
    if override is not None:
        resolved = override.resolve(strict=False)
        if not resolved.is_dir() or not (
            _is_executable_file(resolved / "cargo") or _is_executable_file(resolved / "rustup")
        ):
            raise PolicyViolationError(
                f"configured cargo_bin_dir does not contain executable 'cargo' or 'rustup': {resolved}"
            )
        return resolved
    candidates: list[Path] = []
    raw_cargo_home = source_env.get("CARGO_HOME", "").strip()
    if raw_cargo_home:
        candidates.append(Path(raw_cargo_home) / "bin")
    for home in _candidate_host_homes(source_env):
        candidates.append(home / ".cargo/bin")
    for cand in candidates:
        if cand.is_dir() and (
            _is_executable_file(cand / "cargo") or _is_executable_file(cand / "rustup")
        ):
            return cand.resolve(strict=False)
    return None


def _discover_rustup_home(
    source_env: Mapping[str, str],
    override: Path | None = None,
) -> Path | None:
    if override is not None:
        resolved = override.resolve(strict=False)
        if not resolved.is_dir():
            raise PolicyViolationError(
                f"configured rustup_home directory does not exist: {resolved}"
            )
        return resolved
    candidates: list[Path] = []
    raw_rustup = source_env.get("RUSTUP_HOME", "").strip()
    if raw_rustup:
        candidates.append(Path(raw_rustup))
    for home in _candidate_host_homes(source_env):
        candidates.append(home / ".rustup")
    for cand in candidates:
        if cand.is_dir():
            return cand.resolve(strict=False)
    return None


def build_known_path(
    repo_root: Path,
    *,
    source_env: Mapping[str, str],
    node_bin_dir: Path | None = None,
    pnpm_bin_dir: Path | None = None,
    cargo_bin_dir: Path | None = None,
) -> str:
    entries: list[str] = []
    repo_bin = (repo_root / "node_modules" / ".bin").resolve(strict=False)
    if not _has_non_system_cc_shim(repo_bin):
        entries.append(str(repo_bin))

    for tool_dir in (
        _discover_pinned_node_bin(source_env, node_bin_dir),
        _discover_pinned_pnpm_bin(source_env, pnpm_bin_dir),
        _discover_cargo_bin(source_env, cargo_bin_dir),
    ):
        if tool_dir is None:
            continue
        if _has_non_system_cc_shim(tool_dir):
            continue
        dir_str = str(tool_dir)
        if dir_str not in entries:
            entries.append(dir_str)

    for sys_dir in _KNOWN_SYSTEM_PATH_DIRS:
        if sys_dir not in entries:
            entries.append(sys_dir)

    return os.pathsep.join(entries)


def build_isolated_environment(
    *,
    repo_root: Path,
    shadow_root: Path,
    run_id: str,
    version: str,
    features_payload: list[dict[str, object]],
    cache_root: Path | None = None,
    base_env: Mapping[str, str] | None = None,
    verify_workers: int = 1,
    node_bin_dir: Path | None = None,
    pnpm_bin_dir: Path | None = None,
    cargo_bin_dir: Path | None = None,
    rustup_home: Path | None = None,
) -> IsolatedEnvironment:
    if verify_workers < 1:
        raise PolicyViolationError("verify_workers must be >= 1")

    shadow_resolved = assert_isolated_shadow_root(shadow_root, repo_root=repo_root)
    repo_resolved = repo_root.resolve(strict=False)

    run_root = resolve_contained_path(shadow_resolved, Path("work") / run_id)
    if cache_root is not None:
        effective_cache = resolve_contained_path(
            shadow_resolved,
            cache_root,
            allow_equal=False,
            reject_symlinks_outside=True,
        )
    else:
        effective_cache = resolve_contained_path(shadow_resolved, Path("cache"))
    assert_not_production_path(effective_cache)

    home_dir = resolve_contained_path(run_root, Path("home"))
    tmp_dir = resolve_contained_path(run_root, Path("tmp"))
    app_home_dir = resolve_contained_path(run_root, Path("app-home"))
    xdg_config = resolve_contained_path(run_root, Path("xdg/config"))
    xdg_data = resolve_contained_path(run_root, Path("xdg/data"))
    xdg_state = resolve_contained_path(run_root, Path("xdg/state"))
    env_dir = resolve_contained_path(run_root, Path("env"))
    env_script_path = resolve_contained_path(env_dir, Path("env.sh"))

    for directory in (
        run_root,
        effective_cache,
        home_dir,
        tmp_dir,
        app_home_dir,
        xdg_config,
        xdg_data,
        xdg_state,
        env_dir,
    ):
        directory.mkdir(parents=True, exist_ok=True)

    source_env = dict(os.environ if base_env is None else base_env)

    # Strict allowlist: only explicitly permitted non-secret ambient variables are inherited.
    sanitized: dict[str, str] = {}
    for key in sorted(ALLOWED_AMBIENT_ENV_KEYS):
        if key in source_env and not is_forbidden_credential_key(key):
            sanitized[key] = source_env[key]

    known_path = build_known_path(
        repo_resolved,
        source_env=source_env,
        node_bin_dir=node_bin_dir,
        pnpm_bin_dir=pnpm_bin_dir,
        cargo_bin_dir=cargo_bin_dir,
    )
    resolved_rustup_home = _discover_rustup_home(source_env, rustup_home)

    sanitized["PATH"] = known_path
    sanitized["HOME"] = str(home_dir)
    sanitized["TMPDIR"] = str(tmp_dir)
    sanitized["T3_PATCHER_TMP"] = str(tmp_dir)
    sanitized["T3CODE_HOME"] = str(app_home_dir)
    sanitized["MIPMAP_HOME"] = str(app_home_dir)
    sanitized["XDG_CONFIG_HOME"] = str(xdg_config)
    sanitized["XDG_DATA_HOME"] = str(xdg_data)
    sanitized["XDG_STATE_HOME"] = str(xdg_state)
    if resolved_rustup_home is not None:
        sanitized["RUSTUP_HOME"] = str(resolved_rustup_home)

    cache_dirs: dict[str, str] = {}
    for var_name, subdir in ISOLATED_CACHE_SUBDIRS:
        target_dir = resolve_contained_path(effective_cache, Path(subdir))
        target_dir.mkdir(parents=True, exist_ok=True)
        sanitized[var_name] = str(target_dir)
        cache_dirs[var_name] = str(target_dir)

    for var_name, compiler_path in ISOLATED_COMPILER_ENV:
        sanitized[var_name] = compiler_path

    sanitized["CSC_IDENTITY_AUTO_DISCOVERY"] = "false"
    sanitized["T3CODE_DESKTOP_SIGNED"] = "false"
    sanitized["T3CODE_DISABLE_AUTO_UPDATE"] = "1"
    sanitized["MIPMAP_DISABLE_AUTO_UPDATE"] = "1"
    sanitized["MIPMAP_LOCAL_SHADOW"] = "1"
    sanitized["MIPMAP_SHADOW_CHANNEL"] = CHANNEL_NAME
    sanitized["MIPMAP_ARTIFACT_CLASS"] = ArtifactClass.LOCAL_TEST_UNSIGNED.value
    sanitized["BSTACK_VERIFY_WORKERS"] = str(verify_workers)
    sanitized["CHECK_CHANGED_CONCURRENCY"] = str(verify_workers)
    sanitized["VITEST_MAX_WORKERS"] = str(verify_workers)
    sanitized["GOMAXPROCS"] = "2"

    sanitized["T3_PATCHER_ENV"] = str(env_script_path)
    sanitized["MIPMAP_DELIVERY_ENV"] = str(env_script_path)
    sanitized["T3_PATCHER_SOURCE"] = str(repo_resolved)
    sanitized["T3_PATCHER_VERSION"] = version
    sanitized["T3_PATCHER_PATCHES"] = json.dumps(features_payload, separators=(",", ":"))

    script_lines = [
        "#!/bin/sh",
        "unset CARGO_TARGET_DIR pnpm_config_virtual_store_dir npm_config_virtual_store_dir",
        (
            "unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME WIN_CSC_LINK WIN_CSC_KEY_PASSWORD "
            "APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER "
            "GH_TOKEN GITHUB_TOKEN NPM_TOKEN NODE_AUTH_TOKEN "
            "AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN "
            "OPENAI_API_KEY ANTHROPIC_API_KEY SSH_AUTH_SOCK "
            "T3CODE_CLERK_PUBLISHABLE_KEY T3CODE_CLERK_PASSKEY_RP_DOMAINS"
        ),
        f"export PATH={shlex.quote(known_path)}",
        f"export HOME={shlex.quote(str(home_dir))}",
        f"export TMPDIR={shlex.quote(str(tmp_dir))}",
        f"export T3_PATCHER_TMP={shlex.quote(str(tmp_dir))}",
        f"export T3CODE_HOME={shlex.quote(str(app_home_dir))}",
        f"export MIPMAP_HOME={shlex.quote(str(app_home_dir))}",
        f"export XDG_CONFIG_HOME={shlex.quote(str(xdg_config))}",
        f"export XDG_DATA_HOME={shlex.quote(str(xdg_data))}",
        f"export XDG_STATE_HOME={shlex.quote(str(xdg_state))}",
    ]
    if resolved_rustup_home is not None:
        script_lines.append(f"export RUSTUP_HOME={shlex.quote(str(resolved_rustup_home))}")
    for var_name, compiler_path in ISOLATED_COMPILER_ENV:
        script_lines.append(f"export {var_name}={shlex.quote(compiler_path)}")
    for var_name, dir_str in cache_dirs.items():
        script_lines.append(f"export {var_name}={shlex.quote(dir_str)}")
    script_lines.extend(
        [
            "export CSC_IDENTITY_AUTO_DISCOVERY=false",
            "export T3CODE_DESKTOP_SIGNED=false",
            "export T3CODE_DISABLE_AUTO_UPDATE=1",
            "export MIPMAP_DISABLE_AUTO_UPDATE=1",
            "export MIPMAP_LOCAL_SHADOW=1",
            f"export MIPMAP_SHADOW_CHANNEL={shlex.quote(CHANNEL_NAME)}",
            f"export MIPMAP_ARTIFACT_CLASS={shlex.quote(ArtifactClass.LOCAL_TEST_UNSIGNED.value)}",
            f"export BSTACK_VERIFY_WORKERS={shlex.quote(str(verify_workers))}",
            f"export CHECK_CHANGED_CONCURRENCY={shlex.quote(str(verify_workers))}",
            f"export VITEST_MAX_WORKERS={shlex.quote(str(verify_workers))}",
            "export GOMAXPROCS=2",
            "",
        ]
    )
    env_script_path.write_text("\n".join(script_lines), encoding="utf-8")
    env_script_path.chmod(0o600)

    return IsolatedEnvironment(
        run_root=run_root,
        cache_root=effective_cache,
        home_dir=home_dir,
        tmp_dir=tmp_dir,
        app_home_dir=app_home_dir,
        env_script_path=env_script_path,
        env=sanitized,
    )


def _validate_public_connect_values(values: Mapping[str, str], source_label: str) -> dict[str, str]:
    missing = [key for key in PUBLIC_CONNECT_ENV_KEYS if not values.get(key)]
    if missing:
        raise PolicyViolationError(
            f"{source_label} is missing required public Connect key(s): {', '.join(missing)}"
        )

    relay_url = values["T3CODE_RELAY_URL"]
    if not PUBLIC_CONNECT_RELAY_URL_RE.fullmatch(relay_url):
        raise PolicyViolationError(
            f"{source_label} has invalid T3CODE_RELAY_URL (expected https:// URL): {relay_url!r}"
        )

    jwt_template = values["T3CODE_CLERK_JWT_TEMPLATE"]
    if not PUBLIC_CONNECT_IDENTIFIER_RE.fullmatch(jwt_template):
        raise PolicyViolationError(
            f"{source_label} has invalid T3CODE_CLERK_JWT_TEMPLATE: {jwt_template!r}"
        )

    publishable_key = values["T3CODE_CLERK_PUBLISHABLE_KEY"]
    if not PUBLIC_CONNECT_PUBLISHABLE_KEY_RE.fullmatch(publishable_key):
        raise PolicyViolationError(
            f"{source_label} has invalid T3CODE_CLERK_PUBLISHABLE_KEY "
            "(expected public pk_live_ identifier, never a secret key)"
        )

    oauth_client_id = values["T3CODE_CLERK_CLI_OAUTH_CLIENT_ID"]
    if not PUBLIC_CONNECT_IDENTIFIER_RE.fullmatch(oauth_client_id):
        raise PolicyViolationError(
            f"{source_label} has invalid T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: {oauth_client_id!r}"
        )

    return {key: values[key] for key in PUBLIC_CONNECT_ENV_KEYS}


def load_public_connect_env(
    repo_root: Path,
    *,
    required: bool = False,
) -> dict[str, str]:
    """
    Load public T3 Connect identifiers strictly from <repo_root>/.env.example.

    Never reads .env, .env.local, external files, or ambient environment variables.
    """
    env_example_path = resolve_contained_path(
        repo_root,
        Path(".env.example"),
        reject_symlinks_outside=True,
    )
    if not env_example_path.is_file() or env_example_path.is_symlink():
        if required:
            raise PolicyViolationError(
                f"public Connect configuration requires {env_example_path} to exist as a regular file"
            )
        return {}

    parsed: dict[str, str] = {}
    allowed_set = frozenset(PUBLIC_CONNECT_ENV_KEYS)
    try:
        lines = env_example_path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as exc:
        raise PolicyViolationError(f"failed to read {env_example_path}: {exc}") from exc

    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if key not in allowed_set:
            continue
        val = value.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1].strip()
        parsed[key] = val

    if not parsed:
        if required:
            raise PolicyViolationError(
                f"{env_example_path} does not define public Connect keys: "
                f"{', '.join(PUBLIC_CONNECT_ENV_KEYS)}"
            )
        return {}

    return _validate_public_connect_values(parsed, str(env_example_path))


def write_build_env_script(
    isolated: IsolatedEnvironment,
    public_connect_env: Mapping[str, str],
) -> Path:
    """
    Write a build-only env script that sources isolated.env_script_path (stripping ambient
    credentials) and then exports only validated public Connect identifiers from .env.example.
    """
    extra_keys = sorted(set(public_connect_env.keys()) - set(PUBLIC_CONNECT_ENV_KEYS))
    if extra_keys:
        raise PolicyViolationError(
            f"refusing non-public-Connect keys in build env script: {', '.join(extra_keys)}"
        )
    validated = _validate_public_connect_values(public_connect_env, "public_connect_env")

    build_env_script = resolve_contained_path(
        isolated.env_script_path.parent,
        Path("build-env.sh"),
        reject_symlinks_outside=True,
    )
    lines = [
        "#!/bin/sh",
        f". {shlex.quote(str(isolated.env_script_path))}",
    ]
    for key in PUBLIC_CONNECT_ENV_KEYS:
        lines.append(f"export {key}={shlex.quote(validated[key])}")
    lines.append("")
    build_env_script.write_text("\n".join(lines), encoding="utf-8")
    build_env_script.chmod(0o600)
    return build_env_script
