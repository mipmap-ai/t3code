import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

/**
 * Sends a scheduled-task link that names a Bot trigger to Settings › Bots, once no editor is open.
 * Returns the linked task to look for on the scheduled-task page, or undefined for a Bot trigger.
 */
export function useBotTriggerLinkRedirect({
  environmentId,
  taskId,
  tasks,
  editing,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly taskId: ScheduledTaskId | undefined;
  readonly tasks: readonly ScheduledTask[] | undefined;
  readonly editing: boolean;
}): ScheduledTaskId | undefined {
  const navigate = useNavigate({ from: "/settings/scheduled-tasks" });
  const isBotTrigger =
    environmentId !== undefined && !!tasks?.find((task) => task.id === taskId)?.botId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirects saved or legacy Bot-trigger taskId URLs from /settings/scheduled-tasks to /settings/bots
  useEffect(() => {
    if (editing || !isBotTrigger) return;
    void navigate({
      to: "/settings/bots",
      search: (prev) => ({ ...prev, environmentId, taskId }),
      replace: true,
    });
  }, [editing, environmentId, isBotTrigger, navigate, taskId]);
  return isBotTrigger ? undefined : taskId;
}
