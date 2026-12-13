// Journey: an agent calls t3_thread_move over the real /mcp endpoint to move an existing thread
// from Project Alpha into Project Beta. The thread keeps its id, title, and message history,
// appears under Project Beta in the UI, and runs its next turn in Project Beta's workspace root.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/thread-move.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/thread-move-agent.mjs");
const TARGET_TITLE = "Migrate billing worker";
const MOVER_TITLE = "Project mover";

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-thread-move-"));
const t3Home = NodePath.join(base, "t3");
const alphaDir = NodePath.join(base, "alpha");
const betaDir = NodePath.join(base, "beta");

NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    providerInstances: {
      moveAgent: {
        displayName: "Move agent",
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
const realAlpha = NodeFS.realpathSync(alphaDir);
const realBeta = NodeFS.realpathSync(betaDir);

// Stored project roots keep the path they were added with, which may pass through a symlink
// (macOS TMPDIR), so a reported folder is compared as a real path and shown as reported.
function reportedCwd(result, realDir, label) {
  const reply = result.assistantText ?? result.reply ?? "";
  const cwd = /Working in (.+)/.exec(reply)?.[1]?.trim();
  if (result.status !== "completed" || cwd === undefined || NodeFS.realpathSync(cwd) !== realDir) {
    throw new Error(`${label} did not run in ${realDir}: ${JSON.stringify(result)}`);
  }
  return cwd;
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

try {
  await journey(
    "thread-move",
    async ({ page, screenshot }, step) => {
      step("waiting for the app's server");
      await untilServerListens();

      step("adding Project Alpha and Project Beta");
      cli("project", "add", alphaDir, "--title", "Project Alpha");
      cli("project", "add", betaDir, "--title", "Project Beta");

      step("starting the target thread in Project Alpha");
      const target = JSON.parse(
        cli(
          "thread",
          "start",
          alphaDir,
          "REPORT_CWD",
          "--title",
          TARGET_TITLE,
          "--provider",
          "moveAgent",
          "--model",
          "default",
          "--wait",
          "--json",
        ),
      );
      const alphaCwd = reportedCwd(target, realAlpha, "The target thread's first turn");

      step("calling t3_thread_move via the MCP endpoint from another thread");
      const mover = JSON.parse(
        cli(
          "thread",
          "start",
          alphaDir,
          `MOVE_JSON:${JSON.stringify({ threadId: target.threadId, targetProjectTitle: "Project Beta" })}`,
          "--title",
          MOVER_TITLE,
          "--provider",
          "moveAgent",
          "--model",
          "default",
          "--wait",
          "--json",
        ),
      );
      const moverText = mover.assistantText ?? mover.reply ?? JSON.stringify(mover);
      const reportIndex = moverText.indexOf("MOVE_REPORT:");
      if (reportIndex === -1) {
        throw new Error(`Mover reply did not contain MOVE_REPORT: ${moverText}`);
      }
      const report = JSON.parse(moverText.slice(reportIndex + "MOVE_REPORT:".length));
      if (
        !report.betaProjectId ||
        report.movedOk !== true ||
        report.movedProjectId !== report.betaProjectId ||
        report.noopOk !== true ||
        report.missingThreadError !== true ||
        report.missingProjectError !== true ||
        report.readProjectId !== report.betaProjectId ||
        report.readTitle !== TARGET_TITLE
      ) {
        throw new Error(`Unexpected MCP move report: ${JSON.stringify(report)}`);
      }

      step("sending a follow-up turn to the moved thread to verify destination workspace");
      const betaCwd = reportedCwd(
        JSON.parse(cli("thread", "send", target.threadId, "REPORT_CWD", "--wait", "--json")),
        realBeta,
        "The moved thread's follow-up turn",
      );

      step("self-moving an active thread by omitting threadId and verifying waiter and next turn");
      const selfMoved = JSON.parse(
        cli(
          "thread",
          "start",
          alphaDir,
          `SELF_MOVE_JSON:${JSON.stringify({ targetProjectTitle: "Project Beta" })}`,
          "--title",
          "Self-moving worker",
          "--provider",
          "moveAgent",
          "--model",
          "default",
          "--wait",
          "--json",
        ),
      );
      const selfText = selfMoved.assistantText ?? selfMoved.reply ?? JSON.stringify(selfMoved);
      const selfReportIdx = selfText.indexOf("SELF_MOVE_REPORT:");
      if (selfMoved.status !== "completed" || selfReportIdx === -1) {
        throw new Error(`Self-move turn did not complete cleanly: ${JSON.stringify(selfMoved)}`);
      }
      const selfReport = JSON.parse(selfText.slice(selfReportIdx + "SELF_MOVE_REPORT:".length));
      if (
        !selfReport.targetProjectId ||
        selfReport.movedOk !== true ||
        selfReport.movedProjectId !== selfReport.targetProjectId
      ) {
        throw new Error(`Unexpected self-move report: ${JSON.stringify(selfReport)}`);
      }
      const selfNext = JSON.parse(
        cli("thread", "send", selfMoved.threadId, "REPORT_CWD", "--wait", "--json"),
      );
      reportedCwd(selfNext, realBeta, "The self-moved follow-up turn");

      step("opening the moved thread in the UI and verifying history and workspaces");
      const row = page.getByTestId("sidebar-row-card").filter({ hasText: TARGET_TITLE });
      await row.waitFor();
      await row.press("Enter");
      await page.getByText(`Working in ${alphaCwd}`).waitFor();
      await page.getByText(`Working in ${betaCwd}`).waitFor();
      await screenshot("thread-moved-to-beta");
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
