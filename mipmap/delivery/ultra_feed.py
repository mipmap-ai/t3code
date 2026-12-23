"""Trusted Ultra branch -> isolated build -> pinned local installer."""

from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from .channel import verify_channel
from .env import build_isolated_environment
from .errors import DeliveryError
from .install import install_status
from .pipeline import PipelineConfig, run_pipeline
from .upstream_base import (
    FEATURES_PATH,
    UPSTREAM_RECORD_PATH,
    parse_upstream_base,
    read_upstream_base,
)

FORK = "https://github.com/mipmap-ai/t3code.git"
UPSTREAM = "https://github.com/pingdotgg/t3code.git"
BRANCH = "refs/heads/ultra"
SHA = re.compile("[0-9a-f]{40}")


def version_tuple(value):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
        raise DeliveryError("Invalid stable release version.")
    return tuple(map(int, value.split(".")))


def git(root, *args):
    env = dict(
        PATH="/usr/bin:/bin",
        HOME=str(Path.home()),
        GIT_TERMINAL_PROMPT="0",
        GIT_CONFIG_GLOBAL="/dev/null",
        GIT_CONFIG_NOSYSTEM="1",
    )
    result = subprocess.run(
        ["/usr/bin/git", *args], cwd=root, env=env, capture_output=True, text=True, timeout=90
    )
    if result.returncode:
        raise DeliveryError(
            "Could not verify Ultra history. Check the source volume and GitHub connection."
        )
    return result.stdout.strip()


def published(root):
    line = git(root, "ls-remote", "--exit-code", FORK, BRANCH).split()
    if len(line) != 2 or not SHA.fullmatch(line[0]) or line[1] != BRANCH:
        raise DeliveryError("Invalid Ultra branch response.")
    return line[0]


def latest_stable(root):
    refs = git(root, "ls-remote", "--tags", "--refs", UPSTREAM, "refs/tags/v*")
    tags = re.findall(r"refs/tags/v(\d+\.\d+\.\d+)$", refs, re.M)
    if not tags:
        raise DeliveryError("No stable T3 release was returned.")
    return max(tags, key=version_tuple)


def published_base(mirror, pin):
    """The upstream base recorded in the exact pinned tree."""

    def show(path):
        listed = git(mirror, "ls-tree", "--name-only", pin, "--", path)
        return git(mirror, "show", f"{pin}:{path}") if listed else None

    return parse_upstream_base(show(FEATURES_PATH) or "", show(UPSTREAM_RECORD_PATH))


def inspect(base, local, pin):
    if not SHA.fullmatch(pin):
        raise DeliveryError("Invalid Ultra revision.")
    state = install_status(shadow_root=local)["installedState"] or {}
    digest = state.get("activeBundleSha256", "")
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise DeliveryError("No verified Ultra installation record.")
    record = json.loads((local / "revisions" / digest).read_text())
    active = record["commit"]
    if not SHA.fullmatch(active):
        raise DeliveryError("Invalid installed revision.")
    mirror = base / "ultra-feed.git"
    if not mirror.exists():
        with tempfile.TemporaryDirectory(dir=base) as tmp:
            git(
                base,
                "clone",
                "--local",
                "--bare",
                "--no-hardlinks",
                str(base / "integration"),
                tmp + "/feed",
            )
            (Path(tmp) / "feed").rename(mirror)
    for commit in (active, pin):
        try:
            git(mirror, "cat-file", "-e", commit + "^{commit}")
        except DeliveryError:
            git(mirror, "fetch", "--no-tags", FORK, commit)
        git(mirror, "update-ref", "refs/ultra/verified/" + commit, commit)
    tree = git(mirror, "rev-parse", pin + "^{tree}")
    current = git(mirror, "rev-parse", active + "^{tree}") == tree
    if not current:
        try:
            git(mirror, "merge-base", "--is-ancestor", active, pin)
        except DeliveryError as exc:
            raise DeliveryError(
                "Published Ultra history differs from this build. Review it in the Ultra project."
            ) from exc
    version, upstream = published_base(mirror, pin)
    try:
        git(mirror, "merge-base", "--is-ancestor", upstream, pin)
    except DeliveryError as exc:
        raise DeliveryError("Ultra does not contain the T3 release it names.") from exc
    if version_tuple(version) < version_tuple(state["activeShortVersion"]):
        raise DeliveryError("Ultra branch would downgrade this installation.")
    return version, current, mirror


