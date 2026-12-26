import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS,
  type ModelRoutingAccessMode,
  type ModelRoutingEvalDefinition,
  type ModelRoutingRunLogEntry,
  type ModelRoutingSettingsResponse,
  type ModelRoutingSettingsRoute,
} from "@t3tools/contracts/modelRouting";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { SettingsPageContainer } from "../settingsLayout";
import {
  fetchModelRoutingSettings,
  postAddBan,
  postClearTrip,
  postMapSnapshot,
  postRemoveBan,
  postRouteTrust,
  postSaveBenchmark,
  postSkipEval,
  postStartEvalRun,
  postSyncNow,
  postUpdateConfig,
} from "./modelRoutingApi";
import {
  buildTrendData,
  collectTargets,
  effectiveTargetStatus,
  findTargetBan,
  formatOptionsLabel,
  formatShortTimestamp,
  parseCommandString,
  parseInputsString,
  routeBlockReasonForTarget,
  setupNeedsAttention,
  willBumpBenchmarkVersion,
  type TargetIdentity,
} from "./modelRoutingSettings.logic";

export type ModelRoutingTabId = "rankings" | "benchmarks" | "evals" | "setup";
type TabId = ModelRoutingTabId;

const FAMILY_BADGE_CLASSES: Readonly<Record<string, string>> = {
  anthropic: "bg-info/15 text-info",
  openai: "bg-success/15 text-success",
  google: "bg-warning/15 text-warning",
  xai: "bg-primary/15 text-primary",
};

interface SettingsLoadState {
  readonly settings: ModelRoutingSettingsResponse | null;
  readonly loading: boolean;
  readonly loadError: string | null;
}

const modelRoutingSettingsAtom = Atom.make((get): SettingsLoadState => {
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state = Option.getOrElse(get.self<SettingsLoadState>(), (): SettingsLoadState => ({
    settings: null,
    loading: true,
    loadError: null,
  }));

  async function poll() {
    try {
      const next = await fetchModelRoutingSettings(lifetime.signal);
      if (lifetime.signal.aborted) return;
      state = { settings: next, loading: false, loadError: null };
    } catch (err) {
      if (lifetime.signal.aborted) return;
      state = {
        ...state,
        loading: false,
        loadError: err instanceof Error ? err.message : String(err),
      };
    }
    get.setSelf(state);
    if (state.settings?.activeRun.running) {
      timer = setTimeout(() => void poll(), 1_000);
    }
  }

  get.addFinalizer(() => {
    lifetime.abort();
    if (timer !== undefined) clearTimeout(timer);
  });
  void poll();
  return state;
}).pipe(Atom.withLabel("model-routing:settings"));

function familyBadgeClass(family: string): string {
  return FAMILY_BADGE_CLASSES[family.toLowerCase()] ?? "bg-muted text-muted-foreground";
}

