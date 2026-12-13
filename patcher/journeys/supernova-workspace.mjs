// Journey: a fixture agent leaves a reviewed edit, an approval, a failure, a running and a long turn;
// the owner reviews diff vs resulting code and tests, works Needs you with Next, filters Running,
// and switches Studio/Focus keeping draft and scroll, in dark and light.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/supernova-workspace.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/supernova-agent.mjs");

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-supernova-workspace-"));
const t3Home = NodePath.join(base, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    sidebarAutoSettleAfterDays: null,
    defaultRuntimeMode: "approval-required",
    providerInstances: {
      astra: {
        displayName: "Astra",
        driver: "acpRegistry",
        config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
      },
    },
  }),
);
// The folder sidebar: project headers with one-line threads.
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/client-settings.json"),
  JSON.stringify({ boringSidebarEnabled: true, boringSidebarMultilineRows: false }),
);
const projects = {};
for (const title of ["SkyBlend", "Atlas Notes"]) {
  const dir = NodePath.join(base, title.replace(/\s/g, ""));
  NodeFS.mkdirSync(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), `${title}\n`);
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
  projects[title] = dir;
}

function cli(...args) {
  return NodeChildProcess.execFileSync(
    process.execPath,
    [serverBinPath(), ...args, "--base-dir", t3Home],
    { cwd: repoRoot, env: journeyCliEnv(), encoding: "utf8", timeout: STEP_TIMEOUT_MS * 2 },
  );
}
const start = (project, prompt, title, wait) =>
  cli(
    "thread",
    "start",
    projects[project],
    prompt,
    "--title",
    title,
    "--provider",
    "astra",
    "--model",
    "default",
    ...(wait ? ["--wait"] : []),
    "--json",
  );

