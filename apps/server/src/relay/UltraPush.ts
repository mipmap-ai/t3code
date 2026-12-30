import { readQuestionContext } from "./UltraQuestions.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerSettingsService } from "../serverSettings.ts";
import { watchedActivity, watchMode, watchPreview } from "./UltraTagWatch.ts";
import * as NodeOS from "node:os";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import {
  type BotCommand,
  CommandId,
  MessageId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type EnvironmentId,
  UltraBotNotificationPolicy,
  type UltraQuestionLookup,
  type UltraQuestionContext,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ThreadId,
  TrimmedNonEmptyString,
  type ProjectId,
  type OrchestrationV2TurnItem,
  RunId,
  RuntimeRequestId,
  type ScheduledTaskError,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { Clock, DateTime, Context, Effect, Layer, Option, Schema, Semaphore, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { EnvironmentAuth, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ServerSecretStore, type SecretStoreError } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ProjectionStore.ts";
import { ServerConfig } from "../config.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { readReleaseBuilds, type ReleaseBuild } from "./UltraReleaseReceipts.ts";
import { thumbnail } from "./UltraPushThumbnail.ts";
import { summarizeResult } from "./UltraResultSummary.ts";
import {
  alreadyHandled,
  dismissal,
  isAgentFollowUp,
  makeThreadAlerts,
  settledItself,
  type Dismissal,
} from "./UltraThreadAlerts.ts";
import { remindWaiting, waitsForUser } from "./UltraWaitingReminders.ts";
import {
  makeWatches,
  resolveOutcome,
  verifierCommand,
  WatchInput,
  type Outcome,
} from "./VerifiedOutcome.ts";
import { forkParked } from "../serverActivation.ts";
import { UsageResetAlerts } from "../usage/UsageResetAlerts.ts";
import type { UsageResetAlert } from "../usage/usageResetDetection.ts";

const Polls = Schema.Struct({
  play: Schema.String,
  testflight: Schema.String,
  upstream: Schema.String,
  baseline: Schema.Struct({ Android: Schema.Number, macOS: Schema.Number, iOS: Schema.Number }),
});
const decodePolls = Schema.decodeEffect(Schema.fromJsonString(Polls));
type Polls = typeof Polls.Type;

export function pollChannel(
  kind: Notification["kind"],
  taskId: string | undefined,
  polls: Polls | null,
) {
  if (!polls || !taskId || (kind !== "completed" && kind !== "progress")) return null;
  if (taskId === polls.play) return "play";
  if (taskId === polls.testflight) return "testflight";
  if (taskId === polls.upstream) return "upstream";
  return null;
}

export const makeReleaseNotifier = Effect.fnUntraced(function* (
  store: Pick<ServerSecretStore["Service"], "get" | "set">,
) {
  const lock = yield* Semaphore.make(1);
  return <E, R>(build: ReleaseBuild, baseline: number, publish: Effect.Effect<boolean, E, R>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const key = "ultra-announced-" + build.platform;
        const prior = yield* store.get(key);
        const previous = Option.isSome(prior) ? Number(new TextDecoder().decode(prior.value)) : 0;
        if (Number(build.build) <= Math.max(baseline, previous)) return;
        if (yield* publish) yield* store.set(key, new TextEncoder().encode(build.build));
      }),
    );
});

const Config = Schema.Struct({
  endpoint: Schema.String.check(Schema.isPattern(/^https:\/\/[A-Za-z0-9.-]+\/v1\/push$/)),
  secret: Schema.String.check(Schema.isPattern(/^[!-~]{16,512}$/)),
});

const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(Config));
export const loadConfig = (path: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const before = yield* fs.lstat(path);
      if (before.type !== "File") return null;
      const file = yield* fs.open(path);
      const info = yield* file.stat;
      if (
        info.type !== "File" ||
        Option.isNone(info.uid) ||
        info.uid.value !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        Number(info.size) > 4096 ||
        info.dev !== before.dev ||
        Option.getOrUndefined(info.ino) !== Option.getOrUndefined(before.ino)
      )
        return null;
      const bytes = yield* file.readAlloc(4096);
      if (Option.isNone(bytes)) return null;
      return yield* decodeConfig(new TextDecoder().decode(bytes.value));
    }),
  ).pipe(Effect.orElseSucceed(() => null));

const activityToken = Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{64,512}$/));
export const Registration = Schema.Struct({
  tagWatch: Schema.optionalKey(Schema.Literal(true)),
  activityToken: Schema.optionalKey(activityToken),
  startToken: Schema.optionalKey(activityToken),
  rich: Schema.optionalKey(Schema.Literal(true)),
  threadAlerts: Schema.optionalKey(Schema.Literal(true)),
  platform: Schema.Literals(["ios", "android"]),
  token: Schema.String.check(Schema.isPattern(/^[!-~]{16,4096}$/)),
  preferences: Schema.Struct({
    approval: Schema.Boolean,
    question: Schema.Boolean,
    completion: Schema.Boolean,
    failure: Schema.Boolean,
    previews: Schema.optionalKey(Schema.Boolean),
    progress: Schema.optionalKey(Schema.Boolean),
    usageReset: Schema.optionalKey(Schema.Boolean),
  }),
}).check(
  Schema.makeFilter(
    (input) => input.platform === "android" || /^[A-Fa-f0-9]{64}$/.test(input.token),
  ),
);
type Registration = typeof Registration.Type;
const Devices = Schema.Array(Schema.Struct({ sessionId: AuthSessionId, ...Registration.fields }));
type Device = (typeof Devices.Type)[number];
const encodeDevices = Schema.encodeEffect(Schema.fromJsonString(Devices));
const encodeWatch = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeDevices = Schema.decodeEffect(Schema.fromJsonString(Devices));
const storageKey = "ultra-push-devices";

export const isPaired = (
  session: Pick<AuthenticatedSession, "method" | "subject" | "scopes">,
  rich = false,
) =>
  session.subject === "one-time-token" &&
  (session.method === "bearer-access-token" || session.method === "dpop-access-token") &&
  session.scopes.includes(AuthOrchestrationOperateScope) &&
  (!rich || session.scopes.includes(AuthOrchestrationReadScope));

