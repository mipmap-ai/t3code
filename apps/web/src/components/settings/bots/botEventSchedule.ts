import { formatBotEventDelay } from "@t3tools/client-runtime/bot-trigger-draft";
import type { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-react";

import type { MessageResolver } from "../../../i18n/messages";

export function botEventScheduleLabel(
  schedule: Extract<ScheduledTaskSchedule, { type: "event" }>,
  resolve: MessageResolver,
): string {
  const delaySeconds = schedule.delaySeconds ?? 0;
  if (delaySeconds > 0) {
    return resolve(
      msg`On event (${{ event: schedule.event }} · +${{ delay: formatBotEventDelay(delaySeconds, resolve) }})`,
    );
  }
  return resolve(msg`On event (${{ event: schedule.event }})`);
}
