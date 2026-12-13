from functools import partial
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from mipmap.delivery import install
from mipmap.delivery.errors import DeliveryError
from mipmap.delivery.integrity import compute_bundle_manifest
from mipmap.delivery.tests.fixtures import create_fake_app_bundle


class RestartTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ultra restart ")
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        loader = SourceFileLoader("ultra", str(Path(__file__).resolve().parents[3] / "ultra"))
        runner = module_from_spec(spec_from_loader("ultra", loader))
        loader.exec_module(runner)
        self.runner = runner
        runner.LOCAL = root / "updater"
        runner.ROOT = runner.LOCAL / "runner"
        runner.ROOT.mkdir(parents=True)
        (runner.LOCAL / "next-client").mkdir()
        (runner.LOCAL / "client").mkdir()
        (runner.LOCAL / "client/old").touch()
        runner.APP = create_fake_app_bundle(root / "Applications", short_version="1.0.0")
        source = create_fake_app_bundle(root / "channel", short_version="1.1.0")
        self.digest = compute_bundle_manifest(source).bundle_sha256
        release = dict(
            repoHead="a" * 40, releaseId="test", bundleSha256=self.digest,
            shortVersion="1.1.0", appPath=str(source),
        )
        runner.verify_channel = Mock(return_value=release)
        self.enterContext(patch.object(install, "verify_channel", return_value=release))
        runner.find_running_app_pids = Mock()
        runner.install_release = partial(
            install.install_release, target_app=runner.APP,
            process_checker=runner.find_running_app_pids, codesign_verifier=Mock(),
        )
        runner.time = Mock()
        runner.time.monotonic.return_value = 0
        runner.subprocess = Mock()
        runner.restart_window = Mock()
        self.window = runner.restart_window.RestartWindow.return_value

    def restart(self, processes):
        self.runner.find_running_app_pids.side_effect = processes
        self.runner.apply("install", "test", "a" * 40, self.digest, True, immediate=True)

    def test_reopened_during_shutdown_waits_then_installs_and_reopens(self):
        shutdown = [(1,), (), (2,), (2,), (), ()]
        install_guards = [(), ()]
        launch = [(), (3,)]
        self.restart(shutdown + install_guards + launch)
        self.assertEqual(compute_bundle_manifest(self.runner.APP).bundle_sha256, self.digest)
        self.assertFalse((self.runner.LOCAL / "client/old").exists())
        self.runner.subprocess.run.assert_called_once_with(
            ["/usr/bin/open", str(self.runner.APP)], check=True, timeout=30
        )
        self.window.start.assert_called_once()
        self.window.error.assert_not_called()
        self.window.close.assert_called_once_with()

    def test_reopened_at_swap_preserves_old_app_and_client_without_launch(self):
        before = compute_bundle_manifest(self.runner.APP)
        with self.assertRaises(install.AppRunningError):
            self.restart([(), (), (), (2,)])
        self.assertEqual(compute_bundle_manifest(self.runner.APP), before)
        self.assertTrue((self.runner.LOCAL / "client/old").exists())
        self.runner.subprocess.run.assert_not_called()
        self.window.error.assert_called_once()
        self.window.close.assert_called_once_with()

    def test_open_success_without_a_process_reports_manual_reopen(self):
        self.runner.time.monotonic.side_effect = [0, 0, 16]
        with self.assertRaises(DeliveryError):
            self.restart([(), (), (), (), ()])
        self.assertEqual(compute_bundle_manifest(self.runner.APP).bundle_sha256, self.digest)
        self.assertIn("Applications", self.window.error.call_args.args[0])
        self.window.close.assert_called_once_with()
