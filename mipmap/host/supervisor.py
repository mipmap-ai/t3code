"""Ultra host supervisor with an independent maintenance channel.

Deployed next to the existing host.py and replaces only its `run` loop. It
keeps host.py's state files (current, previous, pending, hold, failed,
compatibility-review, activated, identity, armed), profile, port, readiness
checks and first-activation handoff, so `host.py check` and `host.py status`
keep working unchanged.
"""

import fcntl
import http.client
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from collections import deque
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import control  # noqa: E402

VERSION = "1.0.0"
DEFAULT_LISTEN = "127.0.0.1:3775"
RESTART_NOW = "restart-now"
ROLLBACK = "rollback"
COMPAT_KEYS = ("databaseMigration", "orchestrationProtocolVersion")
HISTORY_LIMIT = 1024 * 1024
_REVISION = re.compile(r"[0-9a-f]{40}")
_SECRETISH = re.compile(
    r"(?i)\b(?:[0-9a-f]{41,}|[0-9a-f]{32,39}|[A-Za-z0-9_\-+/]{41,}={0,2}|"
    r"eyJ[\w-]+\.[\w-]+\.[\w-]*|bearer\s+\S+|[\w.+-]+@[\w-]+\.[\w.-]+|"
    r"\d{1,3}(?:\.\d{1,3}){3}|[\w-]+\.ts\.net)\b"
)
_ABSOLUTE = re.compile(r"(?<![\w~])/(?:[\w.@-]+/)*[\w.@-]+")


def scrub(text):
    """Keep exported history free of paths, addresses and anything key-shaped."""
    text = str(text).replace(str(Path.home()), "~")
    text = _SECRETISH.sub("[redacted]", text)
    return _ABSOLUTE.sub("[path]", text)[:600]


def _format_error(error):
    name = type(error).__name__
    detail = " ".join(str(error).split())
    return f"{name}: {detail}" if detail else name


# Marks optional state that exists but can't be parsed, so callers can refuse instead of guessing.
UNREADABLE = type("Unreadable", (), {"__repr__": lambda self: "UNREADABLE"})()


def compatible(a, b):
    return isinstance(a, dict) and isinstance(b, dict) and all(a.get(k) == b.get(k) for k in COMPAT_KEYS)


def revision(release):
    return release.get("revision") if isinstance(release, dict) else None


class Config:
    tick = 15.0
    probe_failures = 3
    # Restarting a hung backend ends its live agent turns, so the hang must outlast any busy
    # spell or wake-up: this many awake seconds without one good check. The minimum number of
    # failed checks stops a few very slow ticks from adding up to that.
    hang_after = 600.0
    hang_probes = 20
    hang_restarts = 2
    hang_window = 3600.0
    # host.py's health check gives up after 2 s, which a very slow backend fails as well. A backend
    # about to be restarted as hung gets this long to answer once.
    patience = 15.0
    stop_grace = 100.0
    kill_grace = 10.0
    crash_window = 600.0
    crash_limit = 5
    restart_backoff = 30.0
    defer_backoff = 600.0
    # Failed starts of a staged release before it is given up even if the current one didn't come back.
    update_tries = 3
    # Updates activate while the host is idle, often overnight, so the first real use of a new
    # release can come hours later. Beyond this its failures aren't blamed on the update.
    rollback_window = 12 * 3600.0


class HostRuntime:
    """Adapter over the deployed host.py functions."""

    def __init__(self, host):
        self.h = host
        self.management_dir = host.data / "management"

    def start(self, release):
        return self.h.start(release)

    def probe(self, child, release):
        return self.h.ready(child, release)

    def descriptor(self, timeout):
        """What the backend says it is, or None if no proper answer comes in time."""
        url = f"http://127.0.0.1:{self.h.port}/.well-known/t3/environment"
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=timeout) as r:
                answer = json.load(r)
                return answer if isinstance(answer, dict) else None
        except (OSError, ValueError, http.client.HTTPException):
            return None

    def idle(self):
        return self.h.idle()

    def verify(self, release):
        self.h.verify(release)

    def check_snapshot_space(self, migrating=False):
        self.h.check_snapshot_space(migrating=migrating)

    def snapshot(self, migrating=False):
        self.h.snapshot(migrating=migrating)

    def vacant(self):
        return self.h.vacant()

    def restore_desktop(self):
        if self.h.vacant() and self.h.old.exists():
            subprocess.run(["/usr/bin/open", str(self.h.old)], check=True)

    def prune(self, keep):
        import shutil

        for d in (self.h.root / "releases").iterdir():
            if d.name not in keep and _REVISION.fullmatch(d.name):
                shutil.rmtree(d)


