import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  botHostWarning,
  groupBotTasks,
  needsBotHostUpdate,
} from "@t3tools/client-runtime/bot-editor";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { getMessages, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { AppState, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
// Expose one accessible press target per action, including inside Android settings rows.
import { Button as BotActionButton } from "../../../components/ui/Button.tsx";
import * as Dialog from "../../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "../components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "../settings-environment-filter";
import { settingsTargetsForProject } from "../settings-environment-filter.logic";
import {
  botTriggerRowWrite,
  botTriggerWriteBlockedText,
  botTriggerWritePath,
  staleBotTriggerText,
} from "./botGuardedTriggers";
import { BotListCard, BotTriggerListRow, type BotTriggerListAction } from "./BotListRows";
import { useBotMutationSend } from "./botMutationSession";
import { sendExactHostTriggerStep } from "./sendExactHostTriggerStep";
import { useBotEditorLaunch } from "./useBotEditorLaunch";

export function SettingsBotsRouteScreen() {
  const gt = useGT();
  const [now, setNow] = useState(Date.now);
  useFocusEffect(() => {
    const updateNow = () => setNow(Date.now());
    updateNow();
    const timer = setInterval(updateNow, 60_000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") updateNow();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  });
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const visibleEnvironments = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  );
  const editor = useBotEditorLaunch();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  return (
    <SettingsScreen title={gt`Bots`} menus={[environmentMenu]}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {visibleEnvironments.length > 0 ? (
          visibleEnvironments.map((environment) => (
            <EnvironmentBots
              key={environment.environmentId}
              environment={environment}
              now={now}
              projectIds={
                selectedProjectKey === null
                  ? null
                  : (selectedGroup?.members
                      .filter(
                        (member) => member.project.environmentId === environment.environmentId,
                      )
                      .map((member) => member.project.id) ?? [])
              }
              onCreate={() => editor.createBot(environment)}
              onEditBot={(bot, triggers) => editor.editBot(environment, bot, triggers)}
              onAddTrigger={(bot) => editor.addTrigger(environment, bot)}
              onEditTrigger={(task) => editor.editTrigger(environment, task)}
            />
          ))
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to view and create Bots.`
              : gt`No environments match these filters. Change the filter above.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentBots({
  environment,
  now,
  projectIds,
  onCreate,
  onEditBot,
  onAddTrigger,
  onEditTrigger,
}: {
  readonly environment: SettingsTarget;
  readonly now: number;
  readonly projectIds: readonly ProjectId[] | null;
  readonly onCreate: () => void;
  readonly onEditBot: (bot: UltraBot, triggers: readonly ScheduledTask[]) => void;
  readonly onAddTrigger: (bot: UltraBot) => void;
  readonly onEditTrigger: (task: ScheduledTask) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const outdated = needsBotHostUpdate(environment.serverConfig?.environment);
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const { triggers } = groupBotTasks(tasks.data?.tasks ?? []);
  const visibleBots = (tasks.data?.bots ?? []).filter(
    (bot) => !projectIds || projectIds.includes(bot.projectId),
  );
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run",
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
    reportFailure: false,
  });
  const failure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void getMessages().then((resolveMessage) => {
        Dialog.alert(title, atomCommandFailureMessage(result, resolveMessage));
      });
    }
  };

  const canMutateBots = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const sendBotMutation = useBotMutationSend();

  const act = async (task: ScheduledTask, action: BotTriggerListAction) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (task.botId !== undefined && action !== "run") {
      await actOnBotTrigger(task, task.botId, action);
      return;
    }
    failure(gt`Could not run task`, await runNow({ environmentId, input: { id: task.id } }));
  };

  /**
   * A Bot trigger's Pause/Resume or Delete expects the revision this list shows, so a change made
   * elsewhere conflicts instead of being overwritten. Only a host proven to predate revision-checked
   * writes takes the old commands.
   */
  const actOnBotTrigger = async (
    task: ScheduledTask,
    botId: string,
    action: "toggle" | "delete",
  ) => {
    const title = action === "toggle" ? gt`Could not update task` : gt`Could not delete task`;
    const path = botTriggerWritePath(tasks.data, canMutateBots);
    if (path === "waiting" || path === "denied") {
      Dialog.alert(title, botTriggerWriteBlockedText(path, m));
      return;
    }
    const write = path === "guarded" ? botTriggerRowWrite(task, botId, action) : null;
    if (write?.kind === "stale") {
      Dialog.alert(title, staleBotTriggerText(m));
      return;
    }
    if (write?.kind === "guarded") {
      const outcome = await sendExactHostTriggerStep(gt, m, {
        environmentId,
        step: write.step,
        cloudAny: tasks.data?.bots?.find((bot) => bot.id === botId)?.cloudMode === "any",
        canMutate: canMutateBots,
        mutationVersion: tasks.data?.botFeatures?.mutationVersion ?? null,
        send: sendBotMutation,
      });
      if (!outcome.ok) Dialog.alert(title, outcome.error);
      return;
    }
    // A legacy host, or a pause/resume this client cannot restate exactly: only the flag flips.
    const result =
      action === "toggle"
        ? await setEnabled({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : await remove({ environmentId, input: { id: task.id } });
    failure(title, result);
  };

  return (
    <SettingsSection
      title={environment.label}
      titleIcon={
        <EnvironmentMachineSymbol
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          size={16}
          tintColorClassName={
            Platform.OS === "android" ? "accent-primary" : "accent-foreground-muted"
          }
        />
      }
    >
      <View className="gap-2 p-3">
        {outdated ? (
          <Text className="text-base text-danger-foreground">{m(botHostWarning)}</Text>
        ) : null}
        <BotActionButton
          label={gt`New Bot`}
          icon="plus"
          tone="primary"
          disabled={!canOperate || outdated}
          onPress={onCreate}
        />
      </View>
      {tasks.error ? (
        <Text className="border-t border-border-subtle p-4 text-base text-danger-foreground">
          {tasks.error}
        </Text>
      ) : !tasks.data ? (
        <Text className="border-t border-border-subtle p-4 text-base text-foreground-muted">
          <T>Loading…</T>
        </Text>
      ) : visibleBots.length === 0 ? (
        outdated ? null : (
          <Text className="border-t border-border-subtle p-4 text-base text-foreground-muted">
            {gt`No Bots found`}
          </Text>
        )
      ) : (
        visibleBots.map((bot) => (
          <View key={bot.id} className="border-t border-border-subtle">
            <BotListCard
              bot={bot}
              environmentId={environmentId}
              allowed={canOperate}
              onEdit={() => onEditBot(bot, triggers.get(bot.id) ?? [])}
              onTrigger={() => onAddTrigger(bot)}
            />
            <View className="pl-4">
              {triggers.get(bot.id)?.map((task, index) => (
                <BotTriggerListRow
                  key={task.id}
                  environmentId={environmentId}
                  bot={bot}
                  task={task}
                  index={index}
                  now={now}
                  timeZone={tasks.data?.timeZone}
                  canOperate={canOperate}
                  onEdit={onEditTrigger}
                  onAct={(target, action) => void act(target, action)}
                />
              ))}
            </View>
          </View>
        ))
      )}
    </SettingsSection>
  );
}
