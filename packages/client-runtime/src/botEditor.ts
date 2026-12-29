import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BOT_THREAD_TITLE_MARK, parseBotThreadTitle } from "@t3tools/contracts/botThreadTitle";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  botAutoSettle,
  normalizeBotMcpToolName,
  ScheduledTaskError,
  type BotCommand,
  type BotRun,
  type ScheduledTask,
  type ScheduledTaskListResult,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { DEFAULT_BOT_LIMIT_MINUTES } from "@t3tools/shared/botReadiness";
import { formatModelSlugName } from "@t3tools/shared/model";
import { scopeThreadRef, scopedThreadKey } from "./environment/scoped.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";
import { mSource, msg, type M } from "gt-i18n";

export type BotCloudMode = "pinned" | "any";
export type BotNotificationPolicy = "attention" | "all" | "off";

export interface BotFeatures {
  readonly skills: boolean;
  readonly cloud: boolean;
  /** The host saves and uses a Bot's fallback model; older hosts drop it without an error. */
  readonly fallbackModel?: boolean | undefined;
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
    fallbackModel: result?.botFeatures?.fallbackModel === true,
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
  /** Null for none. Left undefined by editors without the field; the saved one is kept. */
  readonly fallbackModelSelection?: ModelSelection | null | undefined;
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

// Ultra first shipped bots.command with migration 136. Upstream T3 reuses those numbers, so an
// Ultra-only capability older than Bots tells the hosts apart. A supported host with no saved Bots
// omits the bots array, just like an older host.
export function needsBotHostUpdate(
  environment:
    | {
        readonly databaseMigration?: number | undefined;
        readonly capabilities: { readonly threadTags?: boolean | undefined };
      }
    | null
    | undefined,
) {
  const migration = environment?.databaseMigration;
  return (
    migration !== undefined && (migration < 136 || environment?.capabilities.threadTags !== true)
  );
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

// Older hosts only send the launch title.
export function isBotThread(thread: {
  readonly title: string;
  readonly botId?: string | undefined;
}): boolean {
  return thread.botId !== undefined || thread.title.startsWith(BOT_THREAD_TITLE_MARK);
}

/**
 * Settled threads with only each Bot's newest run, so repeat runs don't bury everything else.
 * Expects newest first. Keeps the open thread (`keepThreadKey`) and grouped threads, whose
 * headings count and act on every member. Hidden runs stay reachable from search and Bot history.
 */
export function collapseSettledBotThreads<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly title: string;
    readonly group?: unknown;
  },
>(threads: readonly T[], keepThreadKey: string | null = null): readonly T[] {
  const seen = new Set<string>();
  const kept = threads.filter((thread) => {
    const bot = thread.group ? undefined : parseBotThreadTitle(thread.title);
    if (!bot) return true;
    const key = JSON.stringify([thread.environmentId, bot.botName]);
    if (!seen.has(key)) {
      seen.add(key);
      return true;
    }
    return (
      keepThreadKey !== null &&
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === keepThreadKey
    );
  });
  return kept.length === threads.length ? threads : kept;
}

export function threadBot(title: string, bots: readonly UltraBot[] | undefined, botId?: string) {
  if (botId !== undefined) return bots?.find((bot) => bot.id === botId);
  const name = parseBotThreadTitle(
    title,
    bots?.map((bot) => bot.name),
  )?.botName;
  const matches = bots?.filter((bot) => bot.name === name);
  return matches?.length === 1 ? matches[0] : undefined;
}

/**
 * What a list shows for a Bot thread: the conversation's topic first, then the Bot's name. Older
 * threads titled only `◇ <name>` show just the name.
 */
export function botThreadDisplay(
  title: string,
  bots: readonly UltraBot[] | undefined,
  botId?: string,
) {
  const parsed = parseBotThreadTitle(
    title,
    bots?.map((bot) => bot.name),
  );
  const bot = threadBot(title, bots, botId);
  if (!parsed) {
    if (botId === undefined) return;
    return { bot, topic: undefined, botName: title, text: title };
  }
  return {
    bot,
    topic: parsed.topic,
    botName: parsed.botName,
    text: parsed.topic ? `${parsed.topic} · ${parsed.botName}` : parsed.botName,
  };
}

/** A thread header's title: a Bot thread's topic (or its name for older threads); others unchanged. */
export function threadHeaderTitle(title: string, bots?: readonly UltraBot[]) {
  const display = botThreadDisplay(title, bots);
  return display ? (display.topic ?? display.botName) : title;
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
      limit: String(DEFAULT_BOT_LIMIT_MINUTES),
      skills: [] as readonly string[],
      cloudMode: undefined as BotCloudMode | undefined,
      notifications: "attention" as BotNotificationPolicy,
      mcpToolEnabled: false,
      mcpToolName: "",
      mcpToolDescription: "",
      fallbackModelSelection: null as ModelSelection | null,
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
    fallbackModelSelection: bot.fallbackModelSelection ?? null,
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
  const savedFallback = fields.bot?.fallbackModelSelection ?? undefined;
  // A cleared fallback is sent as null, because the host keeps the saved one when it is left out.
  const fallbackModelSelection =
    fields.fallbackModelSelection === undefined
      ? savedFallback
      : (fields.fallbackModelSelection ??
        (features?.fallbackModel || savedFallback ? null : undefined));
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
    ...(fallbackModelSelection !== undefined ? { fallbackModelSelection } : {}),
  };
  return { type: "save" as const, create: !fields.bot, bot };
}

