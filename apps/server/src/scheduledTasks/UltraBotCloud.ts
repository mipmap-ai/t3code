import type { ScheduledTaskSchedule, UltraBotCloudMode } from "@t3tools/contracts/scheduledTask";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

export const CLOUD_CONFIG_FILENAME = "ultra-bot-cloud.json";
const CLOUD_CONFIG_ENV_VAR = "ULTRA_BOTS_CLOUD_CONFIG";
const CLOUD_GATEWAY_PATH_PREFIX = "/.well-known/ultra-bots";

const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const MAX_CONFIG_BYTES = 8192;

const CLOUD_MAX_BOT_NAME_LENGTH = 160;
const CLOUD_MAX_TRIGGER_TITLE_LENGTH = 200;
export const CLOUD_MAX_BOTS_PER_SYNC = 200;
export const CLOUD_MAX_TRIGGERS_PER_SYNC = 500;
export const CLOUD_MAX_HOST_API_BYTES = 256 * 1024;
const CLOUD_MIN_INTERVAL_MS = 60_000;
const CLOUD_MAX_INTERVAL_MS = 366 * 24 * 60 * 60_000;
const CLOUD_MAX_WEBHOOK_SECRET_LENGTH = 4096;
const CLOUD_MAX_DEDUPE_PLACEHOLDERS = 16;

