import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as Ws from "../ws.ts";
import * as UltraDashboard from "./UltraDashboard.ts";

const restartState = {
  status: "waiting-for-idle",
  mode: "when-idle",
  requestedAt: 1,
  activeRuns: 0,
  reason: null,
} as const;

/** A dashboard client whose session holds `scopes`; `calls` records what reached the service. */
const makeDashboardClient = Effect.fn("test.makeDashboardClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: Array<unknown>,
) {
  const record = <A>(call: unknown, result: A) =>
    Effect.sync(() => calls.push(call)).pipe(Effect.as(result));
  const recordOnly = (call: unknown) =>
    Effect.sync(() => calls.push(call)).pipe(Effect.andThen(Effect.never));
  const layerDashboard = Layer.succeed(
    UltraDashboard.UltraDashboard,
    UltraDashboard.UltraDashboard.of({
      snapshot: () => recordOnly("snapshot"),
      exportDiagnostics: recordOnly("exportDiagnostics"),
      enroll: () => recordOnly("enroll"),
      history: (input) =>
        record(
          { history: input },
          {
            readAt: 2,
            sampleIntervalMs: 1_000,
            retentionMs: 60_000,
            samples: [],
            incremental: false,
          },
        ),
      scheduleRestart: (request) => record({ scheduleRestart: request }, restartState),
      cancelRestart: record("cancelRestart", {
        ...restartState,
        status: "none",
        mode: null,
        requestedAt: null,
      }),
      listEnrollments: (sessionId) => record({ listEnrollments: sessionId }, { enrollments: [] }),
      revokeEnrollment: (enrollmentId) => record({ revoke: enrollmentId }, { revoked: true }),
    }),
  );
  return yield* RpcTest.makeClient(Ws.UltraDashboardWsRpcGroup).pipe(
    Effect.provide(
      Layer.mergeAll(
        Ws.layerUltraDashboardWsRpc(AuthSessionId.make("ultra-dashboard-test")).pipe(
          Layer.provide(layerDashboard),
        ),
        RpcAuthorization.layer(scopes),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: undefined,
          surface: undefined,
        }),
      ),
    ),
  );
});

it.effect(
  "a diagnostics reader sees the server dashboard but cannot restart or manage access",
  () =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      const reader = yield* makeDashboardClient([AuthDiagnosticsReadScope], calls);

      const history = yield* reader[WS_METHODS.ultraDashboardGetResourceHistory]({
        windowMs: 60_000,
      });
      assert.equal(history.sampleIntervalMs, 1_000);
      const refused = yield* Effect.all([
        reader[WS_METHODS.ultraDashboardScheduleRestart]({ mode: "when-idle" }).pipe(Effect.flip),
        reader[WS_METHODS.ultraDashboardCancelRestart]({}).pipe(Effect.flip),
        reader[WS_METHODS.ultraManagementListEnrollments]({}).pipe(Effect.flip),
        reader[WS_METHODS.ultraManagementRevokeEnrollment]({ enrollmentId: "enrollment-1" }).pipe(
          Effect.flip,
        ),
      ]);
      assert.deepEqual(
        refused.map((error) => error._tag),
        Array.from({ length: 4 }, () => "EnvironmentAuthorizationError"),
      );
      assert.deepEqual(calls, [{ history: { windowMs: 60_000 } }]);

      const maintainer = yield* makeDashboardClient(
        [AuthEnvironmentMaintainScope, AuthAccessReadScope],
        calls,
      );
      assert.equal(
        (yield* maintainer[WS_METHODS.ultraDashboardScheduleRestart]({ mode: "when-idle" })).status,
        "waiting-for-idle",
      );
      assert.equal((yield* maintainer[WS_METHODS.ultraDashboardCancelRestart]({})).status, "none");
      yield* maintainer[WS_METHODS.ultraManagementListEnrollments]({});
      assert.deepEqual(calls.slice(1), [
        { scheduleRestart: { mode: "when-idle" } },
        "cancelRestart",
        { listEnrollments: "ultra-dashboard-test" },
      ]);
    }).pipe(Effect.scoped),
);
