import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as BotManagementService from "../../../bots/BotManagementService.ts";
import {
  BOT_FIND_TOOL_NAME,
  BOT_MANAGE_TOOL_NAME,
  BotFindInput,
  BotFindResult,
  BotManageInput,
  BotManageResult,
} from "../../../bots/BotSchemas.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  BotManagementService.BotManagementService,
];

const BotFindTool = Tool.make(BOT_FIND_TOOL_NAME, {
  description:
    "Find or list saved Ultra Bots across this environment and reachable linked hosts by natural-language topic, capability, or name (e.g. 'everything around my home'). Returns concise safe summaries with stable environmentId+botId disambiguation (no standing instructions or webhook secrets); paused Bots remain searchable. Also returns possibleMatches (ambiguous semantic near-misses ranked by descending score) and paged otherBots when needed; assess them and page large libraries with offset/nextOffset.",
  parameters: BotFindInput,
  success: BotFindResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Find Ultra Bots")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const BotManageTool = Tool.make(BOT_MANAGE_TOOL_NAME, {
  description:
    "Inspect, create, edit, pause/enable, delete, run, view history, or manage triggers for a saved Ultra Bot by environmentId and botId. inspect/history: read one Bot. create: new Bot (optional stable botId for cloudMode:'any' mirrors; create-only, refuses collisions). update: patch given fields only, preserving others (including skills/cloudMode). set_enabled/delete/run: act on a Bot (run requires enabled). upsert_trigger: add or edit a trigger (with explicit taskId: create:true creates only if absent; omit/false updates an existing trigger on this Bot). delete_trigger: remove one trigger. To mirror a cloudMode:'any' Bot onto a linked host, check t3_environment_links, that host's projects and orchestrator_capabilities, then create with the same botId and trigger taskIds using local settings; never replicate secrets (use request_secret for HMAC signing).",
  parameters: BotManageInput,
  success: BotManageResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Manage Ultra Bots")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const BotsToolkit = Toolkit.make(BotFindTool, BotManageTool);
