import { Atom } from "effect/reactivity";
import {
  botAutoSettle,
  normalizeBotMcpToolName,
  type BotCommand,
  type BotRun,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskListResult,
  type ScheduledTaskUpsertInput,
  type ThreadId,
  type UltraBot,
} from "@t3tools/contracts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";
import { msg } from "gt-i18n";

export type BotCloudMode = "pinned" | "any";
export type BotNotificationPolicy = "attention" | "all" | "off";

export interface BotFeatures {
  readonly skills: boolean;
  readonly cloud: boolean;
}

export type UltraBotExtension = {
  readonly skills?: readonly string[] | undefined;
  readonly cloudMode?: BotCloudMode | undefined;
  readonly notifications?: BotNotificationPolicy | undefined;
};

export type UltraBotWithFeatures = UltraBot & UltraBotExtension;

export const MAX_BOT_SKILLS = 64;
const MAX_BOT_SKILL_NAME_LENGTH = 128;

const DISALLOWED_SKILL_CHARS = /[\p{Cc}\p{Cs}]/u;

export function readBotFeatures(
  result:
    | (Pick<ScheduledTaskListResult, "tasks"> & { readonly botFeatures?: BotFeatures | undefined })
    | null
    | undefined,
): BotFeatures {
  return {
    skills: result?.botFeatures?.skills === true,
    cloud: result?.botFeatures?.cloud === true,
  };
}

export function readBotSkills(
  bot: (Pick<UltraBot, "id"> & UltraBotExtension) | null | undefined,
): readonly string[] {
  return bot?.skills ?? [];
}

export function readBotCloudMode(
  bot: (Pick<UltraBot, "id"> & UltraBotExtension) | null | undefined,
): BotCloudMode | undefined {
  return bot?.cloudMode;
}

export function readBotNotifications(
  bot: (Pick<UltraBot, "id"> & UltraBotExtension) | null | undefined,
): BotNotificationPolicy {
  return bot?.notifications ?? "attention";
}

export function normalizeBotSkills(skills: readonly string[] | undefined): string[] {
  if (!skills || skills.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of skills) {
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_BOT_SKILL_NAME_LENGTH ||
      DISALLOWED_SKILL_CHARS.test(trimmed)
    ) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
    if (normalized.length >= MAX_BOT_SKILLS) break;
  }
  return normalized;
}

export const botCloudModeLabels = {
  local: msg("Local"),
  pinned: msg("Cloud · Pinned host"),
  any: msg("Cloud · Any eligible host"),
} as const;

export const botNotificationLabels = {
  attention: msg("Failures & questions"),
  all: msg("Every run"),
  off: msg("Off"),
} as const;

export type BotEditorFields = {
  readonly avatarDescription?: string | undefined;
  readonly bot?: UltraBot | null | undefined;
  readonly triggerBotId?: string | undefined;
  readonly limit?: string;
  readonly autoSettle?: boolean | undefined;
  readonly scheduling?: UltraBot["scheduling"];
  readonly skills?: readonly string[] | undefined;
  readonly cloudMode?: BotCloudMode | undefined;
  readonly notifications?: BotNotificationPolicy | undefined;
  /** Left undefined by editors without the MCP tool fields; the saved setting is kept. */
  readonly mcpToolEnabled?: boolean | undefined;
  readonly mcpToolName?: string | undefined;
  readonly mcpToolDescription?: string | undefined;
};

/** What the editor saves for the Bot's MCP tool. Off is sent explicitly so a save turns it off. */
function botMcpToolFromFields(
  fields: Pick<BotEditorFields, "bot" | "mcpToolEnabled" | "mcpToolName" | "mcpToolDescription">,
): UltraBot["mcpTool"] {
  if (fields.mcpToolEnabled === undefined) return fields.bot?.mcpTool;
  if (!fields.mcpToolEnabled) return { enabled: false };
  const name = fields.mcpToolName?.trim();
  const description = fields.mcpToolDescription?.trim();
  return {
    enabled: true,
    ...(name ? { name: normalizeBotMcpToolName(name) } : {}),
    ...(description ? { description } : {}),
  };
}

