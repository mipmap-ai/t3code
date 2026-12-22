import { useAtomValue } from "@effect/atom-react";
import { botHostWarning, needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import {
  groupManagedBots,
  hasUngroupedNameMatch,
  isSameNameBotGroup,
  owningLogicalBotId,
  resolveManagedBot,
} from "@t3tools/client-runtime/bot-manage-groups";
import type { BotMutationPlan } from "@t3tools/client-runtime/bot-mutations";
import {
  AuthOrchestrationOperateScope,
  resolveEnvironmentMachineKind,
  type BotFleetWindow,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskListResult,
  type UltraBot,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { randomUUID } from "../../lib/utils";
import { refreshBotFleet, useBotFleet } from "../../state/botFleet";
import {
  browserBotMutationStore,
  TRIGGER_ROW_ACTION,
  useBotMutationEntries,
} from "../../state/botMutationStore";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery, useEnvironmentQueryList } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { botDirectoryPermissionsAtom, botDirectoryTasksAtom } from "./BotDirectory";
import { BotEditorDialog, BotTriggerDialog } from "./BotEditorDialog";
import { catalogBotRevision } from "./botEditorTriggers.logic";
import { BotConfigure, ConfigureOutOfView } from "./bots/BotConfigure";
import { BotCreate, type BotCreateSession } from "./bots/BotCreate";
import { BotMutationProgress } from "./bots/BotMutationProgress";
import {
  createCorrectionSession,
  createBotDraft,
  createHostReadiness,
  emptyCreateHost,
  planKind,
} from "./bots/botMutations.logic";
import {
  hasKeptConfigureSession,
  keptConfigureKey,
  type ConfigureSession,
} from "./bots/botConfigure.logic";
import { BotOverview } from "./bots/BotOverview";
import { BotsFleet } from "./bots/BotsFleet";
import {
  botsEnvironmentsSettled,
  botsHostLink,
  buildBotRows,
  EMPTY_MANAGE_FILTER,
  loadingHostIds,
  overviewFallback,
  resolveBotsView,
  summarizeRuns,
  type BotRow,
  type BotRowInstallation,
  type BotsHost,
  type BotsHostCatalog,
  type BotsView,
  type ManageFilter,
} from "./bots/botsFleet.logic";
import { BotsManage } from "./bots/BotsManage";
import { BotsHeader, type BotsCrumb } from "./bots/BotsParts";
import { useBotMutationDestinations, useBotMutationRunner } from "./bots/useBotMutations";
import { SettingsGroup } from "./SettingsGroup";
import {
  configureEntry,
  reconcileBotDeepLinkModal,
  resolveBotDeepLink,
  resolveTriggerDeepLink,
} from "./botsSettings.logic";
import { ScheduledTaskRow } from "./ScheduledTasksSettings";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const VIEWER_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const isConnected = (environment: {
  readonly connection: { readonly phase: string };
  readonly serverConfig: unknown;
}) => environment.connection.phase === "connected" && environment.serverConfig !== null;

export function BotsSettings(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
  readonly botId?: string | undefined;
  readonly view?: "manage" | "bot" | "configure" | undefined;
  readonly logicalBotId?: string | undefined;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const { isReady: catalogReady, environments: allEnvironments } = useEnvironments();
  const environmentsReady = botsEnvironmentsSettled({
    catalogReady,
    expectsPrimary: expectsPrimaryEnvironment(),
    environments: allEnvironments,
  });
  // A Fleet Retry opens this Bot's Overview with Run once ready, so the user still sends the run.
  const [runOnceFor, setRunOnceFor] = useState<string | null>(null);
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
        readonly onlyInitialEnvironment?: boolean;
        /** The Bot's revision on this host when the editor opened. */
        readonly botRevision?: number | undefined;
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
        /** The Bot's revision on this host when the dialog opened. */
        readonly botRevision?: number | undefined;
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
      botRevision: catalogBotRevision(linkedBotQuery.data, botModalAction.bot.id),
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
      botRevision: catalogBotRevision(linkedTasksQuery.data, botModalAction.bot.id),
    }));
  }

  const [fleetWindow, setFleetWindow] = useState<BotFleetWindow>("7d");
  // Multi-host Configure drafts per logical Bot, kept while the user moves between Bots pages.
  const [configureSessions, setConfigureSessions] = useState<ReadonlyMap<string, ConfigureSession>>(
    () => new Map(),
  );
  const updateConfigureSession =
    (logicalBotId: string) =>
    (update: (current: ConfigureSession | undefined) => ConfigureSession | null | undefined) =>
      setConfigureSessions((current) => {
        const value = update(current.get(logicalBotId));
        if (value === undefined) return current;
        const next = new Map(current);
        if (value === null) next.delete(logicalBotId);
        else next.set(logicalBotId, value);
        return next;
      });
  const [manageFilter, setManageFilter] = useState<ManageFilter>(EMPTY_MANAGE_FILTER);
  const connectedIds = connectedEnvironments.map((entry) => entry.environmentId);
  const connectedKey = environmentIdsKey(connectedIds);
  const taskQueries = useEnvironmentQueryList(
    botDirectoryTasksAtom(connectedKey),
    connectedIds.map((environmentId) =>
      serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    ),
    messages,
  );
  const botPermissions = useAtomValue(botDirectoryPermissionsAtom(connectedKey));
  const projectMembers =
    scope.kind === "project" || scope.kind === "checkout" ? scope.members : undefined;
  // Every host in the explicit scope, connected or not, so a lost host shows as a gap.
  const fleet = useBotFleet({
    environments: environments.map((entry) => ({
      environmentId: entry.environmentId,
      connected: isConnected(entry),
      projectIds: projectMembers
        ?.filter((member) => member.environmentId === entry.environmentId)
        .map((member) => member.id),
    })),
    window: fleetWindow,
    timeZone: VIEWER_TIME_ZONE,
  });
  const hosts: BotsHost[] = environments.map((entry) => ({
    environmentId: entry.environmentId,
    label: entry.label,
    connected: isConnected(entry),
    outdated: needsBotHostUpdate(entry.serverConfig?.environment.databaseMigration),
    machine: resolveEnvironmentMachineKind(entry.serverConfig),
  }));
  const catalogs = new Map<EnvironmentId, BotsHostCatalog>();
  const liveCatalogs = new Map<EnvironmentId, ScheduledTaskListResult>();
  const loadErrors: {
    readonly label: string;
    readonly error: string;
    readonly refresh: () => void;
  }[] = [];
  connectedEnvironments.forEach((entry, index) => {
    const query = taskQueries[index];
    if (query?.error)
      loadErrors.push({ label: entry.label, error: query.error, refresh: query.refresh });
    else if (query?.data) {
      catalogs.set(entry.environmentId, query.data);
      liveCatalogs.set(entry.environmentId, query.data);
    }
  });
  const rowOptions = {
    hosts,
    catalogs,
    writable: (environmentId: EnvironmentId) =>
      botPermissions[connectedIds.indexOf(environmentId)] === true,
    primaryEnvironmentId: environment?.environmentId,
    unknownHostLabel: gt`Unavailable environment`,
  };
  const rows = buildBotRows({ view: fleet, ...rowOptions });
  const loadingHosts = loadingHostIds(fleet);
  // Only hosts in the current scope can receive a reviewed change; others are held.
  const destinations = useBotMutationDestinations(
    environments.map((entry) => ({
      environmentId: entry.environmentId,
      connected: isConnected(entry),
    })),
    liveCatalogs,
  );
  const runMutation = useBotMutationRunner();
  const mutationEntries = useBotMutationEntries();
  // The New Bot draft stays while the user looks elsewhere in Bots; Discard drops it.
  const [createSession, setCreateSession] = useState<BotCreateSession | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const mutationEntriesHas = (planId: string) =>
    browserBotMutationStore().getSnapshot().has(planId);
  const hostLinks = environments.map((entry) => ({
    label: entry.label,
    link: botsHostLink(entry),
  }));
  const connectionsPending =
    !environmentsReady || hostLinks.some((entry) => entry.link === "connecting");
  const runSummary = summarizeRuns(
    rows.map((row) => row.health.runs),
    fleet.timeline,
    fleet.totals.runs.gaps,
  );
  const rowOf = (environmentId: EnvironmentId, botId: string) =>
    rows.find((row) =>
      row.installations.some(
        (entry) => entry.health.environmentId === environmentId && entry.health.botId === botId,
      ),
    );
  // While an exact link is open, the page behind it is that Bot's Overview; the link filters nothing.
  const linkedRow =
    botResolution.kind === "ready"
      ? rowOf(botResolution.environmentId, botResolution.bot.id)
      : triggerResolution.kind === "trigger-ready"
        ? rowOf(triggerResolution.environmentId, triggerResolution.bot.id)
        : undefined;
  const linkedLogicalBotId =
    activeLinkKey !== effectiveDismissedKey ? linkedRow?.logicalBotId : undefined;
  const pageView: BotsView =
    linkedLogicalBotId !== undefined
      ? { kind: "bot", logicalBotId: linkedLogicalBotId }
      : resolveBotsView(target);

  // An exact link takes over the page; the kept New Bot draft waits behind it.
  const showCreate =
    createOpen &&
    createSession !== null &&
    linkedLogicalBotId === undefined &&
    scope.kind !== "unavailable";

  const openView = (next: BotsView) => {
    void navigate({
      to: "/settings/bots",
      search: ({
        taskId: _task,
        botId: _bot,
        environmentId: _environment,
        view: _view,
        logicalBotId: _logical,
        ...rest
      }) =>
        next.kind === "fleet"
          ? rest
          : next.kind === "manage"
            ? { ...rest, view: "manage" as const }
            : { ...rest, view: next.kind, logicalBotId: next.logicalBotId },
    });
  };

  // A save can finish after the user left; only a Configure page still showing this Bot moves on.
  const returnFromConfigure = (logicalBotId: string) => {
    void navigate({
      to: "/settings/bots",
      search: (previous) => {
        if (previous.view !== "configure" || previous.logicalBotId !== logicalBotId)
          return previous;
        if (!isSameNameBotGroup(logicalBotId)) return { ...previous, view: "bot" as const };
        const { logicalBotId: _logical, ...rest } = previous;
        return { ...rest, view: "manage" as const };
      },
      replace: true,
    });
  };
  const enabledEnvironmentIds = allEnvironments
    .filter((entry) => entry.entry.enabled)
    .map((entry) => entry.environmentId);
  const environmentLabels = new Map(
    allEnvironments.map((entry) => [entry.environmentId, entry.label] as const),
  );
  const environmentLabel = (environmentId: EnvironmentId) =>
    environmentLabels.get(environmentId) ?? gt`Unavailable environment`;
  // Same-name Bots combined under one entry have no Overview of their own, so they return to Manage.
  const configureOrigin = (logicalBotId: string): BotsView =>
    isSameNameBotGroup(logicalBotId) ? { kind: "manage" } : { kind: "bot", logicalBotId };
  // Names come only from what the current scope shows; a hidden host never names the Bot.
  const mutationTitle = (plan: BotMutationPlan) => {
    const row = rows.find((entry) => entry.logicalBotId === plan.logicalBotId);
    const inScope = new Set(environments.map((entry) => entry.environmentId));
    const created = plan.hosts
      .filter((host) => inScope.has(host.environmentId))
      .flatMap((host) => host.steps)
      .find((step) => step.step.type === "createBot")?.step;
    const name = row?.name || (created?.type === "createBot" ? created.bot.name : "");
    switch (planKind(plan)) {
      case "create":
        return name ? gt`Setting up “${{ name }}”` : gt`Setting up a new Bot`;
      case "remove":
        return name ? gt`Removing “${{ name }}”` : gt`Removing a Bot`;
      case "triggers":
        return name ? gt`Saving triggers for “${{ name }}”` : gt`Saving trigger changes`;
    }
  };

  const closeModal = () => {
    setBotModal(null);
    if (activeLinkKey !== undefined) {
      setDismissedLinkKey(activeLinkKey);
    }
    if (target.taskId === undefined && target.botId === undefined) return;
    const landing = linkedRow?.logicalBotId;
    void navigate({
      to: "/settings/bots",
      search: ({
        taskId: _closedTask,
        botId: _closedBot,
        environmentId: _closedEnvironment,
        ...rest
      }) =>
        landing === undefined ? rest : { ...rest, view: "bot" as const, logicalBotId: landing },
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
            sectionTitle: gt`Linked Bot`,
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
  const startCreate =
    scope.kind !== "unavailable" && creationEnvironment
      ? () =>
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
      : undefined;
  const readyHosts = hosts.filter(
    (host) =>
      createHostReadiness(
        host,
        destinations.find((destination) => destination.environmentId === host.environmentId),
      ) === "ready",
  );
  // Hosts that predate multi-host setup keep the single-host editor.
  const startNewBot =
    scope.kind === "unavailable"
      ? undefined
      : readyHosts.length > 0
        ? () => {
            const first =
              readyHosts.find(
                (host) => host.environmentId === creationEnvironment?.environmentId,
              ) ?? (readyHosts.length === 1 ? readyHosts[0] : undefined);
            setCreateOpen(true);
            if (createSession) return;
            setCreateSession({
              draft: {
                ...createBotDraft(randomUUID()),
                hosts: first ? [emptyCreateHost(first.environmentId, "")] : [],
              },
              stage: "edit",
              planId: null,
            });
          }
        : startCreate;
  const newBotButton =
    scope.kind !== "unavailable" && connectedEnvironments.length > 0 ? (
      <Button size="xs" variant="default" disabled={!startNewBot} onClick={startNewBot}>
        <PlusIcon className="size-3" />
        <T>New Bot</T>
      </Button>
    ) : null;

  const editInstallation = (installation: BotRowInstallation) =>
    setBotModal({
      kind: "bot",
      environmentId: installation.health.environmentId,
      bot: installation.health.bot,
      triggers: installation.triggers ?? [],
      deepLinkKey: null,
      snapshotKey: null,
      revision: 0,
      dirty: false,
      botRevision: installation.health.revision ?? undefined,
    });
  // A Bot on several environments configures them together; one installation edits in place.
  const entryOf = (row: BotRow) =>
    configureEntry(
      row.installations,
      keptConfigureKey(configureSessions, row.logicalBotId) !== undefined,
    );
  const configure = (row: BotRow) => {
    const entry = entryOf(row);
    if (entry?.kind === "configure") {
      const kept = keptConfigureKey(configureSessions, row.logicalBotId);
      // With nothing staged, start over so every environment is selected with current values.
      if (kept === undefined)
        updateConfigureSession(row.logicalBotId)((session) =>
          hasKeptConfigureSession(session) ? undefined : null,
        );
      openView({ kind: "configure", logicalBotId: kept ?? row.logicalBotId });
    } else if (entry?.kind === "edit") editInstallation(entry.installation);
  };
  const editTrigger = (environmentId: EnvironmentId, owner: UltraBot, task: ScheduledTask | null) =>
    setBotModal({
      kind: "trigger",
      environmentId,
      bot: owner,
      task,
      deepLinkKey: null,
      snapshotKey: null,
      revision: 0,
      dirty: false,
      botRevision: catalogBotRevision(liveCatalogs.get(environmentId), owner.id),
    });

  const manageBots = pageView.kind === "manage" ? groupManagedBots(fleet.bots) : [];
  const manageRows = buildBotRows({ view: { ...fleet, bots: manageBots }, ...rowOptions });
  const configuredBot =
    pageView.kind === "configure"
      ? resolveManagedBot(fleet.bots, pageView.logicalBotId)
      : undefined;
  const overviewRow =
    pageView.kind === "bot"
      ? rows.find((row) => row.logicalBotId === pageView.logicalBotId)
      : configuredBot
        ? buildBotRows({ view: { ...fleet, bots: [configuredBot] }, ...rowOptions })[0]
        : undefined;
  const configuresGroup =
    pageView.kind === "configure" && isSameNameBotGroup(pageView.logicalBotId);
  const crumbs: BotsCrumb[] = showCreate
    ? [
        {
          key: "fleet",
          label: gt`Bots`,
          onSelect: () => {
            setCreateOpen(false);
            openView({ kind: "fleet" });
          },
        },
        {
          key: "manage",
          label: gt`Manage Bots`,
          onSelect: () => {
            setCreateOpen(false);
            openView({ kind: "manage" });
          },
        },
        { key: "create", label: gt`New Bot` },
      ]
    : pageView.kind === "fleet"
      ? [{ key: "fleet", label: gt`Bots` }]
      : pageView.kind === "manage"
        ? [
            { key: "fleet", label: gt`Bots`, onSelect: () => openView({ kind: "fleet" }) },
            { key: "manage", label: gt`Manage Bots` },
          ]
        : [
            { key: "fleet", label: gt`Bots`, onSelect: () => openView({ kind: "fleet" }) },
            {
              key: "manage",
              label: gt`Manage Bots`,
              onSelect: () => openView({ kind: "manage" }),
            },
            {
              key: "bot",
              label:
                overviewRow && configuresGroup
                  ? gt`Configure ${{ name: overviewRow.name }}`
                  : (overviewRow?.name ?? gt`Bot`),
              ...(pageView.kind === "configure" && !configuresGroup
                ? { onSelect: () => openView({ kind: "bot", logicalBotId: pageView.logicalBotId }) }
                : {}),
            },
            ...(pageView.kind === "configure" && !configuresGroup
              ? [{ key: "configure" as const, label: gt`Configure` }]
              : []),
          ];
  const headerActions =
    scope.kind === "unavailable" || showCreate ? null : pageView.kind === "fleet" ? (
      <>
        <Button size="xs" variant="outline" onClick={() => openView({ kind: "manage" })}>
          <T>Manage Bots</T>
        </Button>
        {newBotButton}
      </>
    ) : pageView.kind === "manage" ? (
      newBotButton
    ) : overviewRow && pageView.kind === "bot" ? (
      <Button
        size="xs"
        variant="default"
        disabled={entryOf(overviewRow) === null}
        onClick={() => configure(overviewRow)}
      >
        <T>Configure</T>
      </Button>
    ) : null;

  // Unfinished reviewed changes stay reachable in every scope; hidden hosts show no values.
  const recoveryList = [...mutationEntries.values()]
    .filter(
      (entry) =>
        entry.context !== TRIGGER_ROW_ACTION &&
        !(
          showCreate &&
          (entry.progress.plan.planId === createSession?.planId ||
            entry.progress.plan.planId === createSession?.supersedes)
        ),
    )
    .map((entry) => {
      const correction =
        createSession === null || createSession.planId === entry.progress.plan.planId
          ? createCorrectionSession(entry)
          : null;
      return (
        <BotMutationProgress
          key={entry.progress.plan.planId}
          entry={entry}
          title={mutationTitle(entry.progress.plan)}
          destinations={destinations}
          environmentLabel={environmentLabel}
          onDiscarded={() =>
            setCreateSession((current) =>
              current?.planId === entry.progress.plan.planId ||
              current?.supersedes === entry.progress.plan.planId
                ? null
                : current,
            )
          }
          onRetry={() =>
            void runMutation(entry.progress.plan.planId, destinations).then((progress) => {
              if (progress !== null && !mutationEntriesHas(progress.plan.planId)) {
                setCreateSession((current) =>
                  current?.planId === progress.plan.planId ? null : current,
                );
                toastManager.add(
                  stackedThreadToast({
                    type: "success",
                    title: gt`Bots`,
                    description: gt`All steps saved.`,
                  }),
                );
              }
            })
          }
          onCorrect={
            correction
              ? () => {
                  setCreateSession(correction);
                  setCreateOpen(true);
                }
              : undefined
          }
        />
      );
    });

  const anyOutdated = connectedEnvironments.some((entry) =>
    needsBotHostUpdate(entry.serverConfig?.environment.databaseMigration),
  );
  // A host still on its first attempt has not failed, so it is not asked to reconnect yet.
  const disconnectedLabels = hostLinks
    .filter((entry) => entry.link === "reconnecting" || entry.link === "settled")
    .map((entry) => entry.label);
  const reconnectingLabels = hostLinks
    .filter((entry) => entry.link === "reconnecting")
    .map((entry) => entry.label);
  const overviewMissing =
    (pageView.kind === "bot" || pageView.kind === "configure") && overviewRow === undefined
      ? overviewFallback(
          fleet,
          hostLinks.map((entry) => entry.link),
          environmentsReady,
        )
      : null;
  const loadedAny = catalogs.size > 0 || rows.length > 0;
  const notices = (
    <>
      {anyOutdated ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>{messages(botHostWarning)}</AlertDescription>
        </Alert>
      ) : null}
      {loadErrors.length > 0 ? (
        <SettingsGroup>
          <SettingsRow
            role="alert"
            title={gt`Could not load Bots`}
            description={
              loadedAny
                ? loadErrors.map((entry) => `${entry.label}: ${entry.error}`).join(" · ")
                : loadErrors.map((entry) => entry.error).join(" · ")
            }
            control={
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  for (const entry of loadErrors) entry.refresh();
                }}
              >
                <T>Try again</T>
              </Button>
            }
          />
        </SettingsGroup>
      ) : null}
      {disconnectedLabels.length > 0 ? (
        <p className="truncate px-3 text-xs text-muted-foreground sm:px-4" role="status">
          {gt`Reconnect ${{ label: disconnectedLabels.join(", ") }} to view its Bots.`}
        </p>
      ) : null}
    </>
  );

  return (
    <SettingsPageContainer>
      <SettingsSearchTarget {...setting("bots")}>
        <div className="space-y-4">
          <BotsHeader crumbs={crumbs} actions={headerActions} />
          {recoveryList}
          {pageView.kind === "configure" &&
          hasKeptConfigureSession(configureSessions.get(pageView.logicalBotId)) &&
          (!overviewRow || scope.kind === "unavailable" || environments.length === 0) ? (
            // An empty scope must still let the user leave a partial save without revealing values.
            <ConfigureOutOfView
              key={pageView.logicalBotId}
              session={configureSessions.get(pageView.logicalBotId)!}
              updateSession={updateConfigureSession(pageView.logicalBotId)}
              onExit={() => openView({ kind: "manage" })}
            />
          ) : scope.kind === "unavailable" ? (
            <SettingsSection title={gt`Unavailable selection`}>
              <SettingsRow title={scope.message} />
            </SettingsSection>
          ) : environments.length === 0 && !environmentsReady ? (
            <SettingsGroup>
              <SettingsRow role="status" title={gt`Loading Bots…`} />
            </SettingsGroup>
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
            <>
              {showCreate && createSession ? (
                <BotCreate
                  session={createSession}
                  onSessionChange={setCreateSession}
                  hosts={hosts}
                  catalogs={liveCatalogs}
                  destinations={destinations}
                  environmentLabel={environmentLabel}
                  onUseSingleHostEditor={(environmentId) =>
                    setBotModal({
                      kind: "bot",
                      environmentId,
                      bot: null,
                      triggers: [],
                      deepLinkKey: null,
                      snapshotKey: null,
                      revision: 0,
                      dirty: false,
                      onlyInitialEnvironment: true,
                    })
                  }
                  onCancel={() => {
                    setCreateSession(null);
                    setCreateOpen(false);
                  }}
                  onFinished={(logicalBotId) => {
                    setCreateSession(null);
                    setCreateOpen(false);
                    openView({ kind: "bot", logicalBotId });
                  }}
                />
              ) : null}
              {showCreate ? null : missingLinkedTrigger ? (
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
              {showCreate ? null : pageView.kind === "manage" ? (
                <BotsManage
                  rows={manageRows}
                  hosts={hosts}
                  filter={manageFilter}
                  onFilterChange={setManageFilter}
                  onOpenBot={(logicalBotId) => openView({ kind: "bot", logicalBotId })}
                  onConfigure={configure}
                  onEditInstallation={editInstallation}
                  onOpenInstallation={({ health }) => {
                    const logicalBotId = owningLogicalBotId(fleet.bots, health);
                    if (logicalBotId !== undefined) openView({ kind: "bot", logicalBotId });
                  }}
                  canConfigure={(row) => entryOf(row) !== null}
                  loading={loadingHosts.size > 0 || connectionsPending}
                  notices={notices}
                  sameNameApart={hasUngroupedNameMatch(manageBots)}
                />
              ) : pageView.kind === "configure" && overviewRow ? (
                <>
                  {notices}
                  <BotConfigure
                    key={overviewRow.logicalBotId}
                    row={overviewRow}
                    fleetHosts={fleet.hosts}
                    enabledEnvironmentIds={enabledEnvironmentIds}
                    environmentLabels={environmentLabels}
                    session={configureSessions.get(overviewRow.logicalBotId)}
                    updateSession={updateConfigureSession(overviewRow.logicalBotId)}
                    onOpenHostSettings={editInstallation}
                    onSaved={(keys) => {
                      toastManager.add(
                        stackedThreadToast({
                          type: "success",
                          title: gt`Bot settings saved`,
                          description: gt`Saved on ${{ count: keys.length }} environments.`,
                        }),
                      );
                      returnFromConfigure(overviewRow.logicalBotId);
                    }}
                    onBack={() => openView(configureOrigin(overviewRow.logicalBotId))}
                  />
                </>
              ) : pageView.kind === "bot" || pageView.kind === "configure" ? (
                <>
                  {notices}
                  {overviewRow ? (
                    <BotOverview
                      key={overviewRow.logicalBotId}
                      row={overviewRow}
                      initialRunOpen={runOnceFor === overviewRow.logicalBotId}
                      timeline={fleet.timeline}
                      window={fleetWindow}
                      onWindowChange={setFleetWindow}
                      loadingHosts={loadingHosts}
                      renderTrigger={(entryEnvironmentId, task, owner, timeZone) => (
                        <ScheduledTaskRow
                          key={task.id}
                          task={task}
                          timeZone={timeZone}
                          environmentId={entryEnvironmentId}
                          ownerPaused={!owner.enabled}
                          bot={{
                            owner,
                            destination: destinations.find(
                              (entry) => entry.environmentId === entryEnvironmentId,
                            ),
                          }}
                          onEdit={() => editTrigger(entryEnvironmentId, owner, task)}
                        />
                      )}
                      onEditInstallation={editInstallation}
                      onAddTrigger={(installation) =>
                        editTrigger(
                          installation.health.environmentId,
                          installation.health.bot,
                          null,
                        )
                      }
                      onEditTrigger={(installation, task) =>
                        editTrigger(
                          installation.health.environmentId,
                          installation.health.bot,
                          task,
                        )
                      }
                      onDeleted={() => openView({ kind: "manage" })}
                      destinations={destinations}
                      onRunsChanged={(environmentIds) =>
                        refreshBotFleet(
                          { window: fleetWindow, timeZone: VIEWER_TIME_ZONE },
                          environmentIds,
                        )
                      }
                    />
                  ) : (
                    <SettingsGroup>
                      {overviewMissing === "loading" ? (
                        <SettingsRow role="status" title={gt`Loading Bots…`} />
                      ) : overviewMissing === "reconnecting" ? (
                        <SettingsRow
                          role="status"
                          title={gt`Bot not reachable right now`}
                          description={gt`Still reconnecting to ${{ hosts: reconnectingLabels.join(", ") }}. This Bot appears here once an environment that runs it answers.`}
                          control={
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => openView({ kind: "manage" })}
                            >
                              <T>Manage Bots</T>
                            </Button>
                          }
                        />
                      ) : (
                        <SettingsRow
                          role="status"
                          title={gt`Bot unavailable`}
                          description={gt`This Bot was removed, or no environment in the current filter runs it.`}
                          control={
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => openView({ kind: "manage" })}
                            >
                              <T>Manage Bots</T>
                            </Button>
                          }
                        />
                      )}
                    </SettingsGroup>
                  )}
                </>
              ) : (
                <>
                  {notices}
                  {rows.length === 0 && connectionsPending ? (
                    <SettingsGroup>
                      <SettingsRow role="status" title={gt`Loading Bots…`} />
                    </SettingsGroup>
                  ) : rows.length === 0 && loadErrors.length > 0 ? null : (
                    <BotsFleet
                      rows={rows}
                      view={fleet}
                      hosts={hosts}
                      summary={runSummary}
                      window={fleetWindow}
                      onWindowChange={setFleetWindow}
                      onOpenBot={(logicalBotId) => {
                        setRunOnceFor(null);
                        openView({ kind: "bot", logicalBotId });
                      }}
                      onConfigureBot={(logicalBotId) => {
                        const row = rows.find((entry) => entry.logicalBotId === logicalBotId);
                        if (row) configure(row);
                      }}
                      onRetryBot={(logicalBotId) => {
                        setRunOnceFor(logicalBotId);
                        openView({ kind: "bot", logicalBotId });
                      }}
                    />
                  )}
                </>
              )}
            </>
          )}
        </div>
      </SettingsSearchTarget>
      {botModal?.kind === "bot" ? (
        <BotEditorDialog
          key={`bot:${botModal.environmentId}:${botModal.bot?.id ?? "new"}:${botModal.revision}`}
          initialEnvironmentId={botModal.environmentId}
          bot={botModal.bot}
          initialTriggers={botModal.triggers}
          unavailableNotice={modalUnavailableNotice}
          onlyInitialEnvironment={botModal.onlyInitialEnvironment === true}
          openedBotRevision={botModal.botRevision}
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
          openedBotRevision={botModal.botRevision}
          onUnsavedChangesChange={reportLinkedModalDirty}
          onClose={closeModal}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