const SAFE_CLOUD_ID_RE = /^[^\s\p{Cc}\p{Cs}]{1,256}$/u;
const CONTROL_OR_SURROGATE_RE = /[\p{Cc}\p{Cs}]/u;
const WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}\p{Cs}]/u;
const ISO_WITH_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const YEAR_0000 = Date.parse("0000-01-01T00:00:00Z");
const YEAR_10000 = Date.parse("+010000-01-01T00:00:00Z");
const TIME_OF_DAY_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const FILTER_PATH_RE = /^(body|headers|query)(\.|$)/;
const DEDUPE_PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;
const FORBIDDEN_SIGNATURE_HEADERS: ReadonlySet<string> = new Set([
  "api-key",
  "authorization",
  "cookie",
  "proxy-authorization",
  "referer",
  "referrer",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

export function isSafeCloudId(value: string): boolean {
  return SAFE_CLOUD_ID_RE.test(value);
}

function isBoundedCloudText(value: string, maxLen: number): boolean {
  return value.length <= maxLen && !CONTROL_OR_SURROGATE_RE.test(value) && value.trim().length > 0;
}

export function isValidCloudTimeZone(timeZone: string): boolean {
  if (timeZone.length === 0 || timeZone.length > 128 || CONTROL_OR_SURROGATE_RE.test(timeZone)) {
    return false;
  }
  try {
    return Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}

export function cloudSyncPayloadByteLength(payload: CloudSyncRequest): number {
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

function isCloudIsoWithOffset(value: string): boolean {
  const match = ISO_WITH_OFFSET_RE.exec(value);
  const time = Date.parse(value);
  if (!match || !(time >= YEAR_0000 && time < YEAR_10000)) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

function isValidCloudDedupeTemplate(template: string): boolean {
  if (template.length === 0 || template.length > 512) return false;
  const matches = [...template.matchAll(DEDUPE_PLACEHOLDER_RE)];
  if (matches.length === 0 || matches.length > CLOUD_MAX_DEDUPE_PLACEHOLDERS) return false;
  let wholePayloadCount = 0;
  for (const [, expression] of matches) {
    const trimmed = expression?.trim() ?? "";
    if (!/^(?:(?:body|headers|query)(?:\.\s*[^.\s][^.]*)*|request)$/.test(trimmed)) return false;
    if (trimmed === "body" || trimmed === "request") {
      wholePayloadCount += 1;
      if (wholePayloadCount > 1) return false;
    }
  }
  const remainder = template.replace(DEDUPE_PLACEHOLDER_RE, "");
  return !remainder.includes("{{") && !remainder.includes("}}");
}

function validateCloudSchedule(schedule: ScheduledTaskSchedule): string | null {
  if (schedule.type === "interval") {
    if (
      !Number.isSafeInteger(schedule.everyMs) ||
      schedule.everyMs < CLOUD_MIN_INTERVAL_MS ||
      schedule.everyMs > CLOUD_MAX_INTERVAL_MS
    ) {
      return "Cloud interval schedule must be between 1 minute and 366 days.";
    }
    return null;
  }
  if (schedule.type === "once") {
    return isCloudIsoWithOffset(schedule.runAt)
      ? null
      : "Cloud one-time schedule has an invalid runAt timestamp.";
  }
  if (schedule.type === "fixed_time") {
    if (!TIME_OF_DAY_RE.test(schedule.timeOfDay.trim())) {
      return "Cloud fixed-time schedule has an invalid timeOfDay.";
    }
    if (
      schedule.weekdays !== undefined &&
      (schedule.weekdays.length > 7 ||
        !schedule.weekdays.every((d) => Number.isSafeInteger(d) && d >= 0 && d <= 6))
    ) {
      return "Cloud fixed-time schedule has invalid weekdays.";
    }
    return null;
  }
  if (schedule.type === "event") {
    if (schedule.ref !== undefined && !isBoundedCloudText(schedule.ref, 1024)) {
      return "Cloud event ref must be 1-1024 characters without control characters.";
    }
    return null;
  }
  if (schedule.signature != null) {
    const header = schedule.signature.header.trim();
    const normalizedHeader = header.toLowerCase();
    if (
      !HEADER_TOKEN_RE.test(header) ||
      FORBIDDEN_SIGNATURE_HEADERS.has(normalizedHeader) ||
      normalizedHeader.startsWith("x-t3-relay-")
    ) {
      return "Cloud webhook signature header is not permitted.";
    }
    if (schedule.signature.prefix.length > 64) {
      return "Cloud webhook signature prefix exceeds 64 characters.";
    }
  }
  if (
    schedule.maxDeliveryAgeMinutes != null &&
    (!Number.isSafeInteger(schedule.maxDeliveryAgeMinutes) ||
      schedule.maxDeliveryAgeMinutes < 1 ||
      schedule.maxDeliveryAgeMinutes > 24 * 60)
  ) {
    return "Cloud webhook maxDeliveryAgeMinutes must be between 1 and 1440.";
  }
  if (schedule.dedupe !== undefined) {
    if (
      schedule.dedupe.replayKey !== undefined &&
      !isValidCloudDedupeTemplate(schedule.dedupe.replayKey)
    ) {
      return "Cloud webhook replayKey template is invalid or too long.";
    }
    if (
      schedule.dedupe.coalesceKey !== undefined &&
      !isValidCloudDedupeTemplate(schedule.dedupe.coalesceKey)
    ) {
      return "Cloud webhook coalesceKey template is invalid or too long.";
    }
    if (
      schedule.dedupe.coalesceWindowSeconds !== undefined &&
      (!Number.isSafeInteger(schedule.dedupe.coalesceWindowSeconds) ||
        schedule.dedupe.coalesceWindowSeconds < 10 ||
        schedule.dedupe.coalesceWindowSeconds > 3600)
    ) {
      return "Cloud webhook coalesceWindowSeconds must be between 10 and 3600.";
    }
  }
  if (schedule.filters !== undefined) {
    if (schedule.filters.length > 16) {
      return "Cloud webhook supports at most 16 filters.";
    }
    for (const filter of schedule.filters) {
      if (
        filter.path.length > 256 ||
        CONTROL_OR_SURROGATE_RE.test(filter.path) ||
        !FILTER_PATH_RE.test(filter.path)
      ) {
        return "Cloud webhook filter path is invalid or exceeds 256 characters.";
      }
      if (filter.op === "in") {
        if (
          filter.value.length === 0 ||
          filter.value.length > 64 ||
          !filter.value.every((v) => v.length > 0 && v.length <= 256)
        ) {
          return "Cloud webhook 'in' filter values are invalid or exceed length limits.";
        }
      } else if (filter.op !== "exists" && filter.value.length > 512) {
        return "Cloud webhook filter value exceeds 512 characters.";
      }
    }
  }
  return null;
}

export function validateCloudSyncBot(bot: {
  readonly botId: string;
  readonly name: string;
  readonly cloudMode: UltraBotCloudMode;
}): string | null {
  if (!isSafeCloudId(bot.botId)) {
    return "Cloud Bot ID contains unsupported characters or exceeds 256 characters.";
  }
  if (!isBoundedCloudText(bot.name, CLOUD_MAX_BOT_NAME_LENGTH)) {
    return `Cloud Bot name must be 1-${CLOUD_MAX_BOT_NAME_LENGTH} characters without control characters.`;
  }
  if (bot.cloudMode !== "pinned" && bot.cloudMode !== "any") {
    return "Invalid cloud mode.";
  }
  return null;
}

export function validateCloudSyncTrigger(trigger: {
  readonly taskId: string;
  readonly botId: string;
  readonly title: string;
  readonly timeZone: string;
  readonly schedule: ScheduledTaskSchedule;
  readonly webhookToken?: string | null;
  readonly webhookSecret?: string | null;
}): string | null {
  if (!isSafeCloudId(trigger.taskId) || !isSafeCloudId(trigger.botId)) {
    return "Cloud trigger or Bot ID contains unsupported characters or exceeds 256 characters.";
  }
  if (!isBoundedCloudText(trigger.title, CLOUD_MAX_TRIGGER_TITLE_LENGTH)) {
    return `Cloud trigger title must be 1-${CLOUD_MAX_TRIGGER_TITLE_LENGTH} characters without control characters.`;
  }
  if (!isValidCloudTimeZone(trigger.timeZone)) {
    return "Cloud trigger timeZone is invalid.";
  }
  const scheduleError = validateCloudSchedule(trigger.schedule);
  if (scheduleError !== null) return scheduleError;
  if (
    trigger.webhookToken !== undefined &&
    trigger.webhookToken !== null &&
    (trigger.webhookToken.length < 16 ||
      trigger.webhookToken.length > 512 ||
      WHITESPACE_OR_CONTROL_RE.test(trigger.webhookToken))
  ) {
    return "Cloud webhook token is invalid.";
  }
  if (
    trigger.webhookSecret !== undefined &&
    trigger.webhookSecret !== null &&
    trigger.webhookSecret.length > CLOUD_MAX_WEBHOOK_SECRET_LENGTH
  ) {
    return `Cloud webhook signing secret exceeds ${CLOUD_MAX_WEBHOOK_SECRET_LENGTH} characters.`;
  }
  if (
    trigger.schedule.type === "webhook" &&
    trigger.schedule.signature != null &&
    (typeof trigger.webhookSecret !== "string" || trigger.webhookSecret.length === 0)
  ) {
    return "Cloud webhook signature check requires a signing secret.";
  }
  return null;
}

/**
 * Restricts host origins to trusted HTTPS `*.ts.net` private Tailscale gateways mounted at
 * `/.well-known/ultra-bots` (e.g. `https://<name>.<tailnet>.ts.net:9443/.well-known/ultra-bots`).
 * Direct Worker URLs and non-Tailscale origins fail closed with no fallback.
 */
function isTrustedCloudGatewayOrigin(
  origin: string,
  options?: { readonly allowIsolatedLoopback?: boolean },
): boolean {
  if (
    origin.includes("?") ||
    origin.includes("#") ||
    origin.includes("%") ||
    origin.includes("..") ||
    origin.endsWith("/")
  )
    return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== CLOUD_GATEWAY_PATH_PREFIX
  ) {
    return false;
  }
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith(".ts.net")) {
    const prefix = host.slice(0, -".ts.net".length);
    const labels = prefix.split(".");
    // Tailscale MagicDNS hostnames always have <node>.<tailnet>.ts.net (>= 2 labels before .ts.net).
    return (
      labels.length >= 2 &&
      labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    );
  }
  if (options?.allowIsolatedLoopback === true) {
    return host === "127.0.0.1" || host === "localhost";
  }
  return false;
}

const CloudConfigFile = Schema.Struct({
  origin: Schema.String.check(Schema.isMaxLength(256)),
  secret: Schema.String.check(Schema.isPattern(/^[!-~]{32,512}$/)),
  environmentId: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/))),
  hostId: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/))),
  pollIntervalMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 5_000, maximum: 300_000 })),
  ),
  leaseMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 30_000, maximum: 600_000 })),
  ),
});
const decodeCloudConfigFile = Schema.decodeEffect(Schema.fromJsonString(CloudConfigFile));

