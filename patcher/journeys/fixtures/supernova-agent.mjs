// ACP agent for the supernova-workspace journey. Prompt markers pick the turn: [review] edits a file
// and runs tests, [approval] asks permission and waits, [fail] fails, [working] runs until
// cancelled, [long] replies with enough sections to scroll; anything else replies once.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const pending = new Map();
let nextRequestId = 1;
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = `agent-${nextRequestId++}`;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

const cancelled = new Set();

const OLD_SOURCE = [
  "func advance(to index: Int) async {",
  "  currentFrame = await cache[index]",
  "}",
  "",
].join("\n");
const NEW_SOURCE = [
  "func advance(to index: Int) async {",
  "  guard let next = await cache[index]",
  "    else { return }",
  "  currentFrame = next",
  "}",
  "",
].join("\n");
const TEST_OUTPUT = [
  "Test Suite 'RadarPlayerTests' started.",
  "Test Case 'testPlaybackLoops' passed (0.012 seconds).",
  "Test Case 'testSlowTileKeepsLastFrame' passed (0.031 seconds).",
  "Test Case 'testMissingTileKeepsFrame' passed (0.008 seconds).",
  "Executed 3 tests, with 0 failures (0 unexpected) in 0.051 seconds",
  "",
].join("\n");

const textOf = (params) =>
  (Array.isArray(params.prompt) ? params.prompt : [])
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .join("\n");

async function prompt(params) {
  const sessionId = params.sessionId;
  const text = textOf(params);
  const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
  const say = (chunk) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });

  if (text.includes("[fail]")) {
    const id = NodeCrypto.randomUUID();
    update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: "swift test --filter TileCacheTests",
      kind: "execute",
      status: "in_progress",
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "failed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "testOfflineFallback: Expected cached tile, received nil",
          },
        },
      ],
    });
    throw Object.assign(
      new Error("The cache test failed. One tile expired while the device was offline."),
      { code: -32000 },
    );
  }

  if (text.includes("[working]")) {
    const id = NodeCrypto.randomUUID();
    update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: "Matching alert polygons",
      kind: "read",
      status: "in_progress",
    });
    while (!cancelled.has(sessionId)) await new Promise((resolve) => setTimeout(resolve, 200));
    cancelled.delete(sessionId);
    return { stopReason: "cancelled" };
  }

  if (text.includes("[approval]")) {
    const id = NodeCrypto.randomUUID();
    update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: "Replace forecast snapshots",
      kind: "edit",
      status: "pending",
      locations: [
        { path: "ForecastTests/Snapshots/HourlyForecast.png" },
        { path: "ForecastTests/Snapshots/RainAdvisory.png" },
        { path: "ForecastTests/Snapshots/WeekendOutlook.png" },
      ],
    });
    const decision = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: id, title: "Replace forecast snapshots", kind: "edit" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "reject", name: "Decline", kind: "reject_once" },
      ],
    });
    const allowed =
      decision?.outcome?.outcome === "selected" && decision.outcome.optionId === "allow";
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: allowed ? "completed" : "failed",
    });
    say(
      allowed
        ? "Replaced the three forecast snapshots."
        : "Declined. The existing snapshots are intact.",
    );
    return { stopReason: "end_turn" };
  }

  if (text.includes("[review]")) {
    const read = NodeCrypto.randomUUID();
    update({
      sessionUpdate: "tool_call",
      toolCallId: read,
      title: "Read FrameStore.swift",
      kind: "read",
      status: "completed",
      locations: [{ path: "Sources/FrameStore.swift" }],
    });
    const edit = NodeCrypto.randomUUID();
    update({
      sessionUpdate: "tool_call",
      toolCallId: edit,
      title: "Edit RadarPlayer.swift",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: "Sources/RadarPlayer.swift" }],
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: edit,
      status: "completed",
      content: [
        {
          type: "diff",
          path: "Sources/RadarPlayer.swift",
          oldText: OLD_SOURCE,
          newText: NEW_SOURCE,
        },
      ],
    });
    const run = NodeCrypto.randomUUID();
    update({
      sessionUpdate: "tool_call",
      toolCallId: run,
      title: "swift test --filter RadarPlayerTests",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "swift test --filter RadarPlayerTests" },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: run,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: TEST_OUTPUT } }],
      rawOutput: { stdout: TEST_OUTPUT, exitCode: 0 },
    });
    say(
      "## Seamless frame transitions\n\nThe last frame stays visible until the next tile loads. If the request fails, `currentFrame` keeps its value.\n\n```swift\nfunc advance(to index: Int) async {\n  guard let next = await cache[index]\n    else { return }\n  currentFrame = next\n}\n```\n",
    );
    return { stopReason: "end_turn" };
  }

  if (text.includes("[long]")) {
    say(
      Array.from(
        { length: 24 },
        (_, index) =>
          `### Step ${index + 1}\nChecked frame ${index + 1} against the cached tile and kept it on screen until the next one loaded.`,
      ).join("\n\n"),
    );
    return { stopReason: "end_turn" };
  }

  say("Done.");
  return { stopReason: "end_turn" };
}

async function handle(message) {
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
        },
        authMethods: [],
        agentInfo: { name: "supernova-journey-agent", version: "1" },
      };
    case "session/new":
    case "session/load":
      return {
        ...(message.method === "session/new" ? { sessionId: NodeCrypto.randomUUID() } : {}),
        models: {
          currentModelId: "default",
          availableModels: [{ modelId: "default", name: "Default" }],
        },
      };
    case "session/set_model":
    case "session/set_mode":
      return {};
    case "session/prompt":
      return prompt(params);
    default:
      throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 });
  }
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  if (message.method === undefined && message.id !== undefined && pending.has(message.id)) {
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
    return;
  }
  if (message.method === "session/cancel") {
    cancelled.add(String(message.params?.sessionId));
    return;
  }
  if (message.method === undefined || message.id === undefined) return;
  handle(message).then(
    (result) => send({ id: message.id, result }),
    (error) =>
      send({
        id: message.id,
        error: { code: error.code ?? -32603, message: String(error.message) },
      }),
  );
});
