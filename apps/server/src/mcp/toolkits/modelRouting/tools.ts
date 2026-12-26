import {
  ModelRoutingBan,
  ModelRoutingBanRequest,
  ModelRoutingClearTripRequest,
  ModelRoutingDiscovery,
  ModelRoutingEvalDefinition,
  ModelRoutingMapSnapshotRequest,
  ModelRoutingRecord,
  ModelRoutingReportHealthInput,
  ModelRoutingReportHealthResult,
  ModelRoutingResolveInput,
  ModelRoutingResolveResult,
  ModelRoutingRouteTrustRequest,
  ModelRoutingRunRequest,
  ModelRoutingRunStep,
  ModelRoutingSaveBenchmarkRequest,
  ModelRoutingSaveBenchmarkResponse,
  ModelRoutingSettingsResponse,
  ModelRoutingSettingsRoute,
  ModelRoutingSetupStatus,
  ModelRoutingSkipRequest,
  ModelRoutingSkipResponse,
  ModelRoutingStatusResponse,
  ModelRoutingUpdateConfigRequest,
  ModelRoutingValidateInput,
  ModelRoutingValidateResult,
} from "@t3tools/contracts/modelRouting";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ModelRouting from "../../../modelRouting/service.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    ModelRouting.ModelRoutingService,
  ],
};

const ModelRoutingMcpStatusResult = Schema.Struct({
  setupStatus: ModelRoutingSetupStatus,
  environmentId: Schema.String,
  sync: ModelRoutingSettingsResponse.fields.sync,
  activeRun: ModelRoutingSettingsResponse.fields.activeRun,
  discovery: ModelRoutingDiscovery,
  evals: Schema.Array(ModelRoutingEvalDefinition),
  routes: Schema.Array(ModelRoutingSettingsRoute),
  routesTotal: Schema.Number,
  records: Schema.Array(ModelRoutingRecord),
  recordsTotal: Schema.Number,
  bans: Schema.Array(ModelRoutingBan),
  truncated: Schema.Boolean,
});

const ModelRoutingMcpSyncResult = Schema.Struct({
  setupStatus: ModelRoutingSetupStatus,
  sync: ModelRoutingSettingsResponse.fields.sync,
  evalCount: Schema.Number,
  recordCount: Schema.Number,
  routeCount: Schema.Number,
});

const ModelRoutingMcpRunEvalResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("started"), targetLabel: Schema.String }),
  Schema.Struct({ status: Schema.Literal("busy"), targetLabel: Schema.String }),
  Schema.Struct({ status: Schema.Literal("error"), code: Schema.String, detail: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    targetLabel: Schema.String,
    steps: Schema.Array(ModelRoutingRunStep),
    setupStatus: ModelRoutingSetupStatus,
    sync: ModelRoutingStatusResponse.fields.sync,
  }),
]);

const ResolveModelsTool = Tool.make("t3_resolve_models", {
  ...shared,
  description:
    "Pick a qualified, healthy model route for each slot under family constraints. Deterministic. Pinned `finished` slots only add history; `in_flight` slots stay fixed. Infeasible results give `earliestResetAt`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingResolveInput.fields,
  }),
  success: ModelRoutingResolveResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ValidateAssignmentTool = Tool.make("t3_validate_assignment", {
  ...shared,
  description:
    "Check a proposed slot-to-route assignment against qualification, health and family constraints.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingValidateInput.fields,
  }),
  success: ModelRoutingValidateResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ReportRouteHealthTool = Tool.make("t3_report_route_health", {
  ...shared,
  description:
    "Report a route's quota (`measured`), a failure (`tripped`) or `unknown`. Keyed by canonical model; the route lives in the target environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    providerInstanceId: ModelRoutingReportHealthInput.fields.providerInstanceId,
    model: ModelRoutingReportHealthInput.fields.model,
    accountPoolId: ModelRoutingReportHealthInput.fields.accountPoolId,
    driverKind: ModelRoutingReportHealthInput.fields.driverKind,
    report: ModelRoutingReportHealthInput.fields.report,
  }),
  success: ModelRoutingReportHealthResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingStatusTool = Tool.make("t3_model_routing_status", {
  ...shared,
  description:
    "Inspect model routing status, benchmarks, routes, qualification records, active run progress, and sync state.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    evalId: Schema.optionalKey(Schema.String),
    canonicalModel: Schema.optionalKey(Schema.String),
  }),
  success: ModelRoutingMcpStatusResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ModelRoutingSyncTool = Tool.make("t3_model_routing_sync", {
  ...shared,
  description: "Pull and push the Git model routing eval ledger immediately.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: ModelRoutingMcpSyncResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingRunEvalTool = Tool.make("t3_model_routing_run_eval", {
  ...shared,
  description:
    "Start an eval run for a cataloged model and options. Set wait:true to await completion and return steps.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingRunRequest.fields,
    wait: Schema.optionalKey(Schema.Boolean),
  }),
  success: ModelRoutingMcpRunEvalResult,
}).annotate(Tool.Destructive, false);