function ScoreTrendChart({
  evalDef,
  evalVersion,
  settings,
  targets,
}: {
  readonly evalDef: ModelRoutingEvalDefinition;
  readonly evalVersion: number;
  readonly settings: ModelRoutingSettingsResponse;
  readonly targets: ReadonlyArray<TargetIdentity>;
}) {
  const gt = useGT();
  const isArchived = evalVersion !== evalDef.evalVersion;
  const currentDigest = settings.evalDigests[evalDef.evalId];
  const data = buildTrendData({
    evalDef,
    evalVersion,
    currentDigest,
    harnessProfiles: settings.harnessProfiles,
    targets,
    records: settings.records,
    runs: settings.runs,
  });

  const padL = 38;
  const padR = 46;
  const padT = 16;
  const padB = 26;
  const W = 680;
  const H = 176;
  const yPos = (v: number) =>
    padT + ((data.maxY - v) / (data.maxY - data.minY || 0.1)) * (H - padT - padB);
  const xPos = (i: number, n: number) =>
    n <= 1 ? W / 2 : padL + (i / (n - 1)) * (W - padL - padR);
  const step = (data.maxY - data.minY) / 3;
  const yTicks = [data.minY, data.minY + step, data.minY + 2 * step, data.maxY];
  const passY = yPos(evalDef.passBar);

  return (
    <div className="rounded-lg border border-border bg-card p-4" data-testid="mr-trend-card">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">
            {gt`Score Trend: ${{ name: evalDef.name }} v${{ version: evalVersion }}`}
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>Scores across recorded eval runs vs. pass bar (dashed) · hover points for details</T>
          </p>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-[176px] w-full overflow-visible"
        role="img"
        aria-label={gt`Model score trend over eval runs`}
        data-testid="mr-trend-svg"
      >
        {yTicks.map((tick) => {
          const y = yPos(tick);
          return (
            <g key={tick.toFixed(4)}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--border)" strokeWidth="1" />
              <text
                x={padL - 8}
                y={y + 4}
                textAnchor="end"
                fontSize="10.5"
                fill="var(--muted-foreground)"
                fontFamily="var(--font-mono, monospace)"
              >
                {tick.toFixed(2)}
              </text>
            </g>
          );
        })}

        <line
          x1={padL}
          y1={passY}
          x2={W - padR}
          y2={passY}
          stroke="var(--warning)"
          strokeWidth="1.5"
          strokeDasharray="4 4"
        />
        <text
          x={W - padR}
          y={passY - 5}
          textAnchor="end"
          fontSize="10"
          fill="var(--warning)"
          fontFamily="var(--font-mono, monospace)"
        >
          pass {evalDef.passBar.toFixed(2)}
        </text>

        {data.runs.map((run, idx) => {
          const prev = idx > 0 ? data.runs[idx - 1] : undefined;
          const x = xPos(idx, data.runs.length);
          const digestChanged = prev !== undefined && prev.digest !== run.digest;
          const mx = prev !== undefined ? (xPos(idx - 1, data.runs.length) + x) / 2 : 0;
          return (
            <g key={run.id}>
              {digestChanged ? (
                <>
                  <line
                    x1={mx}
                    y1={padT}
                    x2={mx}
                    y2={H - padB}
                    stroke="var(--muted-foreground)"
                    strokeWidth="1"
                    strokeDasharray="2 3"
                    opacity="0.7"
                  />
                  <text
                    x={mx}
                    y={padT - 3}
                    textAnchor="middle"
                    fontSize="9.5"
                    fill="var(--muted-foreground)"
                  >
                    {gt`files changed`}
                  </text>
                </>
              ) : null}
              <text
                x={x}
                y={H - 6}
                textAnchor="middle"
                fontSize="10"
                fill="var(--muted-foreground)"
              >
                {run.label}
              </text>
            </g>
          );
        })}

        {data.series.map((s) => (
          <g key={s.key}>
            {s.points.slice(0, -1).map((a, idx) => {
              const b = s.points[idx + 1];
              if (b === undefined) return null;
              if (b.digest !== a.digest || b.harnessProfile !== a.harnessProfile) return null;
              return (
                <line
                  key={`${a.runIdx}-${b.runIdx}`}
                  x1={xPos(a.runIdx, data.runs.length)}
                  y1={yPos(a.score)}
                  x2={xPos(b.runIdx, data.runs.length)}
                  y2={yPos(b.score)}
                  stroke={s.colorVar}
                  strokeWidth="2"
                  strokeDasharray={s.isStale ? "4 3" : undefined}
                />
              );
            })}
            {s.points.map((p, idx) => {
              const cx = xPos(p.runIdx, data.runs.length);
              const cy = yPos(p.score);
              const isLast = idx === s.points.length - 1;
              return (
                <g key={p.runIdx}>
                  <circle
                    cx={cx}
                    cy={cy}
                    r="3.5"
                    fill={p.hollow ? "var(--card)" : s.colorVar}
                    stroke={s.colorVar}
                    strokeWidth="2"
                  >
                    <title>
                      {s.label} · {p.score.toFixed(2)} · {p.harnessProfile} · {p.label}
                    </title>
                  </circle>
                  {isLast ? (
                    <text
                      x={cx + 7}
                      y={cy + 3.5}
                      fontSize="10.5"
                      fontWeight="600"
                      fill={s.colorVar}
                      fontFamily="var(--font-mono, monospace)"
                    >
                      {p.score.toFixed(2)}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </g>
        ))}
      </svg>

      <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
        {data.series.length > 0 ? (
          data.series.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-0.5 w-3 rounded-full"
                style={{ backgroundColor: s.colorVar, opacity: s.isStale ? 0.6 : 1 }}
              />
              {s.isStale ? gt`${{ label: s.label }} (stale)` : s.label}
            </span>
          ))
        ) : data.hasAnyRuns ? (
          <span>
            <T>No scored results yet (all recorded attempts were rejected).</T>
          </span>
        ) : isArchived ? (
          <span>
            <T>No eval runs recorded for this archived version.</T>
          </span>
        ) : (
          <span>
            <T>No eval runs recorded for this version yet: click Run Eval to populate rankings.</T>
          </span>
        )}
      </div>
    </div>
  );
}

export function ModelRoutingSettingsPanel({
  initialTab,
}: {
  readonly initialTab?: ModelRoutingTabId | undefined;
} = {}) {
  const gt = useGT();
  const { settings, loading, loadError } = useAtomValue(modelRoutingSettingsAtom);
  const refreshSettings = useAtomRefresh(modelRoutingSettingsAtom);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [tab, setTab] = useState<TabId>(initialTab ?? "rankings");
  const [syncedInitialTab, setSyncedInitialTab] = useState<ModelRoutingTabId | undefined>(
    initialTab,
  );
  if (initialTab !== syncedInitialTab) {
    setSyncedInitialTab(initialTab);
    if (initialTab !== undefined) {
      setTab(initialTab);
    }
  }
  const [activeEvalId, setActiveEvalId] = useState<string>("");
  const [activeVersion, setActiveVersion] = useState<number | null>(null);

  // Ban popover state
  const [banCandidate, setBanCandidate] = useState<{
    readonly canonicalModel: string;
    readonly driverKind: string;
  } | null>(null);
  const [banScope, setBanScope] = useState<"all" | "driver">("all");
  const [banReason, setBanReason] = useState("");

  // Benchmark form state
  const [bmFormOpen, setBmFormOpen] = useState(false);
  const [editingEvalId, setEditingEvalId] = useState<string | null>(null);
  const [bmName, setBmName] = useState("");
  const [bmAccess, setBmAccess] = useState<ModelRoutingAccessMode>("worktree_write");
  const [bmCmd, setBmCmd] = useState("");
  const [bmInputs, setBmInputs] = useState("");
  const [bmPassBar, setBmPassBar] = useState("0.85");
  const [bmMaxConcurrent, setBmMaxConcurrent] = useState(
    String(MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS),
  );
  const [bmStructuredJson, setBmStructuredJson] = useState(true);

  // Evals picker state
  const [evalSelectedId, setEvalSelectedId] = useState<string>("");
  const [selectedTargetKeys, setSelectedTargetKeys] = useState<ReadonlyArray<string> | null>(null);
  const [evalBusy, setEvalBusy] = useState(false);

  // Setup state
  const [setupRoutesOpen, setSetupRoutesOpen] = useState(false);
  const [confirmClearTripKey, setConfirmClearTripKey] = useState<string | null>(null);
  const [proxyChecks, setProxyChecks] = useState<
    Record<string, { readonly c1: boolean; readonly c2: boolean; readonly c3: boolean }>
  >({});
  const [mapSelections, setMapSelections] = useState<Record<string, string>>({});
  const [newCanonicalNames, setNewCanonicalNames] = useState<Record<string, string>>({});
  const [newCanonicalFamilies, setNewCanonicalFamilies] = useState<Record<string, string>>({});
  const [remoteUrlDraft, setRemoteUrlDraft] = useState("");
  const [remoteDirty, setRemoteDirty] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);

  const effectiveRemoteUrl = remoteDirty
    ? remoteUrlDraft
    : (settings?.config.ledgerRemoteUrl ?? "");
  const reload = async () => {
    refreshSettings();
  };

  const targets = settings ? collectTargets(settings) : [];
  const activeEval =
    settings?.evals.find((e) => e.evalId === activeEvalId) ?? settings?.evals[0] ?? null;
  const evalTabDef =
    settings?.evals.find((e) => e.evalId === evalSelectedId) ?? settings?.evals[0] ?? null;

  const availableVersions = (() => {
    if (!activeEval || !settings) return [];
    const set = new Set<number>([activeEval.evalVersion]);
    for (const r of settings.records) {
      if (r.evalId === activeEval.evalId) set.add(r.evalVersion);
    }
    for (const r of settings.runs) {
      if (r.evalId === activeEval.evalId) set.add(r.evalVersion);
    }
    return Array.from(set).sort((a, b) => b - a);
  })();

  const displayedVersion =
    activeVersion !== null && availableVersions.includes(activeVersion)
      ? activeVersion
      : (activeEval?.evalVersion ?? 1);
  const isArchivedView = activeEval !== null && displayedVersion !== activeEval.evalVersion;

  const openSetupRoutes = () => {
    setTab("setup");
    setSetupRoutesOpen(true);
  };

  const jumpToEval = (evalId: string, targetKeys: ReadonlyArray<string> | null) => {
    setTab("evals");
    setEvalSelectedId(evalId);
    setSelectedTargetKeys(targetKeys);
    setActionError(null);
    setActionNotice(null);
  };

  const openNewBenchmarkForm = () => {
    setTab("benchmarks");
    setEditingEvalId(null);
    setBmName("");
    setBmAccess("worktree_write");
    setBmCmd("");
    setBmInputs("");
    setBmPassBar("0.85");
    setBmMaxConcurrent(String(MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS));
    setBmStructuredJson(true);
    setBmFormOpen(true);
  };

  const openEditBenchmarkForm = (def: ModelRoutingEvalDefinition) => {
    setTab("benchmarks");
    setEditingEvalId(def.evalId);
    setBmName(def.name);
    setBmAccess(def.harnessAccess);
    setBmCmd(def.command.join(" "));
    setBmInputs(def.inputs.join(", "));
    setBmPassBar(def.passBar.toFixed(2));
    setBmMaxConcurrent(String(def.maxConcurrentRuns ?? MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS));
    setBmStructuredJson(def.requiresStructuredOutput);
    setBmFormOpen(true);
  };

  const parsedPassBar = Number.parseFloat(bmPassBar);
  const passBarValid = Number.isFinite(parsedPassBar) && parsedPassBar >= 0 && parsedPassBar <= 1;
  const trimmedMaxConcurrent = bmMaxConcurrent.trim();
  const parsedMaxConcurrent =
    trimmedMaxConcurrent.length > 0 ? Number(trimmedMaxConcurrent) : Number.NaN;
  const maxConcurrentValid =
    Number.isInteger(parsedMaxConcurrent) && parsedMaxConcurrent >= 1 && parsedMaxConcurrent <= 16;
  const parsedCmd = parseCommandString(bmCmd);
  const parsedInputs = parseInputsString(bmInputs);
  const editingDef =
    editingEvalId !== null
      ? (settings?.evals.find((e) => e.evalId === editingEvalId) ?? null)
      : null;
  const willBump =
    editingDef !== null &&
    passBarValid &&
    willBumpBenchmarkVersion(editingDef, {
      command: parsedCmd,
      inputs: parsedInputs,
      passBar: parsedPassBar,
      harnessAccess: bmAccess,
      requiresStructuredOutput: bmStructuredJson,
    });
  const canSaveBenchmark =
    bmName.trim().length > 0 &&
    parsedCmd.length > 0 &&
    parsedInputs.length > 0 &&
    passBarValid &&
    maxConcurrentValid;

  const handleSaveBenchmark = async (andRun: boolean) => {
    if (!canSaveBenchmark) return;
    setActionError(null);
    try {
      const saved = await postSaveBenchmark({
        ...(editingEvalId !== null ? { evalId: editingEvalId } : {}),
        name: bmName.trim(),
        command: [...parsedCmd],
        inputs: [...parsedInputs],
        passBar: parsedPassBar,
        harnessAccess: bmAccess,
        requiresStructuredOutput: bmStructuredJson,
        ...(parsedMaxConcurrent !== MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS ||
        editingDef?.maxConcurrentRuns !== undefined
          ? { maxConcurrentRuns: parsedMaxConcurrent }
          : {}),
      });
      setBmFormOpen(false);
      await reload();
      if (saved.versionBumped && activeEvalId === saved.eval.evalId) {
        setActiveVersion(saved.eval.evalVersion);
      }
      if (andRun) {
        jumpToEval(saved.eval.evalId, null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmBan = async () => {
    if (!banCandidate || isArchivedView) {
      setBanCandidate(null);
      return;
    }
    const reason = banReason.trim();
    if (reason.length === 0) return;
    setActionError(null);
    try {
      await postAddBan({
        canonicalModel: banCandidate.canonicalModel,
        ...(banScope === "driver" ? { driverKind: banCandidate.driverKind } : {}),
        reason,
      });
      setBanCandidate(null);
      setBanReason("");
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnban = async (canonicalModel: string, driverKind?: string) => {
    setActionError(null);
    try {
      await postRemoveBan({
        canonicalModel,
        ...(driverKind !== undefined ? { driverKind } : {}),
      });
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  // Compute Evals picker effective selection
  const evalPickerRows =
    !settings || !evalTabDef
      ? []
      : targets.map((t) => {
          const currentDigest = settings.evalDigests[evalTabDef.evalId];
          const activeHp = settings.harnessProfiles[t.driverKind] ?? `${t.driverKind}:v1`;
          const eff = effectiveTargetStatus({
            evalDef: evalTabDef,
            evalVersion: evalTabDef.evalVersion,
            currentDigest,
            activeHarnessProfile: activeHp,
            target: t,
            records: settings.records,
            runs: settings.runs,
          });
          const block = routeBlockReasonForTarget({
            target: t,
            evalDef: evalTabDef,
            bans: settings.bans,
            routes: settings.routes,
          });
          const disabled = block !== null;
          const defaultChecked =
            eff.outcome === "none" ||
            eff.outcome === "stale" ||
            eff.outcome === "rejected" ||
            (eff.outcome !== "skipped" && eff.lastRejectedNote !== null);
          const checked = disabled
            ? false
            : selectedTargetKeys !== null
              ? selectedTargetKeys.includes(t.key)
              : defaultChecked;
          return { target: t, eff, block, disabled, checked };
        });

  const checkedRows = evalPickerRows.filter((r) => r.checked && !r.disabled);
  const skippableRows = checkedRows.filter(
    (r) => r.eff.outcome === "none" || !r.eff.hasExactRecord,
  );

  const handleToggleTarget = (key: string, nextChecked: boolean) => {
    const base =
      selectedTargetKeys !== null ? [...selectedTargetKeys] : checkedRows.map((r) => r.target.key);
    const updated = nextChecked
      ? Array.from(new Set([...base, key]))
      : base.filter((k) => k !== key);
    setSelectedTargetKeys(updated);
  };

  const handleRunSelectedEvals = async () => {
    const first = checkedRows[0];
    if (!evalTabDef || !first || evalBusy) return;
    setEvalBusy(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const additionalTargets = checkedRows.slice(1).map((row) => ({
        driverKind: row.target.driverKind,
        providerModelId: row.target.providerModelId,
        canonicalModel: row.target.canonicalModel,
        options: row.target.options,
      }));
      const res = await postStartEvalRun({
        driverKind: first.target.driverKind,
        providerModelId: first.target.providerModelId,
        canonicalModel: first.target.canonicalModel,
        options: first.target.options,
        evalIds: [evalTabDef.evalId],
        ...(additionalTargets.length > 0 ? { additionalTargets } : {}),
      });
      if (res.status === "error") {
        setActionError(res.detail);
      } else if (res.status === "busy") {
        setActionNotice(gt`Eval already running for ${{ targetLabel: res.targetLabel }}.`);
      } else {
        setActionNotice(
          gt`Started ${{ name: evalTabDef.name }} for ${{ targetLabel: res.targetLabel }}.`,
        );
        setSelectedTargetKeys(null);
      }
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setEvalBusy(false);
  };

  const handleSkipUnevaluated = async () => {
    if (!evalTabDef || skippableRows.length === 0 || evalBusy) return;
    if (settings?.sync.lastSyncError) {
      setActionError(gt`Skip aborted: couldn’t reach shared ledger. Fix sync in Setup first.`);
      return;
    }
    setEvalBusy(true);
    setActionError(null);
    setActionNotice(null);
    try {
      let written = 0;
      let aborted = 0;
      for (const row of skippableRows) {
        const res = await postSkipEval({
          driverKind: row.target.driverKind,
          canonicalModel: row.target.canonicalModel,
          options: row.target.options,
          evalIds: [evalTabDef.evalId],
        });
        for (const item of res.results) {
          if (item.status === "written") written += 1;
          else if (item.status === "aborted") aborted += 1;
          else if (item.detail) setActionError(item.detail);
        }
      }
      setSelectedTargetKeys(null);
      setActionNotice(
        aborted > 0
          ? gt`Checked shared ledger · Skipped ${{ written }} (${{ aborted }} already evaluated elsewhere).`
          : gt`Checked shared ledger · Skipped ${{ written }} for ${{ name: evalTabDef.name }} v${{ version: evalTabDef.evalVersion }}.`,
      );
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setEvalBusy(false);
  };

  const handleSyncNow = async () => {
    setSyncBusy(true);
    setActionError(null);
    try {
      await postSyncNow();
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setSyncBusy(false);
  };

  const handleSaveRemote = async () => {
    const trimmed = effectiveRemoteUrl.trim();
    if (trimmed.length === 0) return;
    setSyncBusy(true);
    setActionError(null);
    try {
      await postUpdateConfig({ ledgerRemoteUrl: trimmed });
      await reload();
      setRemoteDirty(false);
      setActionNotice(gt`Saved ledger remote and synced.`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setSyncBusy(false);
  };

  const handleClearTrip = async (route: ModelRoutingSettingsRoute) => {
    setActionError(null);
    try {
      await postClearTrip({
        environmentId: route.environmentId,
        providerInstanceId: route.providerInstanceId,
        canonicalModel: route.canonicalModel,
        accountPoolId: route.accountPoolId,
      });
      setConfirmClearTripKey(null);
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSetProxyTrust = async (route: ModelRoutingSettingsRoute, trust: boolean) => {
    setActionError(null);
    try {
      await postRouteTrust({
        environmentId: route.environmentId,
        providerInstanceId: route.providerInstanceId,
        model: route.model,
        accountPoolId: route.accountPoolId,
        trust,
        attestedNoCrossFamilyFallback: trust,
        attestedNoSameFamilyDowngrade: trust,
        attestedOptionsPassthrough: trust,
      });
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMapUnmapped = async (args: {
    readonly idKey: string;
    readonly rawModelId: string;
    readonly driverKind: string;
    readonly providerModelId?: string;
  }) => {
    const chosen = mapSelections[args.idKey] ?? "__new__";
    let canonicalModel = chosen;
    let family = "anthropic";
    if (chosen === "__new__") {
      const custom = (newCanonicalNames[args.idKey] ?? "").trim();
      if (custom.length === 0) return;
      canonicalModel = custom;
      family = newCanonicalFamilies[args.idKey] ?? "anthropic";
    } else {
      const match = settings?.catalog.find((c) => c.canonicalModel === chosen);
      if (match) family = match.family;
    }
    setActionError(null);
    try {
      await postMapSnapshot({
        rawModelId: args.rawModelId,
        driverKind: args.driverKind,
        canonicalModel,
        family,
        ...(args.providerModelId !== undefined ? { providerModelId: args.providerModelId } : {}),
      });
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  // Group Eval History by evalSessionId (newest first)
  const sortedRunHistory: ReadonlyArray<ModelRoutingRunLogEntry> = settings
    ? [...settings.runs].sort((a, b) => b.completedAt.localeCompare(a.completedAt))
    : [];

  if (loading) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          <T>Loading Model Routing…</T>
        </p>
      </SettingsPageContainer>
    );
  }

  if (loadError || !settings) {
    return (
      <SettingsPageContainer>
        <div className="rounded-lg border border-border bg-card p-4 text-sm">
          <p className="font-medium text-destructive">
            {loadError ?? gt`Model Routing is unavailable on this server.`}
          </p>
          <Button size="xs" variant="outline" className="mt-3" onClick={() => void reload()}>
            <T>Retry</T>
          </Button>
        </div>
      </SettingsPageContainer>
    );
  }

  const attentionDot = setupNeedsAttention(settings);
  const trippedRoutes = settings.routes.filter((r) => r.health.tier === "tripped");
  const directRoutes = settings.routes.filter((r) => r.isDirect);
  const directReady =
    directRoutes.length === 0 || directRoutes.some((r) => r.attestation === "attested");
  const customProxyRoutes = settings.routes.filter((r) => !r.isDirect);
  const unmappedItems = [
    ...settings.discovery.uncatalogedSnapshots.map((s) => ({
      idKey: `snap:${s.rawModelId}`,
      rawModelId: s.rawModelId,
      driverKind: "claudeAgent",
      subtitle: gt`Uncataloged snapshot · requested as ${{ model: s.canonicalModel }}`,
    })),
    ...settings.discovery.uncatalogedModels.map((m) => ({
      idKey: `model:${m.driverKind}:${m.providerModelId}`,
      rawModelId: m.providerModelId,
      driverKind: m.driverKind,
      providerModelId: m.providerModelId,
      subtitle: gt`Uncataloged model on ${{ driver: m.driverKind }}`,
    })),
  ];
  const uniqueCanonicalModels = Array.from(
    new Map(settings.catalog.map((c) => [c.canonicalModel, c] as const)).values(),
  );

  return (
    <SettingsPageContainer>
      <div className="flex flex-col gap-4" data-testid="model-routing-settings">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">
              <T>Model Routing</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              <T>
                Define benchmarks, run evals against them, and let T3 route to the top healthy
                models
              </T>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {settings.activeRun.running ? (
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-full bg-primary/15 px-2.5 py-1 text-xs font-medium text-primary"
                onClick={() => setTab("evals")}
                data-testid="mr-running-chip"
              >
                <span className="size-1.5 rounded-full bg-primary" />
                <T>Eval running…</T>
              </button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              onClick={openNewBenchmarkForm}
              data-testid="mr-new-benchmark-btn"
            >
              + <T>New Benchmark</T>
            </Button>
            <Button
              size="xs"
              onClick={() => jumpToEval(activeEval?.evalId ?? "", null)}
              disabled={settings.evals.length === 0}
              data-testid="mr-run-eval-top-btn"
            >
              + <T>Run Eval</T>
            </Button>
          </div>
        </div>

        {/* Unconfigured callout */}
        {settings.setupStatus === "ledger_not_configured" ? (
          <div
            className="rounded-lg border border-border bg-card p-4"
            data-testid="mr-unconfigured-banner"
          >
            <h3 className="text-sm font-semibold">
              <T>Connect your Git eval ledger</T>
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>
                Model Routing shares benchmarks, rankings, bans, and run history across machines via
                a private Git repository.
              </T>
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input
                type="text"
                className="min-w-[280px] flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                placeholder="git@github.com:you/t3-eval-ledger.git"
                value={effectiveRemoteUrl}
                onChange={(e) => {
                  setRemoteUrlDraft(e.target.value);
                  setRemoteDirty(true);
                }}
                data-testid="mr-connect-remote-input"
              />
              <Button
                size="xs"
                disabled={syncBusy || remoteUrlDraft.trim().length === 0}
                onClick={() => void handleSaveRemote()}
                data-testid="mr-connect-remote-btn"
              >
                <T>Connect &amp; Sync</T>
              </Button>
            </div>
          </div>
        ) : null}

        {actionError ? (
          <div
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            data-testid="mr-action-error"
          >
            {actionError}
          </div>
        ) : null}
        {actionNotice ? (
          <div
            className="rounded-md border border-border bg-secondary/50 px-3 py-2 text-xs text-foreground"
            data-testid="mr-action-notice"
          >
            {actionNotice}
          </div>
        ) : null}

        {/* 4-Tab Bar */}
        <div
          className="flex gap-1 border-b border-border"
          role="tablist"
          aria-label={gt`Model Routing sections`}
        >
          {(
            [
              ["rankings", gt`Rankings`],
              ["benchmarks", gt`Benchmarks`],
              ["evals", gt`Evals`],
              ["setup", gt`Setup`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              data-testid={`mr-tab-${id}`}
              className={cn(
                "relative -mb-px inline-flex items-center gap-1.5 border-b-2 px-3.5 py-2 text-xs font-medium transition-colors",
                tab === id
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={() => {
                setTab(id);
                setBanCandidate(null);
              }}
            >
              <span>{label}</span>
              {id === "setup" && attentionDot ? (
                <span
                  className="size-1.5 rounded-full bg-warning"
                  data-testid="mr-setup-attention-dot"
                />
              ) : null}
            </button>
          ))}
        </div>

        {/* TAB 1: RANKINGS */}
        {tab === "rankings" ? (
          <div className="flex flex-col gap-3.5" data-testid="mr-panel-rankings">
            {activeEval ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      className="inline-flex flex-wrap gap-0.5 rounded-lg border border-border bg-secondary p-0.5"
                      role="radiogroup"
                      aria-label={gt`Select benchmark`}
                    >
                      {settings.evals.map((bm) => (
                        <button
                          key={bm.evalId}
                          type="button"
                          role="radio"
                          aria-checked={bm.evalId === activeEval.evalId}
                          data-testid={`mr-rank-pill-${bm.evalId}`}
                          className={cn(
                            "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                            bm.evalId === activeEval.evalId
                              ? "bg-card text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => {
                            setActiveEvalId(bm.evalId);
                            setActiveVersion(bm.evalVersion);
                            setBanCandidate(null);
                          }}
                        >
                          {bm.name} v{bm.evalVersion}
                        </button>
                      ))}
                    </div>
                    <select
                      className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                      aria-label={gt`Benchmark version`}
                      value={displayedVersion}
                      onChange={(e) => {
                        setActiveVersion(Number.parseInt(e.target.value, 10));
                        setBanCandidate(null);
                      }}
                      data-testid="mr-rank-version-select"
                    >
                      {availableVersions.map((v) => (
                        <option key={v} value={v}>
                          {v === activeEval.evalVersion
                            ? gt`v${{ version: v }} (active)`
                            : gt`v${{ version: v }} (archive)`}
                        </option>
                      ))}
                    </select>
                  </div>
                  <span className="text-xs text-muted-foreground" data-testid="mr-rank-summary">
                    {isArchivedView
                      ? gt`Archived v${{ version: displayedVersion }} · Pass bar: ${{ passBar: activeEval.passBar.toFixed(2) }} · Read-only archive`
                      : (() => {
                          const qualifiedCount = targets.filter((t) => {
                            if (findTargetBan(settings.bans, t.canonicalModel, t.driverKind)) {
                              return false;
                            }
                            const hp =
                              settings.harnessProfiles[t.driverKind] ?? `${t.driverKind}:v1`;
                            return (
                              effectiveTargetStatus({
                                evalDef: activeEval,
                                evalVersion: displayedVersion,
                                currentDigest: settings.evalDigests[activeEval.evalId],
                                activeHarnessProfile: hp,
                                target: t,
                                records: settings.records,
                                runs: settings.runs,
                              }).outcome === "pass"
                            );
                          }).length;
                          return settings.sync.policyStale
                            ? gt`Pass bar: ${{ passBar: activeEval.passBar.toFixed(2) }} · ${{ count: qualifiedCount }} qualified · Ledger stale`
                            : gt`Pass bar: ${{ passBar: activeEval.passBar.toFixed(2) }} · ${{ count: qualifiedCount }} qualified`;
                        })()}
                  </span>
                </div>

                <ScoreTrendChart
                  evalDef={activeEval}
                  evalVersion={displayedVersion}
                  settings={settings}
                  targets={targets}
                />

                {/* Leaderboard */}
                <div
                  className="overflow-hidden rounded-lg border border-border bg-card"
                  data-testid="mr-leaderboard"
                >
                  {targets.length === 0 ? (
                    <div className="p-4 text-xs text-muted-foreground">
                      <T>
                        No evaluated or discovered models yet. Open Evals to run your first
                        benchmark.
                      </T>
                    </div>
                  ) : (
                    (() => {
                      const rows = targets
                        .map((t) => {
                          const hp = settings.harnessProfiles[t.driverKind] ?? `${t.driverKind}:v1`;
                          const eff = effectiveTargetStatus({
                            evalDef: activeEval,
                            evalVersion: displayedVersion,
                            currentDigest: settings.evalDigests[activeEval.evalId],
                            activeHarnessProfile: hp,
                            target: t,
                            records: settings.records,
                            runs: settings.runs,
                          });
                          const ban = findTargetBan(settings.bans, t.canonicalModel, t.driverKind);
                          const block = routeBlockReasonForTarget({
                            target: t,
                            evalDef: activeEval,
                            bans: settings.bans,
                            routes: settings.routes,
                          });
                          const matchingRoute = settings.routes.find(
                            (r) =>
                              r.driverKind === t.driverKind &&
                              r.canonicalModel === t.canonicalModel,
                          );
                          return { t, eff, ban, block, matchingRoute };
                        })
                        .sort((a, b) => {
                          const rankOrder = (x: typeof a) =>
                            x.ban
                              ? 0
                              : x.eff.outcome === "pass"
                                ? 5
                                : x.eff.outcome === "stale"
                                  ? 4
                                  : x.eff.outcome === "didnt_pass" || x.eff.outcome === "fail"
                                    ? 3
                                    : x.eff.outcome === "rejected"
                                      ? 2
                                      : 1;
                          const tierDiff = rankOrder(b) - rankOrder(a);
                          if (tierDiff !== 0) return tierDiff;
                          const aScore = a.eff.score ?? 0;
                          const bScore = b.eff.score ?? 0;
                          if (
                            Math.abs(aScore - bScore) <= 0.02 &&
                            a.eff.meanCostUsd !== undefined &&
                            b.eff.meanCostUsd !== undefined &&
                            Math.abs(a.eff.meanCostUsd - b.eff.meanCostUsd) > 1e-12
                          ) {
                            return a.eff.meanCostUsd - b.eff.meanCostUsd;
                          }
                          return bScore - aScore;
                        });

                      const rankByKey = new Map<string, number>();
                      let nextRank = 1;
                      for (const row of rows) {
                        if (row.eff.outcome === "pass" && !row.ban && !isArchivedView) {
                          rankByKey.set(row.t.key, nextRank);
                          nextRank += 1;
                        }
                      }
                      return rows.map(({ t, eff, ban, block, matchingRoute }) => {
                        const rank = rankByKey.get(t.key);
                        const rankLabel = rank !== undefined ? `#${rank}` : "-";
                        const barPct = eff.score !== null ? Math.round(eff.score * 100) : 0;
                        const health = matchingRoute?.health;
                        const healthLabel =
                          health?.tier === "healthy" || health?.tier === "degraded"
                            ? `${Math.round(health.headroomPercent ?? 0)}%${health.tier === "degraded" ? " (low)" : ""}`
                            : health?.tier === "exhausted"
                              ? "Exhausted"
                              : "Unknown";
                        const healthDot =
                          health?.tier === "healthy"
                            ? "bg-success"
                            : health?.tier === "degraded"
                              ? "bg-warning"
                              : health?.tier === "exhausted"
                                ? "bg-destructive"
                                : "bg-muted-foreground";

                        return (
                          <div
                            key={t.key}
                            data-testid={`mr-lb-row-${t.canonicalModel}`}
                            className={cn(
                              "grid grid-cols-[32px_minmax(0,1fr)_170px_135px_auto] items-center gap-3 border-b border-border px-3.5 py-2.5 last:border-b-0",
                              (ban ||
                                eff.outcome === "fail" ||
                                eff.outcome === "didnt_pass" ||
                                eff.outcome === "skipped") &&
                                "opacity-65",
                            )}
                          >
                            <div className="font-mono text-xs font-semibold text-muted-foreground">
                              {rankLabel}
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                                <span className="truncate">{t.canonicalModel}</span>
                                <span
                                  className={cn(
                                    "rounded-full px-1.5 py-0.5 text-3xs font-medium",
                                    familyBadgeClass(t.family),
                                  )}
                                >
                                  {t.family}
                                </span>
                                {eff.meanCostUsd !== undefined ? (
                                  <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                                    {`$${eff.meanCostUsd < 0.01 ? eff.meanCostUsd.toFixed(4) : eff.meanCostUsd.toFixed(3)}`}
                                  </span>
                                ) : null}
                                {ban ? (
                                  <span className="rounded-full bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
                                    {ban.driverKind
                                      ? gt`Banned · ${{ driver: ban.driverKind }}`
                                      : gt`Banned`}
                                  </span>
                                ) : null}
                                {eff.score !== null && eff.lastRejectedNote ? (
                                  <span className="rounded-full bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
                                    <T>Last attempt rejected</T>
                                  </span>
                                ) : null}
                                {eff.outcome === "fail" ? (
                                  <span className="rounded-full bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
                                    <T>Below bar</T>
                                  </span>
                                ) : null}
                                {eff.outcome === "didnt_pass" ? (
                                  <span className="rounded-full bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
                                    <T>Didn’t pass</T>
                                  </span>
                                ) : null}
                                {eff.outcome === "stale" ? (
                                  <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning">
                                    <T>Needs re-eval</T>
                                  </span>
                                ) : null}
                              </div>
                              <div className="truncate text-2xs text-muted-foreground">
                                {t.driverKind} · {formatOptionsLabel(t.options)}
                                {ban ? ` · ${gt`Banned: "${{ reason: ban.reason }}"`}` : ""}
                              </div>
                            </div>

                            <div>
                              {eff.score !== null ? (
                                <div className="flex items-center gap-2">
                                  <div className="relative h-1.5 flex-1 rounded-full bg-secondary">
                                    <div
                                      className={cn(
                                        "h-full rounded-full",
                                        eff.outcome === "fail" || eff.outcome === "didnt_pass"
                                          ? "bg-destructive"
                                          : eff.outcome === "stale"
                                            ? "bg-warning"
                                            : "bg-success",
                                      )}
                                      style={{ width: `${barPct}%` }}
                                    />
                                    <div
                                      className="absolute -top-0.5 -bottom-0.5 w-0.5 bg-muted-foreground/70"
                                      style={{ left: `${Math.round(activeEval.passBar * 100)}%` }}
                                    />
                                  </div>
                                  <span
                                    className={cn(
                                      "min-w-[32px] text-right font-mono text-xs font-semibold",
                                      eff.outcome === "fail" || eff.outcome === "didnt_pass"
                                        ? "text-destructive"
                                        : "text-foreground",
                                    )}
                                  >
                                    {eff.score.toFixed(2)}
                                  </span>
                                </div>
                              ) : eff.outcome === "rejected" ? (
                                <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-2xs font-medium text-destructive">
                                  <T>Last attempt rejected</T>
                                </span>
                              ) : eff.outcome === "skipped" ? (
                                <span className="rounded-full bg-secondary px-2 py-0.5 text-2xs text-muted-foreground">
                                  <T>Skipped</T>
                                </span>
                              ) : (
                                <span className="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning">
                                  <T>Needs eval</T>
                                </span>
                              )}
                            </div>

                            <div className="flex items-center justify-end gap-1.5 text-2xs text-muted-foreground">
                              {block && block.fixInSetup ? (
                                <>
                                  <span className="size-1.5 rounded-full bg-destructive" />
                                  <button
                                    type="button"
                                    className="text-destructive underline underline-offset-2"
                                    onClick={openSetupRoutes}
                                  >
                                    {block.shortLink}
                                  </button>
                                </>
                              ) : (
                                <>
                                  <span className={cn("size-1.5 rounded-full", healthDot)} />
                                  <span>{healthLabel}</span>
                                </>
                              )}
                            </div>

                            <div className="flex items-center justify-end gap-1">
                              {!isArchivedView && !block ? (
                                eff.outcome === "none" ||
                                eff.outcome === "stale" ||
                                eff.outcome === "rejected" ||
                                (eff.outcome !== "skipped" && eff.lastRejectedNote !== null) ? (
                                  <Button
                                    size="xs"
                                    onClick={() => jumpToEval(activeEval.evalId, [t.key])}
                                  >
                                    {eff.outcome === "stale" || eff.lastRejectedNote !== null
                                      ? gt`Re-run`
                                      : gt`Run eval`}
                                  </Button>
                                ) : eff.outcome === "fail" ||
                                  eff.outcome === "didnt_pass" ||
                                  eff.outcome === "skipped" ? (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => jumpToEval(activeEval.evalId, [t.key])}
                                  >
                                    {eff.outcome === "skipped" ? gt`Run eval` : gt`Re-run`}
                                  </Button>
                                ) : null
                              ) : null}
                              {!isArchivedView ? (
                                ban ? (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() =>
                                      void handleUnban(t.canonicalModel, ban.driverKind)
                                    }
                                    data-testid={`mr-unban-${t.canonicalModel}`}
                                  >
                                    {ban.driverKind
                                      ? gt`Unban (${{ driver: ban.driverKind }})`
                                      : gt`Unban`}
                                  </Button>
                                ) : (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => {
                                      setBanCandidate({
                                        canonicalModel: t.canonicalModel,
                                        driverKind: t.driverKind,
                                      });
                                      setBanScope("all");
                                      setBanReason("");
                                    }}
                                    data-testid={`mr-ban-${t.canonicalModel}`}
                                  >
                                    <T>Ban</T>
                                  </Button>
                                )
                              ) : null}
                            </div>
                          </div>
                        );
                      });
                    })()
                  )}
                </div>

                {/* Inline Driver-Scoped Ban Confirmation Popover */}
                {banCandidate && !isArchivedView ? (
                  <div
                    className="rounded-lg border border-destructive/40 bg-card p-3.5"
                    data-testid="mr-ban-popover"
                  >
                    <h4 className="text-xs font-semibold">
                      {banScope === "driver"
                        ? gt`Ban ${{ model: banCandidate.canonicalModel }} on ${{ driver: banCandidate.driverKind }} only`
                        : gt`Ban ${{ model: banCandidate.canonicalModel }} from all routing`}
                    </h4>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {banScope === "driver"
                        ? gt`Bans ${{ model: banCandidate.canonicalModel }} on ${{ driver: banCandidate.driverKind }} across all benchmarks and options, and blocks evals on that driver.`
                        : gt`Bans ${{ model: banCandidate.canonicalModel }} across all drivers, benchmarks, and option profiles on every machine, and blocks evals until unbanned.`}
                      {settings.sync.lastSyncError
                        ? ` ${gt`Applies here now; other machines get it once sync is fixed.`}`
                        : ""}
                    </p>
                    <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                        <span>
                          <T>Reason (required)</T>
                        </span>
                        <input
                          type="text"
                          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                          placeholder={gt`e.g. Hallucinates edits on TypeScript generics`}
                          value={banReason}
                          onChange={(e) => setBanReason(e.target.value)}
                          data-testid="mr-ban-reason-input"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                        <span>
                          <T>Scope</T>
                        </span>
                        <select
                          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                          value={banScope}
                          onChange={(e) =>
                            setBanScope(e.target.value === "driver" ? "driver" : "all")
                          }
                          data-testid="mr-ban-scope-select"
                        >
                          <option value="all">{gt`All drivers (global)`}</option>
                          <option value="driver">
                            {gt`This driver only (${{ driver: banCandidate.driverKind }})`}
                          </option>
                        </select>
                      </label>
                    </div>
                    <div className="mt-3 flex justify-end gap-2">
                      <Button size="xs" variant="ghost" onClick={() => setBanCandidate(null)}>
                        <T>Cancel</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="destructive"
                        disabled={banReason.trim().length === 0}
                        onClick={() => void handleConfirmBan()}
                        data-testid="mr-confirm-ban-btn"
                      >
                        <T>Confirm Ban</T>
                      </Button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">
                <T>No benchmarks configured yet. Click + New Benchmark to create one.</T>
              </div>
            )}
          </div>
        ) : null}

        {/* TAB 2: BENCHMARKS */}
        {tab === "benchmarks" ? (
          <div className="flex flex-col gap-3.5" data-testid="mr-panel-benchmarks">
            {bmFormOpen ? (
              <div
                className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
                data-testid="mr-benchmark-form"
              >
                <div className="flex items-center justify-between">
                  <strong className="text-sm">
                    {editingDef
                      ? gt`Edit ${{ name: editingDef.name }} (v${{ version: editingDef.evalVersion }})`
                      : gt`Create Benchmark`}
                  </strong>
                  <Button size="xs" variant="ghost" onClick={() => setBmFormOpen(false)}>
                    <T>Cancel</T>
                  </Button>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Name</T>
                    </span>
                    <input
                      type="text"
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                      placeholder={gt`e.g. Repo Edit`}
                      value={bmName}
                      onChange={(e) => setBmName(e.target.value)}
                      data-testid="mr-bm-name-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Harness Access</T>
                    </span>
                    <select
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                      value={bmAccess}
                      onChange={(e) =>
                        setBmAccess(e.target.value === "read_only" ? "read_only" : "worktree_write")
                      }
                      data-testid="mr-bm-access-select"
                    >
                      <option value="worktree_write">{gt`Read + Write`}</option>
                      <option value="read_only">{gt`Read-only`}</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Runner Command (inside synced ledger)</T>
                    </span>
                    <input
                      type="text"
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                      placeholder={gt`node evals/repo-edit/run.mjs`}
                      value={bmCmd}
                      onChange={(e) => setBmCmd(e.target.value)}
                      data-testid="mr-bm-cmd-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Declared Inputs (ledger-relative paths, comma-separated)</T>
                    </span>
                    <input
                      type="text"
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                      placeholder="evals/repo-edit/run.mjs, evals/repo-edit/cases.json"
                      value={bmInputs}
                      onChange={(e) => setBmInputs(e.target.value)}
                      data-testid="mr-bm-inputs-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Pass Bar (0.00 – 1.00)</T>
                    </span>
                    <input
                      type="number"
                      min="0"
                      max="1"
                      step="0.01"
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                      value={bmPassBar}
                      onChange={(e) => setBmPassBar(e.target.value)}
                      data-testid="mr-bm-passbar-input"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Max Concurrent Runs</T>
                    </span>
                    <input
                      type="number"
                      min="1"
                      max="16"
                      step="1"
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                      value={bmMaxConcurrent}
                      onChange={(e) => setBmMaxConcurrent(e.target.value)}
                      data-testid="mr-bm-max-concurrent-input"
                    />
                  </label>
                  <label className="flex items-center gap-2 pt-4 text-xs">
                    <input
                      type="checkbox"
                      checked={bmStructuredJson}
                      onChange={(e) => setBmStructuredJson(e.target.checked)}
                      data-testid="mr-bm-json-checkbox"
                    />
                    <span>
                      <T>Require structured JSON output</T>
                    </span>
                  </label>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-xs text-muted-foreground" data-testid="mr-bm-form-hint">
                    {!passBarValid
                      ? gt`Pass bar must be between 0.00 and 1.00.`
                      : parsedCmd.length === 0
                        ? gt`Enter an explicit runner command inside the synced ledger folder.`
                        : parsedInputs.length === 0
                          ? gt`Enter at least one ledger-relative input path.`
                          : editingDef && willBump
                            ? gt`Creates v${{ nextVersion: editingDef.evalVersion + 1 }}. v${{ currentVersion: editingDef.evalVersion }} scores stay archived; routing pauses until models pass v${{ nextVersion: editingDef.evalVersion + 1 }}.`
                            : editingDef
                              ? gt`No scoring-contract changes yet.`
                              : gt`Keep runner & test files inside the synced ledger folder so all machines run the same benchmark.`}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      size="xs"
                      disabled={!canSaveBenchmark}
                      onClick={() => void handleSaveBenchmark(false)}
                      data-testid="mr-bm-save-btn"
                    >
                      {editingDef && willBump
                        ? gt`Save as v${{ version: editingDef.evalVersion + 1 }}`
                        : editingDef
                          ? gt`Save Benchmark`
                          : gt`Create Benchmark`}
                    </Button>
                    {editingDef && willBump ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canSaveBenchmark}
                        onClick={() => void handleSaveBenchmark(true)}
                      >
                        {gt`Save as v${{ version: editingDef.evalVersion + 1 }} & run evals`}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="mr-benchmark-grid">
              {settings.evals.map((bm) => {
                const currentDigest = settings.evalDigests[bm.evalId];
                const qualifiedCount = targets.filter((t) => {
                  if (findTargetBan(settings.bans, t.canonicalModel, t.driverKind)) return false;
                  const hp = settings.harnessProfiles[t.driverKind] ?? `${t.driverKind}:v1`;
                  return (
                    effectiveTargetStatus({
                      evalDef: bm,
                      evalVersion: bm.evalVersion,
                      currentDigest,
                      activeHarnessProfile: hp,
                      target: t,
                      records: settings.records,
                      runs: settings.runs,
                    }).outcome === "pass"
                  );
                }).length;
                const staleCount = targets.filter((t) => {
                  if (findTargetBan(settings.bans, t.canonicalModel, t.driverKind)) return false;
                  const hp = settings.harnessProfiles[t.driverKind] ?? `${t.driverKind}:v1`;
                  return (
                    effectiveTargetStatus({
                      evalDef: bm,
                      evalVersion: bm.evalVersion,
                      currentDigest,
                      activeHarnessProfile: hp,
                      target: t,
                      records: settings.records,
                      runs: settings.runs,
                    }).outcome === "stale"
                  );
                }).length;
                return (
                  <div
                    key={bm.evalId}
                    className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5"
                    data-testid={`mr-bm-card-${bm.evalId}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <strong className="text-sm">{bm.name}</strong>
                      <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                        v{bm.evalVersion}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 text-2xs">
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
                        {bm.harnessAccess === "read_only" ? gt`Read-only` : gt`Read + Write`}
                      </span>
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
                        {gt`Pass ≥ ${{ passBar: bm.passBar.toFixed(2) }}`}
                      </span>
                      {bm.requiresStructuredOutput ? (
                        <span className="rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
                          <T>Structured JSON</T>
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate rounded-md bg-secondary/60 px-2 py-1 font-mono text-2xs text-muted-foreground">
                      {bm.command.join(" ")}
                    </div>
                    <div className="mt-auto flex items-center justify-between border-t border-border pt-2.5">
                      <span
                        className={cn(
                          "text-xs",
                          qualifiedCount === 0 ? "text-warning" : "text-muted-foreground",
                        )}
                      >
                        {qualifiedCount === 0
                          ? gt`0 qualified · routing paused`
                          : staleCount > 0
                            ? gt`${{ qualified: qualifiedCount }} qualified · ${{ stale: staleCount }} stale`
                            : gt`${{ qualified: qualifiedCount }} qualified`}
                      </span>
                      <div className="flex gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => openEditBenchmarkForm(bm)}
                          data-testid={`mr-bm-edit-${bm.evalId}`}
                        >
                          <T>Edit</T>
                        </Button>
                        <Button size="xs" onClick={() => jumpToEval(bm.evalId, null)}>
                          <T>Run Eval</T>
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* TAB 3: EVALS */}
        {tab === "evals" ? (
          <div className="flex flex-col gap-3.5" data-testid="mr-panel-evals">
            <div className="rounded-lg border border-border bg-card p-4">
              <div className="mb-3">
                <h3 className="text-sm font-semibold">
                  <T>New Eval Run</T>
                </h3>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Pick a benchmark and models to evaluate; results sync to Rankings across
                    machines
                  </T>
                </p>
              </div>

              {evalTabDef ? (
                <>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-[210px_minmax(0,1fr)]">
                    <div className="flex flex-col gap-2.5">
                      <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                        <span>
                          <T>1. Benchmark</T>
                        </span>
                        <select
                          className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                          value={evalTabDef.evalId}
                          onChange={(e) => {
                            setEvalSelectedId(e.target.value);
                            setSelectedTargetKeys(null);
                          }}
                          data-testid="mr-eval-bm-select"
                        >
                          {settings.evals.map((bm) => (
                            <option key={bm.evalId} value={bm.evalId}>
                              {bm.name} v{bm.evalVersion}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="flex flex-col gap-1 rounded-md border border-border bg-secondary/50 p-2.5 text-2xs text-muted-foreground">
                        <div>
                          <strong className="text-foreground">
                            {evalTabDef.harnessAccess === "read_only"
                              ? gt`Read-only`
                              : gt`Read + Write`}
                          </strong>{" "}
                          · <T>Pass ≥</T> <code>{evalTabDef.passBar.toFixed(2)}</code>
                        </div>
                        <div>
                          {evalTabDef.inputs.length} input
                          {evalTabDef.inputs.length === 1 ? "" : "s"} ·{" "}
                          {evalTabDef.requiresStructuredOutput ? gt`Structured JSON` : gt`Freeform`}
                        </div>
                        <div className="truncate font-mono text-3xs">
                          {evalTabDef.command.join(" ")}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col gap-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">
                          <T>2. Models &amp; options</T>
                        </span>
                        <div className="flex gap-1">
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              setSelectedTargetKeys(
                                evalPickerRows
                                  .filter(
                                    (r) =>
                                      !r.disabled &&
                                      (r.eff.outcome === "none" ||
                                        r.eff.outcome === "stale" ||
                                        r.eff.outcome === "rejected" ||
                                        (r.eff.outcome !== "skipped" &&
                                          r.eff.lastRejectedNote !== null)),
                                  )
                                  .map((r) => r.target.key),
                              )
                            }
                          >
                            <T>Needing eval</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              setSelectedTargetKeys(
                                evalPickerRows.filter((r) => !r.disabled).map((r) => r.target.key),
                              )
                            }
                          >
                            <T>All runnable</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setSelectedTargetKeys([])}
                          >
                            <T>Clear</T>
                          </Button>
                        </div>
                      </div>

                      <div className="flex flex-col gap-1.5" data-testid="mr-eval-picker">
                        {evalPickerRows.map(({ target, eff, block, disabled, checked }) => (
                          <label
                            key={target.key}
                            className={cn(
                              "flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs",
                              disabled ? "cursor-default" : "cursor-pointer hover:bg-secondary/50",
                            )}
                          >
                            <span
                              className={cn(
                                "flex min-w-0 items-center gap-2",
                                disabled && "opacity-55",
                              )}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabled}
                                onChange={(e) => handleToggleTarget(target.key, e.target.checked)}
                              />
                              <span className="truncate">
                                <strong>{target.canonicalModel}</strong>{" "}
                                <span className="text-muted-foreground">
                                  · {target.driverKind} · {formatOptionsLabel(target.options)}
                                </span>
                              </span>
                              <span
                                className={cn(
                                  "rounded-full px-1.5 py-0.5 text-3xs font-medium",
                                  familyBadgeClass(target.family),
                                )}
                              >
                                {target.family}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {disabled && block ? (
                                block.fixInSetup ? (
                                  <button
                                    type="button"
                                    className="text-2xs text-destructive underline underline-offset-2"
                                    onClick={openSetupRoutes}
                                  >
                                    {block.shortLink}
                                  </button>
                                ) : (
                                  <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-3xs font-medium text-destructive">
                                    {block.reason}
                                  </span>
                                )
                              ) : eff.outcome === "pass" ? (
                                <span className="rounded-full bg-success/15 px-2 py-0.5 text-3xs font-medium text-success">
                                  {gt`Pass · ${{ score: eff.score?.toFixed(2) ?? "" }}`}
                                </span>
                              ) : eff.outcome === "stale" ? (
                                <span className="rounded-full bg-warning/15 px-2 py-0.5 text-3xs font-medium text-warning">
                                  <T>Needs re-eval</T>
                                </span>
                              ) : eff.outcome === "rejected" ? (
                                <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-3xs font-medium text-destructive">
                                  <T>Last attempt rejected</T>
                                </span>
                              ) : eff.outcome === "skipped" ? (
                                <span className="rounded-full bg-secondary px-2 py-0.5 text-3xs text-muted-foreground">
                                  <T>Skipped</T>
                                </span>
                              ) : eff.outcome === "didnt_pass" ? (
                                <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-3xs font-medium text-destructive">
                                  {gt`Didn’t pass · ${{ score: eff.score?.toFixed(2) ?? "" }}`}
                                </span>
                              ) : eff.outcome === "fail" ? (
                                <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-3xs font-medium text-destructive">
                                  {gt`Below bar · ${{ score: eff.score?.toFixed(2) ?? "" }}`}
                                </span>
                              ) : (
                                <span className="rounded-full bg-warning/15 px-2 py-0.5 text-3xs font-medium text-warning">
                                  <T>Unevaluated</T>
                                </span>
                              )}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                    <span className="text-xs text-muted-foreground" data-testid="mr-eval-summary">
                      {checkedRows.length > 0
                        ? settings.sync.lastSyncError
                          ? checkedRows.length === 1
                            ? gt`1 runnable target selected · saved locally; shares once sync is fixed`
                            : gt`${{ count: checkedRows.length }} runnable targets selected · saved locally; shares once sync is fixed`
                          : checkedRows.length === 1
                            ? gt`1 runnable target selected · results update Rankings across machines`
                            : gt`${{ count: checkedRows.length }} runnable targets selected · results update Rankings across machines`
                        : gt`Select at least one runnable model to evaluate`}
                    </span>
                    <div className="flex gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={
                          skippableRows.length === 0 || evalBusy || settings.activeRun.running
                        }
                        onClick={() => void handleSkipUnevaluated()}
                        data-testid="mr-eval-skip-btn"
                      >
                        {skippableRows.length > 0
                          ? gt`Skip ${{ count: skippableRows.length }} unevaluated (don't ask again)`
                          : gt`Skip unevaluated`}
                      </Button>
                      <Button
                        size="xs"
                        disabled={
                          checkedRows.length === 0 || evalBusy || settings.activeRun.running
                        }
                        onClick={() => void handleRunSelectedEvals()}
                        data-testid="mr-eval-run-btn"
                      >
                        {gt`Run Eval (${{ count: checkedRows.length }})`}
                      </Button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Create a benchmark first before running evals.</T>
                </p>
              )}
            </div>

            {/* Active live run bar */}
            {settings.activeRun.running ? (
              <div
                className="rounded-lg border border-primary/40 bg-card p-3 text-xs"
                aria-live="polite"
                data-testid="mr-live-run-bar"
              >
                <div className="font-medium">
                  {gt`Running eval for ${{ target: settings.activeRun.targetLabel ?? gt`selected model` }}…`}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {settings.activeRun.steps.map((step) => (
                    <span
                      key={step.evalId}
                      className="rounded-full bg-secondary px-2 py-0.5 text-2xs"
                    >
                      {step.evalId}: {step.status}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Eval History */}
            <div
              className="rounded-lg border border-border bg-card p-4"
              data-testid="mr-eval-history"
            >
              <h3 className="text-sm font-semibold">
                <T>Eval History</T>
              </h3>
              <p className="mb-3 text-xs text-muted-foreground">
                <T>
                  Ordered by completion time · shows passing, below-bar, didn&apos;t-pass, and
                  rejected runs
                </T>
              </p>
              {sortedRunHistory.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No eval runs recorded in runs/ yet.</T>
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {sortedRunHistory.map((run) => {
                    const bm = settings.evals.find((e) => e.evalId === run.evalId);
                    const currentDigest = settings.evalDigests[run.evalId];
                    const digestOutdated =
                      currentDigest !== undefined &&
                      currentDigest.length > 0 &&
                      run.evalDigest !== currentDigest;
                    const bar = bm?.passBar ?? 0.85;
                    const statusBadge = run.rejected
                      ? {
                          cls: "bg-destructive/15 text-destructive",
                          text: gt`Rejected (${{ reason: run.note ?? gt`gate failed` }})`,
                        }
                      : run.passed && (run.score ?? 0) >= bar
                        ? {
                            cls: "bg-success/15 text-success",
                            text: gt`Passed · ${{ score: (run.score ?? 0).toFixed(2) }}`,
                          }
                        : (run.score ?? 0) >= bar
                          ? {
                              cls: "bg-destructive/15 text-destructive",
                              text: gt`Didn’t pass · ${{ score: (run.score ?? 0).toFixed(2) }}`,
                            }
                          : {
                              cls: "bg-destructive/15 text-destructive",
                              text: gt`Below bar · ${{ score: (run.score ?? 0).toFixed(2) }}`,
                            };
                    return (
                      <details
                        key={run.evalSessionId}
                        className="rounded-md border border-border px-3 py-2 text-xs"
                      >
                        <summary className="flex cursor-pointer items-center justify-between gap-2">
                          <div>
                            <strong>
                              {bm?.name ?? run.evalId} v{run.evalVersion}
                            </strong>
                            <span className="ml-2 text-muted-foreground">
                              {formatShortTimestamp(run.completedAt)} · {run.host} ·{" "}
                              {run.sampleCount} cases
                              {digestOutdated ? ` · ${gt`(files since changed)`}` : ""}
                            </span>
                          </div>
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-3xs font-medium",
                              statusBadge.cls,
                            )}
                          >
                            {statusBadge.text}
                          </span>
                        </summary>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                          <span className="text-muted-foreground">
                            {run.canonicalModel} · {run.driverKind} ·{" "}
                            {formatOptionsLabel(run.options)}
                          </span>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              jumpToEval(run.evalId, [
                                `${run.driverKind}|${run.canonicalModel}|${run.optionsHash}`,
                              ])
                            }
                          >
                            <T>Re-run this model</T>
                          </Button>
                        </div>
                      </details>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : null}

        {/* TAB 4: SETUP */}
        {tab === "setup" ? (
          <div className="flex flex-col gap-3" data-testid="mr-panel-setup">
            {/* Group 1: Unmapped Models & Snapshots */}
            <details
              className="rounded-lg border border-border bg-card p-3.5"
              open={unmappedItems.length > 0}
              data-testid="mr-setup-unmapped"
            >
              <summary className="flex cursor-pointer items-center justify-between text-xs font-semibold">
                <span>
                  <T>Unmapped Models &amp; Snapshots</T>
                </span>
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-3xs font-medium",
                    unmappedItems.length > 0
                      ? "bg-warning/15 text-warning"
                      : "bg-success/15 text-success",
                  )}
                >
                  {unmappedItems.length} item{unmappedItems.length === 1 ? "" : "s"}
                </span>
              </summary>
              <div className="mt-3 flex flex-col gap-2.5 border-t border-border pt-3 text-xs">
                {unmappedItems.length === 0 ? (
                  <p className="text-muted-foreground">
                    <T>All discovered models and snapshots are mapped in the catalog.</T>
                  </p>
                ) : (
                  unmappedItems.map((item) => {
                    const chosen =
                      mapSelections[item.idKey] ??
                      uniqueCanonicalModels[0]?.canonicalModel ??
                      "__new__";
                    const isNew = chosen === "__new__";
                    const customName = newCanonicalNames[item.idKey] ?? "";
                    return (
                      <div key={item.idKey} className="flex flex-col gap-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <code className="text-xs">{item.rawModelId}</code>
                            <div className="text-2xs text-muted-foreground">{item.subtitle}</div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <select
                              className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                              value={chosen}
                              onChange={(e) =>
                                setMapSelections((prev) => ({
                                  ...prev,
                                  [item.idKey]: e.target.value,
                                }))
                              }
                            >
                              {uniqueCanonicalModels.map((c) => (
                                <option key={c.canonicalModel} value={c.canonicalModel}>
                                  {c.canonicalModel} ({c.family})
                                </option>
                              ))}
                              <option value="__new__">{gt`+ New canonical model…`}</option>
                            </select>
                            <Button
                              size="xs"
                              disabled={isNew && customName.trim().length === 0}
                              onClick={() => void handleMapUnmapped(item)}
                            >
                              <T>Map</T>
                            </Button>
                          </div>
                        </div>
                        {isNew ? (
                          <div className="grid grid-cols-1 gap-2 border-t border-border pt-2 sm:grid-cols-2">
                            <input
                              type="text"
                              className="rounded-md border border-border bg-background px-2 py-1 font-mono text-xs"
                              placeholder={gt`Canonical model name (required)`}
                              value={customName}
                              onChange={(e) =>
                                setNewCanonicalNames((prev) => ({
                                  ...prev,
                                  [item.idKey]: e.target.value,
                                }))
                              }
                            />
                            <select
                              className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                              value={newCanonicalFamilies[item.idKey] ?? "anthropic"}
                              onChange={(e) =>
                                setNewCanonicalFamilies((prev) => ({
                                  ...prev,
                                  [item.idKey]: e.target.value,
                                }))
                              }
                            >
                              <option value="anthropic">anthropic</option>
                              <option value="openai">openai</option>
                              <option value="google">google</option>
                              <option value="xai">xai</option>
                            </select>
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </details>

            {/* Group 2: Routes & Proxy Trust */}
            <details
              className="rounded-lg border border-border bg-card p-3.5"
              open={setupRoutesOpen || trippedRoutes.length > 0}
              onToggle={(e) => setSetupRoutesOpen(e.currentTarget.open)}
              data-testid="mr-setup-routes"
            >
              <summary className="flex cursor-pointer items-center justify-between text-xs font-semibold">
                <span>
                  <T>Routes &amp; Proxy Trust (This machine)</T>
                </span>
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-3xs font-medium",
                    trippedRoutes.length > 0
                      ? "bg-destructive/15 text-destructive"
                      : customProxyRoutes.some((r) => r.attestation !== "attested")
                        ? "bg-warning/15 text-warning"
                        : "bg-secondary text-muted-foreground",
                  )}
                >
                  {trippedRoutes.length > 0
                    ? trippedRoutes.length === 1
                      ? gt`1 active trip`
                      : gt`${{ count: trippedRoutes.length }} active trips`
                    : customProxyRoutes.length === 1
                      ? gt`1 custom proxy`
                      : gt`${{ count: customProxyRoutes.length }} custom proxies`}
                </span>
              </summary>
              <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3 text-xs">
                {trippedRoutes.map((r) => {
                  const rKey = `${r.environmentId}|${r.providerInstanceId}|${r.model}|${r.accountPoolId}`;
                  const confirming = confirmClearTripKey === rKey;
                  return (
                    <div
                      key={rKey}
                      className="flex flex-col gap-2 rounded-md bg-destructive/10 p-2.5"
                      data-testid={`mr-trip-row-${r.canonicalModel}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <strong>{gt`Active trip: ${{ model: r.canonicalModel }}`}</strong>{" "}
                          {gt`on`} <code>{r.accountPoolId}</code>
                          <div className="text-2xs text-muted-foreground">
                            {r.health.reason ?? gt`Served unexpected model`}
                          </div>
                        </div>
                        {!confirming ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => setConfirmClearTripKey(rKey)}
                          >
                            <T>Clear now</T>
                          </Button>
                        ) : null}
                      </div>
                      {confirming ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-2xs">
                          <span>
                            <T>If it serves the wrong model again, it trips again.</T>
                          </span>
                          <div className="flex gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => setConfirmClearTripKey(null)}
                            >
                              <T>Cancel</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="destructive"
                              onClick={() => void handleClearTrip(r)}
                            >
                              <T>Confirm clear</T>
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                <div className="flex items-center justify-between">
                  <span>
                    <strong>
                      <T>Official direct endpoints</T>
                    </strong>{" "}
                    <T>(Anthropic, OpenAI, Google)</T>
                  </span>
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-3xs font-medium",
                      directReady
                        ? "bg-success/15 text-success"
                        : "bg-destructive/15 text-destructive",
                    )}
                  >
                    {directReady ? <T>Ready (evidence verified)</T> : gt`Needs request evidence`}
                  </span>
                </div>

                {customProxyRoutes.map((r) => {
                  const rKey = `${r.environmentId}|${r.providerInstanceId}|${r.model}|${r.accountPoolId}`;
                  const trusted = r.attestation === "attested";
                  const checks = proxyChecks[rKey] ?? {
                    c1: trusted,
                    c2: trusted,
                    c3: trusted,
                  };
                  const allChecked = checks.c1 && checks.c2 && checks.c3;
                  return (
                    <div key={rKey} className="flex flex-col gap-1.5 border-t border-border pt-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <strong>{r.accountPoolId}</strong>{" "}
                          <code className="text-2xs text-muted-foreground">
                            {r.model} ·{" "}
                            {r.reportsRequestEvidence
                              ? "evidence verified"
                              : "missing request evidence (cannot trust)"}
                          </code>
                        </span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-3xs font-medium",
                            !r.reportsRequestEvidence
                              ? "bg-destructive/15 text-destructive"
                              : trusted
                                ? "bg-success/15 text-success"
                                : "bg-warning/15 text-warning",
                          )}
                        >
                          {!r.reportsRequestEvidence
                            ? gt`Needs request evidence`
                            : trusted
                              ? gt`Ready (verified)`
                              : gt`Needs confirmation`}
                        </span>
                      </div>
                      <label className="flex items-center gap-2 text-2xs">
                        <input
                          type="checkbox"
                          checked={trusted ? true : checks.c1}
                          disabled={trusted}
                          onChange={(e) =>
                            setProxyChecks((prev) => ({
                              ...prev,
                              [rKey]: { ...checks, c1: e.target.checked },
                            }))
                          }
                        />
                        <span>
                          <T>Never silently falls back to another model family</T>
                        </span>
                      </label>
                      <label className="flex items-center gap-2 text-2xs">
                        <input
                          type="checkbox"
                          checked={trusted ? true : checks.c2}
                          disabled={trusted}
                          onChange={(e) =>
                            setProxyChecks((prev) => ({
                              ...prev,
                              [rKey]: { ...checks, c2: e.target.checked },
                            }))
                          }
                        />
                        <span>
                          <T>Never silently downgrades to a smaller tier</T>
                        </span>
                      </label>
                      <label className="flex items-center gap-2 text-2xs">
                        <input
                          type="checkbox"
                          checked={trusted ? true : checks.c3}
                          disabled={trusted}
                          onChange={(e) =>
                            setProxyChecks((prev) => ({
                              ...prev,
                              [rKey]: { ...checks, c3: e.target.checked },
                            }))
                          }
                        />
                        <span>
                          <T>Passes model options through unchanged</T>
                        </span>
                      </label>
                      <div className="flex justify-end gap-1.5 pt-1">
                        {trusted ? (
                          <Button
                            size="xs"
                            variant="destructive"
                            onClick={() => void handleSetProxyTrust(r, false)}
                          >
                            <T>Revoke</T>
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            disabled={!allChecked || !r.reportsRequestEvidence}
                            onClick={() => void handleSetProxyTrust(r, true)}
                          >
                            <T>Trust route</T>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </details>

            {/* Group 3: Sync Across Machines */}
            <details
              className="rounded-lg border border-border bg-card p-3.5"
              open={settings.sync.lastSyncError !== null}
              data-testid="mr-setup-sync"
            >
              <summary className="flex cursor-pointer items-center justify-between text-xs font-semibold">
                <span>
                  <T>Sync Across Machines</T>
                </span>
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-3xs font-medium",
                    settings.sync.lastSyncError
                      ? "bg-destructive/15 text-destructive"
                      : "bg-success/15 text-success",
                  )}
                >
                  {settings.sync.lastSyncError
                    ? gt`Sync failed`
                    : settings.sync.lastPulledAt
                      ? gt`Synced · ${{ time: formatShortTimestamp(settings.sync.lastPulledAt) }}`
                      : gt`Not yet pulled`}
                </span>
              </summary>
              <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {settings.sync.lastPulledAt
                      ? gt`Last pulled ${{ time: formatShortTimestamp(settings.sync.lastPulledAt) }}`
                      : gt`Never pulled`}{" "}
                    · {gt`${{ count: settings.sync.unpushedCount }} unpushed`}
                    {settings.sync.lastSyncError ? (
                      <span className="ml-1 text-destructive">· {settings.sync.lastSyncError}</span>
                    ) : null}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={syncBusy}
                    onClick={() => void handleSyncNow()}
                    data-testid="mr-sync-now-btn"
                  >
                    <T>Sync now</T>
                  </Button>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="flex min-w-[260px] flex-1 flex-col gap-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Git Ledger Remote</T>
                    </span>
                    <input
                      type="text"
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                      value={effectiveRemoteUrl}
                      onChange={(e) => {
                        setRemoteUrlDraft(e.target.value);
                        setRemoteDirty(true);
                      }}
                      data-testid="mr-setup-remote-input"
                    />
                  </label>
                  {remoteDirty ? (
                    <Button
                      size="xs"
                      disabled={syncBusy || remoteUrlDraft.trim().length === 0}
                      onClick={() => void handleSaveRemote()}
                      data-testid="mr-save-remote-btn"
                    >
                      <T>Save remote</T>
                    </Button>
                  ) : null}
                </div>
              </div>
            </details>
          </div>
        ) : null}
      </div>
    </SettingsPageContainer>
  );
}
