import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  MessageId,
  RunId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2RunStatus,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadReference,
} from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const TimeOfDay = TrimmedNonEmptyString.check(
  Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/),
).annotate({ description: "Local time as HH:MM, such as 09:30." });

export const MIN_SCHEDULED_TASK_INTERVAL_MS = 60_000;

const ScheduledTaskIntervalMs = Schema.Int.check(Schema.isGreaterThan(0));

const ScheduledTaskIntervalSchedule = Schema.Struct({
  type: Schema.Literal("interval"),
  everyMs: ScheduledTaskIntervalMs,
});

const ScheduledTaskFixedTimeSchedule = Schema.Struct({
  type: Schema.Literal("fixed_time"),
  timeOfDay: TimeOfDay,
  weekdays: Schema.optional(
    Schema.Array(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })).annotate({
        description: "0 is Sunday.",
      }),
    ).annotate({
      description: "Default: every day.",
    }),
  ),
});

const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const YEAR_0000 = Date.parse("0000-01-01T00:00:00Z");
const YEAR_10000 = Date.parse("+010000-01-01T00:00:00Z");

/** Date.parse rolls impossible days like Feb 30 into the next month, so check the day too. */
function isIsoWithOffset(value: string): boolean {
  const match = ISO_WITH_OFFSET.exec(value);
  // The server stores UTC, which must stay a four-digit year to decode again.
  const time = Date.parse(value);
  if (!match || !(time >= YEAR_0000 && time < YEAR_10000)) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

// Checked by filter, not pattern, to keep the MCP tool schema small.
const ScheduledTaskOnceSchedule = Schema.Struct({
  type: Schema.Literal("once"),
  runAt: TrimmedNonEmptyString.check(
    Schema.makeFilter(
      (value) => isIsoWithOffset(value) || "Expected an ISO date and time with an offset.",
    ),
  ),
});

const ScheduledTaskWebhookSignatureFields = {
  header: TrimmedNonEmptyString.annotate({
    description: "Header with the signature, such as x-hub-signature-256.",
  }),
  encoding: Schema.Literals(["hex", "base64"]),
  prefix: Schema.String.annotate({
    description: "Text before the digest, e.g. 'sha256='. Empty for none.",
  }),
};

export const ScheduledTaskWebhookSignature = Schema.Struct(
  ScheduledTaskWebhookSignatureFields,
).annotate({ description: "HMAC-SHA256 check on the raw body." });
export type ScheduledTaskWebhookSignature = typeof ScheduledTaskWebhookSignature.Type;

/** Matches how long the relay holds a request for an offline environment. */
export const MAX_WEBHOOK_DELIVERY_AGE_MINUTES = 24 * 60;

const WebhookMaxDeliveryAgeMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }),
).annotate({
  description: "Skip requests held offline longer than this. Omit to run all.",
});

export function isWebhookDedupeTemplate(template: string): boolean {
  const placeholders = /\{\{([^{}]*)\}\}/g;
  const matches = [...template.matchAll(placeholders)];
  const remainder = template.replace(placeholders, "");
  return (
    matches.length > 0 &&
    matches.every(([, expression]) =>
      /^(?:(?:body|headers|query)(?:\.\s*[^.\s][^.]*)*|request)$/.test(expression!.trim()),
    ) &&
    !remainder.includes("{{") &&
    !remainder.includes("}}")
  );
}

const WebhookDedupeTemplate = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      isWebhookDedupeTemplate(value) ||
      "Expected at least one request placeholder ({{body.<path>}}, {{headers.<name>}}, {{query.<name>}} or {{request}}), such as {{body.id}}.",
  ),
);

const ScheduledTaskWebhookDedupe = Schema.Struct({
  replayKey: Schema.optional(WebhookDedupeTemplate),
  coalesceKey: Schema.optional(WebhookDedupeTemplate),
  coalesceWindowSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
  ),
}).annotate({
  description: "Key templates such as {{body.id}}. Window in seconds, default 120.",
});

export const MAX_WEBHOOK_FILTERS = 16;

/** Accept legacy empty or trailing dot segments so existing saved tasks stay readable. */
const LegacyWebhookFilterPath = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(body|headers|query)(\.|$)/),
);

const WebhookFilterPath = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(body|headers|query)(\.\s*[^.\s][^.]*)*$/),
);

/**
 * Forms edit an `in` list as comma-separated text, so a value that has no
 * comma and no surrounding whitespace survives that round trip unchanged.
 */
const WebhookFilterListValue = Schema.String.check(
  Schema.isPattern(/^[^,\s](?:[^,]*[^,\s])?$/),
).annotate({ description: "Non-empty, without commas or surrounding whitespace." });

