import { useAtomValue } from "@effect/atom-react";
import {
  botCloudModeLabels,
  botColor,
  botRunLabels,
  readBotCloudMode,
  readBotSkills,
} from "@t3tools/client-runtime/bot-editor";
import {
  botMutationDestination,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import { botTriggerToggleDefinition } from "@t3tools/client-runtime/bot-trigger-draft";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotCommand, BotRun, ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../../i18n/messages.ts";
import { openAppLink } from "../../../navigation/rootNavigation.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../../state/server.ts";
import { Icon } from "../../../ui/Icon.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { showAlert } from "../../../ui/uikit.ts";
import { ActionRow, TextBlock } from "../controls.tsx";
import { alertFailure, FormField, tasksAtom } from "../ScheduledTasksScreen.tsx";
import {
  botChangeRefusal,
  botInstallationRevision,
  botInstallationRunning,
  botWriteAccess,
  botWriteAccessText,
} from "./botChanges.logic.ts";
import { botChangeRunState, submitBotChange } from "./botChanges.ts";
import { botChangeRunNotice, confirmBotRemoval } from "./BotChangeScreen.tsx";
import { BotTriggerRow, type BotTriggerWrites } from "./BotTriggerRow.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

type BotRemoval =
  | { readonly kind: "guarded"; readonly remove: () => void }
  | { readonly kind: "legacy" }
  | { readonly kind: "blocked"; readonly reason: string };

function MobileBot({
  environmentId,
  bot,
  allowed,
  onEdit,
  onTrigger,
  removal,
}: {
  environmentId: EnvironmentId;
  bot: UltraBot;
  allowed: boolean;
  onEdit: () => void;
  onTrigger: () => void;
  /**
   * Guarded removal confirms itself and checks the revision; the plain command is kept only for a
   * host proven to predate reviewed changes. Blocked shows why removal is unavailable.
   */
  removal: BotRemoval;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [assignment, setAssignment] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<readonly BotRun[]>([]);

  const act = async (input: BotCommand) => {
    setBusy(true);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.botCommand, {
      environmentId,
      input,
    });
    setBusy(false);
    if (result._tag === "Failure") {
      alertFailure(m(msg("Bots")), result);
      return;
    }
    if (input.type === "history")
      setRuns(input.offset ? [...runs, ...result.value.runs] : result.value.runs);
    if (input.type === "run") {
      setAssignment("");
      await act({ type: "history", id: bot.id, offset: 0 });
    }
  };
  return (
    <View layout={{ gap: 4 }}>
      <Pressable
        onPress={() => setExpanded(!expanded)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 12,
          paddingBottom: 8,
        }}
      >
        <View
          layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
          style={{ background: botColor(bot.id), cornerRadius: 12 }}
        >
          <Icon name="robot" size={24} color="#ffffff" />
        </View>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={17} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {bot.name}
          </Text>
          <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
            {[
              bot.enabled ? m(msg("Enabled")) : m(msg("Paused")),
              bot.modelSelection.model,
              ...(readBotCloudMode(bot) ? [m(botCloudModeLabels[readBotCloudMode(bot)!])] : []),
              ...(readBotSkills(bot).length > 0
                ? [
                    m(
                      msg`${plural(
                        { count: readBotSkills(bot).length },
                        {
                          one: part`${{ count: readBotSkills(bot).length }} skill`,
                          other: part`${{ count: readBotSkills(bot).length }} skills`,
                        },
                      )}`,
                    ),
                  ]
                : []),
            ].join(" · ")}
          </Text>
        </View>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={15} color={theme.secondary} />
      </Pressable>
      <View layout={{ flexDirection: "row" }}>
        <View layout={{ flex: 1 }}>
          <ActionRow
            icon="pencil"
            title={m(msg("Edit"))}
            disabled={!allowed || busy}
            onPress={onEdit}
          />
        </View>
        <View layout={{ flex: 1.5 }}>
          <ActionRow
            icon="plus"
            title={m(msg("Add trigger"))}
            disabled={!allowed || busy}
            onPress={onTrigger}
          />
        </View>
      </View>
      {expanded ? (
        <>
          <FormField
            label={m(msg("Optional assignment and context"))}
            defaultValue={assignment}
            disabled={busy}
            onChange={setAssignment}
          />
          <ActionRow
            icon="bolt"
            title={m(msg("Run now"))}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "run", id: bot.id, assignment })}
          />
          <ActionRow
            icon="bolt"
            title={bot.enabled ? m(msg("Pause")) : m(msg("Enable"))}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "setEnabled", id: bot.id, enabled: !bot.enabled })}
          />
          <ActionRow
            icon="bolt"
            title={confirm ? m(msg("Remove Bot and triggers")) : m(msg("Remove"))}
            disabled={!allowed || busy || removal.kind === "blocked"}
            onPress={() =>
              removal.kind === "guarded"
                ? removal.remove()
                : removal.kind === "legacy" && confirm
                  ? void act({ type: "delete", id: bot.id })
                  : setConfirm(removal.kind === "legacy")
            }
          />
          {removal.kind === "blocked" ? <TextBlock lines={[removal.reason]} /> : null}
          {confirm && removal.kind === "legacy" ? (
            <ActionRow
              icon="bolt"
              title={m(msg("Cancel"))}
              disabled={!allowed || busy}
              onPress={() => setConfirm(false)}
            />
          ) : null}
          <ActionRow
            icon="bolt"
            title={m(msg("Run history"))}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "history", id: bot.id, offset: 0 })}
          />
          {runs.map((run) => (
            <View key={run.messageId}>
              <ActionRow
                icon="bolt"
                title={
                  new Date(run.requestedAt).toLocaleString() +
                  " · " +
                  (run.timedOut
                    ? m(msg("Timed out"))
                    : run.status
                      ? m(botRunLabels[run.status])
                      : m(msg("Unavailable"))) +
                  " · " +
                  (run.triggerName ?? m(msg("Manual"))) +
                  " · " +
                  run.assignment +
                  (run.mode === "fresh_session"
                    ? " · " + m(msg("Replies go to the current session."))
                    : "")
                }
                disabled={!allowed || busy}
                onPress={() =>
                  openAppLink({
                    kind: "thread",
                    environmentId,
                    threadId: run.threadId,
                    botMessageId: run.messageId,
                  })
                }
              />
            </View>
          ))}
          {runs.length > 0 && runs.length % 50 === 0 ? (
            <ActionRow
              icon="bolt"
              title={m(msg("Load more"))}
              disabled={!allowed || busy}
              onPress={() => void act({ type: "history", id: bot.id, offset: runs.length })}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
}

/**
 * One Bot on one host, with its existing actions, run history and triggers. Every action and the
 * editor address this exact installation.
 */
export function BotInstallationActions(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly now: number;
  readonly logicalBotId: string;
  readonly environmentLabel: string;
  /** Labels of this Bot's other installations in scope, which a removal here keeps. */
  readonly otherLabels: readonly string[];
  /** The Fleet reports a run in progress or queued here, so removal waits. */
  readonly running: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { environmentId } = props;
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const result = useAtomValue(tasksAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canMutate = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  // A failed subscription retains its prior result. Do not seed a new editor from stale Bot rows.
  const data = result._tag === "Success" ? result.value : null;
  if (data === null) {
    return (
      <TextBlock
        lines={[
          result._tag === "Failure"
            ? Cause.hasInterruptsOnly(result.cause)
              ? m(msg("The connection dropped before the tasks loaded."))
              : m(msg("Could not load Bots"))
            : m(msg("Loading…")),
        ]}
        {...(result._tag === "Failure" ? { tone: "danger" as const } : {})}
      />
    );
  }
  const bot = data.bots?.find((entry) => entry.id === props.botId);
  if (bot === undefined) {
    return (
      <TextBlock
        lines={[m(msg("This Bot was deleted or is not available in this environment."))]}
      />
    );
  }
  const triggers = data.tasks.filter((task) => task.botId === bot.id);
  const revision = botInstallationRevision(data, bot.id);
  const destination = botMutationDestination({
    environmentId,
    connected,
    canMutate,
    catalog: data,
  });
  const access = botWriteAccess(destination);
  /** One reviewed trigger step; a refusal stays listed under unfinished changes. */
  const submitTriggerChange = async (change: BotTriggerChange, failureTitle: string) => {
    const destinations = [destination];
    const outcome = await submitBotChange({
      request: {
        logicalBotId: props.logicalBotId,
        hosts: [
          {
            kind: "triggers",
            environmentId,
            botId: bot.id,
            ...(bot.cloudMode === undefined ? {} : { cloudMode: bot.cloudMode }),
            changes: [change],
          },
        ],
      },
      label: bot.name,
      destinations,
    });
    const state = botChangeRunState(outcome, destinations);
    if (state?.view.complete) return;
    const refusal = state === null ? null : botChangeRefusal(state.view, m);
    void showAlert(failureTitle, refusal ?? botChangeRunNotice(outcome, m));
  };
  const blockedReason =
    access === "guarded" || access === "legacy" ? null : botWriteAccessText(access, m);
  const triggerWrites = (task: ScheduledTask): BotTriggerWrites => {
    if (access === "legacy") return { kind: "legacy" };
    const expectedRevision = task.revision;
    if (blockedReason !== null || expectedRevision === undefined)
      return { kind: "blocked", reason: blockedReason ?? m(msg("Reload this Bot to change it.")) };
    return {
      kind: "guarded",
      delete: () =>
        submitTriggerChange(
          { type: "delete", triggerId: task.id, expectedRevision },
          m(msg("Could not delete task")),
        ),
      toggle: async () => {
        const trigger = botTriggerToggleDefinition(task);
        if (trigger === null) {
          // Not representable as a full trigger; the enable flag alone is still safe to flip.
          const outcome = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.setScheduledTaskEnabled,
            { environmentId, input: { id: task.id, enabled: !task.enabled } },
          );
          alertFailure(m(msg("Could not update task")), outcome);
          return;
        }
        await submitTriggerChange(
          { type: "update", triggerId: task.id, expectedRevision, trigger },
          m(msg("Could not update task")),
        );
      },
    };
  };
  const removal: BotRemoval =
    props.running || botInstallationRunning(undefined, triggers)
      ? { kind: "blocked", reason: m(msg("Wait for its runs to finish before removing it.")) }
      : access === "legacy"
        ? { kind: "legacy" }
        : access === "guarded" && revision !== null
          ? {
              kind: "guarded",
              remove: () =>
                void confirmBotRemoval({
                  navigation,
                  resolve: m,
                  logicalBotId: props.logicalBotId,
                  name: bot.name,
                  installations: [{ environmentId, botId: bot.id, revision }],
                  labels: [props.environmentLabel],
                  keeping: props.otherLabels,
                }),
            }
          : { kind: "blocked", reason: blockedReason ?? m(msg("Reload this Bot to remove it.")) };
  return (
    <View>
      <MobileBot
        bot={bot}
        environmentId={environmentId}
        allowed={canOperate}
        removal={removal}
        onEdit={() =>
          navigation.push("ScheduledTask", {
            environmentId,
            taskId: null,
            botAction: "edit",
            botId: bot.id,
          })
        }
        onTrigger={() =>
          navigation.push("ScheduledTask", {
            environmentId,
            taskId: null,
            botAction: "trigger",
            botId: bot.id,
          })
        }
      />
      <View layout={{ paddingLeft: 18 }}>
        {triggers.map((task) => (
          <BotTriggerRow
            key={task.id}
            environmentId={environmentId}
            task={task}
            timeZone={data.timeZone}
            now={props.now}
            ownerPaused={!bot.enabled}
            canOperate={canOperate}
            writes={triggerWrites(task)}
            onEdit={() =>
              navigation.push("ScheduledTask", { environmentId, taskId: task.id, botId: bot.id })
            }
          />
        ))}
      </View>
    </View>
  );
}
