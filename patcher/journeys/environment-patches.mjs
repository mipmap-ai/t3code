// Journey: Settings → Environments shows each environment's version (even when matching the client)
// and installed patches with their version and included features in both Map view and List view,
// preserving disclosure state across Map ↔ List switches.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/environment-patches.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  FIXTURE_DB,
  evidenceDir,
  freePort,
  journey,
  journeyCliEnv,
  launchTimeoutMs,
  serverBinPath,
} from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

const CURRENT = NodeChildProcess.execFileSync(
  "/usr/libexec/PlistBuddy",
  [
    "-c",
    "Print :CFBundleShortVersionString",
    NodePath.join(process.env.T3_PATCHER_APP ?? "", "Contents/Info.plist"),
  ],
  { encoding: "utf8" },
).trim();
const REMOTE_VERSION = JSON.parse(
  NodeFS.readFileSync(NodePath.join(repoRoot, "apps/server/package.json"), "utf8"),
).version;
const LOCAL_PATCH_COUNT = JSON.parse(process.env.T3_PATCHER_PATCHES || "[]").length;
const LOCAL_PATCHES_LABEL = LOCAL_PATCH_COUNT === 1 ? "1 patch" : `${LOCAL_PATCH_COUNT} patches`;

async function settled(page) {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const root = NodeFS.mkdtempSync(NodePath.join(parent, "t3-env-patches-"));
const localHome = NodePath.join(root, "local-t3");
const remoteHome = NodePath.join(root, "remote-t3");
NodeFS.mkdirSync(NodePath.join(localHome, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(localHome, "userdata/statev2.sqlite"));

NodeFS.mkdirSync(NodePath.join(remoteHome, "userdata/patcher"), { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(remoteHome, "userdata/patcher/installed.json"),
  JSON.stringify({
    t3Version: REMOTE_VERSION,
    patches: [
      {
        id: "journey-kit",
        title: "Journey kit",
        summary: "Headless Electron & Playwright journey harness with isolated T3 home.",
        version: 2,
      },
      {
        id: "picks",
        title: "Picks",
        summary:
          "Blind A/B image & video comparison inbox inside T3 Code. A new MCP tool, request_picks, takes 1-200 questions with 2-4 shuffled options. Cross-environment /picks inbox with keyboard shortcuts and unblinded JSON wake.",
        version: 1,
      },
    ],
    installedAt: "2026-11-26T00:00:00.000Z",
    feed: "https://feed.invalid/patches/index.json",
  }),
);

const remotePort = await freePort();
const remoteLaunchId = NodeCrypto.randomUUID();
const remoteLog = NodePath.join(root, "remote-server.log");
const remoteOut = NodeFS.openSync(remoteLog, "a");
const remoteServer = NodeChildProcess.spawn(
  process.execPath,
  [
    "apps/server/src/bin.ts",
    "--mode",
    "web",
    "--host",
    "127.0.0.1",
    "--port",
    String(remotePort),
    "--base-dir",
    remoteHome,
    "--no-browser",
    "--auto-bootstrap-project-from-cwd=false",
  ],
  {
    cwd: repoRoot,
    env: {
      ...process.env,
      T3CODE_HOME: remoteHome,
      T3CODE_ENVIRONMENT_LABEL: "Archduke Avacado Odyssey",
      T3CODE_TELEMETRY_ENABLED: "false",
      BSTACK_LAUNCH_ID: remoteLaunchId,
    },
    detached: true,
    stdio: ["ignore", remoteOut, remoteOut],
  },
);

function liveTaggedPids(launchId) {
  const tag = `BSTACK_LAUNCH_ID=${launchId}`;
  const pids = [];
  if (NodeFS.existsSync("/proc")) {
    for (const name of NodeFS.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number.parseInt(name, 10);
      if (pid <= 1 || pid === process.pid) continue;
      try {
        const entries = NodeFS.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        if (entries.includes(tag)) pids.push(pid);
      } catch {}
    }
  } else if (process.getuid !== undefined && NodeFS.existsSync("/bin/ps")) {
    const res = NodeChildProcess.spawnSync(
      "/bin/ps",
      ["-E", "-u", String(process.getuid()), "-ww", "-o", "pid=,command="],
      { encoding: "utf8" },
    );
    for (const line of (res.stdout ?? "").split("\n")) {
      const trimmed = line.trim();
      const space = trimmed.indexOf(" ");
      if (space <= 0) continue;
      const pid = Number.parseInt(trimmed.slice(0, space), 10);
      const rest = trimmed.slice(space + 1);
      if (pid > 1 && pid !== process.pid && new RegExp(`(?:^|\\s)${tag}(?:\\s|$)`).test(rest)) {
        pids.push(pid);
      }
    }
  }
  return pids;
}

async function stopRemoteServer() {
  const exited =
    remoteServer.exitCode !== null || remoteServer.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => remoteServer.once("exit", resolve));
  if (remoteServer.pid) {
    try {
      process.kill(-remoteServer.pid, "SIGTERM");
    } catch {}
  }
  try {
    remoteServer.kill("SIGTERM");
  } catch {}
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  if (remoteServer.exitCode === null && remoteServer.signalCode === null) {
    if (remoteServer.pid) {
      try {
        process.kill(-remoteServer.pid, "SIGKILL");
      } catch {}
    }
    try {
      remoteServer.kill("SIGKILL");
    } catch {}
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (remoteServer.pid) {
      try {
        process.kill(-remoteServer.pid, "SIGKILL");
      } catch {}
    }
    const survivors = liveTaggedPids(remoteLaunchId);
    if (survivors.length === 0) break;
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  remoteServer.unref?.();
}

async function waitForRemoteRuntime() {
  const runtimePath = NodePath.join(remoteHome, "userdata/server-runtime.json");
  const deadline = Date.now() + launchTimeoutMs();
  while (!NodeFS.existsSync(runtimePath)) {
    if (remoteServer.exitCode !== null || remoteServer.signalCode !== null) {
      throw new Error(
        `remote server exited (${remoteServer.exitCode ?? remoteServer.signalCode}):\n${NodeFS.readFileSync(remoteLog, "utf8")}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `remote server never wrote server-runtime.json:\n${NodeFS.readFileSync(remoteLog, "utf8")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

try {
  const pairingUrlPromise = waitForRemoteRuntime().then(() => {
    const pairOutput = NodeChildProcess.execFileSync(
      process.execPath,
      [serverBinPath(), "pair", "--base-dir", remoteHome],
      {
        cwd: repoRoot,
        env: journeyCliEnv({ T3CODE_HOME: remoteHome }),
        encoding: "utf8",
        timeout: launchTimeoutMs(),
      },
    );
    const urlMatch = /http:\/\/127\.0\.0\.1:\d+\/[^\s]+/.exec(pairOutput);
    if (!urlMatch) {
      throw new Error(`could not find pairing URL in pair output:\n${pairOutput}`);
    }
    return urlMatch[0];
  });
  pairingUrlPromise.catch(() => {});

  await journey(
    "environment-patches",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1280, height: 900 });

      step("opening Settings → Environments");
      const settingsButton = page.getByRole("button", { name: /Settings/i }).first();
      await settingsButton.waitFor();
      await settingsButton.click();
      const environmentsNav = page.locator('[data-settings-section="/settings/connections"]');
      await environmentsNav.waitFor();
      await environmentsNav.click();

      step("pairing the remote environment through Add environment");
      const pairingUrl = await pairingUrlPromise;
      await page.getByRole("button", { name: "Add environment" }).first().click();
      const addDialog = page.getByRole("dialog", { name: "Add Environment" });
      const hostInput = addDialog.getByPlaceholder("backend.example.com");
      await hostInput.waitFor();
      await hostInput.fill(pairingUrl);
      await addDialog.getByRole("button", { name: "Add environment" }).click();
      await addDialog.waitFor({ state: "hidden" });
      const addedToast = page.getByRole("dialog", { name: "Backend added" });
      if ((await addedToast.count()) > 0) {
        await addedToast
          .locator("button")
          .first()
          .click()
          .catch(() => {});
      }

      step("verifying Map view node subtitles and selecting Archduke Avacado Odyssey");
      const odysseyMapNode = page
        .locator("button")
        .filter({ hasText: "Archduke Avacado Odyssey" })
        .filter({ hasText: `${REMOTE_VERSION} · 2 patches` })
        .first();
      await odysseyMapNode.waitFor();
      const macbookMapNode = page
        .locator("button")
        .filter({ hasText: "So’s MacBook Air" })
        .filter({ hasText: `${CURRENT} · ${LOCAL_PATCHES_LABEL}` })
        .first();
      await macbookMapNode.waitFor();

      await odysseyMapNode.click();
      const mapDetails = page.locator("#remote-environments");
      await mapDetails.getByText("Connected", { exact: false }).first().waitFor();
      await mapDetails.getByText(REMOTE_VERSION, { exact: true }).waitFor();

      step("expanding remote patches and included features in Map view");
      const routesBtn = page.getByRole("button", { name: "Routes", exact: true });
      if ((await routesBtn.getAttribute("aria-expanded")) === "true") {
        await routesBtn.click();
      }
      const odysseyPatchesBtn = page.getByRole("button", { name: "2 patches", exact: true });
      await odysseyPatchesBtn.waitFor();
      await odysseyPatchesBtn.click();

      const patchesList = page.getByRole("list", {
        name: "Patches installed on Archduke Avacado Odyssey",
      });
      await patchesList.waitFor();
      await patchesList.getByText("Picks", { exact: true }).waitFor();
      await patchesList.getByText("v1", { exact: true }).waitFor();
      await patchesList
        .getByText("Blind A/B image & video comparison inbox inside T3 Code.")
        .waitFor();

      await patchesList.getByRole("button", { name: "What’s included" }).click();
      await patchesList
        .getByText(
          "A new MCP tool, request_picks, takes 1-200 questions with 2-4 shuffled options.",
        )
        .waitFor();
      await page
        .locator("#remote-environments")
        .evaluate((el) => el.scrollIntoView({ behavior: "instant", block: "start" }));
      await settled(page);
      console.log(await screenshot("environment-patches-map"));

      step("switching to List view and verifying preserved disclosure plus local machine patches");
      await page
        .getByRole("group", { name: "Show environments as" })
        .getByRole("button", { name: "List", exact: true })
        .click();

      // Local environment row appears under This app in List view with its baked patches.
      const thisAppSection = page.locator("#this-app");
      await thisAppSection.getByText("This machine · Connected").waitFor();
      await thisAppSection.getByText(CURRENT, { exact: true }).waitFor();
      // Remote environment keeps its matching version visible and keeps Picks's included features open!
      await page
        .locator("#remote-environments")
        .getByText(REMOTE_VERSION, { exact: true })
        .waitFor();
      await page
        .getByRole("list", { name: "Patches installed on Archduke Avacado Odyssey" })
        .getByText(
          "A new MCP tool, request_picks, takes 1-200 questions with 2-4 shuffled options.",
        )
        .waitFor();

      await thisAppSection.getByRole("button", { name: LOCAL_PATCHES_LABEL, exact: true }).click();
      const localPatchesList = page.getByRole("list", {
        name: "Patches installed on So’s MacBook Air",
      });
      await localPatchesList.getByText("Environment patches", { exact: true }).waitFor();
      await settled(page);
      console.log(await screenshot("environment-patches-list"));

      step("switching off the remote environment and verifying the offline patches state");
      await page.getByRole("switch", { name: "Switch off Archduke Avacado Odyssey" }).click();
      await page.getByText("Connect to view installed patches.").waitFor();
    },
    {
      seed: false,
      env: {
        T3CODE_HOME: localHome,
        T3CODE_ENVIRONMENT_LABEL: "So’s MacBook Air",
      },
    },
  );
} finally {
  await stopRemoteServer();
  NodeFS.closeSync(remoteOut);
  const evidence = evidenceDir();
  if (NodeFS.existsSync(remoteLog)) {
    NodeFS.copyFileSync(remoteLog, NodePath.join(evidence, "remote-server.log"));
  }
  NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
