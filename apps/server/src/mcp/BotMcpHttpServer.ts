// /mcp/bots: the Bots a user exposed as MCP tools, for the agent sessions T3 runs.
// The tool names a credential has listed stay bound to the same Bots until it is replaced.
import { botMcpToolCatalog, type UltraBot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import * as BotManagementService from "../bots/BotManagementService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  BOT_MCP_PATH,
  isBotMcpDriverSupported,
  ULTRA_BOTS_MCP_SERVER_NAME,
} from "./botMcpTools.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { sessionMcpHandler, toolResult } from "./SessionMcpHttp.ts";

const MAX_TOOL_DESCRIPTION_CHARS = 1_024;
const MAX_TASK_CHARS = 20_000;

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
    toolName: string,
    args: Record<string, unknown>,
  ) {
    const botId = yield* registry.botToolBinding(scope.thread.providerSessionId, toolName);
    if (botId === undefined || scope.thread.subagent || !(yield* driverSupported(scope))) {
      return undefined;
    }
    const task = typeof args.task === "string" ? args.task.trim() : "";
    const context = args.context;
    if (task.length === 0 || task.length > MAX_TASK_CHARS) {
      return toolResult("`task` must be a non-empty string.", true);
    }
    if (context !== undefined && typeof context !== "string") {
      return toolResult("`context` must be a string.", true);
    }
    const receipt = yield* bots
      .invokeExposed(scope, {
        botId,
        toolName,
        task,
        ...(context === undefined ? {} : { context: context.slice(0, MAX_TASK_CHARS) }),
      })
      .pipe(Effect.result);
    return receipt._tag === "Failure"
      ? toolResult(receipt.failure.message, true)
      : toolResult(receipt.success);
  });

  return sessionMcpHandler({ name: ULTRA_BOTS_MCP_SERVER_NAME, registry, listTools, callTool });
});

export const layerRoute = Layer.unwrap(
  makeHandler.pipe(Effect.map((handler) => HttpRouter.add("*", BOT_MCP_PATH, handler))),
);

export const layer = layerRoute.pipe(Layer.provide(BotManagementService.layer));
