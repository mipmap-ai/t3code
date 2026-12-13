#!/usr/bin/env python3
"""Verification tests for compare.py against sibling reference-evidence/ and shifted/missing fixtures."""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess
import sys
import unittest
import tempfile
import os

from PIL import Image, ImageChops, ImageDraw

VISUAL_DIR = pathlib.Path(__file__).resolve().parent
CLI = VISUAL_DIR / "compare.py"
REF_EVIDENCE: pathlib.Path
RUNS_DIR: pathlib.Path


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        capture_output=True,
        text=True,
        check=False,
    )


class TestVisualCompare(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        global REF_EVIDENCE, RUNS_DIR
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        RUNS_DIR = pathlib.Path(tmp.name)
        if "MIPMAP_REFERENCE_EVIDENCE" in os.environ:
            REF_EVIDENCE = pathlib.Path(os.environ["MIPMAP_REFERENCE_EVIDENCE"])
            return
        REF_EVIDENCE = RUNS_DIR / "reference"
        shots = {
            "app-opens": ["app-opens"],
            "duplicate-view": ["launcher", "02-duplicate-view-open", "settings"],
            "patch-updates": ["patch-updates-available", "progress", "passed"],
            "thread-move": ["thread-moved-to-beta"],
            "work-timestamps": ["work-timestamps-fold"],
        }
        for index in range(10):
            shots[f"journey-{index}"] = [str(n) for n in range(6 if index < 6 else 5)]
        for journey, names in shots.items():
            folder = REF_EVIDENCE / journey
            folder.mkdir(parents=True)
            for name in names:
                image = Image.new("RGB", (640, 480), "white")
                ImageDraw.Draw(image).rectangle((40, 40, 260, 210), fill="navy")
                image.save(folder / (name + ".png"))

    def test_01_reference_against_itself(self) -> None:
        out_dir = RUNS_DIR / "self-check"
        proc = run_cli(
            str(REF_EVIDENCE),
            str(REF_EVIDENCE),
            "--out",
            str(out_dir),
            "--baseline-label",
            "reference",
            "--candidate-label",
            "reference-copy",
            "--fail-on-diff",
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")

        report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
        self.assertEqual(report["total_journeys"], 15)
        self.assertEqual(report["total_shots"], 65)
        self.assertEqual(report["mismatch_count"], 0)
        self.assertEqual(report["counts"]["identical"], 65)
        self.assertEqual(report["counts"]["changed"], 0)
        self.assertEqual(report["counts"]["size_mismatch"], 0)
        self.assertEqual(report["counts"]["missing_in_candidate"], 0)
        self.assertEqual(report["counts"]["extra_in_candidate"], 0)
        self.assertTrue((out_dir / "report.md").is_file())
        self.assertGreaterEqual(len(report["sheets"]), 15)
        for rel_sheet in report["sheets"]:
            sheet_path = out_dir / rel_sheet
            self.assertTrue(sheet_path.is_file(), f"Missing sheet {sheet_path}")
            with Image.open(sheet_path) as im:
                self.assertGreater(im.width, 1000)
                self.assertGreater(im.height, 400)

    def test_02_shifted_missing_size_and_extra_fixtures(self) -> None:
        # Build a candidate fixture derived from a subset of reference-evidence
        # covering shifted, localized change, size mismatch, missing shot, missing journey, extra shot, and identical shots.
        fixture_base = RUNS_DIR / "fixture-baseline"
        fixture_cand = RUNS_DIR / "fixture-candidate"
        journeys = [
            "app-opens",
            "duplicate-view",
            "patch-updates",
            "thread-move",
            "work-timestamps",
        ]
        for j in journeys:
            shutil.copytree(REF_EVIDENCE / j, fixture_base / j)
            if j != "work-timestamps":  # Missing entire journey in candidate
                shutil.copytree(REF_EVIDENCE / j, fixture_cand / j)

        # 1. Shifted shot: translate app-opens/app-opens.png by (+20, +14) px
        shifted_path = fixture_cand / "app-opens" / "app-opens.png"
        with Image.open(shifted_path) as im:
            shifted = ImageChops.offset(im.convert("RGBA"), 20, 14)
            shifted.save(shifted_path)

        # 2. Localized UI change: paint a small red box on patch-updates/patch-updates-available.png
        local_path = fixture_cand / "patch-updates" / "patch-updates-available.png"
        with Image.open(local_path) as im:
            edited = im.convert("RGBA")
            draw = ImageDraw.Draw(edited)
            draw.rectangle((120, 90, 420, 170), fill=(220, 40, 60, 255))
            edited.save(local_path)

        # 3. Size mismatch: crop 100px off right and 60px off bottom of thread-move/thread-moved-to-beta.png
        resized_path = fixture_cand / "thread-move" / "thread-moved-to-beta.png"
        with Image.open(resized_path) as im:
            cropped = im.crop((0, 0, im.width - 100, im.height - 60))
            cropped.save(resized_path)

        # 4. Missing single shot: delete duplicate-view/02-duplicate-view-open.png
        (fixture_cand / "duplicate-view" / "02-duplicate-view-open.png").unlink()

        # 5. Extra shot in candidate: copy app-opens.png to app-opens-extra.png
        shutil.copy2(REF_EVIDENCE / "app-opens" / "app-opens.png", fixture_cand / "app-opens" / "app-opens-extra.png")

        # 6. Stray PNG inside logs/ directory must be ignored
        logs_dir = fixture_cand / "app-opens" / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REF_EVIDENCE / "app-opens" / "app-opens.png", logs_dir / "ignored.png")

        out_dir = RUNS_DIR / "fixture-diff"
        proc = run_cli(
            str(fixture_base),
            str(fixture_cand),
            "--out",
            str(out_dir),
            "--baseline-label",
            "reference",
            "--candidate-label",
            "mutated-fixture",
            "--fail-on-diff",
        )
        self.assertEqual(proc.returncode, 1, msg=f"Expected exit 1 with --fail-on-diff; got {proc.returncode}")

        report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
        # Total shots: app-opens(1+1 extra=2) + duplicate-view(3) + patch-updates(3) + thread-move(1) + work-timestamps(1) = 10
        self.assertEqual(report["total_shots"], 10)
        self.assertEqual(report["counts"]["identical"], 4)
        self.assertEqual(report["counts"]["changed"], 2)
        self.assertEqual(report["counts"]["size_mismatch"], 1)
        self.assertEqual(report["counts"]["missing_in_candidate"], 2)
        self.assertEqual(report["counts"]["extra_in_candidate"], 1)

        by_key = {(s["journey"], s["shot"]): s for s in report["shots"]}
        self.assertNotIn(("app-opens", "logs/ignored"), by_key)

        s_shift = by_key[("app-opens", "app-opens")]
        self.assertEqual(s_shift["status"], "changed")
        self.assertGreater(s_shift["changed_pixels"], 1000)
        self.assertGreater(s_shift["rms_diff"], 1.0)
        self.assertIsNotNone(s_shift["diff_bbox"])

        s_local = by_key[("patch-updates", "patch-updates-available")]
        self.assertEqual(s_local["status"], "changed")
        self.assertEqual(s_local["diff_bbox"], [120, 90, 421, 171])

        s_size = by_key[("thread-move", "thread-moved-to-beta")]
        self.assertEqual(s_size["status"], "size_mismatch")
        self.assertNotEqual(s_size["baseline_size"], s_size["candidate_size"])
        self.assertGreater(s_size["changed_pixels"], 0)

        self.assertEqual(by_key[("duplicate-view", "02-duplicate-view-open")]["status"], "missing_in_candidate")
        self.assertEqual(by_key[("work-timestamps", "work-timestamps-fold")]["status"], "missing_in_candidate")
        self.assertEqual(by_key[("app-opens", "app-opens-extra")]["status"], "extra_in_candidate")

        self.assertTrue((out_dir / "sheets" / "mismatches.png").is_file())
        with Image.open(out_dir / "sheets" / "mismatches.png") as im:
            self.assertGreater(im.width, 1500)
            self.assertGreater(im.height, 1000)

    def test_03_single_journey_flat_directory(self) -> None:
        out_dir = RUNS_DIR / "flat-self"
        single = REF_EVIDENCE / "patch-updates"
        proc = run_cli(str(single), str(single), "--out", str(out_dir), "--fail-on-diff")
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
        self.assertEqual(report["total_shots"], 3)
        self.assertEqual(report["counts"]["identical"], 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
