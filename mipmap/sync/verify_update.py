"""Fast maintainer checks before the hosted builds and their packaged journeys."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from mipmap.delivery.errors import DeliveryError
from mipmap.delivery.identity import validate_source_tree
from mipmap.delivery.integrity import sha256_file
from mipmap.delivery.upstream_base import verify_upstream_base
from mipmap.play.release import TESTS
from mipmap.testflight.mobile.prepare import check_clerk_pin


def check_publisher(root: Path) -> None:
    def read(path: str) -> str:
        return subprocess.check_output(
            [
                "gh",
                "api",
                "-H",
                "Accept: application/vnd.github.raw+json",
                f"repos/mipmap-ai/ultra-android-ci/contents/{path}?ref=main",
            ],
            cwd=root,
            text=True,
            timeout=45,
        )

    # Signing uses a separate checkout with an allowlist. Never update its pins from the candidate.
    pins = read("publisher.sha256").splitlines()
    if not pins:
        raise DeliveryError("The Android publisher has no reviewed files.")
    for line in pins:
        match = re.fullmatch(r"([a-f0-9]{64})  (mipmap/[a-z_]+/[a-z_]+\.py)", line)
        if not match:
            raise DeliveryError("Unexpected Android publisher pin. Check the release repository.")
        digest, name = match.groups()
        if (root / name).is_symlink() or sha256_file(root / name) != digest:
            raise DeliveryError(f"Review {name} against the Android publisher before merging.")
    pnpm = json.loads(read("tools/package.json"))["dependencies"]["pnpm"]
    if json.loads((root / "package.json").read_text())["packageManager"] != f"pnpm@{pnpm}":
        raise DeliveryError("The Android builder and Ultra require different pnpm versions.")
    print(f"Android publisher matches {len(pins)} reviewed files and pnpm {pnpm}.", flush=True)


def verify(root: Path) -> None:
    checkout = validate_source_tree(root)
    base = verify_upstream_base(root)
    head = checkout.head_commit
    print(f"Testing Ultra {head} with T3 Code {base.version} ({base.commit}).", flush=True)
    check_clerk_pin(root)
    check_publisher(root)
    evidence = Path(tempfile.mkdtemp(prefix=f"ultra-{head[:10]}-"))
    print(f"Local verification logs and screenshots in {evidence}", flush=True)

    def run(name: str, *args: str, cwd: Path = root, env=None) -> None:
        log = evidence / f"{name}.log"
        with log.open("w") as stream:
            result = subprocess.run(
                args, check=False, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT
            )
        if result.returncode:
            raise DeliveryError(f"{name} failed. See {log}")
        print(f"Passed {name}", flush=True)

    def mobile() -> None:
        env = {**os.environ, "CI": "1", "EXPO_NO_DOTENV": "1", "EXPO_NO_TELEMETRY": "1"}
        run(
            "mobile",
            "vp",
            "test",
            "run",
            *TESTS,
            "src/lib/layout.test.ts",
            "src/lib/android-workspace-navigation.test.ts",
            "src/features/supernova",
            "src/features/picks/picksLayout.test.ts",
            cwd=root / "apps/mobile",
            env=env,
        )
        run(
            "mobile-nitro",
            "vp",
            "test",
            "run",
            "src/features/thread",
            "src/features/home",
            "src/features/devices/threadDevicePreviews.test.ts",
            cwd=root / "apps/mobile-nitro",
            env=env,
        )
        with tempfile.TemporaryDirectory() as bundles:
            run(
                "mobile-bundles",
                "./node_modules/.bin/expo",
                "export",
                "--platform",
                "ios",
                "--platform",
                "android",
                "--max-workers",
                "2",
                "--output-dir",
                bundles,
                cwd=root / "apps/mobile",
                env={**env, "APP_VARIANT": "development"},
            )

    def desktop() -> None:
        run("desktop-bundle", "vp", "run", "build:desktop:bundle")
        run("preload", "node", "apps/desktop/scripts/verify-preload-bundle.mjs")
        run("startup", "node", "apps/web/scripts/verify-eager-chunks.ts")
        for name in (
            "app-opens",
            "thread-tags",
            "feature-controls",
            "supernova-workspace",
            "turn-bookmarks",
            "picks",
        ):
            with tempfile.TemporaryDirectory() as home:
                run(
                    name,
                    "node",
                    f"patcher/journeys/{name}.mjs",
                    "--unpackaged",
                    env={
                        "PATH": os.environ["PATH"],
                        "HOME": home,
                        "LANG": "en_US.UTF-8",
                        "T3_PATCHER_TMP": home,
                        "T3_PATCHER_EVIDENCE": str(evidence / name),
                    },
                )

    run(
        "release-contracts",
        sys.executable,
        "-B",
        "-m",
        "unittest",
        "mipmap.sync.test_migration_numbers",
        "mipmap.sync.test_prepare_update",
        "mipmap.play.release_test",
        "mipmap.testflight.desktop.host_test",
        "mipmap.testflight.packaging_test",
        "mipmap.testflight.ios_test",
        "mipmap.testflight.release_test",
        "mipmap.testflight.mobile.archive_test",
    )
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(task) for task in (mobile, desktop)]
        for result in results:
            result.result()
    validate_source_tree(root, expected_head_commit=head)
    print(f"Local checks passed for {head}. Device and hosted release checks run separately.")
