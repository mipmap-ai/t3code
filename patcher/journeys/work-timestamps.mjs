// Journey: an agent finishes a turn with work in it, and the thread's fold row names how long it
// worked and when it ended, in this Mac's locale and time zone. The agent is
// fixtures/work-timestamps-agent.mjs, a provider in the journey's own T3 home.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/work-timestamps.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, journey, journeyCliEnv, serverBinPath } from "./support.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const agent = NodePath.join(import.meta.dirname, "fixtures/work-timestamps-agent.mjs");
const THREAD_TITLE = "Work timestamps journey";

// The journey's own T3 home, so the provider is in settings before the server starts.
const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-work-timestamps-"));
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
NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "Work timestamps journey\n");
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
    "work-timestamps",
    async ({ page, screenshot }, step) => {
      step("waiting for the app's server");
      await untilServerListens();
      step("adding the workspace as a project");
      cli("project", "add", workspace, "--title", "Work timestamps");
      step("running a turn that does some work");
      const startedMs = Date.now();
      const started = JSON.parse(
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
        ),
      );
      const endedMs = Date.now();
      console.log(`thread ${started.threadId}`);

      step("opening the thread");
      const thread = page.getByTestId("sidebar-row-card").filter({ hasText: THREAD_TITLE });
      await thread.waitFor();
      await thread.press("Enter");
      await page.getByText("Checked the workspace.").waitFor();

      step("reading the fold row");
      const fold = page.getByRole("button", { name: /^Worked for / });
      await fold.waitFor();
      const label = (await fold.textContent())?.trim() ?? "";
      console.log(`fold row: ${label}`);
      const match = /^Worked for ([0-9hms. ]+) · (.+)$/.exec(label);
      if (match === null) throw new Error(`the fold row reads ${JSON.stringify(label)}`);
      // Each minute the turn could have ended in, formatted as the app's renderer would in this
      // Mac's OS locale (from desktopBridge.getSystemLocale()) and time zone: time only when it's
      // today there, with the date otherwise.
      const { systemLocale, expected } = await page.evaluate(
        ({ from, to }) => {
          const rawLocale = window.desktopBridge?.getSystemLocale()?.trim() || "";
          const locale = rawLocale || undefined;
          const time = { hour: "numeric", minute: "2-digit", timeZoneName: "short" };
          const today = new Date().toDateString();
          const times = [];
          const firstMinute = Math.floor(from / 60_000) * 60_000;
          const lastMinute = Math.floor(to / 60_000) * 60_000;
          for (let at = firstMinute; at <= lastMinute; at += 60_000) {
            const sameDay = new Date(at).toDateString() === today;
            const options = sameDay ? time : { ...time, month: "short", day: "numeric" };
            times.push(new Intl.DateTimeFormat(locale, options).format(at));
          }
          return { systemLocale: rawLocale, expected: [...new Set(times)] };
        },
        { from: startedMs, to: endedMs },
      );
      if (!systemLocale) {
        throw new Error("desktopBridge.getSystemLocale() returned empty in the packaged app");
      }
      if (!expected.includes(match[2])) {
        throw new Error(
          `the fold row's end time ${JSON.stringify(match[2])} is none of ${JSON.stringify(expected)} (locale ${systemLocale})`,
        );
      }
      if (/\d:\d\d:\d\d/.test(match[2])) throw new Error(`the end time has seconds: ${match[2]}`);
      console.log(await screenshot("work-timestamps-fold"));
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  const logs = NodePath.join(t3Home, "userdata/logs");
  const evidence = process.env.T3_PATCHER_EVIDENCE;
  if (evidence && NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(evidence, "work-timestamps-logs"), { recursive: true });
  }
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
