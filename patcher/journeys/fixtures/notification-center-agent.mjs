// Minimal ACP agent for the notification-center journey: supports background completions,
// failures ([fail-turn]), scrollable multi-section replies ([long-turn]), and MCP Picks batches ([request-picks]).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeZlib from "node:zlib";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const sessions = new Map();

function makeSolidPng(r, g, b) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([typeBuf, data])) {
      crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const width = 48;
  const height = 48;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", NodeZlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function mcpTarget(mcpServers) {
  for (const server of mcpServers ?? []) {
    const env = Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value]));
    const headers = Object.fromEntries(
      (server.headers ?? []).map(({ name, value }) => [name, value]),
    );
    if (env.T3_ACP_MCP_ENDPOINT) {
      return { url: env.T3_ACP_MCP_ENDPOINT, authorization: env.T3_ACP_MCP_AUTHORIZATION };
    }
    if (server.url && headers.Authorization) {
      return { url: server.url, authorization: headers.Authorization };
    }
  }
  return process.env.T3_ACP_MCP_ENDPOINT
    ? { url: process.env.T3_ACP_MCP_ENDPOINT, authorization: process.env.T3_ACP_MCP_AUTHORIZATION }
    : undefined;
}

async function mcpPost(target, sessionId, body) {
  const response = await fetch(target.url, {
    method: "POST",
    headers: {
      authorization: target.authorization,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`MCP ${body.method} answered ${response.status}: ${text}`);
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((message) => message.id === body.id)
    : text
      ? JSON.parse(text)
      : undefined;
  return { sessionId: response.headers.get("mcp-session-id") ?? sessionId, json };
}

async function requestPicks(target) {
  const mediaDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-notif-picks-"));
  const optA = NodePath.join(mediaDir, "badge-a.png");
  const optB = NodePath.join(mediaDir, "badge-b.png");
  NodeFS.writeFileSync(optA, makeSolidPng(52, 120, 246));
  NodeFS.writeFileSync(optB, makeSolidPng(40, 180, 130));
  const init = await mcpPost(target, undefined, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "notification-center-journey-agent", version: "1" },
    },
  });
  await mcpPost(target, init.sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
  const call = await mcpPost(target, init.sessionId, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "request_picks",
      arguments: {
        title: "Badge palette options",
        clientRequestId: "notif-journey-picks",
        questions: [
          {
            id: "palette",
            prompt: "Which badge accent reads cleaner in the titlebar?",
            options: [
              { id: "cobalt", path: optA },
              { id: "emerald", path: optB },
            ],
          },
        ],
      },
    },
  });
  if (!call.json?.result || call.json.result.isError) {
    throw new Error(`request_picks failed: ${JSON.stringify(call.json)}`);
  }
}

function extractPromptText(params) {
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  return blocks.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
}

async function prompt(params) {
  const session = sessions.get(String(params.sessionId));
  const text = extractPromptText(params);
  const update = (body) =>
    send({ method: "session/update", params: { sessionId: params.sessionId, update: body } });
  const say = (chunk) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });

  const toolCallId = NodeCrypto.randomUUID();
  update({
    sessionUpdate: "tool_call",
    toolCallId,
    title: "Run task",
    kind: "execute",
    status: "in_progress",
  });
  await new Promise((resolve) => setTimeout(resolve, 900));

  if (text.includes("[fail-turn]")) {
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    throw Object.assign(new Error("Database migration check failed."), { code: -32000 });
  }

  if (text.includes("[request-picks]") && session?.target) {
    await requestPicks(session.target);
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
    say("Requested badge palette picks.");
    return { stopReason: "end_turn" };
  }

  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  if (text.includes("[long-turn]")) {
    const sections = Array.from(
      { length: 18 },
      (_, index) =>
        `### Audit section ${index + 1}\nVerified webhook signature validation, idempotency keys, and retry backoff behavior for step ${index + 1}.`,
    ).join("\n\n");
    say(`${sections}\n\nRefactored the billing webhook.`);
  } else if (text.includes("[followup-turn]")) {
    say("Completed final webhook rollout verification at bottom.");
  } else {
    say("Refactored the billing webhook.");
  }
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
        agentInfo: { name: "notification-center-journey-agent", version: "1" },
      };
    case "session/new":
    case "session/load": {
      const sessionId =
        message.method === "session/load" ? String(params.sessionId) : NodeCrypto.randomUUID();
      sessions.set(sessionId, { target: mcpTarget(params.mcpServers) });
      return {
        ...(message.method === "session/new" ? { sessionId } : {}),
        models: {
          currentModelId: "default",
          availableModels: [{ modelId: "default", name: "Default" }],
        },
      };
    }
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
