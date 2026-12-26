import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  MODEL_ROUTING_SCHEMA_VERSION,
  type ModelRoutingCandidateRef,
  type ModelRoutingCatalogEntry,
  type ModelRoutingEffectiveHealth,
  type ModelRoutingEvalDefinition,
  type ModelRoutingEvalsFile,
  type ModelRoutingHealthReport,
  type ModelRoutingLedgerStatus,
  type ModelRoutingPolicySnapshot,
  type ModelRoutingRecord,
  type ModelRoutingRequestEvidence,
  type ModelRoutingResolveInput,
  type ModelRoutingRoute,
  type ModelRoutingRunRecord,
  type ModelRoutingSlot,
} from "@t3tools/contracts/modelRouting";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import {
  BUILTIN_CANONICAL_CATALOG_ENTRIES,
  ModelRoutingEvalExecutor,
  ModelRoutingLedgerService,
  ModelRoutingRouteSource,
  ModelRoutingService,
  admitResolvedRoute,
  buildRouteInventory,
  computeDiscovery,
  createCanonicalCatalog,
  effectiveHealth,
  evaluateEvalGate,
  headroomRank,
  layerModelRoutingService,
  makeEvalGrantRegistry,
  makeRouteHealthStore,
  normalizedOptionsHash,
  optionsHashOf,
  resolveAccountPoolId,
  resolveEffectiveAccess,
  resolveRouteAttestation,
  selectAttestedRoute,
  solve,
  validateAssignment,
  verifyTurn,
  type ModelRoutingServiceShape,
  type SolverCandidate,
  type StoredHealth,
} from "./index.ts";
import * as ModelRoutingInMemory from "../../testkit/ModelRoutingInMemory.ts";
import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";
import { harnessProfileVersionFor } from "./harnessProfiles.ts";
import { offeredModelsFromProviders, routeCandidatesFromProviders } from "./service.ts";
import {
  ModelRoutingTurnRunner,
  classifyEvalTurnError,
  evalTurnHttpStatus,
  toRuntimePolicy,
} from "./turnRunner.ts";

const catalog = createCanonicalCatalog();
const DIGEST = "a".repeat(64);
const T0 = Date.parse("2026-12-07T00:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const HEALTHY: ModelRoutingEffectiveHealth = {
  tier: "healthy",
  usable: true,
  headroomPercent: 80,
  recoversAt: null,
  quotaRecovery: false,
};
const UNKNOWN: ModelRoutingEffectiveHealth = {
  tier: "unknown",
  usable: true,
  headroomPercent: null,
  recoversAt: null,
  quotaRecovery: false,
};
const degraded = (headroom: number): ModelRoutingEffectiveHealth => ({
  tier: "degraded",
  usable: true,
  headroomPercent: headroom,
  recoversAt: null,
  quotaRecovery: false,
});

const evalDef = (
  evalId: string,
  overrides: Partial<ModelRoutingEvalDefinition> = {},
): ModelRoutingEvalDefinition => ({
  evalId,
  evalVersion: 1,
  name: evalId,
  command: ["./run.sh"],
  inputs: ["run.sh"],
  passBar: 0.5,
  harnessAccess: "read_only",
  requiresStructuredOutput: false,
  ...overrides,
});

describe("routes", () => {
  const base = {
    environmentId: "env-1",
    providerInstanceId: "codex",
    driverKind: "codex",
    model: "gpt-6.1-sol",
    reportsRequestEvidence: true,
  };

  it("attests only direct routes with evidence and unmodified options by default", () => {
    expect([
      resolveRouteAttestation(base, { routes: [] }),
      resolveRouteAttestation({ ...base, reportsRequestEvidence: false }, { routes: [] }),
      resolveRouteAttestation({ ...base, optionsModified: true }, { routes: [] }),
      resolveRouteAttestation({ ...base, baseUrl: "https://proxy.local" }, { routes: [] }),
      resolveRouteAttestation({ ...base, ecpa: {} }, { routes: [] }),
    ]).toEqual(["attested", "unattested", "unattested", "unattested", "unattested"]);
  });

  it("lets routes.json attest a proxied route only with all three guarantees", () => {
    const entry = {
      providerInstanceId: "codex",
      accountPoolId: "ecpa-default",
      attestedNoCrossFamilyFallback: true,
      attestedNoSameFamilyDowngrade: true,
      attestedOptionsPassthrough: true,
    };
    expect([
      resolveRouteAttestation({ ...base, ecpa: {} }, { routes: [entry] }),
      resolveRouteAttestation(
        { ...base, ecpa: {} },
        { routes: [{ ...entry, attestedOptionsPassthrough: false }] },
      ),
      resolveRouteAttestation(base, {
        routes: [{ ...entry, accountPoolId: "default", attestedNoSameFamilyDowngrade: false }],
      }),
    ]).toEqual(["attested", "unattested", "unattested"]);
  });

  it("models ECPA as one opaque pool", () => {
    expect([
      resolveAccountPoolId(base),
      resolveAccountPoolId({ ...base, ecpa: {} }),
      resolveAccountPoolId({ ...base, ecpa: { endpointName: "team-east" } }),
    ]).toEqual(["default", "ecpa-default", "team-east"]);
  });

  it("builds an inventory with catalog families and harness access", () => {
    expect(
      buildRouteInventory(
        [base, base, { ...base, model: "mystery-model" }],
        { routes: [] },
        catalog,
      ),
    ).toEqual([
      {
        environmentId: "env-1",
        providerInstanceId: "codex",
        model: "gpt-6.1-sol",
        accountPoolId: "default",
        driverKind: "codex",
        canonicalModel: "gpt-6.1-sol",
        family: "openai",
        attestation: "attested",
        access: ["read_only", "worktree_write"],
        structuredOutput: true,
      },
      {
        environmentId: "env-1",
        providerInstanceId: "codex",
        model: "mystery-model",
        accountPoolId: "default",
        driverKind: "codex",
        canonicalModel: "unknown",
        family: "unknown",
        attestation: "attested",
        access: [],
        structuredOutput: false,
      },
    ]);
  });
});

describe("health", () => {
  const measured = (
    remaining5h: number,
    remainingWeekly: number,
    measuredAt: number,
    resetsAt: string | null = null,
  ): StoredHealth => ({
    state: "measured",
    window5h: { remainingPercent: remaining5h, resetsAt },
    windowWeekly: { remainingPercent: remainingWeekly, resetsAt: null },
    measuredAt,
    ttlMs: 60_000,
  });

  it("classifies fresh measurements by the tighter window", () => {
    expect([
      effectiveHealth(measured(80, 40, T0), T0, catalog).tier,
      effectiveHealth(measured(80, 29.9, T0), T0, catalog).tier,
      effectiveHealth(measured(30, 90, T0), T0, catalog).tier,
      effectiveHealth(undefined, T0, catalog).tier,
    ]).toEqual(["healthy", "degraded", "healthy", "unknown"]);
  });

  it("decays stale measurements to unknown after the TTL", () => {
    expect(effectiveHealth(measured(80, 80, T0), T0 + 60_001, catalog)).toEqual(UNKNOWN);
  });

  it("holds exhaustion past the TTL until resetsAt", () => {
    const stored = measured(1, 80, T0, iso(T0 + 3_600_000));
    expect([
      effectiveHealth(stored, T0 + 120_000, catalog),
      effectiveHealth(stored, T0 + 3_600_001, catalog),
    ]).toEqual([
      {
        tier: "exhausted",
        usable: false,
        headroomPercent: 1,
        recoversAt: iso(T0 + 3_600_000),
        quotaRecovery: true,
      },
      UNKNOWN,
    ]);
  });

  it("clears an exhaustion hold on a fresh recovery report and keys by canonical model", () => {
    const store = makeRouteHealthStore(catalog);
    const route = {
      environmentId: "env-1",
      providerInstanceId: "claude",
      model: "claude-opus-5-5-20261101",
      accountPoolId: "default",
      driverKind: "claudeAgent",
    };
    const window = (remainingPercent: number) => ({ remainingPercent, resetsAt: null });
    const first = store.report(
      route,
      { state: "measured", window5h: window(1), windowWeekly: window(90) },
      T0,
    );
    const key = { ...route, canonicalModel: first.canonicalModel };
    const held = store.effective(key, T0 + 600_000).tier;
    store.report(
      { ...route, model: "claude-opus-5-5" },
      { state: "measured", window5h: window(45), windowWeekly: window(90) },
      T0 + 600_000,
    );
    expect([first.canonicalModel, held, store.effective(key, T0 + 600_000).tier]).toEqual([
      "claude-opus-5-5",
      "exhausted",
      "healthy",
    ]);
  });

  it("trips until `until`, and auto-clears uncataloged trips once the catalog maps the model", () => {
    const trip: StoredHealth = {
      state: "tripped",
      errorClass: "rate_limited",
      until: iso(T0 + 1000),
      reason: "429",
      reportedAt: T0,
    };
    const uncataloged: StoredHealth = {
      state: "tripped",
      errorClass: "served_model_uncataloged",
      until: null,
      uncatalogedRawModelId: "gpt-7-preview",
      reason: "served an unknown model",
      reportedAt: T0,
    };
    const extended = createCanonicalCatalog([
      {
        driverKind: "codex",
        providerModelId: "gpt-7-preview",
        canonicalModel: "gpt-7-preview",
        family: "openai",
        harnessCapabilities: { access: ["read_only"], structuredOutput: true },
        rawModelIds: ["gpt-7-preview"],
      },
    ]);
    expect([
      effectiveHealth(trip, T0, catalog).tier,
      effectiveHealth(trip, T0 + 1000, catalog).tier,
      effectiveHealth(uncataloged, T0 + 10 ** 9, catalog).tier,
      effectiveHealth(uncataloged, T0, extended).tier,
    ]).toEqual(["tripped", "unknown", "tripped", "unknown"]);
  });

  it("ranks unknown between healthy and degraded", () => {
    expect(
      headroomRank(HEALTHY) > headroomRank(UNKNOWN) &&
        headroomRank(UNKNOWN) > headroomRank(degraded(29)),
    ).toEqual(true);
  });
});

const evidence = (
  overrides: Partial<ModelRoutingRequestEvidence> = {},
): ModelRoutingRequestEvidence => ({
  requestId: "r1",
  role: "primary",
  rawModelId: "claude-opus-5-5-20261101",
  canonicalModel: "claude-opus-5-5",
  family: "anthropic",
  executedOptions: { effort: "high" },
  ...overrides,
});

const assigned = {
  canonicalModel: "claude-opus-5-5",
  family: "anthropic",
  harnessProfileVersion: "claudeAgent:v1",
  options: { effort: "high" },
};

describe("turn verification", () => {
  const verify = (
    requestEvidence: ReadonlyArray<ModelRoutingRequestEvidence>,
    attestation: "attested" | "unattested" = "attested",
  ) => verifyTurn({ assigned, attestation, requestEvidence, catalog });
  const codes = (result: ReturnType<typeof verify>) =>
    result.ok ? [] : result.failures.map((failure) => failure.code);

  it("passes a primary and subagent that served the assigned model with executed options", () => {
    expect(
      verify([
        evidence(),
        evidence({ requestId: "r2", role: "subagent", rawModelId: "claude-opus-5-5" }),
        evidence({ requestId: "r3", role: "auxiliary", rawModelId: "claude-haiku-5-5" }),
        evidence({ requestId: "r4", role: "auxiliary", rawModelId: "gpt-6-luna", t3Sidecar: true }),
      ]),
    ).toEqual({ ok: true, servedModelIds: ["claude-opus-5-5", "claude-opus-5-5-20261101"] });
  });

  it("rejects each way a turn can fail to prove what ran", () => {
    expect([
      codes(verify([evidence({ role: "subagent" })])),
      codes(verify([evidence({ rawModelId: null })])),
      codes(verify([evidence({ rawModelId: "claude-mystery" })])),
      codes(verify([evidence({ rawModelId: "claude-sonnet-5-5" })])),
      codes(
        verify([
          evidence(),
          evidence({ requestId: "a", role: "auxiliary", rawModelId: "gpt-6-luna" }),
        ]),
      ),
      codes(verify([evidence({ executedOptions: { effort: "low" } })])),
      codes(verify([Struct.omit(evidence(), ["executedOptions"])])),
    ]).toEqual([
      ["no_primary_request"],
      ["missing_raw_model_id"],
      ["served_model_uncataloged"],
      ["served_model_mismatch"],
      ["auxiliary_not_allowed"],
      ["options_mismatch"],
      ["options_unproven"],
    ]);
  });

  it("accepts outbound options only on an attested route", () => {
    const outbound = {
      ...Struct.omit(evidence(), ["executedOptions"]),
      outboundOptions: { effort: "high" },
    };
    expect([
      codes(verify([outbound], "attested")),
      codes(verify([outbound], "unattested")),
    ]).toEqual([[], ["options_unproven"]]);
  });

  it("only grants access the harness supports", () => {
    expect([
      resolveEffectiveAccess("read_only", ["read_only", "worktree_write"]),
      resolveEffectiveAccess("read_only", ["worktree_write"]),
    ]).toEqual(["read_only", null]);
  });
});