def prepare(base, mirror, pin, version, channel):
    with tempfile.TemporaryDirectory(dir=base, prefix="ultra-build-") as tmp:
        repo = Path(tmp) / "source"
        git(base, "clone", "--no-checkout", "--local", str(mirror), str(repo))
        git(repo, "checkout", "--detach", pin)
        upstream = read_upstream_base(repo)
        if upstream.version != version:
            raise DeliveryError("The Ultra checkout names a different T3 release.")
        tag = "refs/tags/v" + version
        try:
            tagged = git(repo, "rev-parse", tag + "^{commit}")
        except DeliveryError:
            git(repo, "fetch", "--no-tags", UPSTREAM, tag + ":" + tag)
            tagged = git(repo, "rev-parse", tag + "^{commit}")
        if tagged != upstream.commit:
            raise DeliveryError("The T3 tag differs from the Ultra release manifest.")
        git(repo, "merge-base", "--is-ancestor", tagged, pin)
        isolated = build_isolated_environment(
            repo_root=repo,
            shadow_root=channel,
            run_id=f"prepare-{time.time_ns()}",
            version=version,
            features_payload=[],
        )
        with (channel / "prepare.log").open("w") as log:
            for command in (
                ["pnpm", "install", "--frozen-lockfile"],
                ["apps/web/node_modules/.bin/playwright", "install", "chromium"],
            ):
                subprocess.run(
                    command,
                    cwd=repo,
                    env=isolated.env,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    timeout=1200,
                    check=True,
                )
        run_pipeline(
            PipelineConfig(
                repo_root=repo,
                shadow_root=channel,
                build_version=version,
                expected_head_commit=pin,
                public_connect="required",
                verify_workers=3,
            )
        )


def app_action(local, action, requested, queue):
    base = Path((local / "client/base").read_text())
    if not base.is_absolute() or not base.is_dir():
        raise DeliveryError("Connect the Ultra source volume to check for updates.")
    channel = base / "local-channel"
    with (local / "feed.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise DeliveryError("Another Ultra update operation is already running.") from exc
        pin = published(base)
        if action != "app-check" and requested != pin:
            raise DeliveryError("Ultra changed. Check for updates again.")
        version, current, mirror = inspect(base, local, pin)
        status = "current" if current else "available"
        message = f"Ultra {version} · {pin[:10]}"
        pending = False
        receipt = local / "prepared.json"
        if action == "app-check":
            if not current and receipt.exists():
                saved = json.loads(receipt.read_text())
                if saved["commit"] == pin:
                    try:
                        if matches(channel, saved):
                            status = "downloaded"
                    except DeliveryError:
                        receipt.unlink(missing_ok=True)
            try:
                latest = latest_stable(base)
                pending = version_tuple(latest) > version_tuple(version)
                if pending:
                    message += f" · T3 Code {latest} is available. Awaiting Ultra integration."
            except (DeliveryError, subprocess.TimeoutExpired):
                message += " · Could not check upstream T3 Code."
        elif current:
            raise DeliveryError("This Ultra revision is already installed.")
        elif action == "app-download":
            try:
                prepare(base, mirror, pin, version, channel)
            except (subprocess.SubprocessError, DeliveryError) as exc:
                raise DeliveryError(
                    "Ultra build or verification failed. Review the local-channel logs in the Ultra project."
                ) from exc
            release = verify_channel(shadow_root=channel)
            if release["repoHead"] != pin or published(base) != pin:
                raise DeliveryError("Ultra changed during verification. Check again.")
            saved = dict(commit=pin, release=release["releaseId"], digest=release["bundleSha256"])
            tmp = receipt.with_suffix(".tmp")
            tmp.write_text(json.dumps(saved))
            tmp.replace(receipt)
            status = "downloaded"
        elif action == "app-install":
            saved = json.loads(receipt.read_text())
            if saved["commit"] != pin or not matches(channel, saved):
                raise DeliveryError("Prepared Ultra changed. Download again.")
            queue(base, saved)
            status = "queued"
        else:
            raise DeliveryError("Unknown Ultra update action.")
        return dict(
            status=status, version=version, pin=pin, message=message, upstreamPending=pending
        )


def matches(channel, saved):
    release = verify_channel(shadow_root=channel)
    return (release["repoHead"], release["releaseId"], release["bundleSha256"]) == (
        saved["commit"],
        saved["release"],
        saved["digest"],
    )
