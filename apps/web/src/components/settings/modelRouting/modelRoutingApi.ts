import {
  ModelRoutingRunResponse,
  ModelRoutingSaveBenchmarkResponse,
  ModelRoutingSettingsResponse,
  ModelRoutingSkipResponse,
  type ModelRoutingBanRequest,
  type ModelRoutingClearTripRequest,
  type ModelRoutingMapSnapshotRequest,
  type ModelRoutingRouteTrustRequest,
  type ModelRoutingRunRequest,
  type ModelRoutingSaveBenchmarkRequest,
  type ModelRoutingSkipRequest,
  type ModelRoutingUnbanRequest,
  type ModelRoutingUpdateConfigRequest,
} from "@t3tools/contracts/modelRouting";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { layerForCurrentOrigin } from "../../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../../environments/primary/target";

const API = "/api/model-routing";

function runEffect<A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>, signal?: AbortSignal) {
  return Effect.runPromise(
    effect.pipe(Effect.provide(layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
}

export function fetchModelRoutingSettings(
  signal?: AbortSignal,
): Promise<ModelRoutingSettingsResponse> {
  return runEffect(
    Effect.gen(function* () {
      const response = yield* HttpClient.get(resolvePrimaryEnvironmentHttpUrl(`${API}/settings`));
      yield* HttpClientResponse.filterStatusOk(response);
      return yield* HttpClientResponse.schemaBodyJson(ModelRoutingSettingsResponse)(response);
    }),
    signal,
  );
}

export function postSaveBenchmark(
  body: ModelRoutingSaveBenchmarkRequest,
): Promise<ModelRoutingSaveBenchmarkResponse> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/benchmarks`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
      return yield* HttpClientResponse.schemaBodyJson(ModelRoutingSaveBenchmarkResponse)(res);
    }),
  );
}

export function postAddBan(body: ModelRoutingBanRequest): Promise<void> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/bans`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
    }),
  );
}

export function postRemoveBan(body: ModelRoutingUnbanRequest): Promise<void> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/bans/remove`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
    }),
  );
}

export function postMapSnapshot(body: ModelRoutingMapSnapshotRequest): Promise<void> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/catalog/map`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
    }),
  );
}

export function postRouteTrust(body: ModelRoutingRouteTrustRequest): Promise<void> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/routes/trust`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
    }),
  );
}

export function postClearTrip(body: ModelRoutingClearTripRequest): Promise<void> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/routes/clear-trip`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
    }),
  );
}

export function postSyncNow(): Promise<ModelRoutingSettingsResponse> {
  return runEffect(
    Effect.gen(function* () {
      const req = HttpClientRequest.post(resolvePrimaryEnvironmentHttpUrl(`${API}/sync`));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
      return yield* HttpClientResponse.schemaBodyJson(ModelRoutingSettingsResponse)(res);
    }),
  );
}

export function postUpdateConfig(
  body: ModelRoutingUpdateConfigRequest,
): Promise<ModelRoutingSettingsResponse> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/config`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
      return yield* HttpClientResponse.schemaBodyJson(ModelRoutingSettingsResponse)(res);
    }),
  );
}

export function postStartEvalRun(body: ModelRoutingRunRequest): Promise<ModelRoutingRunResponse> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/run`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      if (res.status !== 409) yield* HttpClientResponse.filterStatusOk(res);
      return yield* HttpClientResponse.schemaBodyJson(ModelRoutingRunResponse)(res);
    }),
  );
}

export function postSkipEval(body: ModelRoutingSkipRequest): Promise<ModelRoutingSkipResponse> {
  return runEffect(
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(`${API}/skip`),
      ).pipe(HttpClientRequest.bodyJson(body));
      const res = yield* HttpClient.execute(req);
      yield* HttpClientResponse.filterStatusOk(res);
      return yield* HttpClientResponse.schemaBodyJson(ModelRoutingSkipResponse)(res);
    }),
  );
}
