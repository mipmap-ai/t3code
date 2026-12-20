from __future__ import annotations

import os
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import patch

from mipmap.testflight.mobile.check_archive import check_archive
from mipmap.testflight.mobile.prepare import configuration


@patch.dict(os.environ, {
    "CI_BUILD_NUMBER": "101",
    "ULTRA_SIGNING_TEAM_ID": "AB12CD34EF",
    "ULTRA_IOS_NOTIFICATION_EXTENSION": "1",
    "ULTRA_IOS_ASSOCIATED_DOMAINS": "",
})
class TestCloudArchive(unittest.TestCase):
    def setUp(self) -> None:
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.archive = Path(work.name)
        self.app = self.archive / "Products/Applications/Ultra.app"

    def make_archive(self) -> None:
        cfg = configuration()
        for target in cfg.target_requirements():
            path = self.app if target.role == "main-app" else self.app / "PlugIns" / (target.target_name + ".appex")
            path.mkdir(parents=True)
            (path / "Info.plist").write_bytes(plistlib.dumps({
                "CFBundleIdentifier": target.bundle_id,
                "CFBundleExecutable": target.target_name,
                "CFBundleVersion": cfg.build_number,
                "CFBundleShortVersionString": cfg.version,
            }))
            (path / target.target_name).touch()
        (self.app / "Expo.plist").write_bytes(plistlib.dumps({"EXUpdatesEnabled": False}))
        (self.app / "main.jsbundle").write_bytes(b"test bundle")

    def test_main_and_extensions_match_the_workflow(self) -> None:
        self.make_archive()
        check_archive(self.archive)
        os.environ["ULTRA_IOS_NOTIFICATION_EXTENSION"] = "0"
        with self.assertRaisesRegex(ValueError, "Unexpected or duplicate"):
            check_archive(self.archive)

    def test_missing_notification_extension(self) -> None:
        os.environ["ULTRA_IOS_NOTIFICATION_EXTENSION"] = "0"
        self.make_archive()
        check_archive(self.archive)
        os.environ["ULTRA_IOS_NOTIFICATION_EXTENSION"] = "1"
        with self.assertRaisesRegex(ValueError, "Missing extensions"):
            check_archive(self.archive)

    def test_reject_an_old_widget_and_enabled_updates(self) -> None:
        self.make_archive()
        widget = self.app / "PlugIns/ExpoWidgetsTarget.appex/Info.plist"
        saved = widget.read_bytes()
        widget.write_bytes(plistlib.dumps({**plistlib.loads(saved), "CFBundleVersion": "100"}))
        with self.assertRaisesRegex(ValueError, "Incorrect version"):
            check_archive(self.archive)
        widget.write_bytes(saved)
        (self.app / "Expo.plist").write_bytes(plistlib.dumps({"EXUpdatesEnabled": True}))
        with self.assertRaisesRegex(ValueError, "Expo OTA"):
            check_archive(self.archive)

    def test_reject_invalid_configuration(self) -> None:
        for key, invalid in (
            ("ULTRA_IOS_NOTIFICATION_EXTENSION", ""),
            ("ULTRA_SIGNING_TEAM_ID", "not-a-team"),
            ("CI_BUILD_NUMBER", "0"),
            ("CI_BUILD_NUMBER", "1.1.2"),
        ):
            with self.subTest(key=key), patch.dict(os.environ, {key: invalid}), self.assertRaises(ValueError):
                configuration()
