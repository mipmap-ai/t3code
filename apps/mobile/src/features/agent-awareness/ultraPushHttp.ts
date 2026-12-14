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
) {
  const base = directPushBase(prepared);
  if (!base) return false;
  const { enabled, approval, question, completion, failure } = preferences;
  const register = enabled && device !== null;
  const url = base + "/api/ultra/push/" + (register ? "register" : "unregister");
  const payload = register
    ? { ...device, preferences: { approval, question, completion, failure } }
    : {};
  const http = yield* HttpClient.HttpClient;
  const status = yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared,
    signer: Option.some(yield* ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: Option.some(yield* RemoteEnvironmentAuthorization),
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
            HttpClientRequest.bodyJsonUnsafe(payload),
          ),
        )
        .pipe(Effect.map((response) => response.status)),
    isUnauthorizedResponse: (status) => status === 401,
  });
  return status === 204;
});
