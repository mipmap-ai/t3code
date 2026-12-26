import { botHostWarning, botPreset } from "@t3tools/client-runtime/bot-editor";
import {
  subscribeBotSettingsRequests,
  type BotSettingsNavigationTarget,
} from "@t3tools/client-runtime/bot-settings-navigation";
import {
  isBotSettingsTargetSettled,
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetSettlement,
  type BotSettingsTargetUnavailableReason,
  type ParsedBotSettingsTarget,
} from "@t3tools/client-runtime/bot-settings-target";
import { taskToBotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import type { NavigationState, PartialState } from "@react-navigation/native";
import { msg } from "gt-react-native";
import { useEffect, useEffectEvent } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { findLinkedRoute, updateLinkedRoute } from "../../lib/appLinking";
import type { ScheduledTaskEditor } from "./scheduled-task-editor-state";
import type { ScheduledTaskDraft } from "./scheduledTaskDraft";
import { botTriggerRevisionsOf } from "./bots/botGuardedTriggers";

export {
  isBotSettingsTargetSettled,
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetSettlement,
  type BotSettingsTargetUnavailableReason,
  type ParsedBotSettingsTarget,
};

export type SettingsBotsRouteParams = {
  readonly environmentId?: string | undefined;
  readonly botId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly requestId?: string | undefined;
  /** Set when a chat opened the editor: the editor replaces this page so Back and Save return to it. */
  readonly origin?: "chat" | undefined;
};

/**
 * Opens a Bot's editor right above the chat it was tapped in instead of resetting to the Settings
 * tab, so leaving the editor (Back or Save) lands on that chat with its draft still in place.
 */
export function openBotEditorFromChat(
  navigation: {
    readonly dispatch: (action: {
      type: "PUSH";
      payload: { name: "SettingsBots"; params: SettingsBotsRouteParams };
    }) => void;
  },
  target: { readonly environmentId: EnvironmentId; readonly botId: string },
) {
  // Same shape as `StackActions.push`, which would pull React Native into node tests.
  navigation.dispatch({
    type: "PUSH",
    payload: {
      name: "SettingsBots",
      params: {
        environmentId: target.environmentId,
        botId: target.botId,
        requestId: nextBotSettingsRequestId(),
        origin: "chat",
      },
    },
  });
}

/** How the Bots page opens a resolved target's editor: a chat's request leaves no Bots page behind. */
export function botTargetEditorNavigation(params: SettingsBotsRouteParams | undefined) {
  return params?.origin === "chat" ? ("replace" as const) : ("navigate" as const);
}

/**
 * Stamps deep links targeting a Bot with a fresh requestId so repeated opens re-trigger after Back,
 * while leaving editor state untouched so an open editor's discard guard can intercept first.
 */
export function takeBotSettingsLink(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  const route = findLinkedRoute(state, ["SettingsBots"]);
  if (!route) return state;
  const params = route.params as Readonly<Record<string, unknown>> | undefined;
  const parsed = parseBotSettingsTarget(params);
  if (parsed === null) return state;
  const requestId = nextBotSettingsRequestId();
  return updateLinkedRoute(state, ["SettingsBots"], (current) => ({
    ...current,
    params: {
      ...(parsed.kind === "target" ? { environmentId: parsed.environmentId } : {}),
      botId: parsed.botId,
      requestId,
    },
  }));
}

export function botSettingsStatusNotice(
  resolution: BotSettingsTargetResolution,
  resolve: MessageResolver,
): {
  readonly title: string;
  readonly description?: string;
  readonly tone: "muted" | "danger";
} | null {
  if (resolution.kind === "loading") {
    return {
      title: resolve(msg("Loading Bots…")),
      tone: "muted",
    };
  }
  if (resolution.kind !== "unavailable") return null;
  switch (resolution.reason) {
    case "environment-missing":
      return {
        title: resolve(msg("Bot unavailable")),
        description: resolve(msg("This environment is no longer available.")),
        tone: "danger",
      };
    case "environment-disconnected":
      return {
        title: resolve(msg("Bot unavailable")),
        description: resolution.environmentLabel
          ? resolve(msg`Reconnect ${{ label: resolution.environmentLabel }} to view its Bots.`)
          : resolve(msg("Reconnect this environment to view its Bots.")),
        tone: "danger",
      };
    case "host-outdated":
      return {
        title: resolve(msg("Bot unavailable")),
        description: resolve(botHostWarning),
        tone: "danger",
      };
    case "access-denied":
      return {
        title: resolve(msg("Bot unavailable")),
        description: resolution.environmentLabel
          ? resolve(
              msg`You do not have permission to edit Bots on ${{ label: resolution.environmentLabel }}.`,
            )
          : resolve(msg("You do not have permission to edit Bots on this environment.")),
        tone: "danger",
      };
    case "load-error":
      return {
        title: resolve(msg("Could not load Bots")),
        ...(resolution.error !== undefined ? { description: resolution.error } : {}),
        tone: "danger",
      };
    case "bot-missing":
      return {
        title: resolve(msg("Bot unavailable")),
        description: resolution.environmentLabel
          ? resolve(
              msg`This Bot was deleted or is not available on ${{ label: resolution.environmentLabel }}.`,
            )
          : resolve(msg("This Bot was deleted or is not available in this environment.")),
        tone: "danger",
      };
  }
}

export function buildBotEditEditorState(input: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly baseDraft: ScheduledTaskDraft;
  readonly bot: UltraBot;
  readonly triggers: ReadonlyArray<ScheduledTask>;
}): ScheduledTaskEditor {
  const loadedTriggers = input.triggers.map(taskToBotTriggerDraft);
  const botTriggerBaselines = Object.fromEntries(loadedTriggers.map((entry) => [entry.id, entry]));
  const revisions = Object.entries(botTriggerRevisionsOf(input.triggers));
  return {
    environmentId: input.environmentId,
    environmentLabel: input.environmentLabel,
    draft: {
      ...input.baseDraft,
      ...botPreset({ kind: "edit", bot: input.bot }),
      botDraftId: input.bot.id,
      botBaseline: input.bot,
      botTriggers: loadedTriggers,
      botTriggerBaselines,
      ...(revisions.length > 0 ? { botTriggerRevisions: Object.fromEntries(revisions) } : {}),
      removedBotTriggerIds: [],
      botSaveFailure: null,
      botTriggerErrors: undefined,
    },
  };
}

export function useThreadBotSettingsNavigation(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly isFocused: boolean;
  readonly isAppActive: boolean;
  readonly canNavigateNow: () => boolean;
  readonly onOpen: (target: BotSettingsNavigationTarget) => void;
}): void {
  const handleRequest = useEffectEvent((target: BotSettingsNavigationTarget) => {
    if (!input.canNavigateNow()) return;
    input.onOpen(target);
  });
  const active = shouldSubscribeBotSettingsInThread({
    isDraft: false,
    isFocused: input.isFocused,
    isAppActive: input.isAppActive,
    environmentId: input.environmentId,
    threadId: input.threadId,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to live bot-settings navigation requests while this regular thread is focused in the foreground
  useEffect(() => {
    if (!active || input.environmentId === null || input.threadId === null) return;
    return subscribeBotSettingsRequests(input.environmentId, input.threadId, handleRequest);
  }, [active, input.environmentId, input.threadId]);
}
