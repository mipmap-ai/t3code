// Journey: opens a built app on an isolated home with a fake provider and a local ledger.
// Proves discovery, Skip persistence and overwrite protection, the live eval gate, and MCP quota failover.
// Also checks that a fresh unconfigured home opens normally.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/model-routing.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  FIXTURE_DB,
  FIXTURE_THREAD_TITLE,
  STEP_TIMEOUT_MS,
  evidenceDir,
  journeyCliEnv,
  launchApp,
  serverBinPath,
} from "./support.mjs";

import { canonicalJson, sha256Hex } from "../../apps/server/src/modelRouting/canonicalJson.ts";
import { encodeRecordPath } from "../../apps/server/src/modelRouting/records.ts";

const EVAL_ID = "journey_eval";
const PROVIDER_ID = "journeyCodex";
const PRIMARY_MODEL = "journey-primary";
const BACKUP_MODEL = "journey-backup";
const SKIP_MODEL = "journey-skip";
const RUN_MODEL = "journey-run";
const UNKNOWN_MODEL = "journey-uncataloged";
const CATALOGED_MODELS = [PRIMARY_MODEL, BACKUP_MODEL, SKIP_MODEL, RUN_MODEL];
const OPTIONS = {};

const GIT_AUTHOR = [
  "-c",
  "user.name=Journey Fixture",
  "-c",
  "user.email=journey@t3.local",
  "-c",
  "commit.gpgsign=false",
];

