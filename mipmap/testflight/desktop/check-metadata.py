"""Check Xcode's final Info.plist on the Mac that created the archive."""
import plistlib
import subprocess
import sys
from pathlib import Path


def check(app):
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    # A raw string search of the file would miss binary plists and nested values.
    for key, value in info.items():
        xml = plistlib.dumps(value)
        if b"$(" in xml or b"${" in xml:
            raise SystemExit(f"Unexpanded Xcode build setting in {key}")

    host = subprocess.check_output(["/usr/bin/sw_vers", "-buildVersion"], text=True).strip()
    if not host or info.get("BuildMachineOSBuild") != host:
        raise SystemExit("BuildMachineOSBuild does not match the archive host")
    platform = info.get("DTPlatformBuild")
    if platform is not None and (not isinstance(platform, str) or not platform.strip()):
        raise SystemExit("Invalid DTPlatformBuild")
    print(f"Verified archive metadata. BuildMachineOSBuild={host}, DTPlatformBuild={platform or 'omitted'}")


if __name__ == "__main__":
    check(Path(sys.argv[1]))