const preferences = {
  approval: "approval",
  question: "question",
  completed: "completion",
  failed: "failure",
  progress: "progress",
} as const;
export function shouldNotifyBot(
  policy: UltraBotNotificationPolicy | undefined,
  kind: Notification["kind"],
): boolean {
  const effective = policy ?? "attention";
  if (effective === "off") return false;
  if (effective === "all") return true;
  return kind === "failed" || kind === "question" || kind === "approval";
}

interface Notification {
  readonly kind: keyof typeof preferences;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly sourceId: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly customDetail?: string;
  readonly outcome?: Outcome;
  readonly proofMessageId?: MessageId;
  readonly release?: ReleaseBuild;
  readonly stage?: "starting" | "running" | "steps";
  readonly progressCurrent?: string;
  readonly progressTotal?: string;
  readonly step?: string;
  readonly resumable?: boolean;
  /** When the thread reached this state. Phones use it to drop pushes that arrive out of order. */
  readonly at?: number;
  /** A finished turn that ends by asking the user for something. */
  readonly attention?: boolean;
  readonly summary?: string;
  /** The run a Bot sent this message from. */
  readonly botRun?: string;
  /** A second alert for a request that is still open. */
  readonly reminder?: boolean;
}

export function candidate(
  event: OrchestrationV2DomainEvent,
  environmentId: EnvironmentId,
): Notification | null {
  if (event.cleanup) return null;
  const base = {
    environmentId,
    threadId: event.threadId,
    at: DateTime.toEpochMillis(event.occurredAt),
  };
  if (
    event.type === "run.updated" &&
    (event.payload.status === "completed" || event.payload.status === "failed")
  ) {
    return { ...base, kind: event.payload.status, sourceId: event.payload.id };
  }
  if (
    event.type === "run.updated" &&
    (event.payload.status === "starting" || event.payload.status === "running")
  ) {
    return { ...base, kind: "progress", sourceId: event.payload.id, stage: event.payload.status };
  }
  if (
    event.type === "turn-item.updated" &&
    event.payload.type === "todo_list" &&
    event.payload.runId !== null &&
    event.payload.steps.length > 0
  ) {
    const steps = event.payload.steps;
    const step = steps.find((item) => item.status === "running");
    return {
      ...base,
      kind: "progress",
      sourceId: event.payload.runId,
      stage: "steps",
      progressCurrent: String(steps.filter((item) => item.status === "completed").length),
      progressTotal: String(steps.length),
      ...(step ? { step: step.text } : {}),
    };
  }
  if (
    event.type === "runtime-request.updated" &&
    event.payload.status === "pending" &&
    event.payload.kind !== "auth_refresh"
  ) {
    return {
      ...base,
      kind: event.payload.kind === "user_input" ? "question" : "approval",
      sourceId: event.payload.id,
      resumable: event.payload.responseCapability.type !== "not_resumable",
    };
  }
  return null;
}

interface ContextInfo {
  readonly projectId: ProjectId;
  readonly title: string;
}

interface Preview {
  readonly project?: string;
  readonly detail?: string;
  readonly image?: string;
  readonly replyable?: boolean;
}

export function previewText(value: string, limit: number) {
  const line = value
    .slice(0, 1024)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ")
    .trim();
  if (
    !line ||
    /(?:https?:\/\/|bearer\s|private key|password|secret|token|api[ _-]?key|[a-zA-Z0-9_-]{32,})/iu.test(
      line,
    )
  )
    return;
  return line
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trim();
}

export function requestPreview(item: OrchestrationV2TurnItem | undefined): Preview {
  if (item?.type === "approval_request") {
    return item.reason ? { detail: item.reason } : {};
  }
  if (item?.type !== "user_input_request") return {};
  const question = item.questions[0];
  if (!question || item.questions.length !== 1) return {};
  return {
    detail: question.question,
    replyable: question.multiSelect !== true && question.allowCustomAnswer !== false,
  };
}

export function contextualQuestion(text: string, context: UltraQuestionContext) {
  const parts = [text];
  if (context.waiting.length) parts.push("Waiting: " + context.waiting.length);
  if (context.pending.length) parts.push("Review related questions: " + context.pending.length);
  const exact = context.decisions.filter((d) => d.exact);
  const first = exact[0];
  if (first && exact.every((d) => d.answer === first.answer)) {
    const label = previewText(first.answer, 48);
    if (label && label === first.answer) parts.push("Previously chose: " + label);
  } else if (context.decisions.length) parts.push("See past answers");
  return parts.reduce((line, part) =>
    line.length + part.length + 3 <= 180 ? line + " · " + part : line,
  );
}

const describe = Effect.fnUntraced(function* (
  notice: Notification,
  context: ContextInfo,
  previews: boolean,
) {
  const { kind, sourceId, threadId } = notice;
  const threads = yield* ThreadManagementService;
  let detail = notice.step ?? context.title;
  let replyable = false;
  let image: string | undefined;
  if ((kind === "question" && notice.resumable) || (kind === "approval" && previews)) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: [RuntimeRequestId.make(sourceId)],
      turnItemTypes: [kind === "question" ? "user_input_request" : "approval_request"],
    });
    const request = requestPreview(
      turnItems.findLast(
        (item) =>
          (item.type === "user_input_request" || item.type === "approval_request") &&
          item.requestId === sourceId &&
          item.threadId === threadId,
      ),
    );
    detail = request.detail ?? context.title;
    replyable = kind === "question" && request.replyable === true;
  }
  if (!previews) return { replyable };
  if (kind === "question" && detail) {
    const related = yield* readQuestionContext({
      threadId,
      requestId: RuntimeRequestId.make(sourceId),
    }).pipe(Effect.orElseSucceed(() => null));
    if (related) detail = contextualQuestion(detail, related);
  }
  if (kind === "failed") {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: RunId.make(sourceId),
      turnItemTypes: ["error"],
    });
    const error = turnItems.findLast((item) => item.type === "error" && item.runId === sourceId);
    if (error?.type === "error") detail = error.failure.message;
  }
  if (kind === "completed") {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [RunId.make(sourceId)],
      messageRoles: ["assistant"],
      recentMessageLimit: 3,
    });
    const results = messages.filter(
      (m) => m.role === "assistant" && !m.streaming && m.runId === sourceId,
    );
    detail = context.title;
    const attachment = results
      .toReversed()
      .flatMap((m) => m.attachments)
      .find((a) => a.type === "image");
    if (attachment)
      image = yield* thumbnail((yield* ServerConfig).attachmentsDir, threadId, attachment);
  }
  const project = yield* (yield* ProjectService)
    .getById(context.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  const projectLabel = notice.botName
    ? "◇ " + notice.botName
    : Option.isSome(project)
      ? project.value.title
      : undefined;
  return {
    replyable,
    detail,
    ...(projectLabel ? { project: projectLabel } : {}),
    ...(image ? { image } : {}),
  };
});

