import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { SEND_TO_USER_MAX_LENGTH, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as SqlClient from "effect/sql/SqlClient";

import { BotReportedReason } from "../../../bots/BotTelemetry.ts";
import { BotNotifyInput, UltraPush } from "../../../relay/UltraPush.ts";
import { WatchInput } from "../../../relay/VerifiedOutcome.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Claude 5.1+ returns text written before a tool call only as a short summary; tool input arrives intact.
// It affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const SendToUserTool = Tool.make(SEND_TO_USER_TOOL_NAME, {
  description:
    "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send a message to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; Anthropic says to declare this from the first request.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const WatchOutcomeTool = Tool.make("watch_outcome", {
  description:
    "Arm a user-requested phone alert for this turn before running a verifier. Give its exact command, check name and full lowercase commit SHA. The verifier must print ULTRA_OUTCOME <tested SHA> passed|failed <observation> last and exit 0|1 respectively. Never invent evidence or substitute HEAD for a device build. Missing or stale proof reports blocked at turn end. Include proof in the reply. Null cancels.",
  parameters: Schema.Struct({ watch: Schema.NullOr(WatchInput) }),
  success: Schema.Struct({ watching: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UltraPush,
  ],
})
  .annotate(Tool.Title, "Watch a verified outcome")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotNotifyTool = Tool.make("t3_bots_notify", {
  description:
    "Send an immediate mobile push alert from this running Bot thread when something needs the user's attention (for example a new release, a failure, or a decision). Respects the Bot's notification setting and paired device preferences. Keep message concise and free of secrets or tokens.",
  parameters: BotNotifyInput,
  success: Schema.Struct({
    delivered: Schema.Boolean,
    errorCode: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UltraPush,
  ],
})
  .annotate(Tool.Title, "Send a Bot alert notification")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// Read-only: it records one enum about the caller's own run, so plan mode may use it unprompted.
const BotReportOutcomeTool = Tool.make("t3_bots_report_outcome", {
  description:
    "In a Bot thread, record what this run came to. Pick what happened, not what you hoped: work_completed (you made the change, or produced what was asked), nothing_to_do (you checked and nothing needed doing), already_handled (someone else or an earlier run did it), needs_decision or needs_access (you stopped for the user), handed_off (another agent, thread or person now owns it), blocked (something you depend on was unavailable), attempt_failed (you tried and it did not work, or fell short of the target), still_working (background work is unfinished; report again when it ends). The user does not see this.",
  parameters: Schema.Struct({ reason: BotReportedReason }),
  success: Schema.Struct({ recorded: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SqlClient.SqlClient,
  ],
})
  .annotate(Tool.Title, "Report a Bot run's outcome")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const MessageToolkit = Toolkit.make(
  SendToUserTool,
  WatchOutcomeTool,
  BotNotifyTool,
  BotReportOutcomeTool,
);
