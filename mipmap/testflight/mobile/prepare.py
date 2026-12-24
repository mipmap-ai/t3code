"""Prepare a fresh Expo project for the committed UltraMobile archive scheme."""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

from mipmap.delivery.env import load_public_connect_env
from mipmap.delivery.errors import DeliveryError
from mipmap.delivery.identity import validate_source_tree
from mipmap.testflight import ios, release

HERE = Path(__file__).resolve().parent
SCHEME = HERE / "UltraMobile.xcworkspace/xcshareddata/xcschemes/UltraMobile.xcscheme"


def check_clerk_pin(repo: Path) -> None:
    # Xcode Cloud disables dependency resolution. The workspace hash can stay the
    # same even when Clerk's podspec changes its exact Swift package requirement.
    podspec = ios.mobile_dir(repo) / "node_modules/@clerk/expo-native-components/ios/ClerkExpo.podspec"
    lock = repo / "mipmap/testflight/mobile/UltraMobile.xcworkspace/xcshareddata/swiftpm/Package.resolved"
    match = re.search(r"""^clerk_ios_version\s*=\s*['"]([^'"]+)['"]""", podspec.read_text(), re.MULTILINE)
    if not match:
        raise DeliveryError("Check the Clerk Swift package requirement in ClerkExpo.podspec.")
    pins = json.loads(lock.read_text())["pins"]
    versions = [p["state"].get("version") for p in pins if p["identity"] == "clerk-ios"]
    if versions != [match[1]]:
        raise DeliveryError(
            f"ClerkExpo needs clerk-ios {match[1]}, but Package.resolved has {versions}. "
            "Refresh the workspace lockfile following mipmap/testflight/mobile/README.md."
        )
    print(f"UltraMobile pins clerk-ios {match[1]} as required by ClerkExpo.", flush=True)


def configuration() -> ios.UltraIosTestFlightConfig:
    number = os.environ["CI_BUILD_NUMBER"]
    extension = os.environ["ULTRA_IOS_NOTIFICATION_EXTENSION"]
    if not re.fullmatch(r"[1-9][0-9]*", number) or extension not in ("0", "1"):
        raise ValueError("Expected a positive Cloud build number and an explicit 0/1 notification setting")
    domains = os.environ.get("ULTRA_IOS_ASSOCIATED_DOMAINS", "")
    cfg = ios.UltraIosTestFlightConfig(
        team_id=os.environ["ULTRA_SIGNING_TEAM_ID"],
        version=release.DEFAULT_SHORT_VERSION,
        build_number=number,
        associated_domains=tuple(domains.split(",")) if domains else (),
        enable_notification_extension=extension == "1",
    )
    cfg.validate()
    return cfg


def configure_targets(mobile: Path, cfg: ios.UltraIosTestFlightConfig, env: dict[str, str]) -> None:
    native = mobile / "ios"
    ios.sync_ios_bundle_versions(native, cfg)
    reference = ET.parse(SCHEME).find(".//BuildActionEntry[@buildForArchiving='YES']/BuildableReference")
    if reference is None or reference.get("BlueprintName") != ios.ULTRA_IOS_SCHEME_NAME:
        raise ValueError("Missing Ultra archive target in UltraMobile")
    targets = {t.target_name: t.bundle_id for t in cfg.target_requirements()}
    subprocess.run(
        ["node", HERE / "configure-project.cjs", json.dumps(targets), reference.attrib["BlueprintIdentifier"]],
        cwd=mobile, check=True, env=env,
    )
    audit = ios.audit_generated_ios_project(native, cfg)
    if not audit["ok"]:
        raise ValueError("Generated Ultra iOS project failed audit: " + "; ".join(audit["errors"]))


def prepare() -> None:
    repo = Path.cwd()
    commit = os.environ["CI_COMMIT"].lower()
    validate_source_tree(repo, expected_head_commit=commit)
    check_clerk_pin(repo)
    cfg = configuration()
    mobile = ios.mobile_dir(repo)
    native = mobile / "ios"
    if native.exists() or native.is_symlink():
        raise ValueError("Expected a fresh checkout without a generated iOS project")
    public = load_public_connect_env(repo, required=True)
    env = cfg.prebuild_env(release.build_sanitized_env(extra=public))
    env.update(CI="1", EXPO_NO_TELEMETRY="1", COCOAPODS_DISABLE_STATS="true", LANG="en_US.UTF-8")
    subprocess.run(ios.build_prebuild_command(no_install=True), cwd=mobile, check=True, env=env)
    configure_targets(mobile, cfg, env)
    subprocess.run(ios.build_pod_install_command(), cwd=native, check=True, env=env)
    if not (native / "Pods/Pods.xcodeproj/project.pbxproj").is_file():
        raise ValueError("Missing CocoaPods project")
    # Xcode runs the React Native bundle phase in a separate process. Never serialize
    # the workflow environment. Carry only the same public values used for prebuild.
    node = shutil.which("node", path=env["PATH"])
    if not node:
        raise ValueError("Missing Node executable")
    overrides = {**public, **cfg.opt_in_env_overrides(), "NODE_BINARY": node}
    settings = native / ".xcode.env.local"
    settings.unlink(missing_ok=True)
    settings.touch(mode=0o600, exist_ok=False)
    settings.write_text(
        f'export PATH={shlex.quote(str(Path(node).parent))}:"$PATH"\n'
        + "".join(f"export {key}={shlex.quote(value)}\n" for key, value in overrides.items())
    )
    validate_source_tree(repo, expected_head_commit=commit)
    print(f"Ready for UltraMobile build {cfg.build_number} at {commit}, {len(cfg.target_requirements())} targets")


if __name__ == "__main__":
    prepare()