async function untilServerListens() {
  const runtime = NodePath.join(t3Home, "userdata/server-runtime.json");
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (!NodeFS.existsSync(runtime)) {
    if (Date.now() > deadline) throw new Error("the app's server never wrote server-runtime.json");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function expectEqual(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const sidebarRows = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="sidebar-row-folder"]')]
      .map((row) => row.getAttribute("aria-label")?.split(",")[0] ?? "")
      .filter((title) => title !== "Second thread" && title !== "Release launch check"),
  );

async function openThread(page, title) {
  await page.locator('[data-testid="sidebar-row-folder"]', { hasText: title }).press("Enter");
  await page.waitForFunction(
    (wanted) =>
      document
        .querySelector('[data-testid="sidebar-row-folder"][aria-current="page"]')
        ?.getAttribute("aria-label")
        ?.startsWith(wanted),
    title,
    { timeout: STEP_TIMEOUT_MS },
  );
}

const timelineScrollTop = (page) =>
  page.evaluate(() => {
    let element = document.querySelector("[data-timeline-root]");
    while (element && element.scrollHeight <= element.clientHeight) element = element.parentElement;
    return element ? Math.round(element.scrollTop) : -1;
  });

try {
  await journey(
    "supernova-workspace",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1280, height: 860 });
      step("waiting for the app's server");
      await untilServerListens();

      step("seeding projects and threads through the fixture agent");
      for (const title of Object.keys(projects))
        cli("project", "add", projects[title], "--title", title);
      start("Atlas Notes", "Summarize the frame cache. [long]", "Frame cache notes", true);
      try {
        start("SkyBlend", "Check the offline map cache. [fail]", "Map tile cache", true);
      } catch {}
      start("SkyBlend", "Group overlapping alerts by county. [working]", "Weather alerts", false);
      start("SkyBlend", "Update the forecast snapshots. [approval]", "Refresh fixtures", false);
      start(
        "SkyBlend",
        "Keep the last radar frame visible while the next one loads. [review]",
        "Radar playback",
        true,
      );

      step("opening the reviewed turn: inline diff, resulting code and test cases");
      await openThread(page, "Radar playback");
      const review = page.getByTestId("supernova-file-review");
      await review.waitFor({ timeout: STEP_TIMEOUT_MS });
      const lines = () =>
        review.evaluate((node) =>
          [...node.querySelectorAll("[data-supernova-line]")].map(
            (line) =>
              `${line.getAttribute("data-supernova-line")}:${line.lastChild?.textContent ?? ""}`,
          ),
        );
      expectEqual(
        await lines(),
        [
          "context:func advance(to index: Int) async {",
          "removed:  currentFrame = await cache[index]",
          "added:  guard let next = await cache[index]",
          "added:    else { return }",
          "added:  currentFrame = next",
          "context:}",
        ],
        "inline diff lines",
      );
      const toggle = page.getByTestId("supernova-diff-toggle");
      expectEqual(await toggle.getAttribute("aria-pressed"), "true", "diff shown first");
      await toggle.click();
      expectEqual(
        await lines(),
        [
          "context:func advance(to index: Int) async {",
          "context:  guard let next = await cache[index]",
          "context:    else { return }",
          "context:  currentFrame = next",
          "context:}",
        ],
        "resulting code lines",
      );
      const tests = page.getByTestId("supernova-tests");
      expectEqual(
        (await tests.locator("summary").innerText()).replace(/\s+/g, " ").trim(),
        "3 tests passed RadarPlayerTests",
        "test summary",
      );
      await tests.locator("summary").click();
      expectEqual(
        await tests
          .locator("li")
          .evaluateAll((items) => items.map((item) => item.innerText.replace(/\s+/g, " ").trim())),
        [
          "testPlaybackLoops passed",
          "testSlowTileKeepsLastFrame passed",
          "testMissingTileKeepsFrame passed",
        ],
        "test cases",
      );
      await screenshot("01-review-resulting-code-and-tests");
      await toggle.click();

      step("counting and filtering threads that need you or are running");
      const filterText = async (id) =>
        (await page.getByTestId(`supernova-thread-filter-${id}`).innerText())
          .replace(/\s+/g, " ")
          .trim();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="supernova-thread-filter-needs"] b')?.textContent ===
          "2",
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      );
      expectEqual(
        [await filterText("needs"), await filterText("running")],
        ["Needs you 2", "Running 1"],
        "filter counts",
      );
      await page.getByTestId("supernova-thread-filter-needs").click();
      expectEqual(
        (await sidebarRows(page)).toSorted(),
        ["Map tile cache", "Refresh fixtures"],
        "Needs you rows",
      );

      step("working the queue with Next from the pending approval");
      await openThread(page, "Refresh fixtures");
      await page
        .locator('[data-v2-item-type="approval_request"]')
        .waitFor({ timeout: STEP_TIMEOUT_MS });
      const next = page.getByTestId("supernova-next-needs-you");
      expectEqual((await next.innerText()).trim(), "Next · Map tile cache", "Next link");
      await screenshot("02-needs-you-approval-next");
      await next.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="sidebar-row-folder"][aria-current="page"]')
            ?.getAttribute("aria-label")
            ?.startsWith("Map tile cache"),
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      );
      expectEqual(
        (await page.getByTestId("supernova-next-needs-you").innerText()).trim(),
        "Next · Refresh fixtures",
        "Next wraps around",
      );
      await screenshot("03-needs-you-failure-next");
      await page.getByTestId("supernova-thread-filter-running").click();
      expectEqual(await sidebarRows(page), ["Weather alerts"], "Running rows");

      step("switching Studio and Focus keeps the draft and the scroll position");
      await page.getByTestId("supernova-thread-filter-all").click();
      await openThread(page, "Frame cache notes");
      await page.getByText("Step 24").first().waitFor({ timeout: STEP_TIMEOUT_MS });
      const composer = page.getByTestId("composer-editor");
      await composer.click();
      await composer.pressSequentially("Keep this draft");
      await page.getByText("Step 9", { exact: false }).first().scrollIntoViewIfNeeded();
      const scrollBefore = await timelineScrollTop(page);
      await page.getByTestId("supernova-workspace-mode-focus").click();
      await page.waitForFunction(
        () => document.documentElement.dataset.workspaceMode === "focus",
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      );
      expectEqual(
        await page.locator('[data-slot="sidebar"]').first().getAttribute("data-state"),
        "collapsed",
        "Focus hides the sidebar",
      );
      expectEqual((await composer.innerText()).trim(), "Keep this draft", "draft kept in Focus");
      const scrollInFocus = await timelineScrollTop(page);
      if (scrollBefore <= 0 || Math.abs(scrollInFocus - scrollBefore) > 48) {
        throw new Error(`scroll moved entering Focus: ${scrollBefore} -> ${scrollInFocus}`);
      }
      await screenshot("04-focus-dark");
      await page.emulateMedia({ colorScheme: "light" });
      await screenshot("05-focus-light");
      await page.getByTestId("supernova-workspace-mode-studio").click();
      await page.waitForFunction(
        () => document.documentElement.dataset.workspaceMode === "studio",
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      );
      expectEqual(
        await page.locator('[data-slot="sidebar"]').first().getAttribute("data-state"),
        "expanded",
        "Studio restores the sidebar",
      );
      expectEqual(
        (await composer.innerText()).trim(),
        "Keep this draft",
        "draft kept back in Studio",
      );
      const scrollAfter = await timelineScrollTop(page);
      if (Math.abs(scrollAfter - scrollBefore) > 48) {
        throw new Error(`scroll moved returning to Studio: ${scrollBefore} -> ${scrollAfter}`);
      }
      await screenshot("06-studio-light");

      step("the chosen filter survives a reload");
      await page.getByTestId("supernova-thread-filter-needs").click();
      await page.reload();
      await page.getByTestId("supernova-thread-filters").waitFor({ timeout: STEP_TIMEOUT_MS });
      expectEqual(
        await page.getByTestId("supernova-thread-filter-needs").getAttribute("aria-pressed"),
        "true",
        "filter after reload",
      );
      await page.getByTestId("supernova-thread-filter-all").click();
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
