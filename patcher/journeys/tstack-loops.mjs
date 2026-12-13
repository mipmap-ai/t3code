// Journey: verifies Thread Details TStack Loop section, collapsed loop badge, All Loops radar,
// paused stop callout, sidebar TStack Loops fleet popover, and live completion updates.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/tstack-loops.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/tstack-loops-agent.mjs");

const NORMAL_THREAD_TITLE = "Normal CSS polish";
const NORMAL_PROMPT = "[loop-normal] Adjust button padding.";
const ACTIVE_LOOP_THREAD_TITLE = "Stack apply full-send";
const ACTIVE_PROMPT = "[loop-active] full send the stack apply flow";
const PAUSED_LOOP_THREAD_TITLE = "Model routing spec";
const PAUSED_PROMPT = "[loop-paused] full send model routing update";

function jLine(runId, seq, ts, type, stage, payload) {
  return JSON.stringify({
    seq,
    ts,
    runId,
    type,
    stage,
    transitionId: `tx-${seq}`,
    payload,
  });
}

function writeJournalRun(stateDir, runId, requestText, entries) {
  const runDir = NodePath.join(stateDir, "runs", runId);
  NodeFS.mkdirSync(runDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runDir, "request.txt"), `${requestText}\n`);
  NodeFS.writeFileSync(NodePath.join(runDir, "journal.jsonl"), `${entries.join("\n")}\n`);
}

function appendJournalEntries(stateDir, runId, entries) {
  const journalPath = NodePath.join(stateDir, "runs", runId, "journal.jsonl");
  NodeFS.appendFileSync(journalPath, `${entries.join("\n")}\n`);
}

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-tstack-loops-"));

