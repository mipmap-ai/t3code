import json
import os
import signal
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import Mock

from helpers import ENV_ID, FakeRuntime, FastConfig, control, release, short_tempdir, sup


def make_supervisor(case):
    root = short_tempdir(case)
    rt = FakeRuntime(root)
    s = sup.Supervisor(root, rt, FastConfig())
    s.write("current", release(1))
    s.write("armed", True)
    s.write("activated", release(1))
    s.write("identity", ENV_ID)
    case.addCleanup(s.stop_child, "test cleanup", force=True)
    return root, rt, s


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.root, self.rt, self.s = make_supervisor(self)
        self.awake = 0
        self.s.monotonic = lambda: self.awake
        self.assertTrue(self.s.handoff())

    def cmd(self, route, **body):
        body.setdefault("requestId", "req-" + os.urandom(6).hex())
        return self.s.command(route, body, "test-device")

    def refused(self, status, reason, route, **body):
        with self.assertRaises(control.Refused) as ctx:
            self.cmd(route, **body)
        self.assertEqual(ctx.exception.status, status)
        if reason:
            self.assertEqual(ctx.exception.body.get("reason", ctx.exception.body["error"]), reason)

    def restart_now(self):
        return self.cmd("/restart", mode="now", confirmation="restart-now")

    def wedge(self):
        os.kill(self.s.child.pid, signal.SIGUSR1)

    def tick(self, checks, seconds=15):
        """Run some checks with this much awake time before each."""
        for _ in range(checks):
            self.awake += seconds
            self.s.step()

    def hang(self, checks, seconds=15):
        self.rt.hung = self.s.child
        self.tick(checks, seconds)

    def crash(self, times):
        for _ in range(times):
            self.s.child.kill()
            self.s.child.wait()
            self.s.step()

    def update(self):
        self.s.write("pending", release(2))
        self.s.step()
        self.assertEqual(self.s.read("current"), release(2))

    def restart_supervisor(self):
        self.s.stop_child("supervisor restart", force=True)
        self.s = sup.Supervisor(self.root, self.rt, FastConfig())
        self.s.monotonic = lambda: self.awake
        self.addCleanup(self.s.stop_child, "test cleanup", force=True)
        self.assertTrue(self.s.handoff())

    def summaries(self, kind):
        return [e["summary"] for e in self.s.history(1000) if e["kind"] == kind]

    def test_status_matches_contract_shape(self):
        self.s.step()
        st = self.s.status()
        self.assertEqual(set(st), {"protocolVersion", "supervisorVersion", "environmentId", "reportedAt", "backend", "restart", "updates", "recentEvents"})
        self.assertEqual((st["protocolVersion"], st["environmentId"]), (1, ENV_ID))
        self.assertEqual(st["backend"]["state"], "running")
        self.assertEqual(st["backend"]["consecutiveProbeFailures"], 0)
        self.assertIsInstance(st["backend"]["probeLatencyMs"], int)
        self.assertGreater(st["backend"]["startedAt"], 10**12)
        self.assertEqual(st["restart"], dict(status="none", mode=None, requestedAt=None, requestId=None))
        self.assertEqual(st["updates"]["currentRevision"], release(1)["revision"])
        self.assertEqual(st["updates"]["blockedReason"], None)
        self.assertTrue(all(set(e) == {"at", "kind", "summary"} for e in st["recentEvents"]))
        self.assertEqual(self.rt.snapshots, 0)

    def test_publishes_owner_only_status_for_the_backend(self):
        self.s.step()
        path = self.rt.management_dir / "supervisor-status.json"
        self.assertEqual(json.loads(path.read_text())["backend"]["state"], "running")
        self.assertEqual(path.stat().st_mode & 0o077, 0)
        self.assertEqual(self.rt.management_dir.stat().st_mode & 0o077, 0)

    def test_first_activation_snapshots_and_failed_start_restores_desktop(self):
        root, rt, s = make_supervisor(self)
        (root / "activated").unlink()
        rt.fail_revisions.add(release(1)["revision"])
        self.assertEqual(s.status()["backend"]["state"], "starting")
        with self.assertRaises(RuntimeError):
            s.handoff()
        self.assertEqual((rt.snapshots, rt.restored), (1, 1))
        self.assertFalse((root / "armed").exists())

    def test_mutations_before_handoff_report_starting(self):
        _, _, s = make_supervisor(self)
        with self.assertRaises(control.Refused) as ctx:
            s.command("/restart", dict(requestId="r1", mode="when-idle"), "x")
        self.assertEqual(ctx.exception.status, 503)

    def test_restart_when_idle_waits_and_can_be_cancelled(self):
        self.rt.busy = True
        r = self.cmd("/restart", mode="when-idle")
        self.assertTrue(r["accepted"])
        self.assertEqual(r["status"]["restart"]["status"], "waiting-for-idle")
        self.refused(409, "busy", "/restart", mode="when-idle")
        old = self.s.child
        self.s.step()
        self.assertIs(self.s.child, old)
        self.assertTrue(self.cmd("/restart/cancel")["accepted"])
        self.assertFalse(self.cmd("/restart/cancel")["accepted"])
        self.rt.busy = False
        self.s.step()
        self.assertIs(self.s.child, old)

        self.cmd("/restart", mode="when-idle")
        self.s.step()
        self.assertIsNot(self.s.child, old)
        self.assertIsNotNone(old.poll())
        self.assertEqual(self.s.status()["restart"]["status"], "none")

    def test_restart_now_requires_explicit_confirmation(self):
        self.rt.busy = True
        self.refused(400, "bad-request", "/restart", mode="now")
        self.refused(400, "bad-request", "/restart", mode="now", confirmation="yes")
        self.refused(400, "bad-request", "/restart", mode="when-idle", confirmation="restart-now")
        old = self.s.child
        self.assertEqual(self.restart_now()["status"]["restart"]["status"], "restarting")
        self.refused(409, "busy", "/restart", mode="now", confirmation="restart-now")
        self.s.step()
        self.assertIsNotNone(old.poll())
        self.assertEqual(self.s.status()["backend"]["state"], "running")

    def test_request_id_is_idempotent(self):
        body = dict(requestId="same", mode="now", confirmation="restart-now")
        first = self.s.command("/restart", dict(body), "d")
        self.assertEqual(self.s.command("/restart", dict(body), "d"), first)
        old = self.s.child
        self.s.step()
        new = self.s.child
        self.s.command("/restart", dict(body), "d")
        self.s.step()
        self.assertIsNot(new, old)
        self.assertIs(self.s.child, new)

    def test_rejects_unknown_fields_and_shapes(self):
        self.refused(400, "bad-request", "/restart", mode="now", confirmation="restart-now", argv=["sh"])
        self.refused(400, "bad-request", "/restart", mode="reboot")
        self.refused(400, "bad-request", "/updates", paused="yes")
        with self.assertRaises(control.Refused):
            self.s.command("/restart", dict(mode="now"), "d")

    def test_pause_and_resume_use_the_host_hold_file(self):
        self.s.write("pending", release(2))
        st = self.cmd("/updates", paused=True)
        self.assertTrue(st["updates"]["paused"])
        self.assertEqual(st["updates"]["blockedReason"], "hold")
        self.assertTrue((self.root / "hold").exists())
        self.s.step()
        self.assertEqual(self.s.read("current"), release(1))
        self.assertFalse(self.cmd("/updates", paused=False)["updates"]["paused"])
        self.assertFalse((self.root / "hold").exists())
        self.s.step()
        self.assertEqual(self.s.read("current"), release(2))
        self.assertEqual(self.s.read("previous"), release(1))
        self.assertEqual(self.rt.pruned, {release(1)["revision"], release(2)["revision"]})

    def test_update_waits_for_active_work(self):
        self.s.write("pending", release(2))
        self.rt.busy = True
        self.s.step()
        self.assertEqual(self.s.read("current"), release(1))
        self.rt.busy = False
        self.s.step()
        self.assertEqual(self.s.read("current"), release(2))

    def test_failed_update_returns_to_current_and_quarantines(self):
        self.s.write("pending", release(2))
        self.rt.fail_revisions.add(release(2)["revision"])
        self.s.step()
        self.assertEqual(self.s.read("current"), release(1))
        self.assertEqual(self.s.read("failed"), release(2))
        self.assertEqual(self.s.status()["updates"]["blockedReason"], "failed")
        self.assertTrue(self.rt.probe(self.s.child, release(1)))

    def test_tampered_pending_release_is_quarantined_without_restart(self):
        self.s.write("pending", release(2, digest="bad"))
        old = self.s.child
        self.s.step()
        self.assertIs(self.s.child, old)
        self.assertEqual(self.s.read("failed")["revision"], release(2)["revision"])

    def test_rollback_only_to_compatible_previous_when_idle(self):
        target = release(0)["revision"]
        self.refused(409, "no-previous", "/rollback", targetRevision=target, confirmation="rollback")
        self.s.write("previous", release(0, migration=9))
        self.assertFalse(self.s.status()["updates"]["rollbackCompatible"])
        self.refused(409, "rollback-incompatible", "/rollback", targetRevision=target, confirmation="rollback")
        self.s.write("previous", release(0))
        self.assertTrue(self.s.status()["updates"]["rollbackCompatible"])
        self.refused(400, "bad-request", "/rollback", targetRevision=target, confirmation="yes")
        self.refused(409, "target-mismatch", "/rollback", targetRevision=release(5)["revision"], confirmation="rollback")

        self.rt.busy = True
        self.cmd("/rollback", targetRevision=target, confirmation="rollback")
        self.s.step()
        self.assertEqual(self.s.read("current"), release(1))
        self.rt.busy = False
        self.s.step()
        self.assertEqual(self.s.read("current"), release(0))
        self.assertEqual(self.s.read("previous"), release(1))
        failed = self.s.read("failed")
        self.assertEqual((failed["revision"], failed["reason"]), (release(1)["revision"], "rolled-back"))
        self.assertTrue(self.rt.probe(self.s.child, release(0)))

    def test_failed_rollback_keeps_current(self):
        self.s.write("previous", release(0))
        self.rt.fail_revisions.add(release(0)["revision"])
        self.cmd("/rollback", targetRevision=release(0)["revision"], confirmation="rollback")
        self.s.step()
        self.assertEqual(self.s.read("current"), release(1))
        self.assertTrue(self.rt.probe(self.s.child, release(1)))

    def test_hung_backend_blocks_deferred_work_and_restart_now_kills_only_owned_child(self):
        bystander = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(60)"])
        self.addCleanup(bystander.wait)
        self.addCleanup(bystander.kill)
        hung = self.s.child
        self.wedge()
        for _ in range(3):
            self.s.step()
        self.assertEqual(self.s.status()["backend"]["state"], "unresponsive")
        self.assertEqual(self.s.status()["backend"]["consecutiveProbeFailures"], 3)
        self.cmd("/restart", mode="when-idle")
        self.s.step()
        self.assertIs(self.s.child, hung)
        self.assertEqual(self.s.status()["restart"]["status"], "waiting-for-idle")

        self.restart_now()
        self.s.step()
        self.assertEqual(hung.returncode, -signal.SIGKILL)
        self.assertEqual(self.s.status()["backend"]["state"], "running")
        self.assertEqual(self.s.status()["restart"]["status"], "none")
        self.assertIsNone(bystander.poll())
        self.assertIn("killed", [e["kind"] for e in self.s.status()["recentEvents"]])

    def test_sustained_hang_is_killed_and_restarted_before_deferred_work(self):
        self.wedge()
        self.assertFalse(self.rt.probe(self.s.child, release(1)))
        hung = self.s.child
        self.cmd("/restart", mode="when-idle")
        self.rt.descriptor = lambda timeout: self.restart_now() and None  # Pressed during the last check.
        self.s.write("pending", release(2))
        self.hang(40)
        self.assertIs(self.s.child, hung)
        self.hang(1)
        self.assertEqual(hung.returncode, -signal.SIGKILL)
        self.assertEqual(self.s.status()["backend"]["state"], "running")
        self.assertEqual(self.summaries("recovered"), ["backend restarted after 600s unresponsive"])
        self.assertEqual(self.s.status()["restart"]["status"], "none")
        self.assertEqual(self.s.read("current"), release(1))
        self.s.step()
        self.assertEqual(self.s.read("current"), release(2))

    def test_stalls_and_lost_time_are_not_a_hang(self):
        child = self.s.child
        self.hang(19, seconds=3600)
        self.rt.hung = None
        self.s.step()
        self.hang(100, seconds=1)
        self.assertIs(self.s.child, child)
        self.assertEqual(self.summaries("recovered"), ["backend answered again after 64800s unresponsive"])

    def test_backend_that_still_answers_is_left_running(self):
        for case, name, value, kind in (
            ("slow", "identity", ENV_ID, "slow"),
            ("another environment", "identity", "env-other", "error"),
            ("another version", "current", dict(release(1), serverVersion="0.0.9"), "error"),
        ):
            with self.subTest(case):
                self.setUp()
                self.s.write(name, value)
                child = self.rt.slow = self.s.child
                self.tick(100)
                self.assertIs(self.s.child, child)
                self.assertEqual(self.s.status()["backend"]["state"], "unresponsive")
                self.assertEqual([len(self.summaries(k)) for k in ("slow", "error")], [kind == "slow", kind == "error"])
                # When it really hangs, the limits count from its last answer, 19 checks ago.
                self.hang(20)
                self.assertIs(self.s.child, child)
                self.hang(1)
                self.assertIsNot(self.s.child, child)

    def test_repeated_hangs_back_off(self):
        for _ in range(2):
            hung = self.s.child
            self.hang(41)
            self.assertIsNot(self.s.child, hung)
        hung = self.s.child
        self.hang(100)
        self.assertIs(self.s.child, hung)
        self.assertEqual(self.s.status()["backend"]["state"], "unresponsive")
        self.hang(4, seconds=600)
        self.assertIsNot(self.s.child, hung)

    def test_crash_restarts_then_waits_for_manual_restart_in_crash_loop(self):
        for _ in range(2):
            old = self.s.child
            old.kill()
            old.wait()
            self.s.step()
            self.assertIsNot(self.s.child, old)
        self.s.child.kill()
        self.s.child.wait()
        self.s.step()
        self.s.step()
        self.assertEqual(self.s.status()["backend"]["state"], "stopped")
        self.assertIsNone(self.s.child)
        self.restart_now()
        self.s.step()
        self.assertEqual(self.s.status()["backend"]["state"], "running")
        kinds = [e["kind"] for e in self.s.status()["recentEvents"]]
        self.assertGreaterEqual(kinds.count("crash"), 4)

    def test_crash_loop_after_an_update_rolls_back_once(self):
        self.update()
        self.restart_supervisor()
        self.rt.busy = True
        self.crash(2)
        self.cmd("/rollback", targetRevision=release(1)["revision"], confirmation="rollback")
        self.crash(1)
        self.assertIsNone(self.s.rollback_request)
        self.assertEqual((self.s.read("current"), self.s.read("previous")), (release(1), release(2)))
        self.assertEqual(self.s.read("failed")["revision"], release(2)["revision"])
        self.assertTrue(self.rt.probe(self.s.child, release(1)))
        self.assertEqual(self.summaries("rollback")[-1], f"rolled back to {release(1)['revision']}")
        self.assertEqual(self.rt.snapshots, 1)  # Still the one from before the update.
        # Undone by the crash limit, not by the waiting request.
        why = f"3 crashes in 60s, 0 min after updating to {release(2)['revision']}"
        self.assertEqual(self.summaries("rollback")[-2], f"{why}, returning to {release(1)['revision']}")
        # When the previous release crash-loops too, stop there instead of bouncing back.
        self.crash(3)
        self.s.step()
        self.assertIsNone(self.s.child)
        self.assertEqual(self.s.read("current"), release(1))

    def test_update_that_hangs_or_cannot_start_rolls_back(self):
        for failure in ("hangs", "cannot restart", "cannot start with the supervisor"):
            with self.subTest(failure):
                self.setUp()
                self.update()
                if failure != "hangs":
                    self.rt.fail_revisions.add(release(2)["revision"])
                    self.s.child.kill()
                    self.s.child.wait()
                    if failure == "cannot start with the supervisor":
                        self.restart_supervisor()
                for _ in range(3):
                    self.assertEqual(self.s.read("current"), release(2))
                    self.hang(41) if failure == "hangs" else self.s.step()
                self.assertEqual(self.s.read("current"), release(1))
                self.assertEqual(self.s.read("failed")["revision"], release(2)["revision"])
                self.assertTrue(self.rt.probe(self.s.child, release(1)))

    def test_failed_start_after_a_failed_automatic_rollback_is_retried(self):
        self.update()
        self.rt.fail_revisions.add(release(1)["revision"])
        self.crash(3)
        self.assertTrue(self.rt.probe(self.s.child, release(2)))
        self.rt.fail_revisions.add(release(2)["revision"])
        self.hang(41)
        self.assertIsNone(self.s.child)
        self.rt.fail_revisions.clear()
        self.s.step()
        self.assertTrue(self.rt.probe(self.s.child, release(2)))

    def test_rollback_and_staged_update_run_while_current_cannot_start(self):
        self.rt.busy = True  # Runs that died with the backend still count as work.
        self.s.write("previous", release(2))
        self.cmd("/rollback", targetRevision=release(2)["revision"], confirmation="rollback")
        self.tick(1)
        self.assertEqual(self.s.read("current"), release(1))
        self.rt.fail_revisions = {release(1)["revision"]}
        self.crash(1)
        self.assertIsNone(self.s.rollback_request)
        self.assertEqual(self.s.read("current"), release(2))
        self.assertTrue(self.rt.probe(self.s.child, release(2)))
        self.rt.fail_revisions = {release(2)["revision"]}
        self.s.write("pending", release(3))
        self.crash(1)
        self.assertEqual(self.s.read("current"), release(2))
        self.tick(3)
        self.assertEqual(self.s.read("current"), release(3))
        self.assertTrue(self.rt.probe(self.s.child, release(3)))

    def test_failing_staged_update_keeps_the_first_snapshot_and_makes_way(self):
        # Its first start leaves a database that the current release can't open.
        self.rt.fail_revisions = {release(1)["revision"], release(2)["revision"]}
        self.s.write("pending", release(2))
        self.tick(1)
        self.assertIsNone(self.s.child)
        self.assertEqual(self.s.optional("pending"), release(2))
        low_space = type("LowSpaceError", (RuntimeError,), {})
        self.rt.check_snapshot_space = Mock(side_effect=low_space("low space"))
        self.tick(10)
        self.assertEqual(self.s.optional("pending"), release(2))
        self.rt.check_snapshot_space = Mock()
        self.tick(2)
        failed = [s for s in self.summaries("update") if s.startswith(f"update to {release(2)['revision']} failed")]
        self.assertEqual((len(failed), self.s.read("failed")), (3, release(2)))
        self.assertFalse((self.root / "pending").exists())
        self.s.write("pending", release(3))
        self.tick(1)
        self.assertEqual((self.s.read("current"), self.rt.snapshots), (release(3), 1))
        # A backend has run since, so the next update takes its own.
        self.s.write("pending", release(4))
        self.tick(1)
        self.assertEqual((self.s.read("current"), self.rt.snapshots), (release(4), 2))

    def test_bad_staged_update_is_given_up_even_if_current_comes_back_late(self):
        self.s.write("pending", release(2))
        start, starts = self.rt.start, []

        def first_start_back_fails(target):
            starts.append(target["revision"])
            if target == release(2) or starts[-2:-1] == [release(2)["revision"]]:
                raise RuntimeError("readiness failed")
            return start(target)

        self.rt.start = first_start_back_fails
        self.tick(12)
        self.assertEqual((starts.count(release(2)["revision"]), self.s.read("failed")), (3, release(2)))
        self.assertTrue(self.rt.probe(self.s.child, release(1)))

    def test_idle_paths_never_sigkill_and_keep_the_pending_release(self):
        child = self.s.child
        os.kill(child.pid, signal.SIGUSR2)
        time.sleep(0.1)
        self.s.write("pending", release(2))
        self.s.step()
        self.assertIs(self.s.child, child)
        self.assertIsNone(child.poll())
        self.assertEqual(self.s.read("pending"), release(2))
        self.assertFalse((self.root / "failed").exists())
        self.cmd("/updates", paused=True)
        self.cmd("/restart", mode="when-idle")
        self.s.step()
        self.assertIsNone(child.poll())
        self.assertEqual(self.s.status()["restart"]["status"], "waiting-for-idle")
        self.assertNotIn("killed", [e["kind"] for e in self.s.status()["recentEvents"]])

    def test_work_started_during_update_returns_to_current_and_keeps_pending(self):
        self.s.write("pending", release(2))
        snapshot = self.rt.snapshot
        self.rt.snapshot = lambda: (snapshot(), setattr(self.rt, "busy", True))
        self.s.step()
        self.assertEqual(self.s.read("current"), release(1))
        self.assertEqual(self.s.read("pending"), release(2))
        self.assertFalse((self.root / "failed").exists())
        self.assertTrue(self.rt.probe(self.s.child, release(1)))
        self.rt.snapshot = snapshot
        self.rt.busy = False
        self.s.step()
        self.assertEqual(self.s.read("current"), release(2))
        self.assertFalse((self.root / "pending").exists())

    def test_update_rechecks_idle_after_verify_before_stopping(self):
        self.s.write("pending", release(2))
        verify = self.rt.verify
        self.rt.verify = lambda r: (verify(r), setattr(self.rt, "busy", True))
        old = self.s.child
        self.s.step()
        self.assertIs(self.s.child, old)
        self.assertEqual(self.s.read("pending"), release(2))
        self.assertEqual(self.rt.snapshots, 0)

    def test_corrupt_optional_state_never_crashes_and_fails_closed(self):
        for name in ("previous", "pending", "failed", "compatibility-review", "identity"):
            (self.root / name).write_text("{not json")
        old = self.s.child
        self.s.step()
        self.assertIs(self.s.child, old)
        self.assertEqual(self.s.read("current"), release(1))
        published = json.loads((self.rt.management_dir / "supervisor-status.json").read_text())
        updates = published["updates"]
        self.assertEqual((updates["pendingRevision"], updates["previousRevision"]), (None, None))
        self.assertFalse(updates["rollbackCompatible"])
        self.assertIsNotNone(updates["blockedReason"])
        self.assertEqual(published["environmentId"], "")
        self.refused(409, "state-unreadable", "/rollback", targetRevision=release(0)["revision"], confirmation="rollback")
        self.s.step()
        errors = [e for e in self.s.status()["recentEvents"] if e["kind"] == "error"]
        self.assertEqual(len(errors), 1)

    def test_corrupt_current_holds_the_backend_and_drops_requests(self):
        (self.root / "current").write_text("[]")
        old = self.s.child
        self.restart_now()
        self.s.step()
        self.assertIs(self.s.child, old)
        self.assertIsNone(old.poll())
        st = self.s.status()
        self.assertEqual((st["updates"]["currentRevision"], st["updates"]["blockedReason"]), (None, "failed"))
        self.assertEqual(st["restart"]["status"], "none")
        self.refused(409, "state-unreadable", "/rollback", targetRevision=release(0)["revision"], confirmation="rollback")

    def test_history_is_sanitized(self):
        self.s.record("error", f"{self.root.home()}/x failed token {'ab' * 32} at 100.64.1.2 mini.tail0.ts.net a@b.co /opt/secret/file eyJhbGciOi.eyJzdWIi.sig")
        self.s.record("update", f"updated to {release(3)['revision']}")
        text = json.dumps(self.s.export())
        for leaked in ("ab" * 32, "100.64.1.2", "ts.net", "a@b.co", str(self.root.home()), "/opt/secret", "eyJhbGciOi"):
            self.assertNotIn(leaked, text)
        self.assertIn(release(3)["revision"], text)

    def test_run_loop_answers_status_while_child_start_blocks(self):
        root, rt, s = make_supervisor(self)
        gate = threading.Event()
        original = rt.start
        rt.start = lambda r: (gate.wait(5), original(r))[1]
        thread = threading.Thread(target=s.run)
        thread.start()
        try:
            time.sleep(0.2)
            self.assertEqual(s.status()["backend"]["state"], "starting")
            gate.set()
            for _ in range(100):
                if s.status()["backend"]["state"] == "running":
                    break
                time.sleep(0.05)
            self.assertEqual(s.status()["backend"]["state"], "running")
        finally:
            gate.set()
            s.stopping.set()
            s.wake.set()
            thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertIsNone(s.child)


if __name__ == "__main__":
    unittest.main()
