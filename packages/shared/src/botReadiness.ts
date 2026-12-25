import { type ScheduledTask, type UltraBot, botAutoSettle } from "@t3tools/contracts";

/** Run limit a new Bot gets when its creator does not choose one. */
export const DEFAULT_BOT_LIMIT_MINUTES = 15;

const SHORT_INSTRUCTIONS_LENGTH = 40;

export type BotReadinessCode =
  | "unbounded_limit"
  | "unsigned_webhook"
  | "pr_watcher_auto_settle"
  | "short_instructions";

export interface BotReadinessWarning {
  readonly code: BotReadinessCode;
  /** English, for agents. Clients show their own translated copy for each code. */
  readonly message: string;
}

type ReadinessBot = Pick<
  UltraBot,
  "enabled" | "runtimeMode" | "instructions" | "limitMinutes" | "threadMode" | "autoSettle"
>;

interface ReadinessTrigger {
  readonly schedule: Pick<ScheduledTask["schedule"], "type">;
  readonly webhook?: { readonly hasSecret: boolean } | undefined;
}

export const isUnsignedWebhookTrigger = (trigger: ReadinessTrigger): boolean =>
  trigger.schedule.type === "webhook" && trigger.webhook?.hasSecret !== true;

/** Non-blocking problems with how a Bot is set up, in a stable order. */
export function evaluateBotReadiness(
  bot: ReadinessBot,
  triggers: ReadonlyArray<ReadinessTrigger>,
): ReadonlyArray<BotReadinessWarning> {
  const warnings: BotReadinessWarning[] = [];
  if (bot.limitMinutes == null) {
    warnings.push({
      code: "unbounded_limit",
      message: "Runs have no time limit. Set limitMinutes to stop a stuck run.",
    });
  }
  if (triggers.some(isUnsignedWebhookTrigger)) {
    warnings.push({
      code: "unsigned_webhook",
      message:
        "Anyone with a webhook trigger's URL can start this Bot. Set schedule.signature with a secret from request_secret.",
    });
  }
  // `unwatch_pull_request` alone does not start a watch.
  if (botAutoSettle(bot) && /(?<!un)watch_pull_request/.test(bot.instructions)) {
    warnings.push({
      code: "pr_watcher_auto_settle",
      message:
        "Instructions use watch_pull_request, but autoSettle settles the thread after a clean run. Set autoSettle to false.",
    });
  }
  if (
    bot.enabled &&
    bot.runtimeMode === "full-access" &&
    bot.instructions.trim().length < SHORT_INSTRUCTIONS_LENGTH
  ) {
    warnings.push({
      code: "short_instructions",
      message:
        "This Bot has full access but very short instructions. Say what it may do and when to stop.",
    });
  }
  return warnings;
}