const ROUTE_ID = {
  environmentId: "env-1",
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  accountPoolId: "default",
};

const runRecord = (
  runId: string,
  overrides: Partial<ModelRoutingRunRecord> = {},
): ModelRoutingRunRecord => ({
  runId,
  route: ROUTE_ID,
  driverKind: "claudeAgent",
  canonicalModel: "claude-opus-5-5",
  family: "anthropic",
  options: { effort: "high" },
  attestation: "attested",
  effectiveAccess: "read_only",
  structuredOutput: true,
  requestEvidence: [evidence()],
  ...overrides,
});

describe("eval gate", () => {
  const gate = (overrides: Partial<Parameters<typeof evaluateEvalGate>[0]> = {}) =>
    evaluateEvalGate({
      evalDefinition: evalDef("e1", { requiresStructuredOutput: true }),
      report: { runIds: ["a", "b"], sampleCount: 2, score: 0.9 },
      observedTargetRuns: [runRecord("a"), runRecord("b")],
      pinnedEvalDigest: DIGEST,
      currentEvalDigest: DIGEST,
      target: {
        driverKind: "claudeAgent",
        providerModelId: "claude-opus-5-5",
        canonicalModel: "claude-opus-5-5",
        options: { effort: "high" },
        family: "anthropic",
        harnessProfileVersion: "claudeAgent:v1",
      },
      catalog,
      ...overrides,
    });
  const failureCount = (result: ReturnType<typeof gate>) =>
    result.ok ? 0 : result.failures.length;

  it("passes when every observed run is verified and the report matches them", () => {
    expect(gate()).toEqual({ ok: true, servedModelIds: ["claude-opus-5-5-20261101"] });
  });

  it("fails closed on each gate condition", () => {
    expect([
      failureCount(
        gate({ observedTargetRuns: [], report: { runIds: [], sampleCount: 0, score: 1 } }),
      ),
      failureCount(gate({ report: { runIds: ["a", "b"], sampleCount: 3, score: 1 } })),
      failureCount(gate({ report: { runIds: ["a", "c"], sampleCount: 2, score: 1 } })),
      failureCount(
        gate({
          observedTargetRuns: [
            runRecord("a"),
            runRecord("b", { effectiveAccess: "worktree_write" }),
          ],
        }),
      ),
      failureCount(
        gate({ observedTargetRuns: [runRecord("a"), runRecord("b", { structuredOutput: false })] }),
      ),
      failureCount(gate({ currentEvalDigest: "b".repeat(64) })),
      failureCount(
        gate({
          observedTargetRuns: [
            runRecord("a"),
            runRecord("b", { requestEvidence: [evidence({ rawModelId: "claude-sonnet-5-5" })] }),
          ],
        }),
      ),
    ]).toEqual([2, 1, 1, 1, 1, 1, 1]);
  });

  it("issues single-use target and grader grants and tracks observed runs per target token", () => {
    let counter = 0;
    const registry = makeEvalGrantRegistry(() => `token-${(counter += 1)}`);
    const issued = registry.issue({
      evalId: "e1",
      evalDigest: DIGEST,
      route: ROUTE_ID,
      canonicalModel: "claude-opus-5-5",
      withGrader: true,
    });
    const recordedOnGrader = registry.recordTargetRun("token-2", runRecord("x"));
    registry.recordTargetRun(issued.targetToken, runRecord("a"));
    const observed = registry.observedTargetRuns(issued.targetToken).map((run) => run.runId);
    registry.revoke(issued.targetToken);
    expect([issued, recordedOnGrader, observed, registry.lookup(issued.targetToken)]).toEqual([
      { targetToken: "token-1", graderToken: "token-2" },
      false,
      ["a"],
      undefined,
    ]);
  });
});

const ROUTE: ModelRoutingRoute = {
  ...ROUTE_ID,
  driverKind: "claudeAgent",
  canonicalModel: "claude-opus-5-5",
  family: "anthropic",
  attestation: "attested",
  access: ["read_only", "worktree_write"],
  structuredOutput: true,
};

const record = (overrides: Partial<ModelRoutingRecord> = {}): ModelRoutingRecord => {
  const options = overrides.options ?? { effort: "high" };
  return {
    schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
    driverKind: "claudeAgent",
    harnessProfileVersion: "claudeAgent:v1",
    canonicalModel: "claude-opus-5-5",
    family: "anthropic",
    options,
    optionsHash: normalizedOptionsHash(options),
    evalId: "e1",
    evalVersion: 1,
    evalDigest: DIGEST,
    status: "passed",
    score: 0.9,
    sampleCount: 1,
    servedModelIds: ["claude-opus-5-5-20261101"],
    evaluatedAt: "2026-12-01T00:00:00.000Z",
    evaluatedOnMachine: "env-1",
    ...overrides,
  };
};

const snapshotWith = (
  records: ReadonlyArray<ModelRoutingRecord>,
  evals: ModelRoutingEvalsFile = { defaultOptionTargets: [], evals: [evalDef("e1")] },
  bans: ModelRoutingPolicySnapshot["overrides"]["bans"] = [],
): ModelRoutingPolicySnapshot => ({
  headCommit: "abc",
  policyDigest: DIGEST,
  evals,
  catalogAdditions: { additions: [] },
  overrides: { bans },
  records: Object.fromEntries(records.map((entry, index) => [`r${index}`, entry])),
});

describe("admission split", () => {
  const admit = (
    grant: Parameters<typeof admitResolvedRoute>[0]["grant"],
    snapshot: ModelRoutingPolicySnapshot | null,
    health: ModelRoutingEffectiveHealth = HEALTHY,
    lookupGrant: Parameters<typeof admitResolvedRoute>[1]["lookupGrant"] = () => undefined,
  ) =>
    admitResolvedRoute(
      {
        grant,
        route: ROUTE,
        options: { effort: "high" },
        requestedAccess: "read_only",
        requiresEvals: ["e1"],
        policyDigest: "audit-only",
      },
      { health, snapshot, lookupGrant },
    );

  it("admits a qualified production turn and records the policy digest for audit only", () => {
    expect(admit({ kind: "production" }, snapshotWith([record()]))).toEqual({
      admitted: true,
      effectiveAccess: "read_only",
      grantKind: "production",
      auditPolicyDigest: "audit-only",
    });
  });

  it("runs qualification on production grants only, and route checks on every grant", () => {
    const grant = {
      kind: "eval_target" as const,
      token: "t",
      evalId: "e1",
      evalDigest: DIGEST,
      route: ROUTE_ID,
      canonicalModel: "claude-opus-5-5",
    };
    const lookup = (token: string) => (token === "t" ? grant : undefined);
    expect([
      admit({ kind: "production" }, snapshotWith([])).admitted,
      admit(
        { kind: "production" },
        snapshotWith([record()], undefined, [
          { canonicalModel: "claude-opus-5-5", reason: "bad", since: "2026-12-01T00:00:00Z" },
        ]),
      ).admitted,
      admit({ kind: "eval_target", token: "t" }, snapshotWith([]), HEALTHY, lookup).admitted,
      admit({ kind: "eval_target", token: "forged" }, snapshotWith([]), HEALTHY, lookup).admitted,
      admit(
        { kind: "eval_target", token: "t" },
        snapshotWith([]),
        { ...UNKNOWN, tier: "tripped", usable: false },
        lookup,
      ).admitted,
    ]).toEqual([false, false, true, false, false]);
  });
});

describe("discovery", () => {
  const effort: ProviderOptionDescriptor = {
    id: "effort",
    label: "Effort",
    type: "select",
    options: [
      { id: "low", label: "Low" },
      { id: "high", label: "High", isDefault: true },
    ],
  };

  it("reports uncataloged models, per-target missing evals, drift and uncataloged snapshots", () => {
    const evals: ModelRoutingEvalsFile = {
      defaultOptionTargets: [
        { effort: "high" },
        { effort: "low" },
        { effort: "ultra" },
        { mode: "x" },
      ],
      evals: [evalDef("e1"), evalDef("e2")],
    };
    expect(
      computeDiscovery({
        catalog,
        offeredModels: [
          {
            driverKind: "claudeAgent",
            providerModelId: "claude-opus-5-5",
            optionDescriptors: [effort],
          },
          { driverKind: "codex", providerModelId: "gpt-mystery", optionDescriptors: [] },
        ],
        servedRawModelIds: [
          "claude-opus-5-5-20261201",
          "claude-unknown-1",
          "claude-opus-5-5-20261101",
        ],
        evals,
        records: [
          record(),
          record({ evalId: "e2" }),
          record({ evalId: "e1", options: { effort: "low" } }),
        ],
        harnessProfileVersionFor: (driverKind) => `${driverKind}:v1`,
      }),
    ).toEqual({
      uncatalogedModels: [
        {
          driverKind: "codex",
          providerModelId: "gpt-mystery",
          canonicalModel: "unknown",
          family: "unknown",
        },
      ],
      unevaluatedModels: [
        {
          driverKind: "claudeAgent",
          providerModelId: "claude-opus-5-5",
          canonicalModel: "claude-opus-5-5",
          family: "anthropic",
          options: { effort: "low" },
          optionsHash: normalizedOptionsHash({ effort: "low" }),
          missingEvalIds: ["e2"],
        },
      ],
      snapshotDrifts: [
        {
          rawModelId: "claude-opus-5-5-20261201",
          canonicalModel: "claude-opus-5-5",
          family: "anthropic",
        },
      ],
      uncatalogedSnapshots: [
        { rawModelId: "claude-unknown-1", canonicalModel: "unknown", family: "unknown" },
      ],
    });
  });

  it("refuses eval targets without an attested route", () => {
    const target = {
      driverKind: "claudeAgent",
      providerModelId: "claude-opus-5-5",
      canonicalModel: "claude-opus-5-5",
      options: {},
    };
    expect([
      selectAttestedRoute([ROUTE], target),
      selectAttestedRoute([{ ...ROUTE, attestation: "unattested" }], target),
    ]).toEqual([ROUTE, undefined]);
  });
});

const ref = (
  providerInstanceId: string,
  canonicalModel: string,
  overrides: Partial<ModelRoutingCandidateRef> = {},
): ModelRoutingCandidateRef => ({
  environmentId: "env-1",
  providerInstanceId,
  model: canonicalModel,
  accountPoolId: "default",
  driverKind: providerInstanceId,
  canonicalModel,
  options: {},
  ...overrides,
});

const candidate = (
  providerInstanceId: string,
  canonicalModel: string,
  family: string,
  overrides: Partial<SolverCandidate> = {},
): SolverCandidate => {
  const candidateRef = overrides.ref ?? ref(providerInstanceId, canonicalModel);
  return {
    ref: candidateRef,
    family,
    optionsHash: optionsHashOf(candidateRef.options),
    attestation: "attested",
    access: ["read_only", "worktree_write"],
    structuredOutput: true,
    health: HEALTHY,
    evalScores: { e1: 0.8 },
    banned: false,
    ...overrides,
  };
};

