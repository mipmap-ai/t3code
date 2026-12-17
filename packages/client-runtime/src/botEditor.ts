import type { UltraBot, BotRun, ScheduledTaskUpsertInput } from "@t3tools/contracts";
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

export function botOptions(bots: readonly UltraBot[], resolve: (value: string) => string) {
  return [
    { id: "task", title: resolve(msg("Scheduled task")) },
    { id: "bot", title: resolve(msg("New Bot")) },
    ...bots.flatMap((bot) => [
      { id: "edit:" + bot.id, title: resolve(msg("Edit")) + " · " + bot.name },
      { id: "trigger:" + bot.id, title: resolve(msg("Add trigger")) + " · " + bot.name },
    ]),
  ];
}

export function botPreset(id: string, bots: readonly UltraBot[]) {
  if (id === "task")
    return {
      bot: undefined,
      triggerBotId: undefined,
      description: "",
      limit: "",
      scheduling: "disabled" as const,
    };
  const bot = bots.find((b) => id === "edit:" + b.id || id === "trigger:" + b.id);
  const common = { threadId: null, workspace: "root" as const, gateScript: "" };
  if (!bot)
    return {
      ...common,
      bot: null,
      triggerBotId: undefined,
      runtimeMode: "approval-required" as const,
    };
  const trigger = id.startsWith("trigger:");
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
