// Journey: background threads finish, fail, and request Picks; tapping notifications deep-links
// to the exact scrolled target or Picks batch darkroom, works collapsed, and persists on reload.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/notification-center.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/notification-center-agent.mjs");
const ACTIVE_TITLE = "Current feature work";
const COMPLETED_TITLE = "Refactor billing webhook";
const FAILED_TITLE = "Deploy database migration";
const PICKS_THREAD_TITLE = "Design badge palette";
const PICKS_BATCH_TITLE = "Badge palette options";

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-notification-center-"));
const t3Home = NodePath.join(base, "t3");
const workspace = NodePath.join(base, "workspace");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    providerInstances: {
      notifAgent: {
        displayName: "Notification agent",
        driver: "acpRegistry",
        config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
      },
    },
  }),
);
NodeFS.mkdirSync(workspace);
NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "Notification center journey\n");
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

async function settleAnimations(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(
      document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => undefined)),
    );
  });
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
    "notification-center",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1180, height: 780 });
      step("waiting for the app's server");
      await untilServerListens();

      step("adding project and opening an active thread so background alerts target other threads");
      cli("project", "add", workspace, "--title", "Notification center");
      cli(
        "thread",
        "start",
        workspace,
        "Prepare active workspace.",
        "--title",
        ACTIVE_TITLE,
        "--provider",
        "notifAgent",
        "--model",
        "default",
        "--wait",
        "--json",
      );
      const activeRow = page.getByTestId("sidebar-row-card").filter({ hasText: ACTIVE_TITLE });
      await activeRow.waitFor();
      await activeRow.press("Enter");
      await page.getByText("Refactored the billing webhook.").first().waitFor();

      const trigger = page.getByTestId("notification-center-trigger");
      await trigger.waitFor();
      await trigger.click();
      const popover = page.getByTestId("notification-center-popover");
      await popover.waitFor();
      if ((await popover.getByTestId("notification-center-clear-all").count()) > 0) {
        await popover.getByTestId("notification-center-clear-all").click();
      }
      await popover.getByTestId("notification-center-empty").waitFor();
      await trigger.click();
      await popover.waitFor({ state: "hidden" });

      step("starting background threads that complete, fail, and request Picks");
      const completedStarted = JSON.parse(
        cli(
          "thread",
          "start",
          workspace,
          "Refactor the webhook handler [long-turn]",
          "--title",
          COMPLETED_TITLE,
          "--provider",
          "notifAgent",
          "--model",
          "default",
          "--json",
        ),
      );
      cli(
        "thread",
        "start",
        workspace,
        "Run migration check [fail-turn]",
        "--title",
        FAILED_TITLE,
        "--provider",
        "notifAgent",
        "--model",
        "default",
        "--json",
      );
      cli(
        "thread",
        "start",
        workspace,
        "Ask for badge options [request-picks]",
        "--title",
        PICKS_THREAD_TITLE,
        "--provider",
        "notifAgent",
        "--model",
        "default",
        "--json",
      );

      step(
        "waiting for the bell badge to count all 4 alerts (2 completions + 1 failure + 1 Picks)",
      );
      const badge = page.getByTestId("notification-center-badge");
      await waitForBadgeText(badge, "4");
      await settleAnimations(page);
      console.log(await screenshot("notification-center-badged"));

      step("tapping the bell to inspect thread and Picks alerts in the popover");
      await trigger.click();
      await popover.waitFor();
      await settleAnimations(page);
      const items = popover.getByTestId("notification-center-item");
      if ((await items.count()) !== 4) {
        throw new Error(`expected 4 notification items, got ${await items.count()}`);
      }
      const popoverText = (await popover.textContent()) ?? "";
      for (const expected of [
        "Thread completed",
        COMPLETED_TITLE,
        "Thread failed",
        FAILED_TITLE,
        "Picks requested",
        PICKS_BATCH_TITLE,
        "Notification center",
      ]) {
        if (!popoverText.includes(expected)) {
          throw new Error(
            `popover text missing ${JSON.stringify(expected)}: ${JSON.stringify(popoverText)}`,
          );
        }
      }
      console.log(await screenshot("notification-center-popover"));

      step(
        "clicking the completed thread notification, scrolling to top, then verifying follow-up notification scrolls back to the bottom",
      );
      await items.filter({ hasText: COMPLETED_TITLE }).click();
      await popover.waitFor({ state: "hidden" });
      await page.getByText("Audit section 18").first().waitFor();
      await waitForBadgeText(badge, "3");
      await page.waitForFunction(() => {
        const scroller = document.querySelector(".messages-timeline-scroll");
        return scroller !== null && scroller.scrollHeight > scroller.clientHeight + 150;
      });
      await settleAnimations(page);

      // Scroll all the way to the top of this tall thread and confirm it stays at top across frames
      // so any initial open-at-bottom reveal cannot overwrite the saved top scroll position.
      const scrollDeadline = Date.now() + STEP_TIMEOUT_MS;
      for (;;) {
        const stayedAtTop = await page.evaluate(async () => {
          const scroller = document.querySelector(".messages-timeline-scroll");
          if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 150) return false;
          scroller.scrollTop = 0;
          scroller.dispatchEvent(new Event("scroll"));
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          return scroller.scrollTop < 20;
        });
        if (stayedAtTop) break;
        if (Date.now() > scrollDeadline) {
          throw new Error("timed out scrolling tall completed thread to top");
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // Switch back to the active thread, send a follow-up turn to the scrolled-up thread, and tap its new notification.
      await activeRow.press("Enter");
      await page.getByText("Audit section 18").waitFor({ state: "hidden" });
      cli(
        "thread",
        "send",
        completedStarted.threadId,
        "Run final rollout check [followup-turn]",
        "--json",
      );
      await waitForBadgeText(badge, "4");
      await trigger.click();
      await popover.waitFor();
      await items.filter({ hasText: COMPLETED_TITLE }).first().click();
      await popover.waitFor({ state: "hidden" });
      await page
        .getByText("Completed final webhook rollout verification at bottom.")
        .first()
        .waitFor();
      await page.waitForFunction(() => {
        const scroller = document.querySelector(".messages-timeline-scroll");
        return (
          scroller !== null &&
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 64
        );
      });
      await settleAnimations(page);
      console.log(await screenshot("notification-center-jumped"));

      step("tapping the Picks notification to jump straight into the batch darkroom");
      await trigger.click();
      await popover.waitFor();
      await items.filter({ hasText: PICKS_BATCH_TITLE }).click();
      await popover.waitFor({ state: "hidden" });
      await page
        .getByTestId("picker-progress")
        .getByText("Question 1 of 1", { exact: true })
        .waitFor();
      await page.getByTestId("picker-stage-1").waitFor({ state: "visible" });
      await waitForBadgeText(badge, "2");
      await settleAnimations(page);
      console.log(await screenshot("notification-center-picks-jump"));

      // Leave the darkroom back to the main workspace and verify collapsed sidebar mode.
      await page.getByRole("link", { name: "Picks", exact: true }).click();
      await activeRow.waitFor();
      await activeRow.press("Enter");

      step("collapsing the sidebar and opening the bell beside the sidebar toggle");
      await page.keyboard.press("Meta+b");
      await page.locator('[data-slot="sidebar-wrapper"][data-sidebar-state="collapsed"]').waitFor();
      await trigger.waitFor({ state: "visible" });
      await trigger.click();
      await popover.waitFor();
      await settleAnimations(page);
      const picksItem = items.filter({ hasText: PICKS_BATCH_TITLE });
      const failedItem = items.filter({ hasText: FAILED_TITLE });
      if ((await picksItem.getAttribute("data-unread")) !== "false") {
        throw new Error("expected opened Picks notification to stay in history marked read");
      }
      if ((await failedItem.getAttribute("data-unread")) !== "true") {
        throw new Error("expected unvisited failed thread notification to remain unread");
      }
      console.log(await screenshot("notification-center-collapsed"));

      step("marking all read, verifying persistence across reload, and clearing all");
      await popover.getByTestId("notification-center-mark-all-read").click();
      if ((await page.getByTestId("notification-center-badge").count()) !== 0) {
        throw new Error("expected badge to disappear after Mark all read");
      }

      await page.reload();
      await trigger.waitFor({ state: "visible" });
      await trigger.click();
      await popover.waitFor();
      if ((await items.count()) < 4) {
        throw new Error(
          `expected notifications persisted across reload, got ${await items.count()}`,
        );
      }

      await popover.getByTestId("notification-center-clear-all").click();
      await popover.getByTestId("notification-center-empty").waitFor();
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  const logs = NodePath.join(t3Home, "userdata/logs");
  const evidence = process.env.T3_PATCHER_EVIDENCE;
  if (evidence && NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(evidence, "notification-center-logs"), { recursive: true });
  }
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
