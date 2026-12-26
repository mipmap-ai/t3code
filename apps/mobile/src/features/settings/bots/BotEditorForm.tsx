import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  avatarDesignRequest,
  botCloudModeLabels,
  botHostWarning,
  botMessage,
  botMessageFailure,
  incompleteBot,
  incompleteTrigger,
  needsBotHostUpdate,
  normalizeBotSkills,
  readBotFeatures,
  saveBot,
  schedulingLabels,
  type BotCloudMode,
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
  validateBotTriggerDraft,
  type BotTriggerDraft,
  type BotTriggerMode,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationStep } from "@t3tools/contracts/botFleet";
import {
  clampManagedRuntimeMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  normalizeBotMcpToolName,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, TextInput as RNTextInput, View } from "react-native";

import {
  ENVIRONMENT_MACHINE_SYMBOLS,
  EnvironmentMachineSymbol,
} from "../../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
// Expose one accessible press target per action, including inside Android settings rows.
import { Button as BotActionButton } from "../../../components/ui/Button.tsx";
import * as Dialog from "../../../components/ui/Dialog";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { buildModelOptions } from "../../../lib/modelOptions";
import { withImplicitFastModeSelection } from "../../../lib/providerOptions";
import { uuidv4 as randomUUID } from "../../../lib/uuid";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { projectEnvironment } from "../../../state/projects";
import { providerWorkspaceSnapshotRefresh } from "../../../state/provider-workspace-snapshot-refresh";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { RUNTIME_MODE_CHOICES } from "../../threads/thread-settings-options";
import {
  addBotSkill,
  applyBotSaveResult,
  availableBotSkills,
  botRecapText,
  botTriggerDraftSignature,
  commitBotTriggerEdit,
  countInvalidBotTriggers,
  formatBotPartialSaveError,
  formatBotTriggerDetail,
  isBotFieldsDirty,
  normalizeFriendlyBotTrigger,
  removeBotTriggerEdit,
  toggleBotSkill,
  type BotTriggerListEdit,
  type SavedBotTriggerMeta,
} from "../botFormHelpers";
import { BotTriggerEditor } from "../components/BotTriggerEditor";
import { SettingsSection } from "../components/SettingsSection";
import { SettingsSelectRow } from "../components/SettingsSelectRow";
import { useScheduledTaskEditor } from "../scheduled-task-editor";
import { changeDraftProject, type ScheduledTaskDraft as Draft } from "../scheduledTaskDraft";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  PickerRow,
  THREAD_MODE_LABELS,
  WebhookScheduleDetails,
  type ScheduledTaskRoutes,
} from "../SettingsScheduledTasksRouteScreen";
import { BotFormField } from "./BotFormField";
import {
  botTriggerWriteBlockedText,
  botTriggerWritePath,
  firstStaleTrigger,
  guardedTriggerDelete,
  guardedTriggerUpsert,
  mergeTriggerRevisions,
  staleBotTriggerText,
  withoutNulls,
} from "./botGuardedTriggers";
import { useBotMutationSend } from "./botMutationSession";
import { sendExactHostTriggerStep } from "./sendExactHostTriggerStep";

export type EditingBotTrigger = { readonly isNew: boolean; readonly draft: BotTriggerDraft };

function currentTimeMs(): number {
  return Date.now();
}

function triggerModeIcon(mode: BotTriggerMode) {
  if (mode === "fixed") return "calendar.badge.clock" as const;
  if (mode === "once") return "alarm" as const;
  if (mode === "webhook") return "link" as const;
  return "clock" as const;
}

function BotSkillSnapshotMount(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}) {
  useAtomMount(providerWorkspaceSnapshotRefresh(props));
  return null;
}

const NOOP_SUBSCRIBE = () => () => {};

function keepsExplicitModelIn(
  draft: Draft,
  config: ReturnType<typeof useEnvironmentServerConfig>,
  projectId: ProjectId,
): boolean {
  if (!draft.modelSelectionIsExplicit) return false;
  const instanceId = draft.modelSelection?.instanceId;
  if (instanceId === undefined || !config?.settings) return true;
  const provider = config.providers.find((candidate) => candidate.instanceId === instanceId);
  return provider
    ? resolveReportedProviderEnabled(config.settings, projectId, provider)
    : resolveProjectProviderInstanceEnabled(config.settings, projectId, instanceId);
}