const slot = (name: string, overrides: Partial<ModelRoutingSlot> = {}): ModelRoutingSlot => ({
  slot: name,
  access: "read_only",
  structuredOutput: false,
  weight: "normal",
  requiresEvals: ["e1"],
  ...overrides,
});

const picked = (result: ReturnType<typeof solve>) =>
  result.status === "ok"
    ? Object.fromEntries(
        result.assignments.map((entry) => [entry.slot, entry.candidate.canonicalModel]),
      )
    : result;

describe("solver", () => {
  const evals = [
    evalDef("e1"),
    evalDef("e2", { harnessAccess: "worktree_write", requiresStructuredOutput: true }),
  ];
  const claude = candidate("claude", "claude-opus-5-5", "anthropic");
  const codex = candidate("codex", "gpt-6.1-sol", "openai", { evalScores: { e1: 0.95 } });

  it("rejects empty requiresEvals and slots no eval can qualify", () => {
    expect([
      solve({ slots: [slot("a", { requiresEvals: [] })] }, { candidates: [claude], evals }),
      solve(
        { slots: [slot("a", { access: "worktree_write" }), slot("b", { structuredOutput: true })] },
        { candidates: [claude], evals },
      ),
    ]).toEqual([
      { status: "invalid", errors: ["Slot a has empty requiresEvals."] },
      {
        status: "invalid",
        errors: [
          "Slot a needs an eval with harnessAccess worktree_write.",
          "Slot b needs an eval with harnessAccess read_only that requires structured output.",
        ],
      },
    ]);
  });

  it("applies constraint-graph eligibility to both endpoints symmetrically", () => {
    const unattested = candidate("proxy", "gpt-6-luna", "openai", {
      attestation: "unattested",
      evalScores: { e1: 1 },
    });
    const input: ModelRoutingResolveInput = {
      slots: [slot("a"), slot("b")],
      constraints: [{ slots: ["a", "b"], kind: "different_family" }],
    };
    const result = picked(solve(input, { candidates: [claude, codex, unattested], evals }));
    const unconstrained = picked(
      solve({ slots: [slot("a")] }, { candidates: [claude, unattested], evals }),
    );
    expect([result, unconstrained]).toEqual([
      { a: "claude-opus-5-5", b: "gpt-6.1-sol" },
      { a: "gpt-6-luna" },
    ]);
  });

  it("treats finished pins as history only and keeps in-flight pins fixed", () => {
    const bannedPin = {
      state: "finished" as const,
      candidate: ref("claude", "claude-opus-5-5"),
      family: "anthropic",
    };
    const result = solve(
      {
        slots: [
          slot("done", { pinned: bannedPin }),
          slot("live", { pinned: { ...bannedPin, state: "in_flight" } }),
          slot("next"),
        ],
      },
      { candidates: [claude, codex], evals },
    );
    expect(
      result.status === "ok"
        ? result.assignments.map((entry) => [
            entry.slot,
            entry.candidate.canonicalModel,
            entry.pinned,
          ])
        : result,
    ).toEqual([
      ["live", "claude-opus-5-5", true],
      ["next", "claude-opus-5-5", false],
    ]);
  });

  it("prefers no new families, then warns when that costs more than 0.05 of score", () => {
    const result = solve(
      { slots: [slot("a")], historicalFamilies: ["anthropic"] },
      { candidates: [claude, codex], evals },
    );
    expect(
      result.status === "ok"
        ? [result.assignments[0]?.candidate.canonicalModel, result.warnings.map((w) => w.code)]
        : result,
    ).toEqual(["claude-opus-5-5", ["failover_score_drop"]]);
  });

  it("keeps heavy slots off degraded routes, then maximizes score", () => {
    const degradedCodex = { ...codex, health: degraded(10) };
    expect([
      picked(
        solve(
          { slots: [slot("a", { weight: "heavy" })] },
          { candidates: [claude, degradedCodex], evals },
        ),
      ),
      picked(
        solve(
          { slots: [slot("a", { weight: "conditional" })] },
          { candidates: [claude, degradedCodex], evals },
        ),
      ),
    ]).toEqual([{ a: "claude-opus-5-5" }, { a: "gpt-6.1-sol" }]);
  });

  it("avoids co-locating heavy slots on a pool under 50%", () => {
    const low = { ...HEALTHY, headroomPercent: 40 };
    const poolA = candidate("claude", "claude-opus-5-5", "anthropic", { health: low });
    const poolB = candidate("claude", "claude-opus-5-5", "anthropic", {
      ref: ref("claude", "claude-opus-5-5", { accountPoolId: "second" }),
      health: low,
      evalScores: { e1: 0.7 },
    });
    const result = solve(
      { slots: [slot("a", { weight: "heavy" }), slot("b", { weight: "heavy" })] },
      { candidates: [poolA, poolB], evals },
    );
    expect(
      result.status === "ok"
        ? result.assignments.map((entry) => entry.candidate.accountPoolId).sort()
        : result,
    ).toEqual(["default", "second"]);
  });

  it("breaks full ties by the total order and honors preferredRoute", () => {
    const twinA = candidate("claude-a", "claude-opus-5-5", "anthropic");
    const twinB = candidate("claude-b", "claude-opus-5-5", "anthropic");
    const preferB = slot("a", {
      preferredRoute: {
        environmentId: "env-1",
        providerInstanceId: "claude-b",
        model: "claude-opus-5-5",
        accountPoolId: "default",
      },
    });
    const instanceOf = (result: ReturnType<typeof solve>) =>
      result.status === "ok" ? result.assignments[0]?.candidate.providerInstanceId : result.status;
    expect([
      instanceOf(solve({ slots: [slot("a")] }, { candidates: [twinB, twinA], evals })),
      instanceOf(solve({ slots: [preferB] }, { candidates: [twinA, twinB], evals })),
    ]).toEqual(["claude-a", "claude-b"]);
  });

  it("simulates only quota-exhaustion recoveries for earliestResetAt", () => {
    const exhausted = {
      ...claude,
      health: {
        tier: "exhausted" as const,
        usable: false,
        headroomPercent: 1,
        recoversAt: iso(T0 + 7_200_000),
        quotaRecovery: true,
      },
    };
    const rateLimited = {
      ...codex,
      health: {
        tier: "tripped" as const,
        usable: false,
        headroomPercent: null,
        recoversAt: iso(T0 + 60_000),
        quotaRecovery: false,
      },
    };
    expect([
      solve({ slots: [slot("a")] }, { candidates: [exhausted, rateLimited], evals }),
      solve({ slots: [slot("a")] }, { candidates: [rateLimited], evals }),
    ]).toEqual([
      {
        status: "infeasible",
        reason: "No usable qualified route for slot(s): a.",
        earliestResetAt: iso(T0 + 7_200_000),
      },
      {
        status: "infeasible",
        reason: "No usable qualified route for slot(s): a.",
        earliestResetAt: null,
      },
    ]);
  });

  it("solves large requests, rules out contradictions, and never calls an undecided one infeasible", () => {
    const names = (count: number) =>
      Array.from({ length: count }, (_, index) => `s${String(index).padStart(2, "0")}`);
    const routes = (count: number, overrides: (index: number) => Partial<SolverCandidate>) =>
      names(count).map((name, index) =>
        candidate(name, `m-${name}`, `f${index}`, overrides(index)),
      );
    const outcome = (result: ReturnType<typeof solve>) => [
      result.status,
      result.status === "ok" ? result.provenOptimal : undefined,
    ];
    const allDifferent = (slots: ReadonlyArray<string>) =>
      slots.flatMap((left, index) =>
        slots
          .slice(index + 1)
          .map((right) => ({ slots: [left, right] as const, kind: "different_family" as const })),
      );

    const equal = routes(15, () => ({ family: "openai" }));
    const solved = solve(
      { slots: names(5).map((name) => slot(name)) },
      { candidates: equal, evals },
    );
    expect([outcome(solved), picked(solved)]).toEqual([
      ["ok", undefined],
      { s00: "m-s00", s01: "m-s00", s02: "m-s00", s03: "m-s00", s04: "m-s00" },
    ]);

    const contradiction = solve(
      {
        slots: names(12).map((name) => slot(name)),
        constraints: [
          { slots: ["s10", "s11"], kind: "same_family" },
          { slots: ["s10", "s11"], kind: "different_family" },
        ],
      },
      { candidates: equal, evals },
    );
    expect(contradiction).toEqual({
      status: "infeasible",
      reason: "No assignment satisfies every constraint.",
      earliestResetAt: null,
    });

    const lowPools = routes(12, (index) => ({
      health: { ...HEALTHY, headroomPercent: 20 + index },
    }));
    const heavy = names(10).map((name) => slot(name, { weight: "heavy" }));
    const cutShort = solve({ slots: heavy }, { candidates: lowPools, evals });
    expect([outcome(cutShort), picked(cutShort)]).toEqual([
      ["ok", false],
      Object.fromEntries(names(10).map((name) => [name, "m-s06"])),
    ]);
    expect(
      cutShort.status === "ok" &&
        validateAssignment(
          { slots: heavy, assignments: [...cutShort.assignments] },
          { candidates: lowPools, evals },
        ),
    ).toEqual({ valid: true, violations: [] });

    const crowded = {
      slots: names(20).map((name) => slot(name)),
      constraints: allDifferent(names(20)),
    };
    const undecided = solve(crowded, { candidates: routes(19, () => ({})), evals });
    expect(undecided).toEqual({
      status: "invalid",
      errors: [
        "The search reached its work limit before it found or ruled out an assignment. Resolve fewer slots or constraints at a time.",
      ],
    });

    // The first reset fills the gate but leaves the rest undecided; the second frees a route for all.
    const usedUpUntil = (at: number) => ({
      health: {
        tier: "exhausted" as const,
        usable: false,
        headroomPercent: 0,
        recoversAt: iso(at),
        quotaRecovery: true,
      },
    });
    const gate = candidate("gate", "m-gate", "gate", {
      ...usedUpUntil(T0 + 3_600_000),
      evalScores: { e2: 0.9 },
    });
    const lastFree = (index: number) => (index === 19 ? usedUpUntil(T0 + 7_200_000) : {});
    expect(
      solve(
        {
          ...crowded,
          slots: [
            slot("gate", { access: "worktree_write", requiresEvals: ["e2"] }),
            ...crowded.slots,
          ],
        },
        { candidates: [gate, ...routes(20, lastFree)], evals },
      ),
    ).toEqual({
      status: "infeasible",
      reason: "No usable qualified route for slot(s): gate.",
      earliestResetAt: iso(T0 + 7_200_000),
    });
  });

  it("bounds its work when every trade-off of score for cost between slots has to be weighed", () => {
    // Each slot can give up its own share of score for as much cost, so no combination beats another.
    const weigh = (count: number) => {
      const own = Array.from({ length: count }, (_, index) => `e${String(index).padStart(2, "0")}`);
      const route = (model: string, given: (index: number) => number) => {
        const perSlot = (base: number) =>
          Object.fromEntries(own.map((evalId, index) => [evalId, base - given(index)]));
        return candidate("codex", model, "openai", {
          evalScores: perSlot(0.9),
          evalCosts: perSlot(0.02),
        });
      };
      let work = 0;
      const counted = (compute: (...values: Array<number>) => number) => ({
        value: (...values: Array<number>) => {
          work += 1;
          if (work > 5_000_000) throw new Error("The solver kept working past its limit.");
          return compute(...values);
        },
      });
      vi.stubGlobal(
        "Math",
        Object.create(Math, { abs: counted(Math.abs), min: counted(Math.min) }),
      );
      try {
        const result = solve(
          { slots: own.map((evalId) => slot(evalId, { requiresEvals: [evalId] })) },
          {
            candidates: [route("best", () => 0), route("cheap", (index) => 2 ** index * 1e-9)],
            evals: own.map((evalId) => evalDef(evalId)),
          },
        );
        return { result, work };
      } finally {
        vi.unstubAllGlobals();
      }
    };

    const summary = ({ result, work }: ReturnType<typeof weigh>) => ({
      status: result.status,
      provenOptimal: result.status === "ok" ? result.provenOptimal : null,
      picks: picked(result),
      work,
    });
    const everySlot = (count: number, model: string) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`e${String(index).padStart(2, "0")}`, model]),
      );
    expect(summary(weigh(14))).toEqual({
      status: "ok",
      provenOptimal: undefined,
      picks: everySlot(14, "cheap"),
      work: 99_108,
    });
    expect(summary(weigh(24))).toEqual({
      status: "ok",
      provenOptimal: false,
      picks: everySlot(24, "best"),
      work: 1_048_732,
    });
  });

  it("validates proposed assignments", () => {
    expect([
      validateAssignment(
        {
          slots: [slot("a"), slot("b")],
          constraints: [{ slots: ["a", "b"], kind: "different_family" }],
          assignments: [
            { slot: "a", candidate: claude.ref },
            { slot: "b", candidate: claude.ref },
          ],
        },
        { candidates: [claude, codex], evals },
      ),
      validateAssignment(
        { slots: [slot("a")], assignments: [{ slot: "a", candidate: ref("x", "y") }] },
        { candidates: [claude], evals },
      ),
    ]).toEqual([
      { valid: false, violations: ["Constraint different_family between a and b does not hold."] },
      { valid: false, violations: ["Slot a: y on x is not a usable qualified route."] },
    ]);
  });

  it("prefers cheaper candidate within 0.02 score band and keeps higher score outside band", () => {
    const expensive = {
      ...claude,
      evalScores: { e1: 0.9 },
      evalCosts: { e1: 0.05 },
    };
    const cheaperNearTie = {
      ...codex,
      evalScores: { e1: 0.89 },
      evalCosts: { e1: 0.01 },
    };
    const withinBand = solve(
      { slots: [slot("review", { requiresEvals: ["e1"] })] },
      { candidates: [expensive, cheaperNearTie], evals },
    );
    expect(withinBand.status).toBe("ok");
    if (withinBand.status === "ok") {
      expect(withinBand.assignments[0]?.candidate.canonicalModel).toBe(
        cheaperNearTie.ref.canonicalModel,
      );
      expect(withinBand.assignments[0]?.estimatedCostUsd).toBe(0.01);
      expect(withinBand.assignments[0]?.backups?.map((b) => b.candidate.canonicalModel)).toEqual([
        expensive.ref.canonicalModel,
      ]);
    }

    const muchBetterExpensive = {
      ...claude,
      evalScores: { e1: 0.95 },
      evalCosts: { e1: 0.05 },
    };
    const outsideBand = solve(
      { slots: [slot("review", { requiresEvals: ["e1"] })] },
      { candidates: [muchBetterExpensive, cheaperNearTie], evals },
    );
    expect(outsideBand.status).toBe("ok");
    if (outsideBand.status === "ok") {
      expect(outsideBand.assignments[0]?.candidate.canonicalModel).toBe(
        muchBetterExpensive.ref.canonicalModel,
      );
      expect(outsideBand.assignments[0]?.backups?.map((b) => b.candidate.canonicalModel)).toEqual([
        cheaperNearTie.ref.canonicalModel,
      ]);
    }
  });

  it("returns ordered backups per slot respecting constraints and cost tie-breaking", () => {
    const cheapAlt = candidate("antigravity", "gemini-4-neon", "google", {
      evalScores: { e1: 0.91 },
      evalCosts: { e1: 0.008 },
    });
    const midAlt = {
      ...codex,
      evalScores: { e1: 0.92 },
      evalCosts: { e1: 0.03 },
    };
    const topPrimary = {
      ...claude,
      evalScores: { e1: 0.98 },
      evalCosts: { e1: 0.06 },
    };
    const res = solve(
      { slots: [slot("review", { requiresEvals: ["e1"] })] },
      { candidates: [midAlt, topPrimary, cheapAlt], evals },
    );
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.assignments[0]?.candidate.canonicalModel).toBe(topPrimary.ref.canonicalModel);
      expect(res.assignments[0]?.backups?.map((b) => b.candidate.canonicalModel)).toEqual([
        cheapAlt.ref.canonicalModel,
        midAlt.ref.canonicalModel,
      ]);
    }
  });

  it("bounds how much one request can ask for and get back", () => {
    const routes = Array.from({ length: 8 }, (_, index) =>
      candidate(`codex-${index}`, "gpt-6.1-sol", "openai"),
    );
    const slots = Array.from({ length: 101 }, (_, index) => slot(`s${index}`));
    const sameFamily = Array.from({ length: 501 }, () => ({
      kind: "same_family" as const,
      slots: ["s0", "s1"] as const,
    }));
    const resolve = (slotCount: number, constraintCount: number) =>
      solve(
        { slots: slots.slice(0, slotCount), constraints: sameFamily.slice(0, constraintCount) },
        { candidates: routes, evals },
      );

    const most = resolve(100, 500);
    expect(most.status === "ok" && most.assignments.map(({ backups }) => backups?.length)).toEqual(
      slots.slice(0, 100).map(() => 5),
    );
    const refused = {
      status: "invalid",
      errors: ["At most 100 slots and 500 constraints can be resolved at a time."],
    };
    expect([resolve(101, 0), resolve(2, 501)]).toMatchObject([refused, refused]);
  });
});

