import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  ModelRoutingStatusResponse,
  type ModelRoutingActiveRunCompleted,
  type ModelRoutingActiveRunTarget,
  type ModelRoutingRunStep,
} from "@t3tools/contracts/modelRouting";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FlaskConicalIcon, LoaderCircleIcon } from "lucide-react";

import { layerForCurrentOrigin } from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { getFormattingLocale } from "../../i18n/runtime";
import type { ModelRoutingTabId } from "../settings/modelRouting/ModelRoutingSettingsPanel";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { scorePercent, sortCompletedTargets, summarizeDiscoveryCounts } from "./modelEvals.logic";
import { notifyModelEvalsCompletion } from "./modelEvalsNotification";

const API = "/api/model-routing";
const REQUEST_TIMEOUT_MS = 10_000;
const ACTIVE_POLL_MS = 1_000;
const IDLE_POLL_MS = 30_000;

function readStatus(signal: AbortSignal) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const response = yield* HttpClient.get(resolvePrimaryEnvironmentHttpUrl(`${API}/status`));
      if (response.status === 404 || response.status === 501) return null;
      yield* HttpClientResponse.filterStatusOk(response);
      if (!response.headers["content-type"]?.includes("application/json")) return null;
      const status = yield* HttpClientResponse.schemaBodyJson(ModelRoutingStatusResponse)(response);
      return status.setupStatus === "configured" ? status : null;
    }).pipe(Effect.provide(layerForCurrentOrigin())),
    { signal },
  );
}

interface ModelEvalsLoad {
  readonly status: ModelRoutingStatusResponse | null;
  readonly stale: boolean;
}

const modelEvalsOpenAtom = Atom.make(false);
const modelEvalsStatusAtom = Atom.make((get): ModelEvalsLoad => {
  const open = get(modelEvalsOpenAtom);
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let snapshot = Option.getOrElse(get.self<ModelEvalsLoad>(), () => ({
    status: null,
    stale: false,
  }));

  async function poll() {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    try {
      const status = await readStatus(signal);
      if (lifetime.signal.aborted) return;
      if (snapshot.status?.activeRun.running && status && !status.activeRun.running) {
        void notifyModelEvalsCompletion(status.activeRun);
      }
      snapshot = { status, stale: false };
    } catch {
      if (lifetime.signal.aborted) return;
      snapshot = { ...snapshot, stale: true };
    }
    get.setSelf(snapshot);
    const active = snapshot.status?.activeRun.running === true;
    timer = setTimeout(() => void poll(), open || active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
  }

  get.addFinalizer(() => {
    lifetime.abort();
    clearTimeout(timer);
  });
  void poll();
  return snapshot;
}).pipe(Atom.withLabel("model-routing:sidebar-status"));

function formatSyncTime(iso: string | null): string | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Intl.DateTimeFormat(getFormattingLocale(), {
    timeStyle: "short",
  }).format(parsed);
}

