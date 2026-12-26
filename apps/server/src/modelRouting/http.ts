import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  ModelRoutingBanRequest,
  ModelRoutingClearTripRequest,
  ModelRoutingEvalTurnRequest,
  ModelRoutingMapSnapshotRequest,
  ModelRoutingRouteTrustRequest,
  ModelRoutingRunRequest,
  ModelRoutingSaveBenchmarkRequest,
  ModelRoutingSkipRequest,
  ModelRoutingUnbanRequest,
  ModelRoutingUpdateConfigRequest,
} from "@t3tools/contracts/modelRouting";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ModelRoutingService } from "./service.ts";
import { classifyEvalTurnError, evalTurnHttpStatus } from "./turnRunner.ts";

const MODEL_ROUTING_STATUS_PATH = "/api/model-routing/status";
const MODEL_ROUTING_SETTINGS_PATH = "/api/model-routing/settings";
const MODEL_ROUTING_RUN_PATH = "/api/model-routing/run";
const MODEL_ROUTING_SKIP_PATH = "/api/model-routing/skip";
const MODEL_ROUTING_BENCHMARKS_PATH = "/api/model-routing/benchmarks";
const MODEL_ROUTING_BANS_PATH = "/api/model-routing/bans";
const MODEL_ROUTING_BANS_REMOVE_PATH = "/api/model-routing/bans/remove";
const MODEL_ROUTING_CATALOG_MAP_PATH = "/api/model-routing/catalog/map";
const MODEL_ROUTING_ROUTES_TRUST_PATH = "/api/model-routing/routes/trust";
const MODEL_ROUTING_ROUTES_CLEAR_TRIP_PATH = "/api/model-routing/routes/clear-trip";
const MODEL_ROUTING_SYNC_PATH = "/api/model-routing/sync";
const MODEL_ROUTING_CONFIG_PATH = "/api/model-routing/config";
const MODEL_ROUTING_EVAL_TURN_PATH = "/api/model-routing/eval-turn";

const NO_STORE = { "cache-control": "no-store" };

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

/** `undefined` when the request carries a session with `scope`; otherwise the refusal to send. */
const refuseUnlessScoped = Effect.fn("modelRoutingHttp.refuseUnlessScoped")(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return json({ error: "unauthorized" }, 401);
  if (!session.value.scopes.includes(scope)) return json({ error: "scope_required" }, 403);
  return undefined;
});

const decodeRun = Schema.decodeUnknownOption(ModelRoutingRunRequest);
const decodeSkip = Schema.decodeUnknownOption(ModelRoutingSkipRequest);
const decodeSaveBenchmark = Schema.decodeUnknownOption(ModelRoutingSaveBenchmarkRequest);
const decodeBan = Schema.decodeUnknownOption(ModelRoutingBanRequest);
const decodeUnban = Schema.decodeUnknownOption(ModelRoutingUnbanRequest);
const decodeMapSnapshot = Schema.decodeUnknownOption(ModelRoutingMapSnapshotRequest);
const decodeRouteTrust = Schema.decodeUnknownOption(ModelRoutingRouteTrustRequest);
const decodeClearTrip = Schema.decodeUnknownOption(ModelRoutingClearTripRequest);
const decodeUpdateConfig = Schema.decodeUnknownOption(ModelRoutingUpdateConfigRequest);
const decodeEvalTurn = Schema.decodeUnknownOption(ModelRoutingEvalTurnRequest);

const readBody = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
  request.json.pipe(Effect.orElseSucceed(() => undefined)),
);

const statusRoute = HttpRouter.add(
  "GET",
  MODEL_ROUTING_STATUS_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationReadScope);
    if (refusal !== undefined) return refusal;
    const routing = yield* ModelRoutingService;
    return json(yield* routing.getStatus);
  }),
);

const settingsRoute = HttpRouter.add(
  "GET",
  MODEL_ROUTING_SETTINGS_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationReadScope);
    if (refusal !== undefined) return refusal;
    const routing = yield* ModelRoutingService;
    return json(yield* routing.getSettings);
  }),
);

const runRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_RUN_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeRun(yield* readBody);
    if (Option.isNone(body)) {
      return json(
        { status: "error", code: "invalid_request", detail: "Invalid run request." },
        400,
      );
    }
    const routing = yield* ModelRoutingService;
    const result = yield* routing.startRun(body.value);
    return json(result, result.status === "error" ? 409 : result.status === "busy" ? 409 : 202);
  }),
);

const skipRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_SKIP_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeSkip(yield* readBody);
    if (Option.isNone(body)) {
      return json({ error: "invalid_request" }, 400);
    }
    const routing = yield* ModelRoutingService;
    return json(yield* routing.skip(body.value));
  }),
);

const saveBenchmarkRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_BENCHMARKS_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeSaveBenchmark(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.saveBenchmark(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((detail) => Effect.succeed(json({ error: detail }, 400))),
    );
  }),
);

const banRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_BANS_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeBan(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.addBan(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((detail) => Effect.succeed(json({ error: detail }, 400))),
    );
  }),
);

const unbanRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_BANS_REMOVE_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeUnban(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.removeBan(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((detail) => Effect.succeed(json({ error: detail }, 400))),
    );
  }),
);

const mapSnapshotRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_CATALOG_MAP_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeMapSnapshot(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.mapSnapshot(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((detail) => Effect.succeed(json({ error: detail }, 400))),
    );
  }),
);

const routeTrustRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_ROUTES_TRUST_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeRouteTrust(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.setRouteTrust(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((detail) => Effect.succeed(json({ error: detail }, 400))),
    );
  }),
);

const clearTripRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_ROUTES_CLEAR_TRIP_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeClearTrip(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return json(yield* routing.clearRouteTrip(body.value));
  }),
);

const syncRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_SYNC_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const routing = yield* ModelRoutingService;
    return json(yield* routing.syncNow);
  }),
);

const configRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_CONFIG_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessScoped(AuthOrchestrationOperateScope);
    if (refusal !== undefined) return refusal;
    const body = decodeUpdateConfig(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.updateConfig(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((detail) => Effect.succeed(json({ error: detail }, 400))),
    );
  }),
);

const evalTurnRoute = HttpRouter.add(
  "POST",
  MODEL_ROUTING_EVAL_TURN_PATH,
  Effect.gen(function* () {
    const body = decodeEvalTurn(yield* readBody);
    if (Option.isNone(body)) return json({ error: "invalid_request" }, 400);
    const routing = yield* ModelRoutingService;
    return yield* routing.executeEvalTurn(body.value).pipe(
      Effect.map((result) => json(result, 200)),
      Effect.catch((rawError) => {
        const err = classifyEvalTurnError(rawError);
        return Effect.succeed(
          json(
            {
              error: err.detail,
              code: err.code,
              retryable: err.retryable,
              ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
            },
            evalTurnHttpStatus(err.code),
          ),
        );
      }),
    );
  }),
);

export const layer = Layer.mergeAll(
  statusRoute,
  settingsRoute,
  runRoute,
  skipRoute,
  saveBenchmarkRoute,
  banRoute,
  unbanRoute,
  mapSnapshotRoute,
  routeTrustRoute,
  clearTripRoute,
  syncRoute,
  configRoute,
  evalTurnRoute,
);
