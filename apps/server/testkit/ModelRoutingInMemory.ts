import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  ModelRoutingBan,
  ModelRoutingLedgerStatus,
  ModelRoutingRecord,
} from "@t3tools/contracts/modelRouting";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ModelRoutingLedgerService } from "../src/modelRouting/ledgerService.ts";
import * as ModelRouting from "../src/modelRouting/service.ts";
import { BUNDLED_MODEL_MANIFEST } from "../src/provider/ModelManifest.ts";

const status: ModelRoutingLedgerStatus = {
  setupStatus: "configured",
  policyAvailable: true,
  lastPulledAt: null,
  unpushedCount: 0,
  lastSyncError: null,
  policyStale: false,
  policyDigest: null,
  headCommit: null,
  maxOfflinePolicyAgeMs: 1,
  failClosedOnSnapshotDrift: false,
};

/** Keeps the policy in memory in place of the Git ledger, so bans set through the service take effect. */
const layerLedger = Layer.sync(ModelRoutingLedgerService, () => {
  let bans: ReadonlyArray<ModelRoutingBan> = [];
  const records = new Map<string, ModelRoutingRecord>();
  const write = (record: ModelRoutingRecord) =>
    Effect.sync(() => {
      const recordPath = `records/${record.canonicalModel}-${record.evalId}.json`;
      records.set(recordPath, record);
      return { status: "written" as const, recordPath, record };
    });
  const lift = (canonicalModel: string, driverKind?: string) =>
    bans.filter((ban) => ban.canonicalModel !== canonicalModel || ban.driverKind !== driverKind);
  return {
    rootDir: "/nonexistent/model-routing",
    ledgerDir: "/nonexistent/model-routing/ledger",
    configPath: "/nonexistent/model-routing/config.json",
    start: Effect.void,
    awaitStartup: Effect.void,
    awaitIdle: Effect.void,
    sync: Effect.succeed(status),
    getStatus: Effect.succeed(status),
    getConfig: Effect.succeed({
      ledgerRemoteUrl: null,
      ledgerBranch: "main",
      maxOfflinePolicyAgeMs: status.maxOfflinePolicyAgeMs,
    }),
    updateConfig: () => Effect.succeed(status),
    getActiveSnapshot: Effect.sync(() => ({
      headCommit: "in-memory",
      policyDigest: "0".repeat(64),
      evals: { defaultOptionTargets: [], evals: [] },
      catalogAdditions: { additions: [] },
      overrides: { bans },
      records: Object.fromEntries(records),
    })),
    listRunLogs: Effect.succeed([]),
    appendRunLog: () => Effect.void,
    saveBenchmark: (input) =>
      Effect.succeed({
        eval: { ...input, evalId: input.evalId ?? input.name, evalVersion: 1 },
        versionBumped: false,
      }),
    setBan: (ban) =>
      Effect.sync(() => {
        bans = [...lift(ban.canonicalModel, ban.driverKind), ban];
      }),
    removeBan: (canonicalModel, driverKind) =>
      Effect.sync(() => {
        bans = lift(canonicalModel, driverKind);
      }),
    mapCatalogAddition: () => Effect.void,
    writeRecord: write,
    skipRecord: write,
  };
});

/** The real routing service over an in-memory policy. */
export const layer = (providers: ReadonlyArray<ServerProvider> = []) =>
  ModelRouting.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        layerLedger,
        Layer.succeed(ModelRouting.ModelRoutingRouteSource, {
          environmentId: Effect.succeed("env-1"),
          providers: Effect.succeed(providers),
          routeCandidates: Effect.succeed([]),
          offeredModels: Effect.succeed([]),
          modelManifest: Effect.succeed(BUNDLED_MODEL_MANIFEST),
        }),
        Layer.succeed(ModelRouting.ModelRoutingEvalExecutor, {
          run: () => Effect.succeed({ runIds: [], sampleCount: 0, score: 0 }),
        }),
      ),
    ),
  );
