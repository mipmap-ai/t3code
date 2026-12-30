// /mcp/forwarded: lets the review Bot send the one message its current run was started for.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { sessionMcpHandler, toolResult } from "../mcp/SessionMcpHttp.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  FORWARDED_SEND_MCP_PATH,
  FORWARDED_SEND_MCP_SERVER_NAME,
  FORWARDED_SEND_TOOL,
} from "./forwardedSendMcpTools.ts";
import { ForwardedSends } from "./ForwardedSends.ts";
import { forwardedSendIdOfMessage, ForwardedSendStore } from "./ForwardedSendStore.ts";

const tool = {
  name: FORWARDED_SEND_TOOL,
  title: "Send to thread",
  description: "Send a message to a thread.",
  inputSchema: {
    type: "object",
    properties: {
      threadId: { type: "string", description: "The thread to send to." },
      message: { type: "string", minLength: 1, description: "The exact message." },
    },
    required: ["threadId", "message"],
    additionalProperties: false,
  },
} as const;

const makeHandler = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* ForwardedSendStore;
  const forwardedSends = yield* ForwardedSends;

  const isReviewBot = (scope: McpThreadInvocationScope) =>
    Effect.map(
      store.hidden,
      ({ botId, threadIds }) =>
        botId !== undefined &&
        scope.thread.subagent !== true &&
        threadIds.has(scope.thread.threadId),
    );

  /** The request the calling session's current run reviews. Undefined for every other session. */
  const reviewedRequest = Effect.fn("ForwardedSendMcpHttpServer.reviewedRequest")(function* (
    scope: McpThreadInvocationScope,
  ) {
    const { threadId } = scope.thread;
    if (!(yield* isReviewBot(scope))) return undefined;
    // The forwarding exception is only for the Bot in Auto mode.
    if ((yield* projections.getThread(threadId)).runtimeMode !== "auto") return undefined;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const running = runs.filter((run) => run.status === "running");
    return running.length === 1 && running[0] !== undefined
      ? forwardedSendIdOfMessage(running[0].userMessageId)
      : undefined;
  });

  return sessionMcpHandler({
    name: FORWARDED_SEND_MCP_SERVER_NAME,
    registry,
    listTools: (scope) => Effect.map(isReviewBot(scope), (reviews) => (reviews ? [tool] : [])),
    callTool: Effect.fn("ForwardedSendMcpHttpServer.callTool")(function* (scope, name, args) {
      if (name !== FORWARDED_SEND_TOOL) return undefined;
      const requestId = yield* reviewedRequest(scope);
      if (requestId === undefined) {
        return toolResult("No forwarded message is being reviewed in this turn.", true);
      }
      if (typeof args.threadId !== "string" || typeof args.message !== "string") {
        return toolResult("`threadId` and `message` must be strings.", true);
      }
      const delivery = yield* forwardedSends.sendReviewed({
        requestId,
        threadId: args.threadId,
        message: args.message,
      });
      return delivery.outcome === "sent"
        ? toolResult({ status: "sent" })
        : toolResult(delivery.message, true);
    }),
  });
});

export const layer = Layer.unwrap(
  makeHandler.pipe(Effect.map((handler) => HttpRouter.add("*", FORWARDED_SEND_MCP_PATH, handler))),
);
