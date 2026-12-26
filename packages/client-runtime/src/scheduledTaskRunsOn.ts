import {
  ScheduledTaskRunsOn,
  scheduledTaskStaysHere,
  type ScheduledTask,
} from "@t3tools/contracts/scheduledTask";
import { msg, type Msg } from "gt-i18n";

export type ScheduledTaskStaysHereReason = NonNullable<ReturnType<typeof scheduledTaskStaysHere>>;

export const SCHEDULED_TASK_RUNS_ON_OPTIONS = ScheduledTaskRunsOn.literals;

export const SCHEDULED_TASK_RUNS_ON_COPY: Record<
  ScheduledTaskRunsOn,
  { readonly label: string | Msg; readonly description: string }
> = {
  here: {
    label: msg({ context: "where a scheduled task starts runs" })`This machine`,
    description: msg("Starts every run on this machine."),
  },
  auto: {
    label: msg({ context: "where a scheduled task starts runs" })`Machine with most room`,
    description: msg(
      "Starts each run on whichever linked machine has the most room, skipping machines set to Never auto.",
    ),
  },
};

export const SCHEDULED_TASK_STAYS_HERE_REASON: Record<ScheduledTaskStaysHereReason, string> = {
  bot: msg("Bot triggers manage where they run in Bots settings."),
  thread: msg("Only tasks that start a new thread each run can run on another machine."),
  "gate-script": msg("Tasks with a gate script always run on this machine."),
  workspace: msg("Only tasks using a new worktree from origin can run on another machine."),
};

export function effectiveScheduledTaskRunsOn(
  runsOn: ScheduledTaskRunsOn,
  staysHereReason: ScheduledTaskStaysHereReason | undefined,
): ScheduledTaskRunsOn {
  return staysHereReason === undefined ? runsOn : "here";
}

export function scheduledTaskRunsOnUpsertValue(input: {
  readonly offersRunsOn: boolean;
  readonly runsOn: ScheduledTaskRunsOn;
  readonly savedRunsOn: ScheduledTaskRunsOn | undefined;
  readonly staysHereReason: ScheduledTaskStaysHereReason | undefined;
}): ScheduledTaskRunsOn | undefined {
  if (!input.offersRunsOn) return undefined;
  const effective = effectiveScheduledTaskRunsOn(input.runsOn, input.staysHereReason);
  return effective === (input.savedRunsOn ?? "here") ? undefined : effective;
}

export function scheduledTaskLastRunElsewhereMessage(
  task: Pick<ScheduledTask, "lastRunElsewhere" | "lastRunStatus" | "lastRunInProgress">,
): string | Msg | null {
  const elsewhere = task.lastRunElsewhere;
  if (elsewhere === undefined) return null;
  const label = elsewhere.label;
  if (
    elsewhere.threadId === null &&
    (task.lastRunStatus === "running" || task.lastRunInProgress === true)
  ) {
    return msg`Starting on ${{ label }}`;
  }
  return msg`Last run on ${{ label }}`;
}
