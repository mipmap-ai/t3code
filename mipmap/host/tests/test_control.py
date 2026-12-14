import http.client
import json
import os
import shutil
import socket
import subprocess
import time
import unittest
from unittest import mock

from helpers import ENV_ID, DeviceKey, FakeRuntime, FastConfig, control, free_port, release, short_tempdir, sup, write_enrollments

P = control.PREFIX


class VerifierTests(unittest.TestCase):
    def test_accepts_own_signatures_and_rejects_tampering(self):
        key = DeviceKey()
        x, y = control._jwk_point(key.jwk)
        sig = key.sign(b"hello")
        self.assertTrue(control.p256_verify(x, y, b"hello", sig))
        self.assertFalse(control.p256_verify(x, y, b"hellO", sig))
        self.assertFalse(control.p256_verify(x, y + 1, b"hello", sig))
        self.assertFalse(control.p256_verify(x, y, b"hello", bytes(64)))

    @unittest.skipUnless(shutil.which("openssl"), "openssl not installed")
    def test_matches_openssl(self):
        d = short_tempdir(self)
        run = lambda *a: subprocess.run(["openssl", *a], check=True, capture_output=True).stdout  # noqa: E731
        run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(d / "k.pem"))
        point = run("ec", "-in", str(d / "k.pem"), "-pubout", "-outform", "DER")[-64:]
        x, y = int.from_bytes(point[:32], "big"), int.from_bytes(point[32:], "big")
        (d / "m").write_bytes(b"management proof")
        der = run("dgst", "-sha256", "-sign", str(d / "k.pem"), str(d / "m"))
        # DER SEQUENCE { INTEGER r, INTEGER s }
        i = 2 if der[1] < 0x80 else 3
        rlen = der[i + 1]
        r = int.from_bytes(der[i + 2 : i + 2 + rlen], "big")
        j = i + 2 + rlen
        s = int.from_bytes(der[j + 2 : j + 2 + der[j + 1]], "big")
        raw = r.to_bytes(32, "big") + s.to_bytes(32, "big")
        self.assertTrue(control.p256_verify(x, y, b"management proof", raw))
        self.assertFalse(control.p256_verify(x, y, b"management proof!", raw))


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.root = short_tempdir(self)
        self.rt = FakeRuntime(self.root)
        self.s = sup.Supervisor(self.root, self.rt, FastConfig())
        for name, value in (("current", release(1)), ("armed", True), ("activated", release(1)), ("identity", ENV_ID)):
            self.s.write(name, value)
        self.addCleanup(self.s.stop_child, "test cleanup", True)
        self.s.handoff()
        self.key = DeviceKey()
        self.enroll(self.key.entry())
        self.auth = control.Authority(self.rt.management_dir / "enrollments.json", ENV_ID, self.root / "control")
        self.sock = self.root / "control" / "s.sock"
        self.tcp = ("127.0.0.1", free_port())
        servers = control.serve(self.s, self.auth, self.sock, self.tcp)
        self.addCleanup(control.shutdown, servers, self.sock)

    def enroll(self, *entries, env=ENV_ID):
        write_enrollments(self.rt.management_dir, list(entries), env)

    def http(self, method, path, body=b"", proof=None, key=None, address=None, **claims):
        key = key or self.key
        if proof is None:
            proof = key.proof(method, P + path if not path.startswith("/.well") else path, body, **claims)
        c = http.client.HTTPConnection(*(address or self.tcp), timeout=5)
        try:
            headers = {control.PROOF_HEADER: proof} if proof else {}
            c.request(method, path if path.startswith("/.well") else P + path, body=body or None, headers=headers)
            r = c.getresponse()
            return r.status, json.loads(r.read() or b"{}")
        finally:
            c.close()

    def post(self, path, payload, **kw):
        return self.http("POST", path, json.dumps(payload).encode(), **kw)

    def test_enrolled_device_reads_status_and_operates(self):
        status, body = self.http("GET", "/status")
        self.assertEqual((status, body["backend"]["state"], body["environmentId"]), (200, "running", ENV_ID))
        status, body = self.post("/updates", dict(requestId="r1", paused=True))
        self.assertEqual((status, body["updates"]["paused"]), (200, True))
        status, body = self.post("/restart", dict(requestId="r2", mode="when-idle"))
        self.assertEqual((status, body["accepted"], body["status"]["restart"]["status"]), (200, True, "waiting-for-idle"))
        status, body = self.post("/restart/cancel", dict(requestId="r3"))
        self.assertEqual((status, body["accepted"]), (200, True))

    def test_accepts_prefix_stripped_by_the_https_route(self):
        proof = self.key.proof("GET", P + "/status")
        c = http.client.HTTPConnection(*self.tcp, timeout=5)
        c.request("GET", "/v1/status", headers={control.PROOF_HEADER: proof})
        self.assertEqual(c.getresponse().status, 200)
        c.close()

    def test_missing_malformed_or_foreign_proofs_are_bare_401(self):
        self.assertEqual(self.http("GET", "/status", proof=""), (401, dict(error="unauthorized")))
        self.assertEqual(self.http("GET", "/status", proof="a.b.c")[0], 401)
        self.assertEqual(self.http("GET", "/status", key=DeviceKey())[0], 401)
        self.assertEqual(self.http("GET", "/status", typ="dpop+jwt")[0], 401)
        self.assertEqual(self.http("GET", "/status", env="env-other")[0], 401)
        good = self.key.proof("GET", P + "/status")
        h, c, s = good.split(".")
        claims = json.loads(control.unb64url(c))
        claims["env"] = "env-other"
        forged = ".".join((h, control.b64url(json.dumps(claims).encode()), s))
        self.assertEqual(self.http("GET", "/status", proof=forged)[0], 401)

    def test_proof_is_bound_to_method_path_and_body(self):
        self.assertEqual(self.http("GET", "/status", proof=self.key.proof("POST", P + "/status"))[0], 401)
        self.assertEqual(self.http("GET", "/status", proof=self.key.proof("GET", P + "/restart"))[0], 401)
        self.assertEqual(self.http("GET", "/status", proof=self.key.proof("GET", P + "/status?x=1"))[0], 401)
        body = json.dumps(dict(requestId="r1", paused=True)).encode()
        proof = self.key.proof("POST", P + "/updates", body)
        tampered = json.dumps(dict(requestId="r1", paused=False)).encode()
        self.assertEqual(self.http("POST", "/updates", tampered, proof=proof)[0], 401)
        self.assertFalse((self.root / "hold").exists())

    def test_replayed_and_stale_proofs_refused(self):
        proof = self.key.proof("GET", P + "/status")
        self.assertEqual(self.http("GET", "/status", proof=proof)[0], 200)
        self.assertEqual(self.http("GET", "/status", proof=proof)[0], 401)
        self.assertEqual(self.http("GET", "/status", iat=int(time.time()) - 120)[0], 401)
        self.assertEqual(self.http("GET", "/status", iat=int(time.time()) + 120)[0], 401)
        reloaded = control.Authority(self.rt.management_dir / "enrollments.json", ENV_ID, self.root / "control")
        with self.assertRaises(control.Refused):
            reloaded.authenticate("GET", "/status", {control.PROOF_HEADER: proof}, b"")

    def test_corrupt_replay_cache_fails_closed(self):
        proof = self.key.proof("GET", P + "/status", iat=int(time.time()) - 5)
        (self.root / "control/jti.json").write_text("{corrupt")
        reloaded = control.Authority(self.rt.management_dir / "enrollments.json", ENV_ID, self.root / "control")
        with self.assertRaises(control.Refused):
            reloaded.authenticate("GET", "/status", {control.PROOF_HEADER: proof}, b"")

    def test_capabilities_expiry_revocation_and_file_trust(self):
        reader = DeviceKey()
        expired = DeviceKey()
        self.enroll(self.key.entry(), reader.entry(capabilities=["status"]), expired.entry(expires_in=-1))
        self.assertEqual(self.http("GET", "/status", key=reader)[0], 200)
        self.assertEqual(self.post("/restart", dict(requestId="r", mode="when-idle"), key=reader), (403, dict(error="forbidden")))
        self.assertEqual(self.http("GET", "/status", key=expired)[0], 401)
        self.enroll(reader.entry())
        self.assertEqual(self.http("GET", "/status")[0], 401)
        self.enroll(self.key.entry(), env="env-other")
        self.assertEqual(self.http("GET", "/status")[0], 401)
        self.enroll(self.key.entry())
        os.chmod(self.rt.management_dir / "enrollments.json", 0o622)
        self.assertEqual(self.http("GET", "/status")[0], 401)
        (self.rt.management_dir / "enrollments.json").unlink()
        self.assertEqual(self.http("GET", "/status")[0], 401)

    def test_rate_limited_per_key(self):
        codes = [self.http("GET", "/status")[0] for _ in range(control.RATE_PER_MINUTE)]
        cached = (self.root / "control/jti.json").read_bytes()
        limited = self.key.proof("GET", P + "/status", jti="rate-limited-proof-0001")
        self.assertEqual(self.http("GET", "/status", proof=limited)[0], 429)
        self.assertEqual(codes.count(200), control.RATE_PER_MINUTE)
        self.assertNotIn("rate-limited-proof-0001", self.auth.jtis)
        self.assertEqual((self.root / "control/jti.json").read_bytes(), cached)

    def test_unknown_routes_large_bodies_and_arbitrary_commands_refused(self):
        self.assertEqual(self.post("/exec", dict(cmd="id"))[0], 404)
        self.assertEqual(self.http("GET", "/export")[0], 404)
        self.assertEqual(self.post("/restart", dict(requestId="r", mode="now", confirmation="restart-now", argv=["id"]))[0], 400)
        big = b"x" * 5000
        self.assertEqual(self.http("POST", "/restart", big)[0], 413)

    def test_local_socket_is_owner_only_and_serves_operator(self):
        for p in (self.root / "control", self.sock):
            self.assertEqual(p.stat().st_mode & 0o077, 0)
        status, body = control.local_request(self.sock, "GET", "/export")
        self.assertEqual(status, 200)
        self.assertIn("history", body)

    def raw(self, request, address=None):
        with socket.create_connection(address or self.tcp, timeout=5) as conn:
            conn.sendall(request)
            data = b""
            while chunk := conn.recv(4096):
                data += chunk
        return data

    def test_ambiguous_framing_is_refused_and_the_connection_closed(self):
        head = f"POST {P}/updates HTTP/1.1\r\nHost: x\r\n".encode()
        for framing in (
            b"Transfer-Encoding: chunked\r\n",
            b"Content-Length: 2\r\nContent-Length: 2\r\n",
            b"Content-Length: +2\r\n",
            b"Content-Length: 2, 2\r\n",
            b"Content-Length: -1\r\n",
        ):
            # The extra request after the body must never be parsed as a second request.
            reply = self.raw(head + framing + b"\r\n{}" + f"GET {P}/status HTTP/1.1\r\nHost: x\r\n\r\n".encode())
            self.assertTrue(reply.startswith(b"HTTP/1.1 400"), (framing, reply[:40]))
            self.assertEqual(reply.count(b"HTTP/1.1 "), 1, framing)
        reply = self.raw(head + b"Content-Length: 5000\r\n\r\n")
        self.assertTrue(reply.startswith(b"HTTP/1.1 413"))

    def test_stalled_clients_are_dropped(self):
        with mock.patch.object(control, "SOCKET_TIMEOUT", 0.3):
            tcp = ("127.0.0.1", free_port())
            servers = control.serve(self.s, self.auth, self.root / "control/t.sock", tcp)
        self.addCleanup(control.shutdown, servers, self.root / "control/t.sock")
        started = time.monotonic()
        reply = self.raw(f"POST {P}/updates HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n{{}}".encode(), tcp)
        self.assertEqual(reply, b"")
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(self.raw(b"GET", tcp), b"")

    def test_taken_port_keeps_the_socket_serving_and_binds_once_free(self):
        port = free_port()
        squatter = socket.socket()
        squatter.bind(("0.0.0.0", port))
        squatter.listen()
        sock = self.root / "control/c.sock"
        servers = control.serve(self.s, self.auth, sock, ("127.0.0.1", port))
        self.addCleanup(control.shutdown, servers, sock)
        self.assertEqual(control.local_request(sock, "GET", "/status")[0], 200)
        events = [e["summary"] for e in self.s.status()["recentEvents"] if e["kind"] == "error"]
        self.assertTrue(any(f"port {port} unavailable" in e for e in events), events)
        self.s.step()
        self.assertEqual(len([e for e in self.s.status()["recentEvents"] if e["kind"] == "error"]), 1)
        squatter.close()
        self.s.step()
        self.assertEqual(self.http("GET", "/status", address=("127.0.0.1", port))[0], 200)
        self.assertIn("listener", [e["kind"] for e in self.s.status()["recentEvents"]])

    def test_refuses_non_loopback_listener_and_second_owner(self):
        with self.assertRaises(ValueError):
            control.serve(self.s, self.auth, self.root / "control/t.sock", ("0.0.0.0", free_port()))
        with self.assertRaises(RuntimeError):
            control.serve(self.s, self.auth, self.sock)


if __name__ == "__main__":
    unittest.main()