const makeScheduledTaskWebhookFilter = (path: typeof WebhookFilterPath) =>
  Schema.Union([
    Schema.Struct({
      path,
      op: Schema.Literals(["equals", "notEquals", "startsWith"]),
      value: Schema.String,
    }),
    Schema.Struct({
      path,
      op: Schema.Literal("in"),
      value: Schema.Array(WebhookFilterListValue).check(Schema.isMinLength(1)),
    }),
    Schema.Struct({ path, op: Schema.Literal("exists") }),
  ]).annotate({
    description:
      "Path: `headers.x-event` or `body.action`. String compare. Objects pass only 'exists'. A `[]` segment matches any array item. `notEquals` passes only if no item equals.",
  });

export const ScheduledTaskWebhookFilter = makeScheduledTaskWebhookFilter(LegacyWebhookFilterPath);
export type ScheduledTaskWebhookFilter = typeof ScheduledTaskWebhookFilter.Type;
export type ScheduledTaskWebhookFilterOp = ScheduledTaskWebhookFilter["op"];

export const ScheduledTaskUpsertWebhookFilter = makeScheduledTaskWebhookFilter(WebhookFilterPath);

const makeScheduledTaskWebhookFilters = (filter: typeof ScheduledTaskWebhookFilter) =>
  Schema.Array(filter).check(Schema.isMaxLength(MAX_WEBHOOK_FILTERS)).annotate({
    description: "All must match. Max 16. Omitted: keep stored. [] clears.",
  });

const ScheduledTaskWebhookFilters = makeScheduledTaskWebhookFilters(ScheduledTaskWebhookFilter);
const ScheduledTaskUpsertWebhookFilters = makeScheduledTaskWebhookFilters(
  ScheduledTaskUpsertWebhookFilter,
);

const ScheduledTaskWebhookSchedule = Schema.Struct({
  type: Schema.Literal("webhook"),
  signature: Schema.NullOr(ScheduledTaskWebhookSignature),
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
  dedupe: Schema.optional(ScheduledTaskWebhookDedupe),
  filters: Schema.optional(ScheduledTaskWebhookFilters),
}).annotate({
  description: "Run on each webhook request.",
});

const ScheduledTaskUpsertWebhookSchedule = Schema.Struct({
  type: Schema.Literal("webhook"),
  signature: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        ...ScheduledTaskWebhookSignatureFields,
        secret: Schema.optional(TrimmedNonEmptyString).annotate({
          description: "Default: stored secret.",
        }),
        secretRef: Schema.optional(SecretRef).annotate({
          description: "From `request_secret`. Instead of `secret`. Spent by this save.",
        }),
      }),
    ),
  ).annotate({
    description: "Omit for URL token only.",
  }),
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
  dedupe: Schema.optional(ScheduledTaskWebhookDedupe),
  filters: Schema.optional(ScheduledTaskUpsertWebhookFilters),
}).annotate({
  description:
    "Run per webhook request. Prompt can use {{body.path}}, {{headers.name}}, {{query.name}}, {{body}}, {{request}}.",
});

export const ULTRA_BOT_EVENT_TYPES = ["host.disk.low", "git.remote_ref.updated"] as const;
export const UltraBotEventType = Schema.Literals(ULTRA_BOT_EVENT_TYPES);
export type UltraBotEventType = typeof UltraBotEventType.Type;

export const DEFAULT_EVENT_COOLDOWN_SECONDS = 30 * 60;
export const MIN_EVENT_COOLDOWN_SECONDS = 60;
export const MAX_EVENT_COOLDOWN_SECONDS = 24 * 60 * 60;

const MIN_EVENT_DELAY_SECONDS = 0;
export const MAX_EVENT_DELAY_SECONDS = 24 * 60 * 60;

const EventCooldownSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_EVENT_COOLDOWN_SECONDS, maximum: MAX_EVENT_COOLDOWN_SECONDS }),
).annotate({
  description: "Minimum seconds between runs for this event trigger. Default: 1800 (30 min).",
});

const EventDelaySeconds = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_EVENT_DELAY_SECONDS, maximum: MAX_EVENT_DELAY_SECONDS }),
).annotate({
  description:
    "Seconds to wait after the event fires before running the Bot. Default: 0 (immediate).",
});

export const ScheduledTaskEventSchedule = Schema.Struct({
  type: Schema.Literal("event"),
  event: UltraBotEventType,
  ref: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Optional git ref for git.remote_ref.updated, such as refs/heads/ultra.",
  }),
  cooldownSeconds: Schema.optional(EventCooldownSeconds),
  delaySeconds: Schema.optional(EventDelaySeconds),
}).annotate({
  description:
    "Run when a native Ultra event fires (such as host.disk.low or git.remote_ref.updated), optionally after a delay.",
});
export type ScheduledTaskEventSchedule = typeof ScheduledTaskEventSchedule.Type;

