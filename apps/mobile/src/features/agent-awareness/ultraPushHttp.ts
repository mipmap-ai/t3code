import { UltraQuestionContext, type UltraQuestionLookup } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import {
  credentialConnectionId,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { executeAuthenticatedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ultraPushBaseUrl, type UltraPushPreferences } from "./ultraPush";

export function directPushBase(prepared: PreparedConnection) {
  const { target, httpAuthorization: auth } = prepared;
  if (target._tag !== "BearerConnectionTarget" || !auth) return null;
  const base = ultraPushBaseUrl(prepared.httpBaseUrl);
  if (auth._tag === "Dpop") {
    const direct = auth.directConnection;
    if (
      !direct ||
      direct.connectionId !== credentialConnectionId(target.connectionId) ||
      ultraPushBaseUrl(direct.httpBaseUrl) !== base
    )
      return null;
  }
  return base;
}

export const syncUltraPush = Effect.fn("ultra.syncPush")(function* (
  prepared: PreparedConnection,
  preferences: UltraPushPreferences,
  device: { readonly platform: "ios" | "android"; readonly token: string } | null,
  watch?: { readonly startToken?: string; readonly activityToken?: string },
) {
  const base = directPushBase(prepared);
  if (!base) return false;
  const { enabled, approval, question, completion, failure } = preferences;
  const register = enabled && device !== null;
  const url = base + "/api/ultra/push/" + (register ? "register" : "unregister");
  const basic = { approval, question, completion, failure };
  const payload = register
    ? {
        ...device,
        rich: true,
        preferences: {
          ...basic,
          progress: preferences.progress === true,
          previews: preferences.previews === true,
        },
      }
    : {};
  const post = yield* makePost(prepared, url);
  if (register && watch) {
    const status = yield* post({ ...payload, tagWatch: true, ...watch });
    if (status !== 400) return status === 204;
  }
  const status = yield* post(payload);
  // Older paired hosts reject unknown registration fields before saving anything.
  if (register && status === 400) {
    const fallback = yield* post({ ...device, preferences: basic });
    return fallback === 204 && !preferences.progress && !preferences.previews;
  }
  return status === 204;
});

const makePost = Effect.fnUntraced(function* (prepared: PreparedConnection, url: string) {
  const http = yield* HttpClient.HttpClient;
  const signer = Option.some(yield* ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = Option.some(yield* RemoteEnvironmentAuthorization);
  const post = (body: object) =>
    executeAuthenticatedEnvironmentHttpRequest({
      prepared,
      signer,
      remoteAuthorization,
      group: "auth",
      method: "POST",
      url: () => url,
      timeoutMs: 10000,
      requestInit: { credentials: "omit", redirect: "error" },
      request: ({ headers }) =>
        http
          .execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeaders({ ...headers }),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          )
          .pipe(Effect.map((response) => response.status)),
      isUnauthorizedResponse: (status) => status === 401,
    });
  return post;
});

export const requestRecheck = Effect.fn("ultra.recheck")(function* (
  prepared: PreparedConnection,
  threadId: string,
  runId: string,
) {
  const base = directPushBase(prepared);
  if (!base) return false;
  const post = yield* makePost(prepared, base + "/api/ultra/push/recheck");
  return (yield* post({ threadId, runId })) === 204;
});

const decodeContext = Schema.decodeUnknownEffect(Schema.NullOr(UltraQuestionContext));
export const fetchQuestionContext = Effect.fn("ultra.questionContext")(function* (
  prepared: PreparedConnection,
  lookup: UltraQuestionLookup,
) {
  const base = directPushBase(prepared);
  if (!base) return null;
  const url = base + "/api/ultra/push/question-context";
  const http = yield* HttpClient.HttpClient;
  const signer = Option.some(yield* ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = Option.some(yield* RemoteEnvironmentAuthorization);
  const result = yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared,
    signer,
    remoteAuthorization,
    group: "auth",
    method: "POST",
    url: () => url,
    timeoutMs: 5000,
    requestInit: { credentials: "omit", redirect: "error" },
    request: ({ headers }) =>
      http
        .execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders({ ...headers }),
            HttpClientRequest.bodyJsonUnsafe(lookup),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.status === 200
              ? response.json.pipe(Effect.map((body) => ({ status: response.status, body })))
              : Effect.succeed({ status: response.status, body: null }),
          ),
        ),
    isUnauthorizedResponse: (response) => response.status === 401,
  });
  return yield* decodeContext(result.body);
});
