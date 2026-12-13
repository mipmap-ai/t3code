// Journey: a patched build's update pill offers a newer patch and T3 Code version; Update runs the patcher's command
// with both and shows its steps. Both feeds are served here and the command is a stub, so nothing is installed.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/patch-updates.mjs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, STEP_TIMEOUT_MS, evidenceDir, journey } from "./support.mjs";

function assertEqual(actual, expected, what) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

/** Waits until the page's animations and transitions (the popover fading in) have finished. */
async function settled(page) {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

async function waitFor(check, what, timeout = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The build under test's version, and the next one, which the update feed offers.
const CURRENT = NodeChildProcess.execFileSync(
  "/usr/libexec/PlistBuddy",
  [
    "-c",
    "Print :CFBundleShortVersionString",
    NodePath.join(process.env.T3_PATCHER_APP ?? "", "Contents/Info.plist"),
  ],
  { encoding: "utf8" },
).trim();
const [major, minor, patch] = CURRENT.split("-")[0].split(".").map(Number);
const NEXT = `${major}.${minor}.${patch + 1}`;

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
const root = NodeFS.mkdtempSync(NodePath.join(parent, "t3-patch-updates-"));
const t3Home = NodePath.join(root, "t3");
const userdata = NodePath.join(t3Home, "userdata/patcher");
const argvFile = NodePath.join(root, "stub-argv.json");
NodeFS.mkdirSync(userdata, { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));

// The two feeds: patches/index.json with a newer journey-kit, and T3 Code's latest-mac.yml offering NEXT.
const requests = [];
const server = NodeHttp.createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  requests.push(path);
  if (path === "/index.json") {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        patches: [
          { id: "journey-kit", title: "Journey kit", summary: "Launches built apps.", version: 2 },
          { id: "patch-updates", title: "Patch updates", summary: "This.", version: 1 },
          { id: "new-patch", title: "New patch", summary: "Enabled by default.", version: 1 },
          { id: "turned-off", title: "Turned off", summary: "Disabled in stack.json.", version: 9 },
        ],
      }),
    );
  } else if (path === "/latest-mac.yml") {
    response.end(
      [
        `version: ${NEXT}`,
        "files:",
        `  - url: T3-Code-${NEXT}-arm64.zip`,
        "    sha512: AAAA",
        "    size: 1",
        `path: T3-Code-${NEXT}-arm64.zip`,
        "sha512: AAAA",
        "releaseDate: '2026-11-24T00:00:00.000Z'",
        "",
      ].join("\n"),
    );
  } else {
    response.statusCode = 404;
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const feed = `http://127.0.0.1:${port}/index.json`;

// The update command: records its arguments, then reports a run the way the patcher does, step by step.
// Like the patcher's: what the run updates, and its steps. Journey kit 3 was published after the check offered 2.
const changes = [
  { name: "T3 Code", from: CURRENT, to: NEXT },
  { name: "journey-kit", from: "1", to: "3" },
];
const report = (steps) =>
  JSON.stringify({ version: NEXT, install: true, updating: changes, steps });
const running = [
  { kind: "pull", name: "patches", status: "passed", note: "1111111 → 2222222" },
  { kind: "source", name: "T3 Code source", status: "passed", note: `${NEXT} (v${NEXT})` },
  { kind: "build", name: "app", status: "running", note: "" },
  { kind: "install", name: "install", status: "pending", note: "" },
];
const passed = running.map((step) => ({ ...step, status: "passed" }));
const stub = NodePath.join(root, "patcher-stub.sh");
// The PATH the record keeps; the stub writes the one it got.
const STUB_PATH = `${NodePath.join(root, "tools")}:/usr/bin:/bin`;
const pathFile = NodePath.join(root, "stub-path.txt");
const releasePipe = NodePath.join(root, "release-stub");
NodeChildProcess.execFileSync("/usr/bin/mkfifo", [releasePipe]);
NodeFS.writeFileSync(
  stub,
  [
    "#!/bin/sh",
    `printf '%s' "$PATH" > '${pathFile}'`,
    `printf '%s\n' "$@" > '${argvFile}.tmp' && mv '${argvFile}.tmp' '${argvFile}'`,
    `printf '%s' '${report(running)}' > '${userdata}/last-run.json'`,
    `read _ < '${releasePipe}'`,
    `printf '%s' '${report(passed)}' > '${userdata}/last-run.json'`,
    "",
  ].join("\n"),
);
NodeFS.chmodSync(stub, 0o755);
NodeFS.writeFileSync(
  NodePath.join(userdata, "stack.json"),
  JSON.stringify({
    entries: [
      { id: "journey-kit", enabled: true },
      { id: "patch-updates", enabled: true },
      { id: "turned-off", enabled: false },
    ],
  }),
);
NodeFS.writeFileSync(
  NodePath.join(userdata, "installed.json"),
  JSON.stringify({
    t3Version: CURRENT,
    patches: [
      { id: "journey-kit", version: 1 },
      { id: "patch-updates", version: 1 },
    ],
    installedAt: "2026-11-24T10:00:00.000Z",
    feed: "https://feed.invalid/patches/index.json",
    update: {
      command: ["/bin/sh", stub, "update", "--userdata", userdata],
      cwd: root,
      path: STUB_PATH,
    },
  }),
);

try {
  await journey(
    "patch-updates",
    async ({ app, page, screenshot }, step) => {
      step("waiting for the update pill to offer the patcher's update");
      const pill = page.getByTestId("patch-update-pill");
      // The first checks run 15 seconds after start.
      await pill.waitFor();
      step("opening the popover");
      await pill.click();
      const popover = page.getByTestId("patch-update-popover");
      await popover.waitFor();
      // The patch feed and T3 Code's feed are checked side by side; wait for all three rows.
      await page.getByTestId("patch-update-row").nth(2).waitFor();
      const rows = await page.getByTestId("patch-update-row").allTextContents();
      const listed = [
        `T3 Code${CURRENT} → ${NEXT}`,
        "Journey kit1 → 2",
        "New patchadded, version 1",
      ];
      assertEqual(rows, listed, "the listed updates");
      await settled(page);
      console.log(await screenshot("patch-updates-available"));

      step("tapping Update");
      await page.getByTestId("patch-update-button").click();
      const argv = await waitFor(
        () =>
          NodeFS.existsSync(argvFile)
            ? NodeFS.readFileSync(argvFile, "utf8").trimEnd().split("\n")
            : undefined,
        "the update command to run",
      );
      assertEqual(
        argv,
        ["update", "--userdata", userdata, "--t3", NEXT, "--relaunch", String(app.process().pid)],
        "the update command's arguments",
      );
      assertEqual(NodeFS.readFileSync(pathFile, "utf8"), STUB_PATH, "the update command's PATH");

      step("following the run's steps");
      await page.getByText("Step 2 of 4").waitFor();
      assertEqual(
        await page.getByTestId("patch-update-row").allTextContents(),
        [`T3 Code${CURRENT} → ${NEXT}`, "Journey kit1 → 3"],
        "what the run updates, from its report",
      );
      assertEqual(
        await page.getByTestId("patch-update-step").allTextContents(),
        ["✓Get patches", `✓Get T3 Code ${NEXT} source`, "◐Build app", "○Install"],
        "the steps while running",
      );
      await settled(page);
      console.log(await screenshot("patch-updates-progress"));
      NodeFS.writeFileSync(releasePipe, "ok\n");
      await page.getByText("Step 4 of 4").waitFor();
      assertEqual(
        await page.getByTestId("patch-update-step").allTextContents(),
        ["✓Get patches", `✓Get T3 Code ${NEXT} source`, "✓Build app", "✓Install"],
        "the steps once passed",
      );
      await settled(page);
      console.log(await screenshot("patch-updates-passed"));

      step("checking only the local feeds were read");
      assertEqual(
        [...new Set(requests)].toSorted(),
        ["/index.json", "/latest-mac.yml"],
        "the feeds read",
      );
    },
    {
      seed: false,
      env: {
        T3CODE_HOME: t3Home,
        // Update checks on, against this journey's feeds only.
        T3CODE_DISABLE_AUTO_UPDATE: "false",
        T3CODE_DESKTOP_MOCK_UPDATES: "true",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: String(port),
        T3CODE_PATCH_UPDATE_FEED: feed,
        T3CODE_UPDATE_STARTUP_DELAY_MS: "100",
      },
    },
  );
} finally {
  // Unblock a waiting stub if the journey failed before releasing it; ENXIO means no reader is waiting.
  try {
    const fd = NodeFS.openSync(
      releasePipe,
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK,
    );
    try {
      NodeFS.writeSync(fd, "ok\n");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {}
  server.close();
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(evidenceDir(), "logs"), { recursive: true });
  }
  NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
