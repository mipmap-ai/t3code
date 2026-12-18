import { botHostWarning } from "@t3tools/client-runtime/bot-editor";
import {
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetRouteParams,
  type BotSettingsTargetUnavailableReason,
  type ParsedBotSettingsTarget,
} from "@t3tools/client-runtime/bot-settings-target";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export {
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetRouteParams as BotsRouteParams,
  type BotSettingsTargetUnavailableReason,
  type ParsedBotSettingsTarget,
};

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