export function BotEditorForm({
  environmentId,
  environmentLabel,
  availableTargets,
  draft,
  saving,
  setSaving,
  dictationPending,
  editingTrigger,
  setEditingTrigger,
  onNestedTriggerDirtyChange,
  onRequestCloseNestedTrigger,
  promptField,
  setDraft,
  setEnvironmentDraft,
  onSaved,
  onCancel,
  onChangeEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly availableTargets: readonly SettingsTarget[];
  readonly draft: Draft;
  readonly saving: boolean;
  readonly setSaving: (saving: boolean) => void;
  readonly dictationPending: boolean;
  readonly editingTrigger: EditingBotTrigger | null;
  readonly setEditingTrigger: (next: EditingBotTrigger | null) => void;
  readonly onNestedTriggerDirtyChange: (dirty: boolean) => void;
  readonly onRequestCloseNestedTrigger: () => void;
  readonly promptField: ReactNode;
  readonly setDraft: (update: (current: Draft) => Draft) => void;
  readonly setEnvironmentDraft: (update: (current: Draft) => Draft) => void;
  readonly onSaved: () => void;
  readonly onCancel: () => void;
  readonly onChangeEnvironment: (target: SettingsTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { readEditor } = useScheduledTaskEditor();
  const navigation = useNavigation<NativeStackNavigationProp<ScheduledTaskRoutes>>();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  // Pinned first. The chosen project stays listed after it is archived.
  const projects = useProjects()
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null || project.id === draft.projectId),
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const selectedProject = projects.find((project) => project.id === draft.projectId) ?? null;
  const config = useEnvironmentServerConfig(environmentId);
  const modelOptions = buildModelOptions(config, null, undefined, draft.projectId);
  // Existing webhook tasks keep the option so they can still switch to a timer.
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsert = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
    reportFailure: false,
  });
  const removeTriggerTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
    reportFailure: false,
  });
  // Hosts that serve `bots.mutate` refuse a trigger write when the host copy moved since opening.
  const canMutateBots = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const sendBotMutation = useBotMutationSend();
  const sendGuardedTrigger = async (
    step: BotMutationStep,
    revisions: Record<string, number | null>,
    cloudAny: boolean,
  ) => {
    const outcome = await sendExactHostTriggerStep(gt, m, {
      environmentId,
      step,
      cloudAny,
      canMutate: canMutateBots,
      mutationVersion: tasks.data?.botFeatures?.mutationVersion ?? null,
      send: sendBotMutation,
    });
    if (outcome.ok && (step.type === "upsertTrigger" || step.type === "deleteTrigger"))
      revisions[step.triggerId] = outcome.revision;
    return outcome;
  };
  const submissionPending = useRef(false);
  const [runSettingsOpen, setRunSettingsOpen] = useState(false);
  const [customSkillInput, setCustomSkillInput] = useState("");
  const environmentUnavailable = !availableTargets.some(
    (target) => target.environmentId === environmentId,
  );

  const offersOnce = config?.environment.capabilities.oneTimeSchedules === true;
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;
  const botFeatures = readBotFeatures(tasks.data);
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const botBlocked = needsBotHostUpdate(config?.environment);
  const openScratch = useAtomCommand(projectEnvironment.openScratch);
  const chooseScratch = async () => {
    const result = await openScratch({ environmentId, input: {} });
    if (result._tag === "Success")
      setEnvironmentDraft((current) => ({
        ...changeDraftProject(current, result.value.id),
        modelSelection: current.modelSelection ?? scheduledTaskDefaultModel(config, result.value),
      }));
  };
  const offerScratch = !projects.some((p) => p.isScratch);
  const botTriggers = draft.botTriggers ?? [];
  const needsSecondPrecision = botTriggers.some((trigger) =>
    botTriggerNeedsSecondPrecision(
      trigger,
      tasks.data?.tasks.find((entry) => entry.id === trigger.id)?.nextRunAt,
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
  const botSkills = normalizeBotSkills(draft.skills);
  const discoveredSkills = availableBotSkills(
    config,
    selectedProject?.workspaceRoot,
    draft.modelSelection,
  );
  const selectedProvider =
    config?.providers?.find(
      (provider) => provider.instanceId === draft.modelSelection?.instanceId,
    ) ?? null;
  const shouldMountSkillSnapshot =
    botFeatures.skills &&
    selectedProvider !== null &&
    Boolean(selectedProject?.workspaceRoot) &&
    typeof serverEnvironment.providersValueAtom === "function";
  const cloudBlocked = !botFeatures.cloud && draft.cloudMode !== undefined && draft.enabled;
  const allowedBotRuntimeModes = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
      choice.mode === draft.runtimeMode,
  );

  const save = async () => {
    const current = readEditor();
    if (!current || current.environmentId !== environmentId) return;
    const draft = current.draft;
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      dictationPending ||
      environmentUnavailable ||
      botBlocked
    )
      return;

    if (!draft.title.trim() || !draft.prompt.trim() || !draft.projectId || !draft.modelSelection) {
      Dialog.alert(m(msg("Bots")), m(incompleteBot));
      return;
    }
    if (!projects.some((project) => project.id === draft.projectId)) {
      Dialog.alert(gt`Project unavailable`, gt`Choose a project in this environment.`);
      return;
    }
    if (!botFeatures.cloud && draft.cloudMode !== undefined && draft.enabled) {
      Dialog.alert(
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
      clampManagedRuntimeMode(config?.managedPolicy, draft.runtimeMode) ?? draft.runtimeMode;
    const baseInput: ScheduledTaskUpsertInput = {
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      projectId: draft.projectId,
      modelSelection: withImplicitFastModeSelection(draft.modelSelection, config?.providers ?? []),
      schedule: { type: "interval", everyMs: 60_000 },
      enabled: draft.enabled,
      threadId: null,
      ...(offersThreadModes ? { threadMode: draft.threadMode } : {}),
      workspaceStrategy: { type: "root" },
      runtimeMode: clampedRuntime,
      interactionMode: draft.bot?.interactionMode ?? "default",
      creationSource: "mobile",
    };
    const stableBotId = draft.bot?.id ?? draft.botDraftId ?? randomUUID();
    const request = saveBot(
      {
        ...draft,
        fallbackModelSelection: fallbackSelection
          ? withImplicitFastModeSelection(fallbackSelection, config?.providers ?? [])
          : null,
      },
      baseInput,
      () => stableBotId,
      botFeatures,
    );
    if (!request) {
      Dialog.alert(m(msg("Maximum run time (minutes)")), m(msg("Enter a positive whole number.")));
      return;
    }
    const saveNowMs = currentTimeMs();
    const currentTriggers = draft.botTriggers ?? [];
    const preparedTriggers: Array<{
      readonly draft: BotTriggerDraft;
      readonly title: string;
      readonly input: ScheduledTaskUpsertInput;
    }> = [];
    const savedTriggerMeta: Record<string, SavedBotTriggerMeta> = {};
    for (const trigger of currentTriggers) {
      if (!trigger.dirty) continue;
      const liveTrigger = tasks.data?.tasks.find((entry) => entry.id === trigger.id);
      const triggerToBuild = normalizeFriendlyBotTrigger(trigger);
      const validationError = validateBotTriggerDraft(triggerToBuild, {
        offersOnce,
        webhookDenial,
        requiresSignature: clampedRuntime === "full-access",
        nowMs: saveNowMs,
        resolve: m,
      });
      if (validationError) {
        Dialog.alert(m(msg("Trigger")), validationError);
        return;
      }
      const resolvedTitle = resolveBotTriggerTitle(triggerToBuild, currentTriggers, {
        nowMs: saveNowMs,
        timeZone: tasks.data?.timeZone,
        locale,
        resolve: m,
      });
      const signatureResolution = resolveBotTriggerWebhookSignatureConflict(
        triggerToBuild,
        liveTrigger,
      );
      if (signatureResolution.kind === "conflict") {
        Dialog.alert(
          m(msg("Trigger")),
          gt`Another device enabled webhook signature verification for "${{ title: resolvedTitle }}". Reopen it to review before saving.`,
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
        Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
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
    const writePath = botTriggerWritePath(tasks.data, canMutateBots);
    const removedTriggers = draft.removedBotTriggerIds ?? [];
    const openedRevisions = draft.botTriggerRevisions;
    if (
      (writePath === "waiting" || writePath === "denied") &&
      (preparedTriggers.length > 0 || removedTriggers.length > 0)
    ) {
      Dialog.alert(m(msg("Bots")), botTriggerWriteBlockedText(writePath, m));
      return;
    }
    if (
      writePath === "guarded" &&
      firstStaleTrigger(
        preparedTriggers.map((entry) => entry.input),
        removedTriggers.map((entry) => entry.id),
        openedRevisions,
      ) !== null
    ) {
      Dialog.alert(m(msg("Bots")), staleBotTriggerText(m));
      return;
    }
    const savedRevisions: Record<string, number | null> = {};
    submissionPending.current = true;
    setSaving(true);
    const raisesToFullAccess = raisesBotToFullAccess(draft.bot, request.bot);
    const outcome = await executeBotSave({
      botPersisted: draft.bot !== null,
      botDirty: isBotFieldsDirty(draft.botBaseline, request.bot),
      raisesToFullAccess,
      saveBot: async (create) => {
        const result = await command({
          environmentId,
          input: { type: "save", create, bot: request.bot },
        });
        if (result._tag === "Success") return { ok: true };
        return {
          ok: false,
          error: isAtomCommandInterrupted(result)
            ? m(msg("Save was interrupted."))
            : atomCommandFailureMessage(result, m),
        };
      },
      triggers: preparedTriggers,
      removedTriggers,
      upsertTrigger: async (triggerInput) => {
        if (writePath === "guarded") {
          const guardedStep = guardedTriggerUpsert(triggerInput, {
            ...openedRevisions,
            ...withoutNulls(savedRevisions),
          });
          if (guardedStep === null) return { ok: false, error: staleBotTriggerText(m) };
          return sendGuardedTrigger(guardedStep, savedRevisions, request.bot.cloudMode === "any");
        }
        const result = await upsert({ environmentId, input: triggerInput });
        if (result._tag === "Success") return { ok: true };
        return {
          ok: false,
          error: isAtomCommandInterrupted(result)
            ? m(msg("Save was interrupted."))
            : atomCommandFailureMessage(result, m),
        };
      },
      deleteTrigger: async (id) => {
        if (writePath === "guarded") {
          const guardedStep = guardedTriggerDelete(request.bot.id, id, openedRevisions);
          if (guardedStep === null) return { ok: false, error: staleBotTriggerText(m) };
          return sendGuardedTrigger(guardedStep, savedRevisions, request.bot.cloudMode === "any");
        }
        const result = await removeTriggerTask({ environmentId, input: { id } });
        if (result._tag === "Success") return { ok: true };
        return {
          ok: false,
          error: isAtomCommandInterrupted(result)
            ? m(msg("Save was interrupted."))
            : atomCommandFailureMessage(result, m),
        };
      },
    });
    submissionPending.current = false;
    setSaving(false);
    if (Object.keys(savedRevisions).length > 0)
      setDraft((prev) => ({
        ...prev,
        botTriggerRevisions: mergeTriggerRevisions(prev.botTriggerRevisions, savedRevisions),
      }));
    if (outcome.botError !== null) {
      // Triggers sent ahead of the Bot are already saved, so a retry must not send them again.
      if (raisesToFullAccess)
        setDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
      Dialog.alert(m(msg("Bots")), outcome.botError);
      return;
    }
    if (outcome.failures.length > 0) {
      setDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
      Dialog.alert(m(msg("Partial save")), formatBotPartialSaveError(outcome, m));
      return;
    }
    // The Bot designs the new appearance in its own chat, where its four options appear.
    const designRequest = avatarDesignRequest(draft.bot, draft.avatarDescription);
    if (designRequest)
      void command({
        environmentId,
        input: botMessage(
          request.bot.id,
          m(msg`Update your avatar: ${{ description: designRequest }}`),
        ),
      }).then((result) => {
        if (result._tag !== "Success")
          Dialog.alert(m(msg("Bots")), botMessageFailure(squashAtomCommandFailure(result), m));
      });
    onSaved();
  };

  if (editingTrigger !== null) {
    // The list can change under an open editor; never retarget the edit to another row.
    const finishTriggerEdit = (outcome: BotTriggerListEdit | null) => {
      if (outcome === null) return;
      onNestedTriggerDirtyChange(false);
      setEditingTrigger(null);
      if (outcome.conflict === "missing") {
        Dialog.alert(
          m(msg("Trigger")),
          gt`This trigger was removed while you were editing. Your changes were not applied.`,
        );
      } else if (outcome.conflict === "changed") {
        Dialog.alert(
          m(msg("Trigger")),
          gt`This trigger changed while you were editing. Your changes were not applied.`,
        );
      }
    };
    const liveTriggerTask = editingTrigger.draft.persisted
      ? (tasks.data?.tasks.find((entry) => entry.id === editingTrigger.draft.id) ?? null)
      : null;
    return (
      <BotTriggerEditor
        key={editingTrigger.draft.id}
        botName={draft.title}
        environmentLabel={environmentLabel}
        botEnabled={draft.enabled}
        isCloudBot={draft.cloudMode !== undefined}
        isNew={editingTrigger.isNew}
        initialDraft={editingTrigger.draft}
        liveTask={liveTriggerTask}
        timeZone={tasks.data?.timeZone}
        offersOnce={offersOnce || editingTrigger.draft.mode === "once"}
        webhookDenial={webhookDenial}
        disabled={saving || environmentUnavailable || !canOperate}
        renderWebhookDetails={({ task, signatureConfigured, disabled }) => (
          <WebhookScheduleDetails
            environmentId={environmentId}
            task={task}
            signatureConfigured={signatureConfigured}
            disabled={disabled}
          />
        )}
        onChangeDraft={(next) =>
          onNestedTriggerDirtyChange(
            botTriggerDraftSignature(next) !== botTriggerDraftSignature(editingTrigger.draft),
          )
        }
        onApply={(updated) => {
          let outcome: BotTriggerListEdit | null = null;
          setDraft((current) => {
            const edit = commitBotTriggerEdit(
              current.botTriggers ?? [],
              current.removedBotTriggerIds ?? [],
              { original: editingTrigger.draft, isNew: editingTrigger.isNew },
              updated,
            );
            outcome = edit;
            if (edit.conflict !== null) return current;
            const nextErrors = current.botTriggerErrors
              ? Object.fromEntries(
                  Object.entries(current.botTriggerErrors).filter(([id]) => id !== updated.id),
                )
              : undefined;
            return {
              ...current,
              botTriggers: edit.triggers,
              botSaveFailure: null,
              botTriggerErrors:
                nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
            };
          });
          finishTriggerEdit(outcome);
        }}
        onCancel={onRequestCloseNestedTrigger}
        onRemove={
          editingTrigger.isNew
            ? undefined
            : () => {
                let outcome: BotTriggerListEdit | null = null;
                setDraft((current) => {
                  const fallbackTitle = resolveBotTriggerTitle(
                    editingTrigger.draft,
                    current.botTriggers ?? [],
                    { nowMs, timeZone: tasks.data?.timeZone, locale, resolve: m },
                  );
                  const edit = removeBotTriggerEdit(
                    current.botTriggers ?? [],
                    current.removedBotTriggerIds ?? [],
                    editingTrigger.draft,
                    fallbackTitle,
                  );
                  outcome = edit;
                  if (edit.conflict !== null) return current;
                  return {
                    ...current,
                    botTriggers: edit.triggers,
                    removedBotTriggerIds: edit.removed,
                    botSaveFailure: null,
                  };
                });
                finishTriggerEdit(outcome);
              }
        }
      />
    );
  }

  const projectLabel = projects.some((p) => p.id === draft.projectId && p.isScratch)
    ? gt`No project`
    : (selectedProject?.title ??
      (projects.length ? gt`Choose project` : gt`No projects available`));
  const modelLabel =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === draft.modelSelection?.instanceId &&
        option.selection.model === draft.modelSelection?.model,
    )?.label ??
    draft.modelSelection?.model ??
    (modelOptions.length ? gt`Choose model` : gt`No models available`);
  const fallbackSelection = draft.fallbackModelSelection ?? null;
  const fallbackLabel =
    fallbackSelection === null
      ? gt({ context: "no fallback model" })`None`
      : (modelOptions.find(
          (option) =>
            option.selection.instanceId === fallbackSelection.instanceId &&
            option.selection.model === fallbackSelection.model,
        )?.label ?? fallbackSelection.model);
  const runtimeModeLabel = m(
    RUNTIME_MODE_CHOICES.find((choice) => choice.mode === draft.runtimeMode)?.label ??
      draft.runtimeMode,
  );
  const runSettingsSummary = [modelLabel, runtimeModeLabel, projectLabel].join(" · ");
  const limitNumber = draft.limit?.trim() ? Number(draft.limit) : null;
  const invalidLimit =
    limitNumber !== null && (!Number.isSafeInteger(limitNumber) || limitNumber < 1);
  const missingRequired =
    !draft.title.trim() || !draft.prompt.trim() || !draft.projectId || !draft.modelSelection;
  const invalidTriggersCount = countInvalidBotTriggers(botTriggers, {
    nowMs,
    timeZone: tasks.data?.timeZone,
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
    <View className="gap-5">
      {shouldMountSkillSnapshot && selectedProvider && selectedProject?.workspaceRoot ? (
        <BotSkillSnapshotMount
          environmentId={environmentId}
          instanceId={selectedProvider.instanceId}
          cwd={selectedProject.workspaceRoot}
        />
      ) : null}
      <View
        className="gap-5"
        pointerEvents={saving ? "none" : "auto"}
        accessibilityElementsHidden={saving}
        importantForAccessibility={saving ? "no-hide-descendants" : "auto"}
      >
        {botBlocked ? (
          <Text className="px-1 text-base text-danger-foreground">{m(botHostWarning)}</Text>
        ) : null}
        {environmentUnavailable ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This environment is disconnected. Reconnect before saving.</T>
          </Text>
        ) : null}
        {cloudBlocked ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>
              Cloud Bots are not configured on this host. Switch to Local or pause this Bot to save.
            </T>
          </Text>
        ) : null}
        {draft.botSaveFailure ? (
          <Text className="px-1 text-base text-danger-foreground">{draft.botSaveFailure}</Text>
        ) : null}

        <SettingsSection>
          <SettingsSelectRow
            label={gt`Runs on`}
            value={environmentLabel}
            valueIcon={
              <EnvironmentMachineSymbol
                kind={resolveEnvironmentMachineKind(config)}
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
            }
            actions={
              draft.bot || saving || dictationPending
                ? []
                : availableTargets.map((target) => ({
                    id: target.environmentId,
                    title: target.label,
                    image:
                      ENVIRONMENT_MACHINE_SYMBOLS[
                        resolveEnvironmentMachineKind(target.serverConfig)
                      ],
                    state: target.environmentId === environmentId ? "on" : undefined,
                  }))
            }
            onSelect={(id) => {
              const target = availableTargets.find((entry) => entry.environmentId === id);
              if (target) onChangeEnvironment(target);
            }}
          />
          <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              {draft.enabled
                ? gt({ context: "switch label, whether the Bot runs" })`Enabled`
                : gt({ context: "switch label, Bot is paused" })`Paused`}
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Bot enabled`}
              value={draft.enabled}
              onValueChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
            />
          </View>
        </SettingsSection>

        <SettingsSection
          key={draft.bot?.id ?? draft.botDraftId ?? "new-bot"}
          title={m(msg("Bots"))}
        >
          <BotFormField
            label={gt`Name`}
            disabled={saving}
            value={draft.title}
            placeholder={gt`Give your Bot a name`}
            inputClassName="min-h-[44px] font-sans text-base text-foreground android:min-h-[48px]"
            onChange={(title) => setDraft((current) => ({ ...current, title }))}
          />
          <BotFormField
            label={gt`Avatar description`}
            value={draft.avatarDescription ?? ""}
            placeholder={gt`Describe any character`}
            disabled={saving}
            onChange={(avatarDescription) =>
              setDraft((current) => ({
                ...current,
                avatarDescription: avatarDescription.slice(0, 512),
              }))
            }
          />
          {(draft.bot?.avatar || draft.bot?.avatarDraft) && (
            <Button
              tone="secondary"
              disabled={saving}
              label={gt`Reset avatar`}
              onPress={() => {
                const botId = draft.bot?.id;
                if (!botId) return;
                void command({
                  environmentId,
                  input: { type: "avatar", id: botId, change: { action: "reset" } },
                }).then((result) => {
                  if (result._tag === "Success")
                    setDraft((current) => ({ ...current, avatarDescription: "" }));
                  else Dialog.alert(m(msg("Bots")), atomCommandFailureMessage(result, m));
                });
              }}
            />
          )}
          {promptField}
        </SettingsSection>

        <SettingsSection
          title={
            botTriggers.length > 0 ? gt`Triggers (${{ count: botTriggers.length }})` : gt`Triggers`
          }
          footer={
            botTriggers.length > 0
              ? gt`Each trigger runs the Bot independently. You can also run it on demand.`
              : gt`On demand only. Add a trigger to run this Bot automatically.`
          }
        >
          {botTriggers.map((rawTrigger, index) => {
            const trigger = normalizeFriendlyBotTrigger(rawTrigger);
            const liveTriggerTask = tasks.data?.tasks.find((entry) => entry.id === trigger.id);
            const forecast = computeBotTriggerForecast(trigger, {
              nowMs,
              timeZone: tasks.data?.timeZone,
              locale,
              offersOnce: offersOnce || trigger.persisted,
              webhookDenial,
              persistedNextRunAt: liveTriggerTask?.nextRunAt,
              resolve: m,
            });
            const resolvedTitle = resolveBotTriggerTitle(trigger, botTriggers, {
              nowMs,
              timeZone: tasks.data?.timeZone,
              locale,
              resolve: m,
            });
            const detail = formatBotTriggerDetail({
              trigger,
              forecast,
              botEnabled: draft.enabled,
              nowMs,
              locale,
              timeZone: tasks.data?.timeZone,
              resolve: m,
            });
            const triggerError = draft.botTriggerErrors?.[trigger.id];
            return (
              <Pressable
                key={trigger.id}
                accessibilityRole="button"
                accessibilityLabel={gt`Edit ${{ title: resolvedTitle }}`}
                disabled={saving}
                onPress={() => {
                  onNestedTriggerDirtyChange(false);
                  setEditingTrigger({ isNew: false, draft: trigger });
                }}
                className={
                  index === 0
                    ? "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
                    : "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                }
              >
                <SymbolView
                  name={triggerModeIcon(trigger.mode)}
                  size={18}
                  tintColorClassName="accent-primary-text"
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text textRole="body" className="text-foreground" numberOfLines={1}>
                    {resolvedTitle}
                  </Text>
                  <Text
                    className={
                      forecast.error
                        ? "text-sm text-danger-foreground"
                        : "text-sm text-foreground-muted"
                    }
                    numberOfLines={2}
                  >
                    {detail}
                  </Text>
                  {trigger.assignment.trim() ? (
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {trigger.assignment.trim()}
                    </Text>
                  ) : null}
                  {triggerError ? (
                    <Text className="text-xs text-danger-foreground" numberOfLines={2}>
                      {triggerError}
                    </Text>
                  ) : null}
                </View>
                <Text textRole="footnote" className="font-t3-medium text-primary-text">
                  <T>Edit</T>
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            onPress={() => {
              onNestedTriggerDirtyChange(false);
              setEditingTrigger({
                isNew: true,
                draft: createEmptyBotTriggerDraft(randomUUID, { nowMs }),
              });
            }}
            className={
              botTriggers.length > 0
                ? "min-h-14 flex-row items-center justify-center gap-2 border-t border-border-subtle px-4 py-3 active:opacity-70"
                : "min-h-14 flex-row items-center justify-center gap-2 px-4 py-3 active:opacity-70"
            }
          >
            <SymbolView name="plus" size={16} tintColorClassName="accent-primary-text" />
            <Text textRole="body" className="font-t3-medium text-primary-text">
              {m(msg("Add trigger"))}
            </Text>
          </Pressable>
        </SettingsSection>

        {showSkillsSection ? (
          <SettingsSection
            title={gt`Skills (optional)`}
            footer={gt`Requested explicitly when this Bot wakes up. Does not change permissions.`}
          >
            {discoveredSkills.length > 0 ? (
              <SettingsSelectRow
                label={gt`Available skills`}
                value={
                  botSkills.length > 0 ? gt`${{ count: botSkills.length }} selected` : gt`None`
                }
                actions={discoveredSkills.map((skill) => ({
                  id: skill.name,
                  title: skill.name,
                  attributes: { keepsMenuPresented: true },
                  state: botSkills.some(
                    (selected) => selected.toLowerCase() === skill.name.toLowerCase(),
                  )
                    ? ("on" as const)
                    : undefined,
                }))}
                onSelect={(skillName) =>
                  setDraft((current) => ({
                    ...current,
                    skills: toggleBotSkill(current.skills, skillName),
                  }))
                }
              />
            ) : null}
            {botSkills.map((skillName, index) => (
              <View
                key={skillName}
                className={
                  index === 0 && discoveredSkills.length === 0
                    ? "min-h-12 flex-row items-center gap-3 py-1 pl-4 pr-1"
                    : "min-h-12 flex-row items-center gap-3 border-t border-border-subtle py-1 pl-4 pr-1"
                }
              >
                <Text textRole="body" className="min-w-0 flex-1 text-foreground" numberOfLines={1}>
                  {skillName}
                </Text>
                {botFeatures.skills ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Remove skill ${{ name: skillName }}`}
                    disabled={saving}
                    onPress={() =>
                      setDraft((current) => ({
                        ...current,
                        skills: toggleBotSkill(current.skills, skillName),
                      }))
                    }
                    className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
                  >
                    <SymbolView
                      name="xmark"
                      size={14}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                ) : null}
              </View>
            ))}
            {botFeatures.skills ? (
              <View
                className={
                  discoveredSkills.length > 0 || botSkills.length > 0
                    ? "flex-row items-center gap-2 border-t border-border-subtle px-4 py-2.5"
                    : "flex-row items-center gap-2 px-4 py-2.5"
                }
              >
                <RNTextInput
                  accessibilityLabel={gt`Add skill by name`}
                  value={customSkillInput}
                  readOnly={saving}
                  onChangeText={setCustomSkillInput}
                  textAlignVertical="center"
                  placeholder={gt`Add skill by name`}
                  placeholderTextColorClassName="accent-foreground-muted"
                  className="min-h-[44px] min-w-0 flex-1 font-sans text-base text-foreground android:min-h-[48px]"
                />
                <BotActionButton
                  label={gt`Add`}
                  accessibilityLabel={gt`Add skill`}
                  disabled={saving || !customSkillInput.trim()}
                  onPress={() => {
                    const trimmed = customSkillInput.trim();
                    if (!trimmed) return;
                    setDraft((current) => ({
                      ...current,
                      skills: addBotSkill(current.skills, trimmed),
                    }));
                    setCustomSkillInput("");
                  }}
                />
              </View>
            ) : null}
          </SettingsSection>
        ) : null}

        {showCloudSection ? (
          <SettingsSection
            title={gt`Cloud scheduling`}
            footer={
              !botFeatures.cloud
                ? gt`Cloud Bots are not configured on this host.`
                : draft.cloudMode === "pinned"
                  ? gt`Cloud queues scheduled runs and webhooks for this host. Cloud webhooks require the sender to be connected to Tailscale.`
                  : draft.cloudMode === "any"
                    ? gt`Cloud queues runs for any eligible online host. Another host needs a matching copy of this Bot. Ask Ultra to set one up. Cloud webhooks require the sender to be connected to Tailscale.`
                    : gt`Runs locally on this host only.`
            }
          >
            <SettingsSelectRow
              label={gt`Run mode`}
              value={m(botCloudModeLabels[cloudModeKey])}
              actions={cloudOptions.map((option) => ({
                id: option.id,
                title: option.title,
                state: cloudModeKey === option.id ? ("on" as const) : undefined,
              }))}
              onSelect={(id) =>
                setDraft((current) => ({
                  ...current,
                  cloudMode: id === "local" ? undefined : (id as BotCloudMode),
                }))
              }
            />
          </SettingsSection>
        ) : null}

        <SettingsSection>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: runSettingsOpen }}
            onPress={() => setRunSettingsOpen((open) => !open)}
            className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
          >
            <SymbolView
              name="slider.horizontal.3"
              size={18}
              tintColorClassName="accent-foreground-muted"
            />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="body" className="text-foreground">
                <T>Run settings</T>
              </Text>
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {runSettingsSummary}
              </Text>
            </View>
            <SymbolView
              name={runSettingsOpen ? "chevron.up" : "chevron.down"}
              size={14}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          </Pressable>
          {runSettingsOpen ? (
            <>
              <SettingsSelectRow
                label={gt`Project`}
                borderTop
                value={projectLabel}
                actions={[
                  ...(offerScratch ? [{ id: "__scratch__", title: gt`No project` }] : []),
                  ...projects.map((project) => ({
                    id: project.id,
                    title: project.isScratch ? m(msg("No project")) : project.title,
                    state: project.id === draft.projectId ? ("on" as const) : undefined,
                  })),
                ]}
                onSelect={(id) => {
                  if (id === "__scratch__") {
                    void chooseScratch();
                    return;
                  }
                  const project = projects.find((item) => item.id === id);
                  if (!project) return;
                  setEnvironmentDraft((current) => {
                    const keepsExplicitModel = keepsExplicitModelIn(current, config, project.id);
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
              <PickerRow
                label={gt`Model`}
                borderTop
                value={modelLabel}
                onPress={() => navigation.navigate("SettingsScheduledTaskModel")}
                disabled={saving || dictationPending || environmentUnavailable}
              />
              {/* An older host drops the fallback without an error, so it is offered only where it is kept. */}
              {botFeatures.fallbackModel || fallbackSelection !== null ? (
                <PickerRow
                  label={gt`Fallback model`}
                  borderTop
                  value={fallbackLabel}
                  onPress={() =>
                    navigation.navigate("SettingsScheduledTaskModel", { fallback: true })
                  }
                  disabled={saving || dictationPending || environmentUnavailable}
                />
              ) : null}
              {fallbackSelection !== null ? (
                <View className="border-t border-border-subtle p-3">
                  <BotActionButton
                    tone="secondary"
                    label={gt`Clear fallback model`}
                    disabled={saving || dictationPending || environmentUnavailable}
                    onPress={() =>
                      setDraft((current) => ({ ...current, fallbackModelSelection: null }))
                    }
                  />
                </View>
              ) : null}
              <SettingsSelectRow
                label={m(msg("Approval mode"))}
                borderTop
                value={runtimeModeLabel}
                actions={allowedBotRuntimeModes.map((choice) => ({
                  id: choice.mode,
                  title: m(choice.label),
                  state: choice.mode === draft.runtimeMode ? ("on" as const) : undefined,
                }))}
                onSelect={(id) =>
                  setDraft((current) => ({
                    ...current,
                    runtimeMode: id as UltraBot["runtimeMode"],
                  }))
                }
              />
              {offersThreadModes || draft.threadMode !== "new_thread" ? (
                <SettingsSelectRow
                  label={gt`Conversation`}
                  borderTop
                  value={m(THREAD_MODE_LABELS[draft.threadMode])}
                  actions={
                    offersThreadModes
                      ? (Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                          (mode) => ({
                            id: mode,
                            title: m(THREAD_MODE_LABELS[mode]),
                            state: draft.threadMode === mode ? "on" : undefined,
                          }),
                        )
                      : []
                  }
                  onSelect={(id) => {
                    if (id === "new_thread" || id === "continue" || id === "fresh_session") {
                      setDraft((current) => {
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
              ) : null}
              <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
                <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                  {gt`Auto-settle after run`}
                </Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Auto-settle after run`}
                  value={draft.autoSettle ?? draft.threadMode === "new_thread"}
                  onValueChange={(autoSettle) =>
                    setDraft((current) => ({ ...current, autoSettle }))
                  }
                />
              </View>
              <BotFormField
                label={m(msg("Maximum run time (minutes)"))}
                placeholder={m(msg("No limit"))}
                keyboardType="number-pad"
                value={draft.limit ?? ""}
                disabled={saving}
                borderTop
                onChange={(limit) => setDraft((current) => ({ ...current, limit }))}
              />
              <SettingsSelectRow
                label={m(msg("Scheduling permission"))}
                borderTop
                value={m(schedulingLabels[draft.scheduling ?? "disabled"])}
                actions={Object.entries(schedulingLabels).map(([id, label]) => ({
                  id,
                  title: m(label),
                  state: id === (draft.scheduling ?? "disabled") ? ("on" as const) : undefined,
                }))}
                onSelect={(id) =>
                  setDraft((current) => ({
                    ...current,
                    scheduling: id as UltraBot["scheduling"],
                  }))
                }
              />
              <Text className="px-4 pb-3 text-xs text-foreground-muted">
                <T>
                  These permissions control what the Bot can schedule. You can always set its
                  triggers here.
                </T>
              </Text>
              <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
                <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                  {gt`Expose as MCP tool`}
                </Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Expose as MCP tool`}
                  value={draft.mcpToolEnabled === true}
                  onValueChange={(mcpToolEnabled) =>
                    setDraft((current) => ({ ...current, mcpToolEnabled }))
                  }
                />
              </View>
              <Text className="px-4 pb-3 text-xs text-foreground-muted">
                <T>
                  Agents in your threads can start this Bot as a tool. Its answer comes back to the
                  thread that asked.
                </T>
              </Text>
              {draft.mcpToolEnabled === true ? (
                <>
                  <BotFormField
                    label={gt`Tool name`}
                    disabled={saving}
                    value={draft.mcpToolName ?? ""}
                    placeholder={normalizeBotMcpToolName(draft.title)}
                    borderTop
                    onChange={(mcpToolName) => setDraft((current) => ({ ...current, mcpToolName }))}
                  />
                  <BotFormField
                    label={gt`Tool description`}
                    disabled={saving}
                    value={draft.mcpToolDescription ?? ""}
                    placeholder={gt`What the Bot does, for the agent choosing a tool`}
                    borderTop
                    onChange={(mcpToolDescription) =>
                      setDraft((current) => ({ ...current, mcpToolDescription }))
                    }
                  />
                  {draft.threadMode === "continue" ? (
                    <Text className="px-4 pb-3 text-xs text-foreground-muted">
                      <T>
                        This Bot keeps one conversation, so calls from several agents share it and
                        run one after another.
                      </T>
                    </Text>
                  ) : null}
                </>
              ) : null}
            </>
          ) : null}
        </SettingsSection>
      </View>

      <Text className="px-1 text-sm text-foreground-muted">{recap}</Text>
      <View className="gap-3">
        <Button
          tone="primary"
          fullWidth
          loading={saving}
          disabled={
            !canOperate ||
            dictationPending ||
            environmentUnavailable ||
            botBlocked ||
            cloudBlocked ||
            invalidTriggersCount > 0
          }
          onPress={() => void save()}
          label={saving ? gt`Saving…` : gt`Save Bot`}
        />
        <Button
          tone="secondary"
          fullWidth
          disabled={saving}
          onPress={onCancel}
          label={gt`Cancel`}
        />
      </View>
    </View>
  );
}
