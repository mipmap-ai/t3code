import { useAtomValue } from "@effect/atom-react";
import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useRef } from "react";

import { useMessages } from "../../../i18n/messages.ts";
import { useIsFocused } from "../../../lib/screenState.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { environmentCatalog, environmentPresentations } from "../../../state/environments.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import {
  environmentSession,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../../state/server.ts";
import { Button } from "../../../ui/Button.tsx";
import {
  botSettingsStatusNotice,
  type BotSettingsTargetSettlement,
  isBotSettingsTargetSettled,
  type ParsedBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
} from "../botSettingsNavigation.ts";
import { Note } from "../controls.tsx";
import { tasksAtom } from "../ScheduledTasksScreen.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const IDLE_TASKS_RESULT = Atom.make(AsyncResult.initial<ScheduledTaskListResult>()).pipe(
  Atom.keepAlive,
);

export function BotSettingsTargetCoordinator(props: {
  readonly target: ParsedBotSettingsTarget;
  readonly settled: BotSettingsTargetSettlement | null;
  readonly onSettle: (settled: BotSettingsTargetSettlement) => void;
}) {
  const m = useMessages();
  const isFocused = useIsFocused();
  const navigation = useNavigation<Navigation>();
  const environmentsReady = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.isReady,
  );
  const targetFinished = isBotSettingsTargetSettled(props.target, props.settled);
  const targetEnvironmentId = props.target.kind === "target" ? props.target.environmentId : null;
  const presentation = useAtomValue(environmentPresentations.presentationsAtom, (map) =>
    targetEnvironmentId !== null ? (map.get(targetEnvironmentId) ?? null) : null,
  );
  const targetEnvironment =
    presentation !== null && targetEnvironmentId !== null
      ? {
          environmentId: targetEnvironmentId,
          label: presentation.entry.target.label,
          enabled: presentation.entry.enabled,
          phase: presentation.connection.phase,
          serverConfig: presentation.serverConfig,
        }
      : null;
  const permissionEnvironmentId = targetEnvironment?.environmentId ?? null;
  const canOperateBot = useEnvironmentScope(permissionEnvironmentId, AuthOrchestrationOperateScope);
  const accessDenied = useEnvironmentScopeDenied(
    permissionEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const canQueryTarget =
    !targetFinished &&
    targetEnvironment !== null &&
    targetEnvironment.enabled &&
    targetEnvironment.phase === "connected" &&
    targetEnvironment.serverConfig !== null &&
    !needsBotHostUpdate(targetEnvironment.serverConfig.environment) &&
    !accessDenied;
  const tasksResult = useAtomValue(
    canQueryTarget ? tasksAtom(targetEnvironment.environmentId) : IDLE_TASKS_RESULT,
  );
  // Failure may still carry the previous list. Opening needs a successful subscription.
  const queryData = canQueryTarget && tasksResult._tag === "Success" ? tasksResult.value : null;
  const queryError =
    canQueryTarget && tasksResult._tag === "Failure" && !tasksResult.waiting
      ? Cause.hasInterruptsOnly(tasksResult.cause)
        ? m(msg("The connection dropped before the tasks loaded."))
        : m(msg("Could not load Bots"))
      : null;
  const resolution = targetFinished
    ? { kind: "idle" as const }
    : resolveBotSettingsTarget({
        target: props.target,
        environmentsReady,
        targetEnvironment,
        canOperateBot,
        accessDenied,
        queryData,
        queryError,
      });
  const focusedRequestKeyRef = useRef<string | null>(null);
  const openReadyTarget = useEffectEvent(() => {
    if (resolution.kind !== "ready" || !navigation.isFocused()) return;
    props.onSettle({ requestKey: resolution.requestKey, outcome: "opened" });
    navigation.push("ScheduledTask", {
      environmentId: resolution.environmentId,
      taskId: null,
      botAction: "edit",
      botId: resolution.bot.id,
    });
  });
  const dismissTarget = useEffectEvent((requestKey: string) => {
    props.onSettle({ requestKey, outcome: "dismissed" });
  });

  useEffect(() => {
    if (targetFinished) return;
    if (!isFocused) {
      if (focusedRequestKeyRef.current === props.target.requestKey) {
        focusedRequestKeyRef.current = null;
        dismissTarget(props.target.requestKey);
      }
      return;
    }
    focusedRequestKeyRef.current = props.target.requestKey;
    if (
      shouldOpenBotSettingsTarget({
        resolution,
        settled: props.settled,
        isFocused,
      })
    ) {
      openReadyTarget();
    }
  }, [isFocused, props.settled, props.target.requestKey, resolution, targetFinished]);

  if (targetFinished) return null;
  const notice = botSettingsStatusNotice(resolution, m);
  if (notice === null) return null;
  const canRetry = resolution.kind === "unavailable" && resolution.reason === "load-error";
  const retryTarget = () => {
    if (canQueryTarget && targetEnvironment !== null) {
      appAtomRegistry.refresh(tasksAtom(targetEnvironment.environmentId));
    }
    if (permissionEnvironmentId !== null && !canOperateBot) {
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(permissionEnvironmentId));
    }
  };
  if (!canRetry) {
    return (
      <Note {...(notice.tone === "danger" ? { tone: "danger" as const } : {})}>{notice.text}</Note>
    );
  }
  return (
    <View layout={{ gap: 10 }}>
      <Note {...(notice.tone === "danger" ? { tone: "danger" as const } : {})}>{notice.text}</Note>
      <Button compact tone="secondary" label={m(msg("Try Again"))} onPress={retryTarget} />
    </View>
  );
}
