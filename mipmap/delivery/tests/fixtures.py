from __future__ import annotations

import json
import plistlib
import subprocess
from pathlib import Path
from typing import Any

FIFTEEN_FEATURE_IDS: tuple[str, ...] = (
    "duplicate-view",
    "environment-patches",
    "journey-kit",
    "model-routing",
    "music-visualizer",
    "notification-center",
    "patch-updates",
    "picks",
    "sticky-section-headers",
    "supernova-workspace",
    "thread-move",
    "thread-tags",
    "thread-visibility",
    "turn-bookmarks",
    "work-timestamps",
)

EIGHTEEN_FEATURE_IDS: tuple[str, ...] = (
    *FIFTEEN_FEATURE_IDS,
    "tstack-loops",
    "ultra-brand-controls",
    "ultra-connect-oauth",
)

SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE = (
    "# Public Connect values (example only, no secrets)\n"
    "T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_Y2xlcmsudDMuY29kZXMk\n"
    "T3CODE_CLERK_JWT_TEMPLATE=t3-relay\n"
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=hzxSgY2cH10sDU2r\n"
    "T3CODE_RELAY_URL=https://relay.t3.codes\n"
)

BASE_COMMIT = "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff"


def make_feature_entry(
    feature_id: str,
    *,
    version: int = 1,
    check_run: str | None = None,
    journey_run: str | None = None,
) -> dict[str, Any]:
    default_check = (
        '. "$T3_PATCHER_ENV" && '
        f'printf "check-ok {feature_id} HOME=%s CC=%s SIGNED=%s\\n" "$HOME" "$CC" "$T3CODE_DESKTOP_SIGNED"'
    )
    default_journey = (
        '. "$T3_PATCHER_ENV" && '
        f'test -d "$T3_PATCHER_APP" && '
        f'mkdir -p "$T3_PATCHER_EVIDENCE" && '
        f'printf "journey-evidence {feature_id}\\n" > "$T3_PATCHER_EVIDENCE/{feature_id}.txt"'
    )
    return {
        "id": feature_id,
        "title": feature_id.replace("-", " ").title(),
        "summary": f"Summary for {feature_id}",
        "version": version,
        "base": {
            "version": "0.1.16",
            "commit": BASE_COMMIT,
        },
        "checks": [
            {
                "name": f"{feature_id}-unit",
                "run": check_run if check_run is not None else default_check,
            }
        ],
        "journeys": [
            {
                "name": f"{feature_id.replace('-', '_')}",
                "proves": f"Proves {feature_id} works in isolated shadow build.",
                "run": journey_run if journey_run is not None else default_journey,
            }
        ],
    }


def make_features_document(
    feature_ids: tuple[str, ...] = FIFTEEN_FEATURE_IDS,
    *,
    check_run: str | None = None,
    journey_run: str | None = None,
) -> dict[str, Any]:
    return {
        "schemaVersion": "mipmap-features/v1",
        "features": [
            make_feature_entry(fid, check_run=check_run, journey_run=journey_run)
            for fid in feature_ids
        ],
    }


def init_temp_git_repo(
    repo_root: Path,
    features_doc: dict[str, Any] | None = None,
) -> str:
    repo_root.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q"], cwd=str(repo_root), check=True)
    subprocess.run(["git", "config", "user.name", "Mipmap Test"], cwd=str(repo_root), check=True)
    subprocess.run(
        ["git", "config", "user.email", "test@mipmap.local"], cwd=str(repo_root), check=True
    )
    if features_doc is not None:
        features_path = repo_root / "mipmap" / "features.json"
        features_path.parent.mkdir(parents=True, exist_ok=True)
        features_path.write_text(json.dumps(features_doc, indent=2) + "\n", encoding="utf-8")
    else:
        (repo_root / "placeholder.txt").write_text("ok\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=str(repo_root), check=True)
    subprocess.run(["git", "commit", "-q", "-m", "initial fixture"], cwd=str(repo_root), check=True)
    head = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=True,
    )
    return head.stdout.strip()


def create_fake_app_bundle(
    parent_dir: Path,
    *,
    app_name: str = "Ultra.app",
    bundle_id: str = "com.mipmap.desktop.shadow",
    bundle_name: str = "Ultra",
    display_name: str = "Ultra",
    short_version: str = "0.1.16-shadow.1",
    bundle_version: str = "0.1.16-shadow.1",
    executable_name: str = "Ultra",
    executable_payload: bytes = b"#!/bin/sh\nexit 0\n",
    make_executable: bool = True,
    extra_plist: dict[str, Any] | None = None,
    include_app_update_yml: bool = False,
) -> Path:
    app_path = parent_dir / app_name
    contents = app_path / "Contents"
    macos = contents / "MacOS"
    resources = contents / "Resources"
    macos.mkdir(parents=True, exist_ok=True)
    resources.mkdir(parents=True, exist_ok=True)

    plist_data: dict[str, Any] = {
        "CFBundleIdentifier": bundle_id,
        "CFBundleName": bundle_name,
        "CFBundleDisplayName": display_name,
        "CFBundleShortVersionString": short_version,
        "CFBundleVersion": bundle_version,
        "CFBundleExecutable": executable_name,
        "CFBundlePackageType": "APPL",
    }
    if extra_plist:
        plist_data.update(extra_plist)

    (contents / "Info.plist").write_bytes(plistlib.dumps(plist_data))

    exe_path = macos / executable_name
    exe_path.write_bytes(executable_payload)
    exe_path.chmod(0o755 if make_executable else 0o644)

    (resources / "app.asar").write_bytes(b"fake-asar-content-" + short_version.encode("utf-8"))
    if include_app_update_yml:
        (resources / "app-update.yml").write_text(
            "provider: github\nowner: pingdotgg\nrepo: t3code\n", encoding="utf-8"
        )
    return app_path


def ad_hoc_codesign_app(app_path: Path) -> None:
    subprocess.run(
        ["/usr/bin/codesign", "--force", "--deep", "--sign", "-", str(app_path)],
        capture_output=True,
        text=True,
        check=True,
    )