// Hosts that shipped avatar `prepare` reported `messageRequests` in the same release.
export function hostAvatarPrepare(features: ScheduledTaskListResult["botFeatures"]) {
  return features?.avatarPrepare === true || features?.messageRequests === true;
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
        const identities = result.value.botIdentities;
        const features = result.value.botFeatures;
        const messageRequests = features?.messageRequests === true;
        const avatarPrepare = hostAvatarPrepare(features);
        return (result.value.bots ?? []).map((bot) => ({
          key: JSON.stringify([environmentId, bot.id]),
          environmentId,
          bot,
          messageRequests,
          avatarPrepare,
          // Hosts before Bot identities report none; a mirror that reuses the id is the same Bot.
          logicalBotId:
            identities?.find((identity) => identity.botId === bot.id)?.logicalBotId ?? bot.id,
        }));
      });
    }),
  );
}

export type BotChoice = {
  key: string;
  environmentId: EnvironmentId;
  bot: UltraBot;
  /** The host delivers a resent message once; older hosts may deliver it again. */
  messageRequests?: boolean | undefined;
  /** The host previews an animation before applying it; older hosts would apply a paid render. */
  avatarPrepare?: boolean | undefined;
  /** Installations on different hosts share this only when the host proves they are one Bot. */
  logicalBotId: string;
  environment: string;
  project: string | undefined;
  /** Runs on a host other than the composer's own environment. */
  remote: boolean;
};

export function botChoices(
  entries: readonly (Pick<
    BotChoice,
    "key" | "environmentId" | "bot" | "messageRequests" | "avatarPrepare"
  > & {
    readonly logicalBotId?: string | undefined;
  })[],
  environments: readonly { environmentId: EnvironmentId; label: string }[],
  projects: readonly {
    environmentId: EnvironmentId;
    id: string;
    title: string;
    archivedAt?: string | null | undefined;
  }[],
  currentEnvironmentId?: EnvironmentId | null,
): BotChoice[] {
  return entries.map((entry) => ({
    ...entry,
    logicalBotId: entry.logicalBotId ?? entry.bot.id,
    environment:
      environments.find((e) => e.environmentId === entry.environmentId)?.label ??
      entry.environmentId,
    project: projects.find(
      (p) =>
        p.environmentId === entry.environmentId &&
        p.id === entry.bot.projectId &&
        p.archivedAt == null,
    )?.title,
    remote: currentEnvironmentId != null && entry.environmentId !== currentEnvironmentId,
  }));
}

export function matchingBots(choices: readonly BotChoice[], query: string, mention = false) {
  const term = query.trim().toLowerCase();
  return choices.filter(({ bot, project, environment }) => {
    if (!bot.enabled) return false;
    if (mention) return !!project && bot.name.toLowerCase().startsWith(term);
    return [bot.name, project, environment].some((value) => value?.toLowerCase().includes(term));
  });
}

export const MAX_RECENT_BOTS = 8;

/** Most recent first. Keyed by logical Bot so a mirror on another host stays recent too. */
export function rememberRecentBot(recent: readonly string[], logicalBotId: string): string[] {
  return [logicalBotId, ...recent.filter((id) => id !== logicalBotId)].slice(0, MAX_RECENT_BOTS);
}

export type BotChoiceGroup = {
  readonly logicalBotId: string;
  /** The installation a plain pick sends to: usable first, then this host, then the most recent. */
  readonly primary: BotChoice;
  /** Every installation of this Bot, primary first. More than one means a host choice. */
  readonly installations: readonly BotChoice[];
};

const compareText = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "base" });

/**
 * Orders Bots for the picker and @ results. Same-name Bots stay together with this host's first;
 * recently used Bots lead otherwise. Installations join only on a proven logical identity, never a
 * shared name, and one host never contributes two installations to a group.
 */
