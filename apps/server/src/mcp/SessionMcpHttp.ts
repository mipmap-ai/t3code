// Ultra: a small stateless JSON-RPC handler for the MCP servers T3 gives its own agent sessions.
// Every request carries the session's own bearer; no OAuth client or linked environment gets in.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { MAX_REQUEST_BYTES, readBounded } from "./McpGatewayHttp.ts";
import type * as McpSessionRegistry from "./McpSessionRegistry.ts";

export const SESSION_MCP_PROTOCOL_VERSION = "2025-06-18";

type JsonRpcId = string | number;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const noStore = { "cache-control": "no-store" };
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const rpcError = (id: JsonRpcId | null, code: number, message: string, status = 200) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status, headers: noStore },
  );

const rpcResult = (id: JsonRpcId, result: unknown) =>
  HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, result }, { headers: noStore });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isJsonRpcId = (value: unknown): value is JsonRpcId =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

export const toolResult = (payload: unknown, isError = false) => ({
  content: [
    { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
  ],
  ...(isError ? { isError: true } : { structuredContent: payload }),
});

export interface SessionMcpServer<E, R> {
  readonly name: string;
  readonly registry: McpSessionRegistry.McpSessionRegistry["Service"];
  readonly listTools: (
    scope: McpThreadInvocationScope,
  ) => Effect.Effect<ReadonlyArray<unknown>, E, R>;
  /** Undefined when this session has no such tool. */
  readonly callTool: (
    scope: McpThreadInvocationScope,
    toolName: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<ReturnType<typeof toolResult> | undefined, E, R>;
}

export const sessionMcpHandler = <E, R>(server: SessionMcpServer<E, R>) => {
  const dispatch = Effect.fn("SessionMcpHttp.dispatch")(function* (
    scope: McpThreadInvocationScope,
    message: Record<string, unknown>,
  ) {
    const id = message.id;
    // Notifications and a client's replies need no answer.
    if (typeof message.method !== "string" || id === undefined) {
      return HttpServerResponse.empty({ status: 202 });
    }
    if (!isJsonRpcId(id)) return rpcError(null, INVALID_REQUEST, "Invalid request id.", 400);
    switch (message.method) {
      case "initialize":
        return rpcResult(id, {
          protocolVersion: SESSION_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: server.name, version: "1.0.0" },
        });
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: yield* server.listTools(scope) });
      case "tools/call": {
        const { params } = message;
        if (!isRecord(params) || typeof params.name !== "string") {
          return rpcError(id, INVALID_PARAMS, "tools/call needs a tool name.");
        }
        const result = yield* server.callTool(
          scope,
          params.name,
          isRecord(params.arguments) ? params.arguments : {},
        );
        return result === undefined
          ? rpcError(id, INVALID_PARAMS, `Unknown tool: ${params.name}. List the tools again.`)
          : rpcResult(id, result);
      }
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${message.method}`);
    }
  });

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    if (request.method !== "POST") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });
    }
    // Only a provider session's own credential, as for the gateway.
    const scope = yield* server.registry.resolve(parseBearerToken(request) ?? "");
    if (scope === undefined || scope.thread === undefined) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        {
          status: 401,
          headers: { ...noStore, "www-authenticate": 'Bearer error="invalid_token"' },
        },
      );
    }
    const threadScope: McpThreadInvocationScope = { ...scope, thread: scope.thread };
    if (Number(request.headers["content-length"] ?? "0") > MAX_REQUEST_BYTES) {
      return HttpServerResponse.empty({ status: 413 });
    }
    const body = yield* readBounded(request).pipe(
      Effect.asSome,
      Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
    );
    if (Option.isNone(body)) return HttpServerResponse.empty({ status: 413 });
    const parsed = decodeJson(new TextDecoder().decode(body.value));
    if (Option.isNone(parsed)) return rpcError(null, PARSE_ERROR, "Parse error.", 400);
    const message = parsed.value;
    if (Array.isArray(message)) {
      return rpcError(null, INVALID_REQUEST, "Batch requests are not supported.", 400);
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      return rpcError(null, INVALID_REQUEST, "Invalid request.", 400);
    }
    return yield* dispatch(threadScope, message);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("session-mcp.request-failed", { server: server.name, cause }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 500 })),
      ),
    ),
  );
};