/** Accept legacy sub-minute schedules so users can still manage them. */
export const ScheduledTaskSchedule = Schema.Union([
  ScheduledTaskIntervalSchedule,
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskWebhookSchedule,
  ScheduledTaskEventSchedule,
]);
export type ScheduledTaskSchedule = typeof ScheduledTaskSchedule.Type;

export const ScheduledTaskUpsertSchedule = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("interval"),
    everyMs: ScheduledTaskIntervalMs.check(
      Schema.isGreaterThanOrEqualTo(MIN_SCHEDULED_TASK_INTERVAL_MS),
    ).annotate({
      description: "Min 60000.",
    }),
  }),
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskUpsertWebhookSchedule,
  ScheduledTaskEventSchedule,
]);
export type ScheduledTaskUpsertSchedule = typeof ScheduledTaskUpsertSchedule.Type;

export const ScheduledTaskRunStatus = Schema.Literals(["never", "running", "succeeded", "failed"]);
export type ScheduledTaskRunStatus = typeof ScheduledTaskRunStatus.Type;

export const ScheduledTaskSendMode = Schema.Literals(["queue", "auto"]);
export type ScheduledTaskSendMode = typeof ScheduledTaskSendMode.Type;

/** Where runs start: on this machine, or on whichever linked or own machine has the most room. */
export const ScheduledTaskRunsOn = Schema.Literals(["here", "auto"]);
export type ScheduledTaskRunsOn = typeof ScheduledTaskRunsOn.Type;

export const ScheduledTaskRunElsewhere = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** The run's thread on that machine. Null until the machine confirms that it started one. */
  threadId: Schema.NullOr(ThreadId),
});
export type ScheduledTaskRunElsewhere = typeof ScheduledTaskRunElsewhere.Type;

export const ScheduledTaskWebhookEndpoint = Schema.Struct({
  path: TrimmedNonEmptyString,
  url: Schema.NullOr(TrimmedNonEmptyString),
  hasSecret: Schema.Boolean,
});
export type ScheduledTaskWebhookEndpoint = typeof ScheduledTaskWebhookEndpoint.Type;

/**
 * Where runs go. One-thread modes launch their thread on the first run and keep it; `fresh_session`
 * starts each later run in a new provider session there.
 */
export const ScheduledTaskThreadMode = Schema.Literals(["new_thread", "continue", "fresh_session"]);
export type ScheduledTaskThreadMode = typeof ScheduledTaskThreadMode.Type;

/** Servers before thread modes omit it; their bound tasks continue the conversation. */
export function scheduledTaskThreadMode(
  task: Pick<ScheduledTask, "threadId" | "threadMode">,
): ScheduledTaskThreadMode {
  return task.threadMode ?? (task.threadId === null ? "new_thread" : "continue");
}

/**
 * What keeps a task's runs on this machine. Undefined when `runsOn: "auto"` can move them: each
 * run then starts a thread in a new worktree, from a branch that other machines can fetch.
 */
export function scheduledTaskStaysHere(task: {
  readonly botId?: string | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly threadMode?: ScheduledTaskThreadMode | undefined;
  readonly gateScript?: string | null | undefined;
  readonly workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
}): "bot" | "thread" | "gate-script" | "workspace" | undefined {
  if (task.botId !== undefined) return "bot";
  const { threadId = null, threadMode, workspaceStrategy } = task;
  if (scheduledTaskThreadMode({ threadId, threadMode }) !== "new_thread") return "thread";
  if (task.gateScript != null) return "gate-script";
  return workspaceStrategy.type === "worktree" &&
    workspaceStrategy.startFromOrigin === true &&
    workspaceStrategy.repositories === undefined
    ? undefined
    : "workspace";
}

const UltraBotSkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.makeFilter(
    (value) =>
      !/[\p{Cc}\p{Cs}]/u.test(value) || "Expected a skill name without control characters.",
  ),
);

export const UltraBotSkills = Schema.Array(UltraBotSkillName).check(Schema.isMaxLength(64));

export const UltraBotCloudMode = Schema.Literals(["pinned", "any"]);
export type UltraBotCloudMode = typeof UltraBotCloudMode.Type;

export const UltraBotNotificationPolicy = Schema.Literals(["attention", "all", "off"]);
export type UltraBotNotificationPolicy = typeof UltraBotNotificationPolicy.Type;

/** Leaves room for the longest client prefix (`mcp__ultra-bots__`) and a collision suffix in 64. */
export const BOT_MCP_TOOL_NAME_MAX_CHARS = 36;
const BOT_MCP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,36}$/;

export const UltraBotMcpTool = Schema.Struct({
  enabled: Schema.Boolean,
  name: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isPattern(BOT_MCP_TOOL_NAME_PATTERN)).annotate({
      description: "Letters, digits, '_' or '-', up to 36 characters.",
    }),
  ),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
});
export type UltraBotMcpTool = typeof UltraBotMcpTool.Type;