export function groupBotChoices(
  choices: readonly BotChoice[],
  recent: readonly string[] = [],
): BotChoiceGroup[] {
  const groups = new Map<string, BotChoice[]>();
  for (const choice of choices) {
    let id = choice.logicalBotId;
    if (groups.get(id)?.some((member) => member.environmentId === choice.environmentId))
      id = choice.key;
    const group = groups.get(id);
    if (group) group.push(choice);
    else groups.set(id, [choice]);
  }
  const recency = (id: string) => {
    const index = recent.indexOf(id);
    return index === -1 ? recent.length : index;
  };
  const usable = (choice: BotChoice) => (choice.project && choice.bot.enabled ? 0 : 1);
  const built = [...groups.entries()].map(([logicalBotId, members]) => {
    const installations = [...members].sort(
      (a, b) =>
        usable(a) - usable(b) ||
        Number(a.remote) - Number(b.remote) ||
        compareText(a.environment, b.environment),
    );
    return { logicalBotId, primary: installations[0]!, installations };
  });
  const name = (group: BotChoiceGroup) => group.primary.bot.name.trim().toLowerCase();
  const clusterRecency = new Map<string, number>();
  for (const group of built) {
    const key = name(group);
    clusterRecency.set(
      key,
      Math.min(clusterRecency.get(key) ?? Infinity, recency(group.logicalBotId)),
    );
  }
  const local = (group: BotChoiceGroup) =>
    group.installations.some((choice) => !choice.remote) ? 0 : 1;
  return built.sort(
    (a, b) =>
      clusterRecency.get(name(a))! - clusterRecency.get(name(b))! ||
      compareText(a.primary.bot.name, b.primary.bot.name) ||
      local(a) - local(b) ||
      recency(a.logicalBotId) - recency(b.logicalBotId) ||
      compareText(a.primary.environment, b.primary.environment),
  );
}

/** Ranked installations as a flat list, so Enter or the first @ result picks the best host. */
export function rankedBots(choices: readonly BotChoice[], recent: readonly string[] = []) {
  return groupBotChoices(choices, recent).flatMap((group) => group.installations);
}

export const botEmptyLabels = {
  none: msg("No Bots yet. Create one in Settings → Bots."),
  paused: msg("Only paused Bots match. Resume one in Settings → Bots to message it."),
  noMatch: msg("No Bots match your search."),
} as const;

/** Why a Bot search came back empty, so the picker can say what to do next. */
export function botEmptyState(
  choices: readonly BotChoice[],
  query: string,
  mention = false,
): keyof typeof botEmptyLabels {
  if (choices.length === 0) return "none";
  const paused = choices.filter((choice) => !choice.bot.enabled);
  const enabledNames = paused.map((choice) => ({
    ...choice,
    bot: { ...choice.bot, enabled: true },
  }));
  return matchingBots(enabledNames, query, mention).length > 0 ? "paused" : "noMatch";
}

export const botRuntimeModeLabels: Record<RuntimeMode, string> = {
  "approval-required": msg("Asks before acting"),
  "auto-accept-edits": msg("Auto-accepts edits"),
  auto: msg("Auto"),
  "full-access": msg("Full access"),
};

const botInteractionModeLabels: Record<ProviderInteractionMode, string | undefined> = {
  default: undefined,
  plan: msg("Plans first"),
};

