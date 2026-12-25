import hashlib
import json
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from types import SimpleNamespace

HOST = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HOST))

import control  # noqa: E402
import supervisor as sup  # noqa: E402

FAKE_SERVER = r"""
import json, signal, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
body = sys.argv[2].encode()
# Simulate a wedged server: ignore SIGTERM and stop serving on SIGUSR1.
def wedge(*_):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    time.sleep(3600)
signal.signal(signal.SIGUSR1, wedge)
# Simulate a server that keeps serving but ignores SIGTERM on SIGUSR2.
signal.signal(signal.SIGUSR2, lambda *_: signal.signal(signal.SIGTERM, signal.SIG_IGN))
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/.well-known/t3/environment" else 404); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
"""


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def release(n, migration=10, protocol=3, digest="ok"):
    return dict(
        revision=f"{n:x}" * 40 if n < 16 else ("%040x" % n),
        digest=digest,
        serverVersion=f"0.0.{n}",
        databaseMigration=migration,
        orchestrationProtocolVersion=protocol,
    )


def short_tempdir(case):
    # Unix socket paths are limited to 104 bytes on macOS.
    temp = tempfile.TemporaryDirectory(prefix="ush-", dir="/tmp")
    case.addCleanup(temp.cleanup)
    return Path(temp.name)


ENV_ID = "env-test-0001"


class DeviceKey:
    """Test-only P-256 signer producing management proofs like the client runtime."""

    def __init__(self):
        self.d = secrets.randbelow(control._N - 1) + 1
        x, y = control._mul(self.d, control._G)
        self.jwk = dict(kty="EC", crv="P-256", x=control.b64url(x.to_bytes(32, "big")), y=control.b64url(y.to_bytes(32, "big")))
        self.thumbprint = control.jwk_thumbprint(self.jwk)

    def sign(self, message):
        e = int.from_bytes(hashlib.sha256(message).digest(), "big")
        while True:
            k = secrets.randbelow(control._N - 1) + 1
            r = control._mul(k, control._G)[0] % control._N
            s = pow(k, -1, control._N) * (e + r * self.d) % control._N
            if r and s:
                return r.to_bytes(32, "big") + s.to_bytes(32, "big")

    def proof(self, method, path, body=b"", env=ENV_ID, iat=None, jti=None, typ=control.PROOF_TYPE, base="https://host.example", **extra):
        header = dict(typ=typ, alg="ES256", jwk=self.jwk)
        claims = dict(htm=method, htu=base + path, iat=int(time.time()) if iat is None else iat,
                      jti=jti or secrets.token_hex(16), env=env, **extra)
        if method == "POST" and "bh" not in extra:
            claims["bh"] = control.b64url(hashlib.sha256(body).digest())
        signing = control.b64url(json.dumps(header).encode()) + "." + control.b64url(json.dumps(claims).encode())
        return signing + "." + control.b64url(self.sign(signing.encode()))

    def entry(self, capabilities=("status", "restart", "updates", "rollback"), expires_in=3600):
        now = int(time.time() * 1000)
        return dict(id="enr-" + self.thumbprint[:6], thumbprint=self.thumbprint, publicJwk=self.jwk, label="phone",
                    sessionId="sess-1", createdAt=now, expiresAt=now + expires_in * 1000, capabilities=list(capabilities))


def write_enrollments(directory, entries, env=ENV_ID):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    control.private_write(directory / "enrollments.json", dict(version=1, environmentId=env, updatedAt=0, enrollments=entries))


class FakeRuntime:
    """Spawns real simulated server children on loopback; never touches live state."""

    def __init__(self, test_dir):
        self.dir = test_dir
        self.port = free_port()
        self.h = SimpleNamespace(port=self.port)
        self.busy = False
        self.hung = None  # A child whose checks fail at once instead of waiting out the timeout.
        self.slow = None  # The same, but it still answers the patient check.
        self.fail_revisions = set()
        self.started = []
        self.snapshots = 0
        self.pruned = None
        self.restored = 0
        self.is_vacant = True
        self.management_dir = test_dir / "userdata" / "management"

    def start(self, release):
        if release["revision"] in self.fail_revisions:
            raise RuntimeError("readiness failed")
        child = subprocess.Popen(
            [sys.executable, "-I", "-c", FAKE_SERVER, str(self.port), json.dumps(dict(release, environmentId=ENV_ID))],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        for _ in range(100):
            if self.probe(child, release):
                self.started.append(release["revision"])
                return child
            time.sleep(0.05)
        child.kill()
        child.wait()
        raise RuntimeError("readiness failed")

    def probe(self, child, release):
        if child in (self.hung, self.slow) or child.poll() is not None:
            return False
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
                f"http://127.0.0.1:{self.port}/.well-known/t3/environment", timeout=0.5
            ) as r:
                return json.load(r)["revision"] == release["revision"]
        except (OSError, ValueError):
            return False

    def descriptor(self, timeout):
        return None if self.hung else sup.HostRuntime.descriptor(self, timeout)

    def idle(self):
        return not self.busy

    def verify(self, release):
        if release.get("digest") != "ok":
            raise ValueError("bad digest")

    def check_snapshot_space(self, migrating=False):
        pass

    def snapshot(self, migrating=False):
        self.snapshots += 1

    def vacant(self):
        return self.is_vacant

    def restore_desktop(self):
        self.restored += 1

    def prune(self, keep):
        self.pruned = set(keep)


class FastConfig(sup.Config):
    tick = 0.05
    probe_failures = 3
    stop_grace = 1.0
    kill_grace = 2.0
    crash_window = 60.0
    crash_limit = 3
    restart_backoff = 0.0
    defer_backoff = 0.0
