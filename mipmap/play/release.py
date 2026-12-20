"""Publish a verified merged Ultra revision to Google Play internal testing."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import zipfile
from contextlib import contextmanager, suppress
from pathlib import Path

from mipmap.delivery.errors import TreeValidationError
from mipmap.delivery.identity import validate_source_tree

ROOT = Path(__file__).resolve().parents[2]
HOME = Path.home() / ".ultra-play"
ORIGIN = "https://github.com/mipmap-ai/t3code.git"
PACKAGE = "ai.mipmap.ultra"
API = f"https://androidpublisher.googleapis.com/androidpublisher/v3/applications/{PACKAGE}/edits"
UPLOAD = API.replace("/androidpublisher/v3/", "/upload/androidpublisher/v3/")
MAX_CODE = 2_100_000_000
TESTS = (
    "app.config.test.ts",
    "src/lib/mobileTheme.test.ts",
    "src/dependency-graph.test.ts",
)


class ReleaseError(Exception):
    pass


def verify_source(expected=None):
    def git(*args):
        result = subprocess.run(
            ["git", *args],
            cwd=ROOT,
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
            env={
                "PATH": os.environ["PATH"],
                "GIT_TERMINAL_PROMPT": "0",
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_NOSYSTEM": "1",
            },
        )
        if result.returncode:
            raise ReleaseError("Could not verify Ultra source with Git")
        return result.stdout.strip()

    if Path.cwd().resolve() != ROOT or git("branch", "--show-current") != "ultra":
        raise ReleaseError("Run in the dedicated Ultra clone on branch ultra")
    if git("remote", "get-url", "origin") not in {ORIGIN, ORIGIN.removesuffix(".git")}:
        raise ReleaseError("Unexpected origin for Ultra")
    head = validate_source_tree(ROOT, expected_head_commit=expected).head_commit
    if git("rev-parse", "refs/remotes/origin/ultra") != head or (
        git("ls-remote", "--exit-code", ORIGIN, "refs/heads/ultra")
        != f"{head}\trefs/heads/ultra"
    ):
        raise ReleaseError(
            "Fetch and fast-forward the dedicated clone to the published Ultra head"
        )
    return head


def private_file(name):
    path = HOME / name
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise ReleaseError(f"{name} must be an owner-only regular file")
    return path


@contextmanager
def release_lock():
    with (HOME / "release.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ReleaseError("Another Ultra Play release is running") from None
        yield


def state():
    path = HOME / "state.json"
    if not path.exists():
        return {}
    data = json.loads(private_file("state.json").read_text())
    if (
        not re.fullmatch("[a-f0-9]{40}", data["revision"])
        or data["status"] not in {"reserved", "committing", "published"}
        or type(data["versionCode"]) is not int
        or not 1 <= data["versionCode"] <= MAX_CODE
    ):
        raise ReleaseError("Invalid Ultra Play release state")
    return {key: data[key] for key in ("revision", "versionCode", "status")}


def record(revision, code, status):
    data = {"revision": revision, "versionCode": code, "status": status}
    with tempfile.NamedTemporaryFile(mode="w", dir=HOME, delete=False) as out:
        json.dump(data, out)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, HOME / "state.json")
    return data


@contextmanager
def play_session():
    from google.auth.exceptions import GoogleAuthError
    from google.auth.transport.requests import AuthorizedSession
    from google.oauth2.service_account import Credentials
    from requests.exceptions import RequestException

    try:
        credentials = Credentials.from_service_account_file(
            str(private_file("publisher.json")),
            scopes=["https://www.googleapis.com/auth/androidpublisher"],
        )
        with AuthorizedSession(credentials) as session:
            yield session
    except (GoogleAuthError, RequestException) as exc:
        raise ReleaseError(
            f"Play authentication or transport failed ({type(exc).__name__})"
        ) from None


class Edit:
    def __init__(self, session):
        self.session = session
        self.committed = False
        self.id = self.request("POST", API, json={})["id"]
        if not re.fullmatch("[a-zA-Z0-9_-]+", self.id):
            raise ReleaseError("Invalid Play edit ID")
        self.url = f"{API}/{self.id}"

    def request(self, method, url, **kwargs):
        response = self.session.request(
            method, url, timeout=(30, 600), allow_redirects=False, **kwargs
        )
        if not 200 <= response.status_code < 300:
            operation = url.split("?")[0].rsplit("/", 1)[-1].rsplit(":", 1)[-1]
            if operation not in {
                "tracks",
                "internal",
                "bundles",
                "apks",
                "validate",
                "commit",
            }:
                operation = "edit"
            raise ReleaseError(
                f"Google Play {method} {operation} failed (HTTP {response.status_code})"
            )
        return {} if method == "DELETE" else response.json()

    def inspect(self, revision):
        codes = [3]
        existing = None
        for resource in ("bundles", "apks"):
            items = self.request("GET", f"{self.url}/{resource}").get(resource, [])
            codes.extend(int(item["versionCode"]) for item in items)
        for track in self.request("GET", f"{self.url}/tracks").get("tracks", []):
            for release in track.get("releases", []):
                versions = [int(n) for n in release.get("versionCodes", [])]
                codes.extend(versions)
                if (
                    revision
                    and track["track"] == "internal"
                    and release.get("name") == f"Ultra {revision}"
                    and release["status"] == "completed"
                    and versions
                ):
                    existing = max(versions)
        return max(codes), existing

    def stage(self, path, revision, code):
        with path.open("rb") as bundle:
            digest = hashlib.file_digest(bundle, "sha256").hexdigest()
            bundle.seek(0)
            uploaded = self.request(
                "POST",
                f"{UPLOAD}/{self.id}/bundles?uploadType=media",
                data=bundle,
                headers={"Content-Type": "application/octet-stream"},
            )
        if uploaded["versionCode"] != code or uploaded["sha256"].lower() != digest:
            raise ReleaseError("Play returned a different version or digest")
        target = {
            "track": "internal",
            "releases": [
                {
                    "name": f"Ultra {revision}",
                    "versionCodes": [str(code)],
                    "status": "completed",
                }
            ],
        }
        track = self.request("PUT", f"{self.url}/tracks/internal", json=target)
        if (
            track.get("track") != "internal"
            or len(track["releases"]) != 1
            or not all(
                track["releases"][0].get(key) == value
                for key, value in target["releases"][0].items()
            )
        ):
            raise ReleaseError("Unexpected Play internal release")
        self.request("POST", self.url + ":validate")

    def commit(self):
        receipt = self.request("POST", self.url + ":commit")
        if receipt.get("id") != self.id:
            raise ReleaseError("Play commit not confirmed")
        self.committed = True


@contextmanager
def temporary_edit():
    with play_session() as session:
        edit = Edit(session)
        try:
            yield edit
        finally:
            if not edit.committed:
                with suppress(Exception):
                    edit.request("DELETE", edit.url)


def android_push_config():
    path = private_file("google-services.json")
    config = json.loads(path.read_text())
    clients = config.get("client", [])
    if (
        len(clients) != 1
        or clients[0]
        .get("client_info", {})
        .get("android_client_info", {})
        .get("package_name")
        != PACKAGE
        or not config.get("project_info", {}).get("project_number")
        or not clients[0].get("client_info", {}).get("mobilesdk_app_id")
        or not any(key.get("current_key") for key in clients[0].get("api_key", []))
        or "private_key" in json.dumps(config)
    ):
        raise ReleaseError(
            "Expected Firebase client configuration for Ultra Android only"
        )
    return path


def release_jvm_args(android: Path) -> str:
    # User Gradle properties take priority over Expo's project settings. Pass the
    # release plugin's generated memory limits directly to this Gradle process.
    lines = (android / "gradle.properties").read_text(encoding="utf-8").splitlines()
    setting = "org.gradle.jvmargs="
    values = [line.removeprefix(setting) for line in lines if line.startswith(setting)]
    if len(values) != 1 or not re.fullmatch(
        r"-Xmx[1-9][0-9]*m -XX:MaxMetaspaceSize=[1-9][0-9]*m -XX:-HeapDumpOnOutOfMemoryError",
        values[0],
    ):
        raise ReleaseError("Expected Ultra's generated Gradle release memory settings")
    return "-D" + setting + values[0]


def build(code):
    mobile = ROOT / "apps/mobile"
    android = mobile / "android"
    bundle = android / "app/build/outputs/bundle/release/app-release.aab"
    signing = private_file("play-sign.gradle")
    private_file("upload.p12")
    private_file("upload.pass")
    env = {
        key: os.environ[key]
        for key in (
            "HOME",
            "PATH",
            "LANG",
            "TMPDIR",
            "JAVA_HOME",
            "ANDROID_HOME",
            "ANDROID_SDK_ROOT",
        )
        if key in os.environ
    }
    env.update(CI="1", EXPO_NO_DOTENV="1")

    def sanitize(text):
        with suppress(OSError):
            secret = (HOME / "upload.pass").read_text(encoding="utf-8").strip()
            if secret:
                text = text.replace(secret, "[REDACTED]")
        return text

    def run(stage, command, directory):
        print(f"Ultra Play: {stage}", file=sys.stderr, flush=True)
        logs_dir = HOME / "logs"
        logs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        slug = re.sub(r"[^a-z0-9]+", "-", stage.lower()).strip("-") or "stage"
        log_path = logs_dir / f"build-{code}-{slug}.log"
        fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as log_file:
            result = subprocess.run(
                command,
                cwd=directory,
                check=False,
                env=env,
                timeout=3600,
                stdin=subprocess.DEVNULL,
                stdout=log_file,
                stderr=subprocess.STDOUT,
            )
        if result.returncode:
            with suppress(OSError):
                lines = [
                    line
                    for line in log_path.read_text(
                        encoding="utf-8", errors="replace"
                    ).splitlines()
                    if line.strip()
                ]
                tail = sanitize("\n".join(lines[-40:]))[-4000:]
                if tail:
                    print(tail, file=sys.stderr, flush=True)
            raise ReleaseError(f"{stage} failed (exit {result.returncode})")

    run("mobile tests", ["pnpm", "exec", "vp", "test", "run", *TESTS], mobile)
    env.update(
        ULTRA_ANDROID_PLAY="1",
        ULTRA_ANDROID_GOOGLE_SERVICES_FILE=str(android_push_config()),
        APP_VARIANT="production",
        NODE_ENV="production",
        ULTRA_ANDROID_VERSION_CODE=str(code),
    )
    run(
        "Android prebuild",
        ["pnpm", "exec", "expo", "prebuild", "--platform", "android", "--no-install"],
        mobile,
    )
    if bundle.is_file():
        bundle.unlink()
    run(
        "signed release",
        [
            "./gradlew",
            "--no-daemon",
            release_jvm_args(android),
            "-I",
            str(signing),
            "-PreactNativeArchitectures=arm64-v8a",
            ":app:bundleRelease",
        ],
        android,
    )
    run(
        "bundle signature",
        [str(Path(env["JAVA_HOME"]) / "bin/jarsigner"), "-verify", str(bundle)],
        android,
    )
    verify_bundle(bundle)
    return bundle


def verify_bundle(bundle):
    with zipfile.ZipFile(bundle) as archive:
        dex = [
            name
            for name in archive.namelist()
            if name.startswith("base/dex/") and name.endswith(".dex")
        ]
        if not dex or "base/assets/index.android.bundle" not in archive.namelist():
            raise ReleaseError("Incomplete Ultra Android bundle")
        if not any(
            name.startswith("META-INF/") and name.endswith((".RSA", ".DSA", ".EC"))
            for name in archive.namelist()
        ):
            raise ReleaseError("Missing upload signature")
        if any(
            b"Project ID is required to send observability metrics"
            in archive.read(name)
            for name in dex
        ):
            raise ReleaseError("Native Expo Observe still included in the release")


def release(action):
    if action == "check":
        with temporary_edit() as edit:
            maximum, _ = edit.inspect(None)
        return {"package": PACKAGE, "track": "internal", "highestCode": maximum}
    previous = state()
    if action == "status":
        return previous or {"status": "new"}
    revision = verify_source()
    done = (
        previous.get("revision") == revision and previous.get("status") == "published"
    )
    if action == "plan":
        return {"revision": revision, "status": "published" if done else "check-play"}
    if action != "run":
        raise ReleaseError("Unknown release action")
    if done:
        return previous
    with temporary_edit() as edit:
        maximum, existing = edit.inspect(revision)
        if existing:
            return record(revision, existing, "published")
        code = max(maximum, previous.get("versionCode", 0)) + 1
        if code > MAX_CODE:
            raise ReleaseError("Android version code exhausted")
        record(revision, code, "reserved")
        bundle = build(code)
        verify_source(revision)
        edit.stage(bundle, revision, code)
        verify_source(revision)
        record(revision, code, "committing")
        edit.commit()
        return record(revision, code, "published")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["plan", "status", "check", "run"])
    action = parser.parse_args().action
    os.umask(0o077)
    try:
        if action in {"run", "check"}:
            with release_lock():
                result = release(action)
        else:
            result = release(action)
        print(json.dumps(result))
        return 0
    except ReleaseError as exc:
        print(str(exc), file=sys.stderr)
    except (
        ImportError,
        LookupError,
        OSError,
        TypeError,
        ValueError,
        subprocess.SubprocessError,
        TreeValidationError,
        zipfile.BadZipFile,
    ) as exc:
        # Never print response bodies, credential parser errors, or authentication headers.
        print(f"Ultra Play failed ({type(exc).__name__})", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
