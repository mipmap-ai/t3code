import {
  subscribeBotSettingsRequests,
  type BotSettingsNavigationTarget,
} from "@t3tools/client-runtime/bot-settings-navigation";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { shouldSubscribeBotSettingsInThread } from "./botSettingsNavigation.logic.ts";

export {
  botSettingsStatusNotice,
  isBotSettingsTargetSettled,
  nextBotSettingsRequestId,
  parseBotSettingsTarget,
  planNitroBotSettingsNavigation,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  type BotsRouteParams,
  type BotSettingsTargetEnvironment,
  type BotSettingsTargetResolution,
  type BotSettingsTargetSettlement,
  type BotSettingsTargetUnavailableReason,
  type NitroBotSettingsNavigationPlan,
  type NitroBotSettingsNavigationRoute,
  type ParsedBotSettingsTarget,
} from "./botSettingsNavigation.logic.ts";

export function useAppActive(): boolean {
  return useSyncExternalStore(onAppStateChange, () => currentAppState() === "active");
}

export function useThreadBotSettingsNavigation(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly isFocused: boolean;
  readonly isAppActive: boolean;
  readonly inspectorActive: boolean;
  readonly canNavigateNow: () => boolean;
  readonly onOpen: (target: BotSettingsNavigationTarget) => void;
}): void {
  const handleRequest = useEffectEvent((target: BotSettingsNavigationTarget) => {
    if (!input.canNavigateNow()) return;
    input.onOpen(target);
  });
  const active = shouldSubscribeBotSettingsInThread({
    isFocused: input.isFocused,
    isAppActive: input.isAppActive,
    inspectorActive: input.inspectorActive,
    environmentId: input.environmentId,
    threadId: input.threadId,
  });

  useEffect(() => {
    if (!active || input.environmentId === null || input.threadId === null) return;
    return subscribeBotSettingsRequests(input.environmentId, input.threadId, handleRequest);
  }, [active, input.environmentId, input.threadId]);
}
