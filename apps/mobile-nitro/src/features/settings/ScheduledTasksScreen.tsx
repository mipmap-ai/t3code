import { projectEnvironment } from "../../state/projects.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import {
  botCloudModeLabels,
  botRunLabels,
  botHostWarning,
  needsBotHostUpdate,
  incompleteBot,
  incompleteTrigger,
  botColor,
  normalizeBotSkills,
  readBotCloudMode,
  readBotFeatures,
  readBotSkills,
  type BotCloudMode,
  botPreset,
  saveBot,
  schedulingLabels,
} from "@t3tools/client-runtime/bot-editor";
import {
  botTriggerNeedsSecondPrecision,
  buildBotTriggerUpsertInput,
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  executeBotSave,
  raisesBotToFullAccess,
  resolveBotTriggerTitle,
  resolveBotTriggerWebhookSignatureConflict,
  taskToBotTriggerDraft,
  validateBotTriggerDraft,
  type BotTriggerDraft,
  type BotTriggerMode,
  botTriggerToggleDefinition,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  botMutationDestination,
  type BotMutationDestination,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import type { UltraBot, BotCommand, BotRun } from "@t3tools/contracts";
import { randomUUID } from "../../platform/native.ts";
import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  type WebhookFilterDraft,
  cannotInheritWebhookSettings,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { nextLocalHour } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  SCHEDULED_TASK_SEND_MODE_COPY,
  SCHEDULED_TASK_SEND_MODES,
} from "@t3tools/client-runtime/scheduled-task-send-mode";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  atomCommandFailureMessage,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  managedRuntimeModeDenial,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  normalizeBotMcpToolName,
  ProjectId,
  resolveProjectProviderInstanceEnabled,
  ScheduledTaskId,
  resolveReportedProviderEnabled,
  trimAsciiWhitespace,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskListResult,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { providerWorkspaceSnapshotRefresh } from "../../state/providerWorkspace.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentSession,
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { pickDate, showAlert } from "../../ui/uikit.ts";
import { openModelPickerForDraft, RUNTIME_MODE_CHOICES } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import {
  addBotSkill,
  applyBotSaveResult,
  availableBotSkills,
  botRecapText,
  botTriggerConflictMessage,
  botTriggerDraftSignature,
  countInvalidBotTriggers,
  formatBotPartialSaveError,
  formatBotTriggerDetail,
  isBotFieldsDirty,
  liveBotTriggerConflict,
  normalizeFriendlyBotTrigger,
  toggleBotSkill,
  type SavedBotTriggerMeta,
} from "./botFormHelpers.ts";
import { selectAutomationPageData } from "./automationPages.ts";
import {
  botSettingsStatusNotice,
  isBotSettingsTargetSettled,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  type BotSettingsTargetSettlement,
  type ParsedBotSettingsTarget,
} from "./botSettingsNavigation.ts";
import { BotTriggerForm, WebhookScheduleDetails } from "./BotTriggerScreen.tsx";
import { botChangeRunNotice, confirmBotRemoval } from "./bots/BotChangeScreen.tsx";
import {
  botChangeRunState,
  discardBotChange,
  retryBotChange,
  submitBotChange,
  type BotChangeRun,
} from "./bots/botChanges.ts";
import {
  applyBotTriggerChangeResult,
  botChangeRefusal,
  botInstallationRevision,
  botInstallationRunning,
  botWriteAccess,
  botWriteAccessText,
  guardedTriggerChanges,
  queuedTriggerIds,
  type BotTriggerSubmission,
} from "./bots/botChanges.logic.ts";
import { ActionRow, Note, SettingsPage, Switch, TextBlock } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import {
  changeDraftProject,
  clearScheduledTaskEditorSession,
  createDraft,
  editDraft,
  readScheduledTaskEditorSession,
  rebaseScheduledTaskEditorSession,
  resolveWorktreeBranchLabel,
  scheduledTaskDefaultModel,
  scheduledTaskEditorHasChanges,
  scheduledTaskEditorSessionsAtom,
  setScheduledTaskEditorSession,
  unbindDraftFromThread,
  updateScheduledTaskEditorDraft,
  withImplicitFastModeSelection,
  type ScheduledTaskDraft,
} from "./scheduledTaskDraft.ts";
import {
  DAYS,
  formatRunAtDate,
  formatRunAtTime,
  parseIntervalMinutes,
  scheduleFromDraft,
  taskSummary,
  type ScheduleDraft,
  toggleWeekday,
} from "./scheduledTaskForm.ts";
import {
  useScheduledTaskBranches,
  useScheduledTaskDestinationLabel,
  useScheduledTaskThread,
} from "./ScheduledTaskPickers.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("Continue one thread"),
  fresh_session: msg("Fresh session in one thread"),
};

const IDLE_REFRESH = Atom.make(null);
const IDLE_TASKS_RESULT = Atom.make(AsyncResult.initial<ScheduledTaskListResult>()).pipe(
  Atom.keepAlive,
);

function currentTimeMs(): number {
  return Date.now();
}

function triggerModeIcon(mode: BotTriggerMode): string {
  if (mode === "fixed") return "calendar.badge.clock";
  if (mode === "once") return "alarm";
  if (mode === "webhook") return "link";
  return "clock";
}

const tasksAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} });

/** apps/mobile's failure alert: interrupted commands stay quiet. */
function alertFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    void showAlert(title, atomCommandFailureMessage(result, mNow));
  }
}

export function BotSettingsTargetCoordinator(props: {
  readonly target: ParsedBotSettingsTarget;
  readonly settled: BotSettingsTargetSettlement | null;
  readonly onSettle: (settled: BotSettingsTargetSettlement) => void;
}) {
  const m = useMessages();
  const isFocused = useIsFocused();
  const navigation = useNavigation<Navigation>();
  const environmentsReady = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.isReady,
  );
  const targetFinished = isBotSettingsTargetSettled(props.target, props.settled);
  const targetEnvironmentId = props.target.kind === "target" ? props.target.environmentId : null;
  const presentation = useAtomValue(environmentPresentations.presentationsAtom, (map) =>
    targetEnvironmentId !== null ? (map.get(targetEnvironmentId) ?? null) : null,
  );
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
  const canOperateBot = useEnvironmentScope(permissionEnvironmentId, AuthOrchestrationOperateScope);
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
    !needsBotHostUpdate(targetEnvironment.serverConfig.environment) &&
    !accessDenied;
  const tasksResult = useAtomValue(
    canQueryTarget ? tasksAtom(targetEnvironment.environmentId) : IDLE_TASKS_RESULT,
  );
  // Failure may still carry the previous list. Opening needs a successful subscription.
  const queryData = canQueryTarget && tasksResult._tag === "Success" ? tasksResult.value : null;
  const queryError =
    canQueryTarget && tasksResult._tag === "Failure" && !tasksResult.waiting
      ? Cause.hasInterruptsOnly(tasksResult.cause)
        ? m(msg("The connection dropped before the tasks loaded."))
        : m(msg("Could not load Bots"))
      : null;
  const resolution = targetFinished
    ? { kind: "idle" as const }
    : resolveBotSettingsTarget({
        target: props.target,
        environmentsReady,
        targetEnvironment,
        canOperateBot,
        accessDenied,
        queryData,
        queryError,
      });
  const focusedRequestKeyRef = useRef<string | null>(null);
  const openReadyTarget = useEffectEvent(() => {
    if (resolution.kind !== "ready" || !navigation.isFocused()) return;
    props.onSettle({ requestKey: resolution.requestKey, outcome: "opened" });
    navigation.push("ScheduledTask", {
      environmentId: resolution.environmentId,
      taskId: null,
      botAction: "edit",
      botId: resolution.bot.id,
    });
  });
  const dismissTarget = useEffectEvent((requestKey: string) => {
    props.onSettle({ requestKey, outcome: "dismissed" });
  });

  useEffect(() => {
    if (targetFinished) return;
    if (!isFocused) {
      if (focusedRequestKeyRef.current === props.target.requestKey) {
        focusedRequestKeyRef.current = null;
        dismissTarget(props.target.requestKey);
      }
      return;
    }
    focusedRequestKeyRef.current = props.target.requestKey;
    if (
      shouldOpenBotSettingsTarget({
        resolution,
        settled: props.settled,
        isFocused,
      })
    ) {
      openReadyTarget();
    }
  }, [isFocused, props.settled, props.target.requestKey, resolution, targetFinished]);

  if (targetFinished) return null;
  const notice = botSettingsStatusNotice(resolution, m);
  if (notice === null) return null;
  const canRetry = resolution.kind === "unavailable" && resolution.reason === "load-error";
  const retryTarget = () => {
    if (canQueryTarget && targetEnvironment !== null) {
      appAtomRegistry.refresh(tasksAtom(targetEnvironment.environmentId));
    }
    if (permissionEnvironmentId !== null && !canOperateBot) {
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(permissionEnvironmentId));
    }
  };
  if (!canRetry) {
    return (
      <Note {...(notice.tone === "danger" ? { tone: "danger" as const } : {})}>{notice.text}</Note>
    );
  }
  return (
    <View layout={{ gap: 10 }}>
      <Note {...(notice.tone === "danger" ? { tone: "danger" as const } : {})}>{notice.text}</Note>
      <Button compact tone="secondary" label={m(msg("Try Again"))} onPress={retryTarget} />
    </View>
  );
}

export function ScheduledTasksScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <SettingsPage lazy>
      {targets.length === 0 ? (
        <Note>{m(msg("Connect an environment to view and create scheduled tasks."))}</Note>
      ) : null}
      {targets.map((target) => (
        <EnvironmentTasks key={target.environmentId} target={target} now={now} />
      ))}
    </SettingsPage>
  );
}

type BotRemoval =
  | { readonly kind: "guarded"; readonly remove: () => void }
  | { readonly kind: "legacy" }
  | { readonly kind: "blocked"; readonly reason: string };

