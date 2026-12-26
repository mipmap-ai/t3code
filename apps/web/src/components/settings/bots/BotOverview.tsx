import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { BotFleetTimeline } from "@t3tools/client-runtime/bot-fleet-health";
import {
  botActivity,
  botRunKey,
  botRunLiveState,
  botRunStatusLabel,
  botRunShellOf,
  botRunsSettled,
  botWaitingRunTarget,
  isBotRunProblem,
  type BotRunLiveState,
} from "@t3tools/client-runtime/bot-run-live";
import type { BotMutationDestination } from "@t3tools/client-runtime/bot-mutations";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotFleetWindow } from "@t3tools/contracts/botFleet";
import type { BotCommand, ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, PlayIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { cn } from "../../../lib/utils";
import { useBotRunShells, useBotThreadPrefetch } from "../../../state/botFleet";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import { Button, InlineButton } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { ScheduledTaskThreadLink } from "../BotDirectory";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { SettingsGroup } from "../SettingsGroup";
import { BotFleetWindowSelect } from "./BotFleetChart";
import {
  applyHistoryResponses,
  historyCanLoadMore,
  historyFailures,
  historyRequests,
  historySources,
  mergedHistory,
  type BotHistoryResponse,
  type BotHistoryRow,
  type BotHistoryState,
} from "./botOverviewHistory.logic";
import {
  botRunPinOnOpen,
  awaitingInstallations,
  botRunTarget,
  botRunTargets,
  bucketLabels,
  FLEET_WINDOW_LABELS,
  issueSummary,
  primaryIssue,
  problemRuns,
  runningInstallations,
  runOutcomeLabel,
  runsIn,
  type BotRow,
  type BotRowInstallation,
  type BotRunTarget,
} from "./botsFleet.logic";
import { BotReadinessList } from "./BotReadinessList";
import { BotRemoveDialog } from "./BotRemoveDialog";
import { BotsPane, BotsPaneHeader, BotStatusText } from "./BotsParts";
import { useLocale } from "gt-react";

/** One logical Bot: why it is in its state, how reliably it runs, and where it is installed. */
export function BotOverview({
  row,
  timeline,
  window,
  onWindowChange,
  loadingHosts,
  renderTrigger,
  onEditInstallation,
  onAddTrigger,
  onEditTrigger,
  onDeleted,
  destinations,
  onRunsChanged,
  initialRunOpen = false,
}: {
  readonly row: BotRow;
  readonly timeline: BotFleetTimeline | null;
  readonly window: BotFleetWindow;
  readonly onWindowChange: (window: BotFleetWindow) => void;
  readonly loadingHosts: ReadonlySet<EnvironmentId>;
  readonly renderTrigger: (
    environmentId: EnvironmentId,
    task: ScheduledTask,
    owner: UltraBot,
    timeZone: string | undefined,
  ) => ReactNode;
  readonly onEditInstallation: (installation: BotRowInstallation) => void;
  readonly onAddTrigger: (installation: BotRowInstallation) => void;
  readonly onEditTrigger: (installation: BotRowInstallation, task: ScheduledTask) => void;
  readonly onDeleted: () => void;
  /** Hosts in scope that removal may write to, with live grants and versions. */
  readonly destinations: readonly BotMutationDestination[];
  /** A run started or finished on these hosts, so their Fleet counts are out of date. */
  readonly onRunsChanged?: ((environmentIds: readonly EnvironmentId[]) => void) | undefined;
  /** Opened from a Fleet Retry: Run once starts open, and the user still sends the run. */
  readonly initialRunOpen?: boolean | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const command = useAtomCommand(serverEnvironment.botCommand);
  const reliabilityId = useId();
  const environmentsId = useId();
  const triggersId = useId();
  const historyId = useId();
  const [runOpen, setRunOpen] = useState(initialRunOpen);
  const [assignment, setAssignment] = useState("");
  const [pinnedRunTarget, setPinnedRunTarget] = useState<BotRunTarget | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<BotHistoryState | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const historyRequest = useRef(0);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const { health, installations } = row;
  const labelFor = (environmentId: EnvironmentId) =>
    installations.find((entry) => entry.health.environmentId === environmentId)?.label ??
    gt`Unavailable environment`;
  const writable = installations.filter((entry) => entry.writable);
  const runnable = botRunTargets(installations);
  const historyFrom = historySources(installations);
  // Read-only peers cannot be paused from here, so they never decide Pause versus Enable.
  const allEnabled = writable.length > 0 && writable.every((entry) => entry.health.bot.enabled);
  const reliabilityLoading = installations.some((entry) =>
    loadingHosts.has(entry.health.environmentId),
  );
  const running = runningInstallations(health);
  const fleetAwaiting = awaitingInstallations(health);
  const historyRows = history === null ? [] : mergedHistory(history, installations);
  const runShells = useBotRunShells(historyRows);
  const liveRows = historyRows.map((run) => ({
    run,
    state: botRunLiveState(run, botRunShellOf(runShells, run)),
  }));
  const activity = botActivity({
    fleetRunning: running.map((entry) => entry.environmentId),
    fleetAwaiting: fleetAwaiting.map((entry) => entry.environmentId),
    live: liveRows.map(({ run, state }) => ({ environmentId: run.environmentId, state })),
  });
  // The newest run that is waiting on the user, from its own thread, so the link opens that run.
  const waitingRow = liveRows.find((entry) => entry.state.phase === "needs_input");
  // Before history loads, the host's own naming of the one waiting run opens it.
  const fleetWaiting = botWaitingRunTarget(health);
  const waiting = waitingRow
    ? { ...waitingRow.run, request: waitingRow.state.request }
    : activity.kind === "needs_input"
      ? fleetWaiting
      : null;
  const asksForInput = waiting?.request === "input";
  const activeRunKeys = liveRows
    .filter((entry) => entry.state.active)
    .map((entry) => botRunKey(entry.run))
    .sort()
    .join("\n");
  const previousActiveRuns = useRef<ReadonlySet<string>>(new Set());
  const latestRun = historyRows[0];
  // Without loaded history, a trigger's bound thread is still this Bot's ongoing conversation.
  const conversation =
    latestRun ??
    installations
      .flatMap((entry) =>
        (entry.triggers ?? [])
          .filter((task) => task.threadId !== null)
          .map((task) => ({ environmentId: entry.health.environmentId, threadId: task.threadId! })),
      )
      .at(0);
  useBotThreadPrefetch([...(waiting ? [waiting] : []), ...(conversation ? [conversation] : [])]);
  const issues = health.issues.filter(
    (issue) => !(issue.state === "unknown" && loadingHosts.has(issue.environmentId)),
  );
  const lead = primaryIssue(issues);
  const stillAvailable =
    lead?.state === "degraded"
      ? runnable.filter(
          (entry) => !issues.some((issue) => issue.environmentId === entry.health.environmentId),
        )
      : [];
  const chosenRunTarget = runOpen ? botRunTarget(runnable, pinnedRunTarget) : undefined;
  const toggleRun = () => {
    if (!runOpen) setPinnedRunTarget(botRunPinOnOpen(runnable, pinnedRunTarget, assignment));
    setRunOpen(!runOpen);
  };

  const reportError = (result: { readonly _tag: "Failure"; readonly cause: unknown }) => {
    if (!isAtomCommandInterrupted(result as never))
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: String(squashAtomCommandFailure(result as never)),
        }),
      );
  };

  const loadHistory = async (mode: "refresh" | "more" | "retry") => {
    // History is per installation and read only on request, never as part of the Fleet.
    const requests = historyRequests(history, historyFrom, mode);
    const request = ++historyRequest.current;
    setHistoryBusy(true);
    const responses = await Promise.all(
      requests.map(async (entry): Promise<BotHistoryResponse> => {
        const result = await command({
          environmentId: entry.source.environmentId,
          input: { type: "history", id: entry.source.botId, offset: entry.offset },
        });
        return result._tag === "Success"
          ? { ...entry, _tag: "Success", runs: result.value.runs }
          : { ...entry, _tag: "Failure", error: String(squashAtomCommandFailure(result)) };
      }),
    );
    if (request !== historyRequest.current) return;
    setHistoryBusy(false);
    setHistory((current) => applyHistoryResponses(current, mode, responses));
  };

  const fanOut = async (input: (botId: string) => BotCommand) => {
    setBusy(true);
    const results = await Promise.all(
      writable.map((entry) =>
        command({ environmentId: entry.health.environmentId, input: input(entry.health.botId) }),
      ),
    );
    setBusy(false);
    const failure = results.find((result) => result._tag === "Failure");
    if (failure) reportError(failure);
    return failure === undefined;
  };

  const runOnce = async () => {
    const target = chosenRunTarget;
    if (!target) return;
    setBusy(true);
    const result = await command({
      environmentId: target.health.environmentId,
      input: { type: "run", id: target.health.botId, assignment },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      reportError(result);
      return;
    }
    setAssignment("");
    setRunOpen(false);
    setHistoryOpen(true);
    onRunsChanged?.([target.health.environmentId]);
    await loadHistory("refresh");
  };

  const toggleHistory = () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next && history === null) void loadHistory("refresh");
  };

  const settleActiveRuns = useEffectEvent((keys: string) => {
    const now = new Set(keys === "" ? [] : keys.split("\n"));
    const finished = [...previousActiveRuns.current].filter((key) => !now.has(key));
    const settled = botRunsSettled(previousActiveRuns.current, now);
    previousActiveRuns.current = now;
    if (!settled) return;
    onRunsChanged?.(finished.map((key) => (JSON.parse(key) as [EnvironmentId])[0]));
    void loadHistory("refresh");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- run threads are live server state; a finished run makes the Fleet counts and history snapshot stale.
  useEffect(() => settleActiveRuns(activeRunKeys), [activeRunKeys]);

  // The Fleet count says a run waits but not which; one history page per host names it.
  const resolvingWaiting =
    fleetAwaiting.length > 0 && fleetWaiting === null && history === null && historyFrom.length > 0;
  const resolveWaiting = useEffectEvent(() => {
    if (historyRequest.current === 0) void loadHistory("refresh");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the waiting run lives in server history; read it once so Open approval appears without a click.
  useEffect(() => {
    if (resolvingWaiting) resolveWaiting();
  }, [resolvingWaiting]);

  const showHistory = () => {
    setHistoryOpen(true);
    if (history === null) void loadHistory("refresh");
    requestAnimationFrame(() =>
      document.getElementById(historyId)?.scrollIntoView({ block: "nearest" }),
    );
  };
  const showTriggers = () =>
    document.getElementById(triggersId)?.scrollIntoView({ block: "start" });

  const buckets = timeline
    ? Array.from({ length: timeline.bucketStarts.length }, (_, index) =>
        health.runs.buckets.find((bucket) => bucket.index === index),
      )
    : [];
  const labels = timeline ? bucketLabels(timeline, locale) : [];
  const decided = health.runs.completed + health.runs.failed + health.runs.timedOut;
  const latest = health.evidence.latest;

  return (
    <div className="space-y-3">
      <BotsPane>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          {activity.kind !== "idle" || !health.paused || row.status !== "paused" ? (
            <>
              <span
                role="status"
                className={cn(
                  "font-medium",
                  activity.kind === "needs_input"
                    ? "text-warning-foreground"
                    : "text-info-foreground",
                )}
              >
                {activity.kind === "needs_input" ? (
                  asksForInput ? (
                    <T>Waiting for input</T>
                  ) : (
                    <T>Waiting for approval</T>
                  )
                ) : activity.kind === "running" ? (
                  <T>Running</T>
                ) : activity.kind === "starting" ? (
                  <T>Starting</T>
                ) : health.paused ? (
                  <T>Paused</T>
                ) : (
                  <T>Idle</T>
                )}
              </span>
              <span aria-hidden className="text-muted-foreground">
                ·
              </span>
            </>
          ) : null}
          <BotStatusText status={row.status} className="font-medium" />
          {activity.kind !== "idle" ? (
            <span className="text-muted-foreground">
              {gt`on ${{ hosts: activity.environmentIds.map(labelFor).join(", ") }}`}
            </span>
          ) : null}
          <InlineButton
            className="ms-auto"
            aria-expanded={runOpen}
            disabled={busy || (!runOpen && runnable.length === 0)}
            onClick={toggleRun}
          >
            <PlayIcon aria-hidden className="size-3.5" />
            <T>Run once</T>
          </InlineButton>
        </div>
        {health.paused ? (
          <p className="mt-1 text-xs text-muted-foreground">
            <T>
              The Bot is paused, so its triggers start no runs, even triggers that are on. Run once
              still works.
            </T>
          </p>
        ) : null}
        {activity.kind === "needs_input" ? (
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-warning-foreground">
            <span>
              {asksForInput ? (
                <T>A run is waiting for your input.</T>
              ) : (
                <T>A run is waiting for your approval.</T>
              )}
            </span>
            {waiting ? (
              <ScheduledTaskThreadLink
                environmentId={waiting.environmentId}
                threadId={waiting.threadId}
                messageId={waiting.messageId}
                label={asksForInput ? gt`Open request` : gt`Open approval`}
              />
            ) : resolvingWaiting ? null : (
              // History could not name the run (older page, read-only host); its row links to it.
              <InlineButton
                disabled={historyFrom.length === 0 && history === null}
                onClick={showHistory}
              >
                <T>Find the waiting run</T>
              </InlineButton>
            )}
          </p>
        ) : null}
        <nav
          aria-label={gt`Bot sections`}
          className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
        >
          {conversation ? (
            <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
              <T>Conversation</T>
              {": "}
              <ScheduledTaskThreadLink
                environmentId={conversation.environmentId}
                threadId={conversation.threadId}
              />
            </span>
          ) : null}
          <InlineButton tone="muted" onClick={showTriggers}>
            <T>Jump to triggers</T>
          </InlineButton>
          <InlineButton
            tone="muted"
            disabled={historyFrom.length === 0 && history === null}
            onClick={showHistory}
          >
            <T>Show run history</T>
          </InlineButton>
        </nav>
        {lead && (lead.state !== "unknown" || row.status === "unknown") ? (
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted-foreground marker:text-warning">
              {issueSummary(lead, labelFor(lead.environmentId), messages)}
              {stillAvailable.length > 0
                ? ` · ${gt`still available on ${{ hosts: stillAvailable.map((entry) => entry.label).join(", ") }}`}`
                : ""}
            </summary>
            <ul className="mt-2 space-y-2">
              {issues.map((issue) => {
                const installation = installations.find(
                  (entry) => entry.health.environmentId === issue.environmentId,
                );
                const task =
                  issue.taskId === null
                    ? undefined
                    : installation?.triggers?.find((entry) => entry.id === issue.taskId);
                return (
                  <li
                    key={`${issue.environmentId}:${issue.cause}:${issue.taskId ?? ""}`}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1"
                  >
                    <span className="text-foreground">
                      {issueSummary(issue, labelFor(issue.environmentId), messages)}
                      {task ? ` · ${task.title}` : ""}
                    </span>
                    {issue.cause === "run_failed" || issue.cause === "dispatch_failed" ? (
                      <InlineButton tone="muted" onClick={showHistory}>
                        <T>See runs</T>
                      </InlineButton>
                    ) : null}
                    {installation?.writable && task ? (
                      <InlineButton tone="muted" onClick={() => onEditTrigger(installation, task)}>
                        <T>Edit trigger</T>
                      </InlineButton>
                    ) : installation?.writable ? (
                      <InlineButton tone="muted" onClick={() => onEditInstallation(installation)}>
                        <T>Open settings</T>
                      </InlineButton>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}
        <BotReadinessList
          installations={installations}
          onEditInstallation={onEditInstallation}
          onEditTrigger={onEditTrigger}
        />
        {runOpen ? (
          <div className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
            {chosenRunTarget === undefined ? (
              <p role="status" className="text-xs text-warning-foreground">
                {pinnedRunTarget === null
                  ? gt`No environment can run this Bot right now.`
                  : runnable.length > 0
                    ? gt`${{ host: labelFor(pinnedRunTarget.environmentId) }} can no longer run this Bot. Choose another environment.`
                    : gt`${{ host: labelFor(pinnedRunTarget.environmentId) }} can no longer run this Bot.`}
              </p>
            ) : null}
            {runnable.length > 1 || (chosenRunTarget === undefined && runnable.length > 0) ? (
              <Select<EnvironmentId>
                value={chosenRunTarget?.health.environmentId ?? null}
                onValueChange={(value) => {
                  const entry = runnable.find((item) => item.health.environmentId === value);
                  if (entry)
                    setPinnedRunTarget({
                      environmentId: entry.health.environmentId,
                      botId: entry.health.botId,
                    });
                }}
              >
                <SelectTrigger size="sm" className="w-auto min-w-40" aria-label={gt`Run on`}>
                  <SelectValue>{chosenRunTarget?.label ?? gt`Choose an environment`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {runnable.map((entry) => (
                    <SelectItem
                      key={entry.health.environmentId}
                      value={entry.health.environmentId}
                      label={entry.label}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <EnvironmentMachineIcon
                          kind={entry.host?.machine ?? "server"}
                          className="size-4"
                        />
                        <span className="truncate">{entry.label}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : chosenRunTarget ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <EnvironmentMachineIcon
                  kind={chosenRunTarget.host?.machine ?? "server"}
                  aria-hidden
                  className="size-3.5"
                />
                {gt`Runs on ${{ host: chosenRunTarget.label }}`}
              </p>
            ) : null}
            <Textarea
              value={assignment}
              aria-label={gt`Optional assignment and context`}
              placeholder={gt`Optional assignment and context`}
              onChange={(event) => setAssignment(event.target.value)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="xs" disabled={busy || !chosenRunTarget} onClick={() => void runOnce()}>
                <PlayIcon className="size-3" />
                {chosenRunTarget && runnable.length > 1
                  ? gt`Run on ${{ host: chosenRunTarget.label }}`
                  : gt`Run Bot`}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setRunOpen(false)}>
                <T>Close</T>
              </Button>
            </div>
          </div>
        ) : null}
      </BotsPane>

      <BotsPane aria-labelledby={reliabilityId}>
        <BotsPaneHeader
          id={reliabilityId}
          title={<T>Run reliability</T>}
          action={
            <>
              <BotFleetWindowSelect value={window} onChange={onWindowChange} />
              <Button
                size="xs"
                variant={historyOpen ? "secondary" : "outline"}
                aria-expanded={historyOpen}
                disabled={historyFrom.length === 0 && history === null}
                onClick={toggleHistory}
              >
                <T>History</T>
              </Button>
            </>
          }
        />
        {reliabilityLoading ? (
          <p role="status" className="mt-2 flex min-h-7 items-center text-xs text-muted-foreground">
            <T>Loading run data…</T>
          </p>
        ) : decided > 0 ? (
          <p className="mt-2 flex min-h-7 flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            {health.runs.completionRate !== null ? (
              <span className="text-xl font-semibold tabular-nums text-foreground">
                {Math.round(health.runs.completionRate * 100)}%
              </span>
            ) : null}
            <span className="tabular-nums">
              {gt`${{ completed: health.runs.completed }} of ${{ decided }} finished runs completed · ${{ window: messages(FLEET_WINDOW_LABELS[window]) }}`}
            </span>
            {!health.runs.complete ? (
              <span className="text-warning-foreground">
                <T>Partial data</T>
              </span>
            ) : null}
          </p>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            {health.runs.complete ? (
              <T>No finished runs in this window. Reliability appears after the first run.</T>
            ) : (
              <T>Run data for this Bot is incomplete, so no reliability is shown.</T>
            )}
          </p>
        )}
        {reliabilityLoading ? (
          <div aria-hidden className="mt-2 h-2.5 rounded-xs bg-border/40" />
        ) : buckets.length > 0 ? (
          <div
            className="mt-2 flex h-2.5 gap-0.5"
            role="img"
            aria-label={gt`Runs per period, oldest first: ${{
              summary: buckets
                .map((bucket, index) =>
                  bucket
                    ? `${labels[index]?.short ?? ""} ${runsIn(bucket)}/${problemRuns(bucket)}`
                    : `${labels[index]?.short ?? ""} 0`,
                )
                .join(", "),
            }}`}
          >
            {buckets.map((bucket, index) => (
              <span
                key={timeline?.bucketStarts[index]}
                className={cn(
                  "flex-1 rounded-xs",
                  bucket === undefined || runsIn(bucket) === 0
                    ? "bg-border/70"
                    : problemRuns(bucket) > 0
                      ? "bg-destructive"
                      : "bg-success",
                )}
              />
            ))}
          </div>
        ) : null}
        {latest ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <T>Latest</T>
            {` · ${runOutcomeLabel(latest.outcome, messages)} · `}
            <PastRelativeLabel value={latest.occurredAt} />
            {` · ${labelFor(latest.environmentId)}`}
          </p>
        ) : null}
        {historyOpen ? (
          <BotRunHistory
            id={historyId}
            runs={history === null ? null : liveRows}
            failedHosts={historyFailures(history, historyFrom).map((source) => source.label)}
            showHost={installations.length > 1}
            busy={historyBusy}
            canRefresh={historyFrom.length > 0}
            canLoadMore={history !== null && historyCanLoadMore(history, historyFrom)}
            onRefresh={() => void loadHistory("refresh")}
            onRetry={() => void loadHistory("retry")}
            onMore={() => void loadHistory("more")}
          />
        ) : null}
      </BotsPane>

      <section aria-labelledby={environmentsId} className="space-y-2">
        <h3 id={environmentsId} className="px-3 text-sm font-semibold text-foreground sm:px-4">
          <T>Environments</T>
        </h3>
        <SettingsGroup>
          {installations.map((entry) => (
            <InstallationRow
              key={entry.health.environmentId}
              entry={entry}
              issues={issues.filter((issue) => issue.environmentId === entry.health.environmentId)}
              onOpen={() => onEditInstallation(entry)}
            />
          ))}
        </SettingsGroup>
      </section>

      <section aria-labelledby={triggersId} className="space-y-2">
        <div className="flex items-center justify-between gap-3 px-3 sm:px-4">
          <h3 id={triggersId} className="text-sm font-semibold text-foreground">
            <T>Automatic runs</T>
          </h3>
          {writable.length > 0 ? (
            <AddTriggerButton installations={writable} onAdd={onAddTrigger} />
          ) : null}
        </div>
        <SettingsGroup>
          {installations.map((entry) =>
            entry.triggers === undefined ? (
              <p
                key={entry.health.environmentId}
                className="px-4 py-3 text-xs text-muted-foreground"
              >
                {gt`Reconnect ${{ label: entry.label }} to see its triggers.`}
              </p>
            ) : entry.triggers.length === 0 ? (
              installations.length > 1 ? (
                <p
                  key={entry.health.environmentId}
                  className="px-4 py-3 text-xs text-muted-foreground"
                >
                  {gt`${{ label: entry.label }} · On demand only`}
                </p>
              ) : (
                <p
                  key={entry.health.environmentId}
                  className="px-4 py-3 text-xs text-muted-foreground"
                >
                  <T>On demand only. Add a trigger to run this Bot automatically.</T>
                </p>
              )
            ) : (
              <div key={entry.health.environmentId} className="min-w-0">
                {installations.length > 1 ? (
                  <p className="flex items-center gap-1.5 px-4 pt-2.5 text-xs font-medium text-muted-foreground">
                    <EnvironmentMachineIcon
                      kind={entry.host?.machine ?? "server"}
                      className="size-3.5"
                    />
                    {entry.label}
                  </p>
                ) : null}
                <div className="divide-y divide-border/50">
                  {entry.triggers.map((task) => (
                    <div key={`${entry.health.environmentId}:${task.id}`}>
                      {renderTrigger(
                        entry.health.environmentId,
                        task,
                        entry.health.bot,
                        entry.timeZone,
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ),
          )}
        </SettingsGroup>
      </section>

      <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4">
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || writable.length === 0}
          onClick={() => void fanOut((id) => ({ type: "setEnabled", id, enabled: !allEnabled }))}
        >
          {allEnabled
            ? writable.length > 1
              ? gt`Pause on ${{ count: writable.length }} environments`
              : gt`Pause`
            : writable.length > 1
              ? gt`Enable on ${{ count: writable.length }} environments`
              : gt`Enable`}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || writable.length === 0}
          onClick={() => setConfirmRemove(true)}
        >
          <T>Remove…</T>
        </Button>
        {writable.length < installations.length ? (
          <span className="text-xs text-muted-foreground">
            {writable.length === 0
              ? gt`No connected environment lets you edit this Bot.`
              : gt`Changes apply only where you can edit: ${{ hosts: writable.map((entry) => entry.label).join(", ") }}`}
          </span>
        ) : null}
      </div>
      {confirmRemove ? (
        <BotRemoveDialog
          row={row}
          destinations={destinations}
          onClose={() => setConfirmRemove(false)}
          onRemoved={onDeleted}
        />
      ) : null}
    </div>
  );
}

function AddTriggerButton({
  installations,
  onAdd,
}: {
  readonly installations: readonly BotRowInstallation[];
  readonly onAdd: (installation: BotRowInstallation) => void;
}) {
  const gt = useGT();
  if (installations.length === 1) {
    return (
      <Button size="xs" variant="outline" onClick={() => onAdd(installations[0]!)}>
        <PlusIcon className="size-3" />
        <T>Add trigger</T>
      </Button>
    );
  }
  return (
    <Select<EnvironmentId>
      value={null}
      onValueChange={(value) => {
        const target = installations.find((entry) => entry.health.environmentId === value);
        if (target) onAdd(target);
      }}
    >
      <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={gt`Add trigger on`}>
        <SelectValue>
          <span className="flex items-center gap-1">
            <PlusIcon aria-hidden className="size-3" />
            <T>Add trigger</T>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {installations.map((entry) => (
          <SelectItem
            key={entry.health.environmentId}
            value={entry.health.environmentId}
            label={entry.label}
          >
            <span className="flex min-w-0 items-center gap-2">
              <EnvironmentMachineIcon kind={entry.host?.machine ?? "server"} className="size-4" />
              <span className="truncate">{entry.label}</span>
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function installationState(
  entry: BotRowInstallation,
  issues: readonly { readonly cause: string; readonly state: string }[],
): {
  readonly label:
    | "offline"
    | "disconnected"
    | "denied"
    | "unseen"
    | "outdated"
    | "paused"
    | "blocked"
    | "failing"
    | "available"
    | "manual"
    | "unknown";
  readonly tone: string;
} {
  const has = (cause: string) => issues.some((issue) => issue.cause === cause);
  if (has("host_offline")) return { label: "offline", tone: "text-muted-foreground" };
  if (has("host_stale")) return { label: "disconnected", tone: "text-muted-foreground" };
  if (has("host_denied")) return { label: "denied", tone: "text-muted-foreground" };
  if (has("host_unseen")) return { label: "unseen", tone: "text-muted-foreground" };
  if (entry.host?.outdated) return { label: "outdated", tone: "text-warning-foreground" };
  if (!entry.health.bot.enabled) return { label: "paused", tone: "text-info-foreground" };
  if (has("policy_blocked")) return { label: "blocked", tone: "text-warning-foreground" };
  if (has("run_failed") || has("dispatch_failed"))
    return { label: "failing", tone: "text-warning-foreground" };
  if (has("data_unreported")) return { label: "unknown", tone: "text-muted-foreground" };
  return (entry.triggers ?? []).some((task) => task.enabled)
    ? { label: "available", tone: "text-success-foreground" }
    : { label: "manual", tone: "text-muted-foreground" };
}

/** One environment's installation; opens that environment's own editor when it can be edited. */
export function InstallationRow({
  entry,
  issues,
  name,
  onOpen,
}: {
  readonly entry: BotRowInstallation;
  /** The Bot's name there, when it differs from the entry above it. */
  readonly name?: string | undefined;
  readonly issues: readonly { readonly cause: string; readonly state: string }[];
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const state = installationState(entry, issues);
  const label = {
    offline: gt`Offline`,
    disconnected: gt`Disconnected · last-known settings`,
    denied: gt`No access`,
    unseen: gt`No data yet`,
    outdated: gt`Needs update`,
    paused: gt({ context: "Bot installation state" })`Paused`,
    blocked: gt`Blocked by policy`,
    failing: gt`Last run failed`,
    unknown: gt`No run data yet`,
    available: gt`Available`,
    manual: gt`On demand`,
  }[state.label];
  const detail = [name, entry.health.bot.modelSelection.model, entry.timeZone]
    .filter(Boolean)
    .join(" · ");
  const content = (
    <>
      <EnvironmentMachineIcon
        kind={entry.host?.machine ?? "server"}
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{entry.label}</span>
        {detail ? (
          <span className="block truncate text-xs text-muted-foreground">{detail}</span>
        ) : null}
      </span>
      <span className={cn("shrink-0 text-xs", state.tone)}>
        {label}
        {!entry.writable && entry.host?.connected && !entry.host.outdated
          ? ` · ${gt`View only`}`
          : ""}
      </span>
    </>
  );
  return entry.writable ? (
    <button
      type="button"
      onClick={onOpen}
      aria-label={gt`Edit ${{ name: entry.health.bot.name }} on ${{ host: entry.label }}`}
      className="flex w-full min-w-0 items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      {content}
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  ) : (
    <div className="flex min-w-0 items-center gap-3 px-4 py-2.5">{content}</div>
  );
}

function BotRunHistory({
  id,
  runs,
  failedHosts,
  showHost,
  busy,
  canRefresh,
  canLoadMore,
  onRefresh,
  onRetry,
  onMore,
}: {
  readonly id: string;
  readonly runs: readonly { readonly run: BotHistoryRow; readonly state: BotRunLiveState }[] | null;
  readonly failedHosts: readonly string[];
  readonly showHost: boolean;
  readonly busy: boolean;
  readonly canRefresh: boolean;
  readonly canLoadMore: boolean;
  readonly onRefresh: () => void;
  readonly onRetry: () => void;
  readonly onMore: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <div id={id} className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-foreground">
          <T>Run history</T>
        </p>
        <Button size="xs" variant="ghost" disabled={busy || !canRefresh} onClick={onRefresh}>
          <T>Refresh</T>
        </Button>
      </div>
      {failedHosts.length > 0 ? (
        <p
          role="alert"
          className="flex flex-wrap items-center gap-2 text-xs text-warning-foreground"
        >
          {gt`Couldn't load run history from ${{ hosts: failedHosts.join(", ") }}.`}
          <InlineButton tone="muted" disabled={busy} onClick={onRetry}>
            <T>Retry</T>
          </InlineButton>
        </p>
      ) : null}
      {runs === null ? (
        <p className="text-xs text-muted-foreground" role="status">
          <T>Loading run history…</T>
        </p>
      ) : runs.length === 0 ? (
        failedHosts.length > 0 ? null : (
          <p className="text-xs text-muted-foreground">
            <T>No runs yet.</T>
          </p>
        )
      ) : (
        <div className="divide-y divide-border/60">
          {runs.map(({ run, state }) => (
            <div
              className="space-y-1 py-2 text-xs first:pt-0 last:pb-0"
              key={`${run.environmentId}:${run.botId}:${run.messageId}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-muted-foreground">
                  <span
                    className={cn(
                      "font-medium",
                      isBotRunProblem(state.phase)
                        ? "text-destructive-foreground"
                        : state.phase === "needs_input"
                          ? "text-warning-foreground"
                          : state.active
                            ? "text-info-foreground"
                            : "text-foreground",
                    )}
                  >
                    {messages(botRunStatusLabel(state))}
                  </span>
                  {" · "}
                  <time dateTime={run.requestedAt}>
                    <PastRelativeLabel value={run.requestedAt} />
                  </time>
                  {` · ${showHost ? `${run.label} · ` : ""}${run.triggerName ?? (run.origin === "composer" ? gt`Direct message` : gt`Manual`)}`}
                </p>
                <ScheduledTaskThreadLink
                  environmentId={run.environmentId}
                  threadId={run.threadId}
                  messageId={run.messageId}
                />
              </div>
              {run.assignment ? (
                <p className="line-clamp-3 break-words text-foreground">{run.assignment}</p>
              ) : null}
              {isBotRunProblem(state.phase) || state.phase === "needs_input" ? (
                <p
                  className={cn(
                    "break-words",
                    state.phase === "needs_input"
                      ? "text-warning-foreground"
                      : "text-destructive-foreground",
                  )}
                >
                  {runProblemSummary(state, gt)}
                </p>
              ) : null}
              {run.mode === "fresh_session" ? (
                <p className="text-muted-foreground">
                  <T>Replies go to the current session.</T>
                </p>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {canLoadMore ? (
        <Button size="xs" variant="outline" disabled={busy} onClick={onMore}>
          <T>Load more</T>
        </Button>
      ) : null}
    </div>
  );
}

/** What went wrong and where to act on it; the thread holds the full transcript. */
function runProblemSummary(state: BotRunLiveState, gt: ReturnType<typeof useGT>): string {
  switch (state.phase) {
    case "needs_input":
      return gt`Open the thread to approve or answer, and the run continues.`;
    case "timed_out":
      return gt`Hit its time limit. Raise the limit in Settings, or open the thread to continue.`;
    case "interrupted":
      return gt`Stopped before it finished. Open the thread to continue it.`;
    default:
      return state.error
        ? gt`${{ error: state.error }} · Open the thread to retry or see details.`
        : gt`Open the thread to see what went wrong, then use Run once to try again.`;
  }
}

/** "just now", "5m ago": a run time is always in the past, even within the current minute tick. */
function PastRelativeLabel({ value }: { readonly value: string }) {
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Math.max(Date.parse(`${nowMinute}:00.000Z`), Date.parse(value));
  return formatRelativeTimeLabel(value, messages, nowMs);
}
