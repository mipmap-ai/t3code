import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { BotHealthIssue, LogicalBotHealth } from "./botFleetHealth.ts";
import {
  botWaitingRequest,
  botWaitingRunTarget,
  type BotRunRequest,
  type BotWaitingRunTarget,
} from "./botRunLive.ts";

/**
 * The one action a Fleet row offers beside opening the Bot. None starts a run: `retry` opens the
 * Bot's Run once form, because a failed job may have side effects only its owner can judge.
 */
export type BotFleetRowAction =
  | {
      readonly kind: "open_request";
      readonly request: BotRunRequest;
      /** Null when the host cannot name the one waiting run; open the Overview instead. */
      readonly target: BotWaitingRunTarget | null;
    }
  | { readonly kind: "reconnect"; readonly environmentId: EnvironmentId }
  | { readonly kind: "open_settings" }
  | { readonly kind: "retry" };

type FleetBot = Pick<LogicalBotHealth, "paused" | "installations" | "runs">;

/** A run held by an approval or question; it belongs with what needs attention, not activity. */
export const isBotAwaiting = (bot: Pick<LogicalBotHealth, "runs">) => bot.runs.awaitingInput > 0;

/** Running or queued without waiting on the user. */
export const isBotActive = (bot: Pick<LogicalBotHealth, "runs">) =>
  !isBotAwaiting(bot) && (bot.runs.active > 0 || bot.runs.queued > 0);

export function botFleetRowAction(
  bot: FleetBot,
  issue: Pick<BotHealthIssue, "cause" | "environmentId"> | null,
): BotFleetRowAction | null {
  if (isBotAwaiting(bot))
    return {
      kind: "open_request",
      request: botWaitingRequest(bot),
      target: botWaitingRunTarget(bot),
    };
  if (bot.paused || issue === null) return null;
  switch (issue.cause) {
    // Only a connection this client lost can be retried from here; offline and denied cannot.
    case "host_stale":
      return { kind: "reconnect", environmentId: issue.environmentId };
    case "policy_blocked":
    case "dispatch_failed":
      return { kind: "open_settings" };
    case "run_failed":
      return isBotActive(bot) ? null : { kind: "retry" };
    default:
      return null;
  }
}

/** When the Bot last finished a run successfully on any live host. */
export const botLastSuccessAt = (bot: Pick<LogicalBotHealth, "evidence">): string | null =>
  bot.evidence.lastCompleted?.occurredAt ?? null;