/** Revision-checked trigger writes, the plain commands on a host proven old, or none and why. */
type BotTriggerWrites =
  | {
      readonly kind: "guarded";
      readonly delete: () => Promise<void>;
      readonly toggle: () => Promise<void>;
    }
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
function TaskRow(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly now: number;
  readonly ownerPaused?: boolean;
  readonly canOperate: boolean;
  readonly onEdit: () => void;
  /** A Bot trigger's pause, resume and delete; standalone tasks keep the plain commands. */
  readonly writes?: BotTriggerWrites | undefined;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const { environmentId, task, canOperate } = props;
  const writes = props.writes ?? { kind: "legacy" };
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
          {task.botId ? m(msg("Trigger")) + " · " : ""}
          {task.title}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
          {taskSummary(task, props.timeZone, props.now, m, locale, props.ownerPaused === true)}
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
          <TaskRow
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

function EnvironmentTasks(props: { readonly target: SettingsTarget; readonly now: number }) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const environmentId = props.target.environmentId;
  const result = useAtomValue(tasksAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const data = AsyncResult.getOrElse(result, () => null);
  const { standaloneTasks: tasks } = selectAutomationPageData("scheduledTasks", data);
  const loadError =
    result._tag === "Failure"
      ? Cause.hasInterruptsOnly(result.cause)
        ? m(msg("The connection dropped before the tasks loaded."))
        : m(msg("Could not load scheduled tasks."))
      : null;
  const status =
    loadError !== null
      ? loadError
      : data === null
        ? m(msg("Loading tasks…"))
        : tasks.length === 0
          ? m(msg("No scheduled tasks yet."))
          : null;
  return (
    <GroupedSection title={props.target.label}>
      {status === null ? null : (
        <TextBlock
          key="status"
          lines={[status]}
          {...(result._tag === "Failure" ? { tone: "danger" as const } : {})}
        />
      )}
      {tasks.map((task) => (
        <TaskRow
          key={task.id}
          environmentId={environmentId}
          task={task}
          timeZone={data?.timeZone}
          now={props.now}
          canOperate={canOperate}
          onEdit={() => navigation.push("ScheduledTask", { environmentId, taskId: task.id })}
        />
      ))}
      {canOperate ? (
        <ActionRow
          key="new"
          icon="plus"
          title={m(msg("New scheduled task"))}
          onPress={() => navigation.push("ScheduledTask", { environmentId, taskId: null })}
        />
      ) : null}
    </GroupedSection>
  );
}

export function ScheduledTaskScreen() {
  const m = useMessages();
  const route = useRoute();
  const { environmentId, taskId, botAction, botId } =
    route.params as SettingsRoutes["ScheduledTask"];
  const result = useAtomValue(tasksAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  if (data === null) {
    return (
      <SettingsPage lazy>
        <Note>
          {result._tag === "Failure"
            ? m(msg("Could not load scheduled tasks."))
            : m(msg("Loading tasks…"))}
        </Note>
      </SettingsPage>
    );
  }
  const task = taskId === null ? null : (data.tasks.find((entry) => entry.id === taskId) ?? null);
  const bot = data.bots?.find((entry) => entry.id === botId);
  if ((taskId !== null && task === null) || (botAction && botAction !== "new" && !bot)) {
    return (
      <SettingsPage lazy>
        <Note tone="danger">{m(msg("This task no longer exists."))}</Note>
      </SettingsPage>
    );
  }
  const sessionKey = `${route.key}:${environmentId}:${botAction ?? "task"}:${taskId ?? botId ?? "new"}`;
  const botExtras: Partial<ScheduledTaskDraft> =
    botAction === "new"
      ? {
          botDraftId: randomUUID(),
          botBaseline: null,
          botTriggers: [],
          removedBotTriggerIds: [],
          botSaveFailure: null,
          botTriggerErrors: undefined,
        }
      : botAction === "edit" && bot
        ? (() => {
            const loadedTriggers = data.tasks
              .filter((entry) => entry.botId === bot.id)
              .map(taskToBotTriggerDraft);
            const botTriggerBaselines = Object.fromEntries(
              loadedTriggers.map((entry) => [entry.id, entry]),
            );
            const botTriggerRevisions = Object.fromEntries(
              data.tasks.flatMap((entry) =>
                entry.botId === bot.id && entry.revision !== undefined
                  ? [[entry.id, entry.revision] as const]
                  : [],
              ),
            );
            return {
              botDraftId: bot.id,
              botBaseline: bot,
              botTriggers: loadedTriggers,
              botTriggerBaselines,
              botTriggerRevisions,
              removedBotTriggerIds: [],
              botSaveFailure: null,
              botTriggerErrors: undefined,
            };
          })()
        : {};
  return (
    <ScheduledTaskEditor
      key={sessionKey}
      sessionKey={sessionKey}
      preset={
        botAction === "new"
          ? { ...botPreset({ kind: "new" }), ...botExtras }
          : botAction && bot
            ? { ...botPreset({ kind: botAction, bot }), ...botExtras }
            : {}
      }
      initialEnvironmentId={environmentId}
      task={task}
    />
  );
}

/** apps/mobile's FormField: a caption over an input inside a grouped card. */
function FormField(props: {
  readonly label: string;
  readonly defaultValue: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly multiline?: boolean;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary}>
        {props.label}
      </Text>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder ?? ""}
        multiline={props.multiline === true}
        onTextChanged={(change) => props.onChange(change.text)}
        onBeforeTextChange={(edit) => (props.disabled === true ? edit.text : edit.proposedText)}
        layout={props.multiline === true ? { minHeight: 96 } : { minHeight: 32 }}
      />
    </View>
  );
}

/** A label, its value, and a chevron; tapping opens a picker or a menu laid over it. */
function ValueRow(props: {
  readonly label: string;
  readonly value: string;
  readonly chevron: "down" | "right";
  readonly onPress?: () => void;
  readonly menu?: ReactNode;
  readonly disabled?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
      }}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      <Text fontSize={17} color={theme.foreground}>
        {props.label}
      </Text>
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
        textAlign="end"
        layout={{ flex: 1 }}
      >
        {props.value}
      </Text>
      <Icon
        name={props.chevron === "down" ? "chevron.down" : "chevron.right"}
        size={14}
        color={theme.tertiary}
      />
      {disabled ? null : props.menu}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

function Caption(props: { readonly children: string; readonly tone?: "danger" }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      color={props.tone === "danger" ? theme.danger : theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 12 }}
    >
      {props.children}
    </Text>
  );
}

function defaultProjectForEnvironment(
  allProjects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
) {
  const envProjects = allProjects.filter(
    (project) => project.environmentId === environmentId && project.archivedAt == null,
  );
  return envProjects.find((project) => project.pinnedAt != null) ?? envProjects[0] ?? null;
}

const NOOP_SUBSCRIBE = () => () => {};

