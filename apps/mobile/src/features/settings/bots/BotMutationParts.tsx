import type {
  BotMutationHold,
  BotMutationPlannedStep,
  BotMutationStepState,
} from "@t3tools/client-runtime/bot-mutations";
import {
  formatBotIntervalSummary,
  formatBotTriggerForecastSlot,
} from "@t3tools/client-runtime/bot-trigger-draft";
import type { BotTriggerPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { BotMutationRejected } from "@t3tools/contracts/botFleet";
import type { ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import { useGT, useLocale, useMessages } from "gt-react-native";

type GT = ReturnType<typeof useGT>;

/** One line per trigger and destination: when it would run there, in that host's own zone. */
export function useBotTriggerPreviewText() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  return (preview: BotTriggerPreview, nowMs: number): string => {
    const zone = preview.timeZone?.id;
    const slot = preview.slots[0];
    const formatted = slot
      ? formatBotTriggerForecastSlot(new Date(slot.atMs), {
          nowMs,
          locale,
          timeZone: zone,
          resolve: m,
        })
      : null;
    const zoneLabel = zone ? scheduleTimeZoneLabel(zone, slot?.iso) : undefined;
    const when = formatted
      ? zoneLabel
        ? gt`${{ day: formatted.day }} ${{ time: formatted.time }} ${{ zone: zoneLabel }}`
        : gt`${{ day: formatted.day }} ${{ time: formatted.time }}`
      : null;
    const dispatch =
      preview.dispatch === "cloud_any"
        ? gt`one environment, chosen by the cloud`
        : preview.dispatch === "cloud_pinned"
          ? gt`this environment, timed by the cloud`
          : null;
    const base = (() => {
      switch (preview.state) {
        case "invalid":
          return gt`Not valid yet`;
        case "blocked":
          return preview.policyBlock ?? gt`Blocked by this environment's policy`;
        case "paused_bot":
          return gt`Paused with the Bot`;
        case "paused_trigger":
          return gt`Trigger off`;
        case "scheduled":
          return when ? gt`Next ${{ when }}` : gt`Scheduled`;
        case "due":
          return gt`Due at the next check`;
        case "running":
          return gt`Running now`;
        case "consumed":
          return gt`Already ran`;
        case "elapsed":
          return gt`The time has passed`;
        case "unscheduled":
          return gt`No upcoming run`;
        case "on_request":
          return preview.webhook?.signed ? gt`On signed requests` : gt`When a request arrives`;
        case "on_event":
          return preview.event?.delaySeconds
            ? gt`On the event, after a ${{ delay: preview.event.delaySeconds }}s delay`
            : gt`When the event happens on this environment`;
      }
    })();
    const zoneNote =
      preview.timeZone?.source === "device" ? gt`this device's zone; host zone unknown` : null;
    return [base, dispatch, zoneNote].filter((part): part is string => part !== null).join(" · ");
  };
}

function scheduleSummary(
  schedule: ScheduledTaskUpsertSchedule,
  gt: GT,
  m: ReturnType<typeof useMessages>,
) {
  switch (schedule.type) {
    case "interval":
      return formatBotIntervalSummary(schedule.everyMs, m);
    case "fixed_time":
      return gt`At ${{ time: schedule.timeOfDay }}`;
    case "once":
      return gt`Once`;
    case "webhook":
      return gt`Webhook`;
    case "event":
      return gt`Event`;
  }
}

/** What one planned step does, named by what the user reviewed. */
export function useBotStepDescription() {
  const gt = useGT();
  const m = useMessages();
  return (planned: BotMutationPlannedStep): { title: string; detail: string | null } => {
    const { step } = planned;
    switch (step.type) {
      case "createBot":
        return {
          title: gt`Create ${{ name: step.bot.name }}`,
          detail: [
            step.bot.modelSelection.model,
            step.bot.fallbackModelSelection
              ? gt`Fallback model: ${{ model: step.bot.fallbackModelSelection.model }}`
              : null,
          ]
            .filter((part): part is string => part !== null)
            .join(" · "),
        };
      case "deleteBot":
        return {
          title: gt`Remove the Bot and its triggers here`,
          detail: gt`Other environments keep theirs`,
        };
      case "upsertTrigger":
        return {
          title:
            step.expectedTriggerRevision === null
              ? gt`Add trigger ${{ title: step.trigger.title }}`
              : gt`Change trigger ${{ title: step.trigger.title }}`,
          detail: [
            scheduleSummary(step.trigger.schedule, gt, m),
            planned.credential ? gt`signed` : null,
            step.trigger.enabled ? null : gt`off`,
          ]
            .filter((part): part is string => part !== null)
            .join(" · "),
        };
      case "deleteTrigger":
        return { title: gt`Remove a trigger`, detail: null };
    }
  };
}

const holdText = (hold: BotMutationHold, gt: GT) => {
  switch (hold) {
    case "unavailable":
      return gt`Not in this view. Show this environment in Settings to continue; nothing is sent to it until then.`;
    case "offline":
      return gt`Offline. Retry after it reconnects.`;
    case "denied":
      return gt`You do not have permission to change Bots here.`;
    case "unsupported":
      return gt`This environment must be updated first.`;
    case "parent":
      return gt`Waits for the Bot to be created here.`;
    case "needs_credential":
      return gt`Enter this environment's signing secret to send it.`;
    case "mirror_mismatch":
      return gt`Every environment of a cloud-any trigger needs the same signing secret.`;
  }
};

export function rejectionText(result: BotMutationRejected, gt: GT) {
  switch (result.reason) {
    case "not_found":
      return result.target === "trigger"
        ? gt`The trigger no longer exists on this environment.`
        : gt`The Bot no longer exists on this environment.`;
    case "foreign":
      return gt`That trigger belongs to something else on this environment.`;
    case "already_exists":
      return gt`A Bot with this identity already exists or ran here before.`;
    case "unsupported_version":
      return gt`This environment does not accept this kind of change. Update it first.`;
    case "operation_reused":
      return gt`This request was already used for a different change.`;
    case "refused":
      return result.message;
  }
}

export type BotStepTone = "ok" | "warn" | "danger" | "muted";

export function botStepStateText(
  state: BotMutationStepState,
  gt: GT,
): { readonly text: string; readonly tone: BotStepTone } {
  switch (state.kind) {
    case "applied":
      return state.cloud === "unverified"
        ? { text: gt`Saved here · cloud sync not confirmed yet`, tone: "ok" }
        : { text: state.result.replayed ? gt`Saved (confirmed on retry)` : gt`Saved`, tone: "ok" };
    case "conflict":
      return {
        text:
          state.result.target === "bot"
            ? gt`The Bot changed on this environment since you reviewed it. Nothing was written.`
            : gt`The trigger changed or already exists here. Nothing was written.`,
        tone: "danger",
      };
    case "rejected":
      return { text: gt`Refused · ${{ reason: rejectionText(state.result, gt) }}`, tone: "danger" };
    case "blocked":
      return { text: gt`Not sent because the Bot was not created here`, tone: "danger" };
    case "uncertain":
      return {
        text: state.hold
          ? gt`No answer yet · ${{ reason: holdText(state.hold, gt) }}`
          : gt`No answer yet. Retry checks with the same request, so it never applies twice.`,
        tone: "warn",
      };
    case "pending":
      return state.hold
        ? { text: holdText(state.hold, gt), tone: "warn" }
        : { text: gt`Not sent yet`, tone: "muted" };
  }
}

export const botStepToneClass: Record<BotStepTone, string> = {
  ok: "text-success-foreground",
  warn: "text-warning-foreground",
  danger: "text-danger-foreground",
  muted: "text-foreground-muted",
};
