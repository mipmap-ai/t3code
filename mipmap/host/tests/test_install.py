import json
import os
import plistlib
import stat
import subprocess
import sys
import unittest

from helpers import HOST, short_tempdir

sys.path.insert(0, str(HOST))
import install  # noqa: E402

FAKE_HOST = """from pathlib import Path
root = Path(__file__).resolve().parent
def idle():
    return not (root / "busy").exists()
"""

FAKE_JOBS = """import jobhelper  # noqa: F401
def job(label, command, directory, keep=True):
    return dict(Label=label, ProgramArguments=["/opt/homebrew/bin/python3", "-B", *map(str, command)],
                WorkingDirectory=str(directory), KeepAlive=keep)
"""

FAKE_LAUNCHCTL = """#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls"
case "$1" in bootstrap) grep -q supervisor "$3" && [ -e "$(dirname "$0")/fail-new" ] && exit 5;; esac
exit 0
"""


class InstallTests(unittest.TestCase):
    def setUp(self):
        base = short_tempdir(self).resolve()
        self.root = base / "host"
        self.agents = base / "agents"
        self.bin = base / "bin"
        for d in (self.root, self.agents, self.bin):
            d.mkdir()
        (self.root / "host.py").write_text(FAKE_HOST)
        (self.root / "jobs.py").write_text(FAKE_JOBS)
        (self.root / "jobhelper.py").write_text("VALUE = 1\n")
        for name in ("smoke.py", "current", "identity"):
            (self.root / name).write_text("{}")
        self.original = dict(Label=install.LABEL, ProgramArguments=["python3", "-B", str(self.root / "host.py"), "run"])
        self.plist = self.agents / (install.LABEL + ".plist")
        self.plist.write_bytes(plistlib.dumps(self.original))
        launchctl = self.bin / "launchctl"
        launchctl.write_text(FAKE_LAUNCHCTL)
        launchctl.chmod(0o700)
        self.launchd = install.Launchd(str(launchctl))

    def run_install(self, *args):
        return install.main([*args, "--root", str(self.root), "--agents", str(self.agents)], launchd=self.launchd)

    def calls(self):
        p = self.bin / "calls"
        return p.read_text().splitlines() if p.exists() else []

    def program(self):
        return plistlib.loads(self.plist.read_bytes())["ProgramArguments"]

    def test_plan_changes_nothing(self):
        before = sorted(p.name for p in self.root.iterdir())
        result = self.run_install("plan", "--listen", "127.0.0.1:3790")
        self.assertEqual(result["stage"], list(install.FILES))
        self.assertEqual(result["activateTo"][-2:], ["--listen", "127.0.0.1:3790"])
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), before)
        self.assertEqual(self.calls(), [])

    def test_plan_under_plain_python_writes_no_bytecode(self):
        def tree():
            return {str(p): (p.stat().st_mtime_ns, p.stat().st_size) for d in (self.root, self.agents) for p in d.rglob("*")}

        before = tree()
        env = {k: v for k, v in os.environ.items() if k != "PYTHONDONTWRITEBYTECODE"}
        result = subprocess.run(
            [sys.executable, str(HOST / "install.py"), "plan", "--root", str(self.root), "--agents", str(self.agents)],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["stage"], list(install.FILES))
        self.assertEqual(tree(), before)
        self.assertFalse(any(self.root.rglob("__pycache__")))

    def test_stage_activate_upgrade_and_revert(self):
        self.run_install("stage")
        for name in install.FILES:
            self.assertEqual(stat.S_IMODE((self.root / name).stat().st_mode), 0o600)
        self.assertEqual(self.calls(), [])
        with self.assertRaises(install.InstallError):
            self.run_install("activate")
        self.run_install("activate", "--confirm")
        self.assertEqual(self.program()[-2:], [str(self.root / "supervisor.py"), "run"])
        self.assertEqual([c.split()[0] for c in self.calls()], ["bootout", "bootstrap"])
        backup = plistlib.loads((self.root / "backup" / (install.LABEL + ".plist")).read_bytes())
        self.assertEqual(backup, self.original)

        (self.root / "supervisor.py").write_text("# older build\n")
        self.run_install("stage")
        self.assertTrue(install.staged(self.root))
        self.assertTrue(any((p / "supervisor.py").exists() for p in (self.root / "backup").glob("supervisor-*")))
        self.run_install("activate", "--confirm", "--listen", "127.0.0.1:3790")
        self.assertEqual(self.program()[-2:], ["--listen", "127.0.0.1:3790"])
        backup = plistlib.loads((self.root / "backup" / (install.LABEL + ".plist")).read_bytes())
        self.assertEqual(backup, self.original)

        self.run_install("revert", "--confirm")
        self.assertEqual(plistlib.loads(self.plist.read_bytes()), self.original)

    def test_refuses_while_busy_unstaged_or_public(self):
        with self.assertRaises(install.InstallError):
            self.run_install("activate", "--confirm")
        self.run_install("stage")
        (self.root / "busy").touch()
        with self.assertRaises(install.InstallError):
            self.run_install("activate", "--confirm")
        self.assertEqual(self.program(), self.original["ProgramArguments"])
        (self.root / "busy").unlink()
        for listen in ("0.0.0.0:3790", "127.0.0.1:70000", "127.0.0.1:"):
            with self.assertRaises(install.InstallError):
                self.run_install("activate", "--confirm", "--listen", listen)
        self.assertEqual(self.calls(), [])

    def test_failed_bootstrap_restores_previous_agent(self):
        self.run_install("stage")
        (self.bin / "fail-new").touch()
        with self.assertRaises(install.InstallError):
            self.run_install("activate", "--confirm")
        self.assertEqual(plistlib.loads(self.plist.read_bytes()), self.original)
        self.assertEqual([c.split()[0] for c in self.calls()], ["bootout", "bootstrap", "bootstrap"])

    def test_refuses_foreign_directory(self):
        (self.root / "identity").unlink()
        with self.assertRaises(install.InstallError):
            self.run_install("stage")
        self.assertFalse((self.root / "supervisor.py").exists())


if __name__ == "__main__":
    unittest.main()