const prng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

/** Picks by scanning every assignment of `e1` slots, in slot and route order: what `solve` must match. */
const scanEverything = (
  { slots, constraints = [], historicalFamilies = [] }: ModelRoutingResolveInput,
  candidates: ReadonlyArray<SolverCandidate>,
) => {
  const weights = { heavy: 3, normal: 2, conditional: 1 };
  const constrained = new Set(constraints.flatMap((constraint) => constraint.slots));
  const all = slots.reduce<ReadonlyArray<ReadonlyArray<SolverCandidate>>>(
    (partial, { slot: name }) =>
      partial.flatMap((picks) =>
        candidates
          .filter(
            (c) =>
              c.evalScores.e1 !== undefined &&
              (!constrained.has(name) || (c.attestation === "attested" && c.family !== "unknown")),
          )
          .map((c) => [...picks, c]),
      ),
    [[]],
  );
  const total = slots.reduce((sum, { weight }) => sum + weights[weight], 0);
  const judged = all.flatMap((picks) => {
    const pickOf = (name: string) => picks[slots.findIndex((entry) => entry.slot === name)];
    const valid = constraints.every(
      ({ slots: [left, right], kind }) =>
        (pickOf(left)?.family === pickOf(right)?.family) === (kind === "same_family"),
    );
    if (!valid) return [];
    const sum = (of: (pick: SolverCandidate, entry: ModelRoutingSlot) => number) =>
      picks.reduce((so, pick, index) => so + of(pick, slots[index] as ModelRoutingSlot), 0);
    const heavy = picks.filter((_, index) => slots[index]?.weight === "heavy");
    const lowPools = heavy
      .filter(({ health }) => health.headroomPercent !== null && health.headroomPercent < 50)
      .map(({ ref: r }) => `${r.providerInstanceId}/${r.accountPoolId}`);
    const cost = sum((pick, { weight }) => weights[weight] * (pick.evalCosts?.e1 ?? Infinity));
    return [
      {
        picks,
        cost: cost / total,
        terms: [
          new Set(picks.map((p) => p.family).filter((f) => !historicalFamilies.includes(f))).size,
          heavy.filter(({ health }) => health.tier === "degraded").length,
          lowPools.filter((pool) => lowPools.filter((other) => other === pool).length > 1).length,
          -sum((pick, { weight }) => weights[weight] * (pick.evalScores.e1 ?? 0)) / total,
          heavy.length === 0 ? 0 : -Math.min(...heavy.map(({ health }) => headroomRank(health))),
          -sum((pick, entry) => (entry.preferredRoute?.model === pick.ref.model ? 1 : 0)),
        ],
      },
    ];
  });
  type Judged = (typeof judged)[number];
  const beats = (left: Judged, right: Judged) => {
    const term = left.terms.findIndex(
      (a, index) => Math.abs(a - (right.terms[index] ?? 0)) > 1e-12,
    );
    return term >= 0 && (left.terms[term] ?? 0) < (right.terms[term] ?? 0);
  };
  const best = judged.reduce<Judged | undefined>(
    (so, entry) => (so === undefined || beats(entry, so) ? entry : so),
    undefined,
  );
  if (best === undefined || best.cost === Infinity) return best;
  const inBand = judged.filter(
    ({ terms }) =>
      terms.slice(0, 3).join() === best.terms.slice(0, 3).join() &&
      (terms[3] ?? 0) <= (best.terms[3] ?? 0) + 0.02 + 1e-12,
  );
  return inBand.reduce(
    (so, entry) =>
      Math.max(entry.cost, so.cost) < Infinity && Math.abs(entry.cost - so.cost) > 1e-12
        ? entry.cost < so.cost
          ? entry
          : so
        : beats(entry, so)
          ? entry
          : so,
    best,
  );
};

