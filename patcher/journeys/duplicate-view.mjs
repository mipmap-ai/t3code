// Journey: proves Duplicate view opens from "Open a surface", toggles via Mod+Alt+V, and appears in Settings -> Keybindings.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/duplicate-view.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/work-timestamps-agent.mjs");
const THREAD_TITLE = "Duplicate view journey";

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-duplicate-view-"));
const t3Home = NodePath.join(base, "t3");
const workspace = NodePath.join(base, "workspace");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    providerInstances: {
      workAgent: {
        displayName: "Work agent",
        driver: "acpRegistry",
        config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
      },
    },
  }),
);
NodeFS.mkdirSync(workspace);
NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "Duplicate view journey\n");
const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
git("init", "--quiet", "--initial-branch=main");
git("add", "--all");
git("-c", "user.name=Journey", "-c", "user.email=journey@example.invalid", "commit", "-qm", "init");

function cli(...args) {
  return NodeChildProcess.execFileSync(
    process.execPath,
    [serverBinPath(), ...args, "--base-dir", t3Home],
    { cwd: repoRoot, env: journeyCliEnv(), encoding: "utf8", timeout: STEP_TIMEOUT_MS * 2 },
  );
}

async function untilServerListens() {
  const runtime = NodePath.join(t3Home, "userdata/server-runtime.json");
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (!NodeFS.existsSync(runtime)) {
    if (Date.now() > deadline) throw new Error("the app's server never wrote server-runtime.json");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

try {
  await journey(
    "duplicate-view",
    async ({ page, screenshot }, step) => {
      step("waiting for the app's server");
      await untilServerListens();
      step("adding the workspace as a project");
      cli("project", "add", workspace, "--title", "Duplicate view");
      step("starting a thread with a message");
      cli(
        "thread",
        "start",
        workspace,
        "Look at the workspace.",
        "--title",
        THREAD_TITLE,
        "--provider",
        "workAgent",
        "--model",
        "default",
        "--wait",
        "--json",
      );

      step("opening the thread");
      const thread = page.getByTestId("sidebar-row-card").filter({ hasText: THREAD_TITLE });
      await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
      await thread.press("Enter");
      await page.getByText("Checked the workspace.").first().waitFor({ timeout: STEP_TIMEOUT_MS });

      step("opening the right panel surface launcher");
      await page.keyboard.press("Meta+Alt+b");
      const openSurface = page.getByLabel("Open a surface");
      await openSurface.waitFor({ timeout: STEP_TIMEOUT_MS });
      const duplicateButton = openSurface.getByRole("button", { name: /Duplicate view/ });
      await duplicateButton.waitFor({ timeout: STEP_TIMEOUT_MS });
      await screenshot("01-open-surface-launcher");

      step("opening Duplicate view from the surface launcher");
      await duplicateButton.click();
      const duplicatePane = page.getByTestId("duplicate-view-pane");
      await duplicatePane.waitFor({ timeout: STEP_TIMEOUT_MS });
      await duplicatePane.getByText("Checked the workspace.").waitFor({ timeout: STEP_TIMEOUT_MS });
      await screenshot("02-duplicate-view-open");

      step("toggling Duplicate view closed and open with Meta+Alt+v");
      await page.keyboard.press("Meta+Alt+v");
      await duplicatePane.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
      await page.keyboard.press("Meta+Alt+v");
      await duplicatePane.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

      step("verifying Right Panel: Duplicate View in Settings -> Keybindings");
      const settingsButton = page.getByRole("button", { name: /Settings/i }).first();
      await settingsButton.waitFor({ timeout: STEP_TIMEOUT_MS });
      await settingsButton.click();
      const keybindingsNav = page.locator('[data-settings-section="/settings/keybindings"]');
      await keybindingsNav.waitFor({ timeout: STEP_TIMEOUT_MS });
      await keybindingsNav.click();
      await page.getByText("Right Panel: Duplicate View").waitFor({ timeout: STEP_TIMEOUT_MS });
      await screenshot("03-keybindings-settings");
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
