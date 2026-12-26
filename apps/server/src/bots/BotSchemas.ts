import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertSchedule,
  UltraBotMcpTool,
} from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";

export const BOT_FIND_TOOL_NAME = "t3_bots_find" as const;
export const BOT_MANAGE_TOOL_NAME = "t3_bots_manage" as const;

export const BOT_MANAGE_READ_ACTIONS = ["inspect", "history", "open_settings"] as const;
const BOT_MANAGE_WRITE_ACTIONS = [
  "create",
  "update",
  "set_enabled",
  "delete",
  "run",
  "upsert_trigger",
  "delete_trigger",
] as const;

const BotCloudModeSchema = Schema.Literals(["pinned", "any"]);
const BotNotificationPolicySchema = Schema.Literals(["attention", "all", "off"]);

const BotFeaturesSchema = Schema.Struct({
  skills: Schema.Boolean,
  cloud: Schema.Boolean,
});

const BotSchedulingSchema = Schema.Literals(["disabled", "self", "all"]);

const BotTriggerBriefSchema = Schema.Struct({
  taskId: ScheduledTaskId,
  title: Schema.String,
  enabled: Schema.Boolean,
  scheduleType: Schema.Literals(["interval", "fixed_time", "once", "webhook", "event"]),
  scheduleSummary: Schema.String,
  nextRunAt: Schema.NullOr(IsoDateTime),
});

const BotTriggerInspectSchema = Schema.Struct({
  ...BotTriggerBriefSchema.fields,
  prompt: Schema.String,
  schedule: ScheduledTaskSchedule,
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunError: Schema.NullOr(Schema.String),
  runCount: NonNegativeInt,
  hasWebhookSecret: Schema.optional(Schema.Boolean),
  blockedByPolicy: Schema.optional(Schema.String),
});
export type BotTriggerInspectSchema = typeof BotTriggerInspectSchema.Type;

const BotSummarySchema = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  botId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  projectId: ProjectId,
  projectTitle: Schema.NullOr(Schema.String),
  skills: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  cloudMode: Schema.optional(BotCloudModeSchema),
  mcpTool: Schema.optional(UltraBotMcpTool),
  triggerCount: NonNegativeInt,
  triggers: Schema.Array(BotTriggerBriefSchema),
});
export type BotSummarySchema = typeof BotSummarySchema.Type;

const BotFindMatchSchema = Schema.Struct({
  ...BotSummarySchema.fields,
  score: Schema.optional(Schema.Number),
  matchReason: Schema.Literals(["semantic", "lexical", "catalog"]),
});

const BotPossibleMatchSchema = Schema.Struct({
  ...BotSummarySchema.fields,
  score: Schema.Number,
});

const BotSkippedEnvironmentSchema = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  reason: Schema.String,
});
export type BotSkippedEnvironmentSchema = typeof BotSkippedEnvironmentSchema.Type;

export const BotFindInput = Schema.Struct({
  query: Schema.optional(
    Schema.String.check(Schema.isMaxLength(500)).annotate({
      description:
        "Natural-language topic, capability, or Bot name (e.g. 'everything around my home'). Omit to list all Bots.",
    }),
  ),
  environmentId: OrchestratorMcpEnvironmentTarget,
  includeLinked: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true when environmentId is omitted. False searches only this host.",
    }),
  ),
  projectId: Schema.optional(ProjectId),
  includeDisabled: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true so paused Bots remain searchable.",
    }),
  ),
  offset: Schema.optional(NonNegativeInt),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type BotFindInput = typeof BotFindInput.Type;

export const BotFindResult = Schema.Struct({
  source: Schema.Literals(["jev", "partial", "fallback", "catalog"]),
  matches: Schema.Array(BotFindMatchSchema),
  possibleMatches: Schema.optional(Schema.Array(BotPossibleMatchSchema)),
  otherBots: Schema.optional(Schema.Array(BotSummarySchema)),
  totalMatches: NonNegativeInt,
  totalEvaluated: NonNegativeInt,
  nextOffset: Schema.optional(NonNegativeInt),
  truncated: Schema.Boolean,
  skippedEnvironments: Schema.optional(Schema.Array(BotSkippedEnvironmentSchema)),
  note: Schema.optional(Schema.String),
});
export type BotFindResult = typeof BotFindResult.Type;

const BotDetailsSchema = Schema.Struct({
  ...BotSummarySchema.fields,
  instructions: TrimmedNonEmptyString,
  avatarDescription: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  modelSelection: ModelSelection,
  /** Linked hosts that predate Bot fallback models leave this out; `null` means none is set. */
  fallbackModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  threadMode: ScheduledTaskThreadMode,
  autoSettle: Schema.Boolean,
  scheduling: BotSchedulingSchema,
  limitMinutes: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  notifications: Schema.optional(BotNotificationPolicySchema),
  triggers: Schema.Array(BotTriggerInspectSchema),
  // Linked hosts from before readiness checks leave this out.
  readinessWarnings: Schema.optional(
    Schema.Array(Schema.Struct({ code: Schema.String, message: Schema.String })),
  ),
  canManage: Schema.Boolean,
});
export type BotDetailsSchema = typeof BotDetailsSchema.Type;

