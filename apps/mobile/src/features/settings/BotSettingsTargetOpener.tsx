import { useAtomValue } from "@effect/atom-react";
import { needsBotHostUpdate, readBotFeatures } from "@t3tools/client-runtime/bot-editor";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { msg, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScopeDenied } from "../../state/session";
import {
  botSettingsStatusNotice,
  botTargetEditorNavigation,
  buildBotEditEditorState,
  isBotSettingsTargetSettled,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  type BotSettingsTargetSettlement,
  type ParsedBotSettingsTarget,
  type SettingsBotsRouteParams,
} from "./botSettingsNavigation";
import { SettingsSection } from "./components/SettingsSection";
import { useScheduledTaskEditor } from "./scheduled-task-editor";
import {
  scheduledTaskEditorHasChanges,
  scheduledTaskEditorSessionAtom,
} from "./scheduled-task-editor-state";
import { BotsFleetScreen } from "./bots/BotsFleetScreen";

type BotsNavigation = NativeStackNavigationProp<{
  SettingsScheduledTaskEdit: undefined;
}>;

/** Finds a Bot to edit on its host, with why it can't be edited yet; `finished` stops the lookup. */
export function useBotSettingsTargetResolution(target: ParsedBotSettingsTarget, finished: boolean) {
  const { isReady: environmentsReady, presentationById } = useEnvironments();
  const targetEnvironmentId = target.kind === "target" ? target.environmentId : null;
  const presentation =
    targetEnvironmentId !== null ? (presentationById.get(targetEnvironmentId) ?? null) : null;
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
  const canOperateBot = useAtomValue(
    serverEnvironment.botCommand.permissionAtom(permissionEnvironmentId),
  );
  const accessDenied = useEnvironmentScopeDenied(
    permissionEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const canQueryTarget =
    !finished &&
    targetEnvironment !== null &&
    targetEnvironment.enabled &&
    targetEnvironment.phase === "connected" &&
    targetEnvironment.serverConfig !== null &&
    !needsBotHostUpdate(targetEnvironment.serverConfig.environment) &&
    !accessDenied;
  const query = useEnvironmentQuery(
    canQueryTarget
      ? serverEnvironment.scheduledTasksLive({
          environmentId: targetEnvironment.environmentId,
          input: {},
        })
      : null,
  );
  const resolution = finished
    ? { kind: "idle" as const }
    : resolveBotSettingsTarget({
        target,
        environmentsReady,
        targetEnvironment,
        canOperateBot,
        accessDenied,
        // A failed refresh can retain the old list while Try again is in flight.
        queryData: query.isSuccess ? query.data : null,
        queryError: query.isPending ? null : query.error,
      });
  const retry = () => {
    if (canQueryTarget) query.refresh();
    if (permissionEnvironmentId !== null && !canOperateBot) {
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(permissionEnvironmentId));
    }
  };
  return { resolution, retry, botFeatures: readBotFeatures(query.data) };
}

function BotSettingsTargetCoordinator(props: {
  readonly target: ParsedBotSettingsTarget;
  readonly editorNavigation: "navigate" | "replace";
  readonly settled: BotSettingsTargetSettlement | null;
  readonly onSettle: (settled: BotSettingsTargetSettlement) => void;
}) {
  const m = useMessages();
  const isFocused = useIsFocused();
  const navigation = useNavigation<BotsNavigation>();
  const { startEditor, draftForEnvironment } = useScheduledTaskEditor();
  const editorSession = useAtomValue(scheduledTaskEditorSessionAtom);
  const hasProtectedDraft =
    editorSession !== null &&
    (editorSession.saving ||
      scheduledTaskEditorHasChanges(editorSession.initial, editorSession.current));
  const targetFinished = isBotSettingsTargetSettled(props.target, props.settled);
  const { resolution, retry: retryTarget } = useBotSettingsTargetResolution(
    props.target,
    targetFinished,
  );
  const focusedRequestKeyRef = useRef<string | null>(null);
  const openReadyTarget = useEffectEvent(() => {
    if (resolution.kind !== "ready" || !navigation.isFocused()) return;
    const latestSession = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
    if (
      latestSession !== null &&
      (latestSession.saving ||
        scheduledTaskEditorHasChanges(latestSession.initial, latestSession.current))
    ) {
      return;
    }
    props.onSettle({ requestKey: resolution.requestKey, outcome: "opened" });
    startEditor(
      buildBotEditEditorState({
        environmentId: resolution.environmentId,
        environmentLabel: resolution.environmentLabel,
        baseDraft: draftForEnvironment(resolution.environmentId),
        bot: resolution.bot,
        triggers: resolution.triggers,
      }),
    );
    if (props.editorNavigation === "replace") navigation.replace("SettingsScheduledTaskEdit");
    else navigation.navigate("SettingsScheduledTaskEdit");
  });
  const dismissTarget = useEffectEvent((requestKey: string) => {
    props.onSettle({ requestKey, outcome: "dismissed" });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the ordinary Bot edit flow once when the requested target resolves while focused, and dismisses pending requests after blur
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
        hasProtectedDraft,
      })
    ) {
      openReadyTarget();
    }
  }, [
    hasProtectedDraft,
    isFocused,
    props.settled,
    props.target.requestKey,
    resolution,
    targetFinished,
  ]);

  if (targetFinished) return null;
  const notice = botSettingsStatusNotice(resolution, m);
  if (notice === null) return null;
  const canRetry = resolution.kind === "unavailable" && resolution.reason === "load-error";
  return (
    <SettingsSection title={notice.title}>
      {notice.description || canRetry ? (
        <View className="gap-3 px-4 py-3">
          {notice.description ? (
            <Text
              className={
                notice.tone === "danger"
                  ? "text-base text-danger-foreground"
                  : "text-base text-foreground-muted"
              }
            >
              {notice.description}
            </Text>
          ) : null}
          {canRetry ? (
            <Button
              size="compact"
              tone="secondary"
              label={m(msg("Try again"))}
              onPress={retryTarget}
            />
          ) : null}
        </View>
      ) : null}
    </SettingsSection>
  );
}

export function SettingsBotsTargetRouteScreen(
  props: StaticScreenProps<SettingsBotsRouteParams | undefined>,
) {
  const target = parseBotSettingsTarget(props.route.params);
  const [settled, setSettled] = useState<BotSettingsTargetSettlement | null>(null);
  return (
    <BotsFleetScreen
      targetBanner={
        target ? (
          <BotSettingsTargetCoordinator
            target={target}
            editorNavigation={botTargetEditorNavigation(props.route.params)}
            settled={settled}
            onSettle={setSettled}
          />
        ) : null
      }
      onUserOpenEditor={
        target
          ? () => setSettled({ requestKey: target.requestKey, outcome: "dismissed" })
          : undefined
      }
    />
  );
}
