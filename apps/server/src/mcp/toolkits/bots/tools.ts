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
    "Find or list saved Ultra Bots across this and linked hosts by topic, capability, or name. Use for saved Bot/assistant or named settings requests (even without 'Bot'); never ordinary coding, vague entertainment, or unrelated prompts. Returns safe summaries (name, host label, skills, triggers, environmentId+botId; no instructions/secrets); disambiguate duplicate names by host first. Check possibleMatches (semantic near-misses) and otherBots; page via offset/nextOffset when truncated.",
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
    "Inspect, open_settings, create, update, set_enabled, delete, run, history, or triggers for saved Ultra Bots (never schedule_task). open_settings (non-mutating; no edits/runs or exposed instructions/secrets): call ONLY when explicitly asked to open/go to a Bot's settings/editor with exact environmentId+botId from t3_bots_find (disambiguate duplicates first); name both Bot and host (environmentLabel), reporting requested vs unavailable truthfully without implying guaranteed opening, edits, or runs. Scheduled Bot: 1) create (name, instructions, clientRequestId; omit projectId/modelSelection to inherit the local thread. On linked hosts pass projectId from t3_project_list with the same environmentId); 2) upsert_trigger on that botId (triggerTitle, schedule e.g. {type:'interval',everyMs:3600000} or fixed_time/once/webhook, own clientRequestId); 3) inspect to confirm; no unasked run. update patches given fields only (preserves skills/cloudMode); actions target environmentId+botId (run requires enabled). Mirror cloudMode:'any' to linked host: check t3_environment_links, projects, orchestrator_capabilities; create with same botId and trigger taskIds (create:true) + local settings; never copy secrets (use request_secret for HMAC).",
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