function ScheduledTaskEditor(props: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly sessionKey: string;
  readonly preset: Partial<ScheduledTaskDraft>;
  readonly task: ScheduledTask | null;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const targets = useAtomValue(settingsTargetsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const sessionKey = props.sessionKey;
  const activeSession = useAtomValue(
    scheduledTaskEditorSessionsAtom,
    (sessions) => sessions.get(sessionKey) ?? null,
  );
  const [initialDraft] = useState(() => {
    if (props.task) return editDraft(props.task);
    const project = defaultProjectForEnvironment(allProjects, props.initialEnvironmentId);
    const config = appAtomRegistry.get(
      serverEnvironment.configValueAtom(props.initialEnvironmentId),
    );
    return {
      ...createDraft(project?.id ?? null, scheduledTaskDefaultModel(config, project)),
      ...props.preset,
    };
  });
  // Picker and trigger screens share the draft. Keep the session alive across temporary
  // unmounts/restores; clear it only on explicit save, discard, or clean back navigation.
  useEffect(() => {
    const existing = readScheduledTaskEditorSession(sessionKey);
    if (existing !== null) return;
    setScheduledTaskEditorSession({
      key: sessionKey,
      initialEnvironmentId: props.initialEnvironmentId,
      initialDraft,
      environmentId: props.initialEnvironmentId,
      draft: initialDraft,
      base: initialDraft,
    });
  }, [props.initialEnvironmentId, initialDraft, sessionKey]);
  // A live update of the task is merged into the open draft instead of replacing it. A Bot's
  // trigger keeps the version it opened on, which its guarded save names.
  useEffect(() => {
    const existing = readScheduledTaskEditorSession(sessionKey);
    if (existing === null || props.task === null || props.task.botId) return;
    if (existing.draft.task !== props.task) {
      setScheduledTaskEditorSession(rebaseScheduledTaskEditorSession(existing, props.task));
    }
  }, [props.task, sessionKey]);

  const environmentId = activeSession?.environmentId ?? props.initialEnvironmentId;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const draft: ScheduledTaskDraft = activeSession?.draft ?? initialDraft;
  // Inputs are uncontrolled: one remounts when its untouched field takes a value saved elsewhere.
  const base = activeSession?.base ?? draft;
  const task = props.task;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const environmentUnavailable = !targets.some((target) => target.environmentId === environmentId);
  const canMoveDraft = targets.length > (environmentUnavailable ? 0 : 1);
  const environmentLabel =
    targets.find((target) => target.environmentId === environmentId)?.label ?? environmentId;

  // Pinned first. The chosen project stays listed after it is archived.
  const projects = allProjects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null ||
          project.id === draft.projectId ||
          project.id === draft.task?.projectId),
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));

  const selectedProject = projects.find((project) => project.id === draft.projectId) ?? null;

  const automaticBaseRef = draft.workspace === "worktree" && !trimAsciiWhitespace(draft.baseRef);
  const automaticBaseRefCwd = automaticBaseRef ? (selectedProject?.workspaceRoot ?? null) : null;
  const automaticBaseRefs = useScheduledTaskBranches(environmentId, automaticBaseRefCwd, "");
  const worktreeBaseRef = scheduledTaskWorktreeBaseRef(draft.baseRef, automaticBaseRefs.branches);
  const automaticBaseRefLoading =
    automaticBaseRefCwd !== null && !automaticBaseRefs.loaded && automaticBaseRefs.error === null;

  const deliveryLabel = m(msg({ context: "how a scheduled task sends its prompt" })`Delivery`);
  const deliveryMode = m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].label);
  const destinationLabel = useScheduledTaskDestinationLabel(environmentId, draft.threadId);
  const boundThread = useScheduledTaskThread(environmentId, draft.threadId);
  // Bound runs use the thread's current model, so the locked row shows that one.
  const shownSelection =
    draft.threadId === null ? draft.modelSelection : (boundThread?.modelSelection ?? null);
  const modelOptions = buildModelOptions(config, shownSelection, draft.projectId);
  const modelLabel =
    findModelOption(config, modelOptions, shownSelection)?.label ??
    shownSelection?.model ??
    (modelOptions.length > 0 ? m(msg("Choose model")) : m(msg("No models available")));

  const allowedRuntimeModes = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
      choice.mode === draft.runtimeMode,
  );
  const effectiveRuntimeMode =
    clampManagedRuntimeMode(config?.managedPolicy, draft.runtimeMode) ?? draft.runtimeMode;
  const runtimeModeLabel =
    RUNTIME_MODE_CHOICES.find((choice) => choice.mode === effectiveRuntimeMode)?.label ??
    effectiveRuntimeMode;

  // Bumped when the form replaces text programmatically (e.g. webhook prompt or project switch).
  const [promptRevision, setPromptRevision] = useState(0);
  const [checkoutPathRevision, setCheckoutPathRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const submissionPending = useRef(false);

  const disabled = !canOperate || saving || environmentUnavailable;
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true || task?.schedule.type === "once";
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;
  const offersGateScripts = config?.environment.capabilities.scheduledTaskGateScripts === true;

  const updateDraft = (update: (current: ScheduledTaskDraft) => ScheduledTaskDraft) =>
    updateScheduledTaskEditorDraft(update, sessionKey);
  const updateSchedule = (patch: Partial<ScheduleDraft>) =>
    updateDraft((current) => ({ ...current, schedule: { ...current.schedule, ...patch } }));

  const switchEnvironment = (nextEnvironmentId: EnvironmentId) => {
    if (task !== null || draft.bot !== null || nextEnvironmentId === environmentId) return;
    const nextConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(nextEnvironmentId));
    const nextProject = defaultProjectForEnvironment(allProjects, nextEnvironmentId);
    const nextModel = scheduledTaskDefaultModel(nextConfig, nextProject);
    const nextDraft = {
      ...draft,
      projectId: nextProject?.id ?? null,
      threadId: null,
      modelSelection: nextModel,
      modelSelectionIsExplicit: false,
      baseRef: "",
      checkoutPath: "",
      botSaveFailure: null,
      botTriggerErrors: undefined,
    };
    setScheduledTaskEditorSession({
      key: sessionKey,
      initialEnvironmentId: activeSession?.initialEnvironmentId ?? props.initialEnvironmentId,
      initialDraft: activeSession?.initialDraft ?? initialDraft,
      environmentId: nextEnvironmentId,
      draft: nextDraft,
      base: nextDraft,
    });
    setCheckoutPathRevision((revision) => revision + 1);
  };

  const tasksData = AsyncResult.getOrElse(useAtomValue(tasksAtom(environmentId)), () => null);
  const bots = tasksData?.bots ?? [];
  const botFeatures = readBotFeatures(tasksData);
  const isBot = draft.bot !== undefined;
  const triggerBotId = draft.task?.botId ?? draft.triggerBotId;
  const botBlocked = (isBot || !!triggerBotId) && needsBotHostUpdate(config?.environment);
  const owner = bots.find((bot) => bot.id === triggerBotId);
  const canMutateBots = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  // Reviewed steps when the host takes them; the older writes only on a host proven to predate them.
  const botAccess = botWriteAccess(
    botMutationDestination({
      environmentId,
      connected: !environmentUnavailable,
      canMutate: canMutateBots,
      catalog: tasksData ?? undefined,
    }),
  );
  const guardedTriggerHost = botAccess === "guarded";
  /** Refused plans stay recoverable until the plan that corrects them is written. */
  const refusedPlansRef = useRef<string[]>([]);
  const standalonePendingRef = useRef<{
    readonly planId: string;
    readonly signature: string;
  } | null>(null);
  const standaloneRevisionRef = useRef<number | null>(null);
  const [runSettingsOpen, setRunSettingsOpen] = useState(false);
  const [customSkillInput, setCustomSkillInput] = useState("");
  const [skillInputRevision, setSkillInputRevision] = useState(0);
  const [standaloneTriggerDirty, setStandaloneTriggerDirty] = useState(false);
  const allowRemoveRef = useRef(false);
  const confirmingDiscardRef = useRef(false);

  const botTriggers = draft.botTriggers ?? [];
  const needsSecondPrecision =
    isBot &&
    botTriggers.some((trigger) =>
      botTriggerNeedsSecondPrecision(
        trigger,
        tasksData?.tasks.find((entry) => entry.id === trigger.id)?.nextRunAt,
      ),
    );
  const nowMinute = useSyncExternalStore(
    !needsSecondPrecision ? minuteTick.subscribe : NOOP_SUBSCRIBE,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  const nowSecondMs = useSyncExternalStore(
    needsSecondPrecision ? secondTick.subscribe : NOOP_SUBSCRIBE,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const nowMs = needsSecondPrecision ? nowSecondMs : Date.parse(`${nowMinute}:00.000Z`);

  const hasChanges =
    scheduledTaskEditorHasChanges(activeSession) ||
    standaloneTriggerDirty ||
    Boolean(draft.botSaveFailure);

  useEffect(() => {
    const guardBack = hasChanges || saving;
    navigation.setOptions({
      onAndroidBackPress: guardBack ? () => navigation.goBack() : undefined,
    });
    return () => {
      navigation.setOptions({ onAndroidBackPress: undefined });
    };
  }, [hasChanges, navigation, saving]);

  useEffect(() => {
    return navigation.addListener("beforeRemove", (event) => {
      if (allowRemoveRef.current) {
        clearScheduledTaskEditorSession(sessionKey);
        return;
      }
      if (saving) {
        event.preventDefault();
        void showAlert(
          m(msg("Saving task")),
          m(msg("Wait for the task to finish saving before leaving.")),
        );
        return;
      }
      if (!hasChanges) {
        clearScheduledTaskEditorSession(sessionKey);
        return;
      }
      event.preventDefault();
      if (confirmingDiscardRef.current) return;
      confirmingDiscardRef.current = true;
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        confirmingDiscardRef.current = false;
        if (choice === 1) {
          allowRemoveRef.current = true;
          clearScheduledTaskEditorSession(sessionKey);
          navigation.dispatch(event.data.action);
        }
      });
    });
  }, [hasChanges, m, navigation, saving, sessionKey]);

  const finishSaveAndClose = () => {
    allowRemoveRef.current = true;
    setStandaloneTriggerDirty(false);
    clearScheduledTaskEditorSession(sessionKey);
    navigation.goBack();
  };

  const selectedProvider =
    config?.providers?.find(
      (provider) => provider.instanceId === draft.modelSelection?.instanceId,
    ) ?? null;
  useAtomValue(
    isBot && botFeatures.skills && selectedProvider && selectedProject?.workspaceRoot
      ? providerWorkspaceSnapshotRefresh({
          environmentId,
          instanceId: selectedProvider.instanceId,
          cwd: selectedProject.workspaceRoot,
        })
      : IDLE_REFRESH,
  );
  const botSkills = normalizeBotSkills(draft.skills);
  const discoveredSkills = isBot
    ? availableBotSkills(config, selectedProject?.workspaceRoot, draft.modelSelection)
    : [];
  const cloudBlocked =
    isBot && !botFeatures.cloud && draft.cloudMode !== undefined && draft.enabled;
  const [standaloneTriggerInitial] = useState<BotTriggerDraft | null>(() => {
    if (!triggerBotId || isBot) return null;
    return draft.task
      ? taskToBotTriggerDraft(draft.task)
      : createEmptyBotTriggerDraft(randomUUID, { nowMs });
  });

  const chooseScratch = async () => {
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.openScratch, {
      environmentId,
      input: {},
    });
    if (result._tag === "Success")
      updateDraft((current) => ({
        ...changeDraftProject(current, result.value.id),
        modelSelection: current.modelSelection ?? scheduledTaskDefaultModel(config, result.value),
      }));
  };
  const offerScratch = isBot && !projects.some((p) => p.isScratch);

  const guardedDestinations = (envId: EnvironmentId): readonly BotMutationDestination[] => [
    botMutationDestination({
      environmentId: envId,
      connected: !environmentUnavailable,
      canMutate: canMutateBots,
      catalog: tasksData ?? undefined,
    }),
  ];

  /** Once a newer plan is written, refused plans it corrects are no longer needed. */
  const supersedeRefusedPlans = async (outcome: BotChangeRun) => {
    const written = outcome.kind === "ran" || (outcome.kind === "storage" && outcome.change);
    if (!written) return;
    const newer = outcome.change?.planId;
    const refused = refusedPlansRef.current.filter((planId) => planId !== newer);
    refusedPlansRef.current = refusedPlansRef.current.filter((planId) => planId === newer);
    for (const planId of refused) await discardBotChange(planId).catch(() => undefined);
  };

  /**
   * Applies a reviewed run to the editor draft. Refusals are shown on their triggers and their plan
   * stays listed until a correction is written; unanswered steps keep the plan so the next save
   * resends only those.
   */
  const settleGuardedTriggerRun = async (
    outcome: BotChangeRun,
    destinations: readonly BotMutationDestination[],
    submissions: Readonly<Record<string, BotTriggerSubmission>>,
  ): Promise<boolean> => {
    const state = botChangeRunState(outcome, destinations);
    const host = state?.change.progress.plan.hosts[0];
    if (state === null || host === undefined) {
      void showAlert(m(msg("Trigger")), botChangeRunNotice(outcome, m));
      return false;
    }
    const steps =
      state.view.hosts.find((entry) => entry.environmentId === host.environmentId)?.steps ?? [];
    const applied = applyBotTriggerChangeResult(
      readScheduledTaskEditorSession(sessionKey)?.draft ?? draft,
      state.change.planId,
      host,
      steps,
      submissions,
      m,
    );
    updateDraft(() => applied.draft);
    if (applied.refused > 0 && applied.unresolved === 0)
      refusedPlansRef.current = [...refusedPlansRef.current, state.change.planId];
    if (outcome.kind === "storage") {
      void showAlert(m(msg("Partial save")), botChangeRunNotice(outcome, m));
      return false;
    }
    if (applied.refused > 0 || applied.unresolved > 0) {
      void showAlert(
        m(msg("Partial save")),
        applied.draft.botSaveFailure ?? botChangeRunNotice(outcome, m),
      );
      return false;
    }
    return true;
  };

  /**
   * One trigger through a reviewed step, by the revision this editor opened on. An unanswered
   * step is resent before anything newer, so a save never lands twice.
   */
  const saveStandaloneGuarded = async (input: {
    readonly bot: UltraBot;
    readonly trigger: BotTriggerDraft;
    readonly title: string;
    readonly schedule: ScheduledTaskUpsertInput["schedule"];
  }) => {
    const destinations = guardedDestinations(environmentId);
    const signature = botTriggerDraftSignature(input.trigger);
    let revision = standaloneRevisionRef.current ?? draft.task?.revision ?? null;
    const stop = (message: string) => {
      submissionPending.current = false;
      setSaving(false);
      void showAlert(m(msg("Trigger")), message);
    };
    const close = () => {
      setSaving(false);
      finishSaveAndClose();
    };
    submissionPending.current = true;
    setSaving(true);
    const pending = standalonePendingRef.current;
    if (pending !== null) {
      const retried = await retryBotChange(pending.planId, destinations);
      const state = botChangeRunState(retried, destinations);
      const step = state?.view.hosts[0]?.steps[0]?.state;
      if (state === null || step === undefined || retried.kind === "storage")
        return stop(botChangeRunNotice(retried, m));
      if (step.kind === "pending" || step.kind === "uncertain")
        return stop(botChangeRunNotice(retried, m));
      standalonePendingRef.current = null;
      if (step.kind !== "applied") {
        refusedPlansRef.current = [...refusedPlansRef.current, pending.planId];
        return stop(botChangeRefusal(state.view, m) ?? botChangeRunNotice(retried, m));
      }
      revision = step.result.triggerRevision ?? revision;
      standaloneRevisionRef.current = revision;
      if (pending.signature === signature) return close();
    }
    const definition = {
      title: input.title,
      prompt: input.trigger.assignment.trim(),
      enabled: input.trigger.enabled,
      schedule: input.schedule,
    };
    const change: BotTriggerChange =
      revision === null
        ? { type: "create", trigger: definition, match: input.trigger.id }
        : {
            type: "update",
            triggerId: input.trigger.id,
            expectedRevision: revision,
            trigger: definition,
          };
    const outcome = await submitBotChange({
      request: {
        logicalBotId: input.bot.id,
        hosts: [
          {
            kind: "triggers",
            environmentId,
            botId: input.bot.id,
            ...(input.bot.cloudMode === undefined ? {} : { cloudMode: input.bot.cloudMode }),
            changes: [change],
          },
        ],
      },
      label: input.bot.name,
      destinations,
      newTriggerId: queuedTriggerIds([input.trigger.id], () => ScheduledTaskId.make(randomUUID())),
    });
    await supersedeRefusedPlans(outcome);
    const state = botChangeRunState(outcome, destinations);
    const step = state?.view.hosts[0]?.steps[0]?.state;
    if (state === null || step === undefined) return stop(botChangeRunNotice(outcome, m));
    if (step.kind === "applied" && outcome.kind === "ran") return close();
    if (step.kind === "pending" || step.kind === "uncertain" || outcome.kind === "storage") {
      standalonePendingRef.current = { planId: state.change.planId, signature };
      return stop(botChangeRunNotice(outcome, m));
    }
    if (step.kind === "applied") return close();
    refusedPlansRef.current = [...refusedPlansRef.current, state.change.planId];
    return stop(botChangeRefusal(state.view, m) ?? botChangeRunNotice(outcome, m));
  };

  const saveStandaloneTrigger = async (triggerDraft: BotTriggerDraft) => {
    if (
      !triggerBotId ||
      !canOperate ||
      submissionPending.current ||
      saving ||
      environmentUnavailable ||
      botBlocked
    )
      return;
    const ownerBot = owner;
    const projectId = ownerBot?.projectId ?? draft.projectId;
    const modelSelection =
      ownerBot?.modelSelection ??
      (draft.modelSelection
        ? withImplicitFastModeSelection(draft.modelSelection, config?.providers ?? [])
        : null);
    if (!projectId || !modelSelection) {
      void showAlert(m(msg("Trigger")), m(incompleteTrigger));
      return;
    }
    const liveConflict = standaloneTriggerInitial
      ? liveBotTriggerConflict(standaloneTriggerInitial, tasksData?.tasks)
      : null;
    if (liveConflict !== null) {
      void showAlert(m(msg("Trigger")), botTriggerConflictMessage(liveConflict, m));
      return;
    }
    const liveTask = tasksData?.tasks.find((entry) => entry.id === triggerDraft.id);
    const triggerToBuild = normalizeFriendlyBotTrigger(triggerDraft);
    const validationError = validateBotTriggerDraft(triggerToBuild, {
      offersOnce,
      webhookDenial,
      requiresSignature: (ownerBot?.runtimeMode ?? draft.runtimeMode) === "full-access",
      nowMs: currentTimeMs(),
      resolve: m,
    });
    if (validationError) {
      void showAlert(m(msg("Trigger")), validationError);
      return;
    }
    const existingBotTasks = (tasksData?.tasks ?? [])
      .filter((entry) => entry.botId === triggerBotId)
      .map(taskToBotTriggerDraft);
    const siblings = existingBotTasks.some((entry) => entry.id === triggerToBuild.id)
      ? existingBotTasks.map((entry) => (entry.id === triggerToBuild.id ? triggerToBuild : entry))
      : [...existingBotTasks, triggerToBuild];
    const resolvedTitle = resolveBotTriggerTitle(triggerToBuild, siblings, {
      nowMs: currentTimeMs(),
      timeZone: tasksData?.timeZone,
      locale,
      resolve: m,
    });
    const signatureResolution = resolveBotTriggerWebhookSignatureConflict(triggerToBuild, liveTask);
    if (signatureResolution.kind === "conflict") {
      void showAlert(
        m(msg("Trigger")),
        m(
          msg`Another device enabled webhook signature verification for "${{ title: resolvedTitle }}". Reopen it to review before saving.`,
        ),
      );
      return;
    }
    const clampedRuntime =
      clampManagedRuntimeMode(config?.managedPolicy, ownerBot?.runtimeMode ?? draft.runtimeMode) ??
      ownerBot?.runtimeMode ??
      draft.runtimeMode;
    const syntheticBot: UltraBot = ownerBot ?? {
      id: triggerBotId,
      name: draft.title || m(msg("Bots")),
      instructions: "",
      description: "",
      enabled: true,
      projectId,
      modelSelection,
      runtimeMode: clampedRuntime,
      interactionMode: draft.task?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
      threadMode: draft.threadMode,
      scheduling: "disabled",
      limitMinutes: null,
    };
    const triggerInput = buildBotTriggerUpsertInput({
      bot: syntheticBot,
      draft: triggerToBuild,
      title: resolvedTitle,
      creationSource: draft.task?.creationSource ?? "mobile",
      offersThreadModes,
      runtimeMode: clampedRuntime,
      liveTask,
    });
    if (!triggerInput) {
      void showAlert(m(msg("Trigger")), m(incompleteTrigger));
      return;
    }
    if (botAccess === "denied" || botAccess === "unknown") {
      void showAlert(m(msg("Trigger")), botWriteAccessText(botAccess, m));
      return;
    }
    if (guardedTriggerHost) {
      if (ownerBot === undefined || (draft.task !== null && draft.task.revision === undefined)) {
        void showAlert(m(msg("Trigger")), m(msg("This Bot changed. Reopen it and try again.")));
        return;
      }
      await saveStandaloneGuarded({
        bot: ownerBot,
        trigger: triggerToBuild,
        title: resolvedTitle,
        schedule: triggerInput.schedule,
      });
      return;
    }
    submissionPending.current = true;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.upsertScheduledTask,
      { environmentId, input: triggerInput },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      alertFailure(m(msg("Could not save task")), result);
      return;
    }
    finishSaveAndClose();
  };

  const save = async () => {
    const currentSession = readScheduledTaskEditorSession(sessionKey);
    const currentDraft = currentSession?.draft ?? draft;
    const currentEnvId = currentSession?.environmentId ?? environmentId;
    // A thread bound elsewhere during the edit is not the user's to drop.
    const savedThreadId = currentSession ? currentSession.base.threadId : (task?.threadId ?? null);
    if (
      !canOperate ||
      submissionPending.current ||
      saving ||
      environmentUnavailable ||
      botBlocked ||
      automaticBaseRefLoading
    )
      return;
    if (isBot) {
      if (
        !currentDraft.title.trim() ||
        !currentDraft.prompt.trim() ||
        currentDraft.projectId === null ||
        !currentDraft.modelSelection
      ) {
        void showAlert(m(msg("Bots")), m(incompleteBot));
        return;
      }
      if (!projects.some((project) => project.id === currentDraft.projectId)) {
        void showAlert(
          m(msg("Project unavailable")),
          m(msg("Choose a project in this environment.")),
        );
        return;
      }
      if (!botFeatures.cloud && currentDraft.cloudMode !== undefined && currentDraft.enabled) {
        void showAlert(
          m(msg("Cloud mode unavailable")),
          m(
            msg(
              "This environment is not configured for Cloud Bots. Switch to Local or pause this Bot to save.",
            ),
          ),
        );
        return;
      }
      const clampedRuntime =
        clampManagedRuntimeMode(config?.managedPolicy, currentDraft.runtimeMode) ??
        currentDraft.runtimeMode;
      const baseInput: ScheduledTaskUpsertInput = {
        title: currentDraft.title.trim(),
        prompt: currentDraft.prompt.trim(),
        enabled: currentDraft.enabled,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make(currentDraft.projectId),
        modelSelection: withImplicitFastModeSelection(
          currentDraft.modelSelection,
          config?.providers ?? [],
        ),
        threadId: null,
        ...(offersThreadModes ? { threadMode: currentDraft.threadMode } : {}),
        workspaceStrategy: { type: "root" },
        runtimeMode: clampedRuntime,
        interactionMode: currentDraft.bot?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
        creationSource: "mobile",
      };
      const stableBotId = currentDraft.bot?.id ?? currentDraft.botDraftId ?? randomUUID();
      const request = saveBot(currentDraft, baseInput, () => stableBotId, botFeatures);
      if (!request) {
        void showAlert(
          m(msg("Maximum run time (minutes)")),
          m(msg("Enter a positive whole number.")),
        );
        return;
      }
      const saveNowMs = currentTimeMs();
      const currentTriggers = currentDraft.botTriggers ?? [];
      const preparedTriggers: Array<{
        readonly draft: BotTriggerDraft;
        readonly title: string;
        readonly input: ScheduledTaskUpsertInput;
      }> = [];
      const savedTriggerMeta: Record<string, SavedBotTriggerMeta> = {};
      for (const trigger of currentTriggers) {
        if (!trigger.dirty) continue;
        const liveTrigger = tasksData?.tasks.find((entry) => entry.id === trigger.id);
        const triggerToBuild = normalizeFriendlyBotTrigger(trigger);
        const validationError = validateBotTriggerDraft(triggerToBuild, {
          offersOnce,
          webhookDenial,
          requiresSignature: clampedRuntime === "full-access",
          nowMs: saveNowMs,
          resolve: m,
        });
        if (validationError) {
          void showAlert(m(msg("Trigger")), validationError);
          return;
        }
        const resolvedTitle = resolveBotTriggerTitle(triggerToBuild, currentTriggers, {
          nowMs: saveNowMs,
          timeZone: tasksData?.timeZone,
          locale,
          resolve: m,
        });
        const signatureResolution = resolveBotTriggerWebhookSignatureConflict(
          triggerToBuild,
          liveTrigger,
        );
        if (signatureResolution.kind === "conflict") {
          void showAlert(
            m(msg("Trigger")),
            m(
              msg`Another device enabled webhook signature verification for "${{ title: resolvedTitle }}". Reopen it to review before saving.`,
            ),
          );
          return;
        }
        const triggerInput = buildBotTriggerUpsertInput({
          bot: request.bot,
          draft: triggerToBuild,
          title: resolvedTitle,
          creationSource: liveTrigger?.creationSource ?? "mobile",
          offersThreadModes,
          runtimeMode: clampedRuntime,
          liveTask: liveTrigger,
        });
        if (!triggerInput) {
          void showAlert(m(msg("Trigger")), m(incompleteTrigger));
          return;
        }
        savedTriggerMeta[trigger.id] = {
          savedRunAt:
            triggerInput.schedule.type === "once" ? triggerInput.schedule.runAt : undefined,
          savedSchedule: triggerInput.schedule,
          savedTitle: resolvedTitle,
          trigger: triggerToBuild,
        };
        preparedTriggers.push({
          draft: triggerToBuild,
          title: resolvedTitle,
          input: triggerInput,
        });
      }
      // A new Bot cannot overwrite anything, so only edits to an existing one need the guard.
      const editsExisting = currentDraft.bot !== null && currentDraft.botBaseline != null;
      if (editsExisting && (botAccess === "denied" || botAccess === "unknown")) {
        void showAlert(m(msg("Bots")), botWriteAccessText(botAccess, m));
        return;
      }
      const guarded =
        editsExisting && guardedTriggerHost
          ? guardedTriggerChanges({
              triggers: preparedTriggers.map((prepared) => ({
                trigger: prepared.draft,
                title: prepared.title,
                schedule: prepared.input.schedule,
              })),
              removed: currentDraft.removedBotTriggerIds ?? [],
              revisions: currentDraft.botTriggerRevisions ?? {},
            })
          : null;
      if (editsExisting && guardedTriggerHost && guarded === null) {
        void showAlert(
          m(msg("Bots")),
          m(msg("Some triggers changed elsewhere. Reopen this Bot and try again.")),
        );
        return;
      }
      if (guarded !== null) {
        submissionPending.current = true;
        setSaving(true);
        const finish = (closed: boolean) => {
          submissionPending.current = false;
          setSaving(false);
          if (closed) finishSaveAndClose();
        };
        const destinations = guardedDestinations(currentEnvId);
        const pendingChange = currentDraft.botPendingChange;
        if (pendingChange) {
          // Resend only what is still unanswered; a fully answered plan lets this save continue.
          const retried = await retryBotChange(pendingChange.planId, destinations);
          const settled = await settleGuardedTriggerRun(
            retried,
            destinations,
            pendingChange.submissions,
          );
          finish(false);
          if (settled) await save();
          return;
        }
        const saveBotFields = async (): Promise<boolean> => {
          if (!isBotFieldsDirty(currentDraft.botBaseline, request.bot)) return true;
          const saved = await runAtomCommand(appAtomRegistry, serverEnvironment.botCommand, {
            environmentId: currentEnvId,
            input: { type: "save", create: false, bot: request.bot },
          });
          if (saved._tag === "Failure") {
            void showAlert(
              m(msg("Bots")),
              isAtomCommandInterrupted(saved)
                ? m(msg("Save was interrupted."))
                : String(squashAtomCommandFailure(saved)),
            );
            return false;
          }
          updateDraft((prev) => ({
            ...prev,
            bot: request.bot,
            botBaseline: request.bot,
            botDraftId: request.bot.id,
          }));
          return true;
        };
        const saveTriggers = async (): Promise<boolean> => {
          if (guarded.changes.length === 0) return true;
          const outcome = await submitBotChange({
            request: {
              logicalBotId: request.bot.id,
              hosts: [
                {
                  kind: "triggers",
                  environmentId: currentEnvId,
                  botId: request.bot.id,
                  ...(request.bot.cloudMode === undefined
                    ? {}
                    : { cloudMode: request.bot.cloudMode }),
                  changes: guarded.changes,
                },
              ],
            },
            label: request.bot.name,
            destinations,
            newTriggerId: queuedTriggerIds(guarded.createIds, () =>
              ScheduledTaskId.make(randomUUID()),
            ),
          });
          await supersedeRefusedPlans(outcome);
          return settleGuardedTriggerRun(outcome, destinations, guarded.submissions);
        };
        // The host refuses full access while a webhook is unsigned, so sign it before raising.
        const steps = raisesBotToFullAccess(currentDraft.bot, request.bot)
          ? [saveTriggers, saveBotFields]
          : [saveBotFields, saveTriggers];
        for (const step of steps) {
          if (!(await step())) {
            finish(false);
            return;
          }
        }
        finish(true);
        return;
      }
      submissionPending.current = true;
      setSaving(true);
      const raisesToFullAccess = raisesBotToFullAccess(currentDraft.bot, request.bot);
      const outcome = await executeBotSave({
        botPersisted: currentDraft.bot !== null,
        botDirty: isBotFieldsDirty(currentDraft.botBaseline, request.bot),
        raisesToFullAccess,
        saveBot: async (create) => {
          const result = await runAtomCommand(appAtomRegistry, serverEnvironment.botCommand, {
            environmentId: currentEnvId,
            input: { type: "save", create, bot: request.bot },
          });
          if (result._tag === "Success") return { ok: true };
          return {
            ok: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("Save was interrupted."))
              : String(squashAtomCommandFailure(result)),
          };
        },
        triggers: preparedTriggers,
        removedTriggers: currentDraft.removedBotTriggerIds ?? [],
        upsertTrigger: async (triggerInput) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.upsertScheduledTask,
            { environmentId: currentEnvId, input: triggerInput },
            { reportFailure: false },
          );
          if (result._tag === "Success") return { ok: true };
          return {
            ok: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("Save was interrupted."))
              : String(squashAtomCommandFailure(result)),
          };
        },
        deleteTrigger: async (id) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.deleteScheduledTask,
            { environmentId: currentEnvId, input: { id } },
            { reportFailure: false },
          );
          if (result._tag === "Success") return { ok: true };
          return {
            ok: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("Save was interrupted."))
              : String(squashAtomCommandFailure(result)),
          };
        },
      });
      submissionPending.current = false;
      setSaving(false);
      if (outcome.botError !== null) {
        // Triggers sent ahead of the Bot are already saved, so a retry must not send them again.
        if (raisesToFullAccess)
          updateDraft((prev) =>
            applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta),
          );
        void showAlert(m(msg("Bots")), outcome.botError);
        return;
      }
      if (outcome.failures.length > 0) {
        updateDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
        void showAlert(m(msg("Partial save")), formatBotPartialSaveError(outcome, m));
        return;
      }
      finishSaveAndClose();
      return;
    }
    // Preserve signatures edited on other clients by sending the task's current value.
    const planned = scheduleFromDraft(
      currentDraft.schedule.mode === "webhook" && task?.schedule.type === "webhook"
        ? { ...currentDraft.schedule, signature: task.schedule.signature }
        : currentDraft.schedule,
      cannotInheritWebhookSettings(
        (currentSession?.key === sessionKey ? currentSession.base : currentDraft).schedule.mode,
        task?.schedule.type,
      ),
    );
    if (
      currentDraft.schedule.mode === "webhook" &&
      parseMaxDeliveryAge(currentDraft.schedule.maxDeliveryAgeMinutes) === undefined
    ) {
      void showAlert(
        m(msg("Invalid age limit")),
        m(
          msg`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
        ),
      );
      return;
    }
    if (currentDraft.schedule.mode === "once" && !offersOnce) {
      void showAlert(
        m(msg("Once is not available here")),
        m(
          msg`This environment runs an older ${{ product: "T3 Code" }}. Update it to schedule a one-time task, or pick another schedule.`,
        ),
      );
      return;
    }
    const parsedFilters = parseWebhookFilterDrafts(currentDraft.schedule.filters, m);
    if (currentDraft.schedule.mode === "webhook" && "error" in parsedFilters) {
      void showAlert(m(msg("Invalid filter")), parsedFilters.error);
      return;
    }
    if (currentDraft.schedule.mode === "webhook" && planned === null) {
      void showAlert(
        m(msg("Invalid webhook settings")),
        m(
          msg(
            "Each dedupe key must contain a valid request placeholder. The coalesce window must be whole seconds from 10 to 3600, or blank.",
          ),
        ),
      );
      return;
    }
    if (
      !currentDraft.title.trim() ||
      (!triggerBotId && !currentDraft.prompt.trim()) ||
      currentDraft.projectId === null ||
      !currentDraft.modelSelection ||
      !planned ||
      (currentDraft.workspace === "existing_worktree" && !currentDraft.checkoutPath.trim())
    ) {
      if (triggerBotId) void showAlert(m(msg("Trigger")), m(incompleteTrigger));
      else
        void showAlert(
          m(msg("Incomplete task")),
          m(
            msg("Add a name, prompt, project, model, valid schedule, and checkout path if needed."),
          ),
        );
      return;
    }
    if (!projects.some((project) => project.id === currentDraft.projectId)) {
      void showAlert(
        m(msg("Project unavailable")),
        m(msg("Choose a project in this environment.")),
      );
      return;
    }
    const input: ScheduledTaskUpsertInput = {
      ...(triggerBotId ? { botId: triggerBotId } : {}),
      ...(task === null ? {} : { id: task.id, requireExisting: true }),
      title: currentDraft.title.trim(),
      prompt: currentDraft.prompt.trim(),
      enabled: currentDraft.enabled,
      schedule: planned,
      projectId: ProjectId.make(currentDraft.projectId),
      modelSelection:
        owner?.modelSelection ??
        withImplicitFastModeSelection(currentDraft.modelSelection, config?.providers ?? []),
      threadId: currentDraft.threadId,
      ...(currentDraft.threadId === null && savedThreadId !== null ? { unbindThread: true } : {}),
      ...(offersThreadModes ? { threadMode: currentDraft.threadMode } : {}),
      // Only an edited mode is sent, so a stale form keeps a mode changed elsewhere.
      ...(currentDraft.sendMode === (task?.sendMode ?? "queue")
        ? {}
        : { sendMode: currentDraft.sendMode }),
      workspaceStrategy:
        currentDraft.workspace === "root"
          ? { type: "root" }
          : currentDraft.workspace === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: currentDraft.checkoutPath.trim() }
            : {
                type: "worktree",
                baseRef: worktreeBaseRef,
                startFromOrigin: currentDraft.startFromOrigin,
              },
      runtimeMode:
        clampManagedRuntimeMode(config?.managedPolicy, currentDraft.runtimeMode) ??
        currentDraft.runtimeMode,
      interactionMode: task?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
      ...(offersGateScripts ? { gateScript: currentDraft.gateScript.trim() || null } : {}),
      creationSource: task?.creationSource ?? "mobile",
    };
    submissionPending.current = true;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.upsertScheduledTask,
      { environmentId: currentEnvId, input },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      alertFailure(m(msg("Could not save task")), result);
      return;
    }
    finishSaveAndClose();
  };

  if (triggerBotId && !isBot && standaloneTriggerInitial !== null) {
    const liveTask = tasksData
      ? (tasksData.tasks.find((entry) => entry.id === draft.task?.id) ?? null)
      : draft.task;
    return (
      <SettingsPage>
        {canOperate ? null : (
          <Note>{m(msg("This connection can view scheduled tasks but can't change them."))}</Note>
        )}
        {botBlocked ? <Note tone="danger">{m(botHostWarning)}</Note> : null}
        {environmentUnavailable ? (
          <Note tone="danger">
            {m(msg("This environment is disconnected. Reconnect before saving."))}
          </Note>
        ) : null}
        <BotTriggerForm
          botName={owner?.name ?? draft.title}
          environmentLabel={environmentLabel}
          botEnabled={owner?.enabled ?? true}
          isCloudBot={readBotCloudMode(owner) !== undefined}
          isNew={draft.task === null}
          initialDraft={standaloneTriggerInitial}
          liveTask={liveTask}
          timeZone={tasksData?.timeZone}
          offersOnce={offersOnce}
          webhookDenial={webhookDenial}
          disabled={disabled || botBlocked}
          saving={saving}
          submitLabel={m(msg("Save trigger"))}
          renderWebhookDetails={({
            task: webhookTask,
            signatureConfigured,
            disabled: isDisabled,
          }) => (
            <WebhookScheduleDetails
              environmentId={environmentId}
              task={webhookTask}
              signatureConfigured={signatureConfigured}
              disabled={isDisabled}
            />
          )}
          onChangeDraft={(next) =>
            setStandaloneTriggerDirty(
              botTriggerDraftSignature(next) !== botTriggerDraftSignature(standaloneTriggerInitial),
            )
          }
          onApply={(updated) => void saveStandaloneTrigger(updated)}
          onCancel={() => navigation.goBack()}
        />
      </SettingsPage>
    );
  }

  if (isBot) {
    const projectLabel = selectedProject?.isScratch
      ? m(msg("No project"))
      : (selectedProject?.title ??
        (projects.length > 0 ? m(msg("Choose project")) : m(msg("No projects available"))));
    const runSettingsSummary = [modelLabel, m(runtimeModeLabel), projectLabel].join(" · ");
    const limitNumber = draft.limit?.trim() ? Number(draft.limit) : null;
    const invalidLimit =
      limitNumber !== null && (!Number.isSafeInteger(limitNumber) || limitNumber < 1);
    const missingRequired =
      !draft.title.trim() ||
      !draft.prompt.trim() ||
      draft.projectId === null ||
      !draft.modelSelection;
    const invalidTriggersCount = countInvalidBotTriggers(botTriggers, {
      nowMs,
      timeZone: tasksData?.timeZone,
      offersOnce,
      webhookDenial,
    });
    const recap = botRecapText(
      {
        botBlocked,
        environmentUnavailable,
        missingRequired,
        invalidLimit,
        cloudBlocked,
        invalidTriggersCount,
        enabled: draft.enabled,
        triggerCount: botTriggers.length,
        hasPartialFailure: Boolean(draft.botSaveFailure),
      },
      m,
    );
    const showSkillsSection = botFeatures.skills || botSkills.length > 0;
    const showCloudSection = botFeatures.cloud || draft.cloudMode !== undefined;
    const cloudModeKey = draft.cloudMode ?? "local";
    const cloudOptions: ReadonlyArray<{ readonly id: string; readonly title: string }> = [
      { id: "local", title: m(botCloudModeLabels.local) },
      ...(botFeatures.cloud || draft.cloudMode === "pinned"
        ? [{ id: "pinned", title: m(botCloudModeLabels.pinned) }]
        : []),
      ...(botFeatures.cloud || draft.cloudMode === "any"
        ? [{ id: "any", title: m(botCloudModeLabels.any) }]
        : []),
    ];

    return (
      <SettingsPage>
        {canOperate ? null : (
          <Note>{m(msg("This connection can view scheduled tasks but can't change them."))}</Note>
        )}
        {botBlocked ? <Note tone="danger">{m(botHostWarning)}</Note> : null}
        {environmentUnavailable ? (
          <Note tone="danger">
            {m(msg("This environment is disconnected. Reconnect before saving."))}
          </Note>
        ) : null}
        {cloudBlocked ? (
          <Note tone="danger">
            {m(
              msg(
                "Cloud Bots are not configured on this host. Switch to Local or pause this Bot to save.",
              ),
            )}
          </Note>
        ) : null}
        {draft.botSaveFailure ? <Note tone="danger">{draft.botSaveFailure}</Note> : null}

        <GroupedSection>
          <ValueRow
            label={m(msg("Runs on"))}
            value={environmentLabel}
            chevron="down"
            disabled={!!draft.bot || saving || targets.length <= 1}
            menu={
              draft.bot || targets.length <= 1 ? undefined : (
                <MenuOverlay
                  items={targets.map((target) => ({
                    id: target.environmentId,
                    title: target.label,
                    group: "env",
                    on: target.environmentId === environmentId,
                  }))}
                  onSelect={(id) => {
                    const target = targets.find((entry) => entry.environmentId === id);
                    if (target) switchEnvironment(target.environmentId);
                  }}
                />
              )
            }
          />
          <View
            key="bot-enabled"
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 52,
              paddingLeft: 18,
              paddingRight: 18,
            }}
          >
            <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
              {draft.enabled
                ? m(msg({ context: "switch label, whether the Bot runs" })`Enabled`)
                : m(msg({ context: "switch label, Bot is paused" })`Paused`)}
            </Text>
            <Switch
              value={draft.enabled}
              disabled={disabled}
              onChange={(enabled) => updateDraft((current) => ({ ...current, enabled }))}
            />
          </View>
        </GroupedSection>

        <GroupedSection key={draft.bot?.id ?? draft.botDraftId ?? "new-bot"} title={m(msg("Bots"))}>
          <FormField
            label={m(msg("Name"))}
            placeholder={m(msg("Give your Bot a name"))}
            defaultValue={draft.title}
            disabled={disabled}
            onChange={(title) => updateDraft((current) => ({ ...current, title }))}
          />
          <FormField
            label={m(msg("Avatar description"))}
            defaultValue={draft.avatarDescription ?? ""}
            placeholder={m(msg("Clockwork heron, fox, bear or robot"))}
            disabled={disabled}
            onChange={(avatarDescription) =>
              updateDraft((current) => ({
                ...current,
                avatarDescription: avatarDescription.slice(0, 512),
              }))
            }
          />
          <FormField
            key={`prompt:${promptRevision}`}
            label={m(msg("Standing instructions"))}
            placeholder={m(msg("What should this Bot do every time it wakes up?"))}
            defaultValue={draft.prompt}
            disabled={disabled}
            multiline
            onChange={(prompt) => updateDraft((current) => ({ ...current, prompt }))}
          />
        </GroupedSection>

        <GroupedSection
          title={
            botTriggers.length > 0
              ? m(msg`Triggers (${{ count: botTriggers.length }})`)
              : m(msg("Triggers"))
          }
          footer={
            botTriggers.length > 0
              ? m(msg("Each trigger runs the Bot independently. You can also run it on demand."))
              : m(msg("On demand only. Add a trigger to run this Bot automatically."))
          }
        >
          {botTriggers.map((rawTrigger) => {
            const trigger = normalizeFriendlyBotTrigger(rawTrigger);
            const liveTriggerTask = tasksData?.tasks.find((entry) => entry.id === trigger.id);
            const forecast = computeBotTriggerForecast(trigger, {
              nowMs,
              timeZone: tasksData?.timeZone,
              locale,
              offersOnce: offersOnce || trigger.persisted,
              webhookDenial,
              persistedNextRunAt: liveTriggerTask?.nextRunAt,
              resolve: m,
            });
            const resolvedTitle = resolveBotTriggerTitle(trigger, botTriggers, {
              nowMs,
              timeZone: tasksData?.timeZone,
              locale,
              resolve: m,
            });
            const detail = formatBotTriggerDetail({
              trigger,
              forecast,
              botEnabled: draft.enabled,
              nowMs,
              locale,
              timeZone: tasksData?.timeZone,
              resolve: m,
            });
            const triggerError = draft.botTriggerErrors?.[trigger.id];
            return (
              <Pressable
                key={trigger.id}
                onPress={() => {
                  if (disabled) return;
                  navigation.push("ScheduledTaskTrigger", {
                    sessionKey,
                    triggerId: trigger.id,
                    botName: draft.title,
                    environmentLabel,
                  });
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 58,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <Icon name={triggerModeIcon(trigger.mode)} size={18} color={theme.primary} />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text
                    fontSize={16}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                  >
                    {resolvedTitle}
                  </Text>
                  <Text
                    fontSize={13}
                    color={forecast.error ? theme.danger : theme.secondary}
                    numberOfLines={2}
                  >
                    {detail}
                  </Text>
                  {trigger.assignment.trim() ? (
                    <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
                      {trigger.assignment.trim()}
                    </Text>
                  ) : null}
                  {triggerError ? (
                    <Text fontSize={12} color={theme.danger} numberOfLines={2}>
                      {triggerError}
                    </Text>
                  ) : null}
                </View>
                <Text fontSize={14} color={theme.primary}>
                  {m(msg("Edit"))}
                </Text>
              </Pressable>
            );
          })}
          <ActionRow
            key="add-trigger"
            icon="plus"
            title={m(msg("Add trigger"))}
            disabled={disabled}
            onPress={() =>
              navigation.push("ScheduledTaskTrigger", {
                sessionKey,
                triggerId: null,
                botName: draft.title,
                environmentLabel,
              })
            }
          />
        </GroupedSection>

        {showSkillsSection ? (
          <GroupedSection
            title={m(msg("Skills (optional)"))}
            footer={m(
              msg("Requested explicitly when this Bot wakes up. Does not change permissions."),
            )}
          >
            {discoveredSkills.length > 0 ? (
              <ValueRow
                key="available-skills"
                label={m(msg("Available skills"))}
                value={
                  botSkills.length > 0
                    ? m(msg`${{ count: botSkills.length }} selected`)
                    : m(msg("None"))
                }
                chevron="down"
                disabled={disabled || !botFeatures.skills}
                menu={
                  <MenuOverlay
                    items={discoveredSkills.map((skill) => ({
                      id: skill.name,
                      title: skill.name,
                      group: "skills",
                      on: botSkills.some(
                        (selected) => selected.toLowerCase() === skill.name.toLowerCase(),
                      ),
                    }))}
                    onSelect={(skillName) =>
                      updateDraft((current) => ({
                        ...current,
                        skills: toggleBotSkill(current.skills, skillName),
                      }))
                    }
                  />
                }
              />
            ) : null}
            {botSkills.map((skillName) => (
              <View
                key={`skill:${skillName}`}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 46,
                  paddingLeft: 18,
                  paddingRight: 18,
                }}
              >
                <Text fontSize={16} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
                  {skillName}
                </Text>
                {botFeatures.skills ? (
                  <Pressable
                    onPress={() => {
                      if (!disabled) {
                        updateDraft((current) => ({
                          ...current,
                          skills: toggleBotSkill(current.skills, skillName),
                        }));
                      }
                    }}
                  >
                    <Icon name="xmark" size={14} color={theme.secondary} />
                  </Pressable>
                ) : null}
              </View>
            ))}
            {botFeatures.skills ? (
              <View
                key="custom-skill"
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingLeft: 18,
                  paddingRight: 14,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <View layout={{ flex: 1 }}>
                  <TextInput
                    key={`custom-skill-input:${skillInputRevision}`}
                    defaultValue={customSkillInput}
                    placeholder={m(msg("Add skill by name"))}
                    onTextChanged={(change) => setCustomSkillInput(change.text)}
                    onBeforeTextChange={(edit) => (disabled ? edit.text : edit.proposedText)}
                    layout={{ minHeight: 32 }}
                  />
                </View>
                <Button
                  label={m(msg("Add"))}
                  compact
                  disabled={disabled || !customSkillInput.trim()}
                  onPress={() => {
                    const trimmed = customSkillInput.trim();
                    if (!trimmed) return;
                    updateDraft((current) => ({
                      ...current,
                      skills: addBotSkill(current.skills, trimmed),
                    }));
                    setCustomSkillInput("");
                    setSkillInputRevision((rev) => rev + 1);
                  }}
                />
              </View>
            ) : null}
          </GroupedSection>
        ) : null}

        {showCloudSection ? (
          <GroupedSection
            title={m(msg("Cloud scheduling"))}
            footer={
              !botFeatures.cloud
                ? m(msg("Cloud Bots are not configured on this host."))
                : draft.cloudMode === "pinned"
                  ? m(
                      msg(
                        "Cloud queues scheduled runs and webhooks for this host. Cloud webhooks require the sender to be connected to Tailscale.",
                      ),
                    )
                  : draft.cloudMode === "any"
                    ? m(
                        msg(
                          "Cloud queues runs for any eligible online host. Another host needs a matching copy of this Bot. Ask Ultra to set one up. Cloud webhooks require the sender to be connected to Tailscale.",
                        ),
                      )
                    : m(msg("Runs locally on this host only."))
            }
          >
            <ValueRow
              label={m(msg("Run mode"))}
              value={m(botCloudModeLabels[cloudModeKey])}
              chevron="down"
              disabled={disabled}
              menu={
                <MenuOverlay
                  items={cloudOptions.map((option) => ({
                    id: option.id,
                    title: option.title,
                    group: "cloud-mode",
                    on: cloudModeKey === option.id,
                  }))}
                  onSelect={(id) =>
                    updateDraft((current) => ({
                      ...current,
                      cloudMode: id === "local" ? undefined : (id as BotCloudMode),
                    }))
                  }
                />
              }
            />
          </GroupedSection>
        ) : null}

        <GroupedSection>
          <Pressable
            key="run-settings-toggle"
            onPress={() => setRunSettingsOpen((open) => !open)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 56,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            <Icon name="slider.horizontal.3" size={18} color={theme.secondary} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={17} color={theme.foreground}>
                {m(msg("Run settings"))}
              </Text>
              <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
                {runSettingsSummary}
              </Text>
            </View>
            <Icon
              name={runSettingsOpen ? "chevron.up" : "chevron.down"}
              size={14}
              color={theme.tertiary}
            />
          </Pressable>
          {runSettingsOpen ? (
            <>
              <ValueRow
                key="project"
                label={m(msg("Project"))}
                value={projectLabel}
                chevron="down"
                disabled={disabled || (!offerScratch && projects.length === 0)}
                menu={
                  !offerScratch && projects.length === 0 ? undefined : (
                    <MenuOverlay
                      items={[
                        ...(offerScratch
                          ? [
                              {
                                id: "__scratch__",
                                title: m(msg("No project")),
                                group: "project",
                                on: false,
                              },
                            ]
                          : []),
                        ...projects.map((project) => ({
                          id: project.id,
                          title: project.isScratch ? m(msg("No project")) : project.title,
                          group: "project",
                          on: project.id === draft.projectId,
                        })),
                      ]}
                      onSelect={(id) => {
                        if (id === "__scratch__") {
                          void chooseScratch();
                          return;
                        }
                        const project = projects.find((item) => item.id === id);
                        if (!project) return;
                        updateDraft((current) => {
                          const keepsExplicitModel =
                            current.modelSelectionIsExplicit &&
                            (current.modelSelection === null ||
                              !config?.settings ||
                              resolveProjectProviderInstanceEnabled(
                                config.settings,
                                project.id,
                                current.modelSelection.instanceId,
                              ));
                          return {
                            ...changeDraftProject(current, project.id),
                            modelSelection: keepsExplicitModel
                              ? current.modelSelection
                              : scheduledTaskDefaultModel(config, project),
                            modelSelectionIsExplicit: keepsExplicitModel,
                          };
                        });
                      }}
                    />
                  )
                }
              />
              <ValueRow
                key="model"
                label={m(msg("Model"))}
                value={modelLabel}
                chevron="right"
                disabled={disabled}
                onPress={() =>
                  openModelPickerForDraft({
                    environmentId,
                    projectId: draft.projectId,
                    selection: draft.modelSelection,
                    runtimeMode: effectiveRuntimeMode,
                    onSelectModel: (modelSelection) =>
                      updateDraft((current) => ({
                        ...current,
                        modelSelection,
                        modelSelectionIsExplicit: true,
                      })),
                    onUpdateRuntimeMode: (runtimeMode) =>
                      updateDraft((current) => ({ ...current, runtimeMode })),
                  })
                }
              />
              <ValueRow
                key="permissions"
                label={m(msg("Approval mode"))}
                value={m(runtimeModeLabel)}
                chevron="down"
                disabled={disabled || allowedRuntimeModes.length <= 1}
                menu={
                  <MenuOverlay
                    items={allowedRuntimeModes.map((choice) => ({
                      id: choice.mode,
                      title: m(choice.label),
                      group: "runtime",
                      on: choice.mode === effectiveRuntimeMode,
                    }))}
                    onSelect={(id) => {
                      const match = allowedRuntimeModes.find((choice) => choice.mode === id);
                      if (match)
                        updateDraft((current) => ({ ...current, runtimeMode: match.mode }));
                    }}
                  />
                }
              />
              {offersThreadModes || draft.threadMode !== "new_thread" ? (
                <ValueRow
                  key="thread-mode"
                  label={m(msg("Conversation"))}
                  value={m(THREAD_MODE_LABELS[draft.threadMode])}
                  chevron="down"
                  disabled={disabled || !offersThreadModes}
                  menu={
                    offersThreadModes ? (
                      <MenuOverlay
                        items={(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                          (mode) => ({
                            id: mode,
                            title: m(THREAD_MODE_LABELS[mode]),
                            group: "thread-mode",
                            on: draft.threadMode === mode,
                          }),
                        )}
                        onSelect={(id) => {
                          if (id === "new_thread" || id === "continue" || id === "fresh_session") {
                            updateDraft((current) => {
                              const currentAutoSettle =
                                current.autoSettle ?? current.threadMode === "new_thread";
                              const matchesDefault =
                                currentAutoSettle === (current.threadMode === "new_thread");
                              return {
                                ...current,
                                threadMode: id,
                                ...(matchesDefault ? { autoSettle: id === "new_thread" } : {}),
                              };
                            });
                          }
                        }}
                      />
                    ) : undefined
                  }
                />
              ) : null}
              <View
                key="auto-settle"
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 52,
                  paddingLeft: 18,
                  paddingRight: 18,
                }}
              >
                <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
                  {m(msg("Auto-settle after run"))}
                </Text>
                <Switch
                  value={draft.autoSettle ?? draft.threadMode === "new_thread"}
                  disabled={disabled}
                  onChange={(autoSettle) => updateDraft((current) => ({ ...current, autoSettle }))}
                />
              </View>
              <FormField
                key="limit"
                label={m(msg("Maximum run time (minutes)"))}
                placeholder={m(msg("No limit"))}
                defaultValue={draft.limit ?? ""}
                disabled={saving}
                onChange={(limit) => updateDraft((current) => ({ ...current, limit }))}
              />
              <View key="scheduling">
                <ValueRow
                  label={m(msg("Scheduling permission"))}
                  value={m(schedulingLabels[draft.scheduling ?? "disabled"])}
                  chevron="down"
                  disabled={disabled}
                  menu={
                    <MenuOverlay
                      items={Object.entries(schedulingLabels).map(([id, label]) => ({
                        group: "scheduling",
                        on: id === (draft.scheduling ?? "disabled"),
                        id,
                        title: m(label),
                      }))}
                      onSelect={(id) =>
                        updateDraft((current) => ({
                          ...current,
                          scheduling: id as UltraBot["scheduling"],
                        }))
                      }
                    />
                  }
                />
                <Caption>
                  {m(
                    msg(
                      "These permissions control what the Bot can schedule. You can always set its triggers here.",
                    ),
                  )}
                </Caption>
              </View>
              <View key="mcp-tool">
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    minHeight: 52,
                    paddingLeft: 18,
                    paddingRight: 18,
                  }}
                >
                  <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
                    {m(msg("Expose as MCP tool"))}
                  </Text>
                  <Switch
                    value={draft.mcpToolEnabled === true}
                    disabled={disabled}
                    onChange={(mcpToolEnabled) =>
                      updateDraft((current) => ({ ...current, mcpToolEnabled }))
                    }
                  />
                </View>
                <Caption>
                  {m(
                    msg(
                      "Agents in your threads can start this Bot as a tool. Its answer comes back to the thread that asked.",
                    ),
                  )}
                </Caption>
              </View>
              {draft.mcpToolEnabled === true ? (
                <FormField
                  key="mcp-tool-name"
                  label={m(msg("Tool name"))}
                  placeholder={normalizeBotMcpToolName(draft.title)}
                  defaultValue={draft.mcpToolName ?? ""}
                  disabled={saving}
                  onChange={(mcpToolName) =>
                    updateDraft((current) => ({ ...current, mcpToolName }))
                  }
                />
              ) : null}
              {draft.mcpToolEnabled === true ? (
                <View key="mcp-tool-description">
                  <FormField
                    label={m(msg("Tool description"))}
                    placeholder={m(msg("What the Bot does, for the agent choosing a tool"))}
                    defaultValue={draft.mcpToolDescription ?? ""}
                    disabled={saving}
                    onChange={(mcpToolDescription) =>
                      updateDraft((current) => ({ ...current, mcpToolDescription }))
                    }
                  />
                  {draft.threadMode === "continue" ? (
                    <Caption>
                      {m(
                        msg(
                          "This Bot keeps one conversation, so calls from several agents share it and run one after another.",
                        ),
                      )}
                    </Caption>
                  ) : null}
                </View>
              ) : null}
            </>
          ) : null}
        </GroupedSection>

        <Note>{recap}</Note>

        <GroupedSection>
          <ActionRow
            key="save-bot"
            icon="checkmark.circle"
            title={m(msg("Save Bot"))}
            busyTitle={m(msg("Saving…"))}
            busy={saving}
            disabled={disabled || botBlocked || cloudBlocked || invalidTriggersCount > 0}
            onPress={() => void save()}
          />
          <ActionRow
            key="cancel-bot"
            icon="xmark"
            title={m(msg("Cancel"))}
            disabled={saving}
            onPress={() => navigation.goBack()}
          />
        </GroupedSection>
      </SettingsPage>
    );
  }

  const scheduleOptions = [
    { value: "fixed_time" as const, label: m(msg("At a time")) },
    // Older servers reject one-time schedules on save.
    ...(offersOnce || draft.schedule.mode === "once"
      ? [
          {
            value: "once" as const,
            label: m(msg({ context: "one-time schedule option" })`Once`),
          },
        ]
      : []),
    { value: "interval" as const, label: m(msg("Interval")) },
    ...(webhookDenial === undefined || draft.schedule.mode === "webhook"
      ? [{ value: "webhook" as const, label: m(msg("On webhook")) }]
      : []),
  ];
  const runAt = new Date(draft.schedule.runAt);
  const intervalValid = parseIntervalMinutes(draft.schedule.intervalMinutes) >= 1;
  const destinationFooter =
    draft.threadMode === "new_thread"
      ? m(msg("Each run starts a new thread."))
      : draft.threadMode === "continue"
        ? draft.threadId === null
          ? m(
              msg(
                "Runs continue one conversation. The first run starts the thread. Deleting it also deletes this task.",
              ),
            )
          : m(msg("Runs continue one conversation. Deleting it also deletes this task."))
        : draft.threadId === null
          ? m(
              msg(
                "Runs share one thread, each in a fresh session without earlier runs' context. The first run starts the thread. Deleting it also deletes this task.",
              ),
            )
          : m(
              msg(
                "Runs share one thread, each in a fresh session without earlier runs' context. Deleting it also deletes this task.",
              ),
            );

  return (
    <SettingsPage lazy>
      {canOperate ? null : (
        <Note>{m(msg("This connection can view scheduled tasks but can't change them."))}</Note>
      )}
      {botBlocked ? <Note tone="danger">{m(botHostWarning)}</Note> : null}
      {environmentUnavailable ? (
        <Note tone="danger">
          {m(msg("This environment is disconnected. Reconnect before saving."))}
        </Note>
      ) : null}
      {isBot || triggerBotId || canMoveDraft || task !== null ? (
        <GroupedSection>
          <ValueRow
            label={m(msg("Runs on"))}
            value={environmentLabel}
            chevron="down"
            disabled={!!draft.bot || !!triggerBotId || task !== null || saving || !canMoveDraft}
            menu={
              draft.bot || triggerBotId || task !== null || !canMoveDraft ? undefined : (
                <MenuOverlay
                  items={targets.map((target) => ({
                    id: target.environmentId,
                    title: target.label,
                    group: "env",
                    on: target.environmentId === environmentId,
                  }))}
                  onSelect={(id) => {
                    const target = targets.find((entry) => entry.environmentId === id);
                    if (target) switchEnvironment(target.environmentId);
                  }}
                />
              )
            }
          />
        </GroupedSection>
      ) : null}
      <GroupedSection
        key={draft.task?.id ?? "new-task"}
        title={m(msg({ context: "section heading for a scheduled task" })`Task`)}
      >
        <FormField
          key={`title:${base.title}`}
          label={m(msg("Name"))}
          placeholder={
            isBot
              ? m(msg("New Bot"))
              : triggerBotId
                ? m(msg("Trigger"))
                : m(msg("Check for issues"))
          }
          defaultValue={draft.title}
          disabled={disabled}
          onChange={(title) => updateDraft((current) => ({ ...current, title }))}
        />
        <FormField
          key={`prompt:${promptRevision}:${base.prompt}`}
          label={
            isBot
              ? m(msg("Standing instructions"))
              : triggerBotId
                ? m(msg("Optional assignment and context"))
                : m(msg("Prompt"))
          }
          placeholder={m(msg("What should the agent do each time?"))}
          defaultValue={draft.prompt}
          disabled={disabled}
          multiline
          onChange={(prompt) => updateDraft((current) => ({ ...current, prompt }))}
        />
      </GroupedSection>
      {isBot ? (
        <GroupedSection>
          <FormField
            label={m(msg("Maximum run time (minutes)"))}
            placeholder={m(msg("No limit"))}
            defaultValue={draft.limit ?? ""}
            disabled={saving}
            onChange={(limit) => updateDraft((current) => ({ ...current, limit }))}
          />
          <ValueRow
            label={m(msg("Scheduling permission"))}
            value={m(schedulingLabels[draft.scheduling ?? "disabled"])}
            chevron="down"
            disabled={disabled}
            menu={
              <MenuOverlay
                items={Object.entries(schedulingLabels).map(([id, label]) => ({
                  group: "scheduling",
                  on: id === (draft.scheduling ?? "disabled"),
                  id,
                  title: m(label),
                }))}
                onSelect={(id) =>
                  updateDraft((current) => ({
                    ...current,
                    scheduling: id as UltraBot["scheduling"],
                  }))
                }
              />
            }
          />
        </GroupedSection>
      ) : null}

      {!triggerBotId ? (
        <>
          <GroupedSection
            title={m(msg({ context: "section heading: project and model" })`Context`)}
          >
            <ValueRow
              label={m(msg("Project"))}
              value={
                selectedProject?.isScratch
                  ? m(msg("No project"))
                  : (selectedProject?.title ??
                    (projects.length > 0
                      ? m(msg("Choose project"))
                      : m(msg("No projects available"))))
              }
              chevron="down"
              disabled={disabled || (!offerScratch && projects.length === 0)}
              menu={
                !offerScratch && projects.length === 0 ? undefined : (
                  <MenuOverlay
                    items={[
                      ...(offerScratch
                        ? [
                            {
                              id: "__scratch__",
                              title: m(msg("No project")),
                              group: "project",
                              on: false,
                            },
                          ]
                        : []),
                      ...projects.map((project) => ({
                        id: project.id,
                        title: project.isScratch ? m(msg("No project")) : project.title,
                        group: "project",
                        on: project.id === draft.projectId,
                      })),
                    ]}
                    onSelect={(id) => {
                      if (id === "__scratch__") {
                        void chooseScratch();
                        return;
                      }
                      const project = projects.find((item) => item.id === id);
                      if (!project) return;
                      updateDraft((current) => {
                        const selectedProvider = config?.providers.find(
                          (provider) => provider.instanceId === current.modelSelection?.instanceId,
                        );
                        const keepsExplicitModel =
                          current.modelSelectionIsExplicit &&
                          (current.modelSelection === null ||
                            !config?.settings ||
                            (selectedProvider
                              ? resolveReportedProviderEnabled(
                                  config.settings,
                                  project.id,
                                  selectedProvider,
                                )
                              : resolveProjectProviderInstanceEnabled(
                                  config.settings,
                                  project.id,
                                  current.modelSelection.instanceId,
                                )));
                        return {
                          ...changeDraftProject(current, project.id),
                          modelSelection: keepsExplicitModel
                            ? current.modelSelection
                            : scheduledTaskDefaultModel(config, project),
                          modelSelectionIsExplicit: keepsExplicitModel,
                        };
                      });
                      setCheckoutPathRevision((revision) => revision + 1);
                    }}
                  />
                )
              }
            />
            <ValueRow
              label={m(msg("Model"))}
              value={modelLabel}
              chevron="right"
              // The saved selection only seeds new threads; bound runs use the thread's own model.
              disabled={disabled || draft.threadId !== null}
              onPress={() =>
                openModelPickerForDraft({
                  environmentId,
                  projectId: draft.projectId,
                  selection: draft.modelSelection,
                  runtimeMode: effectiveRuntimeMode,
                  onSelectModel: (modelSelection) =>
                    updateDraft((current) => ({
                      ...current,
                      modelSelection,
                      modelSelectionIsExplicit: true,
                    })),
                  onUpdateRuntimeMode: (runtimeMode) =>
                    updateDraft((current) => ({ ...current, runtimeMode })),
                })
              }
            />
            <ValueRow
              label={m(msg("Permissions"))}
              value={m(runtimeModeLabel)}
              chevron="down"
              disabled={disabled || allowedRuntimeModes.length <= 1}
              menu={
                <MenuOverlay
                  items={allowedRuntimeModes.map((choice) => ({
                    id: choice.mode,
                    title: m(choice.label),
                    group: "runtime",
                    on: choice.mode === effectiveRuntimeMode,
                  }))}
                  onSelect={(id) => {
                    const match = allowedRuntimeModes.find((choice) => choice.mode === id);
                    if (match) updateDraft((current) => ({ ...current, runtimeMode: match.mode }));
                  }}
                />
              }
            />
          </GroupedSection>
          {isBot || offersThreadModes || draft.threadMode !== "new_thread" ? (
            <GroupedSection
              title={m(msg("Destination"))}
              footer={
                isBot ? m(msg("Standing instructions apply to every run.")) : destinationFooter
              }
            >
              {offersThreadModes ? (
                <ValueRow
                  key="thread-mode"
                  label={m(msg("Runs go to"))}
                  value={m(THREAD_MODE_LABELS[draft.threadMode])}
                  chevron="down"
                  disabled={disabled}
                  menu={
                    <MenuOverlay
                      items={(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                        (mode) => ({
                          id: mode,
                          title: m(THREAD_MODE_LABELS[mode]),
                          group: "thread-mode",
                          on: draft.threadMode === mode,
                        }),
                      )}
                      onSelect={(id) => {
                        if (id === "new_thread") {
                          updateDraft((current) => ({
                            ...unbindDraftFromThread(current),
                            threadMode: id,
                          }));
                        } else if (id === "continue" || id === "fresh_session") {
                          updateDraft((current) => ({ ...current, threadMode: id }));
                        }
                      }}
                    />
                  }
                />
              ) : null}
              {!isBot &&
              draft.threadMode === "continue" &&
              config?.environment.capabilities.scheduledTaskSendMode === true ? (
                <ValueRow
                  key="send-mode"
                  label={deliveryLabel}
                  value={deliveryMode}
                  chevron="down"
                  disabled={disabled}
                  menu={
                    <MenuOverlay
                      accessibilityTitle={`${deliveryLabel}, ${deliveryMode}`}
                      items={SCHEDULED_TASK_SEND_MODES.map((mode) => ({
                        id: mode,
                        title: m(SCHEDULED_TASK_SEND_MODE_COPY[mode].label),
                        group: "send-mode",
                        on: draft.sendMode === mode,
                      }))}
                      onSelect={(id) => {
                        const mode = SCHEDULED_TASK_SEND_MODES.find(
                          (candidate) => candidate === id,
                        );
                        if (mode) updateDraft((current) => ({ ...current, sendMode: mode }));
                      }}
                    />
                  }
                />
              ) : null}
              {!isBot && draft.threadMode !== "new_thread" ? (
                <ValueRow
                  key="thread"
                  label={m(msg("Thread"))}
                  value={destinationLabel}
                  chevron="right"
                  // Without thread modes there is no way back to a new thread each run, so stay read-only.
                  disabled={disabled || !offersThreadModes || draft.projectId === null}
                  onPress={() => navigation.push("ScheduledTaskThread")}
                />
              ) : null}
            </GroupedSection>
          ) : null}
        </>
      ) : null}
      {!isBot ? (
        <>
          {!triggerBotId ? (
            <GroupedSection title={m(msg("Workspace"))}>
              <ValueRow
                label={m(msg("Run in"))}
                value={
                  draft.workspace === "worktree"
                    ? m(msg("New worktree"))
                    : draft.workspace === "root"
                      ? m(msg("Project checkout"))
                      : m(msg("Specific checkout"))
                }
                chevron="down"
                disabled={disabled}
                menu={
                  <MenuOverlay
                    items={[
                      {
                        id: "worktree",
                        title: m(msg("New worktree")),
                        group: "workspace",
                        on: draft.workspace === "worktree",
                      },
                      {
                        id: "root",
                        title: m(msg("Project checkout")),
                        group: "workspace",
                        on: draft.workspace === "root",
                      },
                      {
                        id: "existing_worktree",
                        title: m(msg("Specific checkout")),
                        group: "workspace",
                        on: draft.workspace === "existing_worktree",
                      },
                    ]}
                    onSelect={(id) => {
                      if (id === "worktree" || id === "root" || id === "existing_worktree") {
                        updateDraft((current) => ({ ...current, workspace: id }));
                      }
                    }}
                  />
                }
              />
              {draft.workspace === "worktree" ? (
                <ValueRow
                  key="base-branch"
                  label={m(msg("Base branch"))}
                  value={resolveWorktreeBranchLabel(
                    {
                      branchName: automaticBaseRefLoading ? null : worktreeBaseRef,
                      startFromOrigin: draft.startFromOrigin,
                    },
                    m,
                  )}
                  chevron="right"
                  disabled={disabled || draft.projectId === null}
                  onPress={() => navigation.push("ScheduledTaskBranch")}
                />
              ) : null}
              {draft.workspace === "existing_worktree" ? (
                <FormField
                  key={`checkout:${checkoutPathRevision}:${base.checkoutPath}`}
                  label={m(msg("Checkout path"))}
                  placeholder="/path/to/worktree"
                  defaultValue={draft.checkoutPath}
                  disabled={disabled}
                  onChange={(checkoutPath) =>
                    updateDraft((current) => ({
                      ...current,
                      checkoutPath: resolvePastedPath(current.checkoutPath, checkoutPath),
                    }))
                  }
                />
              ) : null}
            </GroupedSection>
          ) : null}
          <GroupedSection
            title={m(msg({ context: "noun, section heading" })`Schedule`)}
            {...(draft.schedule.mode === "fixed_time"
              ? {
                  footer: m(
                    msg(
                      "Time uses the environment's time zone, which may differ from your phone's.",
                    ),
                  ),
                }
              : {})}
          >
            <View
              key="mode"
              layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12 }}
            >
              <SegmentedControl
                compact
                options={scheduleOptions}
                selected={draft.schedule.mode}
                onSelect={(mode) => {
                  if (disabled) return;
                  if (!triggerBotId && mode === "webhook" && !draft.prompt.trim()) {
                    updateDraft((current) => ({ ...current, prompt: DEFAULT_WEBHOOK_PROMPT }));
                    setPromptRevision((revision) => revision + 1);
                  }
                  updateDraft((current) => ({
                    ...current,
                    schedule: {
                      ...current.schedule,
                      mode,
                      runAt:
                        mode === "once" && !current.schedule.runAt
                          ? nextLocalHour(Date.now()).toISOString()
                          : current.schedule.runAt,
                    },
                  }));
                }}
              />
            </View>
            {draft.schedule.mode === "fixed_time" ? (
              <>
                <FormField
                  key={`time:${base.schedule.timeOfDay}`}
                  label={m(msg({ context: "time of day" })`Time`)}
                  placeholder="09:00"
                  defaultValue={draft.schedule.timeOfDay}
                  disabled={disabled}
                  onChange={(timeOfDay) => updateSchedule({ timeOfDay: timeOfDay.trim() })}
                />
                <View
                  key="days"
                  layout={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    paddingLeft: 14,
                    paddingRight: 14,
                    paddingTop: 8,
                    paddingBottom: 12,
                  }}
                >
                  {DAYS.map((day) => {
                    const on = draft.schedule.weekdays.includes(day);
                    return (
                      <Pressable
                        key={day}
                        onPress={() => {
                          if (disabled) return;
                          updateDraft((current) => ({
                            ...current,
                            schedule: {
                              ...current.schedule,
                              weekdays: toggleWeekday(current.schedule.weekdays, day),
                            },
                          }));
                        }}
                        layout={{
                          width: 40,
                          height: 32,
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                        style={{ background: on ? theme.primary : theme.screen, cornerRadius: 16 }}
                      >
                        <Text fontSize={13} color={on ? theme.primaryForeground : theme.secondary}>
                          {weekdayShortLabel(day, locale)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : draft.schedule.mode === "once" ? (
              <ValueRow
                key="runAt"
                label={m(msg("Date"))}
                value={
                  Number.isNaN(runAt.getTime())
                    ? ""
                    : `${formatRunAtDate(runAt)}, ${formatRunAtTime(runAt)}`
                }
                chevron="right"
                disabled={disabled}
                onPress={() => {
                  const now = new Date();
                  void pickDate({
                    title: m(msg("Date")),
                    confirmText: m(msg("Done")),
                    initial: Number.isNaN(runAt.getTime()) || runAt < now ? now : runAt,
                    minimum: now,
                  }).then((picked) => {
                    if (picked !== undefined) updateSchedule({ runAt: picked });
                  });
                }}
              />
            ) : draft.schedule.mode === "interval" ? (
              <>
                <FormField
                  key={`interval:${base.schedule.intervalMinutes}`}
                  label={m(msg("Minutes between runs"))}
                  defaultValue={draft.schedule.intervalMinutes}
                  disabled={disabled}
                  onChange={(intervalMinutes) => updateSchedule({ intervalMinutes })}
                />
                {!intervalValid ? (
                  <Caption key="interval-error" tone="danger">
                    {m(
                      msg(
                        "Intervals must be at least 1 minute. Update this interval before saving.",
                      ),
                    )}
                  </Caption>
                ) : task?.schedule.type === "interval" && task.schedule.everyMs < 60_000 ? (
                  <Caption key="interval-legacy">
                    {m(
                      msg(
                        "This task previously ran more than once per minute. Saving requires an interval of at least 1 minute.",
                      ),
                    )}
                  </Caption>
                ) : null}
              </>
            ) : webhookDenial !== undefined && draft.enabled ? (
              <Caption key="webhook-denied">
                {m(
                  msg`${{ reason: webhookDenial }} Switch the task to a timer, or turn it off, to save it.`,
                )}
              </Caption>
            ) : (
              <>
                <WebhookScheduleDetails
                  key="webhook"
                  environmentId={environmentId}
                  task={task}
                  signatureConfigured={draft.schedule.signature !== null}
                  disabled={disabled}
                />
                <Hairline key="max-age-separator" />
                <FormField
                  key={`max-age:${base.schedule.maxDeliveryAgeMinutes}`}
                  label={m(msg("Skip requests older than (minutes)"))}
                  placeholder={m(msg("Run every request"))}
                  defaultValue={draft.schedule.maxDeliveryAgeMinutes}
                  disabled={disabled}
                  onChange={(maxDeliveryAgeMinutes) => updateSchedule({ maxDeliveryAgeMinutes })}
                />
                <WebhookFilterRows
                  key="filters"
                  filters={draft.schedule.filters}
                  disabled={disabled}
                  onChange={(update) =>
                    updateDraft((current) => ({
                      ...current,
                      schedule: { ...current.schedule, filters: update(current.schedule.filters) },
                    }))
                  }
                />
                <Hairline key="replay-separator" />
                <View key="replay">
                  <FormField
                    key={base.schedule.replayKey}
                    label={m(msg("Duplicate request key"))}
                    placeholder="{{headers.delivery-id}}"
                    defaultValue={draft.schedule.replayKey}
                    disabled={disabled}
                    onChange={(replayKey) => updateSchedule({ replayKey })}
                  />
                  <Caption>
                    {m(msg("Requests with the same key run only once within 7 days."))}
                  </Caption>
                </View>
                <Hairline key="coalesce-key-separator" />
                <FormField
                  key={`coalesce-key:${base.schedule.coalesceKey}`}
                  label={m(msg("Coalesce key template"))}
                  placeholder="{{body.id}}"
                  defaultValue={draft.schedule.coalesceKey}
                  disabled={disabled}
                  onChange={(coalesceKey) => updateSchedule({ coalesceKey })}
                />
                <Hairline key="coalesce-window-separator" />
                <View key="coalesce-window">
                  <FormField
                    key={base.schedule.coalesceWindowSeconds}
                    label={m(msg("Coalesce window (seconds, 10–3600)"))}
                    placeholder="120"
                    defaultValue={draft.schedule.coalesceWindowSeconds}
                    disabled={disabled}
                    onChange={(coalesceWindowSeconds) => updateSchedule({ coalesceWindowSeconds })}
                  />
                  <Caption>
                    {m(
                      msg(
                        "Coalescing runs the latest payload when the window from the first delivery closes. Empty keys run normally.",
                      ),
                    )}
                  </Caption>
                </View>
              </>
            )}
            {!triggerBotId && offersGateScripts && draft.schedule.mode !== "webhook" ? (
              <View key="gate">
                <Hairline />
                <FormField
                  key={base.gateScript}
                  label={m(msg("Gate script (optional)"))}
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
                  placeholder='test -n "$(git status --porcelain)"'
                  defaultValue={draft.gateScript}
                  disabled={disabled}
                  onChange={(gateScript) => updateDraft((current) => ({ ...current, gateScript }))}
                />
                <Caption>
                  {m(msg("Runs before each scheduled run. The agent starts only if it exits 0."))}
                </Caption>
              </View>
            ) : null}
            <View
              key="enabled"
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 52,
                paddingLeft: 18,
                paddingRight: 18,
              }}
            >
              <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
                {m(msg({ context: "switch label, whether the task runs" })`Enabled`)}
              </Text>
              <Switch
                value={draft.enabled}
                disabled={disabled}
                onChange={(enabled) => updateDraft((current) => ({ ...current, enabled }))}
              />
            </View>
          </GroupedSection>
        </>
      ) : null}
      <GroupedSection>
        <ActionRow
          icon="checkmark.circle"
          title={
            isBot
              ? m(msg("Save Bot"))
              : triggerBotId
                ? m(msg("Save trigger"))
                : task === null
                  ? m(msg("Create task"))
                  : m(msg("Save changes"))
          }
          busyTitle={m(msg("Saving…"))}
          busy={saving}
          disabled={
            disabled ||
            botBlocked ||
            automaticBaseRefLoading ||
            // The server refuses an enabled webhook task under this policy.
            (draft.enabled && draft.schedule.mode === "webhook" && webhookDenial !== undefined)
          }
          onPress={() => void save()}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

/** The grouped card's row separator, for rows nested inside one card row. */
function Hairline() {
  const theme = useTheme();
  return <View layout={{ height: 1, marginLeft: 18 }} style={{ background: theme.separator }} />;
}

function WebhookFilterRows(props: {
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly disabled: boolean;
  readonly onChange: (
    update: (filters: ReadonlyArray<WebhookFilterDraft>) => ReadonlyArray<WebhookFilterDraft>,
  ) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const update = (id: WebhookFilterDraft["id"], patch: Partial<WebhookFilterDraft>) =>
    props.onChange((filters) =>
      filters.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)),
    );
  return (
    <View>
      {props.filters.map((filter, index) => (
        <View key={filter.id}>
          <Hairline />
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 12,
            }}
          >
            <Text fontSize={14} color={theme.secondary} layout={{ flex: 1 }}>
              {m(msg`Filter ${{ number: index + 1 }}`)}
            </Text>
            <Pressable
              onPress={() => {
                if (!props.disabled)
                  props.onChange((filters) => removeWebhookFilterDraft(filters, filter.id));
              }}
            >
              <Icon name="trash" size={16} color={theme.danger} />
            </Pressable>
          </View>
          <FormField
            label={m(msg({ context: "webhook payload field path" })`Path`)}
            placeholder="body.action"
            defaultValue={filter.path}
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <ValueRow
            label={m(msg({ context: "noun, the comparison a webhook filter applies" })`Test`)}
            value={m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
            chevron="down"
            disabled={props.disabled}
            menu={
              <MenuOverlay
                items={WEBHOOK_FILTER_OPS.map((option) => ({
                  id: option.op,
                  title: m(option.label),
                  group: "op",
                  on: option.op === filter.op,
                }))}
                onSelect={(id) => {
                  const known = WEBHOOK_FILTER_OPS.find((option) => option.op === id);
                  if (known) update(filter.id, { op: known.op });
                }}
              />
            }
          />
          {filter.op === "exists" ? null : (
            <FormField
              label={filter.op === "in" ? m(msg("Values, comma-separated")) : m(msg("Value"))}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values
              placeholder={filter.op === "in" ? "opened, reopened" : "opened"}
              defaultValue={filter.value}
              disabled={props.disabled}
              onChange={(value) => update(filter.id, { value })}
            />
          )}
        </View>
      ))}
      {props.filters.length < MAX_WEBHOOK_FILTERS ? (
        <View>
          <Hairline />
          <ActionRow
            icon="plus"
            title={m(msg("Add filter"))}
            disabled={props.disabled}
            onPress={() =>
              props.onChange((filters) =>
                filters.length < MAX_WEBHOOK_FILTERS
                  ? [...filters, emptyWebhookFilterDraft()]
                  : filters,
              )
            }
          />
        </View>
      ) : null}
      {props.filters.length > 0 ? (
        <Caption>
          {m(
            msg(
              "Runs only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.",
            ),
          )}
        </Caption>
      ) : null}
    </View>
  );
}