interface ResolvedCloudConfig {
  readonly origin: string;
  readonly hostId: string;
  readonly environmentId: string;
  readonly secret: string;
  readonly pollIntervalMs: number;
  readonly leaseMs: number;
}

interface CloudSyncBot {
  readonly botId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly cloudMode: UltraBotCloudMode;
  readonly recreate?: boolean;
}

export interface CloudSyncTrigger {
  readonly taskId: string;
  readonly botId: string;
  readonly title: string;
  readonly enabled: boolean;
  readonly timeZone: string;
  readonly schedule: ScheduledTaskSchedule;
  readonly webhookToken?: string | null;
  readonly webhookTokenRotated?: boolean;
  readonly webhookSecret?: string | null;
  readonly webhookSecretChanged?: boolean;
  readonly recreate?: boolean;
}

export interface CloudSyncRequest {
  readonly partialInventory?: boolean;
  readonly environmentId: string;
  readonly timeZone: string;
  readonly bots: ReadonlyArray<CloudSyncBot>;
  readonly triggers: ReadonlyArray<CloudSyncTrigger>;
  readonly deletedBotIds?: ReadonlyArray<string>;
  readonly deletedTaskIds?: ReadonlyArray<string>;
  readonly unlinkedBotIds?: ReadonlyArray<string>;
}

