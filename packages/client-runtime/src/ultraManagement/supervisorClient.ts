// Talks to the host's supervisor directly over HTTPS, so it still works when the backend's RPC
// socket hangs. Each request carries a proof signed by this device's enrolled management key.
import {
  ULTRA_MANAGEMENT_PATH_PREFIX,
  ULTRA_MANAGEMENT_PROOF_HEADER,
  ULTRA_MANAGEMENT_PROOF_TYPE,
  ULTRA_RESTART_NOW_CONFIRMATION,
  ULTRA_ROLLBACK_CONFIRMATION,
  UltraSupervisorErrorBody,
  UltraSupervisorRestartResult,
  UltraSupervisorStatus,
  type UltraRestartMode,
  ultraEnrollmentProofUrl,
} from "@t3tools/contracts/ultraServerDashboard";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { createProof, type DpopProofKey } from "../relay/dpopProof.ts";

const utf8 = (value: string) => new TextEncoder().encode(value);
const segment = (value: unknown) => Base64Url.encode(utf8(JSON.stringify(value)));
const sha256 = (data: Uint8Array) =>
  Effect.flatMap(Digest.Digest, (digest) => digest.digest(Digest.sha256, data)).pipe(
    Effect.map(Base64Url.encode),
  );

/** Proof that this device holds `key`, sent with `ultraManagementEnroll`. */
export const createUltraEnrollmentProof = (input: {
  readonly key: DpopProofKey;
  readonly environmentId: string;
}) =>
  createProof({
    method: "POST",
    url: ultraEnrollmentProofUrl(input.environmentId),
    key: input.key,
  });

