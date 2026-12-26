import { formatBotIntervalSummary } from "@t3tools/client-runtime/bot-trigger-draft";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../../i18n/messages.ts";
import { describeSchedule, formatNextScheduledTaskRun } from "../scheduledTaskForm.ts";

export function taskSummary(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "nextRunAt" | "botId">,
  timeZone: string | undefined,
  now: number,
  resolve: MessageResolver,
  locale: string,
  ownerPaused = false,
): string {
  const schedule =
    task.botId && task.schedule.type === "interval"
      ? formatBotIntervalSummary(task.schedule.everyMs, resolve)
      : describeSchedule(task, timeZone, resolve, locale);
  if (!task.enabled) return resolve(msg`${{ schedule }} · Paused`);
  return !ownerPaused && task.nextRunAt
    ? resolve(
        msg`${{ schedule }} · ${{ nextRun: formatNextScheduledTaskRun(task.nextRunAt, now, resolve) }}`,
      )
    : schedule;
}