/** Compares MCP tool settings for dirty checks; a missing setting is the same as off. */
export function botMcpToolSignature(mcpTool: UltraBot["mcpTool"]): string {
  if (mcpTool?.enabled !== true) return "off";
  return JSON.stringify([mcpTool.name?.trim() ?? "", mcpTool.description?.trim() ?? ""]);
}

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

// Ultra first shipped bots.command with migration 136. A supported host with no
// saved Bots omits the bots array, just like an older host.
export function needsBotHostUpdate(migration: number | undefined) {
  return migration !== undefined && migration < 136;
}

export const botHostWarning = msg(
  "This environment needs an update to support Bots. Update the host or choose another environment.",
);

export const incompleteBot = msg("Add a name, standing instructions, a project and a model.");
export const incompleteTrigger = msg("Add a name and a valid schedule.");

const colors = ["#8674df", "#2689ce", "#bc639e", "#178d86", "#d67a37", "#597dd9"] as const;

export function botColor(id: string) {
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return colors[hash % colors.length]!;
}

// Thread shells only carry the launch title. Don't guess an owner after a rename or a name collision.
export function isBotThread(thread: { readonly title: string }): boolean {
  return thread.title.startsWith("◇ ");
}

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
      avatarDescription: "",
      triggerBotId: undefined,
      runtimeMode: "approval-required" as const,
      skills: [] as readonly string[],
      cloudMode: undefined as BotCloudMode | undefined,
      notifications: "attention" as BotNotificationPolicy,
      mcpToolEnabled: false,
      mcpToolName: "",
      mcpToolDescription: "",
    };
  const { bot } = action;
  const trigger = action.kind === "trigger";
  return {
    ...common,
    bot: trigger ? undefined : bot,
    ...(!trigger && bot.avatarDescription !== undefined
      ? { avatarDescription: bot.avatarDescription }
      : {}),
    triggerBotId: trigger ? bot.id : undefined,
    title: bot.name,
    prompt: trigger ? "" : bot.instructions,
    projectId: bot.projectId,
    modelSelection: bot.modelSelection,
    modelSelectionIsExplicit: true,
    runtimeMode: bot.runtimeMode,
    threadMode: bot.threadMode,
    autoSettle: botAutoSettle(bot),
    enabled: trigger || bot.enabled,
    limit: String(bot.limitMinutes ?? ""),
    scheduling: bot.scheduling,
    skills: readBotSkills(bot),
    cloudMode: readBotCloudMode(bot),
    notifications: readBotNotifications(bot),
    mcpToolEnabled: bot.mcpTool?.enabled === true,
    mcpToolName: bot.mcpTool?.name ?? "",
    mcpToolDescription: bot.mcpTool?.description ?? "",
  };
}

