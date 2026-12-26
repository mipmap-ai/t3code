import {
  botMutationView,
  type BotMutationDestination,
  type BotMutationHold,
  type BotMutationPlannedStep,
} from "@t3tools/client-runtime/bot-mutations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationRejection } from "@t3tools/contracts/botFleet";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { cn } from "../../../lib/utils";
import { browserBotMutationStore, type BotMutationEntry } from "../../../state/botMutationStore";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import {
  canCorrect,
  hasUnresolved,
  planKind,
  stepStatus,
  type BotStepStatus,
} from "./botMutations.logic";
import { BotsPane, BotsPaneHeader } from "./BotsParts";

/**
 * Per host, per step outcome of one reviewed Bot change, with retry of unresolved steps only.
 * Trigger titles show only for hosts in the current scope; values never show.
 */
export function BotMutationProgress({
  entry,
  title,
  destinations,
  environmentLabel,
  onRetry,
  onCorrect,
  onDiscarded,
}: {
  readonly entry: BotMutationEntry;
  readonly title: string;
  readonly destinations: readonly BotMutationDestination[];
  readonly environmentLabel: (environmentId: EnvironmentId) => string;
  readonly onRetry: () => void;
  /** Opens a new review for what was refused; absent when this change cannot be corrected here. */
  readonly onCorrect?: (() => void) | undefined;
  readonly onDiscarded?: (() => void) | undefined;
}) {
  const gt = useGT();
  const headingId = useId();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const { progress, credentials, running } = entry;
  const view = botMutationView(progress, destinations, credentials);
  const inScope = new Set(destinations.map((destination) => destination.environmentId));
  const kind = planKind(progress.plan);
  const correctable = canCorrect(view) && onCorrect !== undefined;
  // Refused steps wait for a new review until nothing here is left to send or to answer.
  const correctLater = view.needsReview && onCorrect !== undefined && hasUnresolved(view);
  const mirrorHosts = new Map<string, number>();
  for (const host of progress.plan.hosts)
    for (const step of host.steps)
      if (host.cloudAny && step.match !== undefined)
        mirrorHosts.set(step.match, (mirrorHosts.get(step.match) ?? 0) + 1);
  const settled = view.hosts.filter((host) =>
    host.steps.every(({ state }) => state.kind === "applied"),
  ).length;
  const anyApplied = view.hosts.some((host) =>
    host.steps.some(({ state }) => state.kind === "applied"),
  );

  const summary = running
    ? gt`Saving…`
    : entry.saveFailed
      ? gt`Progress could not be saved on this device, so nothing more was sent.`
      : view.needsReview
        ? gt`${{ done: settled }} of ${{ total: view.hosts.length }} environments done. Some steps need your attention.`
        : view.retryable
          ? gt`${{ done: settled }} of ${{ total: view.hosts.length }} environments done. Retry sends only the unfinished steps.`
          : gt`${{ done: settled }} of ${{ total: view.hosts.length }} environments done. Waiting for the environments below.`;

  return (
    <BotsPane aria-labelledby={headingId} aria-busy={running}>
      <BotsPaneHeader id={headingId} title={title} />
      <p role="status" className="mt-1 text-xs text-muted-foreground">
        {summary}
        {entry.recovered && !running ? ` ${gt`Recovered after a restart.`}` : ""}
      </p>
      <ul className="mt-3 space-y-3">
        {view.hosts.map((host) => {
          const planned = progress.plan.hosts.find(
            (entry) => entry.environmentId === host.environmentId,
          );
          const visible = inScope.has(host.environmentId);
          return (
            <li key={host.environmentId} className="min-w-0">
              <p className="truncate text-sm font-medium text-foreground">
                {environmentLabel(host.environmentId)}
              </p>
              <ul className="mt-1 space-y-1.5">
                {host.steps.map((step) => {
                  const plannedStep = planned?.steps.find(
                    (entry) => entry.operationId === step.operationId,
                  );
                  const status = stepStatus(step, running);
                  return (
                    <li
                      key={step.operationId}
                      className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs"
                    >
                      <span className="min-w-0 truncate text-foreground">
                        {plannedStep ? stepLabel(gt, plannedStep, visible) : step.key}
                        {plannedStep?.match !== undefined &&
                        (mirrorHosts.get(plannedStep.match) ?? 0) > 1
                          ? ` · ${gt`cloud mirror`}`
                          : ""}
                      </span>
                      <span className={cn("min-w-0", statusTone(status))}>
                        {statusText(gt, status, plannedStep?.step.type ?? step.type)}
                      </span>
                      {/* A mismatched mirror keeps its input, so either secret can be entered again. */}
                      {status.kind === "held" &&
                      (status.hold === "needs_credential" || status.hold === "mirror_mismatch") &&
                      plannedStep?.credential &&
                      visible &&
                      !running ? (
                        <SecretEntry
                          label={
                            status.hold === "mirror_mismatch"
                              ? gt`New signing secret for ${{ host: environmentLabel(host.environmentId) }}`
                              : gt`Signing secret for ${{ host: environmentLabel(host.environmentId) }}`
                          }
                          onSubmit={(secret) =>
                            browserBotMutationStore().setCredential(
                              progress.plan.planId,
                              step.operationId,
                              { secret },
                            )
                          }
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}
      </ul>
      {correctLater && !running ? (
        <p className="mt-2 text-xs text-muted-foreground">
          <T>
            Finish the unfinished steps first: retry them, or enter what they ask for. Then fix what
            was refused.
          </T>
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {view.retryable || entry.saveFailed ? (
          <Button size="xs" disabled={running} onClick={onRetry}>
            {kind === "remove" ? <T>Retry removal</T> : <T>Retry unfinished steps</T>}
          </Button>
        ) : null}
        {correctable ? (
          <Button size="xs" variant="outline" disabled={running} onClick={onCorrect}>
            <T>Fix and review again</T>
          </Button>
        ) : null}
        {confirmDiscard ? (
          <>
            <Button
              size="xs"
              variant="destructive"
              disabled={running}
              onClick={() => {
                void browserBotMutationStore()
                  .discard(progress.plan.planId)
                  .then(() => onDiscarded?.());
              }}
            >
              <T>Stop tracking</T>
            </Button>
            <Button size="xs" variant="outline" onClick={() => setConfirmDiscard(false)}>
              <T>Cancel</T>
            </Button>
            <span className="text-xs text-muted-foreground">
              {anyApplied ? (
                <T>Steps already saved stay saved. Unfinished steps are not sent.</T>
              ) : (
                <T>Unfinished steps are not sent.</T>
              )}
            </span>
          </>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={running}
            onClick={() => setConfirmDiscard(true)}
          >
            <T>Discard</T>
          </Button>
        )}
      </div>
    </BotsPane>
  );
}

function SecretEntry({
  label,
  onSubmit,
}: {
  readonly label: string;
  readonly onSubmit: (secret: string) => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState("");
  return (
    <form
      className="flex w-full items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const secret = value.trim();
        if (secret) onSubmit(secret);
        setValue("");
      }}
    >
      <Input
        type="password"
        size="sm"
        autoComplete="off"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        className="max-w-64"
      />
      <Button size="xs" variant="outline" type="submit" disabled={!value.trim()}>
        {gt`Use for this step`}
      </Button>
    </form>
  );
}

type Translate = ReturnType<typeof useGT>;

function stepLabel(gt: Translate, planned: BotMutationPlannedStep, visible: boolean): string {
  const { step } = planned;
  switch (step.type) {
    case "createBot":
      return gt`Create Bot (paused)`;
    case "deleteBot":
      return gt`Remove Bot and its triggers here`;
    case "deleteTrigger":
      return gt`Remove trigger`;
    case "upsertTrigger":
      if (!visible)
        return step.expectedTriggerRevision === null ? gt`Add trigger` : gt`Update trigger`;
      return step.expectedTriggerRevision === null
        ? gt`Add trigger “${{ title: step.trigger.title }}”`
        : gt`Update trigger “${{ title: step.trigger.title }}”`;
  }
}

function statusTone(status: BotStepStatus) {
  switch (status.kind) {
    case "applied":
      return "text-success-foreground";
    case "conflict":
    case "rejected":
    case "blocked":
      return "text-destructive-foreground";
    case "uncertain":
    case "held":
      return "text-warning-foreground";
    default:
      return "text-muted-foreground";
  }
}

function rejectionText(gt: Translate, reason: BotMutationRejection, message: string) {
  switch (reason) {
    case "not_found":
      return gt`It no longer exists here.`;
    case "foreign":
      return gt`It belongs to another Bot or is a standalone task.`;
    case "already_exists":
      return gt`A Bot with this ID already exists here.`;
    case "unsupported_version":
      return gt`This environment needs an update for this change.`;
    case "operation_reused":
      return gt`This change was already used for a different request.`;
    case "refused":
      return message || gt`This environment refused the change.`;
  }
}

function holdText(gt: Translate, hold: BotMutationHold) {
  switch (hold) {
    case "unavailable":
      return gt`Not sent: outside the current filter or no longer available.`;
    case "offline":
      return gt`Waiting for this environment to reconnect.`;
    case "denied":
      return gt`Not sent: you can't edit Bots here.`;
    case "unsupported":
      return gt`Not sent: this environment needs an update.`;
    case "parent":
      return gt`Waits for the Bot to be created here.`;
    case "needs_credential":
      return gt`Enter this environment's signing secret to send it.`;
    case "mirror_mismatch":
      return gt`Signing secrets for this mirrored trigger differ between environments. Enter the same secret again where it is wrong.`;
  }
}

function statusText(gt: Translate, status: BotStepStatus, type: string): string {
  switch (status.kind) {
    case "applied":
      return type === "deleteBot" || type === "deleteTrigger"
        ? gt`Removed`
        : status.cloudUnverified
          ? gt`Saved here · cloud sync not confirmed yet`
          : gt`Saved`;
    case "conflict":
      return status.target === "bot"
        ? gt`Not saved: the Bot changed here since you reviewed it.`
        : gt`Not saved: this trigger changed here since you reviewed it.`;
    case "rejected":
      return `${gt`Not saved:`} ${rejectionText(gt, status.reason, status.message)}`;
    case "blocked":
      return gt`Not sent: the Bot wasn't created here.`;
    case "sending":
      return gt`Sending…`;
    case "not_sent":
      return gt`Not sent yet`;
    case "uncertain":
      return gt`Sent, but no answer arrived. Retry checks it without repeating the change.`;
    case "held":
      return status.uncertain
        ? `${gt`Sent, but no answer arrived.`} ${holdText(gt, status.hold)}`
        : holdText(gt, status.hold);
  }
}
