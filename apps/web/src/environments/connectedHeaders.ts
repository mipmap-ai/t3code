import type { PreparedHttpAuthorization } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export async function connectedGetHeaders(
  environmentId: EnvironmentId,
  authorization: PreparedHttpAuthorization | null,
  url: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  if (authorization === null) {
    return {};
  }
  if (authorization._tag === "Bearer") {
    return { authorization: `Bearer ${authorization.token}` };
  }
  // Socket renewal updates the credential store, not the original prepared connection.
  const context = appAtomRegistry.get(connectionAtomRuntime);
  if (!AsyncResult.isSuccess(context)) throw new Error("Connection runtime unavailable");
  return Effect.runPromiseWith(context.value)(
    Effect.gen(function* () {
      const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
      const current = authorization.directConnection
        ? yield* remote.authorizeDirectDpopHttp(authorization.directConnection)
        : (yield* remote.authorizeDpopHttp({ expectedEnvironmentId: environmentId }))
            .httpAuthorization;
      const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
      const proof = yield* signer.createProof({
        method: "GET",
        url,
        accessToken: current.accessToken,
      });
      return { authorization: `DPoP ${current.accessToken}`, dpop: proof };
    }),
    { signal },
  );
}
