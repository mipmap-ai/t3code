import { useAtomValue } from "@effect/atom-react";
import {
  startBotMutationProgress,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import { formatBotIntervalSummary } from "@t3tools/client-runtime/bot-trigger-draft";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  reportedScheduledRunStatus,
  scheduledTaskThreadMode,
  type ScheduledTask,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { getMessages, T, useGT, useLocale, useMessages } from "gt-react";
import { InboxIcon, MoreHorizontalIcon, PencilIcon, PlayIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../../confirmDialog";
import { useClientSettings } from "../../../hooks/useSettings";
import { randomUUID } from "../../../lib/utils";
import { browserBotMutationStore, TRIGGER_ROW_ACTION } from "../../../state/botMutationStore";
import { useEnvironment } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { textDirection } from "../../../textDirection";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu";
import { Switch } from "../../ui/switch";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { ScheduledTaskThreadLink } from "../BotDirectory";
import { editorTriggerOutcomes, planTriggerRowAction } from "../botEditorTriggers.logic";
import { ScheduledRelativeLabel } from "../ScheduledRelativeLabel";
import {
  RUN_STATUS_LABELS,
  statusVariant,
  WebhookDeliveriesDialog,
} from "../ScheduledTasksSettings";
import { scheduleLabel } from "../scheduledTasksSettings.logic";
import { SettingsRow } from "../settingsLayout";
import { useBotMutationRunner } from "./useBotMutations";

/** A Bot trigger on the Bot page. Toggle and delete go through a reviewed change on hosts that support it. */
export function BotTriggerRow({
  environmentId,
  task,
  timeZone,
  owner,
  destination,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly owner: UltraBot;
  /** The host's live destination for reviewed changes. */
  readonly destination: BotMutationDestination | undefined;
  readonly onEdit: () => void;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const gt = useGT();
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [busy, setBusy] = useState(false);
  const [deliveriesOpen, setDeliveriesOpen] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const runStatus = reportedScheduledRunStatus(task);
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const runMutation = useBotMutationRunner();
  const hostLabel = useEnvironment(environmentId)?.label ?? "";
  const failureTitle = gt`Could not update scheduled task`;
  const showError = (description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title: failureTitle, description }));
  /** The reviewed write; false when the host needs the older commands instead. */
  const actGuarded = async (action: "toggle" | "delete"): Promise<boolean> => {
    const planned = planTriggerRowAction({
      planId: randomUUID(),
      destination,
      bot: owner,
      task,
      action,
      newOperationId: randomUUID,
    });
    if (planned.kind === "legacy") return false;
    if (planned.kind === "refused") {
      showError(
        planned.reason === "denied"
          ? gt`You can't change this Bot's triggers on ${{ host: hostLabel }}.`
          : planned.reason === "waiting"
            ? gt`Still loading this Bot's triggers. Try again in a moment.`
            : planned.reason === "stale"
              ? gt`This trigger changed since you opened it. Close and reopen it to see the latest.`
              : gt`This change can't be sent as entered.`,
      );
      return true;
    }
    const store = browserBotMutationStore();
    const { planId } = planned.plan;
    try {
      await store.begin(
        startBotMutationProgress(planned.plan),
        planned.credentials,
        TRIGGER_ROW_ACTION,
      );
    } catch {
      showError(gt`Progress could not be saved on this device, so nothing was sent.`);
      return true;
    }
    const destinations = destination ? [destination] : [];
    const progress = await runMutation(planId, destinations);
    if (progress === null) return true;
    const outcome = editorTriggerOutcomes(progress, destinations)[0];
    if (outcome !== undefined && outcome.kind !== "failed") return true;
    if (outcome?.kind === "failed" && outcome.failure !== "unconfirmed") {
      // Nothing was written; the row already shows the host's current trigger.
      await store.discard(planId);
      showError(
        outcome.failure === "trigger_changed"
          ? gt`It changed on ${{ host: hostLabel }} since you opened it. Close and reopen to see the latest.`
          : outcome.failure === "trigger_missing"
            ? gt`It was removed on ${{ host: hostLabel }} or moved to another Bot, so it was not recreated.`
            : outcome.failure === "bot_changed"
              ? gt`This Bot changed on ${{ host: hostLabel }} since you opened it. Close and reopen to see the latest.`
              : outcome.failure === "bot_missing"
                ? gt`This Bot no longer exists on ${{ host: hostLabel }}.`
                : outcome.message || gt`${{ host: hostLabel }} refused the change.`,
      );
      return true;
    }
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: gt`Change not confirmed yet`,
        description: gt`It is kept on this device. Retry it from Settings › Bots.`,
      }),
    );
    return true;
  };
  const act = async (action: "toggle" | "run" | "delete") => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (action === "delete") {
      const message = `${gt`Delete "${{ title: task.title }}"?`}\n${gt`This cannot be undone.`}`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return;
    }
    setBusy(true);
    if (action !== "run" && (await actGuarded(action))) {
      setBusy(false);
      return;
    }
    const result =
      action === "toggle"
        ? await toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : action === "run"
          ? await run({ environmentId, input: { id: task.id } })
          : await remove({ environmentId, input: { id: task.id } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update scheduled task`,
          description: atomCommandFailureMessage(result, await getMessages()),
        }),
      );
    }
  };
  return (
    <SettingsRow
      title={
        <span dir={textDirection(task.title)}>
          {gt`Trigger` + " · "}
          {task.title}
        </span>
      }
      description={<span className="line-clamp-2">{task.prompt}</span>}
      status={
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {task.schedule.type === "interval"
              ? formatBotIntervalSummary(task.schedule.everyMs, messages)
              : scheduleLabel(
                  task.schedule,
                  timestampFormat,
                  timeZone,
                  task.nextRunAt,
                  messages,
                  locale,
                )}{" "}
            ·{" "}
            {task.blockedByPolicy !== undefined ? (
              task.blockedByPolicy
            ) : !task.enabled ? (
              gt`Trigger off`
            ) : !owner.enabled ? (
              gt`Trigger on · waits until the Bot is enabled`
            ) : isWebhook ? (
              gt`Listening`
            ) : task.nextRunAt ? (
              <T>
                Next run <ScheduledRelativeLabel value={task.nextRunAt} />
              </T>
            ) : (
              gt`Not scheduled`
            )}
          </span>
          {runStatus === "queued" ? (
            <Badge variant="outline">{gt({ context: "scheduled task run status" })`Queued`}</Badge>
          ) : runStatus !== "never" ? (
            <Badge variant={statusVariant(runStatus)}>
              {runStatus === "succeeded" ? gt`Dispatched` : messages(RUN_STATUS_LABELS[runStatus])}
            </Badge>
          ) : null}
          {task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread" ? (
            <ScheduledTaskThreadLink environmentId={environmentId} threadId={task.threadId} />
          ) : null}
          {task.lastRunError ? <span className="text-destructive">{task.lastRunError}</span> : null}
        </div>
      }
      control={
        <div className="flex items-center gap-2">
          <Switch
            checked={task.enabled}
            disabled={busy || !canOperate}
            aria-label={gt`Enable ${{ title: task.title }}`}
            onCheckedChange={() => void act("toggle")}
          />
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy || !canOperate}
                  aria-label={gt`Actions for ${{ title: task.title }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={onEdit}>
                <PencilIcon />
                <T>Edit</T>
              </MenuItem>
              {isWebhook ? (
                <MenuItem onClick={() => setDeliveriesOpen(true)}>
                  <InboxIcon />
                  <T>Deliveries</T>
                </MenuItem>
              ) : (
                <MenuItem onClick={() => void act("run")}>
                  <PlayIcon />
                  <T>Run now</T>
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem onClick={() => void act("delete")}>
                <Trash2Icon />
                <T context="verb, delete the scheduled task">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
          {deliveriesOpen ? (
            <WebhookDeliveriesDialog
              environmentId={environmentId}
              task={task}
              onClose={() => setDeliveriesOpen(false)}
            />
          ) : null}
        </div>
      }
    />
  );
}
