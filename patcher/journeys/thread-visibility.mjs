// Journey: hidden t3_thread_launch threads stay out of the sidebar and Notification Center,
// remain directly accessible via MCP and direct links, and respect t3_project_delete guards.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/thread-visibility.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/thread-visibility-agent.mjs");
const ACTIVE_TITLE = "Active workspace";
const VISIBLE_TITLE = "Visible release check";
const HIDDEN_BUILD_TITLE = "fullsend-build-1";
const HIDDEN_FAIL_TITLE = "fullsend-fail-1";
const HIDDEN_BETA_TITLE = "fullsend-beta-only";
const hasNotificationCenter = (() => {
  try {
    const parsed = JSON.parse(process.env.T3_PATCHER_PATCHES || "[]");
    return (
      Array.isArray(parsed) &&
      parsed.some(
        (entry) => entry && typeof entry === "object" && entry.id === "notification-center",
      )
    );
  } catch {
    return false;
  }
})();

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-thread-visibility-"));
const t3Home = NodePath.join(base, "t3");
const alphaDir = NodePath.join(base, "alpha");
const betaDir = NodePath.join(base, "beta");

NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    providerInstances: {
      visibilityAgent: {
        displayName: "Visibility agent",
        driver: "acpRegistry",
        config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
      },
    },
  }),
);

for (const [dir, label] of [
  [alphaDir, "Alpha"],
  [betaDir, "Beta"],
]) {
  NodeFS.mkdirSync(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), `${label} workspace\n`);
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git(
    "-c",
    "user.name=Journey",
    "-c",
    "user.email=journey@example.invalid",
    "commit",
    "-qm",
    "init",
  );
}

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

