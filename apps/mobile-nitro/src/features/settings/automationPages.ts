import { groupBotTasks } from "@t3tools/client-runtime/bot-editor";
import type { ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import { msg, type Msg } from "gt-i18n";

import type { ServerSettingsPage } from "../../routes.ts";

export type AutomationListMode = "bots" | "scheduledTasks";

export interface AutomationPageData {
  readonly mode: AutomationListMode;
  readonly bots: readonly UltraBot[];
  readonly triggersByBotId: ReadonlyMap<string, readonly ScheduledTask[]>;
  readonly standaloneTasks: readonly ScheduledTask[];
}

export function selectAutomationPageData(
  mode: AutomationListMode,
  data: {
    readonly bots?: readonly UltraBot[] | undefined;
    readonly tasks?: readonly ScheduledTask[] | undefined;
  } | null,
): AutomationPageData {
  const { standalone, triggers } = groupBotTasks(data?.tasks ?? []);
  if (mode === "bots") {
    return {
      mode,
      bots: data?.bots ?? [],
      triggersByBotId: triggers,
      standaloneTasks: [],
    };
  }
  return {
    mode,
    bots: [],
    triggersByBotId: new Map(),
    standaloneTasks: standalone,
  };
}

export type AgentSettingsRowDestination =
  | { readonly kind: "page"; readonly screen: "Providers" | "Bots" | "ScheduledTasks" }
  | { readonly kind: "server"; readonly page: ServerSettingsPage };

export interface AgentSettingsRowDescriptor {
  readonly id: "providers" | "threads" | "bots" | "scheduled-tasks";
  readonly icon: string;
  readonly title: string | Msg;
  readonly requiresServer: boolean;
  readonly terms: ReadonlyArray<string | Msg>;
  readonly destination: AgentSettingsRowDestination;
}

export const AGENT_SETTINGS_ROWS: ReadonlyArray<AgentSettingsRowDescriptor> = [
  {
    id: "providers",
    icon: "person.crop.circle",
    title: msg("Providers"),
    requiresServer: true,
    terms: [
      msg("Show in Usage"),
      msg("Native sessions"),
      msg({ context: "settings field, the program a provider runs" })`Command`,
      msg("Display name"),
      msg("Name"),
      msg({ context: "settings search keyword" })`provider accounts`,
      "codex",
      "claude",
      "cursor",
      "opencode",
      "copilot",
      msg({ context: "settings search keyword" })`sign in`,
      msg({ context: "settings search keyword" })`auth`,
      msg({ context: "settings search keyword" })`environment variables`,
      msg({ context: "settings search keyword" })`API key`,
      msg({ context: "settings search keyword" })`binary path`,
      msg({ context: "settings search keyword" })`models`,
    ],
    destination: { kind: "page", screen: "Providers" },
  },
  {
    id: "threads",
    icon: "text.bubble",
    title: msg("Threads"),
    requiresServer: true,
    terms: [
      msg("Auto-settle"),
      msg({ context: "settings search keyword" })`new threads`,
      msg({ context: "settings search keyword" })`default workspace`,
      msg({ context: "settings search keyword" })`default permissions`,
      msg({ context: "settings search keyword" })`response streaming`,
      msg("Agent browser access"),
      msg({ context: "settings search keyword" })`browser access`,
      msg({ context: "settings search keyword" })`suggest next prompt`,
      msg({ context: "settings search keyword" })`tab complete`,
      msg({ context: "settings search keyword" })`autocomplete`,
      msg({ context: "settings search keyword" })`auto-settle`,
    ],
    destination: { kind: "server", page: "threads" },
  },
  {
    id: "bots",
    icon: "robot",
    title: msg("Bots"),
    requiresServer: false,
    terms: [
      msg({ context: "settings search keyword" })`automations`,
      msg("New Bot"),
      msg("Add trigger"),
      msg("Triggers"),
      msg({ context: "settings search keyword" })`webhook`,
    ],
    destination: { kind: "page", screen: "Bots" },
  },
  {
    id: "scheduled-tasks",
    icon: "clock",
    title: msg("Scheduled tasks"),
    requiresServer: false,
    terms: [
      msg({ context: "settings search keyword" })`automations`,
      msg({ context: "settings search keyword" })`schedule`,
      "cron",
      msg({ context: "settings search keyword" })`recurring`,
      msg({ context: "settings search keyword" })`webhook`,
    ],
    destination: { kind: "page", screen: "ScheduledTasks" },
  },
];

export function selectedSettingsRowId(
  detail: { readonly name: string; readonly params: Readonly<Record<string, unknown>> } | null,
): string | null {
  if (detail === null) return null;
  switch (detail.name) {
    case "Environments":
    case "Environment":
    case "AddEnvironment":
      return "environments";
    case "Access":
    case "AccessPermissions":
    case "AccessClient":
    case "PairingLink":
      return "access";
    case "Notifications":
      return "notifications";
    case "General":
    case "Language":
      return "general";
    case "Appearance":
      return "appearance";
    case "ThreadRows":
      return "thread-rows";
    case "NavigationTabs":
      return "navigation-tabs";
    case "Chat":
      return "chat";
    case "Keyboard":
      return "keyboard";
    case "Voice":
    case "VoiceModels":
    case "CloudVoice":
      return "voice";
    case "Providers":
    case "ProviderEnvironments":
    case "Provider":
    case "ProviderModels":
    case "CustomModel":
    case "CustomModelOption":
    case "CustomModelChoice":
    case "CustomModelCopy":
    case "ProviderSecret":
    case "ProviderSessions":
    case "ProviderVariable":
    case "UsageSource":
    case "UsageSourceForm":
    case "TextGenerator":
    case "TextGeneratorForm":
    case "TextGeneratorModels":
    case "AddProvider":
    case "AddProviderEnvironments":
    case "AddProviderAgent":
    case "AddProviderDetails":
    case "AddProviderVariable":
    case "AddProviderSecret":
    case "AddProviderSignIn":
      return "providers";
    case "ServerSettings":
      return typeof detail.params.page === "string" ? detail.params.page : null;
    case "Bots":
    case "BotsManage":
    case "BotOverview":
    case "BotConfigure":
    case "BotConfigureField":
    case "BotConfigureReview":
    case "BotNew":
    case "BotNewTrigger":
    case "BotNewReview":
    case "BotChange":
      return "bots";
    case "ScheduledTasks":
      return "scheduled-tasks";
    case "Tools":
    case "ToolsServer":
    case "McpServer":
    case "McpServerVariable":
      return "tools";
    case "ScheduledTask":
      return typeof detail.params.botAction === "string" || typeof detail.params.botId === "string"
        ? "bots"
        : "scheduled-tasks";
    case "HomeWidgets":
      return "home-widgets";
    case "Projects":
    case "Project":
      return "projects";
    case "Labs":
      return "labs";
    case "About":
    case "ClientStorage":
    case "Diagnostics":
    case "Licenses":
    case "LicenseDetail":
    case "Legal":
      return "about";
    case "Archive":
      return "archive";
    case "OverflowChats":
      return "overflow-threads";
    case "OverflowPullRequests":
      return "overflow-pullRequests";
    case "OverflowIssues":
      return "overflow-issues";
    case "OverflowUsage":
      return "overflow-usage";
    default:
      return null;
  }
}
