"""Run a checkout's client against the local Ultra host or an isolated dev server."""

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen


def live_port(home):
    runtime = json.loads((home / "userdata/server-runtime.json").read_text())
    origin = urlsplit(runtime["origin"])
    if (
        origin.scheme != "http"
        or origin.hostname not in ("localhost", "127.0.0.1")
        or not origin.port
    ):
        raise SystemExit("Dogfood needs a local Ultra host.")
    return origin.port


def launch(root, args):
    parser = argparse.ArgumentParser(prog="./ultra dogfood")
    parser.add_argument(
        "--server", action="store_true", help="Run server changes on a private snapshot"
    )
    flags = parser.parse_args(args)
    live = Path(
        os.environ.get("T3CODE_HOME") or Path.home() / ".mipmap-desktop"
    ).resolve()
    cli = os.environ.get("T3CODE_CLI_PATH") or str(Path.home() / ".ultra-host/t3")
    port = live_port(live)
    branch = subprocess.check_output(
        ["git", "branch", "--show-current"], text=True
    ).strip()
    electron = (
        subprocess.check_output(
            ["node", "apps/desktop/scripts/ensure-electron-runtime.mjs"], text=True
        )
        .strip()
        .splitlines()[-1]
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith("T3CODE_")}
    env.pop("ELECTRON_RUN_AS_NODE", None)
    env["PATH"] = str(root / "node_modules/.bin") + os.pathsep + env["PATH"]
    print(f"Starting {branch}…", flush=True)
    with tempfile.TemporaryDirectory(prefix="ultra-dogfood-") as folder:
        private = Path(folder)
        dev = [
            "node",
            "scripts/dev-runner.ts",
            "dev" if flags.server else "dev:web",
            "--home-dir",
            str(private),
            "--no-seed",
        ]
        if flags.server:
            # Only use the checkout renderer on hosts already opted into native Avatar Studio.
            installed = Path.home() / ".config/ultra-bots"
            studio = root / ".agents/skills/avatar-studio/native-host"
            if (
                (installed / "avatar-studio").is_file()
                and not (installed / "avatar-generator").exists()
                and os.access(studio, os.X_OK)
            ):
                env["T3CODE_BOT_AVATAR_GENERATOR"] = str(studio)
            print("Copying stopped threads into a temporary Ultra home…", flush=True)
            subprocess.run(
                [
                    "node",
                    "apps/server/scripts/migrate-dev-db.ts",
                    "--base-dir",
                    folder,
                    "--source",
                    str(live / "userdata/statev2.sqlite"),
                    "--projects",
                    "100000",
                    "--threads-per-project",
                    "100000",
                ],
                env=env,
                check=True,
                stdout=subprocess.DEVNULL,
            )
            attachments = live / "userdata/attachments"
            if attachments.is_dir():
                shutil.copytree(
                    attachments, private / "userdata/attachments", dirs_exist_ok=True
                )
        else:
            dev.extend(["--port", str(port)])
        log = private / "dev.log"
        with log.open("w") as output:
            runner = subprocess.Popen(
                dev,
                env=env,
                stdout=output,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        try:
            origin = wait_for_dev(runner, log)
            pair = (
                ["node", "apps/server/src/bin.ts", "pair", "--base-dir", folder]
                if flags.server
                else [cli, "pair", "--base-dir", str(live)]
            )
            result = subprocess.check_output(
                [*pair, "--label", "Ultra dogfood"], text=True
            )
            match = re.search(r"Pairing URL: \S+(/pair#token=\S+)", result)
            if not match:
                raise SystemExit("Could not pair the dogfood window.")
            print(
                f"Ultra dogfood · {branch} · {origin} · {'snapshot' if flags.server else 'live'}",
                flush=True,
            )
            config = {
                "url": origin + match[1],
                "branch": branch,
                "server": flags.server,
            }
            return subprocess.run(
                [
                    electron,
                    "mipmap/dev/dogfood-window/main.cjs",
                    "--user-data-dir=" + str(private / "profile"),
                ],
                check=False,
                input=json.dumps(config),
                text=True,
                env=env,
            ).returncode
        finally:
            if runner.poll() is None:
                os.killpg(runner.pid, signal.SIGTERM)
                runner.wait()


def wait_for_dev(runner, log):
    deadline = time.monotonic() + 300
    while runner.poll() is None and time.monotonic() < deadline:
        content = log.read_text(errors="replace")
        match = re.search(r"serverPort=(\d+) webPort=(\d+)", content)
        if match:
            origin = f"http://127.0.0.1:{match[2]}"
            try:
                with urlopen(
                    origin + "/.well-known/t3/environment", timeout=2
                ) as response:
                    if json.load(response).get("environmentId"):
                        return origin
            except (OSError, ValueError):
                pass
        time.sleep(0.5)
    raise SystemExit("Ultra dev startup failed. Check the dev runner and local host.")
