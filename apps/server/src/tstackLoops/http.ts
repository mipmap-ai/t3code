import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { createTstackLoopsReader } from "./service.ts";

const TSTACK_LOOPS_STATUS_PATH = "/api/tstack-loops/status";

const NO_STORE = { "cache-control": "no-store" };

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const refuseUnlessReadScoped = Effect.fn("tstackLoopsHttp.refuseUnlessReadScoped")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return json({ error: "unauthorized" }, 401);
  if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return json({ error: "scope_required" }, 403);
  }
  return undefined;
});

export const layer = Layer.unwrap(
  Effect.sync(() => {
    const readSnapshot = createTstackLoopsReader();
    return HttpRouter.add(
      "GET",
      TSTACK_LOOPS_STATUS_PATH,
      Effect.gen(function* () {
        const refusal = yield* refuseUnlessReadScoped();
        if (refusal !== undefined) return refusal;
        return json(yield* readSnapshot);
      }),
    );
  }),
);