/** A per-request supervisor proof; `bh` binds the body so a captured proof cannot carry another. */
const createUltraManagementProof = Effect.fn("UltraManagement.createProof")(function* (input: {
  readonly key: DpopProofKey;
  readonly environmentId: string;
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly body?: Uint8Array;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const url = new URL(input.url);
  url.search = "";
  url.hash = "";
  const header = segment({
    typ: ULTRA_MANAGEMENT_PROOF_TYPE,
    alg: "ES256",
    jwk: input.key.publicJwk,
  });
  const payload = segment({
    htm: input.method,
    htu: url.toString(),
    iat: Math.floor((yield* Clock.currentTimeMillis) / 1000),
    jti: yield* random.uuidV4(),
    env: input.environmentId,
    ...(input.body === undefined ? {} : { bh: yield* sha256(input.body) }),
  });
  const signature = yield* input.key.sign(utf8(`${header}.${payload}`));
  return `${header}.${payload}.${Base64Url.encode(signature)}`;
});

export const UltraSupervisorErrorReason = Schema.Literals([
  "not-configured",
  "unauthorized",
  "forbidden",
  "conflict",
  "rate-limited",
  "starting",
  "unreachable",
  "bad-response",
]);
export type UltraSupervisorErrorReason = typeof UltraSupervisorErrorReason.Type;

export class UltraSupervisorError extends Schema.TaggedError<UltraSupervisorError>()(
  "UltraSupervisorError",
  {
    reason: UltraSupervisorErrorReason,
    /** Set for `conflict`, such as `rollback-incompatible`. */
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface UltraSupervisorTarget {
  /** The environment's direct HTTPS base URL. Null for a relay-only connection, which cannot reach it. */
  readonly httpBaseUrl: string | null;
  readonly environmentId: string;
  readonly key: DpopProofKey;
}

const TIMEOUT = "5 seconds";
/** Comfortably above a full status report (50 capped events); anything larger is not the supervisor. */
export const ULTRA_SUPERVISOR_MAX_RESPONSE_BYTES = 256 * 1024;
const decodeError = Schema.decodeUnknownOption(UltraSupervisorErrorBody);
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// The proof rides in a header; a redirect or ambient cookie must never carry it elsewhere.
const LOCKED_FETCH: globalThis.RequestInit = { credentials: "omit", redirect: "error" };

const DESKTOP_BACKEND_PORT = "3773";
const DESKTOP_SUPERVISOR_PORT = "3775";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The supervisor's URL for an environment base URL, or null when it must not be called.
 * Private HTTPS mounts it on the same origin. A direct loopback connection to the default backend
 * port reaches the supervisor on its own loopback port, since nothing proxies it there.
 * Plain HTTP to any other host would expose the proof, so it fails closed.
 */
export function ultraSupervisorUrl(httpBaseUrl: string, path: string): URL | null {
  let url: URL;
  try {
    url = new URL(httpBaseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") {
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
    if (url.hostname === "127.0.0.1" && url.port === DESKTOP_BACKEND_PORT) {
      url.port = DESKTOP_SUPERVISOR_PORT;
    }
  }
  url.username = "";
  url.password = "";
  url.pathname = `${ULTRA_MANAGEMENT_PATH_PREFIX}${path}`;
  url.search = "";
  url.hash = "";
  return url;
}

const statusReason = (status: number): UltraSupervisorErrorReason | null => {
  if (status === 404) return "not-configured";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 429) return "rate-limited";
  if (status === 503) return "starting";
  return status >= 200 && status < 300 ? null : "bad-response";
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const call = Effect.fn("UltraSupervisor.call")(function* <A, I>(
  target: UltraSupervisorTarget,
  method: "GET" | "POST",
  path: string,
  schema: Schema.Codec<A, I>,
  body?: unknown,
) {
  const url = target.httpBaseUrl === null ? null : ultraSupervisorUrl(target.httpBaseUrl, path);
  if (url === null) {
    return yield* new UltraSupervisorError({ reason: "not-configured" });
  }
  const bytes =
    body === undefined
      ? undefined
      : utf8(
          yield* encodeJson(body).pipe(
            Effect.mapError((cause) => new UltraSupervisorError({ reason: "bad-response", cause })),
          ),
        );
  const proof = yield* createUltraManagementProof({
    key: target.key,
    environmentId: target.environmentId,
    method,
    url: url.toString(),
    ...(bytes === undefined ? {} : { body: bytes }),
  }).pipe(Effect.mapError((cause) => new UltraSupervisorError({ reason: "unauthorized", cause })));
  const http = yield* HttpClient.HttpClient;
  let request = (method === "GET" ? HttpClientRequest.get : HttpClientRequest.post)(
    url.toString(),
  ).pipe(HttpClientRequest.setHeader(ULTRA_MANAGEMENT_PROOF_HEADER, proof));
  if (bytes !== undefined) {
    request = HttpClientRequest.bodyUint8Array(request, bytes, "application/json");
  }
  const { status, json } = yield* Effect.gen(function* () {
    const response = yield* http.execute(request);
    const text = yield* readBounded(response.stream);
    return { status: response.status, json: text === null ? null : decodeJsonText(text) };
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, LOCKED_FETCH),
    Effect.timeout(TIMEOUT),
    Effect.mapError((cause) => new UltraSupervisorError({ reason: "unreachable", cause })),
  );
  const reason = statusReason(status);
  if (reason !== null) {
    const parsed = json?._tag === "Some" ? decodeError(json.value) : decodeError(null);
    return yield* new UltraSupervisorError({
      reason,
      ...(parsed._tag === "Some" && parsed.value.reason !== undefined
        ? { detail: parsed.value.reason }
        : {}),
    });
  }
  if (json === null || json._tag === "None") {
    return yield* new UltraSupervisorError({ reason: "bad-response" });
  }
  const decoded = yield* Schema.decodeUnknownEffect(schema)(json.value).pipe(
    Effect.mapError((cause) => new UltraSupervisorError({ reason: "bad-response", cause })),
  );
  // A report about another host must not drive this one's controls.
  if (reportedEnvironmentId(decoded) !== target.environmentId) {
    return yield* new UltraSupervisorError({
      reason: "bad-response",
      detail: "environment-mismatch",
    });
  }
  return decoded;
});

const reportedEnvironmentId = (value: unknown): unknown => {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { readonly environmentId?: unknown; readonly status?: unknown };
  return "environmentId" in record ? record.environmentId : reportedEnvironmentId(record.status);
};

/** Null when the body exceeds the cap, so an oversized reply is never buffered in full. */
const readBounded = (body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>) =>
  body.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
      (acc, chunk) => {
        const size = acc.size + chunk.byteLength;
        if (size > ULTRA_SUPERVISOR_MAX_RESPONSE_BYTES) return Effect.fail(new OversizedBody());
        acc.chunks.push(chunk);
        return Effect.succeed({ chunks: acc.chunks, size });
      },
    ),
    Effect.map(({ chunks, size }) => {
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(bytes);
    }),
    Effect.catchTags({ OversizedBody: () => Effect.succeed(null) }),
  );

class OversizedBody extends Schema.TaggedError<OversizedBody>()("OversizedBody", {}) {}

const requestId = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

export const supervisorStatus = Effect.fn("UltraSupervisor.status")(function* (
  target: UltraSupervisorTarget,
) {
  return yield* call(target, "GET", "/status", UltraSupervisorStatus);
});

export const supervisorRestart = Effect.fn("UltraSupervisor.restart")(function* (
  target: UltraSupervisorTarget,
  mode: UltraRestartMode,
) {
  return yield* call(target, "POST", "/restart", UltraSupervisorRestartResult, {
    requestId: yield* requestId,
    mode,
    ...(mode === "now" ? { confirmation: ULTRA_RESTART_NOW_CONFIRMATION } : {}),
  });
});

export const supervisorCancelRestart = Effect.fn("UltraSupervisor.cancelRestart")(function* (
  target: UltraSupervisorTarget,
) {
  return yield* call(target, "POST", "/restart/cancel", UltraSupervisorRestartResult, {
    requestId: yield* requestId,
  });
});

export const supervisorSetUpdatesPaused = Effect.fn("UltraSupervisor.setUpdatesPaused")(function* (
  target: UltraSupervisorTarget,
  paused: boolean,
) {
  return yield* call(target, "POST", "/updates", UltraSupervisorStatus, {
    requestId: yield* requestId,
    paused,
  });
});

export const supervisorRollback = Effect.fn("UltraSupervisor.rollback")(function* (
  target: UltraSupervisorTarget,
  targetRevision: string,
) {
  return yield* call(target, "POST", "/rollback", UltraSupervisorStatus, {
    requestId: yield* requestId,
    targetRevision,
    confirmation: ULTRA_ROLLBACK_CONFIRMATION,
  });
});
