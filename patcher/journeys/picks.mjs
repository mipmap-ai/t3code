// Journey: an agent (fixtures/picks-agent.mjs) asks for two batches of picks over the real MCP
// endpoint; the user leaves one unsent, sends the other, and the thread wakes with every answer.
// Then the user deletes the unsent, required batch, and the agent is told to ask what next.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/picks.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  FRAME_PICKS_TITLE,
  PICKS_DELETED_REPLY,
  PICKS_REPLY,
  PICKS_TITLE,
} from "./fixtures/picks-batch.mjs";
import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/picks-agent.mjs");
const THREAD_TITLE = "Picks journey";

// The journey's own T3 home, so the provider is in settings before the server starts.
const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-picks-"));
const t3Home = NodePath.join(base, "t3");
const workspace = NodePath.join(base, "workspace");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    providerInstances: {
      picksAgent: {
        displayName: "Picks agent",
        driver: "acpRegistry",
        config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
      },
    },
  }),
);
NodeFS.mkdirSync(workspace);
NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "Picks journey\n");
const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
git("init", "--quiet", "--initial-branch=main");
git("add", "--all");
git("-c", "user.name=Journey", "-c", "user.email=journey@example.invalid", "commit", "-qm", "init");

/** The server's own CLI, against the running app's T3 home. */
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
    "picks",
    async ({ app, page, screenshot }, step) => {
      step("waiting for the app's server and sizing the window");
      await Promise.all([
        app
          .setContentSize(1100, 780)
          .then(() =>
            page.waitForFunction(() => window.innerWidth === 1100 && window.innerHeight === 780),
          ),
        untilServerListens(),
      ]);
      const progress = page.getByTestId("picker-progress");
      const status = page.getByTestId("picker-status");
      const at = (number, total) =>
        progress.getByText(`Question ${number} of ${total}`, { exact: true }).waitFor();
      // Stages show once every option of the question has loaded; then all of them are drawn.
      const stageShown = () => page.getByTestId("picker-stage-1").waitFor({ state: "visible" });
      const settled = () =>
        page.waitForFunction(
          () =>
            [...document.querySelectorAll("img")].every((image) => image.complete) &&
            document.getAnimations().every((animation) => animation.playState !== "running"),
        );
      const toInbox = async () => {
        await page.getByRole("link", { name: "Picks", exact: true }).click();
        await page.getByTestId("picks-list").waitFor();
      };
      const row = (title) => page.getByTestId("picks-row").filter({ hasText: title });

      step("adding the workspace as a project");
      cli("project", "add", workspace, "--title", "Picks");
      step("starting a thread whose agent asks for two batches of picks");
      const started = JSON.parse(
        cli(
          "thread",
          "start",
          workspace,
          "Ask me for picks.",
          "--title",
          THREAD_TITLE,
          "--provider",
          "picksAgent",
          "--model",
          "default",
          "--wait",
          "--json",
        ),
      );
      console.log(`thread ${started.threadId}`);

      step("finding the waiting batches in the sidebar");
      const picksButton = page.getByRole("button", { name: "Picks, 2 waiting" });
      await picksButton.waitFor();
      await picksButton.click();
      await page.getByTestId("picks-list").waitFor();

      step("opening the frame batch, whose 640×480 boxes don't fit side by side");
      await row(FRAME_PICKS_TITLE).getByRole("link", { name: FRAME_PICKS_TITLE }).click();
      await at(1, 2);
      await stageShown();
      await page
        .getByTestId("picker-flip-status")
        .getByText("Option 1 of 2", { exact: true })
        .waitFor();
      step("flipping to option 2");
      await page.keyboard.press("f");
      await page
        .getByTestId("picker-flip-status")
        .getByText("Option 2 of 2", { exact: true })
        .waitFor();
      await settled();
      console.log(await screenshot("picks-flip"));
      step("answering the frame batch with pure radio choices and leaving it unsent");
      await page.keyboard.press("2");
      await page.keyboard.press("ArrowRight");
      await at(2, 2);
      await stageShown();
      await page.keyboard.press("1");
      await status.getByText(`All 2 answered · resumes "${THREAD_TITLE}"`).waitFor();
      await page.getByRole("button", { name: /^Send picks/ }).waitFor({ state: "visible" });
      await settled();
      console.log(await screenshot("picks-ready"));
      await toInbox();
      await row(FRAME_PICKS_TITLE).getByText("Not sent").waitFor();
      await row(PICKS_TITLE).getByText("0 of 4 answered").waitFor();
      await settled();
      console.log(await screenshot("picks-inbox"));

      step("opening the main batch");
      await row(PICKS_TITLE).getByRole("link", { name: PICKS_TITLE }).click();
      await at(1, 4);
      await stageShown();
      await page.getByTestId("picker-size").getByText("Actual size · 160 × 160 px").waitFor();
      await settled();
      console.log(await screenshot("picks-question"));

      step("selecting question 1's radio choice");
      await page.keyboard.press("2");
      await status.getByText("3 left · saved as you go").waitFor();
      step("leaving and reopening the batch");
      await toInbox();
      await row(PICKS_TITLE).getByText("1 of 4 answered").waitFor();
      await row(PICKS_TITLE).getByText("Resume").waitFor();
      await row(PICKS_TITLE).getByRole("link", { name: PICKS_TITLE }).click();
      // It reopens on the saved answer, at the first blank.
      await at(2, 4);
      await stageShown();
      await settled();
      console.log(await screenshot("picks-four"));

      step("answering the rest and submitting with Send picks");
      await page.keyboard.press("0");
      await page.keyboard.press("ArrowRight");
      await at(3, 4);
      await stageShown();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll("video")].length === 2 &&
          [...document.querySelectorAll("video")].every(
            (video) => !video.paused && video.readyState >= 2 && !video.controls,
          ),
      );
      await page.keyboard.press("n");
      await page.keyboard.type("both loop cleanly");
      await page.keyboard.press("Escape");
      await page
        .getByTestId("picker-playback-status")
        .getByText(/^Playing · 1× · frame \d+ of 24$/)
        .waitFor();
      console.log(await screenshot("picks-video-question"));
      await page.keyboard.press("1");
      await page.keyboard.press("ArrowRight");
      await at(4, 4);
      await stageShown();
      await page.getByTestId("picker-size").getByText("Markdown · 2 options").waitFor();
      await page.keyboard.press("d");
      await page.getByTestId("picker-diff-mark").first().waitFor({ state: "visible" });
      await settled();
      console.log(await screenshot("picks-text-question"));
      step("selecting the text question's radio choice and clicking Send picks");
      await page.keyboard.press("1");
      const sendButton = page.getByRole("button", { name: /^Send picks/ });
      await page.waitForFunction(() => {
        const button = [...document.querySelectorAll("button")].find((item) =>
          item.textContent?.startsWith("Send picks"),
        );
        return button !== undefined && !button.disabled;
      });
      await sendButton.click();
      await status.getByText(`Sent 4 picks to "${THREAD_TITLE}".`).waitFor();

      step("opening the asking thread");
      await page.getByRole("link", { name: "Open thread" }).click();
      step("waiting for the wake message and the agent's reply");
      await page.getByText(`Sent 4 picks: ${PICKS_TITLE}`).waitFor();
      await page.getByText(`Answers to picks: ${PICKS_TITLE}`).waitFor();
      // The agent read the wake's JSON: every question unblinded, the tie, the note, and the text pick.
      await page
        .getByText(
          new RegExp(
            `^${PICKS_REPLY} face=(mandelbrot|gradient), icon=tie, walk=(testsrc|testsrc2) \\(both loop cleanly\\), copy=(concise|detailed)\\.$`,
          ),
        )
        .waitFor();
      // The card lists what was sent, by place, with the note.
      const answers = page.getByTestId("pick-answers");
      await answers.getByText("both loop cleanly").waitFor();
      await answers.getByText("Can't tell").waitFor();
      console.log(await screenshot("picks-woken-thread"));

      step("deleting the unsent frame batch from the inbox");
      await page.getByRole("button", { name: "Picks, 1 waiting" }).click();
      await page.getByTestId("picks-list").waitFor();
      await row(FRAME_PICKS_TITLE).getByText("Not sent").waitFor();
      await row(FRAME_PICKS_TITLE).getByTestId("picks-row-delete").click();
      const confirm = page.getByRole("alertdialog");
      await confirm.getByText(`Delete the picks "${FRAME_PICKS_TITLE}"?`).waitFor();
      await confirm
        .getByText(
          "The agent marked these picks required, so it will stop and ask you what to do next.",
        )
        .waitFor();
      await settled();
      console.log(await screenshot("picks-delete-confirm"));
      await confirm.getByRole("button", { name: "Confirm" }).click();
      await page.getByText("No picks waiting").waitFor();
      console.log(await screenshot("picks-inbox-empty"));

      step(
        "going back to the thread: the deleted card, the notice, and the agent asking what next",
      );
      await page.goBack();
      await page.getByText(`You deleted the picks: ${FRAME_PICKS_TITLE}`).waitFor();
      await page.getByText(`Picks deleted: ${FRAME_PICKS_TITLE}`).waitFor();
      await page
        .getByText(
          `${PICKS_DELETED_REPLY} "${FRAME_PICKS_TITLE}" (deleted, required=true): what should I do next?`,
        )
        .waitFor();
      console.log(await screenshot("picks-deleted-thread"));
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  const logs = NodePath.join(t3Home, "userdata/logs");
  const evidence = process.env.T3_PATCHER_EVIDENCE;
  if (evidence && NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(evidence, "picks-logs"), { recursive: true });
  }
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
