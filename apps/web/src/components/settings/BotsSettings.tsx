import { useAtomValue } from "@effect/atom-react";
import { botHostWarning, needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type UltraBot,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironment, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { BotDirectory } from "./BotDirectory";
import { BotEditorDialog, BotTriggerDialog } from "./BotEditorDialog";
import { reconcileBotDeepLinkModal, resolveBotDeepLink } from "./botsSettings.logic";
import { ScheduledTaskRow } from "./ScheduledTasksSettings";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function BotsSettings(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
  readonly botId?: string | undefined;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const { isReady: environmentsReady } = useEnvironments();
  const [botModal, setBotModal] = useState<
    | {
        readonly kind: "bot";
        readonly environmentId: EnvironmentId;
        readonly bot: UltraBot | null;
        readonly triggers: ReadonlyArray<ScheduledTask>;
        readonly deepLinkKey: string | null;
        readonly snapshotKey: string | null;
        readonly revision: number;
        readonly dirty: boolean;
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
    messages,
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

  const botTargetEnvironmentId =
    target.botId !== undefined && target.taskId === undefined ? target.environmentId : undefined;
  const botTargetEnvironment = useEnvironment(botTargetEnvironmentId ?? null);
  const botTargetPermissionId = botTargetEnvironment?.environmentId ?? null;
  const canOperateTargetBot = useAtomValue(
    serverEnvironment.botCommand.permissionAtom(botTargetPermissionId),
  );
  const targetBotAccessDenied = useEnvironmentScopeDenied(
    botTargetPermissionId,
    AuthOrchestrationOperateScope,
  );
  const botTargetConnected =
    botTargetEnvironment !== null &&
    botTargetEnvironment.connection.phase === "connected" &&
    botTargetEnvironment.serverConfig !== null;
  const botTargetOutdated =
    botTargetEnvironment !== null &&
    needsBotHostUpdate(botTargetEnvironment.serverConfig?.environment.databaseMigration);
  const linkedBotQuery = useEnvironmentQuery(
    botTargetEnvironmentId !== undefined &&
      botTargetConnected &&
      !botTargetOutdated &&
      !targetBotAccessDenied
      ? serverEnvironment.scheduledTasksLive({ environmentId: botTargetEnvironmentId, input: {} })
      : null,
    messages,
  );
  const botResolution = resolveBotDeepLink({
    environmentId: target.environmentId,
    botId: target.botId,
    taskId: target.taskId,
    environmentsReady,
    targetEnvironment: botTargetEnvironment,
    canOperateBot: canOperateTargetBot,
    accessDenied: targetBotAccessDenied,
    queryData: linkedBotQuery.data,
    queryError: linkedBotQuery.error,
  });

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
      search: ({ botId: _botId, ...prev }) => ({
        ...prev,
        environmentId: linkedEnvironmentId,
        taskId: redirectStandaloneTaskId,
      }),
      replace: true,
    });
  }, [botModal, linkedEnvironmentId, navigate, redirectStandaloneTaskId]);

  // Keep untampered deep-linked editors synchronized with the active `(environmentId, botId)` link
  // and authoritative Bot data, while keeping recoverable failures retryable and preserving manual
  // editors and active drafts.
  const activeBotLinkKey = botResolution.kind === "idle" ? undefined : botResolution.key;
  const [dismissedBotLinkKey, setDismissedBotLinkKey] = useState<string | undefined>();
  const effectiveDismissedKey =
    dismissedBotLinkKey !== undefined && dismissedBotLinkKey === activeBotLinkKey
      ? dismissedBotLinkKey
      : undefined;
  if (dismissedBotLinkKey !== effectiveDismissedKey) {
    setDismissedBotLinkKey(effectiveDismissedKey);
  }
  const botModalAction = reconcileBotDeepLinkModal({
    modal:
      botModal === null
        ? null
        : botModal.kind === "bot"
          ? {
              kind: "bot",
              deepLinkKey: botModal.deepLinkKey,
              snapshotKey: botModal.snapshotKey,
              dirty: botModal.dirty,
            }
          : {
              kind: "trigger",
              deepLinkKey: null,
              snapshotKey: null,
              dirty: true,
            },
    resolution: botResolution,
    dismissedKey: effectiveDismissedKey,
  });
  if (botModalAction.type === "close") {
    setBotModal(null);
  } else if (botModalAction.type === "open") {
    setBotModal((current) => ({
      kind: "bot",
      environmentId: botModalAction.environmentId,
      bot: botModalAction.bot,
      triggers: botModalAction.triggers,
      deepLinkKey: botModalAction.key,
      snapshotKey: botModalAction.snapshotKey,
      revision: (current?.kind === "bot" ? current.revision : 0) + 1,
      dirty: false,
    }));
  }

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
    if (botModal === null || botModalAction.type === "close") {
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
    if (activeBotLinkKey !== undefined) {
      setDismissedBotLinkKey(activeBotLinkKey);
    }
    if (target.taskId === undefined && target.botId === undefined) return;
    void navigate({
      to: "/settings/bots",
      search: ({
        taskId: _closedTask,
        botId: _closedBot,
        environmentId: _closedEnvironment,
        ...rest
      }) => rest,
      replace: true,
    });
  };

  const missingLinkedTrigger =
    target.taskId !== undefined &&
    redirectStandaloneTaskId === undefined &&
    linkedTasksQuery.data !== null &&
    linkedTasksQuery.error === null &&
    (!linkedTask || !linkedOwner);

  const botTargetShownInScope =
    botTargetEnvironmentId !== undefined &&
    environments.some((entry) => entry.environmentId === botTargetEnvironmentId);
  const botLinkDismissed =
    activeBotLinkKey !== undefined && effectiveDismissedKey === activeBotLinkKey;
  const botNoticeDescription =
    botResolution.kind !== "unavailable"
      ? undefined
      : botResolution.reason === "environment-missing"
        ? gt`This environment is no longer available.`
        : botResolution.reason === "environment-disconnected"
          ? gt`Reconnect ${{ label: botResolution.environmentLabel ?? "" }} to view its Bots.`
          : botResolution.reason === "host-outdated"
            ? messages(botHostWarning)
            : botResolution.reason === "access-denied"
              ? gt`You do not have permission to edit Bots on ${{ label: botResolution.environmentLabel ?? "" }}.`
              : botResolution.reason === "load-error"
                ? botResolution.error
                : gt`This Bot was deleted or is not available on ${{ label: botResolution.environmentLabel ?? "" }}.`;
  const modalUnavailableNotice =
    botModal?.kind === "bot" &&
    botModal.deepLinkKey !== null &&
    botModal.deepLinkKey === activeBotLinkKey &&
    botResolution.kind === "unavailable" &&
    (botResolution.reason === "bot-missing" ||
      botResolution.reason === "environment-missing" ||
      botResolution.reason === "access-denied")
      ? botNoticeDescription
      : undefined;
  const botNotice =
    botLinkDismissed || modalUnavailableNotice !== undefined
      ? null
      : botResolution.kind === "loading" && !botTargetShownInScope
        ? {
            sectionTitle: gt`Bots`,
            title: gt`Loading Bots…`,
            description: undefined,
            role: "status" as const,
            retryable: false,
          }
        : botResolution.kind === "unavailable" &&
            !(botResolution.reason === "load-error" && botTargetShownInScope && botTargetConnected)
          ? {
              sectionTitle: gt`Unavailable selection`,
              title:
                botResolution.reason === "load-error"
                  ? gt`Could not load Bots`
                  : gt`Bot unavailable`,
              description: botNoticeDescription,
              role:
                botResolution.reason === "load-error" ? ("alert" as const) : ("status" as const),
              retryable: botResolution.reason === "load-error",
            }
          : null;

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
            {botNotice ? (
              <SettingsSection title={botNotice.sectionTitle} hideTitle>
                <SettingsRow
                  title={botNotice.title}
                  {...(botNotice.description !== undefined
                    ? { description: botNotice.description }
                    : {})}
                  {...(botNotice.retryable
                    ? {
                        control: (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => linkedBotQuery.refresh()}
                          >
                            <T>Try again</T>
                          </Button>
                        ),
                      }
                    : {})}
                  role={botNotice.role}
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
                      deepLinkKey: null,
                      snapshotKey: null,
                      revision: 0,
                      dirty: false,
                    })
                  }
                  onEditBot={(bot, triggers) =>
                    setBotModal({
                      kind: "bot",
                      environmentId: entry.environmentId,
                      bot,
                      triggers,
                      deepLinkKey: null,
                      snapshotKey: null,
                      revision: 0,
                      dirty: false,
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
          key={`bot:${botModal.environmentId}:${botModal.bot?.id ?? "new"}:${botModal.revision}`}
          initialEnvironmentId={botModal.environmentId}
          bot={botModal.bot}
          initialTriggers={botModal.triggers}
          unavailableNotice={modalUnavailableNotice}
          onUnsavedChangesChange={
            botModal.deepLinkKey !== null
              ? (dirty) => {
                  setBotModal((current) =>
                    current?.kind === "bot" && current.dirty !== dirty
                      ? { ...current, dirty }
                      : current,
                  );
                }
              : undefined
          }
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
