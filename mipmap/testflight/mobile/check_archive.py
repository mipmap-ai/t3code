"""Check the app that Xcode archived, including every embedded extension."""
import os
import plistlib
from pathlib import Path

from mipmap.testflight.mobile.prepare import configuration


def check_archive(archive: Path) -> None:
    cfg = configuration()
    apps = list((archive / "Products/Applications").glob("*.app"))
    if len(apps) != 1:
        raise ValueError("Expected one iOS application")
    app = apps[0]
    expected = {t.bundle_id for t in cfg.target_requirements()}
    for bundle in [app, *(app / "PlugIns").glob("*.appex")]:
        info = plistlib.loads((bundle / "Info.plist").read_bytes())
        bundle_id = info["CFBundleIdentifier"]
        if bundle_id not in expected or (bundle == app and bundle_id != cfg.bundle_id):
            raise ValueError("Unexpected or duplicate iOS target")
        expected.remove(bundle_id)
        if (info["CFBundleVersion"], info["CFBundleShortVersionString"]) != (cfg.build_number, cfg.version):
            raise ValueError(f"Incorrect version for {bundle_id}")
        if not (bundle / info["CFBundleExecutable"]).is_file():
            raise ValueError(f"Missing executable in {bundle_id}")
    if expected:
        raise ValueError("Missing extensions: " + ", ".join(sorted(expected)))
    updates = plistlib.loads((app / "Expo.plist").read_bytes())
    if updates.get("EXUpdatesEnabled") is not False or (app / "main.jsbundle").stat().st_size == 0:
        raise ValueError("Expected an embedded JS bundle with Expo OTA disabled")
    print(f"Verified Ultra iOS {cfg.version} ({cfg.build_number}) and all app extensions")


if __name__ == "__main__":
    check_archive(Path(os.environ["CI_ARCHIVE_PATH"]))
