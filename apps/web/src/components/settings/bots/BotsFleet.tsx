import type { BotFleetView } from "@t3tools/client-runtime/bot-fleet";
import {
  botFleetRowAction,
  botLastSuccessAt,
  isBotActive,
  isBotAwaiting,
  type BotFleetRowAction,
} from "@t3tools/client-runtime/bot-fleet-rows";
import { isBotPinned, pinnedFleetBots } from "@t3tools/client-runtime/bot-preferences";
import { botWaitingRequest } from "@t3tools/client-runtime/bot-run-live";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotFleetWindow } from "@t3tools/contracts/botFleet";
import { plural, T, useGT, useMessages } from "gt-react";
import { BotIcon, ChevronRightIcon, InfoIcon, StarIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { cn } from "../../../lib/utils";
import { useBotPreferences } from "../../../state/botPreferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button, InlineButton } from "../../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../../ui/empty";
import { useOpenBotThread } from "../BotDirectory";
import { ScheduledRelativeLabel } from "../ScheduledRelativeLabel";
import { scheduledRelativeLabel } from "../scheduledTasksSettings.logic";
import { BotFleetChart, BotFleetWindowSelect } from "./BotFleetChart";
import {
  attentionBots,
  awaitingInstallations,
  BOT_STATUS_LABELS,
  BOT_STATUS_ORDER,
  BOT_STATUS_TONE,
  fleetNeedsUpdate,
  isHostLoading,
  issueSummary,
  loadingHostIds,
  primaryIssue,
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
import { BotHealthRing, BotHostIcons, BotsPane, BotsPaneHeader, BotStatusDot } from "./BotsParts";

const ATTENTION_PREVIEW = 4;
const LIST_PREVIEW = 3;

/**
 * Fleet, in the order a person acts on it: what needs them, what is running, what runs next, and
 * what already ran; run activity and health follow.
 */
export function BotsFleet({
  rows,
  view,
  hosts,
  summary,
  window,
  onWindowChange,
  onOpenBot,
  onConfigureBot,
  onRetryBot,
}: {
  readonly rows: readonly BotRow[];
  readonly view: BotFleetView;
  readonly hosts: readonly BotsHost[];
  readonly summary: RunSummary;
  readonly window: BotFleetWindow;
  readonly onWindowChange: (window: BotFleetWindow) => void;
  readonly onOpenBot: (logicalBotId: string) => void;
  /** Opens the Bot's settings, for a problem only a configuration change fixes. */
  readonly onConfigureBot: (logicalBotId: string) => void;
  /** Opens the Bot with Run once ready; never starts a run by itself. */
  readonly onRetryBot: (logicalBotId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const activityId = useId();
  const healthId = useId();
  const attentionId = useId();
  const pinnedId = useId();
  const { preferences, togglePin } = useBotPreferences();
  const [filter, setFilter] = useState<BotStatus | null>(null);
  const [explain, setExplain] = useState(false);
  const [allAttention, setAllAttention] = useState(false);
  const [fullSchedule, setFullSchedule] = useState(false);
  const [moreResults, setMoreResults] = useState(false);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const reconnect = useAtomCommand(environmentCatalog.retryNow);
  const openThread = useOpenBotThread();
  const waitingDetail = (row: BotRow, awaiting: readonly { environmentId: EnvironmentId }[]) => {
    const hosts = awaiting.map((entry) => labelFor(entry.environmentId)).join(", ");
    return botWaitingRequest(row.health) === "input"
      ? `${gt`Waiting for input`} · ${hosts}`
      : gt`Waiting for approval on ${{ hosts }}`;
  };
  const lastSuccess = (row: BotRow) => {
    const at = botLastSuccessAt(row.health);
    return at === null
      ? gt`No successful run yet`
      : gt`Last success ${{ when: scheduledRelativeLabel(at, nowMs, messages) }}`;
  };
  const actionLabel = (action: BotFleetRowAction) => {
    switch (action.kind) {
      case "open_request":
        return gt`Open chat`;
      case "reconnect":
        return gt({ context: "verb, reconnect an environment" })`Reconnect`;
      case "open_settings":
        return gt({ context: "verb, open a Bot's settings" })`Settings`;
      case "retry":
        return gt({ context: "verb, prepare to run a failed Bot again" })`Retry…`;
    }
  };
  const runAction = (row: BotRow, action: BotFleetRowAction) => {
    switch (action.kind) {
      // A run its host names as the only one waiting opens straight to its request; anything less
      // certain (several waiting, an older host) opens the Overview, which finds it from history.
      case "open_request":
        return action.target === null ? onOpenBot(row.logicalBotId) : openThread(action.target);
      case "reconnect":
        return void reconnect(action.environmentId);
      case "open_settings":
        return onConfigureBot(row.logicalBotId);
      case "retry":
        return onRetryBot(row.logicalBotId);
    }
  };

  const pinFor = (row: BotRow) => ({
    pinned: isBotPinned(preferences, row.logicalBotId),
    onToggle: () => togglePin(row.logicalBotId),
  });
  const statusRow = (row: BotRow) => {
    const issue = primaryIssue(row.health.issues, loadingIds);
    const awaiting = awaitingInstallations(row.health);
    const action = botFleetRowAction(row.health, issue);
    return (
      <FleetAttentionRow
        key={row.logicalBotId}
        row={row}
        // The status word is in the summary's tone and for screen readers; the summary
        // already says it in a sentence, so it is not printed twice.
        summaryClassName={
          isBotAwaiting(row.health)
            ? BOT_STATUS_TONE.degraded.text
            : BOT_STATUS_TONE[row.status].text
        }
        statusLabel={awaiting.length > 0 ? gt`Waiting` : messages(BOT_STATUS_LABELS[row.status])}
        summary={
          awaiting.length > 0
            ? waitingDetail(row, awaiting)
            : issue
              ? issueSummary(issue, labelFor(issue.environmentId), messages)
              : messages(BOT_STATUS_LABELS[row.status])
        }
        meta={lastSuccess(row)}
        action={
          action === null
            ? null
            : { label: actionLabel(action), onPress: () => runAction(row, action) }
        }
        pin={pinFor(row)}
        onOpen={() => onOpenBot(row.logicalBotId)}
      />
    );
  };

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
  // A pinned Bot already listed in Needs attention stays there, with its action, not twice.
  const pinned = pinnedFleetBots(
    rows,
    preferences,
    new Set(shownAttention.map((row) => row.logicalBotId)),
  );
  const triggersFor = (environmentId: EnvironmentId, botId: string) =>
    rows
      .flatMap((row) => row.installations)
      .find((entry) => entry.health.environmentId === environmentId && entry.health.botId === botId)
      ?.triggers;
  // A run waiting on the user leads Needs attention, so Active lists only runs making progress.
  const running = rows.filter((row) => isBotActive(row.health));
  const upcoming = upcomingRuns(
    rows.filter((row) => !row.health.paused).map((row) => row.health),
    triggersFor,
  );
  const rowById = new Map(rows.map((row) => [row.logicalBotId, row]));
  const scheduleLimit = fullSchedule ? upcoming.length : LIST_PREVIEW;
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
          <ul className="mt-1 divide-y divide-border/50">{shownAttention.map(statusRow)}</ul>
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

      {pinned.length > 0 ? (
        <BotsPane aria-labelledby={pinnedId} className="py-3 lg:col-span-2">
          <BotsPaneHeader id={pinnedId} title={<T>Pinned</T>} />
          <ul className="mt-1 divide-y divide-border/50">{pinned.map(statusRow)}</ul>
        </BotsPane>
      ) : null}

      <BotsPane>
        <BotsPaneHeader title={<T>Active</T>} />
        {running.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            {anyLoading ? <T>Checking environments…</T> : <T>Nothing is running.</T>}
          </p>
        ) : (
          <ul className="mt-1 divide-y divide-border/50">
            {running.map((row) => (
              <FleetListItem
                key={`run:${row.logicalBotId}`}
                row={row}
                detail={row.installations
                  .filter((entry) => entry.health.runs.active > 0 || entry.health.runs.queued > 0)
                  .map((entry) => entry.label)
                  .join(", ")}
                trailing={
                  row.health.runs.active > 0 ? (
                    <span className="text-info-foreground">
                      <T>Running</T>
                    </span>
                  ) : (
                    <T>Queued</T>
                  )
                }
                pin={pinFor(row)}
                onOpen={() => onOpenBot(row.logicalBotId)}
              />
            ))}
          </ul>
        )}
      </BotsPane>

      <BotsPane>
        <BotsPaneHeader title={<T>Upcoming</T>} />
        <ul className="mt-1 divide-y divide-border/50">
          {upcoming.slice(0, scheduleLimit).map((entry) => {
            const row = rowById.get(entry.logicalBotId);
            return row ? (
              <FleetListItem
                key={`next:${entry.environmentId}:${entry.task.id}:${entry.at}`}
                row={row}
                detail={`${entry.task.title} · ${labelFor(entry.environmentId)}`}
                trailing={<ScheduledRelativeLabel value={entry.at} />}
                pin={pinFor(row)}
                onOpen={() => onOpenBot(row.logicalBotId)}
              />
            ) : null;
          })}
        </ul>
        {upcoming.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            <T>No runs are scheduled. Bots without triggers run on demand.</T>
          </p>
        ) : null}
        {upcoming.length > LIST_PREVIEW ? (
          <InlineButton
            tone="muted"
            className="mt-2"
            onClick={() => setFullSchedule(!fullSchedule)}
          >
            {fullSchedule ? <T>Show less</T> : <T>Full schedule</T>}
          </InlineButton>
        ) : null}
      </BotsPane>

      <BotsPane className="lg:col-span-2">
        <BotsPaneHeader title={<T>Recent results</T>} />
        <ul className="mt-1 divide-y divide-border/50">
          {(moreResults ? recent : recent.slice(0, LIST_PREVIEW)).map(({ row, latest }) => {
            const succeeded = latest.outcome === "completed";
            return (
              <FleetListItem
                key={`recent:${row.logicalBotId}`}
                row={row}
                detail={
                  <>
                    <span
                      className={
                        succeeded
                          ? "text-success-foreground"
                          : latest.outcome === "interrupted" || latest.outcome === "cancelled"
                            ? undefined
                            : "text-destructive-foreground"
                      }
                    >
                      {runOutcomeLabel(latest.outcome, messages)}
                    </span>
                    {` · ${labelFor(latest.environmentId)}`}
                    {/* The latest run is the last success when it completed; say it only when not. */}
                    {succeeded ? null : ` · ${lastSuccess(row)}`}
                  </>
                }
                trailing={<ScheduledRelativeLabel value={latest.occurredAt} />}
                pin={pinFor(row)}
                onOpen={() => onOpenBot(row.logicalBotId)}
              />
            );
          })}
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
                    // Needs attention sits above the charts, so bring the filtered list into view.
                    document
                      .getElementById(attentionId)
                      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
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
    </div>
  );
}

const ROW_HOVER = "relative rounded-md hover:bg-accent/40 has-[>button:focus-visible]:bg-accent/40";
const ROW_OPEN =
  "flex min-w-0 flex-1 items-center gap-3 text-left text-sm outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset";

interface FleetPin {
  readonly pinned: boolean;
  readonly onToggle: () => void;
}

/** Pins the Bot to the Fleet's Pinned group and the composer's Bot list; sits above the row. */
function FleetPinToggle({ pin, name }: { readonly pin: FleetPin; readonly name: string }) {
  const gt = useGT();
  return (
    <button
      type="button"
      data-fleet-pin
      aria-pressed={pin.pinned}
      aria-label={pin.pinned ? gt`Unpin ${{ name }}` : gt`Pin ${{ name }}`}
      className={cn(
        "relative z-10 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        pin.pinned && "text-warning-foreground",
      )}
      onClick={pin.onToggle}
    >
      <StarIcon aria-hidden className={cn("size-3.5", pin.pinned && "fill-current")} />
    </button>
  );
}

/** The whole row opens the Bot; its pin sits above the row's hit area. */
function FleetListItem({
  row,
  detail,
  trailing,
  pin,
  onOpen,
}: {
  readonly row: BotRow;
  readonly detail: ReactNode;
  readonly trailing: ReactNode;
  readonly pin: FleetPin;
  readonly onOpen: () => void;
}) {
  return (
    <li className={cn(ROW_HOVER, "flex items-center gap-2 px-1.5 py-2.5")}>
      <button type="button" onClick={onOpen} className={ROW_OPEN}>
        <BotHostIcons installations={row.installations} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-foreground">{row.name}</span>
          <span className="block truncate text-xs text-muted-foreground">{detail}</span>
        </span>
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{trailing}</span>
      </button>
      <FleetPinToggle pin={pin} name={row.name} />
    </li>
  );
}

/**
 * The whole row opens the Bot; its pin and one action sit above the row's hit area so a click on
 * them never also opens the Bot.
 */
function FleetAttentionRow({
  row,
  statusLabel,
  summary,
  summaryClassName,
  meta,
  action,
  pin,
  onOpen,
}: {
  readonly row: BotRow;
  readonly statusLabel: string;
  readonly summary: string;
  readonly summaryClassName: string;
  readonly meta: string;
  readonly action: { readonly label: string; readonly onPress: () => void } | null;
  readonly pin: FleetPin;
  readonly onOpen: () => void;
}) {
  return (
    <li className={cn(ROW_HOVER, "flex items-center gap-2 px-1.5 py-2")}>
      <button type="button" onClick={onOpen} className={ROW_OPEN}>
        <BotHostIcons installations={row.installations} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-foreground">
            {row.name}
            <span className="sr-only">{`, ${statusLabel}`}</span>
          </span>
          <span className={cn("block truncate text-xs", summaryClassName)}>{summary}</span>
          <span className="block truncate text-xs text-muted-foreground">{meta}</span>
        </span>
      </button>
      <FleetPinToggle pin={pin} name={row.name} />
      {action === null ? (
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <Button
          size="xs"
          variant="outline"
          className="relative z-10 shrink-0"
          aria-label={`${action.label} · ${row.name}`}
          onClick={action.onPress}
        >
          {action.label}
        </Button>
      )}
    </li>
  );
}