/** A tool name every MCP client accepts, derived from what the user typed or the Bot's name. */
export function normalizeBotMcpToolName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^[_-]+/, "")
    .slice(0, BOT_MCP_TOOL_NAME_MAX_CHARS)
    .replace(/[_-]+$/, "");
  return cleaned || "bot";
}

const shortBotIdHash = (id: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

export interface BotMcpToolEntry<B extends UltraBot = UltraBot> {
  readonly toolName: string;
  readonly bot: B;
}

/**
 * Tools for enabled Bots exposed over MCP, ordered by Bot id. The first Bot keeps a contested
 * name; later ones get a short suffix from their id, so names stay stable as Bots are added.
 */
export function botMcpToolCatalog<B extends UltraBot>(
  bots: ReadonlyArray<B>,
): ReadonlyArray<BotMcpToolEntry<B>> {
  const taken = new Set<string>();
  const entries: Array<BotMcpToolEntry<B>> = [];
  for (const bot of [...bots].sort((left, right) => (left.id < right.id ? -1 : 1))) {
    if (!bot.enabled || bot.mcpTool?.enabled !== true) continue;
    const base = normalizeBotMcpToolName(bot.mcpTool.name ?? bot.name);
    let toolName = base;
    for (let attempt = 0; taken.has(toolName.toLowerCase()); attempt += 1) {
      toolName = `${base}_${shortBotIdHash(attempt === 0 ? bot.id : `${bot.id}:${attempt}`)}`;
    }
    taken.add(toolName.toLowerCase());
    entries.push({ toolName, bot });
  }
  return entries;
}

export const BOT_AVATAR_CLIPS = ["idle", "work", "found", "reply", "queue"] as const;
export type BotAvatarClip = (typeof BOT_AVATAR_CLIPS)[number];
export const BOT_AVATAR_OPTION_COUNT = 4;
const BotAvatarAssetId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const BotAvatarDescription = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const BotAvatarOption = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: BOT_AVATAR_OPTION_COUNT }),
);
export const UltraBotAvatarClips = Schema.Struct({
  idle: Schema.optional(BotAvatarAssetId),
  work: Schema.optional(BotAvatarAssetId),
  found: Schema.optional(BotAvatarAssetId),
  reply: Schema.optional(BotAvatarAssetId),
  queue: Schema.optional(BotAvatarAssetId),
});
export type UltraBotAvatarClips = typeof UltraBotAvatarClips.Type;

/** A generated character: WebP attachments stored on the Bot's host. Clips are transparent. */
export const UltraBotAvatar = Schema.Struct({
  description: BotAvatarDescription,
  background: Schema.optional(BotAvatarAssetId),
  still: BotAvatarAssetId,
  clips: UltraBotAvatarClips,
});
export type UltraBotAvatar = typeof UltraBotAvatar.Type;

/** Another host's Bot that received a copy of an avatar, and the still it saved there. */
export const UltraBotAvatarCopy = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  environment: Schema.String.check(Schema.isMaxLength(256)),
  botId: TrimmedNonEmptyString,
  /** Missing when that host was too old to report it, so the copy cannot be undone from here. */
  still: Schema.optional(BotAvatarAssetId),
});
export type UltraBotAvatarCopy = typeof UltraBotAvatarCopy.Type;
const BotAvatarCopies = Schema.Array(UltraBotAvatarCopy).check(Schema.isMaxLength(32));
const BotAvatarUndoResults = Schema.Array(
  Schema.Struct({
    environmentId: TrimmedNonEmptyString,
    botId: TrimmedNonEmptyString,
    outcome: Schema.Literals(["restored", "changed", "unreachable"]),
  }),
).check(Schema.isMaxLength(32));

/** Four stills waiting for the user to choose one, shown in the thread that asked for them. */
export const UltraBotAvatarDraft = Schema.Struct({
  description: BotAvatarDescription,
  background: Schema.optional(BotAvatarAssetId),
  prepared: Schema.optional(
    Schema.Struct({
      option: BotAvatarOption,
      avatar: UltraBotAvatar,
      /** Hosts already holding this render, so a retry sends it only to the rest. */
      copies: Schema.optional(BotAvatarCopies),
      /** Already saved as this host's avatar while other hosts are still outstanding. */
      applied: Schema.optional(Schema.Boolean),
    }),
  ),
  /** A host render in progress, or how it ended when it failed. Survives clients leaving. */
  animation: Schema.optional(
    Schema.Struct({
      option: BotAvatarOption,
      startedAt: Schema.optional(Schema.Number),
      stage: Schema.optional(Schema.Literals(["rendering", "saving"])),
      error: Schema.optional(Schema.String.check(Schema.isMaxLength(600))),
    }),
  ),
  options: Schema.Array(BotAvatarAssetId).check(
    Schema.isMinLength(BOT_AVATAR_OPTION_COUNT),
    Schema.isMaxLength(BOT_AVATAR_OPTION_COUNT),
  ),
  threadId: Schema.optional(ThreadId),
  selected: Schema.optional(BotAvatarOption),
});
export type UltraBotAvatarDraft = typeof UltraBotAvatarDraft.Type;