export const payload = Effect.fnUntraced(function* (
  notice: Notification,
  { token, platform, rich, threadAlerts, preferences: prefs }: Registration,
  context?: ContextInfo,
  preview: Preview = {},
) {
  const { environmentId, threadId, kind, sourceId } = notice;
  const digest = yield* Digest.Digest;
  const hash = Effect.fnUntraced(function* (values: string[]) {
    return yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(yield* encodeIdentity(values)),
    );
  });
  const eventId = yield* hash([
    environmentId,
    threadId,
    kind,
    ...(notice.release ? ["release", notice.release.platform, notice.release.build] : [sourceId]),
    platform,
    token,
    ...(kind === "progress"
      ? [notice.stage ?? "", notice.progressCurrent ?? "", notice.progressTotal ?? ""]
      : []),
    // The relay and phones drop an event they have already seen.
    ...(notice.reminder ? ["reminder"] : []),
  ]);
  const base = {
    eventId,
    environmentId,
    threadId,
    kind,
    platform,
    token,
    ...(notice.release
      ? { releasePlatform: notice.release.platform, releaseBuild: notice.release.build }
      : {}),
  };

  if (!rich || !context) return base;
  const groupId = yield* hash([environmentId, context.projectId]);
  const project =
    !notice.release && prefs.previews && preview.project && previewText(preview.project, 80);
  const byThread = threadAlerts === true && !notice.release && notice.at !== undefined;
  const threadTitle = byThread && prefs.previews && previewText(context.title, 80);
  const fallback = byThread
    ? kind === "completed"
      ? notice.summary
      : preview.detail === context.title
        ? undefined
        : preview.detail
    : kind === "completed"
      ? context.title
      : preview.detail;
  const text = notice.customDetail ?? notice.outcome?.detail ?? fallback;
  const check = prefs.previews && notice.outcome && previewText(notice.outcome.check, 64);
  const detail = !notice.release && prefs.previews && text && previewText(text, 180);
  return {
    ...base,
    rich: "1",
    groupId,
    ...(kind === "approval" || kind === "question"
      ? { requestId: sourceId }
      : { runId: notice.release ? eventId : yield* hash([environmentId, threadId, sourceId]) }),
    ...(notice.botId && !notice.release && !notice.outcome ? { botId: notice.botId } : {}),
    ...(kind === "question" && notice.resumable && preview.replyable ? { replyable: "1" } : {}),
    ...(kind === "progress" && notice.progressCurrent && notice.progressTotal
      ? { progressCurrent: notice.progressCurrent, progressTotal: notice.progressTotal }
      : {}),
    ...(notice.outcome ? { outcome: notice.outcome.status } : {}),
    ...(notice.outcome && notice.proofMessageId ? { proofMessageId: notice.proofMessageId } : {}),
    ...(check ? { check } : {}),
    ...(project ? { project } : {}),
    ...(byThread ? { at: String(notice.at) } : {}),
    ...(byThread && kind === "completed" && notice.attention && !notice.outcome
      ? { attention: "1" }
      : {}),
    ...(threadTitle ? { threadTitle } : {}),
    ...(detail ? { detail } : {}),
    ...(kind === "completed" &&
    !notice.release &&
    !notice.outcome &&
    prefs.previews &&
    preview.image
      ? { image: preview.image }
      : {}),
  };
});

/** Takes a thread's alert off a phone once the user has dealt with it somewhere else. */
export const clearPayload = Effect.fnUntraced(function* (
  { threadId, at }: Pick<Dismissal, "threadId" | "at">,
  environmentId: EnvironmentId,
  { token, platform }: Registration,
) {
  const digest = yield* Digest.Digest;
  return {
    eventId: yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(
        yield* encodeIdentity([environmentId, threadId, "clear", String(at), platform, token]),
      ),
    ),
    environmentId,
    threadId,
    kind: "clear" as const,
    platform,
    token,
    rich: "1",
    at: String(at),
  };
});

/** Alerts every host sends for one account share an event, so a phone paired to several hears one. */
export const resetPayload = Effect.fnUntraced(function* (
  alert: UsageResetAlert,
  environmentId: EnvironmentId,
  { token, platform, preferences: prefs }: Registration,
) {
  const digest = yield* Digest.Digest;
  const hash = Effect.fnUntraced(function* (values: string[]) {
    return yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(yield* encodeIdentity(values)),
    );
  });
  const provider = previewText(alert.provider, 40);
  const window = previewText(alert.reset.windowLabel, 40);
  const account = prefs.previews === true && previewText(alert.account, 80);
  return {
    eventId: yield* hash(["usageReset", alert.reset.id, platform, token]),
    environmentId,
    kind: "usageReset" as const,
    platform,
    token,
    rich: "1",
    groupId: yield* hash(["usageReset", token]),
    ...(provider ? { provider } : {}),
    ...(window ? { window } : {}),
    ...(account ? { project: account } : {}),
  };
});

type NoticeThread = ContextInfo &
  Parameters<typeof alreadyHandled>[0] & {
    readonly settledOverride?: "settled" | "active" | null;
  };

