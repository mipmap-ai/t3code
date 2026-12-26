import type {
  ModelRoutingBan,
  ModelRoutingEvalDefinition,
  ModelRoutingRecord,
  ModelRoutingRunLogEntry,
  ModelRoutingSettingsResponse,
  ModelRoutingSettingsRoute,
} from "@t3tools/contracts/modelRouting";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTrendData,
  effectiveTargetStatus,
  findTargetBan,
  parseCommandString,
  parseInputsString,
  routeBlockReasonForTarget,
  setupNeedsAttention,
  willBumpBenchmarkVersion,
  type TargetIdentity,
} from "./modelRoutingSettings.logic";

const BASE_EVAL: ModelRoutingEvalDefinition = {
  evalId: "repo-edit",
  evalVersion: 2,
  name: "Repo Edit",
  command: ["python3", "evals/repo-edit/run.py"],
  inputs: ["evals/repo-edit/run.py", "evals/repo-edit/cases.jsonl"],
  passBar: 0.85,
  harnessAccess: "worktree_write",
  requiresStructuredOutput: true,
};

const OPUS_TARGET: TargetIdentity = {
  key: "claudeAgent|claude-opus-5-5|opt-high",
  driverKind: "claudeAgent",
  canonicalModel: "claude-opus-5-5",
  family: "anthropic",
  options: { effort: "high" },
  optionsHash: "opt-high",
  providerModelId: "claude-opus-5-5",
  colorIndex: 0,
};

function makeRecord(overrides: Partial<ModelRoutingRecord> = {}): ModelRoutingRecord {
  return {
    schemaVersion: 1,
    driverKind: "claudeAgent",
    harnessProfileVersion: "claudeAgent-v2",
    canonicalModel: "claude-opus-5-5",
    family: "anthropic",
    options: { effort: "high" },
    optionsHash: "opt-high",
    evalId: "repo-edit",
    evalVersion: 2,
    evalDigest: "sha256:aaa",
    status: "passed",
    score: 0.92,
    sampleCount: 10,
    servedModelIds: ["claude-opus-5-5-20261119"],
    evaluatedAt: "2026-12-08T01:00:00Z",
    evaluatedOnMachine: "mac-mini",
    ...overrides,
  };
}

function makeRun(overrides: Partial<ModelRoutingRunLogEntry> = {}): ModelRoutingRunLogEntry {
  return {
    schemaVersion: 1,
    evalSessionId: "run-1",
    completedAt: "2026-12-08T01:00:00Z",
    host: "mac-mini",
    evalId: "repo-edit",
    evalVersion: 2,
    evalDigest: "sha256:aaa",
    driverKind: "claudeAgent",
    harnessProfileVersion: "claudeAgent-v2",
    canonicalModel: "claude-opus-5-5",
    family: "anthropic",
    options: { effort: "high" },
    optionsHash: "opt-high",
    score: 0.92,
    passed: true,
    rejected: false,
    servedModelIds: ["claude-opus-5-5-20261119"],
    sampleCount: 10,
    ...overrides,
  };
}

