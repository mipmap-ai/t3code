import {
  botCloudModeLabels,
  botColor,
  botRunLabels,
  readBotCloudMode,
  readBotSkills,
} from "@t3tools/client-runtime/bot-editor";
import { formatBotIntervalSummary } from "@t3tools/client-runtime/bot-trigger-draft";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  scheduledTaskThreadMode,
  type BotCommand,
  type BotRun,
  type ScheduledTask,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { msg, part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
// Expose one accessible press target per action, including inside Android settings rows.
import { Button as BotActionButton } from "../../../components/ui/Button.tsx";
import * as Dialog from "../../../components/ui/Dialog";
import { Menu } from "../../../components/ui/Menu";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { formatNextScheduledTaskRun } from "../scheduledTaskPresentation";
import { describeSchedule } from "../SettingsScheduledTasksRouteScreen";
import { BotFormField } from "./BotFormField";

export type BotTriggerListAction = "run" | "toggle" | "delete";

export function BotListCard({
  environmentId,
  bot,
  allowed,
  onEdit,
  onTrigger,
}: {
  environmentId: EnvironmentId;
  bot: UltraBot;
  allowed: boolean;
  onEdit: () => void;
  onTrigger: () => void;
}) {
  const m = useMessages();
  const [assignment, setAssignment] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<readonly BotRun[]>([]);
  const selectDetail = useSelectWorkspaceDetail();
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const act = async (input: BotCommand) => {
    setBusy(true);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        Dialog.alert(m(msg("Bots")), atomCommandFailureMessage(result, m));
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
    <View className="gap-2 p-3">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-[48px] flex-row items-center gap-3"
      >
        <View
          className="size-10 items-center justify-center rounded-xl"
          style={{ backgroundColor: botColor(bot.id) }}
        >
          <SymbolView name="robot" size={24} tintColor="#ffffff" />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
            {bot.name}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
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
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={15}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </Pressable>
      <View className="flex-row flex-wrap gap-2">
        <BotActionButton
          label={m(msg("Edit"))}
          accessibilityLabel={m(msg`Edit ${{ name: bot.name }}`)}
          disabled={!allowed || busy}
          onPress={onEdit}
        />
        <BotActionButton
          label={m(msg("Add trigger"))}
          accessibilityLabel={m(msg`Add trigger for ${{ name: bot.name }}`)}
          disabled={!allowed || busy}
          onPress={onTrigger}
        />
      </View>
      {expanded ? (
        <>
          <BotFormField
            label={m(msg("Optional assignment and context"))}
            value={assignment}
            disabled={busy}
            onChange={setAssignment}
          />
          <BotActionButton
            label={m(msg("Run now"))}
            accessibilityLabel={`${m(msg("Run now"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "run", id: bot.id, assignment })}
          />
          <BotActionButton
            label={bot.enabled ? m(msg("Pause")) : m(msg("Enable"))}
            accessibilityLabel={`${bot.enabled ? m(msg("Pause")) : m(msg("Enable"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "setEnabled", id: bot.id, enabled: !bot.enabled })}
          />
          <BotActionButton
            label={confirm ? m(msg("Remove Bot and triggers")) : m(msg("Remove"))}
            accessibilityLabel={`${confirm ? m(msg("Remove Bot and triggers")) : m(msg("Remove"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => (confirm ? void act({ type: "delete", id: bot.id }) : setConfirm(true))}
          />
          {confirm ? (
            <BotActionButton
              label={m(msg("Cancel"))}
              accessibilityLabel={`${m(msg("Cancel"))}, ${bot.name}`}
              disabled={!allowed || busy}
              onPress={() => setConfirm(false)}
            />
          ) : null}
          <BotActionButton
            label={m(msg("Run history"))}
            accessibilityLabel={`${m(msg("Run history"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "history", id: bot.id, offset: 0 })}
          />
          {runs.map((run) => (
            <View key={run.messageId}>
              <BotActionButton
                label={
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
                onPress={() => {
                  requestThreadMessageJump(
                    scopedThreadKey(environmentId, run.threadId),
                    run.messageId,
                  );
                  selectDetail({
                    name: "Thread",
                    params: {
                      environmentId: String(environmentId),
                      threadId: String(run.threadId),
                    },
                  });
                }}
              />
            </View>
          ))}
          {runs.length > 0 && runs.length % 50 === 0 ? (
            <BotActionButton
              label={m(msg("Load more"))}
              accessibilityLabel={`${m(msg("Load more"))}, ${bot.name}`}
              disabled={!allowed || busy}
              onPress={() => void act({ type: "history", id: bot.id, offset: runs.length })}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
}

export function BotTriggerListRow({
  environmentId,
  bot,
  task,
  index,
  now,
  timeZone,
  canOperate,
  onEdit,
  onAct,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  readonly task: ScheduledTask;
  readonly index: number;
  readonly now: number;
  readonly timeZone: string | undefined;
  readonly canOperate: boolean;
  readonly onEdit: (task: ScheduledTask) => void;
  readonly onAct: (task: ScheduledTask, action: BotTriggerListAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const selectDetail = useSelectWorkspaceDetail();
  const title = `${task.title} · ${bot.name}`;
  const actionsLabel = gt`Actions for ${{ title }}`;
  const schedule =
    task.schedule.type === "interval"
      ? formatBotIntervalSummary(task.schedule.everyMs, m)
      : describeSchedule(task, timeZone, m, locale);
  return (
    <View
      className={
        index === 0
          ? "flex-row items-start gap-1 px-4 py-3"
          : "flex-row items-start gap-1 border-t border-border-subtle px-4 py-3"
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit ${{ title }}`}
        onPress={() => {
          onEdit(task);
        }}
        className="min-h-[44px] min-w-0 flex-1 justify-center gap-1 active:opacity-70 android:min-h-[48px]"
      >
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {m(msg("Trigger")) + " · "}
          {task.title}
        </Text>
        <Text className="text-sm text-foreground-muted" numberOfLines={2}>
          {!task.enabled
            ? gt`${{ schedule }} · Paused`
            : bot.enabled && task.nextRunAt
              ? gt`${{ schedule }} · ${{ nextRun: formatNextScheduledTaskRun(task.nextRunAt, now, m) }}`
              : schedule}
        </Text>
        {task.blockedByPolicy ? (
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {task.blockedByPolicy}
          </Text>
        ) : null}
        {task.lastRunError ? (
          <Text className="text-sm text-danger-foreground" numberOfLines={2}>
            <T>
              Last run failed: <Var>{task.lastRunError}</Var>
            </T>
          </Text>
        ) : null}
      </Pressable>
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={actionsLabel}
        className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center android:min-h-[48px] android:min-w-[48px]"
        actions={[
          { id: "edit", title: gt`Edit` },
          ...(task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread"
            ? [{ id: "thread", title: gt`Open thread` }]
            : []),
          {
            id: "toggle",
            title: task.enabled ? gt`Pause` : gt`Resume`,
            attributes: { disabled: !canOperate },
          },
          ...(task.schedule.type === "webhook"
            ? []
            : [{ id: "run", title: gt`Run now`, attributes: { disabled: !canOperate } }]),
          {
            id: "delete",
            title: gt`Delete`,
            attributes: { destructive: true, disabled: !canOperate },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === "edit") {
            onEdit(task);
          } else if (action === "thread" && task.threadId !== null) {
            selectDetail({
              name: "Thread",
              params: {
                environmentId: String(environmentId),
                threadId: String(task.threadId),
              },
            });
          } else if (action === "delete") {
            Dialog.alert(gt`Delete task?`, task.title, [
              { text: gt`Cancel`, style: "cancel" },
              {
                text: gt`Delete`,
                style: "destructive",
                onPress: () => onAct(task, "delete"),
              },
            ]);
          } else if (action === "toggle" || action === "run") {
            onAct(task, action);
          }
        }}
      >
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center android:min-h-[48px] android:min-w-[48px]"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </View>
      </Menu>
    </View>
  );
}
