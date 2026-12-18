import type { EnvironmentId, ScheduledTask, ScheduledTaskId, UltraBot } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { BotDirectory } from "./BotDirectory";
import { BotEditorDialog, BotTriggerDialog } from "./BotEditorDialog";
import { ScheduledTaskRow } from "./ScheduledTasksSettings";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function BotsSettings(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const [botModal, setBotModal] = useState<
    | {
        readonly kind: "bot";
        readonly environmentId: EnvironmentId;
        readonly bot: UltraBot | null;
        readonly triggers: ReadonlyArray<ScheduledTask>;
      }
    | {
        readonly kind: "trigger";
        readonly environmentId: EnvironmentId;
        readonly bot: UltraBot;
        readonly task: ScheduledTask | null;
      }
    | null
  >(null);

  const defaultEnvironment = environment ?? connectedEnvironments[0];
  const linkedEnvironmentId = target.environmentId ?? defaultEnvironment?.environmentId;
  const linkedEnvironmentConnected = environments.some(
    (entry) =>
      entry.environmentId === linkedEnvironmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null,
  );
  const linkedTasksQuery = useEnvironmentQuery(
    target.taskId !== undefined && linkedEnvironmentId !== undefined && linkedEnvironmentConnected
      ? serverEnvironment.scheduledTasksLive({ environmentId: linkedEnvironmentId, input: {} })
      : null,
  );
  const rawLinkedTask = linkedTasksQuery.data?.tasks.find((task) => task.id === target.taskId);
  const linkedTask =
    rawLinkedTask &&
    linkedEnvironmentId !== undefined &&
    matchesScheduledTaskScope(scope, linkedEnvironmentId, rawLinkedTask.projectId)
      ? rawLinkedTask
      : undefined;
  const linkedOwner = linkedTask?.botId
    ? linkedTasksQuery.data?.bots?.find((bot) => bot.id === linkedTask.botId)
    : undefined;

  // A standalone task URL pointed at /settings/bots redirects safely to Settings > Scheduled tasks.
  const redirectStandaloneTaskId =
    rawLinkedTask && !rawLinkedTask.botId && linkedEnvironmentId !== undefined
      ? rawLinkedTask.id
      : undefined;
  const navigate = useNavigate({ from: "/settings/bots" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirects a standalone taskId deep link from /settings/bots to /settings/scheduled-tasks
  useEffect(() => {
    if (
      botModal !== null ||
      redirectStandaloneTaskId === undefined ||
      linkedEnvironmentId === undefined
    )
      return;
    void navigate({
      to: "/settings/scheduled-tasks",
      search: (prev) => ({
        ...prev,
        environmentId: linkedEnvironmentId,
        taskId: redirectStandaloneTaskId,
      }),
      replace: true,
    });
  }, [botModal, linkedEnvironmentId, navigate, redirectStandaloneTaskId]);

  // A `taskId` link opens its trigger editor once, the first time the trigger and owner Bot load.
  // An editor the user already opened wins: a late-loading link must not replace its draft.
  const [openedLinkTaskId, setOpenedLinkTaskId] = useState<ScheduledTaskId | undefined>();
  if (target.taskId === undefined && openedLinkTaskId !== undefined) {
    setOpenedLinkTaskId(undefined);
  }
  if (
    linkedTask &&
    linkedOwner &&
    linkedEnvironmentId !== undefined &&
    openedLinkTaskId !== target.taskId
  ) {
    setOpenedLinkTaskId(target.taskId);
    if (botModal === null) {
      setBotModal({
        kind: "trigger",
        environmentId: linkedEnvironmentId,
        bot: linkedOwner,
        task: linkedTask,
      });
    }
  }

  const closeModal = () => {
    setBotModal(null);
    if (target.taskId === undefined) return;
    void navigate({
      to: "/settings/bots",
      search: ({ taskId: _closed, ...rest }) => rest,
      replace: true,
    });
  };

  const missingLinkedTrigger =
    target.taskId !== undefined &&
    redirectStandaloneTaskId === undefined &&
    linkedTasksQuery.data !== null &&
    linkedTasksQuery.error === null &&
    (!linkedTask || !linkedOwner);

  return (
    <SettingsPageContainer>
      <SettingsSection {...setting("bots")} variant="plain">
        {scope.kind === "unavailable" ? (
          <SettingsSection title={gt`Unavailable selection`}>
            <SettingsRow title={scope.message} />
          </SettingsSection>
        ) : environments.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BotIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environments available</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Connect an environment to manage Bots.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="space-y-6">
            {missingLinkedTrigger ? (
              <SettingsSection title={gt`Unavailable selection`} hideTitle>
                <SettingsRow
                  title={gt`Trigger unavailable`}
                  description={gt`This trigger was deleted or belongs to a different project. Check your project filter.`}
                  role="status"
                />
              </SettingsSection>
            ) : null}
            {environments.map((entry) => {
              const connected =
                entry.connection.phase === "connected" && entry.serverConfig !== null;
              if (!connected) {
                return (
                  <SettingsSection key={entry.environmentId} title={gt`Bots` + " · " + entry.label}>
                    <SettingsRow
                      title={gt`Environment disconnected`}
                      description={gt`Reconnect ${{ label: entry.label }} to view its Bots.`}
                    />
                  </SettingsSection>
                );
              }
              return (
                <BotDirectory
                  key={entry.environmentId}
                  environment={entry}
                  renderTrigger={(task, owner, timeZone) => (
                    <ScheduledTaskRow
                      key={task.id}
                      task={task}
                      timeZone={timeZone}
                      environmentId={entry.environmentId}
                      ownerPaused={!owner.enabled}
                      onEdit={() =>
                        setBotModal({
                          kind: "trigger",
                          environmentId: entry.environmentId,
                          bot: owner,
                          task,
                        })
                      }
                    />
                  )}
                  onNewBot={() =>
                    setBotModal({
                      kind: "bot",
                      environmentId: entry.environmentId,
                      bot: null,
                      triggers: [],
                    })
                  }
                  onEditBot={(bot, triggers) =>
                    setBotModal({
                      kind: "bot",
                      environmentId: entry.environmentId,
                      bot,
                      triggers,
                    })
                  }
                  onAddTrigger={(bot) =>
                    setBotModal({
                      kind: "trigger",
                      environmentId: entry.environmentId,
                      bot,
                      task: null,
                    })
                  }
                />
              );
            })}
          </div>
        )}
      </SettingsSection>
      {botModal?.kind === "bot" ? (
        <BotEditorDialog
          key={`bot:${botModal.environmentId}:${botModal.bot?.id ?? "new"}`}
          initialEnvironmentId={botModal.environmentId}
          bot={botModal.bot}
          initialTriggers={botModal.triggers}
          onClose={closeModal}
        />
      ) : null}
      {botModal?.kind === "trigger" ? (
        <BotTriggerDialog
          key={`bot-trigger:${botModal.environmentId}:${botModal.bot.id}:${botModal.task?.id ?? "new"}`}
          environmentId={botModal.environmentId}
          bot={botModal.bot}
          task={botModal.task}
          onClose={closeModal}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