/**
 * Image ids are pending uploads or, when proposing again, ids already in the draft. Options may
 * be opaque previews; only the selected one is ever animated, so `apply` takes the clips (and an
 * optional transparent still) made from that option.
 */
export const BotAvatarChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("propose"),
    description: BotAvatarDescription,
    background: Schema.optional(BotAvatarAssetId),
    images: Schema.Array(BotAvatarAssetId).check(
      Schema.isMinLength(BOT_AVATAR_OPTION_COUNT),
      Schema.isMaxLength(BOT_AVATAR_OPTION_COUNT),
    ),
    threadId: Schema.optional(ThreadId),
  }),
  Schema.Struct({ action: Schema.Literal("select"), option: BotAvatarOption }),
  Schema.Struct({
    action: Schema.Literal("apply"),
    option: BotAvatarOption,
    expectedOptionId: Schema.optional(BotAvatarAssetId),
    stillOnly: Schema.optional(Schema.Boolean),
    /** A transparent cut-out of the chosen option; without it the option itself is the still. */
    still: Schema.optional(BotAvatarAssetId),
    clips: Schema.optional(UltraBotAvatarClips),
  }),
  Schema.Struct({
    action: Schema.Literal("prepare"),
    option: BotAvatarOption,
    expectedOptionId: BotAvatarAssetId,
    stillOnly: Schema.optional(Schema.Boolean),
    still: Schema.optional(BotAvatarAssetId),
    clips: Schema.optional(UltraBotAvatarClips),
  }),
  Schema.Struct({
    action: Schema.Literal("finish"),
    still: BotAvatarAssetId,
    apply: Schema.Boolean,
    /** False while some hosts are still outstanding; the draft stays for a retry. */
    done: Schema.optional(Schema.Boolean),
  }),
  /** Records a host that saved a copy of the prepared render. */
  Schema.Struct({
    action: Schema.Literal("deliver"),
    still: BotAvatarAssetId,
    copy: UltraBotAvatarCopy,
  }),
  /** A client claims a chat request to undo copies on other hosts, then reports each outcome. */
  Schema.Struct({
    action: Schema.Literal("undoCopies"),
    id: TrimmedNonEmptyString,
    claim: TrimmedNonEmptyString,
    results: Schema.optional(BotAvatarUndoResults),
  }),
  Schema.Struct({
    action: Schema.Literal("import"),
    name: TrimmedNonEmptyString,
    avatar: UltraBotAvatar,
  }),
  Schema.Struct({ action: Schema.Literal("undo"), expectedStill: BotAvatarAssetId }),
  Schema.Struct({ action: Schema.Literal("discard") }),
  Schema.Struct({ action: Schema.Literal("reset") }),
]);
export type BotAvatarChange = typeof BotAvatarChange.Type;

export const UltraBot = Schema.Struct({
  avatarDescription: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  /** Environment-local, like `mcpTool`. Written only by the `avatar` command. */
  avatar: Schema.optional(UltraBotAvatar),
  avatarDraft: Schema.optional(UltraBotAvatarDraft),
  /** The last avatar change, for undo: what this host had before, and which hosts got copies. */
  previousAvatar: Schema.optional(
    Schema.Struct({
      avatar: Schema.optional(UltraBotAvatar),
      description: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
      /** False when that change left this host's avatar alone. */
      here: Schema.optional(Schema.Boolean),
      copies: Schema.optional(BotAvatarCopies),
      undo: Schema.optional(
        Schema.Struct({
          id: TrimmedNonEmptyString,
          claim: Schema.optional(TrimmedNonEmptyString),
          results: Schema.optional(BotAvatarUndoResults),
        }),
      ),
    }),
  ),
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  instructions: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  projectId: ProjectId,
  modelSelection: ModelSelection,
  /**
   * Runs start here when `modelSelection` cannot run. A save that omits it keeps the stored one, so
   * clients that predate it never drop it; `null` clears it and is stored as absent.
   */
  fallbackModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  threadMode: ScheduledTaskThreadMode,
  autoSettle: Schema.optional(Schema.Boolean),
  scheduling: Schema.Literals(["disabled", "self", "all"]),
  limitMinutes: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  skills: Schema.optional(UltraBotSkills),
  cloudMode: Schema.optional(UltraBotCloudMode),
  notifications: Schema.optional(UltraBotNotificationPolicy),
  /** Environment-local: never part of the cloud projection. */
  mcpTool: Schema.optional(UltraBotMcpTool),
});
export type UltraBot = typeof UltraBot.Type;

