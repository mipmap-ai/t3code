import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  type BotReadinessCode,
  evaluateBotReadiness,
  isExposedWebhookTrigger,
} from "@t3tools/shared/botReadiness";
import { msg, T, useGT, useMessages } from "gt-react";

import { InlineButton } from "../../ui/button";
import type { BotRowInstallation } from "./botsFleet.logic";

const READINESS_COPY = {
  unbounded_limit: msg("Runs have no time limit, so a stuck run keeps going."),
  unsigned_webhook: msg("Anyone with the webhook URL can start this Bot."),
  pr_watcher_auto_settle: msg(
    "This Bot watches pull requests, but its threads settle after each clean run.",
  ),
  short_instructions: msg("This Bot has full access but very short instructions."),
} satisfies Record<BotReadinessCode, string>;

/** Setup advice for a Bot. Nothing here stops it from running. */
export function BotReadinessList({
  installations,
  onEditInstallation,
  onEditTrigger,
}: {
  readonly installations: readonly BotRowInstallation[];
  readonly onEditInstallation: (installation: BotRowInstallation) => void;
  readonly onEditTrigger: (installation: BotRowInstallation, task: ScheduledTask) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const items = installations.flatMap((installation) => {
    const triggers = installation.triggers ?? [];
    return evaluateBotReadiness(installation.health.bot, triggers).flatMap(({ code }) => {
      const subjects: ReadonlyArray<ScheduledTask | undefined> =
        code === "unsigned_webhook" ? triggers.filter(isExposedWebhookTrigger) : [undefined];
      return subjects.map((trigger) => ({ installation, code, trigger }));
    });
  });
  if (items.length === 0) return null;
  return (
    <details className="mt-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">
        {gt`Setup suggestions (${{ count: items.length }})`}
      </summary>
      <ul className="mt-2 space-y-2">
        {items.map(({ installation, code, trigger }) => (
          <li
            key={`${installation.health.environmentId}:${code}:${trigger?.id ?? ""}`}
            className="flex flex-wrap items-center gap-x-3 gap-y-1"
          >
            <span className="text-foreground">
              {messages(READINESS_COPY[code])}
              {trigger ? ` · ${trigger.title}` : ""}
              {installations.length > 1 ? ` · ${installation.label}` : ""}
            </span>
            {!installation.writable ? null : trigger ? (
              <InlineButton tone="muted" onClick={() => onEditTrigger(installation, trigger)}>
                <T>Edit trigger</T>
              </InlineButton>
            ) : (
              <InlineButton tone="muted" onClick={() => onEditInstallation(installation)}>
                <T>Open settings</T>
              </InlineButton>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
