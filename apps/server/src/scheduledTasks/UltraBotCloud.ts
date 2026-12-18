import type { ScheduledTaskSchedule, UltraBotCloudMode } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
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
const MAX_CONFIG_BYTES = 8192;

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

export interface CloudPollRequest {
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
  kind: Schema.Literals(["scheduled", "webhook"]),
  scheduledFor: Schema.String,
  attempt: Schema.Int,
  leaseToken: Schema.String,
  leaseExpiresAt: Schema.String,
  webhook: Schema.optional(CloudWebhookPayload),
});
export type CloudPollDispatch = typeof CloudPollDispatch.Type;

const CloudPollResponse = Schema.Struct({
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
  options?: { readonly allowIsolatedLoopback?: boolean },
): UltraBotCloudClient {
  if (!isTrustedCloudGatewayOrigin(config.origin, options)) {
    throw new Error("Untrusted Ultra Bot cloud gateway origin.");
  }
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
        Effect.timeout("12 seconds"),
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