/** Auto-settle defaults on for `new_thread` runs and off for persistent single-thread Bots. */
export function botAutoSettle(bot: Pick<UltraBot, "threadMode" | "autoSettle">): boolean {
  return bot.autoSettle ?? bot.threadMode === "new_thread";
}
export const BotMessageRequestId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
);
export const BotCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("save"), bot: UltraBot, create: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("setEnabled"),
    id: TrimmedNonEmptyString,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("delete"), id: TrimmedNonEmptyString }),
  // A distinct operation prevents an older host from running a conversational request.
  Schema.Struct({
    type: Schema.Literal("message"),
    id: TrimmedNonEmptyString,
    text: Schema.String,
    /**
     * The sender's identity for this message. A host with `botFeatures.messageRequests` delivers
     * each id once per session and Bot, so resending after a lost reply cannot duplicate it.
     */
    requestId: Schema.optionalKey(BotMessageRequestId),
    source: Schema.optionalKey(
      Schema.Struct({
        id: TrimmedNonEmptyString,
        environmentId: EnvironmentId,
        title: Schema.String,
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("run"),
    id: TrimmedNonEmptyString,
    assignment: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("history"),
    id: TrimmedNonEmptyString,
    offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    type: Schema.Literal("avatar"),
    id: TrimmedNonEmptyString,
    change: BotAvatarChange,
  }),
]);
export type BotCommand = typeof BotCommand.Type;
export const BotRun = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  messageId: MessageId,
  assignment: Schema.String,
  triggerName: Schema.NullOr(Schema.String),
  taskId: Schema.NullOr(ScheduledTaskId),
  requestedAt: IsoDateTime,
  mode: ScheduledTaskThreadMode,
  status: Schema.NullOr(OrchestrationV2RunStatus),
  timedOut: Schema.Boolean,
  /** What started the run. Absent from older hosts, null for runs from before it was stored. */
  origin: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type BotRun = typeof BotRun.Type;
export const BotResult = Schema.Struct({
  preparedAvatar: Schema.optionalKey(UltraBotAvatar),
  /** The avatar an `import` saved, so the sender can undo exactly that copy later. */
  savedAvatar: Schema.optionalKey(UltraBotAvatar),
  runs: Schema.Array(BotRun),
  threadId: Schema.optionalKey(ThreadId),
});
export type BotResult = typeof BotResult.Type;

/** The mode a run sends with. Only a continuing conversation has a turn to join; the rest queue. */
export function scheduledTaskEffectiveSendMode(
  task: Pick<ScheduledTask, "threadId" | "threadMode" | "sendMode">,
): ScheduledTaskSendMode {
  return scheduledTaskThreadMode(task) === "continue" ? task.sendMode : "queue";
}

export const ScheduledTask = Schema.Struct({
  botId: Schema.optionalKey(TrimmedNonEmptyString),
  creatorBotId: Schema.optionalKey(TrimmedNonEmptyString),
  id: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  prompt: Schema.String,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
  threadMode: Schema.optional(ScheduledTaskThreadMode),
  // Older servers omit it; they always queue.
  sendMode: ScheduledTaskSendMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("queue" as const)),
  ),
  /** Absent: this machine. */
  runsOn: Schema.optional(ScheduledTaskRunsOn),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  /** The thread whose agent scheduled it, when a person did not. */
  createdFrom: Schema.optional(OrchestrationV2ThreadReference),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunError: Schema.NullOr(Schema.String),
  /** The last run's message still waits in the thread queue, so the agent has not read it. */
  lastRunQueued: Schema.optional(Schema.Boolean),
  /** The last run was sent and its turn has not ended, so its status is not final yet. */
  lastRunInProgress: Schema.optional(Schema.Boolean),
  /** The machine that took the last run, and its thread there. Absent when it ran here. */
  lastRunElsewhere: Schema.optional(ScheduledTaskRunElsewhere),
  runCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Shell command run before each scheduled run; the run starts only if it exits 0. */
  gateScript: Schema.optional(TrimmedNonEmptyString),
  webhook: Schema.optional(ScheduledTaskWebhookEndpoint),
  /** Why the task cannot run regardless of `enabled`, such as a managed policy refusing webhooks. */
  blockedByPolicy: Schema.optionalKey(Schema.String),
  /**
   * Rises with every change to what the trigger owns, including its webhook token and secret, and
   * never repeats for a recreated id. Runs leave it alone. Absent from older hosts.
   */
  revision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type ScheduledTask = typeof ScheduledTask.Type;

/** The last run's status, or `queued` while its accepted message still waits behind a turn. */
export const reportedScheduledRunStatus = (
  task: Pick<ScheduledTask, "lastRunStatus" | "lastRunQueued" | "lastRunInProgress">,
): ScheduledTaskRunStatus | "queued" =>
  task.lastRunStatus !== "succeeded"
    ? task.lastRunStatus
    : task.lastRunQueued === true
      ? "queued"
      : task.lastRunInProgress === true
        ? "running"
        : "succeeded";

export const ScheduledTaskListInput = Schema.Struct({});
export type ScheduledTaskListInput = typeof ScheduledTaskListInput.Type;

/**
 * A Bot's stable identity on its host. Mirrors share a logical id by reusing the Bot id; different
 * ids are linked only by an explicit write, never by name. `revision` rises with every saved
 * definition change, so a reader can tell which configuration it saw.
 */
/**
 * Fields that can be kept in step across installations. Host-local choices (project, skills, MCP
 * exposure, the provider instance inside `modelSelection`) and pause/cloud state never link.
 */
export const ULTRA_BOT_LINKABLE_FIELDS = [
  "name",
  "description",
  "instructions",
  "modelSelection",
  "runtimeMode",
  "interactionMode",
  "threadMode",
  "autoSettle",
  "scheduling",
  "limitMinutes",
  "notifications",
] as const;
export const UltraBotLinkableField = Schema.Literals(ULTRA_BOT_LINKABLE_FIELDS);
export type UltraBotLinkableField = typeof UltraBotLinkableField.Type;

/** Opaque and client-chosen. Installations whose field carries the same id are linked for it. */
export const UltraBotLinkGroupId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9_.:-]+$/),
);
export type UltraBotLinkGroupId = typeof UltraBotLinkGroupId.Type;

