import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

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
    "Manage saved Ultra Bots (never schedule_task). For existing Bots use environmentId+botId from t3_bots_find. Resolve duplicates first. open_settings only for explicit requests to open settings. It exposes no instructions or secrets. Name Bot and environmentLabel. Report requested/unavailable without implying it opened, edited or ran. For create pass name, instructions and clientRequestId. Omit projectId/modelSelection to inherit locally. On linked hosts pass projectId from t3_project_list for that environmentId. To schedule, upsert_trigger on returned botId with its own clientRequestId, triggerTitle and schedule (e.g. {type:'interval',everyMs:3600000} or fixed_time/once/webhook), then inspect. Only run enabled Bots on request. Updates patch supplied fields only. For cloudMode:'any' mirrors check t3_environment_links, projects and orchestrator_capabilities. Reuse botId and trigger taskIds (create:true) with local settings. Never copy secrets. Use request_secret for HMAC.",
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