const CloudSyncResponse = Schema.Struct({
  ok: Schema.Boolean,
  serverTimeMs: Schema.Number,
  triggers: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      nextRunAt: Schema.NullOr(Schema.String),
    }),
  ),
  rejectedBotIds: Schema.optional(Schema.Array(Schema.String)),
  rejectedTaskIds: Schema.optional(Schema.Array(Schema.String)),
});
type CloudSyncResponse = typeof CloudSyncResponse.Type;

const EventSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/i));
const EventQuantity = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const CloudEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("git.remote_ref.updated"),
    ref: Schema.String,
    previousSha: EventSha,
    sha: EventSha,
  }),
  Schema.Struct({
    type: Schema.Literal("host.disk.low"),
    startedAt: EventQuantity,
    level: Schema.Literals(["elevated", "severe"]),
    freeBytes: Schema.NullOr(EventQuantity),
    recoveryBytes: Schema.NullOr(EventQuantity),
  }),
]);
export type CloudEvent = typeof CloudEvent.Type;
const PendingEvent = Schema.fromJsonString(
  Schema.Struct({ event: CloudEvent, observedAt: Schema.Number }),
);
export const decodePendingEvent = Schema.decodeUnknownOption(PendingEvent);
export const encodePendingEvent = Schema.encodeSync(PendingEvent);
export interface CloudEventReport {
  readonly taskId: string;
  readonly botId: string;
  readonly event: CloudEvent;
}

export interface CloudPollRequest {
  readonly underPressure?: boolean;
  readonly eventReports?: ReadonlyArray<CloudEventReport>;
  readonly environmentId: string;
  readonly timeZone: string;
  readonly eligibleBotIds: ReadonlyArray<string>;
  readonly eligibleTaskIds: ReadonlyArray<string>;
  readonly maxClaims: number;
  readonly leaseMs: number;
}

const CloudWebhookPayload = Schema.Struct({
  deliveryId: Schema.String,
  method: Schema.String,
  path: Schema.String,
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  bodyBase64: Schema.String,
  receivedAt: Schema.String,
  signatureVerified: Schema.Boolean,
});

const CloudPollDispatch = Schema.Struct({
  dispatchId: Schema.String,
  taskId: Schema.String,
  botId: Schema.String,
  kind: Schema.Literals(["scheduled", "webhook", "event"]),
  event: Schema.optional(CloudEvent),
  scheduledFor: Schema.String,
  attempt: Schema.Int,
  leaseToken: Schema.String,
  leaseExpiresAt: Schema.String,
  webhook: Schema.optional(CloudWebhookPayload),
});
export type CloudPollDispatch = typeof CloudPollDispatch.Type;

const CloudPollResponse = Schema.Struct({
  deferredReports: Schema.optional(Schema.Array(Schema.Int)),
  serverTimeMs: Schema.Number,
  dispatches: Schema.Array(CloudPollDispatch),
});
type CloudPollResponse = typeof CloudPollResponse.Type;

export type CloudAckOutcome =
  | "succeeded"
  | "failed"
  | "skipped"
  | "expired"
  | "disabled"
  | "filtered"
  | "duplicate";

export interface CloudAckRequest {
  readonly dispatchId: string;
  readonly leaseToken: string;
  readonly outcome: CloudAckOutcome;
  readonly error?: string | null;
}

export interface CloudNackRequest {
  readonly dispatchId: string;
  readonly leaseToken: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly error?: string | null;
}

