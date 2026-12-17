import type { UltraBot, BotRun, ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts";
import { msg } from "gt-i18n";

export type BotEditorFields = {
  readonly bot?: UltraBot | null | undefined;
  readonly triggerBotId?: string | undefined;
  readonly description?: string;
  readonly limit?: string;
  readonly scheduling?: UltraBot["scheduling"];
};

export const botRunLabels: Record<NonNullable<BotRun["status"]>, string> = {
  preparing: msg("Preparing"),
  queued: msg("Queued"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Rolled back"),
};

export const schedulingLabels = {
  disabled: msg("Disabled"),
  self: msg("Manage Self"),
  all: msg("Manage All"),
};

export const incompleteBot = msg("Add a name, standing instructions, a project and a model.");
export const incompleteTrigger = msg("Add a name and a valid schedule.");

const colors = ["#8674df", "#2689ce", "#bc639e", "#178d86", "#d67a37", "#597dd9"] as const;

export function botColor(id: string) {
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return colors[hash % colors.length]!;
}

// Thread shells only carry the launch title. Don't guess an owner after a rename or a name collision.
export function threadBot(title: string, bots: readonly UltraBot[] | undefined) {
  if (!title.startsWith("◇ ")) return;
  const name = title.slice(2);
  const matches = bots?.filter((bot) => bot.name === name);
  return matches?.length === 1 ? matches[0] : undefined;
}

export function groupBotTasks(tasks: readonly ScheduledTask[]) {
  const standalone: ScheduledTask[] = [];
  const triggers = new Map<string, ScheduledTask[]>();
  for (const task of tasks) {
    if (!task.botId) standalone.push(task);
    else {
      const group = triggers.get(task.botId);
      if (group) group.push(task);
      else triggers.set(task.botId, [task]);
    }
  }
  return { standalone, triggers };
}

export type BotAction = { kind: "new" } | { kind: "edit" | "trigger"; bot: UltraBot };

export function botPreset(action: BotAction) {
  const common = { threadId: null, workspace: "root" as const, gateScript: "" };
  if (action.kind === "new")
    return {
      ...common,
      bot: null,
      triggerBotId: undefined,
      runtimeMode: "approval-required" as const,
    };
  const { bot } = action;
  const trigger = action.kind === "trigger";
  return {
    ...common,
    bot: trigger ? undefined : bot,
    triggerBotId: trigger ? bot.id : undefined,
    title: bot.name,
    prompt: trigger ? "" : bot.instructions,
    projectId: bot.projectId,
    modelSelection: bot.modelSelection,
    modelSelectionIsExplicit: true,
    runtimeMode: bot.runtimeMode,
    threadMode: bot.threadMode,
    enabled: trigger || bot.enabled,
    description: bot.description,
    limit: String(bot.limitMinutes ?? ""),
    scheduling: bot.scheduling,
  };
}

export function saveBot(
  fields: BotEditorFields,
  input: ScheduledTaskUpsertInput,
  uuid: () => string,
) {
  const limitMinutes = fields.limit?.trim() ? Number(fields.limit) : null;
  if (limitMinutes !== null && (!Number.isSafeInteger(limitMinutes) || limitMinutes < 1))
    return null;
  const bot: UltraBot = {
    id: fields.bot?.id ?? uuid(),
    name: input.title,
    instructions: input.prompt,
    description: fields.description ?? "",
    limitMinutes,
    scheduling: fields.scheduling ?? "disabled",
    threadMode: input.threadMode ?? "new_thread",
    enabled: input.enabled,
    projectId: input.projectId,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: fields.bot?.interactionMode ?? input.interactionMode,
  };
  return { type: "save" as const, create: !fields.bot, bot };
}
