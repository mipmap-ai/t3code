import { useAtomValue } from "@effect/atom-react";
import {
  botHostWarning,
  needsBotHostUpdate,
  type BotSaveTarget,
} from "@t3tools/client-runtime/bot-editor";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type UltraBot,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { BotDirectory, botDirectoryPermissionsAtom } from "./BotDirectory";
import { BotEditorDialog, BotTriggerDialog } from "./BotEditorDialog";
import {
  reconcileBotDeepLinkModal,
  resolveBotDeepLink,
  resolveTriggerDeepLink,
} from "./botsSettings.logic";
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
        readonly targets?: ReadonlyArray<BotSaveTarget> | undefined;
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
        readonly deepLinkKey: string | null;
        readonly snapshotKey: string | null;
        readonly revision: number;
        readonly dirty: boolean;
      }
    | null
  >(null);

  const defaultEnvironment = environment ?? connectedEnvironments[0];
  const linkedEnvironmentId = target.environmentId ?? defaultEnvironment?.environmentId;
  const linkedEnvironment =
    linkedEnvironmentId !== undefined
      ? (environments.find((entry) => entry.environmentId === linkedEnvironmentId) ?? null)
      : null;
  const linkedEnvironmentConnected =
    linkedEnvironment !== null &&
    linkedEnvironment.connection.phase === "connected" &&
    linkedEnvironment.serverConfig !== null;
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

  const triggerResolution = resolveTriggerDeepLink({
    environmentId: linkedEnvironmentId,
    taskId: target.taskId,
    environmentsReady,
    targetEnvironment: linkedEnvironment,
    queryData: linkedTasksQuery.data,
    queryError: linkedTasksQuery.error,
    task: linkedTask,
    owner: linkedOwner,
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

  // Keep untampered deep-linked Bot and trigger editors synchronized with the active deep link
  // and authoritative host data, while keeping recoverable failures retryable and preserving
  // manual editors and active drafts.
  const activeResolution = botResolution.kind !== "idle" ? botResolution : triggerResolution;
  const activeLinkKey = activeResolution.kind === "idle" ? undefined : activeResolution.key;
  const [dismissedLinkKey, setDismissedLinkKey] = useState<string | undefined>();
  const effectiveDismissedKey =
    dismissedLinkKey !== undefined && dismissedLinkKey === activeLinkKey
      ? dismissedLinkKey
      : undefined;
  if (dismissedLinkKey !== effectiveDismissedKey) {
    setDismissedLinkKey(effectiveDismissedKey);
  }
  const botModalAction = reconcileBotDeepLinkModal({
    modal:
      botModal === null
        ? null
        : {
            kind: botModal.kind,
            deepLinkKey: botModal.deepLinkKey,
            snapshotKey: botModal.snapshotKey,
            dirty: botModal.dirty,
          },
    resolution: activeResolution,
    dismissedKey: effectiveDismissedKey,
  });
  if (botModalAction.type === "close") {
    setBotModal(null);
  } else if (botModalAction.type === "open-bot") {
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
  } else if (botModalAction.type === "open-trigger") {
    setBotModal((current) => ({
      kind: "trigger",
      environmentId: botModalAction.environmentId,
      bot: botModalAction.bot,
      task: botModalAction.task,
      deepLinkKey: botModalAction.key,
      snapshotKey: botModalAction.snapshotKey,
      revision: (current?.kind === "trigger" ? current.revision : 0) + 1,
      dirty: false,
    }));
  }

  const closeModal = () => {
    setBotModal(null);
    if (activeLinkKey !== undefined) {
      setDismissedLinkKey(activeLinkKey);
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
    botResolution.kind !== "idle" && effectiveDismissedKey === botResolution.key;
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
    botResolution.kind === "unavailable" &&
    botModal.deepLinkKey === botResolution.key &&
    (botResolution.reason === "bot-missing" ||
      botResolution.reason === "environment-missing" ||
      botResolution.reason === "access-denied")
      ? botNoticeDescription
      : undefined;
  const botNotice =
    botLinkDismissed || modalUnavailableNotice !== undefined
      ? null
      : botResolution.kind === "loading" && (!botTargetShownInScope || linkedBotQuery.data !== null)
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

  const reportLinkedModalDirty =
    botModal !== null && botModal.deepLinkKey !== null
      ? (dirty: boolean) => {
          const modalKind = botModal.kind;
          const modalDeepLinkKey = botModal.deepLinkKey;
          const modalRevision = botModal.revision;
          setBotModal((current) =>
            current?.kind === modalKind &&
            current.deepLinkKey === modalDeepLinkKey &&
            current.revision === modalRevision &&
            current.dirty !== dirty
              ? { ...current, dirty }
              : current,
          );
        }
      : undefined;

  const connectedIds = connectedEnvironments.map((entry) => entry.environmentId);
  const botPermissions = useAtomValue(botDirectoryPermissionsAtom(environmentIdsKey(connectedIds)));
  const primaryConnectedIndex = environment ? connectedIds.indexOf(environment.environmentId) : -1;
  const isCreatableEnvironment = (index: number) => {
    const entry = connectedEnvironments[index];
    return (
      entry !== undefined &&
      botPermissions[index] === true &&
      !needsBotHostUpdate(entry.serverConfig?.environment.databaseMigration)
    );
  };
  const creationEnvironment =
    (primaryConnectedIndex >= 0 && isCreatableEnvironment(primaryConnectedIndex)
      ? environment
      : undefined) ?? connectedEnvironments.find((_entry, index) => isCreatableEnvironment(index));

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("bots")}
        variant="plain"
        headerAction={
          scope.kind !== "unavailable" && connectedEnvironments.length > 0 ? (
            <Button
              size="xs"
              variant="default"
              disabled={!creationEnvironment}
              onClick={() =>
                creationEnvironment &&
                setBotModal({
                  kind: "bot",
                  environmentId: creationEnvironment.environmentId,
                  bot: null,
                  triggers: [],
                  deepLinkKey: null,
                  snapshotKey: null,
                  revision: 0,
                  dirty: false,
                })
              }
            >
              <PlusIcon className="size-3" />
              <T>New Bot</T>
            </Button>
          ) : undefined
        }
      >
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
            <BotDirectory
              renderTrigger={(entryEnvironmentId, task, owner, timeZone) => (
                <ScheduledTaskRow
                  key={task.id}
                  task={task}
                  timeZone={timeZone}
                  environmentId={entryEnvironmentId}
                  ownerPaused={!owner.enabled}
                  onEdit={() =>
                    setBotModal({
                      kind: "trigger",
                      environmentId: entryEnvironmentId,
                      bot: owner,
                      task,
                      deepLinkKey: null,
                      snapshotKey: null,
                      revision: 0,
                      dirty: false,
                    })
                  }
                />
              )}
              onEditBot={(entryEnvironmentId, bot, triggers, targets) =>
                setBotModal({
                  kind: "bot",
                  environmentId: entryEnvironmentId,
                  bot,
                  targets,
                  triggers,
                  deepLinkKey: null,
                  snapshotKey: null,
                  revision: 0,
                  dirty: false,
                })
              }
              onAddTrigger={(entryEnvironmentId, bot) =>
                setBotModal({
                  kind: "trigger",
                  environmentId: entryEnvironmentId,
                  bot,
                  task: null,
                  deepLinkKey: null,
                  snapshotKey: null,
                  revision: 0,
                  dirty: false,
                })
              }
            />
          </div>
        )}
      </SettingsSection>
      {botModal?.kind === "bot" ? (
        <BotEditorDialog
          key={`bot:${botModal.environmentId}:${botModal.bot?.id ?? "new"}:${botModal.revision}`}
          initialEnvironmentId={botModal.environmentId}
          bot={botModal.bot}
          targets={botModal.targets}
          initialTriggers={botModal.triggers}
          unavailableNotice={modalUnavailableNotice}
          onUnsavedChangesChange={reportLinkedModalDirty}
          onClose={closeModal}
        />
      ) : null}
      {botModal?.kind === "trigger" ? (
        <BotTriggerDialog
          key={`bot-trigger:${botModal.environmentId}:${botModal.bot.id}:${botModal.task?.id ?? "new"}:${botModal.revision}`}
          environmentId={botModal.environmentId}
          bot={botModal.bot}
          task={botModal.task}
          onUnsavedChangesChange={reportLinkedModalDirty}
          onClose={closeModal}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
