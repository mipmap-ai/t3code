import hashlib
import io
import json
import os
import subprocess
import tempfile
import unittest
import zipfile
from contextlib import ExitStack, redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from mipmap.play import release as runner

SHA = "a" * 40
OTHER = "b" * 40
EDIT = f"{runner.API}/123"


class FakePlay:
    def __init__(self):
        self.calls = []
        self.tracks = []
        self.bundle_code = 4
        self.upload_digest = None
        self.commit_timeout = False
        self.validate_status = 200
        self.commit_count = 0

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def request(self, method, url, **kwargs):
        self.calls.append((method, url))
        if kwargs["allow_redirects"]:
            raise AssertionError("redirects enabled")
        status = 200
        match method, url.removeprefix(EDIT):
            case "POST", runner.API:
                result = {"id": "123"}
            case "GET", "/bundles":
                result = {"bundles": [{"versionCode": 2}]}
            case "GET", "/apks":
                result = {}
            case "GET", "/tracks":
                result = {"tracks": self.tracks}
            case "POST", upload if (
                upload == f"{runner.UPLOAD}/123/bundles?uploadType=media"
            ):
                digest = hashlib.sha256(kwargs["data"].read()).hexdigest()
                result = {
                    "versionCode": self.bundle_code,
                    "sha256": self.upload_digest or digest,
                }
            case "PUT", "/tracks/internal":
                self.staged = kwargs["json"]
                result = self.staged
            case "POST", ":validate":
                result = {"id": "123"}
                status = self.validate_status
            case "POST", ":commit":
                self.tracks = [self.staged]
                self.commit_count += 1
                if self.commit_timeout:
                    raise TimeoutError("private server response")
                result = {"id": "123"}
            case "DELETE", "":
                result = {}
            case _:
                raise AssertionError(f"Unexpected operation {method} {url}")
        return SimpleNamespace(status_code=status, json=lambda: result)


class PlayTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.bundle = self.home / "fixture.aab"
        self.bundle.write_bytes(b"test bundle")
        self.play = FakePlay()
        stack.enter_context(patch.object(runner, "HOME", self.home))
        self.session = stack.enter_context(
            patch.object(runner, "play_session", return_value=self.play)
        )
        self.source = stack.enter_context(
            patch.object(runner, "verify_source", return_value=SHA)
        )
        self.build = stack.enter_context(
            patch.object(runner, "build", return_value=self.bundle)
        )

    def test_plan_and_status_do_not_start_an_edit_or_build(self):
        self.assertEqual(
            runner.release("plan"), {"revision": SHA, "status": "check-play"}
        )
        self.assertEqual(runner.release("status"), {"status": "new"})
        self.session.assert_not_called()
        self.build.assert_not_called()
        self.assertFalse((self.home / "state.json").exists())

    def test_check_only_inserts_reads_and_discards(self):
        self.assertEqual(
            runner.release("check"),
            {"package": "ai.mipmap.ultra", "track": "internal", "highestCode": 3},
        )
        self.assertEqual(
            self.play.calls,
            [
                ("POST", runner.API),
                ("GET", EDIT + "/bundles"),
                ("GET", EDIT + "/apks"),
                ("GET", EDIT + "/tracks"),
                ("DELETE", EDIT),
            ],
        )
        self.source.assert_not_called()
        self.build.assert_not_called()

    def test_signed_release_only_targets_internal_and_is_idempotent(self):
        result = runner.release("run")
        self.assertEqual(
            result, {"revision": SHA, "status": "published", "versionCode": 4}
        )
        self.assertEqual(
            self.play.staged,
            {
                "track": "internal",
                "releases": [
                    {
                        "name": f"Ultra {SHA}",
                        "versionCodes": ["4"],
                        "status": "completed",
                    },
                ],
            },
        )
        self.assertEqual(
            self.play.calls[-3:],
            [
                ("PUT", EDIT + "/tracks/internal"),
                ("POST", EDIT + ":validate"),
                ("POST", EDIT + ":commit"),
            ],
        )
        self.assertEqual(runner.release("run"), result)
        self.assertEqual(runner.release("status"), result)
        self.assertEqual(self.session.call_count, 1)
        self.build.assert_called_once_with(4)
        self.assertEqual((self.home / "state.json").stat().st_mode & 0o777, 0o600)

    def test_recover_lost_commit_response_and_deleted_state_from_internal_track(self):
        self.play.commit_timeout = True
        with self.assertRaises(TimeoutError):
            runner.release("run")
        self.assertEqual(runner.state()["status"], "committing")
        self.assertEqual(runner.release("run")["status"], "published")
        (self.home / "state.json").unlink()
        self.assertEqual(runner.release("run")["versionCode"], 4)
        self.assertEqual(self.play.commit_count, 1)
        self.build.assert_called_once_with(4)

    def test_existing_other_track_and_local_floor_advance_the_code(self):
        self.play.tracks = [
            {
                "track": "production",
                "releases": [
                    {
                        "name": f"Ultra {SHA}",
                        "status": "completed",
                        "versionCodes": ["21", "23"],
                    },
                ],
            }
        ]
        self.play.bundle_code = 24
        self.assertEqual(runner.release("run")["versionCode"], 24)
        runner.record(OTHER, 35, "reserved")
        self.play.tracks = []
        self.play.bundle_code = 36
        self.assertEqual(runner.release("run")["versionCode"], 36)

    def test_head_drift_before_upload_or_commit_discards_edit(self):
        for sequence in (
            [SHA, runner.ReleaseError("changed")],
            [SHA, SHA, runner.ReleaseError("changed")],
        ):
            self.play.bundle_code = runner.state().get("versionCode", 3) + 1
            self.source.side_effect = sequence
            with self.assertRaisesRegex(runner.ReleaseError, "changed"):
                runner.release("run")
            self.assertEqual(self.play.calls[-1], ("DELETE", EDIT))
            self.assertEqual(self.play.commit_count, 0)

    def test_incorrect_hash_or_version_and_rejected_validation_cannot_publish(self):
        self.play.upload_digest = "wrong"
        with self.assertRaisesRegex(runner.ReleaseError, "digest"):
            runner.release("run")
        self.play.upload_digest = None
        with self.assertRaisesRegex(runner.ReleaseError, "version"):
            runner.release("run")
        self.play.bundle_code = 6
        self.play.validate_status = 403
        with self.assertRaisesRegex(runner.ReleaseError, "HTTP 403"):
            runner.release("run")
        self.assertEqual(self.play.calls[-1], ("DELETE", EDIT))
        self.assertEqual(self.play.commit_count, 0)

    def test_build_failure_cleanup_and_hidden_exception_details(self):
        self.build.side_effect = ValueError("private build details")
        output = io.StringIO()
        with patch("sys.argv", ["release", "run"]), redirect_stderr(output):
            self.assertEqual(runner.main(), 2)
        self.assertNotIn("private", output.getvalue())
        self.assertEqual(self.play.calls[-1], ("DELETE", EDIT))
        self.assertEqual(self.play.commit_count, 0)

    def test_lock_and_private_file_checks(self):
        with (
            runner.release_lock(),
            self.assertRaises(runner.ReleaseError),
            runner.release_lock(),
        ):
            pass
        key = self.home / "publisher.json"
        key.touch(mode=0o600)
        self.assertEqual(runner.private_file("publisher.json"), key)
        key.chmod(0o644)
        with self.assertRaises(runner.ReleaseError):
            runner.private_file("publisher.json")
        key.unlink()
        key.symlink_to(self.bundle)
        with self.assertRaises(runner.ReleaseError):
            runner.private_file("publisher.json")

    def test_signature_and_native_startup_regression(self):
        for signed, observe in ((True, True), (False, False), (True, False)):
            with zipfile.ZipFile(self.bundle, "w") as archive:
                archive.writestr("base/assets/index.android.bundle", b"js")
                archive.writestr(
                    "base/dex/classes.dex",
                    b"Project ID is required to send observability metrics"
                    if observe
                    else b"ok",
                )
                if signed:
                    archive.writestr("META-INF/UPLOAD.RSA", b"fixture")
            if signed and not observe:
                runner.verify_bundle(self.bundle)
            else:
                with self.assertRaises(runner.ReleaseError):
                    runner.verify_bundle(self.bundle)