function git(args, cwd) {
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

function writeJson(path, value) {
  NodeFS.writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function createSeededOrigin(parentDir) {
  const originDir = NodePath.join(parentDir, "origin.git");
  const workDir = NodePath.join(parentDir, "seed-work");
  const releaseFile = NodePath.join(parentDir, "observed-running");
  NodeFS.mkdirSync(originDir, { recursive: true });
  git(["init", "--bare", "-b", "main"], originDir);
  git(["clone", originDir, workDir], parentDir);
  NodeFS.mkdirSync(NodePath.join(workDir, "evals"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(workDir, "records"), { recursive: true });
  const runnerPath = "evals/run.mjs";
  const runner = `import { existsSync } from "node:fs";
const target = JSON.parse(process.env.T3_MODEL_ROUTING_TARGET);
if (!process.env.T3_MODEL_ROUTING_TARGET_TOKEN || target.canonicalModel !== ${JSON.stringify(RUN_MODEL)}) {
  throw new Error("Missing or unexpected eval target");
}
const apiUrl = process.env.T3_MODEL_ROUTING_API_URL;
if (!apiUrl || !apiUrl.endsWith("/api/model-routing/eval-turn")) {
  throw new Error("Missing or unexpected T3_MODEL_ROUTING_API_URL: " + String(apiUrl));
}
const badAuth = await fetch(apiUrl, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ token: "invalid-eval-token", prompt: "ping" }),
});
if (badAuth.status !== 401) {
  throw new Error("Expected 401 for invalid eval grant token, got " + String(badAuth.status));
}
const deadline = Date.now() + 30_000;
while (!existsSync(${JSON.stringify(releaseFile)})) {
  if (Date.now() > deadline) throw new Error("Journey did not observe the running eval");
  await new Promise((resolve) => setTimeout(resolve, 25));
}
console.log(JSON.stringify({ score: 1, sampleCount: 1, runIds: ["unobserved-fixture-run"] }));
`;
  const command = [process.execPath, runnerPath];
  NodeFS.writeFileSync(NodePath.join(workDir, runnerPath), runner);
  writeJson(NodePath.join(workDir, "evals.json"), {
    defaultOptionTargets: [OPTIONS],
    evals: [
      {
        evalId: EVAL_ID,
        evalVersion: 1,
        name: "Journey Eval",
        command,
        inputs: [runnerPath],
        passBar: 0.8,
        harnessAccess: "read_only",
        requiresStructuredOutput: false,
      },
    ],
  });
  writeJson(NodePath.join(workDir, "catalog-additions.json"), {
    additions: CATALOGED_MODELS.map((model) => ({
      driverKind: "codex",
      providerModelId: model,
      canonicalModel: model,
      family: "openai",
      harnessCapabilities: { access: ["read_only"], structuredOutput: false },
      rawModelIds: [model],
    })),
  });
  writeJson(NodePath.join(workDir, "overrides.json"), { bans: [] });

  // Seed two independently qualified routes so the real resolver can demonstrate failover.
  const evalDigest = sha256Hex(
    canonicalJson({
      command,
      inputs: [{ path: runnerPath, sha256: sha256Hex(runner) }],
    }),
  );
  for (const [model, score] of [
    [PRIMARY_MODEL, 0.99],
    [BACKUP_MODEL, 0.9],
  ]) {
    const record = {
      ...recordKey(model),
      schemaVersion: 1,
      family: "openai",
      options: OPTIONS,
      evalDigest,
      status: "passed",
      score,
      sampleCount: 1,
      servedModelIds: [model],
      evaluatedAt: new Date().toISOString(),
      evaluatedOnMachine: "journey-fixture",
    };
    writeJson(NodePath.join(workDir, encodeRecordPath(record)), record);
  }

  git(["add", "."], workDir);
  git([...GIT_AUTHOR, "commit", "-m", "Seed model routing ledger"], workDir);
  git(["push", "-u", "origin", "HEAD:main"], workDir);
  const head = git(["rev-parse", "refs/heads/main"], originDir);
  return { originDir, head, releaseFile };
}

function recordKey(model) {
  return {
    driverKind: "codex",
    harnessProfileVersion: "codex:v1",
    canonicalModel: model,
    optionsHash: sha256Hex(canonicalJson(OPTIONS)),
    evalId: EVAL_ID,
    evalVersion: 1,
  };
}

function recordPath(ledgerDir, model) {
  return NodePath.join(ledgerDir, encodeRecordPath(recordKey(model)));
}

function configureProvider(t3Home, parentDir) {
  const binaryPath = NodePath.join(parentDir, "codex");
  const models = [...CATALOGED_MODELS, UNKNOWN_MODEL].map((model) => ({
    id: model,
    model,
    displayName: model,
    description: "Journey fixture",
    hidden: false,
    isDefault: model === PRIMARY_MODEL,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [],
  }));
  NodeFS.writeFileSync(
    binaryPath,
    `#!${process.execPath}
import { createInterface } from "node:readline";
if (process.argv.includes("--version") || process.argv.includes("-V")) {
  console.log("codex-cli 0.999.0");
  process.exit(0);
}
const results = {
  initialize: { userAgent: "codex-cli/0.999.0", codexHome: process.cwd(), platformFamily: "unix", platformOs: "macos" },
  "account/read": { account: { type: "apiKey" }, requiresOpenaiAuth: false },
  "model/list": { data: ${JSON.stringify(models)}, nextCursor: null },
  "skills/list": { data: [] },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = results[method];
  const reply = result === undefined ? { id, error: { code: -32601, message: "Unsupported fixture request" } } : { id, result };
  console.log(JSON.stringify(reply));
}
`,
    { mode: 0o700 },
  );
  writeJson(NodePath.join(t3Home, "userdata", "settings.json"), {
    providerInstances: {
      // The default instances would otherwise find this machine's real CLIs on PATH, and their
      // models would join the fixture's in the discovery counts.
      codex: { driver: "codex", enabled: false },
      claudeAgent: { driver: "claudeAgent", enabled: false },
      [PROVIDER_ID]: {
        driver: "codex",
        displayName: "Journey Codex",
        config: {
          setupMode: "existing",
          binaryPath,
          homePath: NodePath.join(parentDir, "fixture-codex-home"),
        },
      },
    },
  });
}

function readRuntime(t3Home) {
  return JSON.parse(
    NodeFS.readFileSync(NodePath.join(t3Home, "userdata/server-runtime.json"), "utf8"),
  );
}

async function api(page, path, body) {
  return page.evaluate(
    async ({ path, body }) => {
      const bridge = window.desktopBridge;
      const primary = bridge.getLocalEnvironmentBootstraps().find(({ id }) => id === "primary");
      const token = await bridge.getLocalEnvironmentBearerToken();
      const response = await fetch(new URL(path, primary.httpBaseUrl), {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
      return response.json();
    },
    { path, body },
  );
}

async function openMcp(t3Home) {
  const { origin } = readRuntime(t3Home);
  const token = NodeChildProcess.execFileSync(
    process.execPath,
    [
      serverBinPath(),
      "auth",
      "session",
      "issue",
      "--base-dir",
      t3Home,
      "--scope",
      "orchestration:read",
      "--scope",
      "orchestration:operate",
      "--subject",
      "mcp-client",
      "--token-only",
    ],
    { encoding: "utf8", env: journeyCliEnv(), timeout: STEP_TIMEOUT_MS },
  ).trim();
  let sessionId;
  let id = 0;
  async function post(method, params, notification = false) {
    const response = await fetch(new URL("/mcp", origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        ...(notification ? {} : { id: ++id }),
      }),
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`MCP ${method} returned HTTP ${response.status}`);
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (notification) return;
    const text = await response.text();
    const payload = response.headers.get("content-type")?.includes("text/event-stream")
      ? text
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6)
      : text;
    if (!payload) throw new Error(`MCP ${method} did not return a result`);
    const reply = JSON.parse(payload);
    if (reply.error) throw new Error(`MCP ${method} failed: ${JSON.stringify(reply.error)}`);
    return reply.result;
  }
  await post("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "model-routing-journey", version: "1" },
  });
  await post("notifications/initialized", undefined, true);
  return async (name, args) => {
    const result = await post("tools/call", { name, arguments: args });
    if (result.isError || !result.structuredContent) {
      throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
    }
    return result.structuredContent;
  };
}

async function verifyFailover(page, t3Home) {
  const { environmentId } = await api(page, "/.well-known/t3/environment");
  const call = await openMcp(t3Home);

  const synced = await call("t3_model_routing_sync", { environmentId });
  NodeAssert.equal(synced.setupStatus, "configured", JSON.stringify(synced));
  NodeAssert.equal(synced.sync.lastSyncError, null, JSON.stringify(synced));
  NodeAssert.equal(synced.evalCount, 1, JSON.stringify(synced));
  NodeAssert.ok(synced.recordCount >= 2, JSON.stringify(synced));

  const status = await call("t3_model_routing_status", { environmentId });
  NodeAssert.equal(status.setupStatus, "configured", JSON.stringify(status));
  NodeAssert.equal(status.environmentId, environmentId, JSON.stringify(status));
  NodeAssert.deepEqual(
    status.evals.map((entry) => entry.evalId),
    [EVAL_ID],
  );
  NodeAssert.equal(status.truncated, false, JSON.stringify(status));
  NodeAssert.ok(
    status.records.some(
      (record) => record.canonicalModel === PRIMARY_MODEL && record.status === "passed",
    ),
    JSON.stringify(status.records),
  );
  NodeAssert.ok(
    status.routes.some((route) => route.canonicalModel === PRIMARY_MODEL),
    JSON.stringify(status.routes),
  );

  const filteredStatus = await call("t3_model_routing_status", {
    environmentId,
    evalId: EVAL_ID,
    canonicalModel: PRIMARY_MODEL,
  });
  NodeAssert.ok(
    filteredStatus.records.every(
      (record) => record.canonicalModel === PRIMARY_MODEL && record.evalId === EVAL_ID,
    ),
    JSON.stringify(filteredStatus.records),
  );
  NodeAssert.ok(
    filteredStatus.routes.every((route) => route.canonicalModel === PRIMARY_MODEL),
    JSON.stringify(filteredStatus.routes),
  );

  const input = {
    environmentId,
    slots: [
      {
        slot: "review",
        weight: "heavy",
        access: "read_only",
        structuredOutput: false,
        requiresEvals: [EVAL_ID],
      },
    ],
  };
  const first = await call("t3_resolve_models", input);
  NodeAssert.equal(first.status, "ok", JSON.stringify(first));
  NodeAssert.deepEqual(
    first.assignments.map(({ candidate }) => candidate),
    [
      {
        environmentId,
        providerInstanceId: PROVIDER_ID,
        model: PRIMARY_MODEL,
        accountPoolId: "default",
        driverKind: "codex",
        canonicalModel: PRIMARY_MODEL,
        options: OPTIONS,
      },
    ],
  );
  const route = first.assignments[0].candidate;
  const result = await call("t3_report_route_health", {
    environmentId: route.environmentId,
    providerInstanceId: route.providerInstanceId,
    model: route.model,
    accountPoolId: route.accountPoolId,
    driverKind: route.driverKind,
    report: {
      state: "tripped",
      errorClass: "quota_exhausted",
      until: new Date(Date.now() + 10 * 60_000).toISOString(),
      reason: "Simulated quota exhaustion",
    },
  });
  NodeAssert.equal(result.health.usable, false);
  const failover = await call("t3_resolve_models", input);
  NodeAssert.equal(failover.status, "ok", JSON.stringify(failover));
  NodeAssert.deepEqual(
    failover.assignments.map(({ candidate }) => candidate),
    [
      {
        ...route,
        model: BACKUP_MODEL,
        canonicalModel: BACKUP_MODEL,
      },
    ],
  );
}

async function openEvals(page) {
  await page.getByTestId("model-evals-pill").click();
  const popover = page.getByTestId("model-evals-popover");
  await popover.waitFor();
  return popover;
}

async function waitForCloneHead(ledgerDir, expectedHead, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = "ledger directory did not appear";
  while (Date.now() < deadline) {
    if (NodeFS.existsSync(NodePath.join(ledgerDir, ".git"))) {
      const res = NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: ledgerDir,
        encoding: "utf8",
      });
      if (res.status === 0 && res.stdout.trim() === expectedHead) {
        return res.stdout.trim();
      }
      lastDetail = `HEAD=${res.stdout.trim() || "(none)"} stderr=${res.stderr.trim()}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `Timed out waiting for ${ledgerDir} HEAD to equal ${expectedHead} (${lastDetail})`,
  );
}

const tmpParent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(tmpParent, { recursive: true });
const scratch = NodeFS.mkdtempSync(NodePath.join(tmpParent, "t3-mr-journey-"));
let current = "setting up fixture";
let session;

try {
  NodeFS.rmSync(NodePath.join(evidenceDir(), "model-routing-failure.png"), { force: true });

  // Launch 1: configured with a seeded local bare origin.
  current = "seeding local bare origin and configured T3 home";
  const { originDir, head: originHead, releaseFile } = createSeededOrigin(scratch);
  const configuredT3Home = NodePath.join(scratch, "t3-configured");
  const configuredPatchDir = NodePath.join(
    configuredT3Home,
    "userdata",
    "patches",
    "model-routing",
  );
  NodeFS.mkdirSync(configuredPatchDir, { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(configuredT3Home, "userdata", "statev2.sqlite"));
  configureProvider(configuredT3Home, scratch);
  writeJson(NodePath.join(configuredPatchDir, "config.json"), { ledgerRemoteUrl: originDir });
  writeJson(NodePath.join(configuredPatchDir, "routes.json"), {
    routes: [
      {
        providerInstanceId: PROVIDER_ID,
        attestedNoCrossFamilyFallback: true,
        attestedNoSameFamilyDowngrade: true,
        attestedOptionsPassthrough: true,
      },
    ],
  });

  current = "launching configured built app";
  session = await launchApp({ seed: false, env: { T3CODE_HOME: configuredT3Home } });
  const configuredPageErrors = [];
  session.page.on("pageerror", (error) => configuredPageErrors.push(String(error)));

  current = "waiting for fixture thread in configured app";
  await session.page.locator("li[data-thread-item]", { hasText: FIXTURE_THREAD_TITLE }).waitFor();

  current = "verifying ledger clone HEAD equals origin HEAD";
  const ledgerDir = NodePath.join(configuredPatchDir, "ledger");
  const clonedHead = await waitForCloneHead(ledgerDir, originHead, STEP_TIMEOUT_MS);
  if (clonedHead !== originHead) {
    throw new Error(`Expected ledger HEAD ${originHead}, got ${clonedHead}`);
  }
  current = "verifying compact discovery summary rows in sidebar popover";
  const popover = await openEvals(session.page);
  const awaitingRow = popover.getByTestId("model-evals-row-awaiting");
  await awaitingRow.waitFor();
  NodeAssert.match(await awaitingRow.textContent(), /Awaiting evals\s*2\s*Evals/i);
  const unmappedRow = popover.getByTestId("model-evals-row-unmapped");
  await unmappedRow.waitFor();
  NodeAssert.match(await unmappedRow.textContent(), /Unmapped models\s*1\s*Setup/i);
  console.log(await session.screenshot("model-routing-discovery"));

  current = "deep-linking from awaiting evals row directly into Settings -> Model Routing -> Evals";
  await awaitingRow.click();
  await session.page.getByText("New Eval Run").waitFor();
  await session.page.getByText("Eval History").waitFor();
  await session.page.keyboard.press("Escape");
  await session.page.getByText("New Eval Run").waitFor({ state: "hidden" });

  current = "skipping a discovered target and verifying the persisted ledger record";
  const skipResult = await api(session.page, "/api/model-routing/skip", {
    driverKind: "codex",
    canonicalModel: SKIP_MODEL,
    options: OPTIONS,
    evalIds: [EVAL_ID],
  });
  NodeAssert.deepEqual(
    skipResult.results.map(({ evalId, status }) => ({ evalId, status })),
    [{ evalId: EVAL_ID, status: "written" }],
  );
  const skipped = JSON.parse(NodeFS.readFileSync(recordPath(ledgerDir, SKIP_MODEL), "utf8"));
  NodeAssert.deepEqual(
    {
      model: skipped.canonicalModel,
      evalId: skipped.evalId,
      status: skipped.status,
      score: skipped.score,
      sampleCount: skipped.sampleCount,
    },
    { model: SKIP_MODEL, evalId: EVAL_ID, status: "skipped", score: null, sampleCount: 0 },
  );

  current = "confirming a stale Skip request cannot overwrite a passing record";
  const passedRecord = recordPath(ledgerDir, PRIMARY_MODEL);
  const existingPass = NodeFS.readFileSync(passedRecord, "utf8");
  const preserve = await api(session.page, "/api/model-routing/skip", {
    driverKind: "codex",
    canonicalModel: PRIMARY_MODEL,
    options: OPTIONS,
    evalIds: [EVAL_ID],
  });
  NodeAssert.deepEqual(
    preserve.results.map(({ evalId, status }) => ({ evalId, status })),
    [{ evalId: EVAL_ID, status: "aborted" }],
  );
  NodeAssert.equal(NodeFS.readFileSync(passedRecord, "utf8"), existingPass);

  current = "observing the mock eval command running through the built app";
  const started = await api(session.page, "/api/model-routing/run", {
    driverKind: "codex",
    providerModelId: RUN_MODEL,
    canonicalModel: RUN_MODEL,
    options: OPTIONS,
    evalIds: [EVAL_ID],
  });
  NodeAssert.equal(started.status, "started", JSON.stringify(started));
  const activePopover = await openEvals(session.page);
  const runningTarget = activePopover.getByTestId("model-evals-running-target");
  await runningTarget.and(session.page.locator('[data-status="running"]')).waitFor();
  NodeAssert.match(await runningTarget.textContent(), new RegExp(RUN_MODEL));
  console.log(await session.screenshot("model-routing-progress"));

  current = "verifying the eval gate rejects a report without an observed provider run";
  NodeFS.writeFileSync(releaseFile, "");
  const completedBar = activePopover.getByTestId("model-evals-completed-bar");
  await completedBar.and(session.page.locator('[data-status="gate_failed"]')).waitFor();
  NodeAssert.equal(NodeFS.existsSync(recordPath(ledgerDir, RUN_MODEL)), false);
  console.log(await session.screenshot("model-routing-gate-failed"));

  const notificationTrigger = session.page.getByTestId("notification-center-trigger");
  if (await notificationTrigger.count()) {
    current = "checking the optional Notification Center receives the eval outcome";
    await notificationTrigger.click();
    await session.page
      .getByTestId("notification-center-popover")
      .getByText(`Evals failed for codex/${RUN_MODEL}`, { exact: true })
      .waitFor();
    await activePopover.waitFor({ state: "hidden" });
    await session.page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime))
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
    );
    console.log(await session.screenshot("model-routing-notification"));
  }

  current = "resolving models via MCP, then failing over after simulated quota exhaustion";
  await verifyFailover(session.page, configuredT3Home);

  current = "opening Settings -> Model Routing from the sidebar popover and verifying all 4 tabs";
  const existingPopover = session.page.getByTestId("model-evals-popover");
  const settingsPopover = (await existingPopover.isVisible())
    ? existingPopover
    : await openEvals(session.page);
  await settingsPopover.getByTestId("model-evals-open-settings").click();
  await session.page.getByTestId("mr-trend-svg").waitFor();
  await session.page.getByTestId(`mr-lb-row-${PRIMARY_MODEL}`).waitFor();
  console.log(await session.screenshot("model-routing-settings-rankings"));

  await session.page.getByRole("tab", { name: /Benchmarks/i }).click();
  await session.page.getByText("Journey Eval").first().waitFor();
  console.log(await session.screenshot("model-routing-settings-benchmarks"));

  await session.page.getByRole("tab", { name: /Evals/i }).click();
  await session.page.getByText("New Eval Run").waitFor();
  await session.page.getByText("Eval History").waitFor();
  console.log(await session.screenshot("model-routing-settings-evals"));

  await session.page.getByRole("tab", { name: /Setup/i }).click();
  await session.page.getByText("Sync Across Machines").waitFor();
  console.log(await session.screenshot("model-routing-settings-setup"));

  if (configuredPageErrors.length > 0) {
    throw new Error(
      `Unexpected page errors on configured launch: ${configuredPageErrors.join("; ")}`,
    );
  }
  console.log(await session.screenshot("model-routing-configured"));
  current = "closing configured app";
  await session.close();
  session = undefined;

  current = "relaunching the configured app to verify Skip persists";
  session = await launchApp({ seed: false, env: { T3CODE_HOME: configuredT3Home } });
  await session.page.locator("li[data-thread-item]", { hasText: FIXTURE_THREAD_TITLE }).waitFor();
  await session.page.locator('[contenteditable="true"]').first().waitFor();
  const restartedPopover = await openEvals(session.page);
  const restartedAwaiting = restartedPopover.getByTestId("model-evals-row-awaiting");
  await restartedAwaiting.waitFor();
  NodeAssert.match(await restartedAwaiting.textContent(), /Awaiting evals\s*1\s*Evals/i);
  await session.close();
  session = undefined;

  // An isolated home with no config.json.
  current = "launching unconfigured built app";
  session = await launchApp({ seed: true });
  const unconfiguredPageErrors = [];
  session.page.on("pageerror", (error) => unconfiguredPageErrors.push(String(error)));

  current = "opening fixture thread in unconfigured app";
  const thread = session.page.locator("li[data-thread-item]", { hasText: FIXTURE_THREAD_TITLE });
  await thread.waitFor();
  await thread.click();
  await session.page.getByText("The release opens and shows this thread.").waitFor();

  current = "verifying no ledger folder was created on unconfigured launch";
  const unconfiguredLedgerDir = NodePath.join(
    session.t3Home,
    "userdata",
    "patches",
    "model-routing",
    "ledger",
  );
  if (NodeFS.existsSync(unconfiguredLedgerDir)) {
    throw new Error(`Unconfigured launch must not create ledger dir: ${unconfiguredLedgerDir}`);
  }
  const unconfiguredStatus = await api(session.page, "/api/model-routing/status");
  NodeAssert.equal(unconfiguredStatus.setupStatus, "ledger_not_configured");
  NodeAssert.equal(await session.page.getByTestId("model-evals-pill").count(), 0);
  if (unconfiguredPageErrors.length > 0) {
    throw new Error(
      `Unexpected page errors on unconfigured launch: ${unconfiguredPageErrors.join("; ")}`,
    );
  }
  console.log(await session.screenshot("model-routing-unconfigured"));
  current = "closing unconfigured app";
  await session.close();
  session = undefined;

  console.log("journey model-routing: passed");
} catch (error) {
  console.error(`journey model-routing: failed while ${current}`);
  console.error(error instanceof Error ? error.stack : error);
  await session?.screenshot("model-routing-failure").catch(() => {});
  process.exitCode = 1;
} finally {
  await session?.close().catch(() => {});
  NodeFS.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
