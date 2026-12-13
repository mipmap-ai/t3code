// Minimal ACP agent for the thread-visibility journey.
// Runs MCP DRIVER_JSON sequences, fails "[fail-turn]" prompts, and completes other turns.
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

async function runDriverSequence(target, plan) {
  const init = await mcpPost(target, undefined, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "thread-visibility-journey-agent", version: "1" },
    },
  });
  await mcpPost(target, init.sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
  let nextId = 2;
  const callTool = async (name, args) => {
    const id = nextId++;
    const response = await mcpPost(target, init.sessionId, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return response.json?.result;
  };

  const listedProjects = (await callTool("t3_project_list", {}))?.structuredContent?.projects ?? [];
  const alphaProject = listedProjects.find((p) => p.title === plan.alphaTitle);
  const betaProject = listedProjects.find((p) => p.title === plan.betaTitle);
  if (!alphaProject?.id || !betaProject?.id) {
    throw new Error(`Expected Alpha and Beta projects, got ${JSON.stringify(listedProjects)}`);
  }

  const hiddenBuildFirst = await callTool("t3_thread_launch", {
    projectId: alphaProject.id,
    title: plan.hiddenBuildTitle,
    hidden: true,
    message: "Hidden build initial prompt",
    clientRequestId: "journey-hidden-build-1",
  });
  const hiddenBuildReplay = await callTool("t3_thread_launch", {
    projectId: alphaProject.id,
    title: plan.hiddenBuildTitle,
    hidden: true,
    message: "Hidden build initial prompt",
    clientRequestId: "journey-hidden-build-1",
  });
  const hiddenFail = await callTool("t3_thread_launch", {
    projectId: alphaProject.id,
    title: plan.hiddenFailTitle,
    hidden: true,
    message: "Hidden failing check [fail-turn]",
  });
  const hiddenBeta = await callTool("t3_thread_launch", {
    projectId: betaProject.id,
    title: plan.hiddenBetaTitle,
    hidden: true,
  });

  const buildId = hiddenBuildFirst?.structuredContent?.threadId ?? null;
  const buildLink = hiddenBuildFirst?.structuredContent?.link ?? null;
  const replayId = hiddenBuildReplay?.structuredContent?.threadId ?? null;
  const failId = hiddenFail?.structuredContent?.threadId ?? null;
  const betaThreadId = hiddenBeta?.structuredContent?.threadId ?? null;

  const waitFirst = await callTool("t3_thread_wait", { threadId: buildId, timeoutMs: 30_000 });
  const waitFail = await callTool("t3_thread_wait", { threadId: failId, timeoutMs: 30_000 });
  const followUpSend = await callTool("t3_thread_send", {
    threadId: buildId,
    message: "Hidden build follow-up prompt",
  });
  const waitFollowUp = await callTool("t3_thread_wait", {
    threadId: buildId,
    runId: followUpSend?.structuredContent?.runId,
    timeoutMs: 30_000,
  });
  const settleHidden = await callTool("t3_thread_organize", {
    threadId: buildId,
    action: "settle",
  });
  const readHidden = await callTool("t3_thread_read", { threadId: buildId });

  const defaultList = await callTool("t3_thread_list", { projectId: alphaProject.id });
  const includedList = await callTool("t3_thread_list", {
    projectId: alphaProject.id,
    includeHidden: true,
  });
  const archiveFail = await callTool("t3_thread_organize", {
    threadId: failId,
    action: "archive",
  });

  const deleteBetaNoForce = await callTool("t3_project_delete", { projectId: betaProject.id });
  const deleteBetaForce = await callTool("t3_project_delete", {
    projectId: betaProject.id,
    force: true,
  });
  const readBetaAfterDelete = await callTool("t3_thread_read", { threadId: betaThreadId });

  return {
    alphaProjectId: alphaProject.id,
    betaProjectId: betaProject.id,
    buildId,
    buildLink,
    replayedSameThread: buildId !== null && buildId === replayId,
    failId,
    waitFirstStatus: waitFirst?.structuredContent?.status ?? null,
    waitFailStatus: waitFail?.structuredContent?.status ?? null,
    followUpOk: followUpSend?.isError === false,
    waitFollowUpStatus: waitFollowUp?.structuredContent?.status ?? null,
    settleOk: settleHidden?.isError === false,
    readHiddenFlag: readHidden?.structuredContent?.thread?.hidden ?? false,
    readTexts: (readHidden?.structuredContent?.items ?? []).map((item) => item.text),
    defaultListIds: (defaultList?.structuredContent?.threads ?? []).map((t) => t.threadId),
    includedListIds: (includedList?.structuredContent?.threads ?? []).map((t) => t.threadId),
    archiveFailOk: archiveFail?.isError === false,
    deleteBetaNoForceFailed: deleteBetaNoForce?.isError === true,
    deleteBetaForceOk: deleteBetaForce?.isError === false,
    betaThreadDeleted: readBetaAfterDelete?.isError === true,
  };
}

const sessions = new Map();
const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        agentInfo: { name: "thread-visibility-agent", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "session/new") {
    const sessionId = NodeCrypto.randomUUID();
    sessions.set(sessionId, { target: mcpTarget(params?.mcpServers) });
    send({ id, result: { sessionId } });
    return;
  }
  if (method === "session/prompt") {
    const session = sessions.get(params?.sessionId);
    const text = (params?.prompt ?? [])
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    try {
      if (text.includes("[fail-turn]")) {
        send({ id, error: { code: -32000, message: "Simulated hidden turn failure" } });
        return;
      }
      let reply = "Turn completed.";
      if (text.includes("Ready baseline")) {
        reply = "Ready baseline complete.";
      } else if (text.includes("Run visible release check")) {
        reply = "Visible release check complete.";
      } else if (text.includes("Hidden build follow-up prompt")) {
        reply = "Hidden build follow-up complete.";
      } else if (text.includes("Hidden build initial prompt")) {
        reply = "Hidden build initial complete.";
      }
      const driverMatch = /DRIVER_JSON:(\{[^\n<]+\})/.exec(text);
      if (driverMatch) {
        if (!session?.target) throw new Error("Missing MCP target for DRIVER_JSON");
        const plan = JSON.parse(driverMatch[1]);
        const report = await runDriverSequence(session.target, plan);
        reply = `VISIBILITY_REPORT:${JSON.stringify(report)}`;
      }
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
    } catch (error) {
      send({
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
