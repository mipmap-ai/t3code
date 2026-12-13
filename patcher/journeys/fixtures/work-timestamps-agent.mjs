// A minimal ACP agent for the work-timestamps journey: each turn says a line, runs one finished
// tool call and replies, so the settled turn folds behind its "Worked for" row. ACP on stdio.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function prompt(params) {
  const update = (body) =>
    send({ method: "session/update", params: { sessionId: params.sessionId, update: body } });
  const say = (text) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const toolCallId = NodeCrypto.randomUUID();
  say("Looking at the workspace.");
  update({
    sessionUpdate: "tool_call",
    toolCallId,
    title: "List files",
    kind: "execute",
    status: "in_progress",
  });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  say("Checked the workspace.");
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
        agentInfo: { name: "work-timestamps-journey-agent", version: "1" },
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