try {
  const t3Home = NodePath.join(base, "t3");
  const workspace = NodePath.join(base, "workspace");
  const fullsendStateDir = NodePath.join(base, "tstack-fullsend");
  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  NodeFS.mkdirSync(fullsendStateDir, { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
  NodeFS.writeFileSync(
    NodePath.join(t3Home, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: {
        loopAgent: {
          displayName: "Loop fixture agent",
          driver: "acpRegistry",
          config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
        },
      },
    }),
  );

  NodeFS.mkdirSync(workspace);
  NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "TStack loops journey\n");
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
      if (Date.now() > deadline) {
        throw new Error("the app's server never wrote server-runtime.json");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  const startThread = (title, promptText) => {
    const started = JSON.parse(
      cli(
        "thread",
        "start",
        workspace,
        promptText,
        "--title",
        title,
        "--provider",
        "loopAgent",
        "--model",
        "default",
        "--wait",
        "--json",
      ),
    );
    const id = started.threadId ?? started.thread?.id;
    if (!id) throw new Error(`Missing threadId for ${title}: ${JSON.stringify(started)}`);
    return id;
  };

  await journey(
    "tstack-loops",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1440, height: 900 });

      step("waiting for the app's server and creating fixture project + threads");
      await untilServerListens();
      cli("project", "add", workspace, "--title", "t3-patcher");

      startThread(NORMAL_THREAD_TITLE, NORMAL_PROMPT);
      const activeThreadId = startThread(ACTIVE_LOOP_THREAD_TITLE, ACTIVE_PROMPT);
      const pausedThreadId = startThread(PAUSED_LOOP_THREAD_TITLE, PAUSED_PROMPT);

      step("opening normal thread and verifying zero loop UI when zero runs exist");
      const normalRow = page
        .getByTestId("sidebar-row-card")
        .filter({ hasText: NORMAL_THREAD_TITLE });
      await normalRow.waitFor({ timeout: STEP_TIMEOUT_MS });
      await normalRow.press("Enter");
      await page
        .getByText("Loop fixture ready (normal).")
        .first()
        .waitFor({ timeout: STEP_TIMEOUT_MS });

      if ((await page.getByTestId("tstack-loops-pill").count()) !== 0) {
        throw new Error("Expected sidebar tstack-loops-pill to be hidden when 0 runs exist");
      }
      if ((await page.getByTestId("thread-details-tstack-loop-section").count()) !== 0) {
        throw new Error(
          "Expected Thread Details TStack Loop section to be hidden on normal thread",
        );
      }
      if ((await page.getByTestId("thread-details-loop-badge").count()) !== 0) {
        throw new Error(
          "Expected collapsed Thread Details loop badge to be hidden on normal thread",
        );
      }

      step("writing two live fullsend runs into FULLSEND_STATE_DIR");
      const activeRunId = "fs-20261212-100000-apply001";
      writeJournalRun(fullsendStateDir, activeRunId, "Stack apply flow", [
        jLine(activeRunId, 1, "2026-12-12T10:00:00.000Z", "run_created", "intake", {
          schemaVersion: 2,
          pipelineMode: "full",
          repoSlug: "BrettHamlin/t3-patcher",
          originThreadId: activeThreadId,
        }),
        jLine(activeRunId, 2, "2026-12-12T10:01:00.000Z", "transition_completed", "preflight", {}),
        jLine(activeRunId, 3, "2026-12-12T10:02:00.000Z", "split_decided", "split", {
          split: false,
        }),
        jLine(activeRunId, 4, "2026-12-12T10:04:00.000Z", "key_stage_decided", "key", {
          decision: "contract_required",
          lockedSpec: { rules: [{ id: "R1" }, { id: "R2" }, { id: "R3" }, { id: "R4" }] },
        }),
        jLine(activeRunId, 5, "2026-12-12T10:10:00.000Z", "build_completed", "build", {
          branch: "feat/stack-apply",
          threadId: activeThreadId,
        }),
        jLine(activeRunId, 6, "2026-12-12T10:12:00.000Z", "harness_recorded", "harness", {
          attempt: 1,
          status: "passed",
        }),
        jLine(activeRunId, 7, "2026-12-12T10:15:00.000Z", "proof_recorded", "proof", {
          attempt: 1,
          passed: true,
          commands: ["python3 scripts/check.py --verify-journeys"],
        }),
        jLine(activeRunId, 8, "2026-12-12T10:17:00.000Z", "integrity_recorded", "integrity", {
          attempt: 1,
          status: "clean",
        }),
        jLine(activeRunId, 9, "2026-12-12T10:20:00.000Z", "review_round_started", "review", {
          round: 1,
          maxRounds: 3,
        }),
        jLine(activeRunId, 10, "2026-12-12T10:22:00.000Z", "pending_fix_started", "review", {
          stage: "review",
          clientRequestId: "fix-1",
        }),
        jLine(activeRunId, 11, "2026-12-12T10:25:00.000Z", "pending_fix_completed", "review", {
          clientRequestId: "fix-1",
        }),
        jLine(activeRunId, 12, "2026-12-12T10:28:00.000Z", "review_round_started", "review", {
          round: 2,
          maxRounds: 3,
        }),
        jLine(activeRunId, 13, "2026-12-12T10:30:00.000Z", "pending_fix_started", "review", {
          stage: "review",
          clientRequestId: "fix-2",
        }),
        jLine(activeRunId, 14, "2026-12-12T10:34:00.000Z", "transition_started", "proof", {
          attempt: 2,
        }),
      ]);

      const pausedRunId = "fs-20261212-110000-route002";
      writeJournalRun(fullsendStateDir, pausedRunId, "Model routing update", [
        jLine(pausedRunId, 1, "2026-12-12T11:00:00.000Z", "run_created", "intake", {
          schemaVersion: 2,
          pipelineMode: "full",
          repoSlug: "BrettHamlin/tstack",
          originThreadId: pausedThreadId,
        }),
        jLine(pausedRunId, 2, "2026-12-12T11:02:00.000Z", "transition_started", "key", {}),
        jLine(pausedRunId, 3, "2026-12-12T11:05:00.000Z", "run_stopped", "intake", {
          stopReason: "key_spec_ambiguous",
          question: "Should completed runs stay visible in All Loops?",
        }),
      ]);

      step(
        "opening sidebar TStack Loops fleet popover from normal thread and jumping to active run",
      );
      const sidebarPill = page.getByTestId("tstack-loops-pill");
      await sidebarPill.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      if ((await page.getByTestId("thread-details-tstack-loop-section").count()) !== 0) {
        throw new Error("Normal thread must still have zero per-thread loop section");
      }

      await sidebarPill.click();
      const popover = page.getByTestId("tstack-loops-popover");
      await popover.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await popover
        .getByTestId("tstack-loop-fleet-rings")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await page.waitForTimeout(200);
      await screenshot("01-sidebar-fleet-popover");

      await popover
        .getByTestId("tstack-loop-fleet-row")
        .filter({ hasText: "Stack apply flow" })
        .click();
      await popover.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });

      step(
        "verifying TStack Loop section inside floating Thread Details card on active loop thread",
      );
      await page
        .getByText("Loop fixture ready (active).")
        .first()
        .waitFor({ timeout: STEP_TIMEOUT_MS });

      const detailsCard = page.locator("[data-thread-details-card]");
      if ((await detailsCard.count()) === 0) {
        await page.locator("[data-thread-panel-toggle] button").first().click();
      }
      const loopSection = page.getByTestId("thread-details-tstack-loop-section");
      await loopSection.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await loopSection
        .getByTestId("tstack-loop-thread-rings")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await loopSection
        .getByTestId("tstack-loop-retry-badge")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await loopSection
        .getByTestId("tstack-loop-inner-step")
        .filter({ hasText: "5/6" })
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await screenshot("02-thread-details-this-thread");

      step("collapsing Thread Details and verifying live loop badge on toggle button");
      const toggleBtn = page.locator("[data-thread-panel-toggle] button").first();
      await toggleBtn.click();
      const collapsedBadge = page.getByTestId("thread-details-loop-badge");
      await collapsedBadge.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await screenshot("03-collapsed-thread-details-badge");

      await toggleBtn.click();
      await loopSection.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

      step("flipping to All (2) inside Thread Details and jumping to paused run");
      await loopSection.getByTestId("tstack-loop-tab-all").click();
      await loopSection
        .getByTestId("tstack-loop-fleet-rings")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await screenshot("04-thread-details-all-loops");

      await loopSection
        .getByTestId("tstack-loop-fleet-row")
        .filter({ hasText: "Model routing update" })
        .click();

      await page
        .getByText("Loop fixture ready (paused).")
        .first()
        .waitFor({ timeout: STEP_TIMEOUT_MS });
      if ((await page.locator("[data-thread-details-card]").count()) === 0) {
        await page.locator("[data-thread-panel-toggle] button").first().click();
      }
      await page
        .getByTestId("tstack-loop-paused-badge")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await page
        .getByTestId("tstack-loop-stop-callout")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await screenshot("05-thread-details-paused-run");

      step(
        "returning to active run, appending completion + outer correction rule PR, and verifying live update",
      );
      const activeSidebarRow = page
        .getByTestId("sidebar-row-card")
        .filter({ hasText: ACTIVE_LOOP_THREAD_TITLE });
      await activeSidebarRow.click();
      await page
        .getByText("Loop fixture ready (active).")
        .first()
        .waitFor({ timeout: STEP_TIMEOUT_MS });

      appendJournalEntries(fullsendStateDir, activeRunId, [
        jLine(activeRunId, 15, "2026-12-12T10:38:00.000Z", "proof_recorded", "proof", {
          attempt: 2,
          passed: true,
        }),
        jLine(activeRunId, 16, "2026-12-12T10:40:00.000Z", "review_loop_approved", "review", {}),
        jLine(activeRunId, 17, "2026-12-12T10:42:00.000Z", "pr_recorded", "pr", {
          number: 118,
          url: "https://github.com/BrettHamlin/t3-patcher/pull/118",
          title: "Stack apply flow",
        }),
        jLine(activeRunId, 18, "2026-12-12T10:48:00.000Z", "merge_recorded", "merge", {
          prNumber: 118,
          prUrl: "https://github.com/BrettHamlin/t3-patcher/pull/118",
        }),
        jLine(
          activeRunId,
          19,
          "2026-12-12T10:50:00.000Z",
          "correction_loop_recorded",
          "correction",
          {
            status: "routed",
            results: [{ pr_url: "https://github.com/BrettHamlin/tstack/pull/42" }],
          },
        ),
        jLine(activeRunId, 20, "2026-12-12T10:50:05.000Z", "run_completed", "report", {}),
      ]);

      await page
        .getByTestId("tstack-loop-completed-badge")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await page
        .getByTestId("tstack-loop-outer-pr-row")
        .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await screenshot("06-thread-details-completed-outer-pr");
    },
    { seed: false, env: { T3CODE_HOME: t3Home, FULLSEND_STATE_DIR: fullsendStateDir } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