def _ms(seconds):
    return None if seconds is None else int(seconds * 1000)


# By name: host.py raises them when a start failed for a reason that isn't the release's fault.
TRANSIENT_ERRORS = ("TransientSnapshotError", "LowSpaceError", "OccupiedError")


class Supervisor:
    def __init__(self, root, runtime, config=None, clock=time.time, monotonic=time.monotonic):
        self.root = Path(root)
        self.runtime = runtime
        self.cfg = config or Config()
        self.clock = clock
        # Stands still while a Mac sleeps and ignores clock changes, unlike clock.
        self.monotonic = monotonic
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.handed_off = False
        self.child = None
        self.next_activate_at = 0.0
        self.child_started = None
        self.last_ready = None
        self.last_probe = None
        self.probe_latency = None
        self.failures = 0
        self.failing_since = None
        self.hang_from = (0, 0.0)  # Failed checks and awake time when the hang limits last started counting.
        self.hangs = deque()
        self.crashes = deque()
        self.crash_loop = False
        self.failed_starts = 0
        self.next_start = 0.0
        self.busy = None
        self.immediate = None
        self.restart_request = None
        self.rollback_request = None
        self.results = {}
        self.result_order = deque()
        self.hooks = []
        self.reported = set()

    # Durable state shared with host.py.
    def read(self, name):
        try:
            return json.loads((self.root / name).read_text())
        except FileNotFoundError:
            return None

    def write(self, name, value):
        p = self.root / (name + ".new")
        with p.open("w") as f:
            json.dump(value, f)
            f.flush()
            os.fsync(f.fileno())
        p.replace(self.root / name)

    def optional(self, name):
        """A release record that may be absent: None if missing, UNREADABLE if not a JSON object."""
        try:
            value = json.loads((self.root / name).read_text())
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            return UNREADABLE
        return value if isinstance(value, dict) else UNREADABLE

    def current(self):
        """The running release, or None if the record is missing or unreadable."""
        value = self.optional("current")
        return value if isinstance(value, dict) and _REVISION.fullmatch(str(value.get("revision"))) else None

    def identity(self):
        try:
            value = json.loads((self.root / "identity").read_text())
        except (OSError, ValueError):
            return None
        return value if isinstance(value, str) and value else None

    def exists(self, name):
        return (self.root / name).exists()

    def report_once(self, key, kind, summary):
        if key not in self.reported:
            self.reported.add(key)
            self.record(kind, summary)

    def record(self, kind, summary=""):
        entry = dict(at=_ms(self.clock()), kind=kind, summary=scrub(summary or kind))
        path = self.root / "supervisor-history.jsonl"
        with self.lock:
            try:
                if path.stat().st_size > HISTORY_LIMIT:
                    path.replace(path.with_name(path.name + ".1"))
            except FileNotFoundError:
                pass
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a") as f:
                f.write(json.dumps(entry) + "\n")
        print(time.strftime("%Y-%m-%d %H:%M:%S"), kind, entry["summary"], flush=True)

    def history(self, limit):
        lines = []
        for name in ("supervisor-history.jsonl.1", "supervisor-history.jsonl"):
            try:
                lines.extend((self.root / name).read_text().splitlines())
            except FileNotFoundError:
                pass
        out = []
        for line in lines[-limit:]:
            try:
                e = json.loads(line)
                out.append(dict(at=int(e["at"]), kind=scrub(e["kind"]), summary=scrub(e["summary"])))
            except (ValueError, KeyError, TypeError):
                continue
        return out

    # Child lifecycle. The supervisor only ever signals the Popen it started.
    def stop_child(self, reason, force=False):
        """SIGTERM the owned child. Only force (restart now, a hang, supervisor exit) escalates to SIGKILL.

        Returns False when an unforced stop timed out and the child is still running.
        """
        child = self.child
        if child is None:
            return True
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=self.cfg.stop_grace)
            except subprocess.TimeoutExpired:
                if not force:
                    self.record("error", f"backend still running {int(self.cfg.stop_grace)}s after SIGTERM during {reason}, left running")
                    return False
                self.record("killed", f"backend ignored SIGTERM during {reason}, sent SIGKILL")
                child.kill()
                child.wait(timeout=self.cfg.kill_grace)
        with self.lock:
            self.child = None
            self.child_started = None
        return True

    def outage(self):
        """Awake seconds since the checks began failing, or None if that wasn't reported yet."""
        if self.failures >= self.cfg.probe_failures:
            return int(self.monotonic() - self.failing_since)

    def start_child(self, release):
        child = self.runtime.start(release)
        now = self.clock()
        with self.lock:
            outage = self.outage()
            self.child = child
            self.child_started = now
            self.last_ready = now
            self.last_probe = now
            self.failures = 0
            self.failed_starts = 0
            self.crash_loop = False
        attempt = self.optional("attempt")
        if isinstance(attempt, dict) and attempt.get("snapshot"):
            self.write("attempt", dict(attempt, snapshot=False))
        self.record("ready", f"backend {release.get('serverVersion')} ready at {release['revision']}")
        if outage is not None:
            self.record("recovered", f"backend restarted after {outage}s unresponsive")
        return child

    def tries(self, release):
        """How often release failed to start as an update."""
        attempt = self.optional("attempt")
        return attempt.get("failed", 0) if revision(attempt) == release["revision"] else 0

    def attempted(self, release, failed):
        # snapshot: the one on disk is from before the tries, and no backend has started since.
        self.write("attempt", dict(revision=release["revision"], failed=failed, snapshot=True))

    def replace(self, current, target, reason, force=False, when_idle=False):
        """Stop the child and start target, returning to current if target fails.

        Returns True when target runs, False when it failed, and None when nothing
        changed or the host went back to current because work started (when_idle).
        when_idle paths never SIGKILL a running backend and recheck idle right before
        and after the stop, like host.py's update loop.
        """
        with self.lock:
            self.busy = reason
        # With no backend there's no work to wait for, and idle() may count runs that died with it.
        when_running_idle = when_idle and self.child is not None
        try:
            switching = target["revision"] != current["revision"]
            migrating = switching and current.get("databaseMigration") != target.get("databaseMigration")
            if switching:
                try:
                    self.runtime.verify(target)
                except Exception as error:
                    self.record("update", f"{reason} to {target['revision']} refused ({_format_error(error)})")
                    return False
            if when_running_idle and not (
                self.runtime.idle() and self.runtime.probe(self.child, current)
            ):
                return None
            # Undoing an update keeps the snapshot from before it, which the bad release never touched.
            # So does retrying one until a backend has started: a failed start may have changed the database.
            updating = switching and when_idle
            attempt = self.optional("attempt")
            snapshotting = updating and not (isinstance(attempt, dict) and attempt.get("snapshot"))
            if updating and hasattr(self.runtime, "check_snapshot_space"):
                try:
                    self.runtime.check_snapshot_space(migrating=migrating)
                except Exception as error:
                    if type(error).__name__ in TRANSIENT_ERRORS:
                        self.record("update", f"{reason} to {target['revision']} deferred ({error})")
                        return None
                    raise
            if not self.stop_child(reason, force=force):
                return None
            if not switching:
                self.start_child(current)
                return True
            starting = False
            try:
                if snapshotting:
                    try:
                        self.runtime.snapshot(migrating=migrating)
                    except TypeError:
                        self.runtime.snapshot()
                    self.attempted(target, self.tries(target))
                if when_running_idle and not self.runtime.idle():
                    self.record("update", f"work started during {reason}, returning to current")
                    self.start_child(current)
                    return None
                starting = True
                self.start_child(target)
                return True
            except Exception as error:
                transient = type(error).__name__ in TRANSIENT_ERRORS
                if transient:
                    self.record("update", f"{reason} to {target['revision']} deferred ({error}), returning to current")
                else:
                    self.record("update", f"{reason} to {target['revision']} failed ({_format_error(error)}), returning to current")
                    if updating and starting:
                        self.attempted(target, self.tries(target) + 1)
                if self.stop_child("activation-failed"):
                    self.start_child(current)
                return None if transient else False
        except Exception as error:
            self.record("error", f"{reason} could not start the backend ({_format_error(error)})")
            self.next_start = self.clock() + self.cfg.restart_backoff
            return None if type(error).__name__ in TRANSIENT_ERRORS else False
        finally:
            with self.lock:
                self.busy = None

    def commit(self, previous, release, quarantine=None):
        if quarantine is not None:
            # First, so an interrupted rollback can't leave the bad release free to be installed again.
            self.write("failed", quarantine)
        self.write("previous", previous)
        self.write("current", release)
        # Only an update sets updatedAt, so a release that a rollback returned to is never undone itself.
        # Supervisors from before updatedAt go by rolledBack and the file's age instead.
        self.write("activated", dict(release, rolledBack=True) if quarantine else dict(release, updatedAt=_ms(self.clock())))
        with self.lock:
            # The failures so far were the replaced release's.
            self.crashes.clear()
            self.hangs.clear()
        try:
            self.runtime.prune({release["revision"], previous["revision"]})
        except OSError as error:
            self.record("error", f"release cleanup failed ({_format_error(error)})")

    # Startup handoff. A first activation behaves as in host.py's run().
    def handoff(self):
        self.record("start", "waiting for exclusive handoff")
        while not self.stopping.is_set() and not (self.exists("armed") and self.runtime.vacant()):
            self.stopping.wait(3)
        if self.stopping.is_set():
            return False
        current = self.current()
        if current is None:
            raise RuntimeError("current release record is missing or unreadable")
        first = not self.exists("activated")
        try:
            if first:
                self.runtime.snapshot()
            self.start_child(current)
        except Exception as error:
            if first:
                (self.root / "armed").unlink(missing_ok=True)
                self.record("error", "initial start failed, restoring desktop")
                self.runtime.restore_desktop()
                raise
            # step() retries, and rolls back a recent update. Exiting would lose its count every time.
            self.record("error", f"backend didn't start with the supervisor ({_format_error(error)}), retrying")
        else:
            # Rewriting the record would lose when an update activated this release.
            if revision(self.optional("activated")) != current["revision"]:
                self.write("activated", current)
        self.handed_off = True
        return True

    def run(self):
        try:
            if not self.handoff():
                return
            self.publish()
            while not self.stopping.is_set():
                self.wake.wait(self.cfg.tick)
                self.wake.clear()
                if not self.stopping.is_set():
                    self.step()
        finally:
            self.stop_child("supervisor exit", force=True)

    def step(self):
        for hook in self.hooks:
            try:
                hook()
            except Exception as error:
                self.report_once(("hook", type(error).__name__), "error", f"maintenance hook failed ({_format_error(error)})")
        try:
            self._step()
        except Exception as error:
            # The backend keeps running; a bad tick must not take the supervisor down with it.
            self.report_once(("step", type(error).__name__), "error", f"supervisor tick failed ({_format_error(error)})")
        finally:
            self.publish()

    def _step(self):
        now = self.clock()
        current = self.current()
        if current is None:
            # Without a trusted current release nothing can be started, verified or compared.
            with self.lock:
                dropped = [n for n in ("immediate", "restart_request", "rollback_request") if getattr(self, n)]
                self.immediate = self.restart_request = self.rollback_request = None
            self.report_once("current", "error", "current release record is unreadable, holding the running backend")
            if dropped:
                self.record("error", "dropped pending maintenance requests: current release record is unreadable")
            return
        self.reported.discard("current")
        child = self.child
        if child is not None and child.poll() is not None:
            with self.lock:
                self.child = None
                self.child_started = None
                self.crashes.append(now)
                while self.crashes and self.crashes[0] < now - self.cfg.crash_window:
                    self.crashes.popleft()
                self.crash_loop = len(self.crashes) >= self.cfg.crash_limit
            self.record("crash", f"backend exited unexpectedly with code {child.returncode}")
            if self.crash_loop:
                why = f"{len(self.crashes)} crashes in {int(self.cfg.crash_window)}s"
                self.undo_update(current, why)
                if self.child is not None:
                    return
                self.record("crash", f"{why}, waiting for a manual restart")
        with self.lock:
            immediate, self.immediate = self.immediate, None
            # Taken here, so a cancel can't be accepted for a restart that then runs. A rollback goes first.
            if immediate is None and self.child is None and now >= self.next_start and not self.rollback_request:
                immediate, self.restart_request = self.restart_request, None
        if immediate is not None:
            self.record("restart", f"restarting now ({immediate['by']})")
            with self.lock:
                self.crash_loop = False
                self.crashes.clear()
                self.hangs.clear()
                self.restart_request = None
            self.replace(current, current, "restart now", force=True)
            return
        if self.child is None:
            if now < self.next_start:
                return
            if self.rollback_request:
                return self.rollback(current)
            # A staged release may be the fix for one that keeps failing. Undoing a recent update goes first.
            failing = self.crash_loop or self.failed_starts >= self.cfg.crash_limit
            if failing and self.exists("pending") and not self.exists("hold"):
                self.activate_pending(current)
            if self.child is not None or self.crash_loop or now < self.next_start:
                return
            # None: the port was taken or the profile changed, which the release isn't to blame for.
            if self.replace(current, current, "restart after exit") is False:
                # These retries never end, so a new release that crashes while starting is undone here.
                self.failed_starts += 1
                if self.failed_starts >= self.cfg.crash_limit:
                    self.undo_update(current, f"{self.failed_starts} failed restarts in a row")
            return
        started = self.monotonic()
        healthy = self.runtime.probe(self.child, current)
        with self.lock:
            outage = self.outage()
            self.last_probe = self.clock()
            if healthy:
                self.probe_latency = int((self.monotonic() - started) * 1000)
                self.last_ready = self.last_probe
                self.failures = 0
            else:
                self.probe_latency = None
                if self.failures == 0:
                    self.failing_since = started
                    self.hang_from = (0, started)
                self.failures += 1
        if healthy and outage is not None:
            self.record("recovered", f"backend answered again after {outage}s unresponsive")
        if self.failures == self.cfg.probe_failures:
            self.record("unresponsive", f"backend failed {self.failures} health checks in a row")
        # Idle can't be trusted while the backend is unresponsive, so deferred work waits.
        if not healthy:
            failures, since = self.hang_from
            if self.failures - failures >= self.cfg.hang_probes and self.monotonic() - since >= self.cfg.hang_after:
                self.restart_hung(current)
            return
        updating = self.exists("pending") and not self.exists("hold")
        if not (self.rollback_request or self.restart_request or updating) or not self.runtime.idle():
            return
        if self.rollback_request:
            return self.rollback(current)
        if self.restart_request:
            with self.lock:
                request, self.restart_request = self.restart_request, None
            if request is not None:
                self.record("restart", f"idle, restarting ({request['by']})")
                if self.replace(current, current, "restart when idle", when_idle=True) is None:
                    with self.lock:
                        self.restart_request = self.restart_request or request
                return
        # The restart that brought us here may have been cancelled meanwhile.
        if updating:
            self.activate_pending(current)

    def answers_late(self, current):
        """One patient check before a restart ends live turns. An answer starts the hang limits over."""
        asked = self.monotonic()
        answer = self.runtime.descriptor(self.cfg.patience)
        if answer is None:
            return False
        now = self.monotonic()
        self.hang_from = (self.failures, now)
        if (
            compatible(answer, current)
            and answer.get("serverVersion") == current.get("serverVersion")
            and answer.get("environmentId") == self.identity()
        ):
            self.report_once(("slow", self.failing_since), "slow", f"backend fails its health checks but answered in {now - asked:.1f}s, leaving it running")
        else:
            # It still serves its clients, and host.py refuses to start with the wrong identity.
            self.report_once(("mismatch", self.failing_since), "error", "backend answers as another release or environment, leaving it running")
        return True

    def restart_hung(self, current):
        if self.answers_late(current):
            return
        now = self.monotonic()
        while self.hangs and self.hangs[0] <= now - self.cfg.hang_window:
            self.hangs.popleft()
        if len(self.hangs) >= self.cfg.hang_restarts:
            why = f"backend hung again after {len(self.hangs)} restarts in {int(self.cfg.hang_window)}s"
            if not self.undo_update(current, why):
                self.report_once(("hang", self.failing_since), "unresponsive", f"{why}, leaving it running for now")
            return
        self.hangs.append(now)
        self.record("restart", f"backend unresponsive for {self.outage()}s, restarting it")
        if self.replace(current, current, "restart after hang", force=True):
            # The new process is also what any restart request so far asked for.
            with self.lock:
                self.immediate = self.restart_request = None

    def activate_pending(self, current):
        now = self.clock()
        if now < self.next_activate_at:
            return
        nxt = self.optional("pending")
        if nxt is UNREADABLE:
            # host.py's check job won't overwrite an existing pending file, so say so once.
            self.report_once("pending", "error", "pending release record is unreadable, not activating it")
            return
        self.reported.discard("pending")
        if nxt is None:
            return
        if nxt == current:
            (self.root / "pending").unlink()
            return
        try:
            self.runtime.verify(nxt)
        except Exception as error:
            self.record("update", f"quarantined pending release ({_format_error(error)})")
            self.write("failed", nxt)
            (self.root / "pending").unlink()
            return
        self.record("update", f"{'no backend' if self.child is None else 'idle'}, activating {nxt['revision']}")
        outcome = self.replace(current, nxt, "update", when_idle=True)
        # If the current release didn't start either, the cause may lie outside both. Not for ever, though:
        # host.py stages no newer release while this one is pending.
        if outcome is None or (self.child is None and self.tries(nxt) < self.cfg.update_tries):
            self.next_activate_at = now + self.cfg.defer_backoff
            self.report_once(
                f"defer-{nxt['revision']}",
                "update",
                f"activation of {nxt['revision']} deferred, pending release kept (backing off {int(self.cfg.defer_backoff)}s)",
            )
            return
        self.next_activate_at = 0.0
        self.reported.discard(f"defer-{nxt['revision']}")
        if outcome:
            self.commit(current, nxt)
            self.record("update", f"updated to {nxt['revision']}")
        else:
            self.record("update", f"quarantined {nxt['revision']}")
            self.write("failed", nxt)
        (self.root / "pending").unlink(missing_ok=True)

    def rollback_target(self, current):
        previous = self.optional("previous")
        if current is None or previous is UNREADABLE:
            return None, "state-unreadable"
        if revision(previous) is None or revision(previous) == revision(current):
            return None, "no-previous"
        if not compatible(previous, current):
            return None, "rollback-incompatible"
        return previous, None

    def rollback(self, current):
        with self.lock:
            request, self.rollback_request = self.rollback_request, None
        target, _ = self.rollback_target(current)
        if target is None or target["revision"] != request["target"]:
            self.record("rollback", "rollback target changed before it ran, skipped")
            return
        running = self.child is not None
        self.record("rollback", f"{'idle' if running else 'no backend'}, rolling back to {target['revision']} ({request['by']})")
        outcome = self.replace(current, target, "rollback", when_idle=running)
        if outcome is None:
            with self.lock:
                self.rollback_request = self.rollback_request or request
            return
        if outcome and self.child is not None:
            self.finish_rollback(current, target)

    def finish_rollback(self, current, target):
        # Quarantine the newer build so the update check does not reinstall it.
        self.commit(current, target, quarantine=dict(current, reason="rolled-back"))
        (self.root / "pending").unlink(missing_ok=True)
        with self.lock:
            self.restart_request = self.rollback_request = None
        self.record("rollback", f"rolled back to {target['revision']}")

    def undo_update(self, current, why):
        """Return to previous, once, if a recent update activated the release that keeps failing.

        Returns False when there was nothing to try.
        """
        activated = self.optional("activated")
        updated = activated.get("updatedAt") if revision(activated) == current["revision"] else None
        age = self.clock() - updated / 1000 if isinstance(updated, int) else None
        if age is None or not 0 <= age <= self.cfg.rollback_window:
            return False
        why = f"{why}, {int(age // 60)} min after updating to {current['revision']}"
        target, refusal = self.rollback_target(current)
        if target is not None and target["revision"] == revision(self.optional("failed")):
            target, refusal = None, "target-quarantined"
        if target is None:
            self.report_once(("undo", current["revision"]), "rollback", f"{why}, which can't be rolled back ({refusal})")
            return False
        # Dropping updatedAt before trying keeps this to one attempt, even if the supervisor restarts.
        # Without rolledBack, an older supervisor would take the rewritten file for a new update.
        self.write("activated", dict(current, rolledBack=True))
        self.record("rollback", f"{why}, returning to {target['revision']}")
        if self.replace(current, target, "automatic rollback", force=True):
            self.finish_rollback(current, target)
        return True

    def publish(self):
        directory = getattr(self.runtime, "management_dir", None)
        if directory is None:
            return
        try:
            control.private_dir(Path(directory))
            control.private_write(Path(directory) / "supervisor-status.json", self.status())
        except Exception as error:
            print("status publish failed", scrub(_format_error(error)), flush=True)

    # Maintenance API, called from transport threads.
    def status(self):
        with self.lock:
            current = self.current()
            previous = self.optional("previous")
            child = self.child
            if self.busy or self.immediate:
                state = "restarting"
            elif not self.handed_off:
                state = "starting"
            elif child is None:
                state = "stopped"
            elif self.failures >= self.cfg.probe_failures:
                state = "unresponsive"
            else:
                state = "running"
            if self.busy in ("restart now", "restart when idle") or self.immediate:
                restart = dict(status="restarting", mode="now" if self.immediate or self.busy == "restart now" else "when-idle")
                source = self.immediate or {}
            elif self.restart_request:
                restart = dict(status="waiting-for-idle", mode="when-idle")
                source = self.restart_request
            else:
                restart = dict(status="none", mode=None)
                source = {}
            restart.update(requestedAt=_ms(source.get("at")), requestId=source.get("id"))
            review = self.optional("compatibility-review")
            failed = self.optional("failed")
            pending = self.optional("pending")
            # Unreadable records block updates rather than read as "nothing blocking".
            if self.exists("hold"):
                blocked = "hold"
            elif review is UNREADABLE or revision(review) not in (None, revision(current)):
                blocked = "compatibility-review"
            elif current is None or UNREADABLE in (pending, failed) or revision(failed) not in (None, revision(current)):
                blocked = "failed"
            else:
                blocked = None
            return dict(
                protocolVersion=control.PROTOCOL_VERSION,
                supervisorVersion=VERSION,
                environmentId=self.identity() or "",
                reportedAt=_ms(self.clock()),
                backend=dict(
                    state=state,
                    pid=child.pid if child else None,
                    startedAt=_ms(self.child_started),
                    lastReadyAt=_ms(self.last_ready),
                    lastProbeAt=_ms(self.last_probe),
                    probeLatencyMs=self.probe_latency,
                    consecutiveProbeFailures=self.failures,
                ),
                restart=restart,
                updates=dict(
                    paused=self.exists("hold"),
                    currentRevision=revision(current),
                    previousRevision=revision(previous),
                    rollbackCompatible=self.rollback_target(current)[0] is not None,
                    pendingRevision=revision(pending),
                    blockedReason=blocked,
                    lastCheckedAt=None,
                ),
                recentEvents=self.history(50),
            )

    def export(self):
        return dict(status=self.status(), history=self.history(1000))

    def command(self, route, payload, by):
        request_id = payload.get("requestId")
        if not isinstance(request_id, str) or not 0 < len(request_id.strip()) <= 128:
            raise control.Refused(400, "bad-request")
        key = (route, request_id)
        with self.lock:
            if key in self.results:
                return self.results[key]
            result = self._command(route, payload, request_id, by)
            self.results[key] = result
            self.result_order.append(key)
            if len(self.result_order) > 500:
                self.results.pop(self.result_order.popleft(), None)
        self.wake.set()
        return result

    def _command(self, route, payload, request_id, by):
        shapes = {
            "/restart": ({"requestId", "mode"}, {"confirmation"}),
            "/restart/cancel": ({"requestId"}, set()),
            "/updates": ({"requestId", "paused"}, set()),
            "/rollback": ({"requestId", "targetRevision", "confirmation"}, set()),
        }
        required, optional = shapes[route]
        if not required <= set(payload) <= required | optional:
            raise control.Refused(400, "bad-request")
        now = self.clock()
        if route == "/updates":
            if not isinstance(payload["paused"], bool):
                raise control.Refused(400, "bad-request")
            if payload["paused"]:
                if not self.exists("hold"):
                    self.write("hold", dict(by="supervisor", at=_ms(now)))
                self.record("updates", f"automatic updates paused ({by})")
            else:
                (self.root / "hold").unlink(missing_ok=True)
                self.record("updates", f"automatic updates resumed ({by})")
            return self.status()
        if route == "/restart/cancel":
            if self.restart_request is None:
                return dict(accepted=False, status=self.status())
            self.restart_request = None
            self.record("restart", f"pending restart cancelled ({by})")
            return dict(accepted=True, status=self.status())
        if not self.handed_off:
            raise control.Refused(503, "starting")
        if self.busy or self.immediate:
            raise control.Refused(409, "conflict", "busy")
        if route == "/restart":
            mode = payload["mode"]
            if mode == "now":
                if payload.get("confirmation") != RESTART_NOW:
                    raise control.Refused(400, "bad-request")
                self.immediate = dict(id=request_id, at=now, by=by)
            elif mode == "when-idle" and "confirmation" not in payload:
                if self.restart_request is not None:
                    raise control.Refused(409, "conflict", "busy")
                self.restart_request = dict(id=request_id, at=now, by=by)
                self.record("restart", f"restart requested when idle ({by})")
            else:
                raise control.Refused(400, "bad-request")
            return dict(accepted=True, status=self.status())
        if payload["confirmation"] != ROLLBACK or not _REVISION.fullmatch(str(payload["targetRevision"])):
            raise control.Refused(400, "bad-request")
        target, reason = self.rollback_target(self.current())
        if target is None:
            raise control.Refused(409, "conflict", reason)
        if target["revision"] != payload["targetRevision"]:
            raise control.Refused(409, "conflict", "target-mismatch")
        if self.rollback_request is not None:
            raise control.Refused(409, "conflict", "busy")
        self.rollback_request = dict(id=request_id, at=now, by=by, target=target["revision"])
        self.record("rollback", f"rollback to {target['revision']} requested when idle ({by})")
        return self.status()


