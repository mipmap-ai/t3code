from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from mipmap.delivery.constants import (
    ArtifactClass,
    PINNED_NODE_VERSION,
    PINNED_PNPM_VERSION,
    PUBLIC_CONNECT_ENV_KEYS,
)
from mipmap.delivery.env import (
    build_isolated_environment,
    load_public_connect_env,
    write_build_env_script,
)
from mipmap.delivery.errors import PathGuardError, PolicyViolationError
from mipmap.delivery.paths import (
    assert_isolated_shadow_root,
    assert_not_production_path,
    assert_safe_relative_path,
    assert_valid_install_target,
    resolve_contained_path,
)
from mipmap.delivery.tests.fixtures import SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE


class PathsAndEnvTests(unittest.TestCase):
    def test_rejects_production_and_system_paths(self) -> None:
        home = Path.home()
        forbidden = [
            Path("/"),
            Path("/tmp"),
            Path("/Applications"),
            Path("/Applications/Ultra.app"),
            Path("/System/Library"),
            home,
            home / "Applications" / "Ultra.app",
            home / "Library" / "Application Support" / "Mipmap",
            home / ".t3" / "userdata",
        ]
        for path in forbidden:
            with self.subTest(path=str(path)):
                with self.assertRaises(PathGuardError):
                    assert_not_production_path(path)

    def test_rejects_relative_traversal_and_symlink_escape(self) -> None:
        with self.assertRaises(PathGuardError):
            assert_safe_relative_path("../escape")
        with self.assertRaises(PathGuardError):
            assert_safe_relative_path("/etc/passwd")

        with tempfile.TemporaryDirectory(prefix="mipmap-guard-") as tmp:
            root = Path(tmp)
            base = root / "base"
            outside = root / "outside"
            base.mkdir()
            outside.mkdir()
            (outside / "secret.txt").write_text("secret", encoding="utf-8")
            (base / "link").symlink_to(outside)

            with self.assertRaises(PathGuardError):
                resolve_contained_path(base, Path("link/secret.txt"))

    def test_rejects_shadow_root_overlapping_repo_root(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-guard-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            with self.assertRaises(PathGuardError):
                assert_isolated_shadow_root(repo, repo_root=repo)
            with self.assertRaises(PathGuardError):
                assert_isolated_shadow_root(root, repo_root=repo)

    def test_isolated_env_strict_allowlist_known_path_compilers_and_rustup(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-env-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            fake_bin = root / "fake-local-bin"
            pinned_node = root / "node-26.14.0" / "bin"
            pinned_pnpm = root / "pnpm-12.26.0" / "bin"
            cargo_bin = root / "cargo" / "bin"
            rustup_home = root / "rustup-home"
            for d in (repo, shadow, fake_bin, pinned_node, pinned_pnpm, cargo_bin, rustup_home):
                d.mkdir(parents=True)

            fake_cc = fake_bin / "cc"
            fake_cc.write_text("#!/bin/sh\necho tmux-wrapper\nexit 1\n", encoding="utf-8")
            fake_cc.chmod(0o755)
            for bin_file in (pinned_node / "node", pinned_pnpm / "pnpm", cargo_bin / "rustup"):
                bin_file.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                bin_file.chmod(0o755)

            dirty_env = {
                "PATH": f"{fake_bin}:/arbitrary/untrusted/bin:/usr/bin:/bin",
                "HOME": str(Path.home()),
                "LANG": "en_US.UTF-8",
                "TZ": "UTC",
                "CSC_LINK": "secret-cert",
                "CSC_KEY_PASSWORD": "secret-password",
                "APPLE_ID": "user@example.com",
                "APPLE_API_KEY": "secret-key",
                "GH_TOKEN": "ghp_secret",
                "GITHUB_TOKEN": "ghp_secret2",
                "AWS_SECRET_ACCESS_KEY": "aws_secret",
                "OPENAI_API_KEY": "sk-secret",
                "ANTHROPIC_API_KEY": "sk-ant-secret",
                "SSH_AUTH_SOCK": "/tmp/ssh-agent.sock",
                "T3CODE_CLERK_PUBLISHABLE_KEY": "pk_live_secret",
                "T3CODE_DESKTOP_SIGNED": "true",
                "CARGO_TARGET_DIR": "/should/be/unset-target-dir",
                "pnpm_config_virtual_store_dir": "/should/be/unset",
                "UNLISTED_CUSTOM_VAR": "must-not-leak",
            }

            isolated = build_isolated_environment(
                repo_root=repo,
                shadow_root=shadow,
                run_id="run-test-1",
                version="0.1.16-shadow.1",
                features_payload=[{"id": "picks", "version": 1}],
                base_env=dirty_env,
                node_bin_dir=pinned_node,
                pnpm_bin_dir=pinned_pnpm,
                cargo_bin_dir=cargo_bin,
                rustup_home=rustup_home,
            )

            self.assertEqual(isolated.env["HOME"], str(isolated.home_dir))
            self.assertNotEqual(isolated.env["HOME"], str(Path.home()))
            self.assertEqual(isolated.env["LANG"], "en_US.UTF-8")
            self.assertEqual(isolated.env["TZ"], "UTC")
            self.assertEqual(isolated.env["CC"], "/usr/bin/cc")
            self.assertEqual(isolated.env["CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER"], "/usr/bin/cc")
            self.assertEqual(isolated.env["RUSTUP_HOME"], str(rustup_home.resolve(strict=False)))
            self.assertEqual(isolated.env["CSC_IDENTITY_AUTO_DISCOVERY"], "false")
            self.assertEqual(isolated.env["T3CODE_DESKTOP_SIGNED"], "false")
            self.assertEqual(isolated.env["T3CODE_DISABLE_AUTO_UPDATE"], "1")
            self.assertEqual(
                isolated.env["MIPMAP_ARTIFACT_CLASS"], ArtifactClass.LOCAL_TEST_UNSIGNED.value
            )

            path_parts = isolated.env["PATH"].split(os.pathsep)
            self.assertNotIn(str(fake_bin), path_parts)
            self.assertNotIn("/arbitrary/untrusted/bin", path_parts)
            self.assertIn(str(pinned_node.resolve(strict=False)), path_parts)
            self.assertIn(str(pinned_pnpm.resolve(strict=False)), path_parts)
            self.assertIn(str(cargo_bin.resolve(strict=False)), path_parts)
            self.assertIn("/usr/bin", path_parts)

            for stripped_key in (
                "CSC_LINK",
                "CSC_KEY_PASSWORD",
                "APPLE_ID",
                "APPLE_API_KEY",
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "AWS_SECRET_ACCESS_KEY",
                "OPENAI_API_KEY",
                "ANTHROPIC_API_KEY",
                "SSH_AUTH_SOCK",
                "T3CODE_CLERK_PUBLISHABLE_KEY",
                "CARGO_TARGET_DIR",
                "pnpm_config_virtual_store_dir",
                "UNLISTED_CUSTOM_VAR",
            ):
                self.assertNotIn(stripped_key, isolated.env)

            proc = subprocess.run(
                [
                    "/bin/sh",
                    "-c",
                    '. "$T3_PATCHER_ENV" && printf "%s|%s|%s|%s|%s" "$CC" "$T3CODE_DESKTOP_SIGNED" "${GH_TOKEN:-unset}" "$RUSTUP_HOME" "${CARGO_TARGET_DIR:-unset}"',
                ],
                env=isolated.env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(
                proc.stdout,
                f"/usr/bin/cc|false|unset|{rustup_home.resolve(strict=False)}|unset",
            )

    def test_standard_vite_plus_and_rustup_discovery_and_invalid_override_rejection(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-tools-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            fake_home = root / "fake-home"
            node_bin = (
                fake_home / ".local/share/vite-plus/js_runtime/node" / PINNED_NODE_VERSION / "bin"
            )
            pnpm_bin = (
                fake_home
                / ".local/share/vite-plus/package_manager/pnpm"
                / PINNED_PNPM_VERSION
                / "pnpm/bin"
            )
            cargo_bin = fake_home / ".cargo/bin"
            rustup_dir = fake_home / ".rustup"
            for d in (repo, shadow, node_bin, pnpm_bin, cargo_bin, rustup_dir):
                d.mkdir(parents=True)
            for exe in (node_bin / "node", pnpm_bin / "pnpm", cargo_bin / "cargo"):
                exe.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                exe.chmod(0o755)

            isolated = build_isolated_environment(
                repo_root=repo,
                shadow_root=shadow,
                run_id="run-std-tools",
                version="0.1.16-shadow.1",
                features_payload=[],
                base_env={"HOME": str(fake_home), "CARGO_TARGET_DIR": str(root / "bad-target")},
            )
            path_parts = isolated.env["PATH"].split(os.pathsep)
            self.assertIn(str(node_bin.resolve(strict=False)), path_parts)
            self.assertIn(str(pnpm_bin.resolve(strict=False)), path_parts)
            self.assertIn(str(cargo_bin.resolve(strict=False)), path_parts)
            self.assertEqual(isolated.env["RUSTUP_HOME"], str(rustup_dir.resolve(strict=False)))
            self.assertNotIn("CARGO_TARGET_DIR", isolated.env)

            missing = root / "does-not-exist"
            for kwargs in (
                {"node_bin_dir": missing},
                {"pnpm_bin_dir": missing},
                {"cargo_bin_dir": missing},
                {"rustup_home": missing},
            ):
                with self.subTest(override=kwargs):
                    with self.assertRaises(PolicyViolationError):
                        build_isolated_environment(
                            repo_root=repo,
                            shadow_root=shadow,
                            run_id="run-bad-override",
                            version="0.1.16-shadow.1",
                            features_payload=[],
                            base_env={"HOME": str(fake_home)},
                            **kwargs,
                        )

    def test_cache_root_must_be_scoped_under_shadow_root(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-cache-scope-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            outside_cache = root / "outside-cache"
            repo.mkdir()
            shadow.mkdir()
            outside_cache.mkdir()

            with self.assertRaises(PathGuardError):
                build_isolated_environment(
                    repo_root=repo,
                    shadow_root=shadow,
                    run_id="run-1",
                    version="0.1.16-shadow.1",
                    features_payload=[],
                    cache_root=outside_cache,
                )

            with self.assertRaises(PathGuardError):
                build_isolated_environment(
                    repo_root=repo,
                    shadow_root=shadow,
                    run_id="run-2",
                    version="0.1.16-shadow.1",
                    features_payload=[],
                    cache_root=shadow,
                )

            escaping_link = shadow / "cache-link"
            escaping_link.symlink_to(outside_cache)
            with self.assertRaises(PathGuardError):
                build_isolated_environment(
                    repo_root=repo,
                    shadow_root=shadow,
                    run_id="run-3",
                    version="0.1.16-shadow.1",
                    features_payload=[],
                    cache_root=escaping_link,
                )

            inside_cache = shadow / "custom-cache"
            isolated = build_isolated_environment(
                repo_root=repo,
                shadow_root=shadow,
                run_id="run-4",
                version="0.1.16-shadow.1",
                features_payload=[],
                cache_root=inside_cache,
            )
            self.assertEqual(isolated.cache_root, inside_cache.resolve(strict=False))

    def test_load_public_connect_env_from_env_example_only(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-connect-") as tmp:
            root = Path(tmp)
            repo = root / "repo"
            shadow = root / "shadow"
            repo.mkdir()
            shadow.mkdir()

            # Absent .env.example: optional returns {}, required fails closed
            self.assertEqual(load_public_connect_env(repo, required=False), {})
            with self.assertRaises(PolicyViolationError):
                load_public_connect_env(repo, required=True)

            # Valid .env.example loads all 4 public keys
            env_example = repo / ".env.example"
            env_example.write_text(SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE, encoding="utf-8")
            loaded = load_public_connect_env(repo, required=True)
            self.assertEqual(tuple(loaded.keys()), PUBLIC_CONNECT_ENV_KEYS)
            self.assertEqual(loaded["T3CODE_RELAY_URL"], "https://relay.t3.codes")
            self.assertEqual(loaded["T3CODE_CLERK_JWT_TEMPLATE"], "t3-relay")

            # Build-only script preserves ambient secret stripping and exports only public Connect keys
            isolated = build_isolated_environment(
                repo_root=repo,
                shadow_root=shadow,
                run_id="run-connect",
                version="0.1.16",
                features_payload=[],
                base_env={"GH_TOKEN": "ghp_secret", "T3CODE_CLERK_PUBLISHABLE_KEY": "pk_live_ambient"},
            )
            self.assertNotIn("T3CODE_CLERK_PUBLISHABLE_KEY", isolated.env)
            build_script = write_build_env_script(isolated, loaded)
            proc = subprocess.run(
                [
                    "/bin/sh",
                    "-c",
                    f'. "{build_script}" && printf "%s|%s|%s|%s|%s" '
                    '"$T3CODE_RELAY_URL" "$T3CODE_CLERK_JWT_TEMPLATE" '
                    '"$T3CODE_CLERK_PUBLISHABLE_KEY" "$T3CODE_CLERK_CLI_OAUTH_CLIENT_ID" "${GH_TOKEN:-unset}"',
                ],
                env=isolated.env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(
                proc.stdout,
                "https://relay.t3.codes|t3-relay|pk_live_Y2xlcmsudDMuY29kZXMk|hzxSgY2cH10sDU2r|unset",
            )

            # Reject secret key (sk_live_) in .env.example
            env_example.write_text(
                SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE.replace("pk_live_", "sk_live_"),
                encoding="utf-8",
            )
            with self.assertRaises(PolicyViolationError):
                load_public_connect_env(repo, required=False)

            # Reject partial public Connect configuration
            env_example.write_text("T3CODE_RELAY_URL=https://relay.t3.codes\n", encoding="utf-8")
            with self.assertRaises(PolicyViolationError):
                load_public_connect_env(repo, required=False)

            # Reject escaping symlink for .env.example
            outside = root / "outside.env"
            outside.write_text(SAMPLE_PUBLIC_CONNECT_ENV_EXAMPLE, encoding="utf-8")
            env_example.unlink()
            env_example.symlink_to(outside)
            with self.assertRaises(PathGuardError):
                load_public_connect_env(repo, required=True)

    def test_valid_and_invalid_install_targets(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mipmap-target-") as tmp:
            root = Path(tmp)
            apps_dir = root / "Applications"
            shadow = root / "shadow"
            apps_dir.mkdir()
            shadow.mkdir()

            valid = assert_valid_install_target(apps_dir / "Ultra.app", shadow_root=shadow)
            self.assertEqual(valid, (apps_dir / "Ultra.app").resolve(strict=False))

            # /Applications/Ultra.app is explicitly allowed as a target (read-only validation only)
            self.assertEqual(
                assert_valid_install_target(Path("/Applications/Ultra.app"), shadow_root=shadow),
                Path("/Applications/Ultra.app"),
            )

            for bad in (
                Path("Applications/Ultra.app"),
                apps_dir / "Safari.app",
                Path("/System/Ultra.app"),
                Path("/Applications"),
                shadow / "Ultra.app",
            ):
                with self.subTest(bad=str(bad)):
                    with self.assertRaises(PathGuardError):
                        assert_valid_install_target(bad, shadow_root=shadow)

            # Reject symlinked target_app
            symlink_target = apps_dir / "Ultra.app"
            symlink_target.symlink_to(root / "elsewhere")
            with self.assertRaises(PathGuardError):
                assert_valid_install_target(symlink_target, shadow_root=shadow)


if __name__ == "__main__":
    unittest.main()