interface CloudRenewRequest {
  readonly commit?: boolean;
  readonly dispatchId: string;
  readonly leaseToken: string;
  readonly leaseMs?: number;
}

export class UltraBotCloudError extends Schema.TaggedError<UltraBotCloudError>()(
  "UltraBotCloudError",
  {
    operation: Schema.Literals(["sync", "poll", "ack", "nack", "renew"]),
    status: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? `Ultra Bot cloud ${this.operation} failed.`
      : `Ultra Bot cloud ${this.operation} failed with status ${this.status}.`;
  }
}

export const isUltraBotCloudError = Schema.is(UltraBotCloudError);

/**
 * Returns true when the Worker authoritatively rejected a dispatch lease (4xx other than
 * timeout 408 / rate-limit 429), meaning the lease is definitively lost and must be fenced.
 */
export function isAuthoritativeLeaseRejection(error: UltraBotCloudError): boolean {
  return (
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

export interface UltraBotCloudClient {
  readonly origin: string;
  readonly hostId: string;
  readonly environmentId: string;
  readonly pollIntervalMs: number;
  readonly leaseMs: number;
  readonly sync: (
    payload: CloudSyncRequest,
  ) => Effect.Effect<CloudSyncResponse, UltraBotCloudError>;
  readonly poll: (
    payload: CloudPollRequest,
  ) => Effect.Effect<CloudPollResponse, UltraBotCloudError>;
  readonly ack: (payload: CloudAckRequest) => Effect.Effect<void, UltraBotCloudError>;
  readonly nack: (payload: CloudNackRequest) => Effect.Effect<void, UltraBotCloudError>;
  readonly renew: (payload: CloudRenewRequest) => Effect.Effect<void, UltraBotCloudError>;
}

export class UltraBotCloud extends Context.Reference<UltraBotCloudClient | null>(
  "t3/scheduledTasks/UltraBotCloud",
  {
    defaultValue: () => null,
  },
) {}

const decodeSyncResponse = Schema.decodeUnknownEffect(CloudSyncResponse);
const decodePollResponse = Schema.decodeUnknownEffect(CloudPollResponse);
const HOST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function sanitizeCloudErrorMessage(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/[\p{Cc}\p{Cs}]+/gu, " ")
    .trim()
    .slice(0, 250);
}

/**
 * Loads the mode-0600 profile-scoped cloud operator config. Fails closed (returns null)
 * on missing file, unsafe permissions, symlink races, untrusted origins, schema errors,
 * or environmentId mismatch.
 */
export const loadCloudConfig = Effect.fn("UltraBotCloud.loadCloudConfig")(function* (input: {
  readonly secretsDir: string;
  readonly environmentId: string;
  readonly envConfigPath?: string | undefined;
  readonly allowIsolatedLoopback?: boolean | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const override = input.envConfigPath?.trim();
  const configPath =
    override && override.length > 0 ? override : path.join(input.secretsDir, CLOUD_CONFIG_FILENAME);

  const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return null;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const before = yield* fs.lstat(configPath);
      if (before.type !== "File") {
        yield* Effect.logWarning("Ultra Bot cloud config is not a regular file; cloud disabled.");
        return null;
      }
      const file = yield* fs.open(configPath);
      const info = yield* file.stat;
      if (
        info.type !== "File" ||
        Option.isNone(info.uid) ||
        info.uid.value !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        Number(info.size) > MAX_CONFIG_BYTES ||
        info.dev !== before.dev ||
        Option.getOrUndefined(info.ino) !== Option.getOrUndefined(before.ino)
      ) {
        yield* Effect.logWarning(
          "Ultra Bot cloud config failed ownership or mode-0600 verification; cloud disabled.",
        );
        return null;
      }
      const bytes = yield* file.readAlloc(MAX_CONFIG_BYTES);
      if (Option.isNone(bytes)) return null;
      const decoded = yield* decodeCloudConfigFile(new TextDecoder().decode(bytes.value));
      if (
        !isTrustedCloudGatewayOrigin(decoded.origin, {
          allowIsolatedLoopback: input.allowIsolatedLoopback === true,
        })
      ) {
        yield* Effect.logWarning(
          "Ultra Bot cloud config origin must be an HTTPS *.ts.net Tailscale gateway at /.well-known/ultra-bots; cloud disabled.",
        );
        return null;
      }
      if (decoded.environmentId !== undefined && decoded.environmentId !== input.environmentId) {
        yield* Effect.logWarning(
          "Ultra Bot cloud config environmentId does not match active profile; cloud disabled.",
        );
        return null;
      }
      const hostId = decoded.hostId ?? input.environmentId;
      if (!HOST_ID_RE.test(hostId)) {
        yield* Effect.logWarning("Ultra Bot cloud hostId is invalid; cloud disabled.");
        return null;
      }
      return {
        origin: decoded.origin,
        hostId,
        environmentId: input.environmentId,
        secret: decoded.secret,
        pollIntervalMs: decoded.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        leaseMs: decoded.leaseMs ?? DEFAULT_LEASE_MS,
      } satisfies ResolvedCloudConfig;
    }),
  ).pipe(
    Effect.catch(() =>
      Effect.logWarning("Ultra Bot cloud config could not be loaded; cloud disabled.").pipe(
        Effect.as(null),
      ),
    ),
  );
});

