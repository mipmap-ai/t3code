// Minimal ACP agent for the thread-move journey.
// - On "REPORT_CWD", replies with the session's cwd so the journey proves which workspace it ran in.
// - On "MOVE_JSON:<json>", calls t3_thread_move, t3_thread_read, and error checks over the real
//   /mcp endpoint using this thread's MCP credential, and replies with a JSON summary.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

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

async function callMcpSequence(target, plan) {
  const init = await mcpPost(target, undefined, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "thread-move-journey-agent", version: "1" },
    },
  });
  await mcpPost(target, init.sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
  const callTool = async (id, name, args) => {
    const response = await mcpPost(target, init.sessionId, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return response.json?.result;
  };
  const listed = await callTool(2, "t3_project_list", {});
  const listedProjects = listed?.structuredContent?.projects ?? [];
  const betaProject = listedProjects.find((project) => project.title === plan.targetProjectTitle);
  if (!betaProject?.id) {
    throw new Error(`Project ${plan.targetProjectTitle} not found in ${JSON.stringify(listed)}`);
  }
  const moved = await callTool(3, "t3_thread_move", {
    threadId: plan.threadId,
    projectId: betaProject.id,
  });
  const noop = await callTool(4, "t3_thread_move", {
    threadId: plan.threadId,
    projectId: betaProject.id,
  });
  const missingThread = await callTool(5, "t3_thread_move", {
    threadId: "thread-missing",
    projectId: betaProject.id,
  });
  const missingProject = await callTool(6, "t3_thread_move", {
    threadId: plan.threadId,
    projectId: "proj-missing",
  });
  const readAfter = await callTool(7, "t3_thread_read", {
    threadId: plan.threadId,
  });
  return {
    betaProjectId: betaProject.id,
    movedOk: moved?.isError === false,
    movedProjectId: moved?.structuredContent?.projectId ?? null,
    movedWorkspaceRoot: moved?.structuredContent?.workspaceRoot ?? null,
    noopOk: noop?.isError === false,
    missingThreadError: missingThread?.isError === true,
    missingProjectError: missingProject?.isError === true,
    readProjectId: readAfter?.structuredContent?.thread?.projectId ?? null,
    readTitle: readAfter?.structuredContent?.thread?.title ?? null,
  };
}

async function callSelfMove(target, plan) {
  const init = await mcpPost(target, undefined, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "thread-move-self-agent", version: "1" },
    },
  });
  await mcpPost(target, init.sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
  const callTool = async (id, name, args) => {
    const response = await mcpPost(target, init.sessionId, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return response.json?.result;
  };
  const listed = await callTool(2, "t3_project_list", {});
  const listedProjects = listed?.structuredContent?.projects ?? [];
  const targetProject = listedProjects.find((project) => project.title === plan.targetProjectTitle);
  if (!targetProject?.id) {
    throw new Error(`Project ${plan.targetProjectTitle} not found in ${JSON.stringify(listed)}`);
  }
  const moved = await callTool(3, "t3_thread_move", {
    projectId: targetProject.id,
  });
  return {
    targetProjectId: targetProject.id,
    movedOk: moved?.isError === false,
    movedProjectId: moved?.structuredContent?.projectId ?? null,
    movedWorkspaceRoot: moved?.structuredContent?.workspaceRoot ?? null,
  };
}

const sessions = new Map();

async function prompt(params) {
  const session = sessions.get(String(params.sessionId));
  if (session === undefined) throw new Error(`Unknown session ${params.sessionId}`);
  const text = (params.prompt ?? []).map((block) => block.text ?? "").join("\n");
  const say = (words) =>
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } },
      },
    });
  const selfMarker = "SELF_MOVE_JSON:";
  const selfIdx = text.indexOf(selfMarker);
  const marker = "MOVE_JSON:";
  const idx = text.indexOf(marker);
  if (selfIdx !== -1) {
    if (session.mcp === undefined) throw new Error("No MCP target on self-move session");
    const plan = JSON.parse(
      text
        .slice(selfIdx + selfMarker.length)
        .split("\n")[0]
        .trim(),
    );
    const report = await callSelfMove(session.mcp, plan);
    say(`SELF_MOVE_REPORT:${JSON.stringify(report)}`);
  } else if (idx !== -1) {
    if (session.mcp === undefined) throw new Error("No MCP target on mover session");
    const plan = JSON.parse(
      text
        .slice(idx + marker.length)
        .split("\n")[0]
        .trim(),
    );
    const report = await callMcpSequence(session.mcp, plan);
    say(`MOVE_REPORT:${JSON.stringify(report)}`);
  } else {
    say(`Working in ${session.cwd}`);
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
        agentInfo: { name: "thread-move-journey-agent", version: "1" },
      };
    case "session/new": {
      const sessionId = NodeCrypto.randomUUID();
      sessions.set(sessionId, {
        cwd: params.cwd ?? "",
        mcp: mcpTarget(params.mcpServers),
      });
      return {
        sessionId,
        models: {
          currentModelId: "default",
          availableModels: [{ modelId: "default", name: "Default" }],
        },
      };
    }
    case "session/load": {
      const sessionId = String(params.sessionId);
      const existing = sessions.get(sessionId);
      sessions.set(sessionId, {
        cwd: params.cwd ?? existing?.cwd ?? "",
        mcp: mcpTarget(params.mcpServers) ?? existing?.mcp,
      });
      return {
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
