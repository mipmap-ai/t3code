// Minimal ACP fixture agent for the turn-bookmarks journey: returns distinct deterministic
// responses on each turn so multi-turn bookmarking, minimap ticks, popover listing, and
// scroll/keyboard jumping can be verified end to end.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

let turnCounter = 0;

async function prompt(params) {
  turnCounter += 1;
  const n = turnCounter;
  const update = (body) =>
    send({ method: "session/update", params: { sessionId: params.sessionId, update: body } });
  const say = (text) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

  const filler = Array.from(
    { length: 6 },
    (_, idx) =>
      `- Step ${idx + 1} for milestone ${n}: verified Effect RPC lease gate and socket drain.`,
  ).join("\n");
  say(`Milestone ${n} complete.\n\n${filler}`);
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
        agentInfo: { name: "turn-bookmarks-journey-agent", version: "1" },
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