function RunningTargetsList({
  evalId,
  targets,
}: {
  readonly evalId: string | undefined;
  readonly targets: ReadonlyArray<ModelRoutingActiveRunTarget>;
}) {
  const gt = useGT();
  return (
    <div className="space-y-1.5" aria-live="polite" data-testid="model-evals-running-list">
      <div className="flex items-center justify-between text-2xs font-semibold text-muted-foreground">
        <span>
          <T>Running</T>
        </span>
        {evalId ? <span className="truncate pl-2 font-mono">{evalId}</span> : null}
      </div>
      <ul className="space-y-1.5">
        {targets.map((target) => {
          const stepLabel = gt`step ${{ current: target.stepIndex }}/${{ total: target.totalSteps }}`;
          const subtext = target.optionsSummary
            ? `${target.optionsSummary} · ${stepLabel}`
            : stepLabel;
          return (
            <li
              className="flex items-center justify-between gap-2 rounded-md bg-secondary px-2.5 py-1.5"
              data-status={target.status}
              data-testid="model-evals-running-target"
              key={`${target.driverKind}:${target.canonicalModel}:${target.optionsSummary}`}
            >
              <div className="min-w-0">
                <div className="truncate font-mono text-xs font-semibold text-foreground">
                  {target.canonicalModel}
                </div>
                <div className="truncate text-2xs text-muted-foreground">{subtext}</div>
              </div>
              <span
                className={
                  target.status === "running"
                    ? "shrink-0 text-2xs font-medium text-primary"
                    : "shrink-0 text-2xs text-muted-foreground"
                }
              >
                {target.status === "running" ? <T>Running…</T> : <T>Queued</T>}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function CompletedScoresChart({
  completed,
  fallbackPassBar,
}: {
  readonly completed: ReadonlyArray<ModelRoutingActiveRunCompleted>;
  readonly fallbackPassBar: number | undefined;
}) {
  const gt = useGT();
  const sorted = sortCompletedTargets(completed);
  const passBar = completed[0]?.passBar ?? fallbackPassBar ?? 0.8;
  const passBarText = passBar.toFixed(2);

  return (
    <div
      className="space-y-2 rounded-md bg-secondary p-2.5"
      data-testid="model-evals-completed-chart"
    >
      <div className="flex items-center justify-between text-2xs font-semibold text-muted-foreground">
        <span>
          <T>Completed</T>
        </span>
        <span>{gt`Pass ≥ ${{ passBar: passBarText }}`}</span>
      </div>
      <ul className="space-y-1.5">
        {sorted.map((item) => {
          const pct = item.score === null ? 0 : scorePercent(item.score);
          const itemPassPct = scorePercent(item.passBar);
          return (
            <li
              className="flex items-center gap-2 text-2xs"
              data-passed={item.passed ? "true" : "false"}
              data-status={item.status}
              data-testid="model-evals-completed-bar"
              key={`${item.driverKind}:${item.canonicalModel}:${item.optionsSummary}:${item.evalId}`}
            >
              <span className="w-26 shrink-0 truncate font-mono text-2xs text-foreground">
                {item.canonicalModel}
              </span>
              <div className="relative h-2.5 flex-1 overflow-visible rounded-full bg-muted">
                {item.score !== null ? (
                  <div
                    className={
                      item.passed
                        ? "h-full rounded-full bg-success"
                        : "h-full rounded-full bg-warning"
                    }
                    style={{ width: `${pct}%` }}
                  />
                ) : (
                  <div className="h-full w-full rounded-full bg-destructive/25" />
                )}
                <div
                  aria-hidden
                  className="absolute -top-0.5 -bottom-0.5 border-l border-dashed border-muted-foreground/70"
                  style={{ left: `${itemPassPct}%` }}
                />
              </div>
              <span
                className={
                  item.score === null
                    ? "w-10 shrink-0 text-right font-mono text-2xs font-semibold text-destructive-foreground"
                    : item.passed
                      ? "w-10 shrink-0 text-right font-mono text-2xs font-semibold text-success"
                      : "w-10 shrink-0 text-right font-mono text-2xs font-semibold text-warning"
                }
              >
                {item.score === null ? <T>Failed</T> : item.score.toFixed(2)}
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex items-center justify-between text-2xs text-muted-foreground">
        <span>0.00</span>
        <span>{gt`Pass bar (${{ passBar: passBarText }})`}</span>
        <span>1.00</span>
      </div>
    </div>
  );
}

function LegacyStepsFallback({ run }: { readonly run: ModelRoutingStatusResponse["activeRun"] }) {
  const gt = useGT();
  const failed = gt`Failed`;
  const labels: Record<ModelRoutingRunStep["status"], string> = {
    pending: gt`Pending`,
    running: gt`Running`,
    passed: gt`Passed`,
    failed,
    gate_failed: failed,
    error: failed,
  };
  return (
    <div className="space-y-1.5" aria-live="polite">
      {run.targetLabel ? (
        <div className="truncate font-mono text-xs font-semibold text-foreground">
          {run.targetLabel}
        </div>
      ) : null}
      <ul className="space-y-1">
        {run.steps.map((step) => (
          <li
            className="rounded-md bg-secondary px-2.5 py-1.5"
            data-status={step.status}
            data-testid="model-evals-step"
            key={step.evalId}
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-mono">{step.evalId}</span>
              <span className="shrink-0 text-2xs text-muted-foreground">{labels[step.status]}</span>
            </div>
            {step.detail ? (
              <div className="mt-0.5 break-words text-2xs text-muted-foreground">{step.detail}</div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SummaryRow({
  label,
  count,
  badgeTone,
  tabLabel,
  testId,
  onClick,
}: {
  readonly label: string;
  readonly count: number;
  readonly badgeTone: "primary" | "warning" | "destructive";
  readonly tabLabel: string;
  readonly testId: string;
  readonly onClick: () => void;
}) {
  const badgeClass =
    badgeTone === "primary"
      ? "bg-primary text-primary-foreground"
      : badgeTone === "destructive"
        ? "bg-destructive/15 text-destructive-foreground"
        : "bg-warning/15 text-warning";
  return (
    <button
      className="flex w-full cursor-pointer items-center justify-between rounded-md bg-secondary px-2.5 py-2 text-left text-xs text-secondary-foreground transition-colors hover:bg-secondary/80"
      data-testid={testId}
      onClick={onClick}
      type="button"
    >
      <span className="font-medium">{label}</span>
      <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
        <span
          className={`rounded-full px-1.5 py-0.5 text-2xs font-semibold leading-none ${badgeClass}`}
        >
          {count}
        </span>
        <span>{tabLabel} →</span>
      </span>
    </button>
  );
}

export function SidebarModelEvalsPill() {
  const gt = useGT();
  const navigate = useNavigate();
  const open = useAtomValue(modelEvalsOpenAtom);
  const setOpen = useAtomSet(modelEvalsOpenAtom);
  const { status, stale } = useAtomValue(modelEvalsStatusAtom);

  if (!status) return null;
  const { activeRun, discovery, sync } = status;
  const counts = summarizeDiscoveryCounts(discovery);
  const runningTargets = activeRun.runningTargets ?? [];
  const completedTargets = activeRun.completedTargets ?? [];
  const hasActiveOrCompleted =
    activeRun.running ||
    runningTargets.length > 0 ||
    completedTargets.length > 0 ||
    activeRun.steps.length > 0;
  const attention =
    counts.awaitingEvals > 0 ||
    counts.versionChanged > 0 ||
    counts.unmappedModels > 0 ||
    sync.lastSyncError !== null ||
    stale;

  const openSettings = (tab?: ModelRoutingTabId) => {
    setOpen(false);
    void navigate({
      to: "/settings/model-routing",
      ...(tab === undefined ? {} : { search: { tab } }),
    });
  };

  const syncTime = formatSyncTime(sync.lastPulledAt);
  const runningCount = runningTargets.filter((target) => target.status === "running").length;
  const doneCount = completedTargets.length;
  const anyCompletedFailed = completedTargets.some(
    (entry) => !entry.passed || entry.score === null,
  );

  return (
    <SidebarMenuItem className="ml-auto shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              aria-label={gt`Model Evals`}
              className="relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-sidebar-control-surface text-sidebar-foreground outline-hidden ring-ring transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
              data-testid="model-evals-pill"
              type="button"
            >
              {activeRun.running ? (
                <LoaderCircleIcon aria-hidden className="size-4 motion-safe:animate-spin" />
              ) : (
                <FlaskConicalIcon aria-hidden className="size-4" />
              )}
              {attention && !activeRun.running ? (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
                />
              ) : null}
            </button>
          }
        />
        <PopoverPopup align="end" aria-label={gt`Model Evals`} side="top" tooltipStyle>
          <div
            className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3 p-1 text-left text-xs leading-5"
            data-testid="model-evals-popover"
          >
            {hasActiveOrCompleted ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-semibold">
                    <T>Model Evals</T>
                  </div>
                  <span
                    className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground"
                    data-testid="model-evals-run-summary"
                  >
                    <span
                      aria-hidden
                      className={
                        activeRun.running
                          ? "size-1.5 rounded-full bg-primary"
                          : anyCompletedFailed
                            ? "size-1.5 rounded-full bg-warning"
                            : "size-1.5 rounded-full bg-success"
                      }
                    />
                    {activeRun.running
                      ? runningTargets.length > 0
                        ? gt`${{ running: Math.max(1, runningCount) }} running · ${{ done: doneCount }} done`
                        : gt`Running`
                      : doneCount > 0
                        ? gt`${{ done: doneCount }} done`
                        : gt`Finished`}
                  </span>
                </div>

                {runningTargets.length > 0 ? (
                  <RunningTargetsList evalId={activeRun.evalId} targets={runningTargets} />
                ) : null}

                {completedTargets.length > 0 ? (
                  <CompletedScoresChart
                    completed={completedTargets}
                    fallbackPassBar={activeRun.passBar}
                  />
                ) : null}

                {runningTargets.length === 0 &&
                completedTargets.length === 0 &&
                activeRun.steps.length > 0 ? (
                  <LegacyStepsFallback run={activeRun} />
                ) : null}
              </>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-semibold">
                    <T>Model Routing</T>
                  </div>
                  <span
                    className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground"
                    data-testid="model-evals-sync"
                  >
                    <span
                      aria-hidden
                      className={
                        sync.lastSyncError
                          ? "size-1.5 rounded-full bg-destructive"
                          : syncTime
                            ? "size-1.5 rounded-full bg-success"
                            : "size-1.5 rounded-full bg-muted-foreground"
                      }
                    />
                    {sync.lastSyncError ? (
                      <T>Sync error</T>
                    ) : syncTime ? (
                      gt`Synced ${{ time: syncTime }}`
                    ) : (
                      <T>Not synced yet</T>
                    )}
                  </span>
                </div>

                <div className="flex flex-col gap-1.5">
                  {counts.awaitingEvals > 0 ? (
                    <SummaryRow
                      badgeTone="primary"
                      count={counts.awaitingEvals}
                      label={gt`Awaiting evals`}
                      onClick={() => openSettings("evals")}
                      tabLabel={gt`Evals`}
                      testId="model-evals-row-awaiting"
                    />
                  ) : null}
                  {counts.versionChanged > 0 ? (
                    <SummaryRow
                      badgeTone="warning"
                      count={counts.versionChanged}
                      label={gt`Model version changed`}
                      onClick={() => openSettings("setup")}
                      tabLabel={gt`Setup`}
                      testId="model-evals-row-drift"
                    />
                  ) : null}
                  {counts.unmappedModels > 0 ? (
                    <SummaryRow
                      badgeTone="warning"
                      count={counts.unmappedModels}
                      label={gt`Unmapped models`}
                      onClick={() => openSettings("setup")}
                      tabLabel={gt`Setup`}
                      testId="model-evals-row-unmapped"
                    />
                  ) : null}
                  {sync.lastSyncError ? (
                    <button
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md bg-destructive/10 px-2.5 py-2 text-left text-xs text-destructive-foreground transition-colors hover:bg-destructive/15"
                      data-testid="model-evals-row-sync-error"
                      onClick={() => openSettings("setup")}
                      type="button"
                    >
                      <span className="truncate font-medium">
                        {gt`Sync error: ${{ error: sync.lastSyncError }}`}
                      </span>
                      <span className="shrink-0 text-2xs">{gt`Setup`} →</span>
                    </button>
                  ) : null}
                  {counts.awaitingEvals === 0 &&
                  counts.versionChanged === 0 &&
                  counts.unmappedModels === 0 &&
                  !sync.lastSyncError ? (
                    <div
                      className="rounded-md bg-secondary px-2.5 py-2 text-xs text-muted-foreground"
                      data-testid="model-evals-all-clear"
                    >
                      <T>All models up to date</T>
                    </div>
                  ) : null}
                </div>
              </>
            )}

            {stale ? (
              <div role="alert" className="text-destructive-foreground">
                <T>Could not refresh model evals.</T>
              </div>
            ) : null}

            <div className="border-t border-border pt-2.5">
              <Button
                className="w-full justify-between"
                data-testid="model-evals-open-settings"
                onClick={() => openSettings()}
                size="xs"
                variant="outline"
              >
                <T>Open Model Routing</T>
                <span aria-hidden>→</span>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