export const UltraBotFieldLink = Schema.Struct({
  field: UltraBotLinkableField,
  linkGroupId: UltraBotLinkGroupId,
});
export type UltraBotFieldLink = typeof UltraBotFieldLink.Type;

export const UltraBotIdentity = Schema.Struct({
  botId: TrimmedNonEmptyString,
  logicalBotId: TrimmedNonEmptyString,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Absent from hosts before field links. A link change raises `revision` like a value change. */
  fieldLinks: Schema.optionalKey(ForwardCompatibleArray(UltraBotFieldLink)),
});
export type UltraBotIdentity = typeof UltraBotIdentity.Type;

export const ScheduledTaskListResult = Schema.Struct({
  bots: Schema.optionalKey(ForwardCompatibleArray(UltraBot)),
  /** Absent from hosts before Bot identities; readers then treat each Bot id as its own identity. */
  botIdentities: Schema.optionalKey(ForwardCompatibleArray(UltraBotIdentity)),
  botFeatures: Schema.optionalKey(
    Schema.Struct({
      skills: Schema.Boolean,
      cloud: Schema.Boolean,
      /** Newest `bots.fleet` version served. Absent from hosts without the Fleet read. */
      fleetVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      /** Newest `bots.patchConfig` version served, with field links. Absent from older hosts. */
      configPatchVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      /** Newest `bots.mutate` version served, with trigger revisions. Absent from older hosts. */
      mutationVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      /** Bot messages honor `requestId`, so a resend is safe. Absent from older hosts. */
      messageRequests: Schema.optionalKey(Schema.Boolean),
      /** Avatar `prepare` renders a preview before anything is applied. Absent from older hosts. */
      avatarPrepare: Schema.optionalKey(Schema.Boolean),
      /** Bots store and run a `fallbackModelSelection`. Absent from hosts that would drop it. */
      fallbackModel: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  tasks: ForwardCompatibleArray(ScheduledTask),
  /** The server's IANA zone for fixed-time schedules. Absent from older servers. */
  timeZone: Schema.optional(TrimmedNonEmptyString),
});
export type ScheduledTaskListResult = typeof ScheduledTaskListResult.Type;

export const ScheduledTaskUpsertInput = Schema.Struct({
  botId: Schema.optionalKey(TrimmedNonEmptyString),
  id: Schema.optional(ScheduledTaskId),
  requireExisting: Schema.optional(Schema.Boolean).annotate({
    description:
      "Reject the save if the task no longer exists, for edits based on an earlier read.",
  }),
  commandId: Schema.optional(CommandId),
  title: TrimmedNonEmptyString,
  prompt: Schema.String,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskUpsertSchedule,
  projectId: ProjectId,
  /** Omitted or null: keep the stored thread, which a first run may have bound since the form opened. */
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  /** True with no `threadId`: the user cleared the thread, so the next run starts one. */
  unbindThread: Schema.optional(Schema.Boolean),
  /** Omitted: keep the stored mode, or derive it from `threadId` for a new or rebound task. */
  threadMode: Schema.optional(ScheduledTaskThreadMode),
  sendMode: Schema.optional(ScheduledTaskSendMode),
  /** Omitted: keep the stored choice while the task's runs can still move, else this machine. */
  runsOn: Schema.optional(ScheduledTaskRunsOn),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** Omitted: keep the stored command, or none for a new task. Null clears it. */
  gateScript: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  createdBy: Schema.optional(OrchestrationV2Actor),
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  /** Kept from the save that creates the task; later saves do not change it. */
  createdFrom: Schema.optional(OrchestrationV2ThreadReference),
});
export type ScheduledTaskUpsertInput = typeof ScheduledTaskUpsertInput.Type;

export const ScheduledTaskSetEnabledInput = Schema.Struct({
  id: ScheduledTaskId,
  enabled: Schema.Boolean,
});
export type ScheduledTaskSetEnabledInput = typeof ScheduledTaskSetEnabledInput.Type;

export const ScheduledTaskDeleteInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteInput = typeof ScheduledTaskDeleteInput.Type;

export const ScheduledTaskRunNowInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskRunNowInput = typeof ScheduledTaskRunNowInput.Type;

export const ScheduledTaskRotateWebhookTokenInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskRotateWebhookTokenInput = typeof ScheduledTaskRotateWebhookTokenInput.Type;

export const ScheduledTaskWebhookDeliveryId = TrimmedNonEmptyString.pipe(
  Schema.brand("ScheduledTaskWebhookDeliveryId"),
);
export type ScheduledTaskWebhookDeliveryId = typeof ScheduledTaskWebhookDeliveryId.Type;

export const ScheduledTaskWebhookDeliveryOutcome = Schema.Literals([
  "accepted",
  "dispatch_failed",
  "duplicate",
  "coalesced",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
  "filtered",
]);
export type ScheduledTaskWebhookDeliveryOutcome = typeof ScheduledTaskWebhookDeliveryOutcome.Type;

export const ScheduledTaskWebhookDeliverySummary = Schema.Struct({
  id: ScheduledTaskWebhookDeliveryId,
  taskId: ScheduledTaskId,
  receivedAt: IsoDateTime,
  method: TrimmedNonEmptyString,
  contentType: Schema.NullOr(Schema.String),
  bodyBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  // Any string, so an outcome added later doesn't break a client's whole list.
  outcome: Schema.Union([ScheduledTaskWebhookDeliveryOutcome, Schema.String]),
  signatureVerified: Schema.Boolean,
  pendingWindow: Schema.optional(Schema.Boolean),
  missingFields: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type ScheduledTaskWebhookDeliverySummary = typeof ScheduledTaskWebhookDeliverySummary.Type;

export const ScheduledTaskWebhookDelivery = Schema.Struct({
  ...ScheduledTaskWebhookDeliverySummary.fields,
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
  bodyTruncated: Schema.Boolean,
  renderedPrompt: Schema.NullOr(Schema.String),
});
export type ScheduledTaskWebhookDelivery = typeof ScheduledTaskWebhookDelivery.Type;

export const ScheduledTaskListWebhookDeliveriesInput = Schema.Struct({
  id: ScheduledTaskId,
  /**
   * Sent by clients that decode any outcome. Shipped clients decode a closed
   * list and fail on the whole response, so without it the server leaves out
   * rows with outcomes they don't know.
   */
  acceptAnyOutcome: Schema.optional(Schema.Boolean),
});
export type ScheduledTaskListWebhookDeliveriesInput =
  typeof ScheduledTaskListWebhookDeliveriesInput.Type;

export const ScheduledTaskListWebhookDeliveriesResult = Schema.Struct({
  deliveries: Schema.Array(ScheduledTaskWebhookDeliverySummary),
});
export type ScheduledTaskListWebhookDeliveriesResult =
  typeof ScheduledTaskListWebhookDeliveriesResult.Type;

export const ScheduledTaskGetWebhookDeliveryInput = Schema.Struct({
  id: ScheduledTaskId,
  deliveryId: ScheduledTaskWebhookDeliveryId,
  acceptAnyOutcome: Schema.optional(Schema.Boolean),
});
export type ScheduledTaskGetWebhookDeliveryInput = typeof ScheduledTaskGetWebhookDeliveryInput.Type;

export const ScheduledTaskGetWebhookDeliveryResult = Schema.Struct({
  delivery: ScheduledTaskWebhookDelivery,
});
export type ScheduledTaskGetWebhookDeliveryResult =
  typeof ScheduledTaskGetWebhookDeliveryResult.Type;

export const ScheduledTaskMutationResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskMutationResult = typeof ScheduledTaskMutationResult.Type;

export const ScheduledTaskDeleteResult = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteResult = typeof ScheduledTaskDeleteResult.Type;

export const ScheduledTaskRunNowResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskRunNowResult = typeof ScheduledTaskRunNowResult.Type;

export class ScheduledTaskError extends Schema.TaggedError<ScheduledTaskError>()(
  "ScheduledTaskError",
  {
    message: Schema.String,
    taskId: Schema.optional(ScheduledTaskId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
