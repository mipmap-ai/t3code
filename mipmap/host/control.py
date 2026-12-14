"""Maintenance transport for the Ultra host supervisor (stdlib only).

Implements the supervisor half of the management protocol in
packages/contracts/src/ultraServerDashboard.ts: loopback HTTP under
/.well-known/t3/management/v1, every request authorized by an ES256 proof from
a device key the server enrolled in <userdata>/management/enrollments.json.
A separate owner-only Unix socket serves the local operator CLI.
"""

import base64
import errno
import hashlib
import http.client
import json
import os
import re
import socket
import socketserver
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

PROTOCOL_VERSION = 1
PREFIX = "/.well-known/t3/management/v1"
PROOF_HEADER = "T3-Management-Proof"
PROOF_TYPE = "t3-management+jwt"
SKEW = 60
JTI_RETENTION = 300
MAX_JTIS = 10000
MAX_BODY = 4096
SOCKET_TIMEOUT = 10
RATE_PER_MINUTE = 30
LOOPBACK = frozenset({"127.0.0.1", "::1"})
_JTI = re.compile(r"[A-Za-z0-9_-]{16,64}")
_LENGTH = re.compile(r"[0-9]{1,6}")

ROUTES = {
    ("GET", "/status"): "status",
    ("POST", "/restart"): "restart",
    ("POST", "/restart/cancel"): "restart",
    ("POST", "/updates"): "updates",
    ("POST", "/rollback"): "rollback",
}
LOCAL_ROUTES = {("GET", "/export"): "status"}


class Refused(Exception):
    def __init__(self, status, error, reason=None):
        super().__init__(error)
        self.status = status
        self.body = dict(error=error) if reason is None else dict(error=error, reason=reason)


UNAUTHORIZED = (401, "unauthorized")


# P-256 ECDSA verification. Only public data is processed, so constant time is not required.
_P = 2**256 - 2**224 + 2**192 + 2**96 - 1
_B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B
_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
_G = (
    0x6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296,
    0x4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5,
)


def _add(p1, p2):
    if p1 is None:
        return p2
    if p2 is None:
        return p1
    (x1, y1), (x2, y2) = p1, p2
    if x1 == x2 and (y1 + y2) % _P == 0:
        return None
    if p1 == p2:
        m = (3 * x1 * x1 - 3) * pow(2 * y1, -1, _P) % _P
    else:
        m = (y2 - y1) * pow(x2 - x1, -1, _P) % _P
    x3 = (m * m - x1 - x2) % _P
    return x3, (m * (x1 - x3) - y1) % _P


def _mul(k, point):
    result = None
    while k:
        if k & 1:
            result = _add(result, point)
        point = _add(point, point)
        k >>= 1
    return result


def on_curve(x, y):
    return 0 <= x < _P and 0 <= y < _P and (y * y - (x * x * x - 3 * x + _B)) % _P == 0