const ModelRoutingSkipEvalTool = Tool.make("t3_model_routing_skip_eval", {
  ...shared,
  description:
    "Durably skip unevaluated eval targets in the ledger without overwriting existing passed records.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingSkipRequest.fields,
  }),
  success: ModelRoutingSkipResponse,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingSaveBenchmarkTool = Tool.make("t3_model_routing_save_benchmark", {
  ...shared,
  description:
    "Create or update a benchmark in evals.json; bumps evalVersion automatically on scoring-contract changes.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingSaveBenchmarkRequest.fields,
  }),
  success: ModelRoutingSaveBenchmarkResponse,
}).annotate(Tool.Destructive, false);

const ModelRoutingOkResult = Schema.Struct({
  ok: Schema.Literal(true),
});

const ModelRoutingClearTripResult = Schema.Struct({
  cleared: Schema.Boolean,
});

const ModelRoutingMapCatalogTool = Tool.make("t3_model_routing_map_catalog", {
  ...shared,
  description:
    "Map an uncataloged model or raw snapshot ID to a canonical model and family in catalog-additions.json.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingMapSnapshotRequest.fields,
  }),
  success: ModelRoutingOkResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingSetRouteTrustTool = Tool.make("t3_model_routing_set_route_trust", {
  ...shared,
  description:
    "Attest or unattest a route in routes.json. Fail-closed: trusting requires all three attestation booleans true.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    routeEnvironmentId: ModelRoutingRouteTrustRequest.fields.environmentId,
    providerInstanceId: ModelRoutingRouteTrustRequest.fields.providerInstanceId,
    model: ModelRoutingRouteTrustRequest.fields.model,
    accountPoolId: ModelRoutingRouteTrustRequest.fields.accountPoolId,
    trust: ModelRoutingRouteTrustRequest.fields.trust,
    attestedNoCrossFamilyFallback:
      ModelRoutingRouteTrustRequest.fields.attestedNoCrossFamilyFallback,
    attestedNoSameFamilyDowngrade:
      ModelRoutingRouteTrustRequest.fields.attestedNoSameFamilyDowngrade,
    attestedOptionsPassthrough: ModelRoutingRouteTrustRequest.fields.attestedOptionsPassthrough,
  }),
  success: ModelRoutingOkResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingSetBanTool = Tool.make("t3_model_routing_set_ban", {
  ...shared,
  description:
    "Ban (banned:true, requires reason) or unban (banned:false) a canonical model in overrides.json.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    canonicalModel: ModelRoutingBanRequest.fields.canonicalModel,
    driverKind: ModelRoutingBanRequest.fields.driverKind,
    banned: Schema.Boolean,
    reason: Schema.optionalKey(ModelRoutingBanRequest.fields.reason),
  }),
  success: ModelRoutingOkResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingClearTripTool = Tool.make("t3_model_routing_clear_trip", {
  ...shared,
  description: "Clear an active health trip on a route in the target environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    providerInstanceId: ModelRoutingClearTripRequest.fields.providerInstanceId,
    canonicalModel: ModelRoutingClearTripRequest.fields.canonicalModel,
    accountPoolId: ModelRoutingClearTripRequest.fields.accountPoolId,
  }),
  success: ModelRoutingClearTripResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ModelRoutingUpdateConfigTool = Tool.make("t3_model_routing_update_config", {
  ...shared,
  description:
    "Configure the local Git eval ledger remote URL and branch, then sync and return summary status.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ModelRoutingUpdateConfigRequest.fields,
  }),
  success: ModelRoutingMcpSyncResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ModelRoutingToolkit = Toolkit.make(
  ResolveModelsTool,
  ValidateAssignmentTool,
  ReportRouteHealthTool,
  ModelRoutingStatusTool,
  ModelRoutingSyncTool,
  ModelRoutingRunEvalTool,
  ModelRoutingSkipEvalTool,
  ModelRoutingSaveBenchmarkTool,
  ModelRoutingMapCatalogTool,
  ModelRoutingSetRouteTrustTool,
  ModelRoutingSetBanTool,
  ModelRoutingClearTripTool,
  ModelRoutingUpdateConfigTool,
);
