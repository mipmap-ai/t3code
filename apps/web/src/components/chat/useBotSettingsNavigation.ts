import {
  subscribeBotSettingsRequests,
  type BotSettingsNavigationTarget,
} from "@t3tools/client-runtime/bot-settings-navigation";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import {
  getDocumentActivity,
  subscribeDocumentActivity,
  type DocumentActivity,
} from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";

function isBotSettingsNavigationActive(visible: boolean, activity: DocumentActivity): boolean {
  return visible && activity.visible && activity.focused;
}

export function useBotSettingsNavigation(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
}): void {
  const { environmentId, threadId, visible } = input;
  const view = useOwnerWindow();
  const navigate = useNavigate();

  const openBotSettings = useStableCallback((target: BotSettingsNavigationTarget) => {
    const search = {
      environmentId: target.environmentId,
      botId: target.botId,
    };
    void navigate({
      to: "/settings/bots",
      search,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to transient bot-settings navigation requests only while this chat pane is visible and its window is focused
  useEffect(() => {
    if (!visible) return;
    let unsubscribeRequest: (() => void) | null = null;
    const syncSubscription = () => {
      if (isBotSettingsNavigationActive(visible, getDocumentActivity(view))) {
        if (unsubscribeRequest === null) {
          unsubscribeRequest = subscribeBotSettingsRequests(
            environmentId,
            threadId,
            openBotSettings,
          );
        }
        return;
      }
      if (unsubscribeRequest !== null) {
        unsubscribeRequest();
        unsubscribeRequest = null;
      }
    };
    syncSubscription();
    const stopActivity = subscribeDocumentActivity(syncSubscription, view);
    return () => {
      stopActivity();
      if (unsubscribeRequest !== null) {
        unsubscribeRequest();
        unsubscribeRequest = null;
      }
    };
  }, [environmentId, openBotSettings, threadId, view, visible]);
}
