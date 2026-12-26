// /mcp/bots: the Bots a user exposed as MCP tools, for the agent sessions T3 runs.
// A small stateless JSON-RPC handler: every request carries the session's own bearer, and the
// tool names a credential has listed stay bound to the same Bots until the credential is replaced.
import { botMcpToolCatalog, type UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as BotManagementService from "../bots/BotManagementService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  BOT_MCP_PATH,
  isBotMcpDriverSupported,
  ULTRA_BOTS_MCP_SERVER_NAME,
} from "./botMcpTools.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { MAX_REQUEST_BYTES, readBounded } from "./McpGatewayHttp.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export const BOT_MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_TOOL_DESCRIPTION_CHARS = 1_024;
const MAX_TASK_CHARS = 20_000;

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

const inputSchema = {
  type: "object",
  properties: {
    task: { type: "string", minLength: 1, description: "What the Bot should do." },
    context: { type: "string", description: "Background the Bot needs, if any." },
  },
  required: ["task"],
  additionalProperties: false,
} as const;

const toolDescription = (bot: UltraBot) => {
  const own = bot.mcpTool?.description?.trim() || bot.description.trim();
  const purpose = own || `Runs the "${bot.name}" Bot.`;
  return `${purpose} Starts the Bot in its own thread and returns at once; its final answer arrives later as a new message in this thread.`.slice(
    0,
    MAX_TOOL_DESCRIPTION_CHARS,
  );
};

const toolResult = (payload: unknown, isError = false) => ({
  content: [
    { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
  ],
  ...(isError ? { isError: true } : { structuredContent: payload }),
});

const makeHandler = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const bots = yield* BotManagementService.BotManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;

  const driverSupported = Effect.fn("BotMcpHttpServer.driverSupported")(
    function* (scope: McpThreadInvocationScope) {
      const adapter = yield* adapters.get(scope.thread.providerInstanceId);
      return isBotMcpDriverSupported(adapter.driver);
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  /** The tools this credential may call: newly seen names are bound, rebound names are left out. */
  const listTools = Effect.fn("BotMcpHttpServer.listTools")(function* (
    scope: McpThreadInvocationScope,
  ) {
    if (scope.thread.subagent || !(yield* driverSupported(scope))) return [];
    const listed = yield* scheduledTasks.list().pipe(Effect.orElseSucceed(() => ({ bots: [] })));
    const catalog = botMcpToolCatalog(listed.bots ?? []);
    const bindings = yield* registry.bindBotTools(
      scope.thread.providerSessionId,
      catalog.map(({ toolName, bot }) => ({ toolName, botId: bot.id })),
    );
    return catalog
      .filter(({ toolName, bot }) => bindings.get(toolName) === bot.id)
      .map(({ toolName, bot }) => ({
        name: toolName,
        title: bot.name,
        description: toolDescription(bot),
        inputSchema,
      }));
  });

  const callTool = Effect.fn("BotMcpHttpServer.callTool")(function* (
    scope: McpThreadInvocationScope,
    id: JsonRpcId,
    params: unknown,
  ) {
    if (!isRecord(params) || typeof params.name !== "string") {
      return rpcError(id, INVALID_PARAMS, "tools/call needs a tool name.");
    }
    const toolName = params.name;
    const botId = yield* registry.botToolBinding(scope.thread.providerSessionId, toolName);
    if (botId === undefined || scope.thread.subagent || !(yield* driverSupported(scope))) {
      return rpcError(id, INVALID_PARAMS, `Unknown tool: ${toolName}. List the tools again.`);
    }
    const args = isRecord(params.arguments) ? params.arguments : {};
    const task = typeof args.task === "string" ? args.task.trim() : "";
    const context = args.context;
    if (task.length === 0 || task.length > MAX_TASK_CHARS) {
      return rpcResult(id, toolResult("`task` must be a non-empty string.", true));
    }
    if (context !== undefined && typeof context !== "string") {
      return rpcResult(id, toolResult("`context` must be a string.", true));
    }
    const receipt = yield* bots
      .invokeExposed(scope, {
        botId,
        toolName,
        task,
        ...(context === undefined ? {} : { context: context.slice(0, MAX_TASK_CHARS) }),
      })
      .pipe(Effect.result);
    if (receipt._tag === "Failure") {
      return rpcResult(id, toolResult(receipt.failure.message, true));
    }
    return rpcResult(id, toolResult(receipt.success));
  });

  const dispatch = Effect.fn("BotMcpHttpServer.dispatch")(function* (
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
          protocolVersion: BOT_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: ULTRA_BOTS_MCP_SERVER_NAME, version: "1.0.0" },
        });
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: yield* listTools(scope) });
      case "tools/call":
        return yield* callTool(scope, id, message.params);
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
    const scope = yield* registry.resolve(parseBearerToken(request) ?? "");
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
      Effect.logWarning("bot-mcp.request-failed", { cause }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 500 })),
      ),
    ),
  );
});

export const layerRoute = Layer.unwrap(
  makeHandler.pipe(Effect.map((handler) => HttpRouter.add("*", BOT_MCP_PATH, handler))),
);

export const layer = layerRoute.pipe(Layer.provide(BotManagementService.layer));
