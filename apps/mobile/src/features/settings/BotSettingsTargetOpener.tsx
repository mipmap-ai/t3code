import { useAtomValue } from "@effect/atom-react";
import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import {
  botSettingsStatusNotice,
  buildBotEditEditorState,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  type ParsedBotSettingsTarget,
  type SettingsBotsRouteParams,
} from "./botSettingsNavigation";
import { SettingsSection } from "./components/SettingsSection";
import { useScheduledTaskEditor } from "./scheduled-task-editor";
import { SettingsBotsRouteScreen } from "./SettingsScheduledTasksRouteScreen";

type BotsNavigation = NativeStackNavigationProp<{
  SettingsScheduledTaskEdit: undefined;
}>;

type SettledBotTarget = {
  readonly requestKey: string;
  readonly outcome: "opened" | "dismissed" | "unavailable";
};

function BotSettingsTargetCoordinator(props: {
  readonly target: ParsedBotSettingsTarget;
  readonly settled: SettledBotTarget | null;
  readonly onSettle: (settled: SettledBotTarget) => void;
}) {
  const m = useMessages();
  const isFocused = useIsFocused();
  const navigation = useNavigation<BotsNavigation>();
  const { startEditor, draftForEnvironment } = useScheduledTaskEditor();
  const { isReady: environmentsReady, presentationById } = useEnvironments();
  const settledForTarget =
    props.settled?.requestKey === props.target.requestKey ? props.settled : null;
  const targetFinished = settledForTarget !== null && settledForTarget.outcome !== "unavailable";
  const targetEnvironmentId = props.target.kind === "target" ? props.target.environmentId : null;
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
    !targetFinished &&
    targetEnvironment !== null &&
    targetEnvironment.enabled &&
    targetEnvironment.phase === "connected" &&
    targetEnvironment.serverConfig !== null &&
    !needsBotHostUpdate(targetEnvironment.serverConfig.environment.databaseMigration) &&
    !accessDenied;
  const query = useEnvironmentQuery(
    canQueryTarget
      ? serverEnvironment.scheduledTasksLive({
          environmentId: targetEnvironment.environmentId,
          input: {},
        })
      : null,
  );
  const resolution = targetFinished
    ? { kind: "idle" as const }
    : resolveBotSettingsTarget({
        target: props.target,
        environmentsReady,
        targetEnvironment,
        canOperateBot,
        accessDenied,
        queryData: query.data,
        queryError: query.error,
      });
  const alreadySettled = settledForTarget !== null;
  const openReadyTarget = useEffectEvent(() => {
    if (resolution.kind !== "ready" || !navigation.isFocused()) return;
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
    navigation.navigate("SettingsScheduledTaskEdit");
  });
  const settleUnavailable = useEffectEvent((requestKey: string) => {
    props.onSettle({ requestKey, outcome: "unavailable" });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the ordinary Bot edit flow once when the requested target resolves while this screen is focused
  useEffect(() => {
    if (alreadySettled || !isFocused) return;
    if (resolution.kind === "ready") {
      openReadyTarget();
    } else if (resolution.kind === "unavailable") {
      settleUnavailable(resolution.requestKey);
    }
  }, [alreadySettled, isFocused, resolution]);

  if (targetFinished) return null;
  const notice = botSettingsStatusNotice(resolution, m);
  if (notice === null) return null;
  return (
    <SettingsSection title={notice.title}>
      {notice.description ? (
        <View className="px-4 py-3">
          <Text
            className={
              notice.tone === "danger"
                ? "text-base text-danger-foreground"
                : "text-base text-foreground-muted"
            }
          >
            {notice.description}
          </Text>
        </View>
      ) : null}
    </SettingsSection>
  );
}

export function SettingsBotsTargetRouteScreen(
  props: StaticScreenProps<SettingsBotsRouteParams | undefined>,
) {
  const target = parseBotSettingsTarget(props.route.params);
  const [settled, setSettled] = useState<SettledBotTarget | null>(null);
  return (
    <SettingsBotsRouteScreen
      targetBanner={
        target ? (
          <BotSettingsTargetCoordinator target={target} settled={settled} onSettle={setSettled} />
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
