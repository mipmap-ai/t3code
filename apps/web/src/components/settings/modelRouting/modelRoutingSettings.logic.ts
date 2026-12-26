import type {
  ModelRoutingBan,
  ModelRoutingEvalDefinition,
  ModelRoutingOptions,
  ModelRoutingRecord,
  ModelRoutingRunLogEntry,
  ModelRoutingSettingsResponse,
  ModelRoutingSettingsRoute,
} from "@t3tools/contracts/modelRouting";

export interface TargetIdentity {
  readonly key: string;
  readonly driverKind: string;
  readonly canonicalModel: string;
  readonly family: string;
  readonly options: ModelRoutingOptions;
  readonly optionsHash: string;
  readonly providerModelId: string;
  readonly colorIndex: number;
}

export type TargetOutcome =
  | "pass"
  | "stale"
  | "didnt_pass"
  | "fail"
  | "rejected"
  | "skipped"
  | "none";

export interface EffectiveTargetStatus {
  readonly score: number | null;
  readonly meanCostUsd?: number;
  readonly outcome: TargetOutcome;
  readonly note: string | null;
  readonly lastRejectedNote: string | null;
  readonly hasExactRecord: boolean;
}

export interface TrendPoint {
  readonly runIdx: number;
  readonly score: number;
  readonly label: string;
  readonly digest: string;
  readonly harnessProfile: string;
  readonly hollow: boolean;
}

export interface TrendSeries {
  readonly key: string;
  readonly label: string;
  readonly colorVar: string;
  readonly isStale: boolean;
  readonly points: ReadonlyArray<TrendPoint>;
}

export interface TrendChartData {
  readonly runs: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly digest: string;
  }>;
  readonly series: ReadonlyArray<TrendSeries>;
  readonly minY: number;
  readonly maxY: number;
  readonly hasAnyRuns: boolean;
}

const CHART_COLOR_VARS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
] as const;

export function formatOptionsLabel(options: ModelRoutingOptions): string {
  const entries = Object.entries(options).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "default";
  return entries.map(([k, v]) => `${k}: ${String(v)}`).join(", ");
}

function targetBaseKey(driverKind: string, canonicalModel: string, optionsHash: string): string {
  return `${driverKind}|${canonicalModel}|${optionsHash}`;
}

export function findTargetBan(
  bans: ReadonlyArray<ModelRoutingBan>,
  canonicalModel: string,
  driverKind: string,
): ModelRoutingBan | undefined {
  return bans.find(
    (ban) =>
      ban.canonicalModel === canonicalModel &&
      (ban.driverKind === undefined || ban.driverKind === driverKind),
  );
}

/**
 * Exact-harness-first qualification status lookup matching v5 invariants:
 * - Prefer the record matching the active harness profile on this host.
 * - Fall back to another harness profile's accepted score only as stale context.
 * - `skipped` takes precedence over an older rejected attempt (no `records/` entry on gate reject).
 */
