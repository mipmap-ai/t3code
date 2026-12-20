import type { BotFleetView } from "@t3tools/client-runtime/bot-fleet";
import type { BotFleetWindow, EnvironmentId } from "@t3tools/contracts";
import { plural, T, useGT, useMessages } from "gt-react";
import { BotIcon, ChevronRightIcon, InfoIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { InlineButton } from "../../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../../ui/empty";
import { ScheduledRelativeLabel } from "../ScheduledRelativeLabel";
import { BotFleetChart, BotFleetWindowSelect } from "./BotFleetChart";
import {
  attentionBots,
  BOT_STATUS_LABELS,
  BOT_STATUS_ORDER,
  fleetNeedsUpdate,
  isHostLoading,
  issueSummary,
  loadingHostIds,
  primaryIssue,
  runningInstallations,
  runOutcomeLabel,
  runsPartial,
  settledCount,
  statusCounts,
  upcomingRuns,
  type BotRow,
  type BotsHost,
  type BotStatus,
  type RunSummary,
} from "./botsFleet.logic";
import {
  BotHealthRing,
  BotHostIcons,
  BotsPane,
  BotsPaneHeader,
  BotStatusDot,
  BotStatusText,
} from "./BotsParts";

const ATTENTION_PREVIEW = 4;
const LIST_PREVIEW = 3;

/** Fleet: run activity, health, what needs a decision, and what runs next. */
export function BotsFleet({
  rows,
  view,
  hosts,
  summary,
  window,
  onWindowChange,
  onOpenBot,
}: {
  readonly rows: readonly BotRow[];
  readonly view: BotFleetView;
  readonly hosts: readonly BotsHost[];
  readonly summary: RunSummary;
  readonly window: BotFleetWindow;
  readonly onWindowChange: (window: BotFleetWindow) => void;
  readonly onOpenBot: (logicalBotId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const activityId = useId();
  const healthId = useId();
  const attentionId = useId();
  const [filter, setFilter] = useState<BotStatus | null>(null);
  const [explain, setExplain] = useState(false);
  const [allAttention, setAllAttention] = useState(false);
  const [fullSchedule, setFullSchedule] = useState(false);
  const [moreResults, setMoreResults] = useState(false);

  const labelFor = (environmentId: EnvironmentId) =>
    hosts.find((host) => host.environmentId === environmentId)?.label ??
    gt`Unavailable environment`;
  const loadingHosts = view.hosts.filter(isHostLoading);
  const anyLoading = loadingHosts.length > 0;
  const loadingIds = loadingHostIds(view);

  if (rows.length === 0 && !anyLoading) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <BotIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>No Bots yet</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>No Bots match the selected environments and project.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const counts = statusCounts(rows.map((row) => row.status));
  const reporting = view.hosts.filter((host) => host.reach === "live").length;
  const attention =
    filter === null ? attentionBots(rows) : rows.filter((row) => row.status === filter);
  const shownAttention = allAttention ? attention : attention.slice(0, ATTENTION_PREVIEW);
  const triggersFor = (environmentId: EnvironmentId, botId: string) =>
    rows
      .flatMap((row) => row.installations)
      .find((entry) => entry.health.environmentId === environmentId && entry.health.botId === botId)
      ?.triggers;
  const running = rows.flatMap((row) => {
    const where = runningInstallations(row.health);
    return where.length > 0 ? [{ row, where }] : [];
  });
  const upcoming = upcomingRuns(
    rows.filter((row) => !row.health.paused).map((row) => row.health),
    triggersFor,
  );
  const rowById = new Map(rows.map((row) => [row.logicalBotId, row]));
  const scheduleLimit = fullSchedule ? upcoming.length : Math.max(0, LIST_PREVIEW - running.length);
  const recent = rows
    .flatMap((row) =>
      row.health.evidence.latest ? [{ row, latest: row.health.evidence.latest }] : [],
    )
    .toSorted(
      (left, right) => Date.parse(right.latest.occurredAt) - Date.parse(left.latest.occurredAt),
    );
  const coverageNotes = view.hosts.flatMap((host) => {
    const label = labelFor(host.environmentId);
    if (isHostLoading(host)) return [];
    switch (host.reach) {
      case "stale":
        return [gt`${{ label }} is disconnected · showing its last-known Bots`];
      case "offline":
        return [gt`${{ label }} is offline`];
      case "denied":
        return [gt`You do not have access to ${{ label }}`];
      case "unseen":
        return [gt`No data from ${{ label }} yet`];
      case "live":
        return host.fleetVersion === null ? [gt`${{ label }} needs an update to report runs`] : [];
    }
  });
  const partialRuns = runsPartial(summary, rows.length, anyLoading);
  const runTotal = settledCount(summary.total, anyLoading);
  const botTotal = settledCount(rows.length, anyLoading);
  const affected = settledCount(attention.length, anyLoading);

  return (
    <div className="grid gap-3 lg:grid-cols-[1.25fr_1fr]">
      <BotsPane aria-labelledby={activityId}>
        <BotsPaneHeader
          id={activityId}
          title={<T>Run activity</T>}
          action={<BotFleetWindowSelect value={window} onChange={onWindowChange} />}
        />
        <div className="mt-1.5 flex flex-wrap items-baseline gap-x-4 gap-y-1">
          {runTotal !== null ? (
            <span className="flex items-baseline gap-1.5">
              <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
                {runTotal.toLocaleString()}
              </span>
              <span className="text-xs text-muted-foreground">
                {gt`${plural({ count: runTotal }, { "=1": "run", other: "runs" })}`}
              </span>
            </span>
          ) : null}
          {summary.completionRate !== null ? (
            <span className="text-xs text-success-foreground tabular-nums">
              {gt`${{ rate: (summary.completionRate * 100).toFixed(1) }}% completed`}
            </span>
          ) : partialRuns ? (
            <span className="text-xs text-warning-foreground">
              <T>Partial data · completion rate unavailable</T>
            </span>
          ) : null}
        </div>
        <BotFleetChart
          summary={summary}
          timeline={view.timeline}
          loading={anyLoading}
          empty={
            fleetNeedsUpdate(view.hosts) ? (
              <T>Update your environments to see run activity.</T>
            ) : (
              <T>No run activity for this window.</T>
            )
          }
        />
      </BotsPane>

      <BotsPane aria-labelledby={healthId}>
        <BotsPaneHeader
          id={healthId}
          title={<T>Bot health</T>}
          action={
            <InlineButton tone="muted" aria-expanded={explain} onClick={() => setExplain(!explain)}>
              <T>How it works</T>
            </InlineButton>
          }
        />
        <div className="mt-4 flex items-center gap-5">
          <BotHealthRing
            counts={counts}
            total={rows.length}
            label={
              botTotal === null ? (
                <span className="text-xs text-muted-foreground">
                  <T>Checking…</T>
                </span>
              ) : (
                <>
                  <span className="text-2xl font-semibold tabular-nums text-foreground">
                    {botTotal}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {gt`${plural({ count: botTotal }, { "=1": "Bot", other: "Bots" })}`}
                  </span>
                </>
              )
            }
          />
          <div className="min-w-0 flex-1" role="group" aria-label={gt`Filter by health`}>
            {BOT_STATUS_ORDER.map((status) =>
              counts[status] === 0 && (status === "paused" || status === "checking") ? null : (
                <button
                  key={status}
                  type="button"
                  aria-pressed={filter === status}
                  onClick={() => {
                    setFilter(filter === status ? null : status);
                    setAllAttention(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent"
                >
                  <BotStatusDot status={status} />
                  <span className="min-w-0 flex-1 truncate">
                    {messages(BOT_STATUS_LABELS[status])}
                  </span>
                  <span className="tabular-nums text-foreground">
                    {botTotal === null ? null : counts[status]}
                  </span>
                </button>
              ),
            )}
          </div>
        </div>
        <p className="mt-3 text-xs text-muted-foreground" role={anyLoading ? "status" : undefined}>
          {anyLoading
            ? gt`Checking ${{ hosts: loadingHosts.map((host) => labelFor(host.environmentId)).join(", ") }}…`
            : view.hosts.length === 1
              ? reporting === 1
                ? gt`1 environment reporting`
                : gt`No environments reporting`
              : gt`${{ reporting }} of ${{ total: view.hosts.length }} environments reporting`}
        </p>
      </BotsPane>

      {explain ? (
        <BotsPane className="text-xs leading-relaxed text-muted-foreground lg:col-span-2">
          <T>
            Each Bot counts once, however many environments run it. Blocked means a job cannot run
            anywhere it is allowed to. Degraded means reduced capacity or a recent failure. Unknown
            means an environment has not reported enough to tell. Paused is a choice, not a problem.
            Completion measures whether runs finished, not whether their work landed.
          </T>
        </BotsPane>
      ) : null}

      {coverageNotes.length > 0 || partialRuns ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/20 px-3.5 py-2.5 text-xs text-muted-foreground lg:col-span-2"
          role="note"
        >
          <InfoIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <p>
            <span className="font-medium text-foreground">
              <T>Partial data</T>
            </span>
            {" · "}
            {[
              ...coverageNotes,
              ...(partialRuns && coverageNotes.length === 0
                ? [gt`Some run counts are incomplete`]
                : []),
            ].join(" · ")}
          </p>
        </div>
      ) : null}

      <BotsPane aria-labelledby={attentionId} className="py-3 lg:col-span-2">
        <BotsPaneHeader
          id={attentionId}
          title={filter === null ? <T>Needs attention</T> : messages(BOT_STATUS_LABELS[filter])}
          action={
            filter === null ? (
              affected === null ? null : (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {gt`${{ count: affected }} affected`}
                </span>
              )
            ) : (
              <InlineButton tone="muted" onClick={() => setFilter(null)}>
                <T>Clear filter</T>
              </InlineButton>
            )
          }
        />
        {shownAttention.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            {anyLoading ? (
              <T>Checking environments…</T>
            ) : filter === null ? (
              <T>Nothing needs attention.</T>
            ) : (
              <T>No Bots in this group.</T>
            )}
          </p>
        ) : (
          <ul className="mt-1 divide-y divide-border/50">
            {shownAttention.map((row) => {
              const issue = primaryIssue(row.health.issues, loadingIds);
              return (
                <li key={row.logicalBotId}>
                  <button
                    type="button"
                    onClick={() => onOpenBot(row.logicalBotId)}
                    className="group grid w-full grid-cols-[5.5rem_minmax(0,1fr)_1rem] items-center gap-x-3 gap-y-0.5 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:grid-cols-[5.5rem_minmax(7rem,1fr)_3fr_1rem]"
                  >
                    <BotStatusText status={row.status} className="text-xs" />
                    <span className="flex min-w-0 items-center gap-2">
                      <BotHostIcons installations={row.installations} />
                      <span className="truncate font-medium text-foreground">{row.name}</span>
                    </span>
                    <span className="col-start-2 min-w-0 truncate text-xs text-muted-foreground group-hover:text-foreground sm:col-start-auto">
                      {issue
                        ? issueSummary(issue, labelFor(issue.environmentId), messages)
                        : messages(BOT_STATUS_LABELS[row.status])}
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="col-start-3 row-start-1 size-4 text-muted-foreground sm:col-start-4"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {attention.length > ATTENTION_PREVIEW ? (
          <InlineButton
            tone="muted"
            className="mt-1"
            onClick={() => setAllAttention(!allAttention)}
          >
            {allAttention ? <T>Show less</T> : gt`Show all ${{ count: attention.length }}`}
          </InlineButton>
        ) : null}
      </BotsPane>

      <BotsPane>
        <BotsPaneHeader title={<T>Now and next</T>} />
        <ul className="mt-1 divide-y divide-border/50">
          {running.map(({ row, where }) => (
            <FleetListItem
              key={`run:${row.logicalBotId}`}
              row={row}
              detail={gt`Running on ${{ hosts: where.map((entry) => labelFor(entry.environmentId)).join(", ") }}`}
              trailing={
                <span className="text-info-foreground">
                  <T>Running</T>
                </span>
              }
              onOpen={onOpenBot}
            />
          ))}
          {upcoming.slice(0, scheduleLimit).map((entry) => {
            const row = rowById.get(entry.logicalBotId);
            return row ? (
              <FleetListItem
                key={`next:${entry.environmentId}:${entry.task.id}:${entry.at}`}
                row={row}
                detail={`${entry.task.title} · ${labelFor(entry.environmentId)}`}
                trailing={<ScheduledRelativeLabel value={entry.at} />}
                onOpen={onOpenBot}
              />
            ) : null;
          })}
        </ul>
        {running.length === 0 && upcoming.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            <T>No runs are scheduled. Bots without triggers run on demand.</T>
          </p>
        ) : null}
        {upcoming.length > scheduleLimit || fullSchedule ? (
          <InlineButton
            tone="muted"
            className="mt-2"
            onClick={() => setFullSchedule(!fullSchedule)}
          >
            {fullSchedule ? <T>Show less</T> : <T>Full schedule</T>}
          </InlineButton>
        ) : null}
      </BotsPane>

      <BotsPane>
        <BotsPaneHeader title={<T>Recent results</T>} />
        <ul className="mt-1 divide-y divide-border/50">
          {(moreResults ? recent : recent.slice(0, LIST_PREVIEW)).map(({ row, latest }) => (
            <FleetListItem
              key={`recent:${row.logicalBotId}`}
              row={row}
              detail={
                <>
                  <span
                    className={
                      latest.outcome === "completed"
                        ? "text-success-foreground"
                        : latest.outcome === "interrupted" || latest.outcome === "cancelled"
                          ? undefined
                          : "text-destructive-foreground"
                    }
                  >
                    {runOutcomeLabel(latest.outcome, messages)}
                  </span>
                  {` · ${labelFor(latest.environmentId)}`}
                </>
              }
              trailing={<ScheduledRelativeLabel value={latest.occurredAt} />}
              onOpen={onOpenBot}
            />
          ))}
        </ul>
        {recent.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            {anyLoading ? <T>Loading results…</T> : <T>No recorded runs yet.</T>}
          </p>
        ) : null}
        {recent.length > LIST_PREVIEW ? (
          <InlineButton tone="muted" className="mt-2" onClick={() => setMoreResults(!moreResults)}>
            {moreResults ? <T>Show less</T> : <T>More results</T>}
          </InlineButton>
        ) : null}
      </BotsPane>
    </div>
  );
}

function FleetListItem({
  row,
  detail,
  trailing,
  onOpen,
}: {
  readonly row: BotRow;
  readonly detail: ReactNode;
  readonly trailing: ReactNode;
  readonly onOpen: (logicalBotId: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(row.logicalBotId)}
        className="flex w-full items-center gap-3 py-2.5 text-left text-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <BotHostIcons installations={row.installations} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-foreground">{row.name}</span>
          <span className="block truncate text-xs text-muted-foreground">{detail}</span>
        </span>
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{trailing}</span>
      </button>
    </li>
  );
}
