import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { useAtomValue } from "@effect/atom-react";
import {
  type BotCloudMode,
  botCloudModeLabels,
  botHostWarning,
  botPreset,
  incompleteBot,
  incompleteTrigger,
  needsBotHostUpdate,
  normalizeBotSkills,
  readBotCloudMode,
  readBotFeatures,
  saveBot,
  schedulingLabels,
} from "@t3tools/client-runtime/bot-editor";
import {
  type BotMutationDestination,
  botMutationDestination,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import {
  type BotTriggerDraft,
  type BotTriggerMode,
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
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  clampManagedRuntimeMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import {
  normalizeBotMcpToolName,
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useRef, useState, useSyncExternalStore } from "react";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import { randomUUID } from "../../../platform/native.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { projectEnvironment } from "../../../state/projects.ts";
import { providerWorkspaceSnapshotRefresh } from "../../../state/providerWorkspace.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../../state/server.ts";
import { environmentProjects } from "../../../state/threads.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { MenuOverlay } from "../../../ui/MenuButton.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { showAlert } from "../../../ui/uikit.ts";
import { buildModelOptions, findModelOption } from "../../modelPicker/modelOptions.ts";
import { openModelPickerForDraft, RUNTIME_MODE_CHOICES } from "../../modelPicker/ModelPicker.tsx";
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
  type SavedBotTriggerMeta,
  toggleBotSkill,
} from "../botFormHelpers.ts";
import { BotTriggerForm } from "../BotTriggerScreen.tsx";
import { Switch } from "../../../ui/Switch.tsx";
import { ActionRow, Note, SettingsPage, ValueRow } from "../controls.tsx";
import { settingsTargetsAtom } from "../EnvironmentPicker.tsx";
import {
  changeDraftProject,
  createDraft,
  editDraft,
  readScheduledTaskEditorSession,
  type ScheduledTaskDraft,
  setScheduledTaskEditorSession,
  updateScheduledTaskEditorDraft,
  withImplicitFastModeSelection,
} from "../scheduledTaskDraft.ts";
import {
  alertFailure,
  Caption,
  defaultProjectForEnvironment,
  FormField,
  tasksAtom,
  THREAD_MODE_LABELS,
  WebhookScheduleDetails,
} from "../ScheduledTasksScreen.tsx";
import {
  useScheduledTaskEditorGuard,
  useScheduledTaskEditorSession,
} from "../useScheduledTaskEditor.ts";
import {
  applyBotTriggerChangeResult,
  botChangeRefusal,
  type BotTriggerSubmission,
  botWriteAccess,
  botWriteAccessText,
  guardedTriggerChanges,
  queuedTriggerIds,
} from "./botChanges.logic.ts";
import {
  type BotChangeRun,
  botChangeRunState,
  discardBotChange,
  retryBotChange,
  submitBotChange,
} from "./botChanges.ts";
import { botChangeRunNotice } from "./BotChangeScreen.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const IDLE_REFRESH = Atom.make(null);
const NOOP_SUBSCRIBE = () => () => {};

function currentTimeMs(): number {
  return Date.now();
}

function triggerModeIcon(mode: BotTriggerMode): string {
  if (mode === "fixed") return "calendar.badge.clock";
  if (mode === "once") return "alarm";
  if (mode === "webhook") return "link";
  return "clock";
}

export function BotEditorScreen() {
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
    <BotEditor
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

function BotEditor(props: {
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
  const { activeSession, initialDraft } = useScheduledTaskEditorSession({
    sessionKey,
    initialEnvironmentId: props.initialEnvironmentId,
    task: props.task,
    createInitialDraft: () => {
      if (props.task) return editDraft(props.task);
      const project = defaultProjectForEnvironment(allProjects, props.initialEnvironmentId);
      const config = appAtomRegistry.get(
        serverEnvironment.configValueAtom(props.initialEnvironmentId),
      );
      return {
        ...createDraft(project?.id ?? null, scheduledTaskDefaultModel(config, project)),
        ...props.preset,
      };
    },
  });

  const environmentId = activeSession?.environmentId ?? props.initialEnvironmentId;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const draft: ScheduledTaskDraft = activeSession?.draft ?? initialDraft;
  const task = props.task;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const environmentUnavailable = !targets.some((target) => target.environmentId === environmentId);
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

  const modelOptions = buildModelOptions(config, draft.modelSelection, draft.projectId);
  const modelLabel =
    findModelOption(config, modelOptions, draft.modelSelection)?.label ??
    draft.modelSelection?.model ??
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
  const [saving, setSaving] = useState(false);
  const submissionPending = useRef(false);

  const disabled = !canOperate || saving || environmentUnavailable;
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true || task?.schedule.type === "once";
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;

  const updateDraft = (update: (current: ScheduledTaskDraft) => ScheduledTaskDraft) =>
    updateScheduledTaskEditorDraft(update, sessionKey);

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
      fallbackModelSelection: null,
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
  };

  const tasksData = AsyncResult.getOrElse(useAtomValue(tasksAtom(environmentId)), () => null);
  const bots = tasksData?.bots ?? [];
  const botFeatures = readBotFeatures(tasksData);
  const fallbackSelection = draft.fallbackModelSelection ?? null;
  const fallbackLabel =
    fallbackSelection === null
      ? m(msg({ context: "no fallback model" })`None`)
      : (findModelOption(
          config,
          buildModelOptions(config, fallbackSelection, draft.projectId),
          fallbackSelection,
        )?.label ?? fallbackSelection.model);
  const isBot = draft.bot !== undefined;
  const triggerBotId = draft.task?.botId ?? draft.triggerBotId;
  const botBlocked = needsBotHostUpdate(config?.environment);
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

  const closeEditor = useScheduledTaskEditorGuard({
    sessionKey,
    activeSession,
    saving,
    otherChanges: standaloneTriggerDirty || Boolean(draft.botSaveFailure),
  });
  const finishSaveAndClose = () => {
    setStandaloneTriggerDirty(false);
    closeEditor();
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
    if (!canOperate || submissionPending.current || saving || environmentUnavailable || botBlocked)
      return;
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
        savedRunAt: triggerInput.schedule.type === "once" ? triggerInput.schedule.runAt : undefined,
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
        updateDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
      void showAlert(m(msg("Bots")), outcome.botError);
      return;
    }
    if (outcome.failures.length > 0) {
      updateDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
      void showAlert(m(msg("Partial save")), formatBotPartialSaveError(outcome, m));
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
            accessibilityTitle={m(msg({ context: "switch label, whether the Bot runs" })`Enabled`)}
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
                <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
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
            {/* An older host drops the fallback without an error, so it is offered only where it is kept. */}
            {botFeatures.fallbackModel || fallbackSelection !== null ? (
              <ValueRow
                key="fallback-model"
                label={m(msg("Fallback model"))}
                value={fallbackLabel}
                chevron="right"
                disabled={disabled}
                onPress={() =>
                  openModelPickerForDraft({
                    environmentId,
                    projectId: draft.projectId,
                    selection: fallbackSelection,
                    runtimeMode: effectiveRuntimeMode,
                    onSelectModel: (selection) =>
                      updateDraft((current) => ({
                        ...current,
                        fallbackModelSelection: withImplicitFastModeSelection(
                          selection,
                          config?.providers ?? [],
                        ),
                      })),
                    onUpdateRuntimeMode: (runtimeMode) =>
                      updateDraft((current) => ({ ...current, runtimeMode })),
                  })
                }
              />
            ) : null}
            {fallbackSelection !== null ? (
              <ActionRow
                key="clear-fallback-model"
                icon="xmark"
                title={m(msg("Clear fallback model"))}
                disabled={disabled}
                onPress={() =>
                  updateDraft((current) => ({ ...current, fallbackModelSelection: null }))
                }
              />
            ) : null}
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
                    if (match) updateDraft((current) => ({ ...current, runtimeMode: match.mode }));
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
                accessibilityTitle={m(msg("Auto-settle after run"))}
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
                  accessibilityTitle={m(msg("Expose as MCP tool"))}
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
                onChange={(mcpToolName) => updateDraft((current) => ({ ...current, mcpToolName }))}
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
