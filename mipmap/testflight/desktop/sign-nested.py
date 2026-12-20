"""Sign Mach-O code and bundles inside the Xcode product, deepest first."""
import os
import re
import subprocess
import sys
from pathlib import Path


def sign_nested(contents, identity, entitlements):
    if not re.fullmatch(r"-|[0-9a-fA-F]{40}", identity):
        raise SystemExit("Xcode did not supply an expanded signing identity")

    def sign(path, policy=None):
        command = ["/usr/bin/codesign", "--force", "--sign", identity, "--timestamp=none"]
        if policy:
            command.extend(["--entitlements", entitlements / f"entitlements.mas.{policy}.plist"])
        subprocess.run(command + [path], check=True)

    # Xcode owns the main executable and seals the outer app after this phase.
    # Some .node plug-ins and helper tools have no identifying file extension.
    main = contents / "MacOS" / os.environ["EXECUTABLE_NAME"]
    for directory, _, files in os.walk(contents, topdown=False):
        parent = Path(directory)
        for filename in files:
            path = parent / filename
            if path == main or path.is_symlink():
                continue
            with path.open("rb") as stream:
                magic = stream.read(4).hex()
            if magic not in {"cffaedfe", "feedfacf", "cafebabe", "cafebabf", "bebafeca", "bfbafeca"}:
                continue
            kind = subprocess.check_output(["/usr/bin/file", "-b", path], text=True)
            if "Mach-O" in kind:
                sign(path, "inherit" if "executable" in kind else None)
        if parent.suffix == ".framework":
            sign(parent)
        elif parent.suffix == ".app":
            sign(parent, "loginhelper" if parent.parent.name == "LoginItems" else "inherit")


if __name__ == "__main__":
    sign_nested(Path(sys.argv[1]), os.environ["EXPANDED_CODE_SIGN_IDENTITY"], Path(sys.argv[2]))
