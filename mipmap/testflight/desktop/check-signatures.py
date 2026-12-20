"""Check the archived app and nested code independently of Xcode's exit status."""
import plistlib
import subprocess
import sys
from pathlib import Path


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def signing_metadata(path):
    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", "--deep", path], check=True)
    return subprocess.run(["/usr/bin/codesign", "-dv", path], capture_output=True,
                          text=True, check=True).stderr


def entitlements(path):
    result = subprocess.run(
        ["/usr/bin/codesign", "--display", "--entitlements", "-", "--xml", path],
        capture_output=True, check=True,
    )
    require(result.stdout, f"No signed entitlements for {path.name}")
    return plistlib.loads(result.stdout)


def native_modules(resources):
    # node-pty also ships two Linux ELF builds. The app signature seals them as
    # resources. Only Mach-O binaries carry macOS code signatures of their own.
    for path in sorted(resources.rglob("*.node")):
        if path.is_symlink() or not path.is_file():
            continue
        kind = subprocess.check_output(["/usr/bin/file", "-b", path], text=True)
        if "Mach-O" in kind:
            yield path
        elif (kind.startswith("ELF ") and
              path.parts[-4:] in {("node-pty", "prebuilds", platform, "pty.node")
                                   for platform in ("linux-arm64", "linux-x64")}):
            print(f"Sealed Linux resource: {path.parent.name}/{path.name}")
        else:
            raise SystemExit(f"Unexpected format for {path.relative_to(resources)}")


def check(archive, team, number):
    bundle_id = "ai.mipmap.ultra"
    properties = plistlib.loads((archive / "Info.plist").read_bytes())["ApplicationProperties"]
    require(properties["ApplicationPath"] == "Applications/Ultra Code.app", "Unexpected archive product")
    app = archive / "Products/Applications/Ultra Code.app"
    contents = app / "Contents"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == bundle_id, "Unexpected app identifier")
    require(info["CFBundleVersion"] == number, "Unexpected build number")
    require(team and info.get("ElectronTeamID") == team, "Missing or wrong ElectronTeamID")
    metadata = signing_metadata(app)
    signed = entitlements(app)
    expected = Path(__file__).parent / ".work/entitlements"
    original = plistlib.loads((expected / "entitlements.mas.plist").read_bytes())
    for key, value in original.items():
        require(signed.get(key) == value, f"Wrong or missing app entitlement {key}")
    require(signed.get("com.apple.security.application-groups") == [f"{team}.{bundle_id}"],
            "The Electron IPC app group is incorrect")
    require(not signed.get("com.apple.security.cs.disable-library-validation"),
            "Library validation is disabled")
    children = sorted((contents / "Frameworks").glob("*.app"))
    require(len(children) >= 4, "Missing Electron helper applications")
    login = contents / "Library/LoginItems/Ultra Code Login Helper.app"
    require(entitlements(login) == {"com.apple.security.app-sandbox": True}, "Incorrect login helper sandbox")
    framework = contents / "Frameworks/Electron Framework.framework"
    modules = list(native_modules(contents / "Resources"))
    require(modules, "No native Node modules found")
    libraries = sorted(p for p in contents.rglob("*.dylib") if p.is_file() and not p.is_symlink())
    helpers = [contents / "Resources" / folder / f"t3-{folder}"
               for folder in ("resource-monitor", "apple-speech", "audio-tap")]
    inherit = {"com.apple.security.app-sandbox": True, "com.apple.security.inherit": True}
    for path in children + helpers:
        require(entitlements(path) == inherit, f"Incorrect inherited sandbox for {path.name}")
    ad_hoc = "Signature=adhoc" in metadata
    expected_identity = "Signature=adhoc" if ad_hoc else f"TeamIdentifier={team}"
    for path in [framework, login] + children + helpers + modules + libraries:
        require(expected_identity in signing_metadata(path), f"Wrong signing identity for {path.name}")
    if ad_hoc:
        print("Ad hoc archive. No distribution signature has been verified.")
    else:
        require(f"TeamIdentifier={team}" in metadata, "Unexpected signing team")
        print("Archive signature matches the selected team. Export remains untested.")
    print(f"Verified main entitlements, login helper, Electron framework, {len(children)} Electron helpers, "
          f"{len(helpers)} native helpers, {len(modules)} Mach-O Node modules and {len(libraries)} libraries.")


if __name__ == "__main__":
    check(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