export function makeClient(
  config: ResolvedCloudConfig,
  httpClient: HttpClient.HttpClient,
  options?: {
    readonly allowIsolatedLoopback?: boolean;
    readonly requestTimeoutMs?: number;
  },
): UltraBotCloudClient {
  if (!isTrustedCloudGatewayOrigin(config.origin, options)) {
    throw new Error("Untrusted Ultra Bot cloud gateway origin.");
  }
  const requestTimeout = Duration.millis(options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const postJson = <A>(
    operation: UltraBotCloudError["operation"],
    pathname: string,
    body: unknown,
    decode?: (value: unknown) => Effect.Effect<A, unknown>,
  ): Effect.Effect<A, UltraBotCloudError> =>
    httpClient
      .execute(
        HttpClientRequest.post(`${config.origin}${pathname}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${config.secret}`),
          HttpClientRequest.setHeader("x-ultra-host-id", config.hostId),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError((cause) => new UltraBotCloudError({ operation, cause })),
        Effect.flatMap((response) => {
          if (response.status < 200 || response.status >= 300) {
            return Effect.fail(new UltraBotCloudError({ operation, status: response.status }));
          }
          if (!decode) return Effect.succeed(undefined as A);
          return response.json.pipe(
            Effect.flatMap(decode),
            Effect.mapError((cause) => new UltraBotCloudError({ operation, cause })),
          );
        }),
        Effect.timeout(requestTimeout),
        Effect.mapError((cause) =>
          isUltraBotCloudError(cause) ? cause : new UltraBotCloudError({ operation, cause }),
        ),
      );

  return {
    origin: config.origin,
    hostId: config.hostId,
    environmentId: config.environmentId,
    pollIntervalMs: config.pollIntervalMs,
    leaseMs: config.leaseMs,
    sync: Effect.fn("UltraBotCloud.sync")((payload: CloudSyncRequest) =>
      postJson("sync", "/v1/hosts/sync", payload, decodeSyncResponse),
    ),
    poll: Effect.fn("UltraBotCloud.poll")((payload: CloudPollRequest) =>
      postJson("poll", "/v1/hosts/poll", payload, decodePollResponse),
    ),
    ack: Effect.fn("UltraBotCloud.ack")((payload: CloudAckRequest) =>
      postJson<void>("ack", "/v1/hosts/ack", payload),
    ),
    nack: Effect.fn("UltraBotCloud.nack")((payload: CloudNackRequest) =>
      postJson<void>("nack", "/v1/hosts/nack", payload),
    ),
    renew: Effect.fn("UltraBotCloud.renew")((payload: CloudRenewRequest) =>
      postJson<void>("renew", "/v1/hosts/renew", payload),
    ),
  };
}

const cloudConfigEnvOverride = Config.String(CLOUD_CONFIG_ENV_VAR).pipe(Config.withDefault(""));

export const layer = Layer.effect(
  UltraBotCloud,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const httpClient = yield* HttpClient.HttpClient;
    const environmentId = yield* environment.getEnvironmentId;
    const envConfigPath = yield* cloudConfigEnvOverride;
    const resolved = yield* loadCloudConfig({
      secretsDir: serverConfig.secretsDir,
      environmentId,
      envConfigPath: envConfigPath || undefined,
    });
    if (resolved === null) return null;
    return makeClient(resolved, httpClient);
  }).pipe(Effect.orElseSucceed(() => null)),
);