export function effectiveTargetStatus(args: {
  readonly evalDef: ModelRoutingEvalDefinition;
  readonly evalVersion: number;
  readonly currentDigest: string | undefined;
  readonly activeHarnessProfile: string;
  readonly target: Pick<TargetIdentity, "driverKind" | "canonicalModel" | "optionsHash">;
  readonly records: ReadonlyArray<ModelRoutingRecord>;
  readonly runs: ReadonlyArray<ModelRoutingRunLogEntry>;
}): EffectiveTargetStatus {
  const { evalDef, evalVersion, currentDigest, activeHarnessProfile, target, records, runs } = args;
  const isArchived = evalVersion !== evalDef.evalVersion;

  const matchingRecords = records.filter(
    (r) =>
      r.evalId === evalDef.evalId &&
      r.evalVersion === evalVersion &&
      r.driverKind === target.driverKind &&
      r.canonicalModel === target.canonicalModel &&
      r.optionsHash === target.optionsHash,
  );

  const exactRecord = matchingRecords.find((r) => r.harnessProfileVersion === activeHarnessProfile);
  const otherProfileRecord = matchingRecords.find(
    (r) => r.harnessProfileVersion !== activeHarnessProfile && r.status !== "skipped",
  );

  const exactRuns = runs
    .filter(
      (r) =>
        r.evalId === evalDef.evalId &&
        r.evalVersion === evalVersion &&
        r.driverKind === target.driverKind &&
        r.harnessProfileVersion === activeHarnessProfile &&
        r.canonicalModel === target.canonicalModel &&
        r.optionsHash === target.optionsHash,
    )
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt));

  const latestAttempt = exactRuns.at(-1);
  const lastRejectedNote =
    latestAttempt !== undefined && latestAttempt.rejected
      ? (latestAttempt.note ?? "Rejected by verification gate")
      : null;

  if (exactRecord !== undefined) {
    const meanCostField =
      exactRecord.meanCostUsd !== undefined && Number.isFinite(exactRecord.meanCostUsd)
        ? { meanCostUsd: exactRecord.meanCostUsd }
        : {};
    if (exactRecord.status === "skipped") {
      return {
        score: null,
        outcome: "skipped",
        note: null,
        lastRejectedNote,
        hasExactRecord: true,
      };
    }
    if (
      !isArchived &&
      currentDigest !== undefined &&
      currentDigest.length > 0 &&
      exactRecord.evalDigest !== currentDigest
    ) {
      return {
        score: exactRecord.score,
        ...meanCostField,
        outcome: "stale",
        note: "Benchmark files changed since this run",
        lastRejectedNote,
        hasExactRecord: true,
      };
    }
    const score = exactRecord.score ?? 0;
    if (exactRecord.status === "passed" && score >= evalDef.passBar) {
      return {
        score,
        ...meanCostField,
        outcome: "pass",
        note: null,
        lastRejectedNote,
        hasExactRecord: true,
      };
    }
    if (exactRecord.status === "failed" && score >= evalDef.passBar) {
      return {
        score,
        ...meanCostField,
        outcome: "didnt_pass",
        note: "Runner reported passed: false",
        lastRejectedNote,
        hasExactRecord: true,
      };
    }
    return {
      score,
      ...meanCostField,
      outcome: "fail",
      note: null,
      lastRejectedNote,
      hasExactRecord: true,
    };
  }

  if (lastRejectedNote !== null) {
    return {
      score: null,
      outcome: "rejected",
      note: lastRejectedNote,
      lastRejectedNote,
      hasExactRecord: false,
    };
  }

  if (otherProfileRecord !== undefined && otherProfileRecord.score !== null) {
    return {
      score: otherProfileRecord.score,
      ...(otherProfileRecord.meanCostUsd !== undefined &&
      Number.isFinite(otherProfileRecord.meanCostUsd)
        ? { meanCostUsd: otherProfileRecord.meanCostUsd }
        : {}),
      outcome: "stale",
      note: `Scored on ${otherProfileRecord.harnessProfileVersion}; this machine runs ${activeHarnessProfile}`,
      lastRejectedNote: null,
      hasExactRecord: false,
    };
  }

  return {
    score: null,
    outcome: "none",
    note: null,
    lastRejectedNote: null,
    hasExactRecord: false,
  };
}