export function saveBot(
  fields: BotEditorFields,
  input: ScheduledTaskUpsertInput,
  uuid: () => string,
  features?: BotFeatures,
) {
  const limitMinutes = fields.limit?.trim() ? Number(fields.limit) : null;
  if (limitMinutes !== null && (!Number.isSafeInteger(limitMinutes) || limitMinutes < 1))
    return null;
  const existingSkills = readBotSkills(fields.bot);
  const resolvedSkills =
    features === undefined || features.skills
      ? normalizeBotSkills(fields.skills ?? existingSkills)
      : normalizeBotSkills(existingSkills);
  const resolvedCloudMode =
    features === undefined || features.cloud
      ? fields.cloudMode
      : fields.cloudMode !== undefined
        ? fields.cloudMode
        : undefined;
  const resolvedNotifications = fields.notifications ?? fields.bot?.notifications;
  const mcpTool = botMcpToolFromFields(fields);
  const bot: UltraBotWithFeatures = {
    id: fields.bot?.id ?? uuid(),
    // Never derive name or description from standing instructions so private prompts stay out of catalogs.
    // Preserve any legacy wire description opaquely on existing Bots; send empty on new Bots.
    name: input.title.trim() || "Bot",
    // A new description goes to chat. Only applying the chosen option changes the live design.
    avatarDescription: avatarDesignRequest(fields.bot, fields.avatarDescription)
      ? undefined
      : (fields.avatarDescription?.trim() ?? fields.bot?.avatarDescription),
    instructions: input.prompt,
    description: fields.bot?.description ?? "",
    limitMinutes,
    scheduling: fields.scheduling ?? "disabled",
    threadMode: input.threadMode ?? "new_thread",
    ...(fields.autoSettle !== undefined ? { autoSettle: fields.autoSettle } : {}),
    enabled: input.enabled,
    projectId: input.projectId,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: fields.bot?.interactionMode ?? input.interactionMode,
    ...(resolvedSkills.length > 0 ? { skills: resolvedSkills } : {}),
    ...(resolvedCloudMode !== undefined ? { cloudMode: resolvedCloudMode } : {}),
    ...(resolvedNotifications !== undefined && resolvedNotifications !== "attention"
      ? { notifications: resolvedNotifications }
      : {}),
    ...(mcpTool !== undefined ? { mcpTool } : {}),
  };
  return { type: "save" as const, create: !fields.bot, bot };
}

export function composerBots(
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "botCommand" | "scheduledTasksLive"
  >,
) {
  return Atom.family((ids: string) =>
    Atom.make((get) => {
      if (!ids) return [];
      return (JSON.parse(ids) as EnvironmentId[]).flatMap((environmentId) => {
        if (!get(server.botCommand.permissionAtom(environmentId))) return [];
        const result = get(server.scheduledTasksLive({ environmentId, input: {} }));
        if (result._tag !== "Success") return [];
        return (result.value.bots ?? []).map((bot) => ({
          key: JSON.stringify([environmentId, bot.id]),
          environmentId,
          bot,
        }));
      });
    }),
  );
}

export type BotChoice = {
  key: string;
  environmentId: EnvironmentId;
  bot: UltraBot;
  environment: string;
  project: string | undefined;
};

export function botChoices(
  entries: readonly Pick<BotChoice, "key" | "environmentId" | "bot">[],
  environments: readonly { environmentId: EnvironmentId; label: string }[],
  projects: readonly {
    environmentId: EnvironmentId;
    id: string;
    title: string;
    archivedAt?: string | null | undefined;
  }[],
): BotChoice[] {
  return entries.map((entry) => ({
    ...entry,
    environment:
      environments.find((e) => e.environmentId === entry.environmentId)?.label ??
      entry.environmentId,
    project: projects.find(
      (p) =>
        p.environmentId === entry.environmentId &&
        p.id === entry.bot.projectId &&
        p.archivedAt == null,
    )?.title,
  }));
}

export function matchingBots(choices: readonly BotChoice[], query: string, mention = false) {
  const term = query.trim().toLowerCase();
  return choices.filter(({ bot, project, environment }) =>
    mention
      ? bot.enabled && project && bot.name.toLowerCase().startsWith(term)
      : [bot.name, project, environment].some((value) => value?.toLowerCase().includes(term)),
  );
}

export function botSettings(bot: UltraBot) {
  const { instanceId, model, options } = bot.modelSelection;
  return [
    instanceId,
    model,
    ...(options ?? []).map((o) => o.id + " " + String(o.value)),
    bot.runtimeMode,
    bot.interactionMode,
  ].join(" · ");
}

export type SentBotMessage = {
  readonly owner: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botName: string;
  readonly environment: string;
};

/**
 * Keep the user in their current thread when messaging a Bot from an existing thread.
 * Draft (new thread) sends still navigate to the Bot's thread since there is no active thread to stay in.
 */
export function shouldNavigateAfterBotSend(source: { readonly id: string } | undefined): boolean {
  return source === undefined;
}

export function activeSentBotMessage(
  sent: SentBotMessage | null,
  owner: string,
): SentBotMessage | null {
  return sent?.owner === owner ? sent : null;
}