/** Decides whether a thread's news still deserves an alert, and what that alert says. */
export const deliverNotice = Effect.fnUntraced(function* <
  T extends NoticeThread,
  E,
  E2,
  E3,
  E4,
  E5,
  R,
  R4,
>(
  item: Notification,
  deps: {
    readonly current: Effect.Effect<T | null, E, R>;
    readonly devices: Effect.Effect<ReadonlyArray<Registration>, E2>;
    readonly skip: Effect.Effect<boolean, E3>;
    readonly reply: Effect.Effect<string, E5>;
    readonly track: (alert: Notification) => Effect.Effect<boolean>;
    readonly deliver: (
      alert: Notification,
      unread: Effect.Effect<T | null, E, R>,
    ) => Effect.Effect<boolean, E4, R4>;
  },
) {
  const devices = yield* deps.devices;
  if (!devices.some((device) => device.preferences[preferences[item.kind]])) return true;
  const result = item.kind === "completed";
  if (
    (result || item.kind === "failed" || item.kind === "progress") &&
    (yield* deps.skip.pipe(Effect.orElseSucceed(() => false)))
  )
    return true;
  const thread = yield* deps.current;
  if (!thread) return false;
  let alert = item;
  if (item.outcome) {
    // The user asked to hear this verdict, so a window left open must not swallow it.
    alert = { ...item, attention: true };
  } else if (result && !item.release) {
    const text = yield* deps.reply.pipe(Effect.orElseSucceed(() => ""));
    const { line, ask } = summarizeResult(text);
    const attention = ask !== undefined && thread.settledOverride !== "settled";
    const summary = attention ? ask : line;
    alert = { ...item, attention, ...(summary ? { summary } : {}) };
  }
  if (
    !alert.release &&
    devices.some((device) => device.threadAlerts) &&
    !(yield* deps.track(alert))
  )
    return true;
  const { at } = alert;
  if (at === undefined || alert.release || (!result && alert.kind !== "failed"))
    return yield* deps.deliver(alert, deps.current);
  // Tracked first: a read committed before this check stops the alert here, and a later one
  // finds the tracked alert and clears it.
  const unread = Effect.map(deps.current, (now) =>
    now && alreadyHandled(now, at, alert.kind === "failed" || alert.attention === true)
      ? null
      : now,
  );
  return yield* deps.deliver(alert, unread);
});

export type PushBody =
  | Effect.Success<ReturnType<typeof clearPayload>>
  | Effect.Success<ReturnType<typeof payload>>
  | Effect.Success<ReturnType<typeof resetPayload>>;

const deliveryFailures = {
  no_device: "No paired push device. Enable push notifications in the mobile app on this host.",
  notifications_off: "Enable this alert type in the paired device's notification preferences.",
  device_changed: "The device registration changed during delivery. Retry the alert.",
  device_expired:
    "The push registration expired or lost access. Reconnect the mobile app and enable push again.",
  relay_denied:
    "The relay rejected this host's credentials. Check the host's Ultra push authorization.",
  relay_error:
    "The push relay rejected the alert or did not respond. Check relay availability and host configuration.",
  device_check_failed:
    "Could not verify push registration. Check the paired device's session and permissions.",
  thread_lookup_error: "Could not check the running thread. Retry the alert.",
  bot_lookup_error: "Could not read the Bot's notification policy. Retry the alert.",
  thread_inactive: "The thread is no longer active. Send the alert from a running thread.",
  push_unconfigured: "Configure Ultra push on this host before sending alerts.",
  bot_notifications_off: "Enable notifications in this Bot's settings before sending alerts.",
  push_store_error:
    "Could not read notification settings. Check the host's push registration store.",
};

const failedDelivery = (errorCode: keyof typeof deliveryFailures) => ({
  delivered: false,
  errorCode,
  reason: deliveryFailures[errorCode],
});

const decodePushBot = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      notifications: Schema.optional(UltraBotNotificationPolicy),
    }),
  ),
);

const readPushBot = Effect.fn("UltraPush.readPushBot")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [row] = yield* sql<{ id: string; definition: string }>`
    SELECT b.id, b.definition FROM ultra_bot_runs r JOIN ultra_bots b ON b.id = r.bot_id
    WHERE r.thread_id = ${threadId} ORDER BY r.requested_at DESC LIMIT 1`;
  if (!row) return null;
  const bot = yield* decodePushBot(row.definition);
  return { id: row.id, name: bot.name?.trim(), notifications: bot.notifications };
});

export const resolveAutomaticNotice = Effect.fn("UltraPush.resolveAutomaticNotice")(function* (
  sql: SqlClient.SqlClient,
  notice: Notification,
) {
  const bot = yield* readPushBot(sql, notice.threadId).pipe(
    Effect.catch(() => Effect.logWarning("Ultra push registry unavailable").pipe(Effect.as(null))),
  );
  if (!bot) return notice;
  if (!shouldNotifyBot(bot.notifications, notice.kind)) return null;
  return { ...notice, botId: bot.id, ...(bot.name ? { botName: bot.name } : {}) };
});

export const resolveBotAlert = Effect.fn("UltraPush.resolveBotAlert")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  current: Effect.Effect<
    Pick<
      OrchestrationV2ThreadShell,
      "activeRunId" | "archivedAt" | "deletedAt" | "projectId" | "title"
    > | null,
    E
  >,
) {
  const shell = yield* Effect.result(current);
  if (shell._tag === "Failure") return failedDelivery("thread_lookup_error");
  const thread = shell.success;
  if (!thread?.activeRunId || thread.archivedAt !== null || thread.deletedAt !== null)
    return failedDelivery("thread_inactive");
  const bot = yield* Effect.result(readPushBot(sql, threadId));
  if (bot._tag === "Failure") return failedDelivery("bot_lookup_error");
  if (bot.success?.notifications === "off") return failedDelivery("bot_notifications_off");
  return { thread, runId: thread.activeRunId, owner: bot.success };
});

