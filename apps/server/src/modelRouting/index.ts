export {
  BUILTIN_CANONICAL_CATALOG_ENTRIES,
  createCanonicalCatalog,
  type CanonicalCatalog,
} from "./canonicalCatalog.ts";
export { canonicalJson } from "./canonicalJson.ts";
export {
  ModelRoutingEvalDigestError,
  ModelRoutingValidationError,
  computeEvalDigest,
  validateCatalogAdditionsFile,
  validateEvalsFile,
  validateOverridesFile,
  type EvalDigestSpec,
} from "./evals.ts";
export { listHarnessProfiles, lookupHarnessProfile } from "./harnessProfiles.ts";
export {
  ModelRoutingLedgerError,
  ModelRoutingLedgerService,
  layer as layerModelRoutingLedgerService,
  type ModelRoutingLedgerServiceShape,
  type ModelRoutingSkipRecordResult,
  type ModelRoutingWriteRecordResult,
} from "./ledgerService.ts";
export {
  formatQualificationKey,
  normalizeOptions,
  type NormalizedOptionsResult,
  type QualificationKeyInput,
} from "./options.ts";
export {
  computePolicyDigest,
  computePolicyDigestFromDir,
  type PolicyDigestInput,
} from "./policyDigest.ts";
export {
  encodeRecordPath,
  encodeRecordPathSegment,
  resolveRecordConflict,
  validateRecordAtPath,
  type RecordPathFields,
} from "./records.ts";
export {
  admitResolvedRoute,
  type AdmissionContext,
  type AdmissionResult,
  type ResolvedRouteAdmission,
} from "./admission.ts";
export {
  computeDiscovery,
  evaluateEvalGate,
  makeEvalGrantRegistry,
  selectAttestedRoute,
  type EvalGateInput,
  type EvalGateResult,
  type EvalGrant,
  type EvalGrantRegistry,
  type EvalTarget,
  type OfferedModel,
} from "./evalRunner.ts";
export {
  effectiveHealth,
  headroomRank,
  makeRouteHealthStore,
  type HealthKey,
  type RouteHealthStore,
  type StoredHealth,
} from "./health.ts";
export { normalizedOptionsHash } from "./options.ts";
export {
  buildRouteInventory,
  resolveAccountPoolId,
  resolveRouteAttestation,
  type RouteCandidate,
} from "./routes.ts";
export {
  ModelRoutingEvalExecutor,
  ModelRoutingRouteSource,
  ModelRoutingService,
  layer as layerModelRoutingService,
  type EvalExecution,
  type ModelRoutingServiceShape,
} from "./service.ts";
export {
  optionsHashOf,
  solve,
  validateAssignment,
  type SolverCandidate,
  type SolverContext,
} from "./solver.ts";
export {
  resolveEffectiveAccess,
  verifyTurn,
  type AssignedTurn,
  type TurnVerificationInput,
  type TurnVerificationResult,
} from "./turnVerification.ts";