describe("properties", () => {
  it("health store matches a model of TTL, exhaustion hold and recovery over random reports", () => {
    const mismatches: Array<unknown> = [];
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = prng(seed);
      const store = makeRouteHealthStore(catalog);
      const route = { ...ROUTE_ID, driverKind: "claudeAgent" };
      const key = { ...ROUTE_ID, canonicalModel: "claude-opus-5-5" };
      let model: { remaining: number; at: number; resetsAt: number | null } | null = null;
      let now = T0;
      for (let step = 0; step < 20; step += 1) {
        now += Math.floor(random() * 120_000);
        if (random() < 0.5) {
          const remaining = Math.floor(random() * 100);
          const resetsAt = random() < 0.5 ? now + Math.floor(random() * 300_000) : null;
          store.report(
            route,
            {
              state: "measured",
              window5h: {
                remainingPercent: remaining,
                resetsAt: resetsAt === null ? null : iso(resetsAt),
              },
              windowWeekly: { remainingPercent: 100, resetsAt: null },
            },
            now,
          );
          model = { remaining, at: now, resetsAt };
        }
        const probe = now + Math.floor(random() * 120_000);
        const expected =
          model === null
            ? "unknown"
            : model.remaining < 2 && (model.resetsAt === null || model.resetsAt > probe)
              ? "exhausted"
              : probe - model.at > 60_000 || model.remaining < 2
                ? "unknown"
                : model.remaining < 30
                  ? "degraded"
                  : "healthy";
        const actual = store.effective(key, probe).tier;
        if (actual !== expected) mismatches.push({ seed, step, actual, expected });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("solver matches an exhaustive scan, is order-independent and satisfies every constraint", () => {
    const plainTiers = [HEALTHY, UNKNOWN, degraded(10), degraded(25)];
    const tiers: ReadonlyArray<ModelRoutingEffectiveHealth> = [
      ...plainTiers,
      { ...HEALTHY, headroomPercent: 40 },
      // The same room, but one reading was worked out from what is used and differs by rounding.
      degraded(25.1),
      degraded(100 - 74.9),
    ];
    const allFamilies = ["anthropic", "openai", "google", "unknown"];
    const routeOrder = ({ ref: r }: SolverCandidate) =>
      [r.providerInstanceId, r.accountPoolId, r.model].join();
    const drawing = (seed: number) => {
      const random = prng(seed);
      const pick = <T>(items: ReadonlyArray<T>): T =>
        items[Math.floor(random() * items.length)] as T;
      const constrain = (slots: ReadonlyArray<ModelRoutingSlot>) =>
        slots.length >= 2 && random() < 0.6
          ? [
              {
                slots: ["s0", "s1"] as const,
                kind: pick(["different_family", "same_family"] as const),
              },
            ]
          : [];
      return { random, pick, constrain };
    };
    /** Up to six routes, each on its own provider, scored anywhere from 0 to 1. */
    const spreadOut = (seed: number) => {
      const { random, pick, constrain } = drawing(seed);
      const candidates = Array.from({ length: 2 + Math.floor(random() * 5) }, (_, index) =>
        candidate(`p${index}`, `m${index}`, pick(allFamilies), {
          attestation: random() < 0.75 ? "attested" : "unattested",
          health: pick(plainTiers),
          evalScores: random() < 0.85 ? { e1: Math.round(random() * 100) / 100 } : {},
          ref: ref(`p${index}`, `m${index}`, { accountPoolId: random() < 0.5 ? "a" : "b" }),
        }),
      );
      const slots = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, index) =>
        slot(`s${index}`, { weight: pick(["heavy", "normal", "conditional"] as const) }),
      );
      const constraints = constrain(slots);
      return {
        candidates,
        input: { slots, constraints, historicalFamilies: random() < 0.5 ? ["anthropic"] : [] },
      };
    };
    /** Few providers, families, scores and costs, so many assignments tie or nearly do. */
    const closelyMatched = (seed: number) => {
      const { random, pick, constrain } = drawing(seed);
      const families = allFamilies.slice(0, 1 + Math.floor(random() * 4));
      const candidates = Array.from({ length: 2 + Math.floor(random() * 3) }, (_, index) =>
        candidate(`p${index % 2}`, `m${index}`, pick(families), {
          attestation: random() < 0.85 ? "attested" : "unattested",
          health: pick(tiers),
          evalScores: random() < 0.85 ? { e1: pick([0.8, 0.9, 0.9, 0.91, 0.92]) } : {},
          ...(random() < 0.6 ? { evalCosts: { e1: pick([0.01, 0.01, 0.02]) } } : {}),
          ref: ref(`p${index % 2}`, `m${index}`, { accountPoolId: random() < 0.5 ? "a" : "b" }),
        }),
      ).sort((left, right) => (routeOrder(left) < routeOrder(right) ? -1 : 1));
      const slots = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, index) =>
        slot(`s${index}`, {
          weight: pick(["heavy", "normal", "conditional"] as const),
          ...(random() < 0.4 ? { preferredRoute: pick(candidates).ref } : {}),
        }),
      );
      const constraints = constrain(slots);
      return {
        candidates,
        input: {
          slots,
          constraints,
          historicalFamilies: families.filter(() => random() < 0.5),
        },
      };
    };
    const configurations = [
      ...Array.from({ length: 150 }, (_, index) => ({ seed: index + 1, draw: spreadOut })),
      ...Array.from({ length: 4_000 }, (_, index) => ({ seed: index + 1, draw: closelyMatched })),
    ];
    const failures: Array<unknown> = [];
    for (const { seed, draw } of configurations) {
      const { candidates, input } = draw(seed);
      const first = solve(input, { candidates, evals: [evalDef("e1")] });
      const second = solve(input, {
        candidates: [...candidates].reverse(),
        evals: [evalDef("e1")],
      });
      if (JSON.stringify(first) !== JSON.stringify(second)) failures.push({ seed, kind: "order" });
      const scanned = scanEverything(input, candidates)?.picks.map((entry) => entry.ref);
      const solved =
        first.status === "ok" ? first.assignments.map((entry) => entry.candidate) : undefined;
      if (JSON.stringify(solved) !== JSON.stringify(scanned)) {
        failures.push({ seed, kind: "exhaustive", solved, scanned });
      }
      if (first.status !== "ok") continue;
      const byKey = new Map(first.assignments.map((entry) => [entry.slot, entry]));
      for (const entry of first.assignments) {
        const source = candidates.find((c) => c.ref.model === entry.candidate.model);
        if (source === undefined || !source.health.usable || source.evalScores.e1 === undefined) {
          failures.push({ seed, kind: "domain", entry });
        }
      }
      for (const constraint of input.constraints) {
        const left = byKey.get(constraint.slots[0]);
        const right = byKey.get(constraint.slots[1]);
        const ok =
          left !== undefined &&
          right !== undefined &&
          left.attestation === "attested" &&
          right.attestation === "attested" &&
          left.family !== "unknown" &&
          right.family !== "unknown" &&
          (constraint.kind === "different_family"
            ? left.family !== right.family
            : left.family === right.family);
        if (!ok) failures.push({ seed, kind: "constraint" });
      }
      const check = validateAssignment(
        {
          ...input,
          assignments: first.assignments.map(({ slot: name, candidate: c }) => ({
            slot: name,
            candidate: c,
          })),
        },
        { candidates, evals: [evalDef("e1")] },
      );
      if (!check.valid) failures.push({ seed, kind: "validate", check });
    }
    expect(failures).toEqual([]);
  });
});

