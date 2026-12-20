from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from mipmap.testflight.desktop import host


class TestCloudHost(unittest.TestCase):
    def test_upstream_and_checkout_must_match(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            (repo / "mipmap").mkdir()
            base = {"version": "1.2.3", "commit": "1" * 40}
            (repo / "mipmap/features.json").write_text(json.dumps({"bases": {"upstream": base}}))
            with patch.object(host.subprocess, "check_output", return_value="2" * 40):
                with self.assertRaisesRegex(ValueError, "checkout"):
                    host.verify_base(repo, "3" * 40)
            with patch.object(host.subprocess, "check_output", side_effect=[
                "3" * 40, "2" * 40 + "\trefs/tags/v1.2.3",
            ]):
                with self.assertRaisesRegex(ValueError, "Upstream tag"):
                    host.verify_base(repo, "3" * 40)

    def test_host_must_match_verified_desktop(self) -> None:
        receipt = dict(
            verified=True, evidenceSummaryPassed=True, repoHead="a" * 40,
            bundleSha256="b" * 64, artifactClass="local-test-unsigned",
        )
        with patch.object(host, "verify_channel", return_value=receipt) as verify:
            host.check_channel(Path("."), "a" * 40, "b" * 64)
            for key in receipt:
                verify.return_value = {**receipt, key: None}
                with self.subTest(key=key), self.assertRaises(ValueError):
                    host.check_channel(Path("."), "a" * 40, "b" * 64)

    def test_archive_step_keeps_the_host_out_of_the_app(self) -> None:
        script = Path(host.__file__).with_name("archive-host.sh")
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            archive = repo / "Ultra Code.xcarchive"
            app = archive / "Products/Applications/Ultra Code.app"
            app.mkdir(parents=True)
            env = {**os.environ, "SRCROOT": str(repo), "ARCHIVE_PATH": str(archive)}
            self.assertNotEqual(subprocess.run([script], env=env).returncode, 0)
            (repo / ".work").mkdir()
            (repo / ".work/UltraHost.tar.gz").write_bytes(b"verified channel")
            subprocess.run([script], env=env, check=True)
            output = archive / "UltraHost.tar.gz"
            self.assertEqual(output.read_bytes(), b"verified channel")
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(app.iterdir()), [])