USAGE = """usage:
  supervisor.py run [--listen 127.0.0.1:PORT | --no-listen]
  supervisor.py status | export
  supervisor.py restart [--now --yes] | cancel | pause | resume | rollback --yes"""


def _parse_listen(value):
    host, _, port = value.rpartition(":")
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    if host not in control.LOOPBACK or not (port.isascii() and port.isdigit() and 0 < int(port) < 65536):
        raise SystemExit(f"--listen takes a loopback HOST:PORT such as {DEFAULT_LISTEN}\n{USAGE}")
    return host, int(port)


def _listen_option(argv):
    rest = argv[1:]
    if rest == ["--no-listen"]:
        return None
    if not rest:
        return _parse_listen(DEFAULT_LISTEN)
    if len(rest) != 2 or rest[0] != "--listen":
        raise SystemExit(USAGE)
    return _parse_listen(rest[1])


def _serve(root, argv):
    tcp = _listen_option(argv)
    lock = (root / "run.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    import host

    runtime = HostRuntime(host)
    supervisor = Supervisor(root, runtime)
    # An unreadable identity leaves environment_id empty, which refuses every remote proof.
    authority = control.Authority(runtime.management_dir / "enrollments.json", supervisor.identity(), root / "control")
    socket_path = root / "control" / "supervisor.sock"
    servers = control.serve(supervisor, authority, socket_path, tcp)

    def shutdown(*_):
        supervisor.stopping.set()
        supervisor.wake.set()

    signal.signal(signal.SIGTERM, shutdown)
    try:
        supervisor.run()
    finally:
        control.shutdown(servers, socket_path)


def _client(root, argv):
    sock = root / "control" / "supervisor.sock"

    def call(method, route, payload=None):
        status, body = control.local_request(sock, method, route, payload)
        if status != 200:
            raise SystemExit(f"refused: {status} {body}")
        return body

    request_id = "cli-" + os.urandom(8).hex()
    verb = argv[0]
    if verb in ("status", "export"):
        return call("GET", "/" + verb)
    if verb == "restart":
        if "--now" not in argv:
            return call("POST", "/restart", dict(requestId=request_id, mode="when-idle"))
        if "--yes" not in argv:
            raise SystemExit("restarting now interrupts active work; pass --yes to confirm")
        return call("POST", "/restart", dict(requestId=request_id, mode="now", confirmation=RESTART_NOW))
    if verb == "cancel":
        return call("POST", "/restart/cancel", dict(requestId=request_id))
    if verb in ("pause", "resume"):
        return call("POST", "/updates", dict(requestId=request_id, paused=verb == "pause"))
    if verb == "rollback":
        target = call("GET", "/status")["updates"]["previousRevision"]
        if "--yes" not in argv or not target:
            raise SystemExit(f"rollback to {target} restarts the backend when idle; pass --yes to confirm")
        return call("POST", "/rollback", dict(requestId=request_id, targetRevision=target, confirmation=ROLLBACK))
    raise SystemExit(USAGE)


def main(argv):
    root = Path(__file__).resolve().parent
    os.umask(0o077)
    if argv[:1] == ["run"]:
        return _serve(root, argv)
    if not argv:
        raise SystemExit(USAGE)
    print(json.dumps(_client(root, argv), indent=2))


if __name__ == "__main__":
    main(sys.argv[1:])
