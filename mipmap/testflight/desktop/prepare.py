"""Build the current Xcode Cloud checkout and stage its verified MAS payload for Xcode."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from mipmap.delivery.env import load_public_connect_env
from mipmap.delivery.identity import validate_source_tree
from mipmap.testflight import entitlements, packaging
from mipmap.testflight.release import DEFAULT_SHORT_VERSION


def build_desktop(repo: Path, output: Path) -> None:
    # Only the public Connect configuration belongs in the Electron payload.
    keep = (
        "PATH", "HOME", "TMPDIR", "USER", "LANG", "RUSTUP_HOME", "CARGO_HOME", "DEVELOPER_DIR",
        "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    )
    env = {key: os.environ[key] for key in keep if key in os.environ}
    env.update(load_public_connect_env(repo, required=True))
    env.update(
        CI="true",
        CSC_IDENTITY_AUTO_DISCOVERY="false",
        T3CODE_DESKTOP_SIGNED="false",
        T3CODE_DISABLE_AUTO_UPDATE="1",
        MIPMAP_DISABLE_AUTO_UPDATE="1",
        MIPMAP_LOCAL_SHADOW="1",
    )
    version = json.loads((repo / "mipmap/features.json").read_text())["bases"]["upstream"]["version"]
    subprocess.run(
        [
            "node", "scripts/build-desktop-artifact.ts", "--platform", "mac", "--target", "dir",
            "--arch", "arm64", "--build-version", version, "--output-dir", str(output),
        ],
        cwd=repo, env=env, check=True,
    )


def prepare(work: Path) -> None:
    repo = Path.cwd()
    revision = os.environ["CI_COMMIT"].lower()
    team = os.environ["ULTRA_SIGNING_TEAM_ID"]
    number = os.environ["CI_BUILD_NUMBER"]
    validate_source_tree(repo, expected_head_commit=revision)
    config = packaging.MasPackagingConfig(
        repo_root=repo,
        output_dir=work / "mas",
        cache_dir=work / "mas-cache",
        short_version=DEFAULT_SHORT_VERSION,
        build_number=number,
        arch="arm64",
        mode=packaging.PackagingMode.UNSIGNED_SANITY,
        signing=packaging.SigningOptions(team_id=team),
        entitlements=entitlements.MasEntitlementsConfig(team_id=team),
    )
    packaging.validate_packaging_config(config)
    build_desktop(repo, work / "desktop")
    receipt = packaging.run_mas_packaging(config)
    checks = receipt["verification"]
    required = (
        "passed", "runtimeComplete", "masRuntimeVerified", "webAssetsVerified",
        "serverSelfContainedVerified", "nativeHelpersPresent",
    )
    if (
        receipt["signed"] or receipt["uploadEligible"] or receipt["pkgPath"]
        or not all(checks[key] for key in required)
    ):
        raise SystemExit("Expected a verified unsigned MAS payload for Xcode")
    # Packaging must run outside the source tree. Only these inputs survive into the archive action.
    app = Path(receipt["appPath"]).resolve(strict=True)
    app.relative_to(config.output_dir)
    target = Path(__file__).resolve().parent / ".work"
    target.mkdir()
    shutil.move(app, target / "Payload.app")
    shutil.move(config.output_dir / "staging/entitlements", target / "entitlements")
    validate_source_tree(repo, expected_head_commit=revision)
    print(f"Verified Electron MAS payload for {revision}, build {number}")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve(strict=True))
