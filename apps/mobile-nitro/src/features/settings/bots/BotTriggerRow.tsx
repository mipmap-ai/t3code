import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { showAlert } from "../../../ui/uikit.ts";
import { EllipsisMenu } from "../EllipsisMenu.tsx";
import { alertFailure } from "../ScheduledTasksScreen.tsx";
import { taskSummary } from "./botTriggerSummary.ts";

/** Revision-checked trigger writes, the plain commands on a host proven old, or none and why. */
export type BotTriggerWrites =
  | {
      readonly kind: "guarded";
      readonly delete: () => Promise<void>;
      readonly toggle: () => Promise<void>;
    }
  | { readonly kind: "legacy" }
  | { readonly kind: "blocked"; readonly reason: string };

export function BotTriggerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly now: number;
  readonly ownerPaused: boolean;
  readonly canOperate: boolean;
  readonly onEdit: () => void;
  readonly writes: BotTriggerWrites;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const { environmentId, task, canOperate, writes } = props;
  const act = async (action: "run" | "toggle" | "delete") => {
    if (writes.kind === "guarded" && action !== "run") return writes[action]();
    if (writes.kind === "blocked" && action !== "run") return;
    const input = { id: task.id };
    const outcome =
      action === "run"
        ? await runAtomCommand(appAtomRegistry, serverEnvironment.runScheduledTaskNow, {
            environmentId,
            input,
          })
        : action === "toggle"
          ? await runAtomCommand(appAtomRegistry, serverEnvironment.setScheduledTaskEnabled, {
              environmentId,
              input: { ...input, enabled: !task.enabled },
            })
          : await runAtomCommand(appAtomRegistry, serverEnvironment.deleteScheduledTask, {
              environmentId,
              input,
            });
    alertFailure(
      action === "run"
        ? m(msg("Could not run task"))
        : action === "toggle"
          ? m(msg("Could not update task"))
          : m(msg("Could not delete task")),
      outcome,
    );
  };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 4,
        paddingLeft: 18,
        paddingRight: 10,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Pressable onPress={props.onEdit} layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="label">
          {m(msg("Trigger")) + " · "}
          {task.title}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
          {taskSummary(task, props.timeZone, props.now, m, locale, props.ownerPaused)}
        </Text>
        {task.blockedByPolicy ? (
          <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
            {task.blockedByPolicy}
          </Text>
        ) : null}
        {task.lastRunError ? (
          <Text fontSize={14} color={theme.danger} numberOfLines={2}>
            {m(msg`Last run failed: ${{ error: task.lastRunError }}`)}
          </Text>
        ) : null}
      </Pressable>
      <EllipsisMenu
        accessibilityTitle={m(msg`Actions for ${{ title: task.title }}`)}
        items={[
          { id: "edit", title: m(msg("Edit")) },
          {
            id: "toggle",
            title: task.enabled ? m(msg("Pause")) : m(msg("Resume")),
            disabled: !canOperate || writes.kind === "blocked",
          },
          ...(task.schedule.type === "webhook"
            ? []
            : [{ id: "run", title: m(msg("Run now")), disabled: !canOperate }]),
          {
            id: "delete",
            title: m(msg("Delete")),
            destructive: true,
            disabled: !canOperate || writes.kind === "blocked",
          },
        ]}
        onSelect={(id) => {
          if (id === "edit") props.onEdit();
          else if (id === "delete") {
            void showAlert(m(msg("Delete task?")), task.title, [
              { title: m(msg("Cancel")), style: "cancel" },
              { title: m(msg("Delete")), style: "destructive" },
            ]).then((choice) => {
              if (choice === 1) void act("delete");
            });
          } else if (id === "toggle" || id === "run") void act(id);
        }}
      />
    </View>
  );
}