describe("modelRoutingSettings.logic", () => {
  it("willBumpBenchmarkVersion ignores display-name-only edits and bumps on scoring-contract changes", () => {
    expect(
      willBumpBenchmarkVersion(BASE_EVAL, {
        command: [...BASE_EVAL.command],
        inputs: [...BASE_EVAL.inputs],
        passBar: BASE_EVAL.passBar,
        harnessAccess: BASE_EVAL.harnessAccess,
        requiresStructuredOutput: BASE_EVAL.requiresStructuredOutput,
      }),
    ).toBe(false);

    expect(
      willBumpBenchmarkVersion(BASE_EVAL, {
        command: [...BASE_EVAL.command],
        inputs: [...BASE_EVAL.inputs],
        passBar: 0.9,
        harnessAccess: BASE_EVAL.harnessAccess,
        requiresStructuredOutput: BASE_EVAL.requiresStructuredOutput,
      }),
    ).toBe(true);

    expect(
      willBumpBenchmarkVersion(BASE_EVAL, {
        command: ["python3", "evals/repo-edit/run_v2.py"],
        inputs: [...BASE_EVAL.inputs],
        passBar: BASE_EVAL.passBar,
        harnessAccess: BASE_EVAL.harnessAccess,
        requiresStructuredOutput: BASE_EVAL.requiresStructuredOutput,
      }),
    ).toBe(true);
  });

  it("effectiveTargetStatus distinguishes pass, stale digest, stale harness, skipped, and rejected", () => {
    expect(
      effectiveTargetStatus({
        evalDef: BASE_EVAL,
        evalVersion: 2,
        currentDigest: "sha256:aaa",
        activeHarnessProfile: "claudeAgent-v2",
        target: OPUS_TARGET,
        records: [makeRecord()],
        runs: [makeRun()],
      }),
    ).toEqual({
      score: 0.92,
      outcome: "pass",
      note: null,
      lastRejectedNote: null,
      hasExactRecord: true,
    });

    expect(
      effectiveTargetStatus({
        evalDef: BASE_EVAL,
        evalVersion: 2,
        currentDigest: "sha256:bbb",
        activeHarnessProfile: "claudeAgent-v2",
        target: OPUS_TARGET,
        records: [makeRecord()],
        runs: [makeRun()],
      }),
    ).toEqual({
      score: 0.92,
      outcome: "stale",
      note: "Benchmark files changed since this run",
      lastRejectedNote: null,
      hasExactRecord: true,
    });

    expect(
      effectiveTargetStatus({
        evalDef: BASE_EVAL,
        evalVersion: 2,
        currentDigest: "sha256:aaa",
        activeHarnessProfile: "claudeAgent-v3",
        target: OPUS_TARGET,
        records: [makeRecord()],
        runs: [makeRun()],
      }),
    ).toEqual({
      score: 0.92,
      outcome: "stale",
      note: "Scored on claudeAgent-v2; this machine runs claudeAgent-v3",
      lastRejectedNote: null,
      hasExactRecord: false,
    });

    const skippedRecord: ModelRoutingRecord = {
      schemaVersion: 1,
      driverKind: "claudeAgent",
      harnessProfileVersion: "claudeAgent-v2",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      options: { effort: "high" },
      optionsHash: "opt-high",
      evalId: "repo-edit",
      evalVersion: 2,
      evalDigest: "sha256:aaa",
      status: "skipped",
      score: null,
      sampleCount: 0,
      servedModelIds: [],
      evaluatedAt: "2026-12-08T01:00:00Z",
      evaluatedOnMachine: "mac-mini",
    };

    expect(
      effectiveTargetStatus({
        evalDef: BASE_EVAL,
        evalVersion: 2,
        currentDigest: "sha256:aaa",
        activeHarnessProfile: "claudeAgent-v2",
        target: OPUS_TARGET,
        records: [skippedRecord],
        runs: [
          makeRun({
            evalSessionId: "run-bad",
            score: null,
            passed: false,
            rejected: true,
            note: "Target served wrong model",
          }),
        ],
      }),
    ).toEqual({
      score: null,
      outcome: "skipped",
      note: null,
      lastRejectedNote: "Target served wrong model",
      hasExactRecord: true,
    });
  });

  it("findTargetBan matches both global and driver-scoped bans", () => {
    const bans: ReadonlyArray<ModelRoutingBan> = [
      {
        canonicalModel: "claude-opus-5-5",
        driverKind: "opencode",
        reason: "Tool call bug on opencode",
        since: "2026-12-08T00:00:00Z",
      },
      {
        canonicalModel: "gpt-6-2",
        reason: "Global ban",
        since: "2026-12-08T00:00:00Z",
      },
    ];
    expect(findTargetBan(bans, "claude-opus-5-5", "claudeAgent")).toBeUndefined();
    expect(findTargetBan(bans, "claude-opus-5-5", "opencode")).toEqual(bans[0]);
    expect(findTargetBan(bans, "gpt-6-2", "codex")).toEqual(bans[1]);
  });

  it("buildTrendData orders runs chronologically and marks below-bar points hollow", () => {
    const data = buildTrendData({
      evalDef: BASE_EVAL,
      evalVersion: 2,
      currentDigest: "sha256:bbb",
      harnessProfiles: { claudeAgent: "claudeAgent-v2" },
      targets: [OPUS_TARGET],
      records: [makeRecord({ evalDigest: "sha256:bbb", score: 0.91 })],
      runs: [
        makeRun({
          evalSessionId: "run-2",
          completedAt: "2026-12-08T02:00:00Z",
          evalDigest: "sha256:bbb",
          score: 0.91,
          passed: true,
        }),
        makeRun({
          evalSessionId: "run-1",
          completedAt: "2026-12-08T01:00:00Z",
          evalDigest: "sha256:aaa",
          score: 0.78,
          passed: false,
        }),
      ],
    });
    expect(data.hasAnyRuns).toBe(true);
    expect(data.runs.map((r) => r.id)).toEqual(["run-1", "run-2"]);
    expect(data.series.length).toBe(1);
    expect(data.series[0]?.points.map((p) => ({ score: p.score, hollow: p.hollow }))).toEqual([
      { score: 0.78, hollow: true },
      { score: 0.91, hollow: false },
    ]);
  });

  it("routeBlockReasonForTarget and setupNeedsAttention surface trips and unattested proxies", () => {
    const trippedRoute: ModelRoutingSettingsRoute = {
      environmentId: "mac-mini",
      providerInstanceId: "claude-main",
      accountPoolId: "direct-default",
      driverKind: "claudeAgent",
      model: "claude-opus-5-5",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      isDirect: true,
      attestation: "attested",
      reportsRequestEvidence: true,
      access: ["read_only", "worktree_write"],
      structuredOutput: true,
      health: {
        tier: "tripped",
        usable: false,
        headroomPercent: null,
        recoversAt: null,
        quotaRecovery: false,
      },
    };
    expect(
      routeBlockReasonForTarget({
        target: OPUS_TARGET,
        evalDef: BASE_EVAL,
        bans: [],
        routes: [trippedRoute],
      }),
    ).toEqual({
      reason: "Route tripped: served wrong model",
      fixInSetup: true,
      shortLink: "Served wrong model →",
    });

    const baseSettings: ModelRoutingSettingsResponse = {
      setupStatus: "configured",
      environmentId: "mac-mini",
      evals: [BASE_EVAL],
      evalDigests: { "repo-edit": "b".repeat(64) },
      harnessProfiles: { claudeAgent: "claudeAgent-v2" },
      records: [],
      bans: [],
      runs: [],
      routes: [trippedRoute],
      catalog: [],
      discovery: {
        uncatalogedModels: [],
        unevaluatedModels: [],
        snapshotDrifts: [],
        uncatalogedSnapshots: [],
      },
      activeRun: { running: false, steps: [] },
      sync: {
        lastPulledAt: "2026-12-08T01:00:00Z",
        unpushedCount: 0,
        lastSyncError: null,
        policyStale: false,
      },
      config: {
        ledgerRemoteUrl: "git@example.com:ledger.git",
        ledgerBranch: "main",
        maxOfflinePolicyAgeMs: 86_400_000,
      },
    };
    expect(setupNeedsAttention(baseSettings)).toBe(true);
    expect(setupNeedsAttention({ ...baseSettings, routes: [] })).toBe(false);
  });

  it("parseCommandString and parseInputsString split whitespace and commas cleanly", () => {
    expect(parseCommandString("python3  evals/repo-edit/run.py   --strict")).toEqual([
      "python3",
      "evals/repo-edit/run.py",
      "--strict",
    ]);
    expect(parseInputsString("evals/a.py, evals/b.jsonl,  ")).toEqual([
      "evals/a.py",
      "evals/b.jsonl",
    ]);
  });
});