export const makeRegistry = Effect.fnUntraced(function* <E, F>(
  store: Pick<ServerSecretStore["Service"], "get" | "set">,
  active: (id: AuthSessionId, rich: boolean) => Effect.Effect<boolean, E>,
  send: (body: PushBody) => Effect.Effect<number, F>,
) {
  const lock = yield* Semaphore.make(1);
  const read = store
    .get(storageKey)
    .pipe(
      Effect.flatMap((bytes) =>
        Option.isNone(bytes)
          ? Effect.succeed<readonly Device[]>([])
          : decodeDevices(new TextDecoder().decode(bytes.value)),
      ),
    );
  const update = (change: (devices: readonly Device[]) => readonly Device[]) =>
    lock.withPermits(1)(
      read.pipe(
        Effect.flatMap((devices) => encodeDevices(change(devices))),
        Effect.flatMap((encoded) => store.set(storageKey, new TextEncoder().encode(encoded))),
      ),
    );
  const register = (sessionId: AuthSessionId, input: Registration) =>
    update((devices) => [
      ...devices.filter(
        (d) =>
          d.sessionId !== sessionId && (d.platform !== input.platform || d.token !== input.token),
      ),
      { ...input, sessionId },
    ]);
  const unregister = (sessionId: AuthSessionId, token?: string) =>
    update((devices) =>
      devices.filter(
        (d) => d.sessionId !== sessionId || (token !== undefined && d.token !== token),
      ),
    );
  const deliverEach = <G, R>(
    notice: Notification,
    current: Effect.Effect<ContextInfo | null, G>,
    enrich: (context: ContextInfo, previews: boolean) => Effect.Effect<Preview, never, R>,
  ) =>
    read.pipe(
      Effect.flatMap((devices) =>
        Effect.forEach(
          devices,
          (device) =>
            Effect.gen(function* () {
              const expired = unregister(device.sessionId, device.token).pipe(
                Effect.as("device_expired" as const),
              );
              const key = preferences[notice.kind];
              if (
                !device.preferences[key] ||
                ((notice.kind === "progress" || notice.outcome) && !device.rich)
              )
                return;
              for (const delay of [0, 1000, 4000]) {
                if (delay > 0) yield* Effect.sleep(delay);
                const context = yield* current;
                if (!context) return "thread_inactive" as const;
                if (!(yield* active(device.sessionId, device.rich === true))) return yield* expired;
                const preview =
                  device.rich && !notice.release && !notice.outcome
                    ? yield* enrich(context, device.preferences.previews === true)
                    : {};
                if (device.rich && device.preferences.previews) {
                  if ((yield* current)?.projectId !== context.projectId)
                    return "thread_inactive" as const;
                  if (!(yield* active(device.sessionId, device.rich === true))) {
                    return yield* expired;
                  }
                }
                const latest = (yield* read).find(
                  (d) =>
                    d.sessionId === device.sessionId &&
                    d.token === device.token &&
                    d.platform === device.platform,
                );
                if (!latest || latest.rich !== device.rich) return "device_changed" as const;
                if (!latest.preferences[key]) return;
                const push = (device: Registration) =>
                  payload(notice, device, context, preview).pipe(
                    Effect.flatMap(send),
                    Effect.timeout("8 seconds"),
                    Effect.orElseSucceed(() => 503),
                  );
                let status = yield* push(latest);
                // A relay deployed before thread alerts rejects their fields outright.
                if (status === 400 && latest.threadAlerts) {
                  const { threadAlerts: _, ...older } = latest;
                  status = yield* push(older);
                }
                if (status === 410) return yield* expired;
                if (status === 204) return "sent" as const;
                if (status === 401 || status === 403) return "relay_denied" as const;
                if (status !== 429 && status < 500) return "relay_error" as const;
              }
              yield* Effect.logWarning("Ultra push retries exhausted");
              return "relay_error" as const;
            }).pipe(
              Effect.catch(() =>
                Effect.as(
                  Effect.logWarning("Ultra push device check failed"),
                  "device_check_failed" as const,
                ),
              ),
            ),
          { concurrency: 4 },
        ),
      ),
    );
  const deliver = <G, R>(...args: Parameters<typeof deliverEach<G, R>>) =>
    deliverEach(...args).pipe(
      Effect.map((results) =>
        results.every(
          (result) =>
            result === undefined ||
            result === "sent" ||
            result === "device_expired" ||
            result === "device_changed",
        ),
      ),
    );
  const deliverBot = <G, R>(...args: Parameters<typeof deliverEach<G, R>>) =>
    deliverEach(...args).pipe(
      Effect.map((results) => {
        // Retrying after one device accepted the alert would duplicate it on that device.
        if (results.includes("sent")) return { delivered: true };
        const failure = results.find((result) => result !== undefined && result !== "sent");
        return failedDelivery(
          failure ?? (results.length === 0 ? "no_device" : "notifications_off"),
        );
      }),
    );
  const deliverReset = (alert: UsageResetAlert, environmentId: EnvironmentId) =>
    read.pipe(
      Effect.flatMap((devices) =>
        Effect.forEach(
          devices.filter((device) => device.rich && device.preferences.usageReset === true),
          (device) =>
            Effect.gen(function* () {
              for (const delay of [0, 1000, 4000]) {
                if (delay > 0) yield* Effect.sleep(delay);
                if (!(yield* active(device.sessionId, true)))
                  return yield* unregister(device.sessionId, device.token);
                const latest = (yield* read).find(
                  (d) =>
                    d.sessionId === device.sessionId &&
                    d.token === device.token &&
                    d.platform === device.platform,
                );
                if (!latest?.rich || latest.preferences.usageReset !== true) return;
                const status = yield* send(yield* resetPayload(alert, environmentId, latest)).pipe(
                  Effect.timeout("8 seconds"),
                  Effect.orElseSucceed(() => 503),
                );
                if (status === 410) return yield* unregister(device.sessionId, device.token);
                if (status !== 429 && status < 500) return;
              }
              yield* Effect.logWarning("Ultra push retries exhausted");
            }).pipe(Effect.catch(() => Effect.logWarning("Ultra push device check failed"))),
          { concurrency: 4, discard: true },
        ),
      ),
    );
  const clear = (event: Pick<Dismissal, "threadId" | "at">, environmentId: EnvironmentId) =>
    read.pipe(
      Effect.flatMap((devices) =>
        Effect.forEach(
          devices.filter((device) => device.rich && device.threadAlerts),
          (device) =>
            Effect.gen(function* () {
              for (const delay of [0, 1000, 4000]) {
                if (delay > 0) yield* Effect.sleep(delay);
                if (!(yield* active(device.sessionId, true)))
                  return yield* unregister(device.sessionId, device.token);
                const status = yield* send(yield* clearPayload(event, environmentId, device)).pipe(
                  Effect.timeout("8 seconds"),
                  Effect.orElseSucceed(() => 503),
                );
                if (status === 410) return yield* unregister(device.sessionId, device.token);
                if (status !== 429 && status < 500) return;
              }
            }).pipe(Effect.catch(() => Effect.logWarning("Ultra push device check failed"))),
          { concurrency: 4, discard: true },
        ),
      ),
    );
  return { register, unregister, deliver, deliverBot, deliverReset, clear, read, active };
});

export const Recheck = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export const BotPushAction = Schema.Struct({
  threadId: ThreadId,
  botId: TrimmedNonEmptyString,
  action: Schema.Literals(["investigate", "retry", "pause"]),
  eventId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export const BotNotifyInput = Schema.Struct({
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
    description: "Up to 512 characters. Phone previews show at most 180, so put the action first.",
  }),
  severity: Schema.optional(Schema.Literals(["info", "attention", "failure"])),
});

