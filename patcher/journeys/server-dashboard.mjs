// Journey: Environments → Fleet → Server shows health, history, unmanaged-host maintenance switched
// off, a redacted diagnostics export and a cancelled Restart now. Nothing is restarted.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/server-dashboard.mjs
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
const LOCAL_LABEL = "Journey Desk";
const PEER_LABEL = "Lab Host";
const LIVE_HEALTH = /^(Healthy|Under pressure)$/;

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const root = NodeFS.mkdtempSync(NodePath.join(parent, "t3-server-dashboard-"));
const localHome = NodePath.join(root, "local-t3");
const peerHome = NodePath.join(root, "peer-t3");
NodeFS.mkdirSync(NodePath.join(localHome, "userdata"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(peerHome, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(localHome, "userdata/statev2.sqlite"));

// A plain `serve --mode web` peer: no desktop shell and no recovery service, so it is unmanaged.
const peerLaunchId = NodeCrypto.randomUUID();
const peerLog = NodePath.join(root, "peer-server.log");
const peerOut = NodeFS.openSync(peerLog, "a");
const peer = NodeChildProcess.spawn(
  process.execPath,
  [
    serverBinPath(),
    "--mode",
    "web",
    "--host",
    "127.0.0.1",
    "--port",
    String(await freePort()),
    "--base-dir",
    peerHome,
    "--no-browser",
    "--auto-bootstrap-project-from-cwd=false",
  ],
  {
    cwd: repoRoot,
    env: journeyCliEnv({
      T3CODE_HOME: peerHome,
      T3CODE_ENVIRONMENT_LABEL: PEER_LABEL,
      T3CODE_TELEMETRY_ENABLED: "false",
      BSTACK_LAUNCH_ID: peerLaunchId,
    }),
    detached: true,
    stdio: ["ignore", peerOut, peerOut],
  },
);

function peerAlive() {
  return peer.exitCode === null && peer.signalCode === null;
}

function taggedPeerPids() {
  const tag = `BSTACK_LAUNCH_ID=${peerLaunchId}`;
  const res = NodeChildProcess.spawnSync(
    "/bin/ps",
    ["-E", "-u", String(process.getuid?.() ?? 0), "-ww", "-o", "pid=,command="],
    { encoding: "utf8" },
  );
  return (res.stdout ?? "")
    .split("\n")
    .map((line) => /^\s*(\d+)\s(.*)$/.exec(line))
    .filter((match) => match && new RegExp(`(?:^|\\s)${tag}(?:\\s|$)`).test(match[2]))
    .map((match) => Number(match[1]))
    .filter((pid) => pid > 1 && pid !== process.pid);
}

async function stopPeer() {
  const signalGroup = (signal) => {
    try {
      if (peer.pid) process.kill(-peer.pid, signal);
    } catch {}
  };
  if (peerAlive()) {
    const exited = new Promise((resolve) => peer.once("exit", resolve));
    signalGroup("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  }
  const deadline = Date.now() + 5_000;
  for (;;) {
    signalGroup("SIGKILL");
    const survivors = taggedPeerPids();
    if (survivors.length === 0 || Date.now() > deadline) break;
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  peer.unref();
}

async function peerPairingUrl() {
  const runtimePath = NodePath.join(peerHome, "userdata/server-runtime.json");
  const deadline = Date.now() + launchTimeoutMs();
  while (!NodeFS.existsSync(runtimePath)) {
    if (!peerAlive() || Date.now() > deadline) {
      throw new Error(`peer server never became ready:\n${NodeFS.readFileSync(peerLog, "utf8")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const output = NodeChildProcess.execFileSync(
    process.execPath,
    [serverBinPath(), "pair", "--base-dir", peerHome],
    {
      cwd: repoRoot,
      env: journeyCliEnv({ T3CODE_HOME: peerHome }),
      encoding: "utf8",
      timeout: launchTimeoutMs(),
    },
  );
  const url = /http:\/\/127\.0\.0\.1:\d+\/\S+/.exec(output)?.[0];
  // The URL carries a one-time credential for this throwaway peer: never log it.
  if (!url) throw new Error("`pair` printed no pairing URL");
  return url;
}

// The bundled peer can be newer than the checkout's package.json, so ask the peer itself.
async function peerServerVersion(pairingUrl) {
  const response = await fetch(new URL("/.well-known/t3/environment", pairingUrl));
  if (!response.ok) throw new Error(`peer descriptor answered ${response.status}`);
  const version = (await response.json()).serverVersion;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("peer descriptor has no serverVersion");
  }
  return version;
}

async function settled(page) {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

async function showSection(page, id) {
  await page
    .locator(`#${id}`)
    .evaluate((el) => el.scrollIntoView({ behavior: "instant", block: "start" }));
  await settled(page);
}

async function openEnvironments(page) {
  const nav = page.locator('[data-settings-section="/settings/connections"]');
  await nav.waitFor();
  await nav.click();
  await page.locator("#fleet-overview").waitFor();
}

async function expectDisabled(locator, what) {
  await locator.waitFor();
  if (!(await locator.isDisabled())) throw new Error(`${what} should be disabled`);
}

try {
  const pairingUrl = peerPairingUrl();
  pairingUrl.catch(() => {});

  await journey(
    "server-dashboard",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1280, height: 900 });

      step("opening Settings → Environments and pairing the peer");
      const settingsButton = page.getByRole("button", { name: /Settings/i }).first();
      await settingsButton.waitFor();
      await settingsButton.click();
      await openEnvironments(page);
      await page.getByRole("button", { name: "Add environment" }).first().click();
      const addDialog = page.getByRole("dialog", { name: "Add Environment" });
      const hostInput = addDialog.getByPlaceholder("backend.example.com");
      await hostInput.waitFor();
      await hostInput.fill(await pairingUrl);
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

      step("checking Fleet shows both connected machines with live health and load");
      const fleet = page.locator("#fleet-overview");
      await fleet.getByRole("link", { name: `Open server details for ${LOCAL_LABEL}` }).waitFor();
      await fleet.getByRole("link", { name: `Open server details for ${PEER_LABEL}` }).waitFor();
      await fleet.getByText(LIVE_HEALTH).nth(1).waitFor();
      await fleet
        .getByText(/Memory \d/)
        .nth(1)
        .waitFor();
      await showSection(page, "fleet-overview");
      console.log(await screenshot("server-dashboard-fleet"));

      step(`opening ${PEER_LABEL}'s server page from its Fleet row`);
      await fleet.getByRole("link", { name: `Open server details for ${PEER_LABEL}` }).click();
      await page.waitForURL(/\/settings\/server\b/);
      await page
        .locator('[data-settings-section="/settings/connections"][aria-current="page"]')
        .waitFor();

      step("checking health and performance");
      const server = page.locator("#server");
      await server.getByRole("heading", { name: PEER_LABEL }).waitFor();
      await server.getByText(LIVE_HEALTH).first().waitFor();
      for (const tile of ["Uptime", "Response", "Last heartbeat", "Version"]) {
        await server.getByText(tile, { exact: true }).first().waitFor();
      }
      const peerVersion = await peerServerVersion(await pairingUrl);
      await server.getByText(peerVersion, { exact: true }).first().waitFor();
      await server.getByText("Connected", { exact: true }).first().waitFor();
      const history = page.locator("#machine-history");
      await history.getByText(/^Samples every /).waitFor();
      await history.getByText("CPU usage", { exact: true }).first().waitFor();
      await history.getByText("Memory used", { exact: true }).first().waitFor();
      const ranges = history.getByRole("group", { name: "Time range" });
      await ranges.getByRole("button", { name: "15m", exact: true }).click();
      await history.getByText(/^Samples every /).waitFor();
      await page.locator("#server-autopilot").getByText("Scheduling mode").waitFor();
      await showSection(page, "server");
      console.log(await screenshot("server-dashboard-health"));

      step("checking maintenance is unavailable on the unmanaged peer");
      const restart = page.locator("#server-restart");
      await restart
        .getByText("Nothing would start this server again after it stops, so restarting is off.")
        .waitFor();
      await expectDisabled(restart.getByRole("button", { name: "When idle" }), "When idle");
      await expectDisabled(restart.getByRole("button", { name: "Restart now…" }), "Restart now…");
      await restart.getByText(/^No recovery service is running on this host/).waitFor();
      if ((await restart.getByRole("button", { name: "Turn on" }).count()) > 0) {
        throw new Error("Remote recovery should offer no Turn on without a recovery service");
      }
      await page.locator("#server-updates").getByText("Not managed here").waitFor();
      const diagnostics = page.locator("#server-diagnostics");
      await diagnostics.getByText("No crashes, restarts or updates recorded").waitFor();
      await diagnostics.getByText(/recovery service, which isn't running/).waitFor();
      await showSection(page, "server-restart");
      console.log(await screenshot("server-dashboard-maintenance"));

      step("exporting diagnostics without saving a file");
      // Capture the download in the page; a real save could open a native dialog.
      await page.evaluate(() => {
        const blobs = new Map();
        const createObjectURL = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (object) => {
          const url = createObjectURL(object);
          blobs.set(url, object);
          return url;
        };
        window.__journeyExport = null;
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          const blob = blobs.get(this.href);
          if (!this.download || !blob) return click.call(this);
          const name = this.download;
          void blob.text().then((text) => {
            window.__journeyExport = { name, text };
          });
        };
      });
      await diagnostics.getByRole("button", { name: "Export" }).click();
      const exported = await (
        await page.waitForFunction(() => window.__journeyExport, null, { timeout: 60_000 })
      ).jsonValue();
      if (!/^ultra-diagnostics-\d{4}-\d{2}-\d{2}\.json$/.test(exported.name)) {
        throw new Error(`unexpected export file name ${exported.name}`);
      }
      const report = JSON.parse(exported.text);
      if (report.server?.mode !== "web" || !Array.isArray(report.resources)) {
        throw new Error("the export is not the peer's diagnostics report");
      }
      if (report.supervisorEvents.length !== 0) {
        throw new Error("an unmanaged host should export no supervisor events");
      }
      for (const privatePath of [root, repoRoot, NodeOS.homedir()]) {
        if (exported.text.includes(privatePath)) {
          throw new Error("the diagnostics export leaked a local path");
        }
      }

      step(`cancelling Restart now on ${LOCAL_LABEL}`);
      await openEnvironments(page);
      await page
        .locator("#fleet-overview")
        .getByRole("link", { name: `Open server details for ${LOCAL_LABEL}` })
        .click();
      await page.locator("#server").getByRole("heading", { name: LOCAL_LABEL }).waitFor();
      const localRestart = page.locator("#server-restart");
      await localRestart.getByText("Waiting for idle protects active turns.").waitFor();
      await localRestart.getByRole("button", { name: "Restart now…" }).click();
      const confirm = page.getByRole("alertdialog", {
        name: `Restart the server on ${LOCAL_LABEL}?`,
      });
      await confirm.getByText(/Restarting can interrupt work/).waitFor();
      await settled(page);
      console.log(await screenshot("server-dashboard-restart-confirm"));
      await confirm.getByRole("button", { name: "Cancel" }).click();
      await confirm.waitFor({ state: "hidden" });
      await localRestart.getByRole("button", { name: "When idle" }).waitFor();
      if (await localRestart.getByRole("button", { name: "When idle" }).isDisabled()) {
        throw new Error("When idle should stay available after cancelling");
      }
      await page.locator("#server").getByText("Connected", { exact: true }).first().waitFor();
    },
    {
      seed: false,
      env: {
        T3CODE_HOME: localHome,
        T3CODE_ENVIRONMENT_LABEL: LOCAL_LABEL,
      },
    },
  );
} finally {
  await stopPeer();
  NodeFS.closeSync(peerOut);
  if (NodeFS.existsSync(peerLog)) {
    NodeFS.copyFileSync(peerLog, NodePath.join(evidenceDir(), "peer-server.log"));
  }
  NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
