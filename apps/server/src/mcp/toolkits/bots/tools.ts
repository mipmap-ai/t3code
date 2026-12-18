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
    "Find or list saved Ultra Bots across this environment and reachable linked hosts by natural-language topic, capability, or name (e.g. 'everything around my home' or 'Joker'). Use only when the user refers to saved Bots or asks for a named Bot's settings; never for ordinary coding or vague non-Bot prompts. Returns concise safe summaries (name, skills, triggers, match reason) with stable environmentId+botId disambiguation (no standing instructions, internal search summaries, or webhook secrets); paused Bots remain searchable. Review possibleMatches (ambiguous semantic near-misses ranked by descending score) and paged otherBots when needed; page large libraries with offset/nextOffset.",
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
    "Inspect, open settings (`action:'open_settings'`), create, edit, pause/enable, delete, run, view history, or manage triggers for a saved Ultra Bot (never use schedule_task for Bots). `open_settings` is non-mutating and requests opening that exact Bot's editor in the active user thread's UI without changing, running, or exposing instructions/secrets: use ONLY when the user explicitly asks to open or go to a specific Bot's settings/editor, after resolving exact `environmentId`+`botId` via `t3_bots_find` (ask to clarify if multiple Bots match, and report the returned navigation status honestly without claiming edits or guaranteed UI changes). To create a scheduled Bot: 1) action:'create' with name, instructions, and a stable clientRequestId (omit projectId/modelSelection to inherit defaults; optional botId for cloudMode:'any' mirrors, create-only); 2) action:'upsert_trigger' on that botId with triggerTitle, schedule (e.g. {type:'interval',everyMs:21600000} for every 6h, or fixed_time/once/webhook), and its own clientRequestId (with explicit taskId: create:true creates only if absent; omit/false updates); 3) action:'inspect' to confirm; do not call action:'run' unless asked. update patches given fields only (preserving skills/cloudMode). set_enabled/delete/run/history/delete_trigger act by environmentId+botId (run requires enabled). To mirror a cloudMode:'any' Bot onto a linked host, check t3_environment_links, projects, and orchestrator_capabilities, then create with the same botId and trigger taskIds using local settings; never replicate secrets (use request_secret for HMAC signing).",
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