export function buildTrendData(args: {
  readonly evalDef: ModelRoutingEvalDefinition;
  readonly evalVersion: number;
  readonly currentDigest: string | undefined;
  readonly harnessProfiles: Readonly<Record<string, string>>;
  readonly targets: ReadonlyArray<TargetIdentity>;
  readonly records: ReadonlyArray<ModelRoutingRecord>;
  readonly runs: ReadonlyArray<ModelRoutingRunLogEntry>;
}): TrendChartData {
  const { evalDef, evalVersion, currentDigest, harnessProfiles, targets, records, runs } = args;
  const versionRuns = runs
    .filter((r) => r.evalId === evalDef.evalId && r.evalVersion === evalVersion)
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt));

  // Group scored runs by (completedAt minute/session) so X-axis ticks skip all-rejected runs
  const scoredRuns = versionRuns.filter((r) => !r.rejected && r.score !== null);
  const runSlots = scoredRuns.map((r) => ({
    id: r.evalSessionId,
    label: formatShortTimestamp(r.completedAt),
    digest: r.evalDigest,
    entry: r,
  }));

  const allScores: Array<number> = [evalDef.passBar];
  for (const r of scoredRuns) {
    if (r.score !== null) allScores.push(r.score);
  }
  const minRaw = Math.min(...allScores);
  const minY = Math.max(0, Math.floor((minRaw - 0.06) * 20) / 20);
  const maxY = 1;

  const series: Array<TrendSeries> = [];
  for (const t of targets) {
    const activeHp = harnessProfiles[t.driverKind] ?? `${t.driverKind}:v1`;
    const eff = effectiveTargetStatus({
      evalDef,
      evalVersion,
      currentDigest,
      activeHarnessProfile: activeHp,
      target: t,
      records,
      runs,
    });
    const points: Array<TrendPoint> = [];
    runSlots.forEach((slot, idx) => {
      const e = slot.entry;
      if (
        e.driverKind === t.driverKind &&
        e.canonicalModel === t.canonicalModel &&
        e.optionsHash === t.optionsHash &&
        e.score !== null
      ) {
        const hollow =
          (currentDigest !== undefined &&
            currentDigest.length > 0 &&
            e.evalDigest !== currentDigest) ||
          e.harnessProfileVersion !== activeHp ||
          eff.outcome === "stale";
        points.push({
          runIdx: idx,
          score: e.score,
          label: `${slot.label} · ${e.host}`,
          digest: e.evalDigest,
          harnessProfile: e.harnessProfileVersion,
          hollow,
        });
      }
    });
    if (points.length === 0) continue;
    const colorVar = CHART_COLOR_VARS[t.colorIndex % CHART_COLOR_VARS.length] ?? "var(--chart-1)";
    series.push({
      key: t.key,
      label: `${t.canonicalModel} (${formatOptionsLabel(t.options)})`,
      colorVar,
      isStale: eff.outcome === "stale",
      points,
    });
  }

  return {
    runs: runSlots.map((s) => ({ id: s.id, label: s.label, digest: s.digest })),
    series,
    minY,
    maxY,
    hasAnyRuns: versionRuns.length > 0,
  };
}

export function formatShortTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function parseCommandString(raw: string): ReadonlyArray<string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  return trimmed.split(/\s+/);
}

