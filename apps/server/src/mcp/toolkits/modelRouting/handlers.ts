import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ModelRouting from "../../../modelRouting/service.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { bannedModelRefusal } from "../../bannedModels.ts";
import { ModelRoutingToolkit } from "./tools.ts";

const MAX_STATUS_ROUTES = 200;
const MAX_STATUS_RECORDS = 200;

export const layer = McpToolAccess.toLayer(ModelRoutingToolkit, {
  t3_resolve_models: McpToolAccess.reads((input) =>
    Effect.flatMap(ModelRouting.ModelRoutingService, (routing) => routing.resolveModels(input)),
  ),
  t3_validate_assignment: McpToolAccess.reads((input) =>
    Effect.flatMap(ModelRouting.ModelRoutingService, (routing) =>
      routing.validateAssignment(input),
    ),
  ),
  t3_report_route_health: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const routing = yield* ModelRouting.ModelRoutingService;
        const environment = yield* ServerEnvironment.ServerEnvironment;
        const environmentId = yield* environment.getEnvironmentId;
        return yield* routing.reportRouteHealth({ ...input, environmentId });
      }),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const routing = yield* ModelRouting.ModelRoutingService;
      const settings = yield* routing.getSettings;
      const evals =
        input.evalId === undefined
          ? settings.evals
          : settings.evals.filter((entry) => entry.evalId === input.evalId);
      const filteredRoutes =
        input.canonicalModel === undefined
          ? settings.routes
          : settings.routes.filter((route) => route.canonicalModel === input.canonicalModel);
      const filteredRecords = settings.records
        .filter(
          (record) =>
            (input.evalId === undefined || record.evalId === input.evalId) &&
            (input.canonicalModel === undefined || record.canonicalModel === input.canonicalModel),
        )
        .toSorted((a, b) => b.evaluatedAt.localeCompare(a.evaluatedAt));
      const routes = filteredRoutes.slice(0, MAX_STATUS_ROUTES);
      const records = filteredRecords.slice(0, MAX_STATUS_RECORDS);
      return {
        setupStatus: settings.setupStatus,
        environmentId: settings.environmentId,
        sync: settings.sync,
        activeRun: settings.activeRun,
        discovery: settings.discovery,
        evals,
        routes,
        routesTotal: filteredRoutes.length,
        records,
        recordsTotal: filteredRecords.length,
        bans: settings.bans,
        truncated: routes.length < filteredRoutes.length || records.length < filteredRecords.length,
      };
    }),
  ),
  t3_model_routing_sync: McpToolAccess.writes(
    () =>
      Effect.gen(function* () {
        const routing = yield* ModelRouting.ModelRoutingService;
        const settings = yield* routing.syncNow;
        return {
          setupStatus: settings.setupStatus,
          sync: settings.sync,
          evalCount: settings.evals.length,
          recordCount: settings.records.length,
          routeCount: settings.routes.length,
        };
      }),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_run_eval: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const routing = yield* ModelRouting.ModelRoutingService;
        const refuseBanned = yield* bannedModelRefusal;
        // A driver's default instance carries its name and is listed even when it is turned off.
        yield* refuseBanned({
          instanceId: input.driverKind as ProviderInstanceId,
          model: input.providerModelId,
        });
        const started = yield* routing.startRun({
          driverKind: input.driverKind,
          providerModelId: input.providerModelId,
          canonicalModel: input.canonicalModel,
          options: input.options,
          ...(input.evalIds !== undefined ? { evalIds: input.evalIds } : {}),
        });
        if (started.status !== "started" || input.wait !== true) {
          return started;
        }
        yield* routing.awaitRun;
        const status = yield* routing.getStatus;
        return {
          status: "completed" as const,
          targetLabel: started.targetLabel,
          steps: status.activeRun.steps,
          setupStatus: status.setupStatus,
          sync: status.sync,
        };
      }),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_skip_eval: McpToolAccess.writes(
    (input) =>
      Effect.flatMap(ModelRouting.ModelRoutingService, (routing) =>
        routing.skip({
          driverKind: input.driverKind,
          canonicalModel: input.canonicalModel,
          options: input.options,
          evalIds: input.evalIds,
        }),
      ),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_save_benchmark: McpToolAccess.writes(
    (input) =>
      Effect.flatMap(ModelRouting.ModelRoutingService, (routing) =>
        routing
          .saveBenchmark({
            ...(input.evalId !== undefined ? { evalId: input.evalId } : {}),
            name: input.name,
            command: input.command,
            inputs: input.inputs,
            passBar: input.passBar,
            harnessAccess: input.harnessAccess,
            requiresStructuredOutput: input.requiresStructuredOutput,
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.turnTimeoutMs !== undefined ? { turnTimeoutMs: input.turnTimeoutMs } : {}),
            ...(input.maxConcurrentRuns !== undefined
              ? { maxConcurrentRuns: input.maxConcurrentRuns }
              : {}),
            ...(input.maxConsecutiveTurnFailures !== undefined
              ? { maxConsecutiveTurnFailures: input.maxConsecutiveTurnFailures }
              : {}),
          })
          .pipe(
            Effect.mapError(
              (message) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message,
                }),
            ),
          ),
      ),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_map_catalog: McpToolAccess.writes(
    (input) =>
      Effect.flatMap(ModelRouting.ModelRoutingService, (routing) =>
        routing
          .mapSnapshot({
            rawModelId: input.rawModelId,
            driverKind: input.driverKind,
            canonicalModel: input.canonicalModel,
            family: input.family,
            ...(input.providerModelId !== undefined
              ? { providerModelId: input.providerModelId }
              : {}),
          })
          .pipe(
            Effect.mapError(
              (message) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message,
                }),
            ),
          ),
      ),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_set_route_trust: McpToolAccess.writes(
    (input) =>
      Effect.flatMap(ModelRouting.ModelRoutingService, (routing) =>
        routing
          .setRouteTrust({
            ...(input.routeEnvironmentId !== undefined
              ? { environmentId: input.routeEnvironmentId }
              : {}),
            providerInstanceId: input.providerInstanceId,
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.accountPoolId !== undefined ? { accountPoolId: input.accountPoolId } : {}),
            trust: input.trust,
            attestedNoCrossFamilyFallback: input.attestedNoCrossFamilyFallback,
            attestedNoSameFamilyDowngrade: input.attestedNoSameFamilyDowngrade,
            attestedOptionsPassthrough: input.attestedOptionsPassthrough,
          })
          .pipe(
            Effect.mapError(
              (message) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message,
                }),
            ),
          ),
      ),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_set_ban: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const routing = yield* ModelRouting.ModelRoutingService;
        if (input.banned) {
          if (input.reason === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A non-empty reason is required when banning a model.",
            });
          }
          return yield* routing
            .addBan({
              canonicalModel: input.canonicalModel,
              ...(input.driverKind !== undefined ? { driverKind: input.driverKind } : {}),
              reason: input.reason,
            })
            .pipe(
              Effect.mapError(
                (message) =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message,
                  }),
              ),
            );
        }
        return yield* routing
          .removeBan({
            canonicalModel: input.canonicalModel,
            ...(input.driverKind !== undefined ? { driverKind: input.driverKind } : {}),
          })
          .pipe(
            Effect.mapError(
              (message) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message,
                }),
            ),
          );
      }),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_clear_trip: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const routing = yield* ModelRouting.ModelRoutingService;
        const environment = yield* ServerEnvironment.ServerEnvironment;
        const environmentId = yield* environment.getEnvironmentId;
        return yield* routing.clearRouteTrip({
          environmentId,
          providerInstanceId: input.providerInstanceId,
          canonicalModel: input.canonicalModel,
          accountPoolId: input.accountPoolId,
        });
      }),
    { linkedCallers: "allowed" },
  ),
  t3_model_routing_update_config: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const routing = yield* ModelRouting.ModelRoutingService;
        const settings = yield* routing
          .updateConfig({
            ledgerRemoteUrl: input.ledgerRemoteUrl,
            ...(input.ledgerBranch !== undefined ? { ledgerBranch: input.ledgerBranch } : {}),
          })
          .pipe(
            Effect.mapError(
              (message) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message,
                }),
            ),
          );
        return {
          setupStatus: settings.setupStatus,
          sync: settings.sync,
          evalCount: settings.evals.length,
          recordCount: settings.records.length,
          routeCount: settings.routes.length,
        };
      }),
    { linkedCallers: "allowed" },
  ),
});