/**
 * Saving a new appearance from the editor asks the Bot to design it in its own chat, the same
 * flow as saying "update your avatar". An unchanged or already-generated description asks nothing.
 */
export function avatarDesignRequest(
  previous: Pick<UltraBot, "avatarDescription" | "avatar"> | null | undefined,
  description: string | undefined,
): string | undefined {
  const wanted = description?.trim();
  if (!wanted || wanted === previous?.avatarDescription?.trim()) return;
  if (wanted === previous?.avatar?.description) return;
  return wanted;
}

export function botMessage(
  id: string,
  text: string,
  source?: { title: string; id: string; environmentId: EnvironmentId },
): Extract<BotCommand, { type: "message" }> {
  return { type: "message", id, text, ...(source ? { source } : {}) };
}

// Keep the selection for the original draft while a queued edit or approval owns the input.
export function activeBotPicker<T extends { owner: string }>(
  picker: T | null,
  owner: string,
  suspended: boolean,
) {
  return !suspended && picker?.owner === owner ? picker : null;
}

export type BotSaveTarget = {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
};

export interface ScopedBotEntry<TEnvironment = EnvironmentId> {
  readonly environmentId: EnvironmentId;
  readonly environment: TEnvironment;
  readonly bot: UltraBot;
  readonly triggers: readonly ScheduledTask[];
  readonly timeZone: string | undefined;
  readonly allowed: boolean;
}

export interface GroupedBot<TEnvironment = EnvironmentId> {
  readonly key: string;
  readonly representative: ScopedBotEntry<TEnvironment>;
  readonly entries: readonly ScopedBotEntry<TEnvironment>[];
}

function normalizedBotName(name: string): string {
  return name.trim().toLowerCase();
}

export function groupScopedBots<TEnvironment>(
  entries: readonly ScopedBotEntry<TEnvironment>[],
  primaryEnvironmentId?: EnvironmentId | null,
): readonly GroupedBot<TEnvironment>[] {
  const duplicateNames = new Set<string>();
  const seenNamePerEnv = new Set<string>();
  for (const entry of entries) {
    const nameKey = normalizedBotName(entry.bot.name);
    const key = `${entry.environmentId}\0${nameKey}`;
    if (seenNamePerEnv.has(key)) duplicateNames.add(nameKey);
    seenNamePerEnv.add(key);
  }

  const groups: ScopedBotEntry<TEnvironment>[][] = [];
  for (const entry of entries) {
    const nameKey = normalizedBotName(entry.bot.name);
    const byId = groups.find(
      (group) =>
        group.some((member) => member.bot.id === entry.bot.id) &&
        !group.some((member) => member.environmentId === entry.environmentId),
    );
    if (byId) {
      byId.push(entry);
      continue;
    }
    const byName =
      nameKey.length > 0 && !duplicateNames.has(nameKey)
        ? groups.find(
            (group) =>
              group.some((member) => normalizedBotName(member.bot.name) === nameKey) &&
              !group.some((member) => member.environmentId === entry.environmentId),
          )
        : undefined;
    if (byName) {
      byName.push(entry);
      continue;
    }
    groups.push([entry]);
  }

  return groups.map((group) => {
    const representative =
      (primaryEnvironmentId
        ? group.find((entry) => entry.environmentId === primaryEnvironmentId)
        : undefined) ?? group[0]!;
    return {
      key: representative.bot.id,
      representative,
      entries: group,
    };
  });
}

export function mobileBotPicker(
  choices: BotChoice[],
  selection: BotChoice | null,
  search: string | null,
  trigger: { kind: string; query: string } | null | undefined,
) {
  const current = choices.find((c) => c.key === selection?.key);
  const selected = current ?? selection;
  const mention = search === null && trigger?.kind === "path";
  const matches =
    search !== null || mention
      ? matchingBots(choices, search ?? trigger?.query ?? "", mention)
      : [];
  return { selected, available: !!current?.project && current.bot.enabled, matches, mention };
}
