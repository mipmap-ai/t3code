"""Install, upgrade or revert the Ultra host supervisor on a private host.

  install.py plan     [--root DIR] [--agents DIR]
  install.py stage    [--root DIR]
  install.py activate [--root DIR] [--agents DIR] [--listen 127.0.0.1:PORT] --confirm
  install.py revert   [--root DIR] [--agents DIR] --confirm

stage only copies files beside host.py and is safe while the host runs.
activate and revert restart the host, so they refuse while work is active.
"""

import argparse
import hashlib
import importlib.util
import os
import plistlib
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILES = ("control.py", "supervisor.py")
LABEL = "ai.mipmap.ultra.host-run"
REQUIRED = ("host.py", "jobs.py", "smoke.py", "current", "identity")


class InstallError(Exception):
    pass


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def load(root, name):
    # Importing the host's modules must not write __pycache__ into the host directory,
    # even when this script runs under plain python3 without -B.
    spec = importlib.util.spec_from_file_location(f"_ultra_{name}", root / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    path, bytecode = list(sys.path), sys.dont_write_bytecode
    sys.path.insert(0, str(root))
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path[:] = path
        sys.dont_write_bytecode = bytecode
    return module


def check_root(root):
    missing = [n for n in REQUIRED if not (root / n).exists()]
    if missing:
        raise InstallError("not an Ultra host directory, missing " + ", ".join(missing))
    if root.stat().st_uid != os.getuid():
        raise InstallError("host directory is not owned by this user")


def plist_path(agents):
    return agents / (LABEL + ".plist")


def desired_plist(root, listen):
    jobs = load(root, "jobs")
    command = [root / "supervisor.py", "run"]
    if listen:
        host, _, port = listen.rpartition(":")
        if host not in ("127.0.0.1", "[::1]", "::1") or not (port.isascii() and port.isdigit() and 0 < int(port) < 65536):
            raise InstallError("--listen must be a loopback address")
        command += ["--listen", listen]
    return jobs.job(LABEL, command, root, True)


def staged(root):
    return all((root / n).exists() and digest(root / n) == digest(HERE / n) for n in FILES)


def plan(root, agents, listen):
    check_root(root)
    current = plistlib.loads(plist_path(agents).read_bytes()) if plist_path(agents).exists() else None
    return dict(
        root=str(root),
        stage=[n for n in FILES if not ((root / n).exists() and digest(root / n) == digest(HERE / n))],
        runAgent=None if current is None else current["ProgramArguments"],
        activateTo=desired_plist(root, listen)["ProgramArguments"],
        backup=str(root / "backup" / (LABEL + ".plist")),
    )


def stage(root):
    check_root(root)
    keep = root / "backup" / ("supervisor-" + time.strftime("%Y%m%d%H%M%S"))
    for name in FILES:
        target = root / name
        if target.exists() and digest(target) == digest(HERE / name):
            continue
        if target.exists():
            keep.mkdir(parents=True, exist_ok=True, mode=0o700)
            shutil.copy2(target, keep / name)
        tmp = root / (name + ".new")
        shutil.copyfile(HERE / name, tmp)
        os.chmod(tmp, 0o600)
        tmp.replace(target)
    return dict(staged=list(FILES))


def require_idle(root):
    host = load(root, "host")
    if not host.idle():
        raise InstallError("active work, try again when the host is idle")


class Launchd:
    def __init__(self, launchctl="/bin/launchctl"):
        self.launchctl = launchctl
        self.domain = f"gui/{os.getuid()}"

    def __call__(self, *args, check=True):
        return subprocess.run([self.launchctl, *map(str, args)], check=check, timeout=130).returncode

    def swap(self, path, new_bytes):
        old_bytes = path.read_bytes() if path.exists() else None
        if old_bytes is not None:
            self("bootout", self.domain, path, check=False)
        tmp = path.with_name(path.name + ".new")
        tmp.write_bytes(new_bytes)
        tmp.replace(path)
        try:
            self("bootstrap", self.domain, path)
        except subprocess.CalledProcessError:
            if old_bytes is None:
                path.unlink()
                raise
            path.write_bytes(old_bytes)
            self("bootstrap", self.domain, path)
            raise InstallError("new run agent failed to load, previous agent restored")


def activate(root, agents, listen, launchd):
    check_root(root)
    if not staged(root):
        raise InstallError("stage the current supervisor files first")
    path = plist_path(agents)
    if not path.exists():
        raise InstallError("run agent is not installed; follow the host README first")
    backup = root / "backup" / (LABEL + ".plist")
    current = plistlib.loads(path.read_bytes())
    if str(root / "supervisor.py") not in current["ProgramArguments"]:
        backup.parent.mkdir(exist_ok=True, mode=0o700)
        shutil.copy2(path, backup)
    if not backup.exists():
        raise InstallError("no backup of the original run agent")
    require_idle(root)
    launchd.swap(path, plistlib.dumps(desired_plist(root, listen)))
    return dict(activated=True, revert=str(backup))


def revert(root, agents, launchd):
    check_root(root)
    backup = root / "backup" / (LABEL + ".plist")
    if not backup.exists():
        raise InstallError("no backup of the original run agent")
    original = plistlib.loads(backup.read_bytes())
    if any("supervisor.py" in str(a) for a in original["ProgramArguments"]):
        raise InstallError("backup is not the original host run agent")
    require_idle(root)
    launchd.swap(plist_path(agents), backup.read_bytes())
    return dict(reverted=True)


def main(argv=None, launchd=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("plan", "stage", "activate", "revert"))
    parser.add_argument("--root", type=Path, default=Path.home() / ".ultra-host")
    parser.add_argument("--agents", type=Path, default=Path.home() / "Library/LaunchAgents")
    parser.add_argument("--listen")
    parser.add_argument("--confirm", action="store_true")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    os.umask(0o077)
    if args.action in ("activate", "revert") and not args.confirm:
        raise InstallError(args.action + " restarts the host; pass --confirm")
    launchd = launchd or Launchd()
    if args.action == "plan":
        return plan(root, args.agents, args.listen)
    if args.action == "stage":
        return stage(root)
    if args.action == "activate":
        return activate(root, args.agents, args.listen, launchd)
    return revert(root, args.agents, launchd)


if __name__ == "__main__":
    import json

    try:
        print(json.dumps(main(), indent=2))
    except InstallError as error:
        raise SystemExit(str(error))