describe("service", () => {
  const ledgerStatus: ModelRoutingLedgerStatus = {
    setupStatus: "configured",
    policyAvailable: true,
    lastPulledAt: "2026-12-07T00:00:00.000Z",
    unpushedCount: 0,
    lastSyncError: null,
    policyStale: false,
    policyDigest: DIGEST,
    headCommit: "abc",
    maxOfflinePolicyAgeMs: 1,
    failClosedOnSnapshotDrift: false,
  };

  const makeLayer = (
    ledgerDir: string,
    written: Array<ModelRoutingRecord>,
    records: ReadonlyArray<ModelRoutingRecord> = [],
  ) => {
    const snapshot = snapshotWith(records, {
      defaultOptionTargets: [],
      evals: [evalDef("e1", { command: ["./run.sh"], inputs: ["run.sh"] })],
    });
    const ledger = Layer.succeed(ModelRoutingLedgerService, {
      rootDir: ledgerDir,
      ledgerDir,
      configPath: `${ledgerDir}/config.json`,
      start: Effect.void,
      awaitStartup: Effect.void,
      awaitIdle: Effect.void,
      getActiveSnapshot: Effect.succeed(snapshot),
      getStatus: Effect.succeed(ledgerStatus),
      sync: Effect.succeed(ledgerStatus),
      getConfig: Effect.succeed({
        ledgerRemoteUrl: "git@example.test:ledger.git",
        ledgerBranch: "main",
        maxOfflinePolicyAgeMs: 24 * 60 * 60 * 1000,
      }),
      updateConfig: () => Effect.succeed(ledgerStatus),
      listRunLogs: Effect.succeed([]),
      appendRunLog: () => Effect.void,
      saveBenchmark: (input) =>
        Effect.succeed({
          eval: {
            evalId: input.evalId ?? "new-eval",
            evalVersion: 1,
            name: input.name,
            command: [...input.command],
            inputs: [...input.inputs],
            passBar: input.passBar,
            harnessAccess: input.harnessAccess,
            requiresStructuredOutput: input.requiresStructuredOutput,
          },
          versionBumped: false,
        }),
      setBan: () => Effect.void,
      removeBan: () => Effect.void,
      mapCatalogAddition: () => Effect.void,
      writeRecord: (entry) =>
        Effect.sync(() => {
          written.push(entry);
          return { status: "written" as const, recordPath: "x", record: entry };
        }),
      skipRecord: (entry) =>
        Effect.succeed({ status: "written" as const, recordPath: "x", record: entry }),
    });
    const source = Layer.succeed(ModelRoutingRouteSource, {
      environmentId: Effect.succeed("env-1"),
      providers: Effect.succeed([]),
      routeCandidates: Effect.succeed([
        {
          environmentId: "env-1",
          providerInstanceId: "claude",
          driverKind: "claudeAgent",
          model: "claude-opus-5-5",
          reportsRequestEvidence: true,
        },
      ]),
      offeredModels: Effect.succeed([]),
      modelManifest: Effect.succeed(BUNDLED_MODEL_MANIFEST),
    });
    return { ledger, source };
  };

  const runWith = (observeEvidence: boolean) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(dir, "run.sh"), "#!/bin/sh\n");
      const written: Array<ModelRoutingRecord> = [];
      // The executor reaches the service lazily, as the real eval command does over MCP.
      let serviceRef: ModelRoutingServiceShape | undefined;
      const { ledger, source } = makeLayer(dir, written);
      const executor = Layer.succeed(ModelRoutingEvalExecutor, {
        run: (execution) =>
          Effect.gen(function* () {
            if (observeEvidence && serviceRef !== undefined) {
              yield* serviceRef.captureRun(
                execution.targetToken,
                runRecord("run-1"),
                "claudeAgent:v1",
              );
            }
            return { runIds: ["run-1"], sampleCount: 1, score: 0.9 };
          }),
      });
      return yield* Effect.gen(function* () {
        const routing = yield* ModelRoutingService;
        serviceRef = routing;
        const started = yield* routing.startRun({
          driverKind: "claudeAgent",
          providerModelId: "claude-opus-5-5",
          canonicalModel: "claude-opus-5-5",
          options: { effort: "high" },
        });
        yield* routing.awaitRun;
        const status = yield* routing.getStatus;
        return {
          started,
          steps: status.activeRun.steps.map((step) => step.status),
          written: written.length,
        };
      }).pipe(
        Effect.provide(
          layerModelRoutingService.pipe(
            Layer.provide(Layer.mergeAll(ledger, source, executor, NodeServices.layer)),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  it.effect("writes a passed record when the observed run verifies", () =>
    Effect.gen(function* () {
      expect(yield* runWith(true)).toEqual({
        started: { status: "started", targetLabel: "claudeAgent/claude-opus-5-5" },
        steps: ["passed"],
        written: 1,
      });
    }),
  );

  it.effect("writes nothing when the server observed no target run", () =>
    Effect.gen(function* () {
      expect(yield* runWith(false)).toEqual({
        started: { status: "started", targetLabel: "claudeAgent/claude-opus-5-5" },
        steps: ["gate_failed"],
        written: 0,
      });
    }),
  );

  it.effect("getSettings, setRouteTrust (fail-closed), and clearRouteTrip work end-to-end", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(dir, "run.sh"), "#!/bin/sh\n");
      const written: Array<ModelRoutingRecord> = [];
      const { ledger } = makeLayer(dir, written);
      const source = Layer.succeed(ModelRoutingRouteSource, {
        environmentId: Effect.succeed("env-1"),
        providers: Effect.succeed([]),
        routeCandidates: Effect.succeed([
          {
            environmentId: "env-1",
            providerInstanceId: "ecpa-proxy",
            driverKind: "claudeAgent",
            model: "claude-opus-5-5",
            baseUrl: "https://ecpa.internal/v1",
            reportsRequestEvidence: true,
          },
          {
            environmentId: "env-1",
            providerInstanceId: "opaque-proxy",
            driverKind: "claudeAgent",
            model: "claude-opus-5-5",
            baseUrl: "https://opaque.internal/v1",
            reportsRequestEvidence: false,
          },
        ]),
        offeredModels: Effect.succeed([]),
        modelManifest: Effect.succeed(BUNDLED_MODEL_MANIFEST),
      });
      const executor = Layer.succeed(ModelRoutingEvalExecutor, {
        run: () => Effect.succeed({ runIds: [], sampleCount: 0, score: 0 }),
      });

      const result = yield* Effect.gen(function* () {
        const routing = yield* ModelRoutingService;
        const initial = yield* routing.getSettings;

        // Fail-closed: opaque proxy without request evidence cannot be trusted
        const opaqueAttempt = yield* routing
          .setRouteTrust({
            providerInstanceId: "opaque-proxy",
            trust: true,
            attestedNoCrossFamilyFallback: true,
            attestedNoSameFamilyDowngrade: true,
            attestedOptionsPassthrough: true,
          })
          .pipe(Effect.flip);

        // Fail-closed: proxy with unchecked guarantee cannot be trusted
        const partialAttempt = yield* routing
          .setRouteTrust({
            providerInstanceId: "ecpa-proxy",
            trust: true,
            attestedNoCrossFamilyFallback: true,
            attestedNoSameFamilyDowngrade: false,
            attestedOptionsPassthrough: true,
          })
          .pipe(Effect.flip);

        // Succeeds when all 3 guarantees are checked and request evidence is supported
        yield* routing.setRouteTrust({
          providerInstanceId: "ecpa-proxy",
          trust: true,
          attestedNoCrossFamilyFallback: true,
          attestedNoSameFamilyDowngrade: true,
          attestedOptionsPassthrough: true,
        });
        const afterTrust = yield* routing.getSettings;

        // Clear route trip returns cleared: false when not tripped
        const clearNoTrip = yield* routing.clearRouteTrip({
          environmentId: "env-1",
          providerInstanceId: "ecpa-proxy",
          canonicalModel: "claude-opus-5-5",
          accountPoolId: "default",
        });

        return {
          initialSetup: initial.setupStatus,
          initialAttestation: initial.routes.find((r) => r.providerInstanceId === "ecpa-proxy")
            ?.attestation,
          opaqueRejected: opaqueAttempt.includes("request evidence"),
          partialRejected: partialAttempt.includes("guarantees"),
          afterTrustAttestation: afterTrust.routes.find(
            (r) => r.providerInstanceId === "ecpa-proxy",
          )?.attestation,
          clearNoTrip,
        };
      }).pipe(
        Effect.provide(
          layerModelRoutingService.pipe(
            Layer.provide(Layer.mergeAll(ledger, source, executor, NodeServices.layer)),
          ),
        ),
      );

      expect(result).toEqual({
        initialSetup: "configured",
        initialAttestation: "unattested",
        opaqueRejected: true,
        partialRejected: true,
        afterTrustAttestation: "attested",
        clearNoTrip: { cleared: false },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps trips and exhaustion through a restart until they end or are cleared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const { ledger, source } = makeLayer(dir, [], [record()]);
      const executor = Layer.succeed(ModelRoutingEvalExecutor, {
        run: () => Effect.succeed({ runIds: [], sampleCount: 0, score: 0 }),
      });
      /** Each call builds the service anew over the same folder, as a server restart does. */
      const restarted = <A, E>(use: (routing: ModelRoutingServiceShape) => Effect.Effect<A, E>) =>
        ModelRoutingService.pipe(
          Effect.flatMap(use),
          Effect.provide(
            layerModelRoutingService.pipe(
              Layer.provide(Layer.mergeAll(ledger, source, executor, NodeServices.layer)),
            ),
          ),
        );
      const route = (accountPoolId: string) => ({
        environmentId: "env-1",
        providerInstanceId: "claude",
        driverKind: "claudeAgent",
        model: "claude-opus-5-5",
        accountPoolId,
      });
      const window = (remainingPercent: number, resetsAt: string | null = null) => ({
        remainingPercent,
        resetsAt,
      });
      const pools = [
        "tripped",
        "open-ended",
        "exhausted",
        "weekly",
        "no-reset",
        "measured",
        "expired",
      ];
      /** Whether each pool is admitted, or every reason it is not. */
      const admissions = restarted((routing) =>
        Effect.gen(function* () {
          const seen: Record<string, true | ReadonlyArray<string>> = {};
          for (const pool of pools) {
            const result = yield* routing.admit({
              grant: { kind: "production" },
              route: { ...ROUTE, accountPoolId: pool },
              options: record().options,
              requestedAccess: "read_only",
              requiresEvals: ["e1"],
            });
            seen[pool] = result.admitted || result.reasons;
          }
          return seen;
        }),
      );
      const everyPool = Object.fromEntries(pools.map((pool) => [pool, true]));

      yield* TestClock.setTime(T0);
      yield* restarted((routing) =>
        Effect.gen(function* () {
          const report = (pool: string, health: ModelRoutingHealthReport) =>
            routing.reportRouteHealth({ ...route(pool), report: health });
          yield* report("tripped", {
            state: "tripped",
            errorClass: "auth_failed",
            until: iso(T0 + 7_200_000),
            reason: "401 with key sk-ant-secret",
          });
          yield* report("exhausted", {
            state: "measured",
            window5h: window(1, iso(T0 + 3_600_000)),
            windowWeekly: window(80),
          });
          yield* report("open-ended", {
            state: "tripped",
            errorClass: "provider_error",
            until: null,
            reason: "503",
          });
          yield* report("weekly", {
            state: "measured",
            window5h: window(80),
            windowWeekly: window(1, iso(T0 + 120 * 3_600_000)),
          });
          yield* report("no-reset", {
            state: "measured",
            window5h: window(1),
            windowWeekly: window(80),
          });
          yield* report("measured", {
            state: "measured",
            window5h: window(60),
            windowWeekly: window(80),
          });
          yield* report("expired", {
            state: "tripped",
            errorClass: "rate_limited",
            until: iso(T0 + 60_000),
            reason: "429",
          });
        }),
      );

      yield* TestClock.setTime(T0 + 120_000);
      const exhausted = ["Route health is exhausted."];
      const openEnded = [
        "Route health is tripped: provider_error, reported before the server restarted.",
      ];
      expect(yield* admissions).toEqual({
        ...everyPool,
        tripped: ["Route health is tripped: auth_failed, reported before the server restarted."],
        "open-ended": openEnded,
        exhausted,
        weekly: exhausted,
      });
      const saved = yield* fs.readFileString(path.join(dir, "route-health.json"));
      expect(saved).not.toContain("sk-ant-secret");
      yield* fs.writeFileString(
        path.join(dir, "route-health.json"),
        saved.replace(iso(T0 + 7_200_000), "soon"),
      );
      expect(yield* admissions).toEqual({
        ...everyPool,
        "open-ended": openEnded,
        exhausted,
        weekly: exhausted,
      });
      yield* fs.writeFileString(path.join(dir, "route-health.json"), saved);

      yield* TestClock.setTime(T0 + 3_600_001);
      const clear = (pool: string) =>
        restarted((routing) =>
          routing.clearRouteTrip({ ...route(pool), canonicalModel: "claude-opus-5-5" }),
        );
      expect([yield* clear("tripped"), yield* clear("weekly"), yield* clear("exhausted")]).toEqual([
        { cleared: true },
        { cleared: true },
        { cleared: false },
      ]);
      expect(yield* admissions).toEqual({ ...everyPool, "open-ended": openEnded });

      // An outage reported without an end lasts six hours, unless it is reported again.
      yield* TestClock.setTime(T0 + 6 * 3_600_000);
      expect(yield* admissions).toEqual(everyPool);

      yield* fs.writeFileString(path.join(dir, "route-health.json"), "{ not json");
      expect(yield* admissions).toEqual(everyPool);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  );

  it.effect(
    "routes around accounts the server knows are used up, unless an agent says otherwise",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(T0);
        const { ledger } = makeLayer(
          dir,
          [],
          [
            record({ score: 0.95 }),
            record({
              driverKind: "codex",
              harnessProfileVersion: "codex:v1",
              canonicalModel: "gpt-6.1-sol",
              family: "openai",
              score: 0.8,
            }),
          ],
        );
        const provider = (
          driver: string,
          slug: string,
          usedPercent: number,
          resetsAt: string,
          readAt = T0,
        ): ServerProvider => ({
          instanceId: ProviderInstanceId.make(driver),
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: iso(T0),
          models: [{ slug, name: slug, isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: iso(readAt),
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent, resetsAt },
            ],
          },
        });
        const providers = [
          provider("claudeAgent", "claude-opus-5-5", 100, iso(T0 + 3_600_000)),
          provider("codex", "gpt-6.1-sol", 75, iso(T0 + 7_200_000)),
        ];
        const source = Layer.succeed(ModelRoutingRouteSource, {
          environmentId: Effect.succeed("env-1"),
          providers: Effect.succeed([]),
          routeCandidates: Effect.map(Clock.currentTimeMillis, (now) =>
            routeCandidatesFromProviders("env-1", providers, { sources: [], now }),
          ),
          offeredModels: Effect.succeed([]),
          modelManifest: Effect.succeed(BUNDLED_MODEL_MANIFEST),
        });
        const executor = Layer.succeed(ModelRoutingEvalExecutor, {
          run: () => Effect.succeed({ runIds: [], sampleCount: 0, score: 0 }),
        });

        yield* Effect.gen(function* () {
          const routing = yield* ModelRoutingService;
          const pickOne = Effect.map(routing.resolveModels({ slots: [slot("a")] }), picked);
          const tiers = Effect.map(routing.getSettings, ({ routes }) =>
            routes.map(({ health }) => [health.tier, health.headroomPercent, health.recoversAt]),
          );
          const report = (driverKind: string, model: string, health: ModelRoutingHealthReport) =>
            routing.reportRouteHealth({
              environmentId: "env-1",
              providerInstanceId: driverKind,
              accountPoolId: "default",
              driverKind,
              model,
              report: health,
            });

          expect(yield* tiers).toEqual([
            ["exhausted", 0, iso(T0 + 3_600_000)],
            ["degraded", 25, null],
          ]);
          expect(yield* pickOne).toEqual({ a: "gpt-6.1-sol" });

          yield* report("codex", "gpt-6.1-sol", {
            state: "tripped",
            errorClass: "auth_failed",
            until: null,
            reason: "401",
          });
          expect(yield* pickOne).toMatchObject({
            status: "infeasible",
            earliestResetAt: iso(T0 + 3_600_000),
          });

          yield* TestClock.setTime(T0 + 60_000);
          const roomy = { remainingPercent: 60, resetsAt: null };
          yield* report("claudeAgent", "claude-opus-5-5", {
            state: "measured",
            window5h: roomy,
            windowWeekly: roomy,
          });
          expect(yield* pickOne).toEqual({ a: "claude-opus-5-5" });

          // The report has gone stale, but the server's reading is older still until it reads again.
          yield* TestClock.setTime(T0 + 180_000);
          expect(yield* pickOne).toEqual({ a: "claude-opus-5-5" });
          const reread = [100, iso(T0 + 3_600_000), T0 + 180_000] as const;
          providers[0] = provider("claudeAgent", "claude-opus-5-5", ...reread);
          expect((yield* tiers)[0]).toEqual(["exhausted", 0, iso(T0 + 3_600_000)]);

          // The reset has passed and the reading is old, so neither account is known any more.
          yield* TestClock.setTime(T0 + 3_600_001);
          expect(yield* tiers).toEqual([
            ["unknown", null, null],
            ["tripped", null, null],
          ]);

          // An account an agent found used up is open again once the server reads that it has room.
          yield* report("claudeAgent", "claude-opus-5-5", {
            state: "measured",
            window5h: { remainingPercent: 1, resetsAt: iso(T0 + 7_200_000) },
            windowWeekly: roomy,
          });
          const refilled = [40, iso(T0 + 7_200_000)] as const;
          providers[0] = provider("claudeAgent", "claude-opus-5-5", ...refilled, T0 + 3_600_000);
          expect((yield* tiers)[0]).toEqual(["exhausted", 1, iso(T0 + 7_200_000)]);
          yield* TestClock.setTime(T0 + 3_660_000);
          providers[0] = provider("claudeAgent", "claude-opus-5-5", ...refilled, T0 + 3_660_000);
          expect((yield* tiers)[0]).toEqual(["healthy", 60, null]);
        }).pipe(
          Effect.provide(
            layerModelRoutingService.pipe(
              Layer.provide(Layer.mergeAll(ledger, source, executor, NodeServices.layer)),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
  );

  it.effect("evaluates a model the fetched manifest offers before this build bundles it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const { ledger } = makeLayer(dir, []);
      const slug = "claude-newer-than-build";
      const source = Layer.succeed(ModelRoutingRouteSource, {
        environmentId: Effect.succeed("env-1"),
        providers: Effect.succeed([]),
        routeCandidates: Effect.succeed([
          {
            environmentId: "env-1",
            providerInstanceId: "claude",
            driverKind: "claudeAgent",
            model: slug,
            reportsRequestEvidence: true,
          },
        ]),
        offeredModels: Effect.succeed([
          { driverKind: "claudeAgent", providerModelId: slug, optionDescriptors: [] },
        ]),
        modelManifest: Effect.succeed({
          ...BUNDLED_MODEL_MANIFEST,
          currentModels: { claudeAgent: [slug] },
          providers: {},
        }),
      });
      const executor = Layer.succeed(ModelRoutingEvalExecutor, {
        run: () => Effect.succeed({ runIds: [], sampleCount: 0, score: 0 }),
      });

      yield* Effect.gen(function* () {
        const routing = yield* ModelRoutingService;
        const { discovery } = yield* routing.getStatus;
        expect(discovery.uncatalogedModels).toEqual([]);
        expect(discovery.unevaluatedModels).toMatchObject([
          { canonicalModel: slug, family: "anthropic" },
        ]);
        const { catalog, routes } = yield* routing.getSettings;
        expect(routes).toMatchObject([{ canonicalModel: slug, family: "anthropic" }]);
        const bundledOpus = (entry: ModelRoutingCatalogEntry) =>
          entry.driverKind === "claudeAgent" && entry.providerModelId === "claude-opus-5-5";
        expect(catalog.filter(bundledOpus)).toEqual(
          BUILTIN_CANONICAL_CATALOG_ENTRIES.filter(bundledOpus),
        );
        expect(
          yield* routing.startRun({
            driverKind: "claudeAgent",
            providerModelId: slug,
            canonicalModel: slug,
            options: {},
          }),
        ).toMatchObject({ status: "started" });
        yield* routing.awaitRun;
      }).pipe(
        Effect.provide(
          layerModelRoutingService.pipe(
            Layer.provide(Layer.mergeAll(ledger, source, executor, NodeServices.layer)),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "executeEvalTurn runs provider turn, captures evidence, and gates pass vs mismatch",
    () =>
      Effect.gen(function* () {
        const runBridgeScenario = (servedRawModelId: string) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dir = yield* fs.makeTempDirectoryScoped();
            yield* fs.writeFileString(path.join(dir, "run.sh"), "#!/bin/sh\n");
            const written: Array<ModelRoutingRecord> = [];
            let serviceRef: ModelRoutingServiceShape | undefined;
            let turnResponse:
              | {
                  readonly text: string;
                  readonly verified: boolean;
                  readonly servedModelIds: ReadonlyArray<string>;
                }
              | undefined;
            const { ledger, source } = makeLayer(dir, written);
            const turnRunner = Layer.succeed(ModelRoutingTurnRunner, {
              runTurn: (input) =>
                Effect.succeed({
                  text: `Answer for: ${input.prompt}`,
                  requestEvidence: [
                    {
                      requestId: `req-${input.runId}`,
                      role: "primary",
                      rawModelId: servedRawModelId,
                      canonicalModel: input.target.canonicalModel,
                      family: input.route.family,
                      outboundOptions: input.target.options,
                    },
                  ],
                }),
            });
            const executor = Layer.succeed(ModelRoutingEvalExecutor, {
              run: (execution) =>
                Effect.gen(function* () {
                  if (serviceRef === undefined) {
                    return yield* Effect.fail("missing service");
                  }
                  const res = yield* serviceRef
                    .executeEvalTurn({
                      token: execution.targetToken,
                      prompt: "Return 42",
                    })
                    .pipe(Effect.mapError((err) => err.detail));
                  turnResponse = {
                    text: res.text,
                    verified: res.verified,
                    servedModelIds: res.servedModelIds,
                  };
                  return { runIds: [res.runId], sampleCount: 1, score: 0.95 };
                }),
            });
            return yield* Effect.gen(function* () {
              const routing = yield* ModelRoutingService;
              serviceRef = routing;
              const badTokenError = yield* routing
                .executeEvalTurn({ token: "bogus-token", prompt: "Return 42" })
                .pipe(Effect.flip);
              const started = yield* routing.startRun({
                driverKind: "claudeAgent",
                providerModelId: "claude-opus-5-5",
                canonicalModel: "claude-opus-5-5",
                options: { effort: "high" },
              });
              yield* routing.awaitRun;
              const status = yield* routing.getStatus;
              return {
                badTokenRejected:
                  badTokenError.code === "invalid_grant" &&
                  badTokenError.detail.includes("Invalid or expired eval grant"),
                started,
                turnResponse,
                steps: status.activeRun.steps.map((step) => step.status),
                written: written.length,
              };
            }).pipe(
              Effect.provide(
                layerModelRoutingService.pipe(
                  Layer.provide(
                    Layer.mergeAll(ledger, source, executor, turnRunner, NodeServices.layer),
                  ),
                ),
              ),
            );
          }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

        expect(yield* runBridgeScenario("claude-opus-5-5-20261001")).toEqual({
          badTokenRejected: true,
          started: { status: "started", targetLabel: "claudeAgent/claude-opus-5-5" },
          turnResponse: {
            text: "Answer for: Return 42",
            verified: true,
            servedModelIds: ["claude-opus-5-5-20261001"],
          },
          steps: ["passed"],
          written: 1,
        });

        expect(yield* runBridgeScenario("claude-sonnet-5-5-20261001")).toEqual({
          badTokenRejected: true,
          started: { status: "started", targetLabel: "claudeAgent/claude-opus-5-5" },
          turnResponse: {
            text: "Answer for: Return 42",
            verified: false,
            servedModelIds: ["claude-sonnet-5-5-20261001"],
          },
          steps: ["gate_failed"],
          written: 0,
        });
      }),
  );

  it("classifyEvalTurnError and evalTurnHttpStatus map provider errors to typed HTTP statuses", () => {
    const fatal = classifyEvalTurnError("ProviderAdapterTurnStartError: HTTP 409 conflict");
    const rateLimited = classifyEvalTurnError("429 Too Many Requests");
    const timeout = classifyEvalTurnError("Eval turn timed out after 300000ms.");
    const transient = classifyEvalTurnError("upstream reset");
    expect({
      fatal,
      rateLimited,
      timeout,
      transient,
      statuses: [
        evalTurnHttpStatus("invalid_grant"),
        evalTurnHttpStatus("admission_refused"),
        evalTurnHttpStatus("provider_fatal"),
        evalTurnHttpStatus("circuit_open"),
        evalTurnHttpStatus("rate_limited"),
        evalTurnHttpStatus("turn_timeout"),
        evalTurnHttpStatus("provider_transient"),
      ],
    }).toEqual({
      fatal: {
        code: "provider_fatal",
        detail: "ProviderAdapterTurnStartError: HTTP 409 conflict",
        retryable: false,
      },
      rateLimited: {
        code: "rate_limited",
        detail: "429 Too Many Requests",
        retryable: true,
      },
      timeout: {
        code: "turn_timeout",
        detail: "Eval turn timed out after 300000ms.",
        retryable: true,
      },
      transient: {
        code: "provider_transient",
        detail: "upstream reset",
        retryable: true,
      },
      statuses: [401, 403, 422, 423, 429, 504, 503],
    });
  });

  it.effect(
    "startRun enforces global per-eval maxConcurrentRuns semaphore and rejects duplicate targets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(dir, "run.sh"), "#!/bin/sh\n");
        const written: Array<ModelRoutingRecord> = [];
        const { ledger } = makeLayer(dir, written);
        const limitedLedger = Layer.succeed(ModelRoutingLedgerService, {
          ...(yield* Effect.provide(ModelRoutingLedgerService, ledger)),
          getActiveSnapshot: Effect.succeed({
            schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
            headCommit: "abc",
            policyDigest: DIGEST,
            evals: {
              defaultOptionTargets: [],
              evals: [
                evalDef("e1", {
                  command: ["./run.sh"],
                  inputs: ["run.sh"],
                  maxConcurrentRuns: 2,
                }),
              ],
            },
            catalogAdditions: { schemaVersion: MODEL_ROUTING_SCHEMA_VERSION, additions: [] },
            overrides: { schemaVersion: MODEL_ROUTING_SCHEMA_VERSION, bans: [] },
            records: {},
          }),
        });
        const multiSource = Layer.succeed(ModelRoutingRouteSource, {
          environmentId: Effect.succeed("env-1"),
          providers: Effect.succeed([]),
          routeCandidates: Effect.succeed([
            {
              environmentId: "env-1",
              providerInstanceId: "claudeAgent",
              driverKind: "claudeAgent",
              model: "claude-opus-5-5",
              reportsRequestEvidence: true,
            },
            {
              environmentId: "env-1",
              providerInstanceId: "codex",
              driverKind: "codex",
              model: "gpt-6.1-sol",
              reportsRequestEvidence: true,
            },
            {
              environmentId: "env-1",
              providerInstanceId: "claudeAgent",
              driverKind: "claudeAgent",
              model: "claude-sonnet-5-5",
              reportsRequestEvidence: true,
            },
          ]),
          offeredModels: Effect.succeed([]),
          modelManifest: Effect.succeed(BUNDLED_MODEL_MANIFEST),
        });
        let inFlight = 0;
        let maxInFlight = 0;
        const releaseGate = yield* Deferred.make<void>();
        const twoStarted = yield* Deferred.make<void>();
        let serviceRef: ModelRoutingServiceShape | undefined;
        const executor = Layer.succeed(ModelRoutingEvalExecutor, {
          run: (execution) =>
            Effect.gen(function* () {
              inFlight += 1;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              if (inFlight >= 2) {
                yield* Deferred.succeed(twoStarted, undefined).pipe(Effect.ignore);
              }
              yield* Deferred.await(releaseGate);
              inFlight -= 1;
              if (serviceRef !== undefined) {
                yield* serviceRef.captureRun(
                  execution.targetToken,
                  runRecord(`r-${execution.target.canonicalModel}`, {
                    route: {
                      environmentId: execution.route.environmentId,
                      providerInstanceId: execution.route.providerInstanceId,
                      model: execution.route.model,
                      accountPoolId: execution.route.accountPoolId,
                    },
                    driverKind: execution.target.driverKind,
                    canonicalModel: execution.target.canonicalModel,
                    family: execution.route.family,
                    options: execution.target.options,
                    requestEvidence: [
                      {
                        requestId: `req-${execution.target.canonicalModel}`,
                        role: "primary",
                        rawModelId:
                          execution.target.canonicalModel === "claude-opus-5-5"
                            ? "claude-opus-5-5-20261001"
                            : execution.target.canonicalModel === "gpt-6.1-sol"
                              ? "gpt-6.1-sol"
                              : "claude-sonnet-5-5-20261001",
                        canonicalModel: execution.target.canonicalModel,
                        family: execution.route.family,
                        outboundOptions: execution.target.options,
                      },
                    ],
                  }),
                  harnessProfileVersionFor(execution.target.driverKind),
                );
              }
              return {
                runIds: [`r-${execution.target.canonicalModel}`],
                sampleCount: 1,
                score: 0.95,
              };
            }),
        });

        const result = yield* Effect.gen(function* () {
          const routing = yield* ModelRoutingService;
          serviceRef = routing;
          const dupInRequest = yield* routing.startRun({
            driverKind: "claudeAgent",
            providerModelId: "claude-opus-5-5",
            canonicalModel: "claude-opus-5-5",
            options: {},
            additionalTargets: [
              {
                driverKind: "claudeAgent",
                providerModelId: "claude-opus-5-5",
                canonicalModel: "claude-opus-5-5",
                options: {},
              },
            ],
          });
          const batch1 = yield* routing.startRun({
            driverKind: "claudeAgent",
            providerModelId: "claude-opus-5-5",
            canonicalModel: "claude-opus-5-5",
            options: {},
            additionalTargets: [
              {
                driverKind: "codex",
                providerModelId: "gpt-6.1-sol",
                canonicalModel: "gpt-6.1-sol",
                options: {},
              },
            ],
          });
          yield* Deferred.await(twoStarted);
          const dupActive = yield* routing.startRun({
            driverKind: "claudeAgent",
            providerModelId: "claude-opus-5-5",
            canonicalModel: "claude-opus-5-5",
            options: {},
          });
          const batch2 = yield* routing.startRun({
            driverKind: "claudeAgent",
            providerModelId: "claude-sonnet-5-5",
            canonicalModel: "claude-sonnet-5-5",
            options: {},
          });
          yield* Effect.yieldNow;
          const midStatus = yield* routing.getStatus;
          yield* Deferred.succeed(releaseGate, undefined);
          yield* routing.awaitRun;
          const endStatus = yield* routing.getStatus;
          return {
            dupInRequestCode:
              dupInRequest.status === "error" ? dupInRequest.code : dupInRequest.status,
            batch1Status: batch1.status,
            dupActiveStatus: dupActive.status,
            batch2Status: batch2.status,
            midPendingCount: (midStatus.activeRun.runningTargets ?? []).filter(
              (t) => t.status === "pending",
            ).length,
            maxInFlight,
            endRunning: endStatus.activeRun.running,
            writtenCount: written.length,
          };
        }).pipe(
          Effect.provide(
            layerModelRoutingService.pipe(
              Layer.provide(
                Layer.mergeAll(limitedLedger, multiSource, executor, NodeServices.layer),
              ),
            ),
          ),
        );

        expect(result).toEqual({
          dupInRequestCode: "duplicate_target",
          batch1Status: "started",
          dupActiveStatus: "busy",
          batch2Status: "started",
          midPendingCount: 1,
          maxInFlight: 2,
          endRunning: false,
          writtenCount: 3,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "executeEvalTurn circuit-breaks immediately on provider_fatal and after consecutive timeouts",
    () =>
      Effect.gen(function* () {
        const runBreakerScenario = (mode: "fatal" | "timeout_streak") =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dir = yield* fs.makeTempDirectoryScoped();
            yield* fs.writeFileString(path.join(dir, "run.sh"), "#!/bin/sh\n");
            const written: Array<ModelRoutingRecord> = [];
            const { ledger, source } = makeLayer(dir, written);
            const configuredLedger = Layer.succeed(ModelRoutingLedgerService, {
              ...(yield* Effect.provide(ModelRoutingLedgerService, ledger)),
              getActiveSnapshot: Effect.succeed({
                schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
                headCommit: "abc",
                policyDigest: DIGEST,
                evals: {
                  defaultOptionTargets: [],
                  evals: [
                    evalDef("e1", {
                      command: ["./run.sh"],
                      inputs: ["run.sh"],
                      maxConsecutiveTurnFailures: 2,
                    }),
                  ],
                },
                catalogAdditions: { schemaVersion: MODEL_ROUTING_SCHEMA_VERSION, additions: [] },
                overrides: { schemaVersion: MODEL_ROUTING_SCHEMA_VERSION, bans: [] },
                records: {},
              }),
            });
            let serviceRef: ModelRoutingServiceShape | undefined;
            let turnCalls = 0;
            const turnRunner = Layer.succeed(ModelRoutingTurnRunner, {
              runTurn: () => {
                turnCalls += 1;
                if (mode === "fatal") {
                  return Effect.fail({
                    code: "provider_fatal" as const,
                    detail: "ProviderAdapterTurnStartError: HTTP 409",
                    retryable: false,
                  });
                }
                return Effect.fail({
                  code: "turn_timeout" as const,
                  detail: "Eval turn timed out after 300000ms.",
                  retryable: true,
                });
              },
            });
            const errorCodes: Array<string> = [];
            const executor = Layer.succeed(ModelRoutingEvalExecutor, {
              run: (execution) =>
                Effect.gen(function* () {
                  if (serviceRef === undefined) return yield* Effect.fail("missing service");
                  for (let i = 0; i < 4; i++) {
                    const err = yield* serviceRef
                      .executeEvalTurn({
                        token: execution.targetToken,
                        prompt: `Case ${String(i)}`,
                      })
                      .pipe(
                        Effect.flip,
                        Effect.mapError(() => "expected eval turn failure"),
                      );
                    errorCodes.push(err.code);
                    yield* Effect.yieldNow;
                  }
                  return { runIds: [], sampleCount: 0, score: 0 };
                }),
            });

            return yield* Effect.gen(function* () {
              const routing = yield* ModelRoutingService;
              serviceRef = routing;
              yield* routing.startRun({
                driverKind: "claudeAgent",
                providerModelId: "claude-opus-5-5",
                canonicalModel: "claude-opus-5-5",
                options: {},
              });
              yield* routing.awaitRun;
              const status = yield* routing.getStatus;
              return {
                turnCalls,
                firstErrorCode: errorCodes[0],
                stepStatus: status.activeRun.steps[0]?.status,
                stepDetailContainsTrip:
                  status.activeRun.steps[0]?.detail?.includes("Circuit breaker tripped") ?? false,
                writtenCount: written.length,
              };
            }).pipe(
              Effect.provide(
                layerModelRoutingService.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      configuredLedger,
                      source,
                      executor,
                      turnRunner,
                      NodeServices.layer,
                    ),
                  ),
                ),
              ),
            );
          }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

        expect([
          yield* runBreakerScenario("fatal"),
          yield* runBreakerScenario("timeout_streak"),
        ]).toEqual([
          {
            turnCalls: 1,
            firstErrorCode: undefined,
            stepStatus: "error",
            stepDetailContainsTrip: true,
            writtenCount: 0,
          },
          {
            turnCalls: 2,
            firstErrorCode: "turn_timeout",
            stepStatus: "error",
            stepDetailContainsTrip: true,
            writtenCount: 0,
          },
        ]);
      }),
  );

  it("toRuntimePolicy emits tagged sandboxPolicy objects and never-prompt approvalPolicy", () => {
    const baseInput = {
      runId: "eval-run-1",
      route: {
        environmentId: "env-1",
        providerInstanceId: "codex",
        model: "gpt-6.1-sol",
        accountPoolId: "default",
        driverKind: "codex",
        canonicalModel: "gpt-6.1-sol",
        family: "openai",
        attestation: "attested" as const,
        access: ["read_only" as const, "worktree_write" as const],
        structuredOutput: true,
      },
      target: {
        driverKind: "codex",
        providerModelId: "gpt-6.1-sol",
        canonicalModel: "gpt-6.1-sol",
        options: {},
      },
      prompt: "Review diff",
      cwd: "/tmp/ledger",
    };

    expect([
      toRuntimePolicy({
        ...baseInput,
        evalDefinition: evalDef("review", { harnessAccess: "read_only" }),
      }),
      toRuntimePolicy({
        ...baseInput,
        evalDefinition: evalDef("edit", { harnessAccess: "worktree_write" }),
      }),
    ]).toEqual([
      {
        runtimeMode: "approval-required",
        interactionMode: "default",
        approvalPolicy: "never",
        cwd: "/tmp/ledger",
        sandboxPolicy: { type: "readOnly" },
      },
      {
        runtimeMode: "full-access",
        interactionMode: "default",
        approvalPolicy: "never",
        cwd: "/tmp/ledger",
        sandboxPolicy: { type: "dangerFullAccess" },
      },
    ]);
  });
});

describe("provider filtering for discovery and routes", () => {
  const makeProvider = (
    overrides: Partial<Omit<ServerProvider, "instanceId" | "driver">> & {
      readonly instanceId: string;
      readonly driver: string;
      readonly models: ServerProvider["models"];
    },
  ): ServerProvider => ({
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: iso(T0),
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
  });

  const modelEntry = (slug: string) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  });

  it.effect("holds a ban however the model or the ban is spelled", () =>
    Effect.gen(function* () {
      const routing = yield* ModelRoutingService;
      yield* TestClock.setTime(Date.UTC(2026, 11, 24, 12));
      const refusal = (model: string, instanceId = "claude") =>
        routing.banRefusal({ instanceId: ProviderInstanceId.make(instanceId), model });
      const opusRefusal =
        'The user banned claude-opus-5-5 on 2026-12-24 (reason: "too slow"), so agents cannot start work on it. Use another model. Lifting the ban is the user\'s call: Unban in Settings → Model Routing, or t3_model_routing_set_ban with banned:false if they ask you to.';
      const opus = [
        "opus",
        "claude-opus-5.5",
        "claude-opus-5-5[1m]",
        "claude-5.5-opus-high-thinking",
        "openrouter/anthropic/claude-opus-5.5",
        "google-vertex-anthropic/claude-opus-5-5@20260921",
        "amazon-bedrock/us.anthropic.claude-opus-5-5-20260921-v1:0",
      ];
      const others = ["claude-opus-4-5", "claude-5-opus", "claude-sonnet-5", "gpt-5.1-codex"];
      for (const canonicalModel of ["claude-opus-5-5", ...opus]) {
        yield* routing.addBan({ canonicalModel, reason: "too slow" });
        for (const model of ["claude-opus-5-5", ...opus])
          expect([model, yield* refusal(model)]).toEqual([model, opusRefusal]);
        for (const model of others) expect([model, yield* refusal(model)]).toEqual([model, null]);
        yield* routing.removeBan({ canonicalModel });
        for (const model of ["claude-opus-5-5", ...opus])
          expect([model, yield* refusal(model)]).toEqual([model, null]);
      }

      // Nobody lists this instance, so its driver is unknown and a ban on one driver counts too.
      yield* routing.addBan({
        canonicalModel: "gpt-5.1-codex-max",
        driverKind: "codex",
        reason: "too slow",
      });
      expect(yield* refusal("gpt-5.1-codex-max", "removed")).toBe(
        'The user banned gpt-5.1-codex-max on codex on 2026-12-24 (reason: "too slow"), so agents cannot start work on it. Use another model. Lifting the ban is the user\'s call: Unban in Settings → Model Routing, or t3_model_routing_set_ban with banned:false and driverKind "codex" if they ask you to.',
      );
      expect(yield* refusal("gpt-5.1-codex", "removed")).toBe(null);
      // On an instance that is listed, another driver's ban does not count.
      expect(yield* refusal("gpt-5.1-codex-max")).toBe(null);
    }).pipe(
      Effect.provide(
        ModelRoutingInMemory.layer([
          makeProvider({
            instanceId: "claude",
            driver: "claudeAgent",
            models: [{ ...modelEntry("claude-opus-5-5"), aliases: ["opus"] }],
          }),
        ]),
      ),
    ),
  );

  it("excludes disabled, uninstalled, unavailable, error, and unauthenticated providers", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      makeProvider({
        instanceId: "journeyCodex",
        driver: "codex",
        models: [modelEntry("gpt-6.1-sol"), modelEntry("journey-uncataloged")],
      }),
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        status: "warning",
        auth: { status: "unauthenticated" },
        models: [modelEntry("claude-opus-5-5")],
      }),
      makeProvider({
        instanceId: "fx",
        driver: "fx",
        enabled: false,
        status: "disabled",
        models: [modelEntry("default")],
      }),
      makeProvider({
        instanceId: "uninstalledCodex",
        driver: "codex",
        installed: false,
        models: [modelEntry("gpt-5.4")],
      }),
      makeProvider({
        instanceId: "erroredCodex",
        driver: "codex",
        status: "error",
        models: [modelEntry("gpt-5.4-mini")],
      }),
      makeProvider({
        instanceId: "unavailableCodex",
        driver: "codex",
        availability: "unavailable",
        models: [modelEntry("gpt-5.4-nano")],
      }),
    ];

    const offered = offeredModelsFromProviders(providers);
    const routes = routeCandidatesFromProviders("env-1", providers, { sources: [], now: T0 });
    const discovery = computeDiscovery({
      catalog,
      offeredModels: offered,
      servedRawModelIds: [],
      evals: { defaultOptionTargets: [], evals: [evalDef("e1")] },
      records: [],
      harnessProfileVersionFor: () => "codex-v1",
    });

    expect({
      offered,
      routes,
      awaitingEvals: discovery.unevaluatedModels.length,
      unmappedModels: discovery.uncatalogedModels.length + discovery.uncatalogedSnapshots.length,
    }).toEqual({
      offered: [
        { driverKind: "codex", providerModelId: "gpt-6.1-sol", optionDescriptors: [] },
        { driverKind: "codex", providerModelId: "journey-uncataloged", optionDescriptors: [] },
      ],
      routes: [
        {
          environmentId: "env-1",
          providerInstanceId: "journeyCodex",
          driverKind: "codex",
          model: "gpt-6.1-sol",
          reportsRequestEvidence: true,
        },
        {
          environmentId: "env-1",
          providerInstanceId: "journeyCodex",
          driverKind: "codex",
          model: "journey-uncataloged",
          reportsRequestEvidence: true,
        },
      ],
      awaitingEvals: 1,
      unmappedModels: 1,
    });
  });
});