async function waitForBadgeText(badge, expected) {
  await badge.waitFor();
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while ((await badge.textContent())?.trim() !== expected) {
    if (Date.now() > deadline) {
      throw new Error(
        `expected badge to reach ${expected}, got ${JSON.stringify(await badge.textContent())}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

try {
  await journey(
    "thread-visibility",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1180, height: 780 });
      step("waiting for the app's server");
      await untilServerListens();

      step("adding Project Alpha and Project Beta and opening an active workspace thread");
      cli("project", "add", alphaDir, "--title", "Project Alpha");
      cli("project", "add", betaDir, "--title", "Project Beta");
      const activeStarted = JSON.parse(
        cli(
          "thread",
          "start",
          alphaDir,
          "Ready baseline",
          "--title",
          ACTIVE_TITLE,
          "--provider",
          "visibilityAgent",
          "--model",
          "default",
          "--wait",
          "--json",
        ),
      );
      const activeRow = page.getByTestId("sidebar-row-card").filter({ hasText: ACTIVE_TITLE });
      await activeRow.waitFor();
      await activeRow.press("Enter");
      await page.getByText("Ready baseline complete.").first().waitFor();

      const trigger = page.getByTestId("notification-center-trigger");
      const popover = page.getByTestId("notification-center-popover");
      if (hasNotificationCenter) {
        step("clearing initial notification center entries");
        await trigger.waitFor();
        await trigger.click();
        await popover.waitFor();
        if ((await popover.getByTestId("notification-center-clear-all").count()) > 0) {
          await popover.getByTestId("notification-center-clear-all").click();
        }
        await popover.getByTestId("notification-center-empty").waitFor();
        await trigger.click();
        await popover.waitFor({ state: "hidden" });
      }

      step(
        "launching hidden automation threads and verifying MCP replay, list, direct access, and delete",
      );
      const driverReply = JSON.parse(
        cli(
          "thread",
          "send",
          activeStarted.threadId,
          `DRIVER_JSON:${JSON.stringify({
            alphaTitle: "Project Alpha",
            betaTitle: "Project Beta",
            hiddenBuildTitle: HIDDEN_BUILD_TITLE,
            hiddenFailTitle: HIDDEN_FAIL_TITLE,
            hiddenBetaTitle: HIDDEN_BETA_TITLE,
          })}`,
          "--wait",
          "--json",
        ),
      );
      const replyText =
        driverReply.assistantText ?? driverReply.reply ?? JSON.stringify(driverReply);
      const reportIdx = replyText.indexOf("VISIBILITY_REPORT:");
      if (reportIdx === -1) {
        throw new Error(`Driver reply missing VISIBILITY_REPORT: ${replyText}`);
      }
      const report = JSON.parse(replyText.slice(reportIdx + "VISIBILITY_REPORT:".length));
      if (
        !report.buildId ||
        !report.buildLink ||
        report.replayedSameThread !== true ||
        report.waitFirstStatus !== "completed" ||
        report.waitFailStatus !== "failed" ||
        report.followUpOk !== true ||
        report.waitFollowUpStatus !== "completed" ||
        report.settleOk !== true ||
        report.readHiddenFlag !== true ||
        report.defaultListIds.includes(report.buildId) ||
        report.defaultListIds.includes(report.failId) ||
        !report.includedListIds.includes(report.buildId) ||
        !report.includedListIds.includes(report.failId) ||
        report.archiveFailOk !== true ||
        report.deleteBetaNoForceFailed !== true ||
        report.deleteBetaForceOk !== true ||
        report.betaThreadDeleted !== true
      ) {
        throw new Error(`Unexpected visibility MCP report: ${JSON.stringify(report)}`);
      }

      step(
        "starting one ordinary visible background thread and verifying only it alerts and appears",
      );
      cli(
        "thread",
        "start",
        alphaDir,
        "Run visible release check",
        "--title",
        VISIBLE_TITLE,
        "--provider",
        "visibilityAgent",
        "--model",
        "default",
        "--wait",
        "--json",
      );
      const visibleRow = page.getByTestId("sidebar-row-card").filter({ hasText: VISIBLE_TITLE });
      await visibleRow.waitFor();
      const initialSidebarTitles = await page.getByTestId("sidebar-row-card").allTextContents();
      if (
        initialSidebarTitles.some(
          (text) => text.includes(HIDDEN_BUILD_TITLE) || text.includes(HIDDEN_FAIL_TITLE),
        )
      ) {
        throw new Error(
          `Hidden thread leaked into sidebar: ${JSON.stringify(initialSidebarTitles)}`,
        );
      }
      if (hasNotificationCenter) {
        const badge = page.getByTestId("notification-center-badge");
        await waitForBadgeText(badge, "1");

        await trigger.click();
        await popover.waitFor();
        const popoverText = (await popover.textContent()) ?? "";
        if (
          !popoverText.includes(VISIBLE_TITLE) ||
          popoverText.includes(HIDDEN_BUILD_TITLE) ||
          popoverText.includes(HIDDEN_FAIL_TITLE)
        ) {
          throw new Error(`Unexpected notification center popover contents: ${popoverText}`);
        }
        console.log(await screenshot("hidden-threads-absent-from-sidebar-and-notifications"));
        await trigger.click();
        await popover.waitFor({ state: "hidden" });
      } else {
        console.log(await screenshot("hidden-threads-absent-from-sidebar-and-notifications"));
      }

      step("reloading the client and asserting hidden threads stay absent from the sidebar");
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("sidebar-row-card").filter({ hasText: VISIBLE_TITLE }).waitFor();
      const sidebarTitles = await page.getByTestId("sidebar-row-card").allTextContents();
      if (
        sidebarTitles.some(
          (text) => text.includes(HIDDEN_BUILD_TITLE) || text.includes(HIDDEN_FAIL_TITLE),
        )
      ) {
        throw new Error(
          `Hidden thread leaked into sidebar after reload: ${JSON.stringify(sidebarTitles)}`,
        );
      }

      const currentUrl = new URL(page.url());
      const hashPath = currentUrl.hash.replace(/^#/, "");
      const envSegment = hashPath.split("/").filter(Boolean)[0];
      if (!envSegment) {
        throw new Error(`Could not determine environmentId segment from ${page.url()}`);
      }

      step(
        "opening Settings > Archived threads and asserting the archived hidden thread is absent",
      );
      currentUrl.hash = "#/settings/archived";
      await page.goto(currentUrl.toString(), { waitUntil: "domcontentloaded" });
      await page.getByText("No archived threads").first().waitFor();
      console.log(await screenshot("archived-hidden-thread-absent"));

      step("opening the hidden thread by its direct route and verifying its messages render");
      currentUrl.hash = `#/${envSegment}/${encodeURIComponent(report.buildId)}`;
      await page.goto(currentUrl.toString(), { waitUntil: "domcontentloaded" });
      await page.getByText("Hidden build follow-up prompt").first().waitFor();
      console.log(await screenshot("hidden-thread-direct-link"));
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true });
}