export class UltraPush extends Context.Service<
  UltraPush,
  {
    readonly configured: boolean;
    readonly questionContext: (
      input: UltraQuestionLookup,
    ) => Effect.Effect<UltraQuestionContext | null>;
    readonly watch: (id: ThreadId, input: typeof WatchInput.Type | null) => Effect.Effect<boolean>;
    readonly recheck: (input: typeof Recheck.Type) => Effect.Effect<boolean>;
    readonly botAction: (
      input: typeof BotPushAction.Type,
      runBotCommand?: (command: BotCommand) => Effect.Effect<unknown, ScheduledTaskError>,
    ) => Effect.Effect<boolean>;
    readonly notifyBot: (
      threadId: ThreadId,
      input: typeof BotNotifyInput.Type,
    ) => Effect.Effect<{
      readonly delivered: boolean;
      readonly reason?: string | undefined;
      readonly errorCode?: keyof typeof deliveryFailures;
    }>;
    readonly register: (
      id: AuthSessionId,
      input: Registration,
    ) => Effect.Effect<void, SecretStoreError | Schema.SchemaError>;
    readonly unregister: (
      id: AuthSessionId,
    ) => Effect.Effect<void, SecretStoreError | Schema.SchemaError>;
  }
>()("t3/relay/UltraPush") {}