const BotHistoryRunSchema = Schema.Struct({
  threadId: ThreadId,
  link: Schema.String,
  runId: RunId,
  messageId: MessageId,
  assignment: Schema.String,
  triggerName: Schema.NullOr(Schema.String),
  taskId: Schema.NullOr(ScheduledTaskId),
  requestedAt: IsoDateTime,
  mode: ScheduledTaskThreadMode,
  status: Schema.NullOr(OrchestrationV2RunStatus),
  timedOut: Schema.Boolean,
});

export const BotManageInput = Schema.Struct({
  action: Schema.Literals([...BOT_MANAGE_READ_ACTIONS, ...BOT_MANAGE_WRITE_ACTIONS]),
  environmentId: OrchestratorMcpEnvironmentTarget,
  botId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Target Bot id. Optional on create to provision a stable id (e.g. cloudMode 'any' mirror; create-only, refuses collisions).",
    }),
  ),
  name: Schema.optional(TrimmedNonEmptyString),
  avatarDescription: Schema.optional(
    Schema.String.check(Schema.isMaxLength(512)).annotate({
      description:
        "Appearance for the composer. Available avatars: clockwork heron, fox, bear, robot. Empty string resets.",
    }),
  ),
  instructions: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  projectId: Schema.optional(ProjectId),
  modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  fallbackModelSelection: Schema.optional(
    Schema.NullOr(OrchestratorMcpModelSelection).annotate({
      description: "Runs when modelSelection is out of usage or can't start. null clears it.",
    }),
  ).annotateKey({ advertiseNull: true }),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  threadMode: Schema.optional(ScheduledTaskThreadMode),
  autoSettle: Schema.optional(Schema.Boolean).annotate({
    description:
      "Auto-settle the Bot thread after a clean run. Defaults to true for new_thread and false for one-thread modes.",
  }),
  scheduling: Schema.optional(BotSchedulingSchema),
  limitMinutes: Schema.optional(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  ).annotateKey({ advertiseNull: true }),
  skills: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(64)).annotate({
      description: "Explicit skill names for wake context. [] clears on update.",
    }),
  ),
  cloudMode: Schema.optional(Schema.NullOr(BotCloudModeSchema)).annotateKey({
    advertiseNull: true,
  }),
  notifications: Schema.optional(Schema.NullOr(BotNotificationPolicySchema)).annotateKey({
    advertiseNull: true,
  }),
  mcpTool: Schema.optional(UltraBotMcpTool).annotate({
    description:
      "Offer the Bot to other agents' sessions as an MCP tool. { enabled: false } stops it.",
  }),
  assignment: Schema.optional(
    Schema.String.check(Schema.isMaxLength(20_000)).annotate({
      description: "Optional task assignment for action:'run'.",
    }),
  ),
  offset: Schema.optional(NonNegativeInt),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  clientRequestId: Schema.optional(TrimmedNonEmptyString),
  taskId: Schema.optional(
    ScheduledTaskId.annotate({
      description:
        "Trigger id for upsert_trigger/delete_trigger. With create:true on upsert_trigger, provisions that stable id (create-only, refuses collisions).",
    }),
  ),
  create: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "For upsert_trigger with explicit taskId: true creates only if absent (never overwrites); false/omit updates an existing trigger on this Bot.",
    }),
  ),
  triggerTitle: Schema.optional(TrimmedNonEmptyString),
  triggerPrompt: Schema.optional(Schema.String),
  schedule: Schema.optional(ScheduledTaskUpsertSchedule),
});
export type BotManageInput = typeof BotManageInput.Type;

const BotSettingsNavigationOutcomeSchema = Schema.Struct({
  status: Schema.Literals(["requested", "no_active_client", "target_validated"]),
  botName: TrimmedNonEmptyString,
  deliveredClients: NonNegativeInt,
  message: Schema.String,
});

export const BotManageResult = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  botId: Schema.optional(TrimmedNonEmptyString),
  bot: Schema.optional(BotDetailsSchema),
  features: Schema.optional(BotFeaturesSchema),
  trigger: Schema.optional(BotTriggerInspectSchema),
  webhookUrl: Schema.optional(Schema.NullOr(Schema.String)),
  taskId: Schema.optional(ScheduledTaskId),
  deleted: Schema.optional(Schema.Boolean),
  threadId: Schema.optional(ThreadId),
  link: Schema.optional(Schema.String),
  runs: Schema.optional(Schema.Array(BotHistoryRunSchema)),
  offset: Schema.optional(NonNegativeInt),
  hasMore: Schema.optional(Schema.Boolean),
  navigation: Schema.optional(BotSettingsNavigationOutcomeSchema),
});
export type BotManageResult = typeof BotManageResult.Type;
