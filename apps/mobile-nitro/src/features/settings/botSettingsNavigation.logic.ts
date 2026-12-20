import { botHostWarning } from "@t3tools/client-runtime/bot-editor";
import {
  isBotSettingsTargetSettled,
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetRouteParams,
  type BotSettingsTargetSettlement,
  type BotSettingsTargetUnavailableReason,
  type ParsedBotSettingsTarget,
} from "@t3tools/client-runtime/bot-settings-target";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export {
  isBotSettingsTargetSettled,
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetRouteParams as BotsRouteParams,
  type BotSettingsTargetSettlement,
  type BotSettingsTargetUnavailableReason,
  type ParsedBotSettingsTarget,
};

export type NitroBotSettingsNavigationRoute = {
  readonly key: string;
  readonly name: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
};

export type NitroBotSettingsNavigationPlan =
  | {
      readonly kind: "navigate-initial";
      readonly params: BotSettingsTargetRouteParams;
    }
  | { readonly kind: "focus-tab" }
  | {
      readonly kind: "update-top-bots";
      readonly stackKey: string;
      readonly routeKey: string;
      readonly params: BotSettingsTargetRouteParams;
    }
  | {
      readonly kind: "pop-clean-editor-to-bots";
      readonly stackKey: string;
      readonly params: BotSettingsTargetRouteParams;
    }
  | {
      readonly kind: "push-bots";
      readonly stackKey: string;
      readonly params: BotSettingsTargetRouteParams;
    };

/**
 * Plans SettingsTab navigation for a targeted Bot open without dispatching `SHOW_DETAIL`, so
 * retained Settings detail screens (e.g. unsaved Project rename, Worktrees draft, or dirty
 * ScheduledTask editor) stay mounted and never suffer unmount side effects.
 */
export function planNitroBotSettingsNavigation(input: {
  readonly target: ParsedBotSettingsTarget;
  readonly requestId: string;
  readonly settingsStack:
    | {
        readonly key: string;
        readonly index?: number | undefined;
        readonly routes: ReadonlyArray<NitroBotSettingsNavigationRoute>;
      }
    | undefined;
  readonly hasDirtyScheduledTaskEditor: boolean;
  /** A multi-host Bot edit with staged values or an unfinished save. */
  readonly hasUnsavedBotConfiguration?: boolean;
}): NitroBotSettingsNavigationPlan {
  const botParams: BotSettingsTargetRouteParams = {
    ...(input.target.kind === "target" ? { environmentId: input.target.environmentId } : {}),
    botId: input.target.botId,
    requestId: input.requestId,
  };
  const stack = input.settingsStack;
  if (stack === undefined) {
    return { kind: "navigate-initial", params: botParams };
  }
  const topIndex = stack.index ?? stack.routes.length - 1;
  const top = stack.routes[topIndex] ?? stack.routes.at(-1);
  if (
    input.target.kind === "target" &&
    top?.name === "ScheduledTask" &&
    top.params?.botAction === "edit" &&
    top.params?.environmentId === input.target.environmentId &&
    top.params?.botId === input.target.botId
  ) {
    return { kind: "focus-tab" };
  }
  if (top?.name === "Bots") {
    return {
      kind: "update-top-bots",
      stackKey: stack.key,
      routeKey: top.key,
      params: botParams,
    };
  }
  // Fleet pages above Bots hold no drafts, and a clean Bot editor loses nothing, so they pop. A
  // field screen may hold typed text that is not staged yet, so it never pops.
  const botsIndex = stack.routes.slice(0, topIndex).findLastIndex((route) => route.name === "Bots");
  const above = botsIndex < 0 ? [] : stack.routes.slice(botsIndex + 1, topIndex + 1);
  const poppable =
    above.length > 0 &&
    above.every(
      (route) =>
        route.name === "BotOverview" ||
        route.name === "BotsManage" ||
        route.name === "BotChange" ||
        ((route.name === "BotConfigure" || route.name === "BotConfigureReview") &&
          input.hasUnsavedBotConfiguration !== true) ||
        (route.name === "ScheduledTask" &&
          route.params?.botAction === "edit" &&
          !input.hasDirtyScheduledTaskEditor),
    );
  if (poppable) {
    return {
      kind: "pop-clean-editor-to-bots",
      stackKey: stack.key,
      params: botParams,
    };
  }
  return {
    kind: "push-bots",
    stackKey: stack.key,
    params: botParams,
  };
}

export function botSettingsStatusNotice(
  resolution: BotSettingsTargetResolution,
  resolve: MessageResolver,
): { readonly text: string; readonly tone: "muted" | "danger" } | null {
  if (resolution.kind === "loading") {
    return {
      text: resolve(msg("Loading Bots…")),
      tone: "muted",
    };
  }
  if (resolution.kind !== "unavailable") return null;
  switch (resolution.reason) {
    case "environment-missing":
      return {
        text: resolve(msg("This environment is no longer available.")),
        tone: "danger",
      };
    case "environment-disconnected":
      return {
        text: resolution.environmentLabel
          ? resolve(msg`Reconnect ${{ label: resolution.environmentLabel }} to view its Bots.`)
          : resolve(msg("Reconnect this environment to view its Bots.")),
        tone: "danger",
      };
    case "host-outdated":
      return {
        text: resolve(botHostWarning),
        tone: "danger",
      };
    case "access-denied":
      return {
        text: resolution.environmentLabel
          ? resolve(
              msg`You do not have permission to edit Bots on ${{ label: resolution.environmentLabel }}.`,
            )
          : resolve(msg("You do not have permission to edit Bots on this environment.")),
        tone: "danger",
      };
    case "load-error":
      return {
        text: resolution.error ?? resolve(msg("Could not load Bots")),
        tone: "danger",
      };
    case "bot-missing":
      return {
        text: resolution.environmentLabel
          ? resolve(
              msg`This Bot was deleted or is not available on ${{ label: resolution.environmentLabel }}.`,
            )
          : resolve(msg("This Bot was deleted or is not available in this environment.")),
        tone: "danger",
      };
  }
}