def p256_verify(x, y, message, signature):
    if len(signature) != 64 or not on_curve(x, y):
        return False
    r = int.from_bytes(signature[:32], "big")
    s = int.from_bytes(signature[32:], "big")
    if not (0 < r < _N and 0 < s < _N):
        return False
    e = int.from_bytes(hashlib.sha256(message).digest(), "big")
    w = pow(s, -1, _N)
    point = _add(_mul(e * w % _N, _G), _mul(r * w % _N, (x, y)))
    return point is not None and point[0] % _N == r


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64url(text):
    if not isinstance(text, str) or not re.fullmatch(r"[A-Za-z0-9_-]*", text):
        raise ValueError("bad base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def jwk_thumbprint(jwk):
    canonical = json.dumps(
        dict(crv=jwk["crv"], kty=jwk["kty"], x=jwk["x"], y=jwk["y"]),
        separators=(",", ":"),
        sort_keys=True,
    )
    return b64url(hashlib.sha256(canonical.encode()).digest())


def _jwk_point(jwk):
    if not isinstance(jwk, dict) or jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        raise ValueError("unsupported key")
    x, y = unb64url(jwk["x"]), unb64url(jwk["y"])
    if len(x) != 32 or len(y) != 32:
        raise ValueError("bad key")
    return int.from_bytes(x, "big"), int.from_bytes(y, "big")


def _owner_only(path, kind):
    info = path.lstat()
    if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise PermissionError(f"{path.name} must be owned by this user and not writable by others")


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    _owner_only(path, stat.S_ISDIR)
    os.chmod(path, 0o700)


def private_write(path, value):
    tmp = path.with_name(path.name + ".new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(value, f)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


class Authority:
    """Verifies management proofs against the server-written enrollment file."""

    def __init__(self, enrollments_path, environment_id, state_dir, clock=time.time):
        self.enrollments_path = Path(enrollments_path)
        self.environment_id = environment_id
        self.clock = clock
        self.lock = threading.Lock()
        private_dir(Path(state_dir))
        self.jti_path = Path(state_dir) / "jti.json"
        try:
            loaded = json.loads(self.jti_path.read_text())
            if not isinstance(loaded, dict):
                raise ValueError
            self.floor = 0
        except FileNotFoundError:
            loaded, self.floor = {}, 0
        except (OSError, ValueError):
            # Unreadable replay cache: only accept proofs issued after this start.
            loaded, self.floor = {}, int(clock())
        self.jtis = loaded
        self.rates = {}

    def _enrollments(self):
        try:
            _owner_only(self.enrollments_path.parent, stat.S_ISDIR)
            _owner_only(self.enrollments_path, stat.S_ISREG)
            data = json.loads(self.enrollments_path.read_text())
        except (OSError, ValueError):
            raise Refused(*UNAUTHORIZED)
        if (
            not isinstance(data, dict)
            or data.get("version") != 1
            or not self.environment_id
            or data.get("environmentId") != self.environment_id
            or not isinstance(data.get("enrollments"), list)
        ):
            raise Refused(*UNAUTHORIZED)
        return data["enrollments"]

    def authenticate(self, method, route, headers, body):
        """Returns the enrollment id, or raises Refused. Every failure is a bare 401."""
        token = headers.get(PROOF_HEADER) or ""
        try:
            encoded_header, encoded_claims, encoded_sig = token.split(".")
            header = json.loads(unb64url(encoded_header))
            claims = json.loads(unb64url(encoded_claims))
            signature = unb64url(encoded_sig)
            if header.get("typ") != PROOF_TYPE or header.get("alg") != "ES256":
                raise ValueError
            x, y = _jwk_point(header.get("jwk"))
            thumbprint = jwk_thumbprint(header["jwk"])
        except (ValueError, KeyError, TypeError, AttributeError):
            raise Refused(*UNAUTHORIZED)
        now = self.clock()
        entry = next(
            (e for e in self._enrollments() if isinstance(e, dict) and e.get("thumbprint") == thumbprint),
            None,
        )
        if entry is None or not isinstance(entry.get("expiresAt"), int) or entry["expiresAt"] <= now * 1000:
            raise Refused(*UNAUTHORIZED)
        if not p256_verify(x, y, f"{encoded_header}.{encoded_claims}".encode(), signature):
            raise Refused(*UNAUTHORIZED)
        try:
            htu = urlsplit(claims["htu"])
            iat = claims["iat"]
            jti = claims["jti"]
            valid = (
                claims["htm"] == method
                and htu.scheme in ("http", "https")
                and htu.path == PREFIX + route
                and not htu.query
                and not htu.fragment
                and isinstance(iat, int)
                and abs(now - iat) <= SKEW
                and iat >= self.floor
                and isinstance(jti, str)
                and _JTI.fullmatch(jti)
                and claims.get("env") == self.environment_id
                and (method != "POST" or claims.get("bh") == b64url(hashlib.sha256(body).digest()))
            )
        except (KeyError, TypeError, ValueError):
            valid = False
        if not valid:
            raise Refused(*UNAUTHORIZED)
        capability = ROUTES[(method, route)]
        with self.lock:
            self.jtis = {j: t for j, t in self.jtis.items() if t >= now - JTI_RETENTION}
            if jti in self.jtis:
                raise Refused(*UNAUTHORIZED)
            # Rate-limit before the replay cache grows or hits the disk.
            window = [t for t in self.rates.get(thumbprint, []) if t > now - 60]
            if len(window) >= RATE_PER_MINUTE:
                self.rates[thumbprint] = window
                raise Refused(429, "rate-limited")
            if len(self.jtis) >= MAX_JTIS:
                raise Refused(*UNAUTHORIZED)
            self.rates[thumbprint] = window + [now]
            self.jtis[jti] = int(now)
            private_write(self.jti_path, self.jtis)
        if capability not in (entry.get("capabilities") or []):
            raise Refused(403, "forbidden")
        return entry.get("id") or thumbprint[:8]


def route_of(path):
    path = path.split("?", 1)[0]
    # The host's HTTPS route may forward with or without its mount prefix.
    if path.startswith(PREFIX + "/"):
        return path[len(PREFIX) :]
    if path.startswith("/v1/"):
        return path[3:]
    return None


def dispatch(supervisor, authority, method, path, headers, body, local):
    route = route_of(path)
    routes = {**ROUTES, **LOCAL_ROUTES} if local else ROUTES
    if route is None or (method, route) not in routes:
        raise Refused(404, "not-found")
    principal = "local" if local else authority.authenticate(method, route, headers, body)
    payload = {}
    if method == "POST":
        try:
            payload = json.loads(body or b"{}")
        except ValueError:
            raise Refused(400, "bad-request")
        if not isinstance(payload, dict):
            raise Refused(400, "bad-request")
    if route == "/status":
        return supervisor.status()
    if route == "/export":
        return supervisor.export()
    return supervisor.command(route, payload, principal)


def _body_length(headers):
    """Content-Length as an int, or raises Refused for framing the server won't guess at."""
    if headers.get("Transfer-Encoding") is not None:
        raise Refused(400, "bad-request")
    values = headers.get_all("Content-Length") or []
    if not values:
        return 0
    if len(values) != 1 or not _LENGTH.fullmatch(values[0]):
        raise Refused(400, "bad-request")
    length = int(values[0])
    if length > MAX_BODY:
        raise Refused(413, "bad-request")
    return length


def handler(supervisor, authority, local):
    class Handler(BaseHTTPRequestHandler):
        server_version = "UltraSupervisor"
        sys_version = ""
        protocol_version = "HTTP/1.1"
        # Applied to the connection socket, so a stalled client can't pin a thread.
        timeout = SOCKET_TIMEOUT

        def log_message(self, *_):
            pass

        def _reply(self, status, value):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if not local:
                self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(data)

        def _handle(self, method):
            try:
                length = _body_length(self.headers)
            except Refused as refused:
                # Unknown framing leaves unread bytes on the socket, so never reuse it.
                self.close_connection = True
                return self._reply(refused.status, refused.body)
            try:
                body = self.rfile.read(length) if length else b""
            except OSError:
                body = None
            if body is None or len(body) != length:
                # Timed out or hung up mid-body: drop the connection without a reply.
                self.close_connection = True
                return
            try:
                self._reply(200, dispatch(supervisor, authority, method, self.path, self.headers, body, local))
            except Refused as refused:
                self._reply(refused.status, refused.body)
            except ValueError:
                self._reply(400, dict(error="bad-request"))
            except Exception:
                self._reply(500, dict(error="internal"))

        def do_GET(self):
            self._handle("GET")

        def do_POST(self):
            self._handle("POST")

        def do_OPTIONS(self):
            if self.headers.get("Transfer-Encoding") is not None or (self.headers.get("Content-Length") or "0") != "0":
                self.close_connection = True
                return self._reply(400, dict(error="bad-request"))
            if local:
                return self._reply(404, dict(error="not-found"))
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, " + PROOF_HEADER)
            self.send_header("Content-Length", "0")
            self.end_headers()

    return Handler


class _UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class _TcpServer(ThreadingHTTPServer):
    daemon_threads = True
    # HTTPServer sets SO_REUSEADDR, which on macOS lets this bind succeed beside a
    # wildcard listener on the same port. Bind exclusively so a conflict is visible.
    allow_reuse_address = False


class _Tcp6Server(_TcpServer):
    address_family = socket.AF_INET6


class Listener:
    """The optional loopback listener. A bind failure is recorded and retried, never fatal."""

    def __init__(self, address, supervisor, authority):
        if address[0] not in LOOPBACK:
            raise ValueError("the maintenance listener only binds loopback")
        self.address = address
        self.supervisor = supervisor
        self.authority = authority
        self.server = None
        self.error = None

    def ensure(self):
        if self.server is not None:
            return True
        cls = _Tcp6Server if ":" in self.address[0] else _TcpServer
        try:
            server = cls(self.address, handler(self.supervisor, self.authority, False))
        except OSError as error:
            if self.error != error.errno:
                name = errno.errorcode.get(error.errno, "OSError")
                self.supervisor.record("error", f"maintenance port {self.address[1]} unavailable ({name}), retrying")
            self.error = error.errno
            return False
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.server = server
        if self.error is not None:
            self.supervisor.record("listener", f"maintenance port {self.address[1]} bound")
        self.error = None
        return True

    def shutdown(self):
        if self.server is not None:
            self.server.shutdown()

    def server_close(self):
        if self.server is not None:
            self.server.server_close()
            self.server = None


def _claim_socket(path):
    if not path.exists() and not path.is_symlink():
        return
    if not stat.S_ISSOCK(path.lstat().st_mode):
        raise RuntimeError("control socket path is not a socket")
    probe = socket.socket(socket.AF_UNIX)
    try:
        probe.connect(str(path))
    except OSError:
        path.unlink()
        return
    finally:
        probe.close()
    raise RuntimeError("another supervisor owns the control socket")


def serve(supervisor, authority, socket_path, tcp=None):
    """Start the operator socket and optional loopback listener on daemon threads.

    The listener is optional: if its port is taken the socket still serves and the
    supervisor retries the bind on every tick.
    """
    socket_path = Path(socket_path)
    listener = None if tcp is None else Listener(tcp, supervisor, authority)
    private_dir(socket_path.parent)
    _claim_socket(socket_path)
    previous = os.umask(0o177)
    try:
        unix = _UnixServer(str(socket_path), handler(supervisor, authority, True))
    finally:
        os.umask(previous)
    os.chmod(socket_path, 0o600)
    threading.Thread(target=unix.serve_forever, daemon=True).start()
    servers = [unix]
    if listener is not None:
        listener.ensure()
        supervisor.hooks.append(listener.ensure)
        servers.append(listener)
    return servers


def shutdown(servers, socket_path=None):
    for server in servers:
        server.shutdown()
        server.server_close()
    if socket_path is not None:
        Path(socket_path).unlink(missing_ok=True)


class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__("localhost", timeout=timeout)
        self.unix_path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.unix_path)


def local_request(socket_path, method, route, payload=None, timeout=10):
    body = b"" if payload is None else json.dumps(payload).encode()
    connection = _UnixConnection(socket_path, timeout)
    try:
        connection.request(
            method,
            PREFIX + route,
            body=body or None,
            headers={"Content-Type": "application/json"} if body else {},
        )
        response = connection.getresponse()
        return response.status, json.loads(response.read() or b"{}")
    finally:
        connection.close()
