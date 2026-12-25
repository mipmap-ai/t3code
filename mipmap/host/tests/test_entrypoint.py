"""Runs the deployable supervisor.py as a process against a simulated host.py."""

import http.client
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import unittest

from helpers import ENV_ID, FAKE_SERVER, HOST, DeviceKey, control, free_port, release, short_tempdir, write_enrollments

FAKE_HOST = """import json, subprocess, sys, time, urllib.request
from pathlib import Path
root = Path(__file__).resolve().parent
data = root / "profile" / "userdata"
old = root / "none.app"
PORT = {port}
SERVER = {server!r}
def _get():
    with urllib.request.build_opener(urllib.request.ProxyHandler({{}})).open(f"http://127.0.0.1:{{PORT}}/.well-known/t3/environment", timeout=0.5) as r:
        return json.load(r)
def ready(p, r):
    try:
        return p.poll() is None and _get()["revision"] == r["revision"]
    except (OSError, ValueError):
        return False
def start(r):
    p = subprocess.Popen([sys.executable, "-I", "-c", SERVER, str(PORT), json.dumps(r)])
    for _ in range(100):
        if ready(p, r):
            return p
        time.sleep(0.05)
    p.kill(); p.wait(); raise RuntimeError("readiness failed")
def idle(): return not (root / "busy").exists()
def verify(r):
    if r.get("digest") != "ok": raise ValueError("bad digest")
def check_snapshot_space(migrating=False): pass
def snapshot(migrating=False): pass
def vacant(): return True
"""


def host_dir(case):
    root = short_tempdir(case)
    for name in ("supervisor.py", "control.py"):
        shutil.copy(HOST / name, root / name)
    (root / "host.py").write_text(FAKE_HOST.format(port=free_port(), server=FAKE_SERVER))
    for name, value in (("current", release(1)), ("activated", release(1)), ("armed", True), ("identity", ENV_ID)):
        (root / name).write_text(json.dumps(value))
    return root


def cli(root, *args):
    return subprocess.run([sys.executable, "-B", str(root / "supervisor.py"), *args], capture_output=True, text=True, timeout=30)


class EntrypointTests(unittest.TestCase):
    def test_bad_listen_options_exit_with_usage(self):
        root = host_dir(self)
        for args in (["--listen"], ["--listen", "nope"], ["--listen", "0.0.0.0:3775"], ["--listen", "127.0.0.1:99999"], ["--bogus"]):
            r = cli(root, "run", *args)
            self.assertNotEqual(r.returncode, 0, args)
            self.assertIn("usage", r.stderr, args)
            self.assertNotIn("Traceback", r.stderr, args)
        self.assertFalse((root / "control").exists())

    def test_taken_listen_port_keeps_backend_and_cli_running(self):
        root = host_dir(self)
        squatter = socket.socket()
        self.addCleanup(squatter.close)
        squatter.bind(("0.0.0.0", 0))
        squatter.listen()
        port = squatter.getsockname()[1]
        proc = subprocess.Popen(
            [sys.executable, "-B", str(root / "supervisor.py"), "run", "--listen", f"127.0.0.1:{port}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: proc.poll() is None and (proc.kill(), proc.wait()))
        status = None
        for _ in range(200):
            r = cli(root, "status")
            if r.returncode == 0 and json.loads(r.stdout)["backend"]["state"] == "running":
                status = json.loads(r.stdout)
                break
            time.sleep(0.05)
        self.assertIsNotNone(status)
        self.assertIsNone(proc.poll())
        self.assertTrue(any(f"port {port} unavailable" in e["summary"] for e in status["recentEvents"]))
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(30), 0)

    def test_service_cli_remote_proof_and_shutdown(self):
        root = host_dir(self)
        key = DeviceKey()
        write_enrollments(root / "profile/userdata/management", [key.entry()])
        listen = ("127.0.0.1", free_port())
        proc = subprocess.Popen(
            [sys.executable, "-B", str(root / "supervisor.py"), "run", "--listen", f"{listen[0]}:{listen[1]}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: proc.poll() is None and (proc.kill(), proc.wait()))

        def cli(*args, check=True):
            r = subprocess.run([sys.executable, "-B", str(root / "supervisor.py"), *args], capture_output=True, text=True, timeout=30)
            if check:
                self.assertEqual(r.returncode, 0, r.stderr)
                return json.loads(r.stdout)
            return r

        for _ in range(200):
            if (root / "control/supervisor.sock").exists() and cli("status", check=False).returncode == 0:
                if cli("status")["backend"]["state"] == "running":
                    break
            time.sleep(0.05)
        status = cli("status")
        self.assertEqual(status["backend"]["state"], "running")
        child_pid = status["backend"]["pid"]
        published = json.loads((root / "profile/userdata/management/supervisor-status.json").read_text())
        self.assertEqual(published["environmentId"], ENV_ID)

        second = subprocess.run([sys.executable, "-B", str(root / "supervisor.py"), "run", "--no-listen"], capture_output=True, timeout=10)
        self.assertNotEqual(second.returncode, 0)

        self.assertNotEqual(cli("restart", "--now", check=False).returncode, 0)
        self.assertTrue(cli("restart", "--now", "--yes")["accepted"])
        for _ in range(100):
            st = cli("status")
            if st["backend"]["pid"] not in (None, child_pid) and st["backend"]["state"] == "running":
                break
            time.sleep(0.05)
        self.assertNotEqual(cli("status")["backend"]["pid"], child_pid)
        self.assertTrue(cli("pause")["updates"]["paused"])
        self.assertFalse(cli("resume")["updates"]["paused"])

        c = http.client.HTTPConnection(*listen, timeout=5)
        c.request("GET", control.PREFIX + "/status", headers={control.PROOF_HEADER: key.proof("GET", control.PREFIX + "/status")})
        r = c.getresponse()
        self.assertEqual((r.status, json.loads(r.read())["backend"]["state"]), (200, "running"))
        c.close()

        restarted = cli("status")["backend"]["pid"]
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(30), 0)
        self.assertFalse((root / "control/supervisor.sock").exists())
        with self.assertRaises(ProcessLookupError):
            for _ in range(50):
                os.kill(restarted, 0)
                time.sleep(0.05)


if __name__ == "__main__":
    unittest.main()