export const layer = Layer.effect(
  UltraPush,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ServerSecretStore;
    const auth = yield* EnvironmentAuth;
    const threads = yield* ThreadManagementService;
    const environment = yield* ServerEnvironment;
    const client = yield* HttpClient.HttpClient;
    const config = yield* loadConfig(
      (yield* Path.Path).join(NodeOS.homedir(), ".ultra-push", "server.json"),
    );
    const post = (body: object) =>
      config === null
        ? Effect.succeed(503)
        : client
            .execute(
              HttpClientRequest.post(config.endpoint).pipe(
                HttpClientRequest.setHeader("authorization", "Bearer " + config.secret),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              Effect.map((response) => response.status),
            );
    const registry = yield* makeRegistry(
      store,
      (id, rich) =>
        auth
          .listClientSessions(id)
          .pipe(
            Effect.map((sessions) =>
              sessions.some((session) => session.sessionId === id && isPaired(session, rich)),
            ),
          ),
      post,
    );
    const settings = yield* ServerSettingsService;
    const environmentId = yield* environment.getEnvironmentId;
    const digest = yield* Digest.Digest;
    const hash = (value: string) =>
      digest.digestHex(Digest.sha256, new TextEncoder().encode(value));
    const threadAlerts = yield* makeThreadAlerts(store).pipe(Effect.orElseSucceed(() => null));
    const watches = config && (yield* makeWatches(store).pipe(Effect.orElseSucceed(() => null)));
    const watch = Effect.fn("UltraPush.watch")(
      function* (id: ThreadId, input: typeof WatchInput.Type | null) {
        if (!watches) return false;
        const thread = yield* threads.getThreadShell(id);
        if (!thread?.activeRunId || thread.archivedAt !== null || thread.deletedAt !== null)
          return false;
        if (!input) yield* watches.change(id);
        else
          yield* watches.change(id, {
            threadId: id,
            runId: thread.activeRunId,
            revision: input.revision,
            check: input.check,
            commandHash: yield* hash(verifierCommand(input.command)),
            armedAt: yield* Clock.currentTimeMillis,
          });
        return true;
      },
      Effect.orElseSucceed(() => false),
    );
    const recheck = Effect.fn("UltraPush.recheck")(
      function* ({ threadId, runId }: typeof Recheck.Type) {
        const thread = yield* threads.getThreadShell(threadId);
        if (
          !watches ||
          !thread?.latestRunId ||
          thread.activeRunId ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          isSnoozed(thread, yield* Clock.currentTimeMillis)
        )
          return false;
        const previous = watches.find(threadId, thread.latestRunId);
        if (
          !previous ||
          (yield* hash(yield* encodeIdentity([environmentId, threadId, previous.runId]))) !== runId
        )
          return false;
        const id = "ultra-recheck-" + runId;
        const armedAt = yield* Clock.currentTimeMillis;
        const result = yield* threads.sendToThread({
          projectId: thread.projectId,
          threadId,
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          text:
            "Run the previous outcome check again on revision " +
            previous.revision +
            ". Use the same verifier and report the evidence here. Do not change the project or deploy anything.",
          mode: "queue",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
        });
        yield* watches.change(threadId, { ...previous, armedAt, runId: result.run.id });
        return true;
      },
      Effect.orElseSucceed(() => false),
    );
    const botAction = Effect.fn("UltraPush.botAction")(
      function* (
        input: typeof BotPushAction.Type,
        runBotCommand?: (command: BotCommand) => Effect.Effect<unknown, ScheduledTaskError>,
      ) {
        const thread = yield* threads.getThreadShell(input.threadId);
        if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) return false;
        const owner = yield* readPushBot(sql, input.threadId);
        if (!owner || owner.id !== input.botId) return false;
        if (input.action === "investigate") {
          if (thread.activeRunId) return false;
          const id = "ultra-bot-investigate-" + input.eventId;
          yield* threads.sendToThread({
            projectId: thread.projectId,
            threadId: input.threadId,
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            text: "Investigate why the previous bot run failed and fix the root cause if safe. Do not retry external uploads, deployments, or destructive actions.",
            mode: "queue",
            attachments: [],
            createdBy: "user",
            creationSource: "mobile",
          });
          return true;
        }
        if (!runBotCommand) return false;
        if (input.action === "pause") {
          yield* runBotCommand({ type: "setEnabled", id: input.botId, enabled: false });
          return true;
        }
        if (thread.activeRunId) return false;
        yield* runBotCommand({ type: "run", id: input.botId, assignment: "" });
        return true;
      },
      Effect.orElseSucceed(() => false),
    );
    const trackAlert = ({ threadId, at, kind, attention, sourceId, botRun }: Notification) =>
      threadAlerts === null || at === undefined
        ? Effect.succeed(true)
        : // A progress card expires by itself, and tracking each step would rewrite the store.
          kind === "progress"
          ? Effect.sync(() => !threadAlerts.covered(threadId, sourceId))
          : threadAlerts.shown(
              {
                threadId,
                at,
                attention: kind === "completed" ? attention === true : true,
                ...(botRun ? { pinned: botRun } : {}),
                ...(kind === "approval" || kind === "question" ? { requestId: sourceId } : {}),
              },
              sourceId,
            );
    const notifyBot = Effect.fn("UltraPush.notifyBot")(
      function* (threadId: ThreadId, input: typeof BotNotifyInput.Type) {
        if (config === null) {
          return failedDelivery("push_unconfigured");
        }
        const target = yield* resolveBotAlert(sql, threadId, threads.getThreadShell(threadId));
        if ("errorCode" in target) return target;
        const { thread, runId, owner } = target;
        const now = yield* Clock.currentTimeMillis;
        const kind: Notification["kind"] = input.severity === "failure" ? "failed" : "completed";
        const sourceId = yield* hash(
          `bot-notify:${threadId}:${runId}:${String(now)}:${input.message}`,
        );
        const notice: Notification = {
          kind,
          environmentId,
          threadId,
          sourceId,
          at: now,
          attention: input.severity !== "info",
          customDetail: input.message,
          botRun: runId,
          ...(owner ? { botId: owner.id, ...(owner.name ? { botName: owner.name } : {}) } : {}),
        };
        yield* trackAlert(notice);
        return yield* registry
          .deliverBot(
            notice,
            Effect.succeed({ projectId: thread.projectId, title: thread.title }),
            (_context, previews) =>
              Effect.succeed(previews && owner?.name ? { project: "◇ " + owner.name } : {}),
          )
          .pipe(Effect.provideService(Digest.Digest, digest));
      },
      Effect.orElseSucceed(() => failedDelivery("push_store_error")),
    );
    if (config !== null) {
      const resetAlerts = yield* UsageResetAlerts;
      yield* forkParked(
        resetAlerts.alerts.pipe(
          Stream.runForEach((alert) =>
            registry
              .deliverReset(alert, environmentId)
              .pipe(Effect.catch(() => Effect.logWarning("Ultra push registry unavailable"))),
          ),
        ),
      );
      const delivered = new Map<AuthSessionId, { signature: string; time: number }>();
      const refresh = Effect.gen(function* () {
        const tags = (yield* settings.getSettings).watchedThreadTags;
        const enabled = Object.values(tags).some(Boolean);
        if (!enabled && !delivered.size) return;
        const devices = (yield* registry.read).filter((device) => device.tagWatch && device.rich);
        for (const id of delivered.keys())
          if (!devices.some((d) => d.sessionId === id)) delivered.delete(id);
        if (!devices.length) return;
        const now = yield* Clock.currentTimeMillis;
        const snapshot = enabled
          ? yield* threads.getAgentAwarenessSnapshot(undefined, {
              completedAfter: DateTime.formatIso(DateTime.makeUnsafe(now - 15 * 60_000)),
            })
          : { threads: [] };
        const state = watchedActivity(environmentId, snapshot.threads, tags, now);
        for (const device of devices) {
          const last = delivered.get(device.sessionId);
          const token =
            device.platform === "android"
              ? device.token
              : (device.activityToken ?? device.startToken);
          const start = device.platform === "ios" && !device.activityToken;
          if (!token || (!state.active && !last)) continue;
          const body = yield* encodeWatch(
            watchPreview(state, device.preferences.previews === true),
          );
          const signature = yield* hash(yield* encodeIdentity([token, environmentId, body]));
          const mode = watchMode(state, start, last, { signature, time: now });
          if (!mode) continue;
          if (!(yield* registry.active(device.sessionId, true))) continue;
          const latest = (yield* registry.read).find((d) => d.sessionId === device.sessionId);
          if (
            !latest ||
            latest.token !== device.token ||
            latest.preferences.previews !== device.preferences.previews ||
            latest.activityToken !== device.activityToken ||
            latest.startToken !== device.startToken ||
            !latest.tagWatch ||
            !latest.rich
          )
            continue;
          const eventId = yield* hash(signature + ":" + String(now));
          const status = yield* post({
            kind: "tagWatch",
            environmentId,
            token,
            platform: device.platform,
            deviceId: yield* hash(device.token),
            eventId,
            body,
            time: String(now),
            mode,
          }).pipe(
            Effect.timeout("12 seconds"),
            Effect.orElseSucceed(() => 503),
          );
          // A relay deployed before reports answers 400, and retrying sooner cannot change that.
          if (status === 204 || (mode === "report" && status === 400)) {
            // Idle is remembered so that a card token registered or lost later still gets reported.
            if (enabled || start) delivered.set(device.sessionId, { signature, time: now });
            else delivered.delete(device.sessionId);
          }
        }
      }).pipe(Effect.catch(() => Effect.logWarning("Ultra tag watch refresh failed")));
      const changes = threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" ||
            event.type === "runtime-request.updated" ||
            event.type.startsWith("thread."),
        ),
        Stream.merge(settings.streamChanges),
        Stream.debounce("1 second"),
      );
      yield* forkParked(
        changes.pipe(
          Stream.merge(Stream.tick("1 minute")),
          Stream.runForEach(() => refresh),
        ),
      );
      const home = NodeOS.homedir();
      const polls = yield* (yield* FileSystem.FileSystem)
        .readFileString((yield* Path.Path).join(home, ".ultra-push", "automation.json"))
        .pipe(
          Effect.flatMap(decodePolls),
          Effect.orElseSucceed(() => null),
        );
      const announce = yield* makeReleaseNotifier(store);
      if (threadAlerts !== null) {
        yield* forkParked(
          threads.streamDomainEvents.pipe(
            Stream.map(dismissal),
            Stream.filter((event) => event !== null),
            Stream.mapEffect(
              (event) =>
                (event.by === "settled"
                  ? settledItself(sql, event.threadId)
                  : Effect.succeed(false)
                ).pipe(
                  Effect.flatMap((itself) =>
                    itself ? Effect.succeed(false) : threadAlerts.dismiss(event),
                  ),
                  Effect.flatMap((shown) =>
                    shown ? registry.clear(event, environmentId) : Effect.void,
                  ),
                  Effect.catch(() => Effect.logWarning("Ultra thread alert not cleared")),
                ),
              { concurrency: 4 },
            ),
            Stream.runDrain,
          ),
        );
      }
      const currentThread = Effect.fn("UltraPush.currentThread")(function* (notice: Notification) {
        const thread = (yield* threads.getAgentAwarenessSnapshot(notice.threadId)).threads[0];
        if (
          !thread ||
          thread.archivedAt !== null ||
          isSnoozed(thread, yield* Clock.currentTimeMillis)
        )
          return null;
        const finished = notice.kind === "completed" || notice.kind === "failed";
        const closedItself =
          finished &&
          thread.settledOverride === "settled" &&
          (yield* settledItself(sql, notice.threadId));
        const phase = projectThreadAwarenessV2({
          environmentId,
          thread: closedItself ? { ...thread, settledOverride: null } : thread,
          project: { title: "" },
        })?.phase;
        if (notice.kind === "approval" || notice.kind === "question") {
          return thread.pendingRuntimeRequest?.id === notice.sourceId &&
            phase === (notice.kind === "approval" ? "waiting_for_approval" : "waiting_for_input")
            ? thread
            : null;
        }
        if (notice.kind === "progress") {
          const expected = notice.stage === "starting" ? "starting" : "running";
          return thread.activeRunId === notice.sourceId && phase === expected ? thread : null;
        }
        return thread.latestRunId === notice.sourceId && phase === notice.kind ? thread : null;
      });
      const sendNotice = (item: Notification, current: ReturnType<typeof currentThread>) =>
        deliverNotice(item, {
          current,
          devices: registry.read,
          skip:
            item.release || item.outcome || item.botId
              ? Effect.succeed(false)
              : isAgentFollowUp(sql, RunId.make(item.sourceId)),
          reply: threads
            .getThreadRecords(item.threadId, ["messages"], {
              messageRunIds: [RunId.make(item.sourceId)],
              messageRoles: ["assistant"],
              recentMessageLimit: 3,
            })
            .pipe(
              Effect.map(
                ({ messages }) =>
                  messages.findLast(
                    (message) =>
                      message.role === "assistant" &&
                      !message.streaming &&
                      message.runId === item.sourceId &&
                      message.text.trim() !== "",
                  )?.text ?? "",
              ),
            ),
          track: trackAlert,
          deliver: (alert, unread) =>
            registry.deliver(alert, unread, (context, previews) =>
              describe(alert, context, previews).pipe(Effect.orElseSucceed(() => ({}))),
            ),
        });
      yield* forkParked(
        Stream.tick("1 minute").pipe(
          Stream.runForEach(() =>
            remindWaiting(
              sql,
              store,
              Effect.fnUntraced(function* (request) {
                const notice: Notification = {
                  kind: request.kind === "user_input" ? "question" : "approval",
                  environmentId,
                  threadId: request.threadId,
                  sourceId: request.id,
                  resumable: request.resumable,
                  at: yield* Clock.currentTimeMillis,
                  reminder: true,
                };
                const waiting = currentThread(notice).pipe(
                  Effect.map((thread) =>
                    thread && waitsForUser(thread, request.kind) ? thread : null,
                  ),
                );
                if (!(yield* waiting)) return null;
                const alert = yield* resolveAutomaticNotice(sql, notice);
                return alert && sendNotice(alert, waiting);
              }),
            ).pipe(Effect.catch(() => Effect.logWarning("Ultra waiting reminders not checked"))),
          ),
        ),
      );
      yield* forkParked(
        threads.streamDomainEvents.pipe(
          Stream.map((event) => candidate(event, environmentId)),
          Stream.filter((notice) => notice !== null),
          Stream.mapEffect(
            (notice) => {
              const current = currentThread(notice);
              const send = (item: Notification) => sendNotice(item, current);
              return Effect.gen(function* () {
                if (polls && (notice.kind === "completed" || notice.kind === "progress")) {
                  const { turnItems } = yield* threads.getThreadRecords(
                    notice.threadId,
                    ["turnItems"],
                    {
                      turnItemRunId: RunId.make(notice.sourceId),
                      turnItemTypes: ["user_message"],
                    },
                  );
                  const prompt = turnItems.find(
                    (item) =>
                      item.type === "user_message" &&
                      item.runId === notice.sourceId &&
                      item.scheduledTaskId,
                  );
                  const channel = pollChannel(
                    notice.kind,
                    prompt?.type === "user_message" ? prompt.scheduledTaskId : undefined,
                    polls,
                  );
                  if (channel) {
                    if (channel === "upstream" || notice.kind === "progress") return;
                    const builds = yield* readReleaseBuilds(home, channel);
                    for (const release of builds) {
                      yield* announce(
                        release,
                        polls.baseline[release.platform],
                        send({ ...notice, release }),
                      );
                    }
                    return;
                  }
                }
                const watched = watches?.find(notice.threadId, notice.sourceId);
                if (watched && (notice.kind === "completed" || notice.kind === "failed")) {
                  const { turnItems, messages } = yield* threads.getThreadRecords(
                    notice.threadId,
                    ["turnItems", "messages"],
                    {
                      messageRunIds: [watched.runId],
                      messageRoles: ["assistant"],
                      recentMessageLimit: 3,
                      turnItemRunId: watched.runId,
                      turnItemTypes: ["command_execution"],
                    },
                  );
                  const outcome = yield* resolveOutcome(
                    watched,
                    turnItems.filter((item) => item.type === "command_execution"),
                    hash,
                    notice.kind,
                  );
                  const report = messages.findLast(
                    (message) =>
                      message.runId === watched.runId &&
                      message.role === "assistant" &&
                      !message.streaming,
                  );
                  yield* send({
                    ...notice,
                    ...(report ? { proofMessageId: report.id } : {}),
                    kind: outcome.status === "passed" ? "completed" : "failed",
                    outcome,
                  });
                  return;
                }
                const alert = yield* resolveAutomaticNotice(sql, notice);
                if (alert) yield* send(alert);
              }).pipe(Effect.catch(() => Effect.logWarning("Ultra push registry unavailable")));
            },
            { concurrency: 4 },
          ),
          Stream.runDrain,
        ),
      );
    }
    return UltraPush.of({
      configured: config !== null,
      questionContext: Effect.fn("UltraPush.questionContext")((input) =>
        readQuestionContext(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => null),
        ),
      ),
      watch,
      recheck,
      botAction,
      notifyBot,
      register: registry.register,
      unregister: registry.unregister,
    });
  }),
);
