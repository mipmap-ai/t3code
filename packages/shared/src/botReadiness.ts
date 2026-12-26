import { type ScheduledTask, type UltraBot, botAutoSettle } from "@t3tools/contracts/scheduledTask";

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

/** The tool name used as an instruction, not forbidden and not `unwatch_pull_request`. */
const WATCHES_PULL_REQUESTS =
  /(?<!un)(?<!\b(?:never|don['’]t|do not|must not)\s+(?:(?:call|use)\s+)?`?)watch_pull_request/i;

interface ReadinessTrigger {
  readonly enabled?: boolean | undefined;
  readonly schedule: Pick<ScheduledTask["schedule"], "type">;
  readonly webhook?: { readonly hasSecret: boolean } | undefined;
}

export const isUnsignedWebhookTrigger = (trigger: ReadinessTrigger): boolean =>
  trigger.schedule.type === "webhook" && trigger.webhook?.hasSecret !== true;

/** An unsigned webhook that is turned on, so its URL starts the Bot right now. */
export const isExposedWebhookTrigger = (trigger: ReadinessTrigger): boolean =>
  trigger.enabled !== false && isUnsignedWebhookTrigger(trigger);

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
  if (triggers.some(isExposedWebhookTrigger)) {
    warnings.push({
      code: "unsigned_webhook",
      message:
        "Anyone with a webhook trigger's URL can start this Bot. Set schedule.signature with a secret from request_secret.",
    });
  }
  if (botAutoSettle(bot) && WATCHES_PULL_REQUESTS.test(bot.instructions)) {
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
