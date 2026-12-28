import type { PreparedHttpAuthorization } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { runtime } from "../lib/runtime";

export async function connectedGetHeaders(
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
  const proof = await runtime.runPromise(
    ManagedRelay.ManagedRelayDpopSigner.pipe(
      Effect.flatMap((signer) =>
        signer.createProof({
          method: "GET",
          url,
          accessToken: authorization.accessToken,
        }),
      ),
    ),
    { signal },
  );
  return {
    authorization: `DPoP ${authorization.accessToken}`,
    dpop: proof,
  };
}