const optionName = (id: string) => {
  const words = id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The Bot's fixed run settings in plain words, without provider ids or raw option keys. */
export function botSettings(bot: UltraBot, resolve: M = mSource) {
  const { model, options } = bot.modelSelection;
  const interaction = botInteractionModeLabels[bot.interactionMode];
  return [
    formatModelSlugName(model),
    ...(options ?? []).flatMap((option) =>
      option.value === false || option.value === ""
        ? []
        : option.value === true
          ? [optionName(option.id)]
          : [optionName(option.id) + ": " + String(option.value)],
    ),
    resolve(botRuntimeModeLabels[bot.runtimeMode]),
    ...(interaction ? [resolve(interaction)] : []),
  ].join(" · ");
}

export type SentBotMessage = {
  readonly owner: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botName: string;
  readonly environment: string;
  readonly remote?: boolean | undefined;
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
  requestId?: string,
): Extract<BotCommand, { type: "message" }> {
  return {
    type: "message",
    id,
    text,
    ...(source ? { source } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

export type BotSendRequest = {
  readonly owner: string;
  readonly botKey: string;
  readonly text: string;
  readonly sourceId: string | undefined;
  readonly requestId: string;
};

/**
 * The identity a composer's Bot send carries. Sending the same unconfirmed message again from the
 * same composer, to the same Bot, reuses its id so the host delivers it once; anything else is new.
 * Callers forget the request once the host confirms it, so a later identical send is a new message.
 * Each client passes its own generator: React Native has no reliable global `crypto`.
 */
export function botSendRequest(
  unconfirmed: BotSendRequest | null,
  next: Omit<BotSendRequest, "requestId">,
  mint: () => string,
): BotSendRequest {
  return unconfirmed?.owner === next.owner &&
    unconfirmed.botKey === next.botKey &&
    unconfirmed.text === next.text &&
    unconfirmed.sourceId === next.sourceId
    ? unconfirmed
    : { ...next, requestId: mint() };
}

// A host's catch-all for unexpected failures, which can follow a delivery that already happened.
const UNCERTAIN_BOT_HOST_ERROR = "Could not process Bot request.";

const isWordedBotError = Schema.is(
  Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
);

/**
 * What to show when a message to a Bot fails. Hosts word their Bot errors for people; any other
 * failure (a defect, a dropped socket) can carry host paths or settings, so it gets safe advice.
 */
export function botMessageFailure(
  error: unknown,
  resolve: M = mSource,
  resendIsSafe = false,
): string {
  if (isWordedBotError(error) && error.message.trim() && error.message !== UNCERTAIN_BOT_HOST_ERROR)
    return error.message;
  // Only a host that honors request ids can promise a resend won't reach the Bot twice.
  return resendIsSafe
    ? resolve(msg("Delivery unconfirmed. Retry here with the same message to avoid duplicates."))
    : resolve(
        msg("Couldn’t confirm the Bot got your message. Check its chat before sending again."),
      );
}

export type BotSendFailure = {
  readonly owner: string;
  readonly botKey: string;
  readonly message: string;
};

/** A failed Bot send stays beside the composer and Bot it came from, never another thread's. */
export function activeBotSendFailure(
  failure: BotSendFailure | null,
  owner: string,
  botKey: string | undefined,
): BotSendFailure | null {
  return failure?.owner === owner && failure.botKey === botKey ? failure : null;
}

/**
 * The selected Bot's host when it can't take messages and a retry could bring it back.
 * A removed or unsupported host has nothing to reconnect, so it is left to the unavailable notice.
 */
export function offlineBotHost(
  selected: Pick<BotChoice, "environmentId"> | null,
  environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: string };
  }[],
): EnvironmentId | null {
  if (!selected) return null;
  const phase = environments.find((e) => e.environmentId === selected.environmentId)?.connection
    .phase;
  // Automatic retry backoff can run for minutes, so a manual retry stays offered throughout it.
  if (phase === undefined || phase === "connected" || phase === "unsupported") return null;
  return selected.environmentId;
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

export function mobileBotPicker(
  choices: BotChoice[],
  selection: BotChoice | null,
  search: string | null,
  trigger: { kind: string; query: string } | null | undefined,
  recent: readonly string[] = [],
) {
  const current = choices.find((c) => c.key === selection?.key);
  const selected = current ?? selection;
  const mention = search === null && trigger?.kind === "path";
  const query = search ?? trigger?.query ?? "";
  const groups =
    search !== null || mention
      ? groupBotChoices(matchingBots(choices, query, mention), recent)
      : [];
  return {
    selected,
    available: !!current?.project && current.bot.enabled,
    paused: current !== undefined && !current.bot.enabled,
    groups,
    matches: groups.flatMap((group) => group.installations),
    mention,
    empty: groups.length === 0 ? botEmptyState(choices, query, mention) : null,
  };
}

export type MentionSectionKind = "threads" | "files" | "other";

/**
 * Splits `@` results that follow matching Bots into thread, file and other sections, each kept in
 * the menu's order, so a thread named like a Bot can't pass for the Bot.
 */
export function mentionSections<T extends { readonly type: string }>(items: readonly T[]) {
  const sections: { readonly kind: MentionSectionKind; readonly items: T[] }[] = [];
  for (const item of items) {
    const kind = item.type === "thread" ? "threads" : item.type === "path" ? "files" : "other";
    const section = sections.find((candidate) => candidate.kind === kind);
    if (section) section.items.push(item);
    else sections.push({ kind, items: [item] });
  }
  return sections;
}

/** Backspace in an empty composer drops the selected Bot instead of doing nothing. */
export function deselectsBotOnBackspace(input: {
  readonly key: string;
  readonly text: string;
  readonly selected: boolean;
  readonly selectionStart?: number | undefined;
  readonly selectionEnd?: number | undefined;
}) {
  return (
    input.selected &&
    input.key === "Backspace" &&
    input.text.length === 0 &&
    (input.selectionStart ?? 0) === 0 &&
    (input.selectionEnd ?? 0) === 0
  );
}

let sessionRecentBots: readonly string[] = [];
const recentBotListeners = new Set<() => void>();

/** Recent Bots for clients without persistent storage; lasts the app session. */
export const sessionRecentBotStore = {
  get: () => sessionRecentBots,
  remember: (logicalBotId: string) => {
    sessionRecentBots = rememberRecentBot(sessionRecentBots, logicalBotId);
    for (const listener of recentBotListeners) listener();
  },
  subscribe: (listener: () => void) => {
    recentBotListeners.add(listener);
    return () => {
      recentBotListeners.delete(listener);
    };
  },
};
