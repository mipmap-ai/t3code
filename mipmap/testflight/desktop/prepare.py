"""Build the current Xcode Cloud checkout and stage its verified MAS payload for Xcode."""
import os
import shutil
import sys
from pathlib import Path

from mipmap.testflight.desktop.host import build_verified_desktop
from mipmap.delivery.identity import validate_source_tree
from mipmap.testflight import entitlements, packaging
from mipmap.testflight.release import DEFAULT_SHORT_VERSION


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
    host = build_verified_desktop(repo, work, revision)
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
    shutil.move(host, target / "UltraHost.tar.gz")
    shutil.move(app, target / "Payload.app")
    shutil.move(config.output_dir / "staging/entitlements", target / "entitlements")
    validate_source_tree(repo, expected_head_commit=revision)
    print(f"Verified Electron MAS payload for {revision}, build {number}")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve(strict=True))
