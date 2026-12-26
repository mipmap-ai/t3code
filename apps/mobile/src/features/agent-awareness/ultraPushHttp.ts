import { UltraQuestionContext, type UltraQuestionLookup } from "@t3tools/contracts/ultraQuestions";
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
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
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
  const rich = {
    ...basic,
    progress: preferences.progress === true,
    previews: preferences.previews === true,
  };
  const payload = register ? { ...device, rich: true, preferences: rich } : {};
  const usageReset = register && preferences.usageReset === true;
  const post = yield* makePost(prepared, url);
  const send = Effect.fnUntraced(function* (body: object) {
    const watching = watch ? { ...body, tagWatch: true, ...watch } : body;
    if (register) {
      // Lets the host send one alert per thread and take it back once the thread is read.
      const status = yield* post({ ...watching, threadAlerts: true });
      if (status !== 400) return status;
    }
    if (register && watch) {
      const status = yield* post(watching);
      if (status !== 400) return status;
    }
    return yield* post(body);
  });
  const status = yield* send(
    usageReset ? { ...payload, preferences: { ...rich, usageReset: true } } : payload,
  );
  // Older paired hosts reject unknown registration fields before saving anything.
  if (usageReset && status === 400) {
    const older = yield* send(payload);
    if (older !== 400) return false;
  }
  if (register && status === 400) {
    const fallback = yield* post({ ...device, preferences: basic });
    return fallback === 204 && !preferences.progress && !preferences.previews && !usageReset;
  }
  return status === 204;
});

const makePost = Effect.fnUntraced(function* (prepared: PreparedConnection, url: string) {
  const http = yield* HttpClient.HttpClient;
  const signer = Option.some(yield* ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = Option.some(
    yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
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

export const requestBotPushAction = Effect.fn("ultra.botAction")(function* (
  prepared: PreparedConnection,
  input: {
    readonly threadId: string;
    readonly botId: string;
    readonly action: "investigate" | "retry" | "pause";
    readonly eventId: string;
  },
) {
  const base = directPushBase(prepared);
  if (!base) return false;
  const post = yield* makePost(prepared, base + "/api/ultra/push/bot-action");
  return (yield* post(input)) === 204;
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
  const remoteAuthorization = Option.some(
    yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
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