export function parseInputsString(raw: string): ReadonlyArray<string> {
  return raw
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function willBumpBenchmarkVersion(
  existing: ModelRoutingEvalDefinition,
  draft: {
    readonly command: ReadonlyArray<string>;
    readonly inputs: ReadonlyArray<string>;
    readonly passBar: number;
    readonly harnessAccess: ModelRoutingEvalDefinition["harnessAccess"];
    readonly requiresStructuredOutput: boolean;
  },
): boolean {
  const sameCmd =
    existing.command.length === draft.command.length &&
    existing.command.every((part, idx) => part === draft.command[idx]);
  const sameInputs =
    existing.inputs.length === draft.inputs.length &&
    existing.inputs.every((part, idx) => part === draft.inputs[idx]);
  return (
    !sameCmd ||
    !sameInputs ||
    existing.passBar !== draft.passBar ||
    existing.harnessAccess !== draft.harnessAccess ||
    existing.requiresStructuredOutput !== draft.requiresStructuredOutput
  );
}

export function collectTargets(
  settings: ModelRoutingSettingsResponse,
): ReadonlyArray<TargetIdentity> {
  const map = new Map<string, TargetIdentity>();
  let idx = 0;

  const ensure = (entry: {
    readonly driverKind: string;
    readonly canonicalModel: string;
    readonly family: string;
    readonly options: ModelRoutingOptions;
    readonly optionsHash: string;
    readonly providerModelId: string;
  }) => {
    const key = targetBaseKey(entry.driverKind, entry.canonicalModel, entry.optionsHash);
    if (!map.has(key)) {
      map.set(key, { ...entry, key, colorIndex: idx++ });
    }
  };

  for (const rec of settings.records) {
    const cat = settings.catalog.find(
      (c) => c.driverKind === rec.driverKind && c.canonicalModel === rec.canonicalModel,
    );
    ensure({
      driverKind: rec.driverKind,
      canonicalModel: rec.canonicalModel,
      family: rec.family,
      options: rec.options,
      optionsHash: rec.optionsHash,
      providerModelId: cat?.providerModelId ?? rec.canonicalModel,
    });
  }

  for (const run of settings.runs) {
    const cat = settings.catalog.find(
      (c) => c.driverKind === run.driverKind && c.canonicalModel === run.canonicalModel,
    );
    ensure({
      driverKind: run.driverKind,
      canonicalModel: run.canonicalModel,
      family: run.family,
      options: run.options,
      optionsHash: run.optionsHash,
      providerModelId: cat?.providerModelId ?? run.canonicalModel,
    });
  }

  for (const uneval of settings.discovery.unevaluatedModels) {
    ensure({
      driverKind: uneval.driverKind,
      canonicalModel: uneval.canonicalModel,
      family: uneval.family,
      options: uneval.options,
      optionsHash: uneval.optionsHash,
      providerModelId: uneval.providerModelId,
    });
  }

  return Array.from(map.values());
}

export function routeBlockReasonForTarget(args: {
  readonly target: TargetIdentity;
  readonly evalDef: ModelRoutingEvalDefinition;
  readonly bans: ReadonlyArray<ModelRoutingBan>;
  readonly routes: ReadonlyArray<ModelRoutingSettingsRoute>;
}): { readonly reason: string; readonly fixInSetup: boolean; readonly shortLink?: string } | null {
  const { target, evalDef, bans, routes } = args;
  const ban = findTargetBan(bans, target.canonicalModel, target.driverKind);
  if (ban !== undefined) {
    return {
      reason: ban.driverKind ? `Banned (${ban.driverKind})` : "Banned",
      fixInSetup: false,
    };
  }
  const matching = routes.filter(
    (r) => r.driverKind === target.driverKind && r.canonicalModel === target.canonicalModel,
  );
  if (matching.length === 0) {
    return { reason: "No route configured on this machine", fixInSetup: false };
  }
  const hasAttested = matching.some((r) => r.attestation === "attested");
  if (!hasAttested) {
    const missingEvid = matching.every((r) => !r.reportsRequestEvidence);
    return {
      reason: missingEvid ? "Proxy missing request evidence" : "Proxy untrusted (confirm in Setup)",
      fixInSetup: true,
      shortLink: missingEvid ? "Missing evidence →" : "Confirm proxy →",
    };
  }
  const attestedRoutes = matching.filter((r) => r.attestation === "attested");
  const allTripped = attestedRoutes.every((r) => r.health.tier === "tripped");
  if (allTripped) {
    return {
      reason: "Route tripped: served wrong model",
      fixInSetup: true,
      shortLink: "Served wrong model →",
    };
  }
  const allExhausted = attestedRoutes.every((r) => r.health.tier === "exhausted");
  if (allExhausted) {
    return { reason: "Exhausted", fixInSetup: false };
  }
  const supportsAccess = attestedRoutes.some((r) => r.access.includes(evalDef.harnessAccess));
  if (!supportsAccess) {
    return { reason: "Harness lacks required access mode", fixInSetup: false };
  }
  if (evalDef.requiresStructuredOutput && !attestedRoutes.some((r) => r.structuredOutput)) {
    return { reason: "Harness lacks structured JSON", fixInSetup: false };
  }
  return null;
}

export function setupNeedsAttention(settings: ModelRoutingSettingsResponse): boolean {
  const unmappedCount =
    settings.discovery.uncatalogedModels.length + settings.discovery.uncatalogedSnapshots.length;
  const hasTrips = settings.routes.some((r) => r.health.tier === "tripped");
  const hasUnattestedProxy = settings.routes.some(
    (r) => !r.isDirect && r.attestation !== "attested",
  );
  return (
    unmappedCount > 0 ||
    hasTrips ||
    hasUnattestedProxy ||
    settings.sync.lastSyncError !== null ||
    settings.sync.policyStale
  );
}
