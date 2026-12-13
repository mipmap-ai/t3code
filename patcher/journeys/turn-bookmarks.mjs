// Journey: disabled empty header bookmark button, turn toggle, server SQLite sync across clients, minimap, Theo popover jump, and keybindings.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/turn-bookmarks.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/turn-bookmarks-agent.mjs");
const THREAD_TITLE = "Turn bookmarks journey";

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-turn-bookmarks-"));

try {
  const t3Home = NodePath.join(base, "t3");
  const workspace = NodePath.join(base, "workspace");
  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
  NodeFS.writeFileSync(
    NodePath.join(t3Home, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: {
        bookmarkAgent: {
          displayName: "Bookmark agent",
          driver: "acpRegistry",
          config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
        },
      },
    }),
  );
  NodeFS.mkdirSync(workspace);
  NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "Turn bookmarks journey\n");
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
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

  const cli = (...args) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [serverBinPath(), ...args, "--base-dir", t3Home],
      { cwd: repoRoot, env: journeyCliEnv(), encoding: "utf8", timeout: STEP_TIMEOUT_MS * 2 },
    );

  const untilServerListens = async () => {
    const runtime = NodePath.join(t3Home, "userdata/server-runtime.json");
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    while (!NodeFS.existsSync(runtime)) {
      if (Date.now() > deadline)
        throw new Error("the app's server never wrote server-runtime.json");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  await journey(
    "turn-bookmarks",
    async ({ page, screenshot }, step) => {
      step("waiting for the app's server");
      await untilServerListens();
      step("adding the workspace as a project");
      cli("project", "add", workspace, "--title", "Turn bookmarks");

      step("starting a 3-turn thread");
      const started = JSON.parse(
        cli(
          "thread",
          "start",
          workspace,
          "Explain the RPC lease refresh gate.",
          "--title",
          THREAD_TITLE,
          "--provider",
          "bookmarkAgent",
          "--model",
          "default",
          "--wait",
          "--json",
        ),
      );
      const threadId = started.threadId ?? started.thread?.id;
      if (!threadId) {
        throw new Error(`Expected threadId from thread start, got: ${JSON.stringify(started)}`);
      }
      cli("thread", "send", threadId, "Check compiler and architecture gates.", "--wait", "--json");
      cli("thread", "send", threadId, "Summarize the final release checklist.", "--wait", "--json");

      step(
        "opening the thread and verifying the top-right bookmark button is visible and disabled when empty",
      );
      const thread = page.getByTestId("sidebar-row-card").filter({ hasText: THREAD_TITLE });
      await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
      await thread.press("Enter");
      await page.getByText("Milestone 3 complete.").first().waitFor({ timeout: STEP_TIMEOUT_MS });

      const headerPill = page.getByTestId("thread-bookmarks-pill");
      await headerPill.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      if (!(await headerPill.isDisabled())) {
        throw new Error(
          "Expected thread-bookmarks-pill to be disabled when 0 turns are bookmarked",
        );
      }
      await screenshot("00-empty-disabled-bookmark");

      step("bookmarking Turn 3 and Turn 1 from their finished-turn action bars");
      const turn3Row = page
        .locator('[data-timeline-row-kind="message"][data-message-role="assistant"]')
        .filter({ hasText: "Milestone 3 complete." });
      await turn3Row.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await turn3Row.hover();
      await turn3Row.getByTestId("turn-bookmark-button").click();
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="thread-bookmarks-pill"]');
          return el instanceof HTMLButtonElement && !el.disabled && el.textContent?.trim() === "1";
        },
        null,
        { timeout: STEP_TIMEOUT_MS },
      );

      await page.evaluate(() => {
        const scroller = document.querySelector(".messages-timeline-scroll");
        if (scroller) scroller.scrollTop = 0;
      });
      const turn1Row = page
        .locator('[data-timeline-row-kind="message"][data-message-role="assistant"]')
        .filter({ hasText: "Milestone 1 complete." });
      await turn1Row.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await turn1Row.hover();
      await turn1Row.getByTestId("turn-bookmark-button").click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="thread-bookmarks-pill"]')?.textContent?.trim() ===
          "2",
        null,
        { timeout: STEP_TIMEOUT_MS },
      );

      await page.evaluate(() => {
        const scroller = document.querySelector(".messages-timeline-scroll");
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      });
      await turn3Row.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

      step("verifying bookmarked strips on the left-gutter TimelineMinimap");
      const bookmarkedMinimapStrips = page.locator('[data-minimap-strip][data-bookmarked="true"]');
      await bookmarkedMinimapStrips
        .first()
        .waitFor({ state: "attached", timeout: STEP_TIMEOUT_MS });
      const stripCount = await bookmarkedMinimapStrips.count();
      if (stripCount !== 2) {
        throw new Error(`Expected 2 bookmarked minimap strips, got ${stripCount}`);
      }

      step("opening the header Bookmarks popover and verifying Theo emblem + clamped turn entries");
      await headerPill.click();
      const popover = page.getByTestId("thread-bookmarks-popover");
      await popover.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await popover
        .getByTestId("theo-bookmark-emblem")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await popover
        .getByText("Bookmarks in thread")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await popover
        .getByText("Explain the RPC lease refresh gate.")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await popover
        .getByText("Summarize the final release checklist.")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="thread-bookmarks-popover"]');
          return (
            el !== null &&
            !el.hasAttribute("data-starting-style") &&
            getComputedStyle(el).opacity === "1"
          );
        },
        null,
        { timeout: STEP_TIMEOUT_MS },
      );
      await screenshot("01-bookmarks-popover-open");

      step("jumping to Turn 1 from the popover and verifying scroll + highlight + keyboard step");
      await popover.getByText("Explain the RPC lease refresh gate.").click();
      const highlightedTurn1 = page
        .locator('[data-bookmark-highlighted="true"]')
        .filter({ hasText: "Milestone 1 complete." });
      await highlightedTurn1.waitFor({ state: "attached", timeout: STEP_TIMEOUT_MS });
      await popover.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
      await page.waitForFunction(
        () => {
          const scroller = document.querySelector(".messages-timeline-scroll");
          const rows = [
            ...document.querySelectorAll(
              '[data-timeline-row-kind="message"][data-message-role="assistant"]',
            ),
          ];
          const target = rows.find((el) => el.textContent?.includes("Milestone 1 complete."));
          if (!scroller || !target) return false;
          const sr = scroller.getBoundingClientRect();
          const tr = target.getBoundingClientRect();
          return tr.top >= sr.top - 24 && tr.top < sr.bottom - 40;
        },
        null,
        { timeout: STEP_TIMEOUT_MS },
      );
      await screenshot("02-jumped-to-bookmarked-turn");

      const nextBookmarkShortcut = (await page.evaluate(() =>
        /Mac|iPhone|iPad|iPod/i.test(navigator.platform),
      ))
        ? "Meta+Alt+ArrowDown"
        : "Control+Alt+ArrowDown";
      await page.keyboard.press(nextBookmarkShortcut);
      const highlightedTurn3 = page
        .locator('[data-bookmark-highlighted="true"]')
        .filter({ hasText: "Milestone 3 complete." });
      await highlightedTurn3.waitFor({ state: "attached", timeout: STEP_TIMEOUT_MS });

      step(
        "verifying server SQLite persistence and fresh-client hydration after wiping localStorage",
      );
      const dbPath = NodePath.join(t3Home, "userdata/statev2.sqlite");
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      let persistedCount = 0;
      while (Date.now() < deadline) {
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare("SELECT COUNT(*) AS count FROM turn_bookmarks WHERE thread_id = ?")
            .get(threadId);
          persistedCount = Number(row?.count ?? 0);
        } catch {
          persistedCount = 0;
        } finally {
          db.close();
        }
        if (persistedCount === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (persistedCount !== 2) {
        throw new Error(
          `Expected 2 server-persisted turn_bookmarks rows in statev2.sqlite, got ${persistedCount}`,
        );
      }

      await page.evaluate(() => {
        window.localStorage.removeItem("t3code:turn-bookmarks:v1");
      });
      await page.reload();
      const reloadedThread = page.getByTestId("sidebar-row-card").filter({ hasText: THREAD_TITLE });
      await reloadedThread.waitFor({ timeout: STEP_TIMEOUT_MS });
      await reloadedThread.press("Enter");
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="thread-bookmarks-pill"]');
          return el instanceof HTMLButtonElement && !el.disabled && el.textContent?.trim() === "2";
        },
        null,
        { timeout: STEP_TIMEOUT_MS },
      );

      step("verifying Chat: Previous/Next Bookmark in Settings -> Keybindings");
      const settingsButton = page.getByRole("button", { name: /Settings/i }).first();
      await settingsButton.waitFor({ timeout: STEP_TIMEOUT_MS });
      await settingsButton.click();
      const keybindingsNav = page.locator('[data-settings-section="/settings/keybindings"]');
      await keybindingsNav.waitFor({ timeout: STEP_TIMEOUT_MS });
      await keybindingsNav.click();
      const searchKeybindings = page.getByPlaceholder("Search keybindings");
      await searchKeybindings.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await searchKeybindings.fill("Bookmark");
      await page
        .getByText("Chat: Previous Bookmark")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await page
        .getByText("Chat: Next Bookmark")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await screenshot("03-bookmark-keybindings");
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