class SourceAndBuildTests(unittest.TestCase):
    def test_gate_checks_remote_and_current_live_commit(self):
        with (
            patch("subprocess.run") as git,
            patch.object(runner, "validate_source_tree") as tree,
            patch.object(runner, "ROOT", Path.cwd()),
        ):
            tree.return_value.head_commit = SHA

            def results(*lines):
                return [subprocess.CompletedProcess([], 0, line) for line in lines]

            git.side_effect = results("feature")
            with self.assertRaises(runner.ReleaseError):
                runner.verify_source()
            git.side_effect = results(
                "ultra", "https://github.com/pingdotgg/t3code.git"
            )
            with self.assertRaises(runner.ReleaseError):
                runner.verify_source()
            git.side_effect = results(
                "ultra", runner.ORIGIN, SHA, OTHER + "\trefs/heads/ultra"
            )
            with self.assertRaises(runner.ReleaseError):
                runner.verify_source()
            git.side_effect = results(
                "ultra", runner.ORIGIN, SHA, SHA + "\trefs/heads/ultra"
            )
            self.assertEqual(runner.verify_source(SHA), SHA)
            tree.assert_called_with(runner.ROOT, expected_head_commit=SHA)

    def test_push_config_only_accepts_the_ultra_android_client(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(runner, "HOME", Path(directory)),
        ):
            path = Path(directory) / "google-services.json"
            client = {
                "client_info": {
                    "mobilesdk_app_id": "1:123:android:abc",
                    "android_client_info": {"package_name": runner.PACKAGE},
                },
                "api_key": [{"current_key": "test"}],
            }
            config = {"project_info": {"project_number": "123"}, "client": [client]}
            path.write_text(json.dumps(config))
            path.chmod(0o600)
            self.assertEqual(runner.android_push_config(), path)
            client["client_info"]["android_client_info"]["package_name"] = (
                "com.t3tools.t3code"
            )
            path.write_text(json.dumps(config))
            with self.assertRaises(runner.ReleaseError):
                runner.android_push_config()

    def test_release_memory_uses_only_the_generated_limits(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / "gradle.properties"
            limits = "org.gradle.jvmargs=-Xmx6144m -XX:MaxMetaspaceSize=1536m -XX:-HeapDumpOnOutOfMemoryError"
            config.write_text("org.gradle.parallel=true\n" + limits + "\n")
            self.assertEqual(runner.release_jvm_args(root), "-D" + limits)
            for invalid in ("", limits + "\n" + limits, limits + " -javaagent:unexpected"):
                config.write_text(invalid)
                with self.assertRaises(runner.ReleaseError):
                    runner.release_jvm_args(root)

    def test_android_commands_use_only_release_environment_and_test_before_build(self):
        calls = []

        def run(command, **kwargs):
            calls.append((command, dict(kwargs["env"])))
            if "prebuild" in command:
                android = kwargs["cwd"] / "android"
                android.mkdir(parents=True)
                (android / "gradle.properties").write_text(
                    "org.gradle.jvmargs=-Xmx6144m -XX:MaxMetaspaceSize=1536m -XX:-HeapDumpOnOutOfMemoryError\n"
                )
            return subprocess.CompletedProcess(command, 0)

        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(runner, "HOME", Path(directory)),
            patch.object(runner, "ROOT", Path(directory)),
            patch.object(
                runner, "private_file", side_effect=lambda name: Path(directory) / name
            ),
            patch.dict(
                os.environ, {"JAVA_HOME": directory, "EXPO_PUBLIC_TOKEN": "private"}
            ),
            patch.object(runner, "verify_bundle"),
            patch.object(
                runner,
                "android_push_config",
                return_value=Path(directory) / "google-services.json",
            ),
            patch("subprocess.run", side_effect=run),
        ):
            runner.build(44)
        self.assertEqual(calls[0][0][:5], ["pnpm", "exec", "vp", "test", "run"])
        self.assertNotIn("ULTRA_ANDROID_PLAY", calls[0][1])
        self.assertIn("--no-install", calls[1][0])
        self.assertIn("--no-daemon", calls[2][0])
        self.assertIn(
            "-Dorg.gradle.jvmargs=-Xmx6144m -XX:MaxMetaspaceSize=1536m -XX:-HeapDumpOnOutOfMemoryError",
            calls[2][0],
        )
        self.assertIn(":app:bundleRelease", calls[2][0])
        self.assertIn("-PreactNativeArchitectures=arm64-v8a", calls[2][0])
        self.assertIn("-verify", calls[3][0])
        for _, env in calls:
            self.assertNotIn("EXPO_PUBLIC_TOKEN", env)
        for _, env in calls[1:]:
            self.assertEqual(env["ULTRA_ANDROID_VERSION_CODE"], "44")
            self.assertEqual(env["ULTRA_ANDROID_PLAY"], "1")
            self.assertEqual(
                env["ULTRA_ANDROID_GOOGLE_SERVICES_FILE"],
                str(Path(directory) / "google-services.json"),
            )

    def test_build_failure_surfaces_sanitized_log_tail_and_keeps_log_private(self):
        def failing_run(command, **kwargs):
            log_file = kwargs["stdout"]
            if ":app:bundleRelease" in command:
                log_file.write(
                    b"FAILURE: java.lang.OutOfMemoryError: Java heap space (secret=top-secret-pw)\n"
                )
                return subprocess.CompletedProcess(command, 1)
            return subprocess.CompletedProcess(command, 0)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            (home / "upload.pass").write_text("top-secret-pw\n", encoding="utf-8")
            (home / "upload.pass").chmod(0o600)
            stderr = io.StringIO()
            with (
                patch.object(runner, "HOME", home),
                patch.object(runner, "ROOT", home),
                patch.object(runner, "release_jvm_args", return_value="-Dorg.gradle.jvmargs=-Xmx6144m"),
                patch.object(runner, "private_file", side_effect=lambda name: home / name),
                patch.dict(os.environ, {"JAVA_HOME": directory}),
                patch.object(
                    runner,
                    "android_push_config",
                    return_value=home / "google-services.json",
                ),
                patch("subprocess.run", side_effect=failing_run),
                redirect_stderr(stderr),
                self.assertRaisesRegex(runner.ReleaseError, "signed release failed \\(exit 1\\)"),
            ):
                runner.build(59)
            err_text = stderr.getvalue()
            self.assertIn("OutOfMemoryError: Java heap space", err_text)
            self.assertIn("[REDACTED]", err_text)
            self.assertNotIn("top-secret-pw", err_text)
            log_path = home / "logs/build-59-signed-release.log"
            self.assertTrue(log_path.is_file())
            self.assertEqual(log_path.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
