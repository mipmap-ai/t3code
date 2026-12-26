import { useAtomValue } from "@effect/atom-react";
import {
  avatarDesignRequest,
  botCloudModeLabels,
  botColor,
  botMessage,
  botMessageFailure,
  botHostWarning,
  botNotificationLabels,
  incompleteBot,
  MAX_BOT_SKILLS,
  needsBotHostUpdate,
  normalizeBotSkills,
  readBotCloudMode,
  readBotFeatures,
  readBotNotifications,
  readBotSkills,
  saveBot,
  schedulingLabels,
  type BotCloudMode,
  type BotNotificationPolicy,
  type BotSaveTarget,
  type UltraBotWithFeatures,
} from "@t3tools/client-runtime/bot-editor";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import {
  buildBotTriggerUpsertInput,
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  executeBotSave,
  raisesBotToFullAccess,
  reconcileSavedBotTriggerDraft,
  resolveBotTriggerTitle,
  resolveBotTriggerWebhookSignatureConflict,
  taskToBotTriggerDraft,
  validateDirtyBotTriggerDrafts,
  type BotOperationOutcome,
  type BotTriggerDraft,
  type BotTriggerSaveFailure,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  botMutationDestination,
  startBotMutationProgress,
} from "@t3tools/client-runtime/bot-mutations";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { BotTriggerDefinition } from "@t3tools/contracts/botFleet";
import {
  clampManagedRuntimeMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  BOT_MCP_TOOL_NAME_MAX_CHARS,
  botAutoSettle,
  normalizeBotMcpToolName,
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskUpsertSchedule,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { DEFAULT_BOT_LIMIT_MINUTES } from "@t3tools/shared/botReadiness";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { msg, part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  BookOpenIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  Clock3Icon,
  LayersIcon,
  PlusIcon,
  RepeatIcon,
  SlidersHorizontalIcon,
  WebhookIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { browserBotMutationStore } from "../../state/botMutationStore";
import { useEnvironmentQuery } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { useManagedPolicy } from "~/state/managedPolicy";
import { readEnvironmentScope } from "~/state/session";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotTriggerDraftEditor } from "./BotTriggerDraftEditor";
import {
  editorTriggerOutcomes,
  openedTriggerRevisions,
  planEditorTriggers,
  settleEditorTriggers,
  triggerWritePath,
  type EditorTriggerFailure,
  type EditorTriggerFailureKind,
  type EditorTriggerOutcome,
  type EditorTriggerPlan,
  type EditorTriggerRemoval,
  type EditorTriggerSave,
} from "./botEditorTriggers.logic";
import { useBotMutationRunner } from "./bots/useBotMutations";
import {
  defaultScheduledTaskProjectId,
  matchesScheduledTaskScope,
} from "./scheduledTasksSettings.logic";
import { SettingResetButton, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { ALL_ENVIRONMENTS_VALUE, settingsScopeEnvironmentLabels } from "./settingsScopeAxis";

const APPROVAL_LABELS: Record<RuntimeMode, string> = {
  "approval-required": msg("Approval required"),
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg("Auto"),
  "full-access": msg("Full access"),
};

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, continuing the conversation"),
  fresh_session: msg("One thread, fresh session each run"),
};

function BotField({
  label,
  hint,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint ? <span className="text-2xs text-muted-foreground/80">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

function TriggerModeIcon({ mode }: { readonly mode: BotTriggerDraft["mode"] }) {
  if (mode === "webhook") return <WebhookIcon className="size-4" />;
  if (mode === "fixed") return <CalendarClockIcon className="size-4" />;
  if (mode === "once") return <Clock3Icon className="size-4" />;
  return <RepeatIcon className="size-4" />;
}

export function BotEditorDialog({
  initialEnvironmentId,
  bot,
  targets,
  initialTriggers,
  unavailableNotice,
  onlyInitialEnvironment = false,
  openedBotRevision,
  onUnsavedChangesChange,
  onClose,
}: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly bot: UltraBot | null;
  readonly targets?: ReadonlyArray<BotSaveTarget> | undefined;
  readonly initialTriggers: ReadonlyArray<ScheduledTask>;
  /** A new Bot starts on the given environment only, not on every connected one. */
  readonly onlyInitialEnvironment?: boolean | undefined;
  /** The Bot's revision when the editor opened; trigger writes are pinned to it. */
  readonly openedBotRevision?: number | undefined;
  readonly unavailableNotice?: string | undefined;
  readonly onUnsavedChangesChange?: ((dirty: boolean) => void) | undefined;
  readonly onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <BotEditorForm
          initialEnvironmentId={initialEnvironmentId}
          initialBot={bot}
          initialTargets={targets}
          initialTriggers={initialTriggers}
          unavailableNotice={unavailableNotice}
          onlyInitialEnvironment={onlyInitialEnvironment}
          openedBotRevision={openedBotRevision}
          saving={saving}
          onSavingChange={setSaving}
          onUnsavedChangesChange={onUnsavedChangesChange}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

interface BotFormState {
  readonly id: string;
  readonly name: string;
  readonly avatarDescription: string;
  readonly instructions: string;
  readonly enabled: boolean;
  readonly projectId: string;
  readonly modelSelection: ModelSelection | null;
  readonly fallbackModelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly autoSettle: boolean;
  readonly scheduling: UltraBot["scheduling"];
  readonly limit: string;
  readonly skills: ReadonlyArray<string>;
  readonly cloudMode: BotCloudMode | undefined;
  readonly notifications: BotNotificationPolicy;
  readonly mcpToolEnabled: boolean;
  readonly mcpToolName: string;
  readonly mcpToolDescription: string;
}

interface BotEditorDraftState {
  readonly botDirty: boolean;
  readonly botSaveError: string | null;
  readonly skillInput: string;
  readonly triggers: ReadonlyArray<BotTriggerDraft>;
  readonly removedTriggers: ReadonlyArray<{
    readonly id: ScheduledTaskId;
    readonly title: string;
  }>;
  readonly partialFailures: ReadonlyArray<BotTriggerSaveFailure>;
  readonly activeTrigger: {
    readonly index: number;
    readonly draft: BotTriggerDraft;
  } | null;
}

/** A trigger plan with steps still unanswered, and what each step was sent from. */
interface PendingTriggerPlan {
  readonly planId: string;
  readonly sent: ReadonlyMap<
    ScheduledTaskId,
    { readonly draft?: BotTriggerDraft; readonly title: string }
  >;
}

const triggerDefinitionOf = (input: ScheduledTaskUpsertInput): BotTriggerDefinition => ({
  title: input.title,
  prompt: input.prompt,
  enabled: input.enabled,
  schedule: input.schedule,
});

function triggerFailureText(
  gt: ReturnType<typeof useGT>,
  failure: { readonly failure: EditorTriggerFailureKind; readonly message: string },
  host: string,
): string {
  switch (failure.failure) {
    case "trigger_changed":
      return gt`It changed on ${{ host }} since you opened it. Close and reopen to see the latest.`;
    case "trigger_missing":
      return gt`It was removed on ${{ host }} or moved to another Bot, so it was not recreated.`;
    case "bot_changed":
      return gt`This Bot changed on ${{ host }} since you opened it. Close and reopen to see the latest.`;
    case "bot_missing":
      return gt`This Bot no longer exists on ${{ host }}.`;
    case "refused":
      return failure.message || gt`${{ host }} refused the change.`;
    case "unconfirmed":
      return gt`Not confirmed yet. It is kept on this device; Retry save checks it without sending it twice.`;
  }
}

function hasBotEditorUnsavedChanges(state: BotEditorDraftState, saving: boolean): boolean {
  return (
    saving ||
    state.botDirty ||
    state.botSaveError !== null ||
    state.skillInput.length > 0 ||
    state.triggers.some((trigger) => trigger.dirty) ||
    state.removedTriggers.length > 0 ||
    state.partialFailures.length > 0 ||
    state.activeTrigger !== null
  );
}

interface BotTriggerDialogUnsavedState {
  readonly draftDirty: boolean;
  readonly actionFailed: boolean;
}

function hasBotTriggerDialogUnsavedChanges(
  state: BotTriggerDialogUnsavedState,
  saving: boolean,
): boolean {
  return saving || state.draftDirty || state.actionFailed;
}

function BotEditorForm({
  initialEnvironmentId,
  initialBot,
  initialTargets,
  initialTriggers,
  unavailableNotice,
  onlyInitialEnvironment,
  openedBotRevision,
  saving,
  onSavingChange: setSaving,
  onUnsavedChangesChange,
  onClose,
}: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly initialBot: UltraBot | null;
  readonly initialTargets?: ReadonlyArray<BotSaveTarget> | undefined;
  readonly initialTriggers: ReadonlyArray<ScheduledTask>;
  readonly unavailableNotice?: string | undefined;
  readonly onlyInitialEnvironment: boolean;
  readonly openedBotRevision: number | undefined;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onUnsavedChangesChange?: ((dirty: boolean) => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const { scope, groups: scopeGroups, connectedEnvironments } = useSettingsScope();

  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
  const [applyToAllEnvironments, setApplyToAllEnvironments] = useState(
    () => initialBot === null && !onlyInitialEnvironment && connectedEnvironments.length > 1,
  );
  const environment = useEnvironment(environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
    messages,
  );
  const botFeatures = readBotFeatures(tasksQuery.data);
  const offersOnce = environment?.serverConfig?.environment.capabilities.oneTimeSchedules === true;
  const offersThreadModes =
    environment?.serverConfig?.environment.capabilities.scheduledTaskThreadModes === true;
  const botBlocked = needsBotHostUpdate(environment?.serverConfig?.environment);
  const managedPolicy = useManagedPolicy(environmentId);
  const webhookDenial = managedCapabilityDenial(managedPolicy, "webhookTasks", messages);

  const allProjects = useProjects();
  const projectsOn = (id: EnvironmentId) =>
    allProjects.filter(
      (project) => project.environmentId === id && matchesScheduledTaskScope(scope, id, project.id),
    );
  const projects = allProjects
    .filter((project) => project.environmentId === environmentId)
    .filter((project) => project.archivedAt == null || project.id === initialBot?.projectId)
    .toSorted((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));

  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const canOperateBot = useAtomValue(serverEnvironment.botCommand.permissionAtom(environmentId));
  const canOperateTasks = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const botCommand = useAtomCommand(serverEnvironment.botCommand);
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "bot trigger upsert",
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "bot trigger delete",
  });
  const openScratch = useAtomCommand(projectEnvironment.openScratch);
  const canMutateBot = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const runMutation = useBotMutationRunner();
  const triggerWrites = triggerWritePath({ catalog: tasksQuery.data, canMutate: canMutateBot });
  // What this editor opened or last wrote, never the live catalog: a newer change elsewhere
  // conflicts instead of being overwritten.
  const [triggerRevisions, setTriggerRevisions] = useState(() =>
    openedTriggerRevisions(initialTriggers),
  );
  const [pinnedBotRevision, setPinnedBotRevision] = useState(openedBotRevision);
  const [pendingTriggerPlan, setPendingTriggerPlan] = useState<PendingTriggerPlan | null>(null);

  const [persistedBot, setPersistedBot] = useState<UltraBot | null>(initialBot);
  const [form, setForm] = useState<BotFormState>(() =>
    initialBot
      ? {
          id: initialBot.id,
          name: initialBot.name,
          instructions: initialBot.instructions,
          avatarDescription: initialBot.avatarDescription ?? "",
          enabled: initialBot.enabled,
          projectId: initialBot.projectId,
          modelSelection: initialBot.modelSelection,
          fallbackModelSelection: initialBot.fallbackModelSelection ?? null,
          runtimeMode: initialBot.runtimeMode,
          interactionMode: initialBot.interactionMode,
          threadMode: initialBot.threadMode,
          autoSettle: botAutoSettle(initialBot),
          scheduling: initialBot.scheduling,
          limit: String(initialBot.limitMinutes ?? ""),
          skills: readBotSkills(initialBot),
          cloudMode: readBotCloudMode(initialBot),
          notifications: readBotNotifications(initialBot),
          mcpToolEnabled: initialBot.mcpTool?.enabled === true,
          mcpToolName: initialBot.mcpTool?.name ?? "",
          mcpToolDescription: initialBot.mcpTool?.description ?? "",
        }
      : {
          id: randomUUID(),
          name: "",
          instructions: "",
          avatarDescription: "",
          enabled: true,
          projectId: defaultScheduledTaskProjectId(projectsOn(initialEnvironmentId), scope),
          modelSelection: null,
          fallbackModelSelection: null,
          runtimeMode: "approval-required",
          interactionMode: "default",
          threadMode: "new_thread",
          autoSettle: true,
          scheduling: "disabled",
          limit: String(DEFAULT_BOT_LIMIT_MINUTES),
          skills: [],
          cloudMode: undefined,
          notifications: "attention",
          mcpToolEnabled: false,
          mcpToolName: "",
          mcpToolDescription: "",
        },
  );
  const [draftState, setDraftState] = useState<BotEditorDraftState>(() => ({
    botDirty: initialBot === null,
    botSaveError: null,
    skillInput: "",
    triggers: initialTriggers.map(taskToBotTriggerDraft),
    removedTriggers: [],
    partialFailures: [],
    activeTrigger: null,
  }));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const submissionPending = useRef(false);

  const {
    botDirty,
    botSaveError,
    skillInput,
    triggers,
    removedTriggers,
    partialFailures,
    activeTrigger,
  } = draftState;

  const commitDraftState = (patch: Partial<BotEditorDraftState>, nextSaving?: boolean) => {
    const resolvedSaving = nextSaving ?? saving;
    const next: BotEditorDraftState = { ...draftState, ...patch };
    setDraftState((current) => ({ ...current, ...patch }));
    if (nextSaving !== undefined) {
      setSaving(nextSaving);
    }
    onUnsavedChangesChange?.(hasBotEditorUnsavedChanges(next, resolvedSaving));
  };

  const updateForm = (patch: Partial<BotFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
    commitDraftState({ botDirty: true, botSaveError: null });
  };

  const editorFields = useRef<HTMLFieldSetElement>(null);
  const [openingScratch, setOpeningScratch] = useState(false);
  const chooseScratchProject = async () => {
    // The choice is pending until the host supplies an ID. Cancel can unmount
    // this form and reopen the same Bot before the reply arrives.
    const fields = editorFields.current;
    if (!fields || openingScratch) return;
    setOpeningScratch(true);
    onUnsavedChangesChange?.(true);
    const result = await openScratch({ environmentId, input: {} });
    if (editorFields.current !== fields) return;
    setOpeningScratch(false);
    if (result._tag === "Success") {
      updateForm({ projectId: result.value.id });
    } else {
      onUnsavedChangesChange?.(hasBotEditorUnsavedChanges(draftState, saving));
    }
  };
  const selectedProjectId = form.projectId || projects[0]?.id || "";
  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    selectedProject?.id ?? null,
  );
  const firstInstance = instanceEntries[0];
  const activeSelection =
    form.modelSelection &&
    instanceEntries.some(
      (entry) => entry.instanceId === form.modelSelection?.instanceId && entry.enabled,
    )
      ? form.modelSelection
      : scheduledTaskDefaultModel({ settings, providers, managedPolicy }, selectedProject ?? null);
  const activeInstanceId =
    activeSelection?.instanceId ?? firstInstance?.instanceId ?? ("" as ProviderInstanceId);
  const activeModel = activeSelection?.model ?? "";
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === activeInstanceId);
  const activeProvider = providers.find((provider) => provider.instanceId === activeInstanceId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    activeInstanceId,
    activeModel,
  );

  // With no fallback chosen, the picker opens on the Bot's own model.
  const shownFallback = form.fallbackModelSelection ?? activeSelection;
  const fallbackEntry = instanceEntries.find(
    (entry) => entry.instanceId === form.fallbackModelSelection?.instanceId,
  );

  const availableSkills = activeProvider
    ? dedupeProviderSkillsByName(
        resolveProviderSkillsForCwd(activeProvider, selectedProject?.workspaceRoot).filter(
          isProviderSkillUserInvocable,
        ),
      )
    : [];
  const selectedSkillKeys = new Set(form.skills.map((name) => name.toLowerCase()));
  const unselectedAvailableSkills = availableSkills.filter(
    (skill) => !selectedSkillKeys.has(skill.name.trim().toLowerCase()),
  );

  const showSkillsField = botFeatures.skills || form.skills.length > 0;
  const showCloudField = botFeatures.cloud || form.cloudMode !== undefined;
  const cloudSelectValue = form.cloudMode ?? "local";
  // An older host drops the fallback without an error, so it is offered only where it is kept.
  const showFallbackField =
    botFeatures.fallbackModel === true || form.fallbackModelSelection !== null;

  const limitTrimmed = form.limit.trim();
  const parsedLimit = limitTrimmed ? Number(limitTrimmed) : null;
  const limitInvalid =
    parsedLimit !== null && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1);
  const missingRequired =
    openingScratch ||
    !form.name.trim() ||
    !form.instructions.trim() ||
    !projects.some((project) => project.id === selectedProjectId) ||
    activeSelection === null;
  const modeDenial = managedRuntimeModeDenial(
    environment?.serverConfig?.managedPolicy,
    form.runtimeMode,
  );

  const timeZone = tasksQuery.data?.timeZone;
  const resolvedTitles = new Map<ScheduledTaskId, string>();
  for (const trigger of triggers) {
    resolvedTitles.set(
      trigger.id,
      resolveBotTriggerTitle(trigger, triggers, {
        nowMs,
        timeZone,
        locale,
        timestampFormat,
        resolve: messages,
      }),
    );
  }
  const invalidTriggerError = validateDirtyBotTriggerDrafts(triggers, {
    offersOnce,
    webhookDenial,
    requiresSignature: form.runtimeMode === "full-access",
    nowMs,
    resolve: messages,
  });

  const failureByTriggerId = new Map(
    partialFailures.map((failure) => [failure.triggerId, failure] as const),
  );

  const addSkillName = (raw: string) => {
    const next = normalizeBotSkills([...form.skills, raw]);
    if (next.length !== form.skills.length) {
      setForm((current) => ({ ...current, skills: next }));
      commitDraftState({ botDirty: true, botSaveError: null, skillInput: "" });
      return;
    }
    commitDraftState({ skillInput: "" });
  };

  const removeSkillName = (name: string) => {
    updateForm({
      skills: form.skills.filter((item) => item.toLowerCase() !== name.toLowerCase()),
    });
  };

  const openTriggerDraft = (index: number) => {
    const draft =
      index < 0
        ? createEmptyBotTriggerDraft(randomUUID, { mode: "interval", nowMs })
        : triggers[index]!;
    commitDraftState({ activeTrigger: { index, draft } });
  };

  if (activeTrigger !== null) {
    const liveTask =
      tasksQuery.data?.tasks.find((task) => task.id === activeTrigger.draft.id) ?? null;
    return (
      <BotTriggerDraftEditor
        environmentId={environmentId}
        botName={form.name}
        environmentLabel={environment?.label ?? gt`Unavailable environment`}
        botEnabled={form.enabled}
        isCloudBot={form.cloudMode !== undefined}
        initialDraft={activeTrigger.draft}
        isNew={activeTrigger.index < 0}
        liveTask={liveTask}
        timeZone={timeZone}
        offersOnce={offersOnce || activeTrigger.draft.persisted}
        webhookDenial={webhookDenial}
        fullAccess={form.runtimeMode === "full-access"}
        disabled={saving}
        submitLabel={activeTrigger.index < 0 ? gt`Add trigger` : gt`Done`}
        onCancel={() => commitDraftState({ activeTrigger: null })}
        onRemove={
          activeTrigger.index >= 0
            ? () => {
                const target = triggers[activeTrigger.index];
                if (!target) {
                  commitDraftState({ activeTrigger: null });
                  return;
                }
                const nextTriggers = triggers.filter((item) => item.id !== target.id);
                const nextRemovedTriggers =
                  target.persisted && !removedTriggers.some((item) => item.id === target.id)
                    ? [
                        ...removedTriggers,
                        {
                          id: target.id,
                          title:
                            resolvedTitles.get(target.id) ?? (target.name.trim() || gt`Trigger`),
                        },
                      ]
                    : removedTriggers;
                const nextPartialFailures = partialFailures.filter(
                  (failure) => failure.triggerId !== target.id,
                );
                commitDraftState({
                  triggers: nextTriggers,
                  removedTriggers: nextRemovedTriggers,
                  partialFailures: nextPartialFailures,
                  activeTrigger: null,
                });
              }
            : undefined
        }
        onApply={(updated) => {
          const marked: BotTriggerDraft = {
            ...updated,
            dirty:
              activeTrigger.index < 0 || updated.legacySubMinuteInterval ? true : updated.dirty,
          };
          const nextTriggers =
            activeTrigger.index < 0
              ? [...triggers, marked]
              : triggers.map((item, idx) => (idx === activeTrigger.index ? marked : item));
          const nextPartialFailures = partialFailures.filter(
            (failure) => failure.triggerId !== marked.id,
          );
          commitDraftState({
            triggers: nextTriggers,
            partialFailures: nextPartialFailures,
            activeTrigger: null,
          });
        }}
      />
    );
  }

  const triggerFailureRow = (failure: EditorTriggerFailure): BotTriggerSaveFailure => ({
    triggerId: failure.triggerId,
    title: failure.title || gt`Trigger`,
    action: failure.action,
    message: triggerFailureText(gt, failure, environment?.label ?? ""),
  });

  /**
   * Sends a stored trigger plan once and folds its answers into the given editor state. A plan
   * with unanswered or held steps stays stored, so the next save resends the same operations.
   */
  const runTriggerPlan = async (
    run: { readonly planId: string; readonly sent: PendingTriggerPlan["sent"] },
    current: {
      readonly triggers: ReadonlyArray<BotTriggerDraft>;
      readonly removed: BotEditorDraftState["removedTriggers"];
      readonly revisions: ReadonlyMap<ScheduledTaskId, number>;
      readonly botRevision: number | undefined;
    },
    reconcile: (draft: BotTriggerDraft) => BotTriggerDraft,
  ) => {
    const destination = botMutationDestination({
      environmentId,
      connected,
      canMutate: canMutateBot,
      catalog: tasksQuery.data ?? undefined,
    });
    const store = browserBotMutationStore();
    const progress = await runMutation(run.planId, [destination]);
    const outcomes: EditorTriggerOutcome[] =
      progress !== null
        ? editorTriggerOutcomes(progress, [destination])
        : // Retried or discarded elsewhere: nothing here is known to be saved.
          [...run.sent.keys()].map((triggerId) => ({
            kind: "failed",
            triggerId,
            action: run.sent.get(triggerId)?.draft === undefined ? "delete" : "upsert",
            failure: "unconfirmed",
            message: "",
            hold: null,
          }));
    const settled = settleEditorTriggers({
      triggers: current.triggers,
      removed: current.removed,
      revisions: current.revisions,
      botRevision: current.botRevision,
      sent: run.sent,
      outcomes,
      reconcile,
    });
    // A plan being retried from Settings › Bots stays this editor's to resolve next time.
    const unconfirmed =
      progress !== null
        ? settled.failures.some((failure) => failure.failure === "unconfirmed")
        : store.getSnapshot().has(run.planId);
    if (!unconfirmed) await store.discard(run.planId).catch(() => undefined);
    return { ...settled, pending: unconfirmed ? run : null };
  };

  const submit = async () => {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      !connected ||
      tasksQuery.data === null ||
      botBlocked
    ) {
      return;
    }
    if (missingRequired || activeSelection === null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: messages(incompleteBot),
        }),
      );
      return;
    }
    if (limitInvalid) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Maximum run time (minutes)`,
          description: gt`Enter a positive whole number.`,
        }),
      );
      return;
    }
    if (modeDenial) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Approval mode`,
          description: modeDenial,
        }),
      );
      return;
    }
    if (invalidTriggerError) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Trigger`,
          description: invalidTriggerError,
        }),
      );
      return;
    }
    const guarded = triggerWrites === "guarded";
    if (
      (triggerWrites === "denied" || triggerWrites === "waiting") &&
      (pendingTriggerPlan !== null ||
        removedTriggers.length > 0 ||
        triggers.some((draft) => draft.dirty))
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Trigger`,
          description:
            triggerWrites === "denied"
              ? gt`You can't change this Bot's triggers on ${{ host: environment?.label ?? "" }}.`
              : gt`Still loading this Bot's triggers. Try again in a moment.`,
        }),
      );
      return;
    }

    const baseUpsertForBot: ScheduledTaskUpsertInput = {
      title: form.name.trim(),
      prompt: form.instructions.trim(),
      enabled: form.enabled,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: selectedProjectId as ProjectId,
      threadId: null,
      threadMode: form.threadMode,
      workspaceStrategy: { type: "root" },
      modelSelection: activeSelection,
      runtimeMode: form.runtimeMode,
      interactionMode: form.interactionMode,
    };
    const botPayload = saveBot(
      {
        bot: persistedBot,
        limit: form.limit,
        autoSettle: form.autoSettle,
        scheduling: form.scheduling,
        skills: form.skills,
        cloudMode: form.cloudMode,
        notifications: form.notifications,
        avatarDescription: form.avatarDescription,
        mcpToolEnabled: form.mcpToolEnabled,
        mcpToolName: form.mcpToolName,
        mcpToolDescription: form.mcpToolDescription,
        fallbackModelSelection: form.fallbackModelSelection,
      },
      baseUpsertForBot,
      () => form.id,
      botFeatures,
    );
    if (!botPayload) return;

    const botToSave: UltraBotWithFeatures = botPayload.bot;
    const clampedTriggerRuntime =
      clampManagedRuntimeMode(environment?.serverConfig?.managedPolicy, botToSave.runtimeMode) ??
      botToSave.runtimeMode;
    const savedScheduleById = new Map<ScheduledTaskId, ScheduledTaskUpsertSchedule>();
    const savedTitleById = new Map<ScheduledTaskId, string>();
    const reconcileSaved = (item: BotTriggerDraft) =>
      reconcileSavedBotTriggerDraft(
        item,
        savedScheduleById.get(item.id),
        savedTitleById.get(item.id),
      );
    const liveTasksById = new Map(
      (tasksQuery.data?.tasks ?? []).map((task) => [task.id, task] as const),
    );
    const prepareTriggers = (drafts: ReadonlyArray<BotTriggerDraft>) => {
      const prepared: Array<{
        readonly draft: BotTriggerDraft;
        readonly title: string;
        readonly input: ScheduledTaskUpsertInput;
      }> = [];
      for (const draft of drafts) {
        if (!draft.dirty) continue;
        const title = resolvedTitles.get(draft.id) ?? (draft.name.trim() || gt`Trigger`);
        const liveTask = liveTasksById.get(draft.id) ?? null;
        const signatureResolution = resolveBotTriggerWebhookSignatureConflict(draft, liveTask);
        if (signatureResolution.kind === "conflict") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Trigger`,
              description: gt`Another device enabled webhook signature verification for "${{ title }}". Reopen it to review before saving.`,
            }),
          );
          return null;
        }
        const input = buildBotTriggerUpsertInput({
          bot: botToSave,
          draft,
          title,
          creationSource: "web",
          offersThreadModes,
          runtimeMode: clampedTriggerRuntime,
          liveTask,
        });
        if (!input) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Trigger`,
              description: gt`Fix "${{ title }}" before saving.`,
            }),
          );
          return null;
        }
        savedScheduleById.set(draft.id, input.schedule);
        savedTitleById.set(draft.id, title);
        prepared.push({ draft, title, input });
      }
      return prepared;
    };
    if (prepareTriggers(triggers) === null) return;

    submissionPending.current = true;
    commitDraftState({ botSaveError: null }, true);

    let currentTriggers = triggers;
    let currentRemoved = removedTriggers;
    let revisions = triggerRevisions;
    let botRevision = pinnedBotRevision;
    let carriedFailures: EditorTriggerFailure[] = [];
    // An earlier save left steps unanswered: resolve them with their own operations first, before
    // the Bot itself changes, so nothing acknowledged is sent again.
    if (guarded && pendingTriggerPlan !== null) {
      const resolved = await runTriggerPlan(
        pendingTriggerPlan,
        { triggers, removed: removedTriggers, revisions, botRevision },
        reconcileSaved,
      );
      currentTriggers = resolved.triggers;
      currentRemoved = resolved.removed;
      revisions = resolved.revisions;
      botRevision = resolved.botRevision;
      carriedFailures = resolved.failures;
      setTriggerRevisions(revisions);
      setPinnedBotRevision(botRevision);
      setPendingTriggerPlan(resolved.pending);
      if (resolved.pending !== null) {
        submissionPending.current = false;
        commitDraftState(
          {
            triggers: currentTriggers,
            removedTriggers: currentRemoved,
            partialFailures: carriedFailures.map(triggerFailureRow),
          },
          false,
        );
        return;
      }
    }
    const preparedTriggers = prepareTriggers(currentTriggers);
    if (preparedTriggers === null) {
      submissionPending.current = false;
      commitDraftState(
        {
          triggers: currentTriggers,
          removedTriggers: currentRemoved,
          partialFailures: carriedFailures.map(triggerFailureRow),
        },
        false,
      );
      return;
    }

    // Plan before anything is written, so a trigger this editor cannot target safely stops the save.
    const botWillSave = persistedBot === null || botDirty;
    const carried = new Set(carriedFailures.map((failure) => failure.triggerId));
    const sent = new Map<
      ScheduledTaskId,
      { readonly draft?: BotTriggerDraft; readonly title: string }
    >();
    const triggerPlan = guarded
      ? planEditorTriggers({
          planId: randomUUID(),
          environmentId,
          bot: botToSave,
          expectedBotRevision: botWillSave ? undefined : botRevision,
          revisions,
          saves: preparedTriggers
            .filter(({ draft }) => !carried.has(draft.id))
            .map(({ draft, title, input }) => {
              sent.set(draft.id, { draft, title });
              return {
                triggerId: draft.id,
                title,
                persisted: draft.persisted,
                trigger: triggerDefinitionOf(input),
              };
            }),
          removals: currentRemoved
            .filter((entry) => !carried.has(entry.id))
            .map((entry) => {
              sent.set(entry.id, { title: entry.title });
              return { triggerId: entry.id, title: entry.title };
            }),
          newOperationId: randomUUID,
        })
      : null;
    if (triggerPlan?.kind === "stale" || triggerPlan?.kind === "invalid") {
      submissionPending.current = false;
      commitDraftState(
        {
          triggers: currentTriggers,
          removedTriggers: currentRemoved,
          partialFailures: carriedFailures.map(triggerFailureRow),
        },
        false,
      );
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Trigger`,
          description:
            triggerPlan.kind === "stale"
              ? gt`"${{ title: triggerPlan.title }}" changed since you opened this Bot. Close and reopen it to see the latest.`
              : gt`These trigger changes can't be sent as entered.`,
        }),
      );
      return;
    }

    const selectedGroup = scopeGroups.find((group) =>
      group.memberProjects.some(
        (member) => member.environmentId === environmentId && member.id === selectedProjectId,
      ),
    );
    const resolveProjectForEnvironment = (
      targetEnvironmentId: EnvironmentId,
      fallback?: ProjectId,
    ): ProjectId | null => {
      if (targetEnvironmentId === environmentId) return selectedProjectId as ProjectId;
      if (initialBot && selectedProjectId === initialBot.projectId && fallback) return fallback;
      const groupedMember = selectedGroup?.memberProjects.find(
        (member) => member.environmentId === targetEnvironmentId,
      );
      if (groupedMember) return groupedMember.id;
      if (fallback) return fallback;
      const envProjects = allProjects.filter(
        (project) => project.environmentId === targetEnvironmentId && project.archivedAt == null,
      );
      return (
        (defaultScheduledTaskProjectId(projectsOn(targetEnvironmentId), scope) as ProjectId | "") ||
        envProjects[0]?.id ||
        null
      );
    };

    let nextTriggers = currentTriggers;
    let nextRemovedTriggers = currentRemoved;
    let failures: BotTriggerSaveFailure[] = carriedFailures.map(triggerFailureRow);
    let unconfirmed = false;
    const sendTriggerPlan = async () => {
      if (triggerPlan?.kind !== "planned") return;
      const store = browserBotMutationStore();
      let stored = true;
      try {
        await store.begin(startBotMutationProgress(triggerPlan.plan), triggerPlan.credentials);
      } catch {
        stored = false;
      }
      if (stored) {
        const run = { planId: triggerPlan.plan.planId, sent };
        const settled = await runTriggerPlan(
          run,
          { triggers: currentTriggers, removed: currentRemoved, revisions, botRevision },
          reconcileSaved,
        );
        nextTriggers = settled.triggers;
        nextRemovedTriggers = settled.removed;
        setTriggerRevisions(settled.revisions);
        setPinnedBotRevision(settled.botRevision);
        setPendingTriggerPlan(settled.pending);
        unconfirmed = settled.pending !== null;
        failures = [...failures, ...settled.failures.map(triggerFailureRow)];
      } else {
        failures = [
          ...failures,
          ...[...sent].map(([triggerId, entry]) => ({
            triggerId,
            title: entry.title,
            action: entry.draft === undefined ? ("delete" as const) : ("upsert" as const),
            message: gt`Progress could not be saved on this device, so nothing was sent.`,
          })),
        ];
      }
    };
    const showUnconfirmed = () =>
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Change not confirmed yet`,
          description: gt`It is kept on this device. Click Retry save, or retry it from Settings › Bots.`,
        }),
      );

    // The host refuses full access while a webhook is unsigned, so sign it before raising.
    const raisesToFullAccess = raisesBotToFullAccess(persistedBot, botToSave);
    if (guarded && raisesToFullAccess) {
      await sendTriggerPlan();
      if (failures.length > 0) {
        submissionPending.current = false;
        commitDraftState(
          {
            triggers: nextTriggers,
            removedTriggers: nextRemovedTriggers,
            partialFailures: failures,
          },
          false,
        );
        if (unconfirmed) showUnconfirmed();
        return;
      }
    }

    const execution = await executeBotSave({
      botPersisted: persistedBot !== null,
      botDirty,
      raisesToFullAccess,
      saveBot: async (create): Promise<BotOperationOutcome> => {
        const saveTargets: ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly id: string;
          readonly projectId: ProjectId;
        }> =
          !create && initialTargets && initialTargets.length > 1
            ? initialTargets
                .filter((target) =>
                  readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope),
                )
                .map((target) => ({
                  environmentId: target.environmentId,
                  id: target.bot.id,
                  projectId:
                    resolveProjectForEnvironment(target.environmentId, target.bot.projectId) ??
                    target.bot.projectId,
                }))
            : create && applyToAllEnvironments && connectedEnvironments.length > 1
              ? connectedEnvironments.flatMap((entry) => {
                  if (
                    !readEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope) ||
                    needsBotHostUpdate(entry.serverConfig?.environment)
                  ) {
                    return [];
                  }
                  const targetProjectId = resolveProjectForEnvironment(entry.environmentId);
                  return targetProjectId
                    ? [
                        {
                          environmentId: entry.environmentId,
                          id: botToSave.id,
                          projectId: targetProjectId,
                        },
                      ]
                    : [];
                })
              : [{ environmentId, id: botToSave.id, projectId: botToSave.projectId }];
        const results = await Promise.all(
          saveTargets.map((target) =>
            botCommand({
              environmentId: target.environmentId,
              input: {
                type: "save",
                create,
                bot: {
                  ...botToSave,
                  id: target.id,
                  projectId: target.projectId,
                },
              },
            }),
          ),
        );
        const failed = results.find((res) => res._tag === "Failure");
        if (!failed) return { ok: true };
        return {
          ok: false,
          error: isAtomCommandInterrupted(failed)
            ? gt`Save was interrupted.`
            : String(squashAtomCommandFailure(failed)),
        };
      },
      // Current hosts take trigger changes as revision-checked steps below; only older hosts
      // keep the unchecked upsert and delete.
      triggers: guarded ? [] : preparedTriggers,
      removedTriggers: guarded ? [] : currentRemoved,
      upsertTrigger: async (input): Promise<BotOperationOutcome> => {
        const res = await upsertTask({ environmentId, input });
        if (res._tag === "Success") return { ok: true };
        return {
          ok: false,
          error: isAtomCommandInterrupted(res)
            ? gt`Save was interrupted.`
            : String(squashAtomCommandFailure(res)),
        };
      },
      deleteTrigger: async (id): Promise<BotOperationOutcome> => {
        const res = await deleteTask({ environmentId, input: { id } });
        if (res._tag === "Success") return { ok: true };
        return {
          ok: false,
          error: isAtomCommandInterrupted(res)
            ? gt`Removal was interrupted.`
            : String(squashAtomCommandFailure(res)),
        };
      },
    });

    const nextBotDirty = execution.botSaved ? false : botDirty;
    if (execution.botSaved) {
      setPersistedBot(botToSave);
      // This editor's own Bot save raised the revision to one it cannot read back.
      botRevision = undefined;
      setPinnedBotRevision(undefined);
    }
    if (!guarded) {
      const savedSet = new Set(execution.savedTriggerIds);
      nextTriggers = currentTriggers.map((item) =>
        savedSet.has(item.id) ? reconcileSaved(item) : item,
      );
      const deletedSet = new Set(execution.deletedTriggerIds);
      nextRemovedTriggers = currentRemoved.filter((item) => !deletedSet.has(item.id));
      failures = [...failures, ...execution.failures];
    }
    if (execution.botError !== null) {
      submissionPending.current = false;
      commitDraftState(
        {
          botDirty: nextBotDirty,
          botSaveError: execution.botError,
          triggers: nextTriggers,
          removedTriggers: nextRemovedTriggers,
          partialFailures: failures,
        },
        false,
      );
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: execution.botError,
        }),
      );
      return;
    }

    if (guarded && !raisesToFullAccess) await sendTriggerPlan();

    submissionPending.current = false;
    commitDraftState(
      {
        botDirty: nextBotDirty,
        botSaveError: null,
        triggers: nextTriggers,
        removedTriggers: nextRemovedTriggers,
        partialFailures: failures,
      },
      false,
    );
    if (failures.length > 0) {
      if (unconfirmed) showUnconfirmed();
      return;
    }
    const designRequest = avatarDesignRequest(initialBot, form.avatarDescription);
    if (designRequest)
      void requestAvatarDesign(
        botToSave.id,
        messages(msg`Update your avatar: ${{ description: designRequest }}`),
      );
    onClose();
  };

  // The Bot designs the new appearance in its own chat, where its four options appear.
  const requestAvatarDesign = async (botId: string, text: string) => {
    const result = await botCommand({ environmentId, input: botMessage(botId, text) });
    toastManager.add(
      stackedThreadToast(
        result._tag === "Success"
          ? {
              type: "success",
              title: gt`Bots`,
              description: gt`Four avatar options are being drawn in the Bot's chat.`,
            }
          : {
              type: "error",
              title: gt`Bots`,
              description: botMessageFailure(squashAtomCommandFailure(result), messages),
            },
      ),
    );
  };
  const resetAvatar = async () => {
    if (!initialBot) return;
    const result = await botCommand({
      environmentId,
      input: { type: "avatar", id: initialBot.id, change: { action: "reset" } },
    });
    if (result._tag === "Success") updateForm({ avatarDescription: "" });
    else
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
  };

  const selectedModelDisplay =
    activeEntry?.models.find((m) => m.slug === activeModel)?.name ?? activeModel;
  const traitSummary = (activeSelection?.options ?? [])
    .map((option) => String(option.value))
    .filter(Boolean);
  const projectSummary = selectedProject?.isScratch
    ? gt`No project`
    : (selectedProject?.title ?? gt`No project`);
  const runSettingsSummary = [
    selectedModelDisplay,
    ...traitSummary,
    messages(APPROVAL_LABELS[form.runtimeMode]),
    projectSummary,
    ...(form.cloudMode ? [messages(botCloudModeLabels[form.cloudMode])] : []),
    ...(form.skills.length > 0
      ? [
          gt`${plural(
            { count: form.skills.length },
            {
              one: part`${{ count: form.skills.length }} skill`,
              other: part`${{ count: form.skills.length }} skills`,
            },
          )}`,
        ]
      : []),
  ]
    .filter(Boolean)
    .join(" · ");

  const needsTaskPermission =
    triggers.some((trigger) => trigger.dirty) ||
    removedTriggers.length > 0 ||
    pendingTriggerPlan !== null;
  const saveDisabled =
    !canOperateBot ||
    (needsTaskPermission && (!canOperateTasks || triggerWrites === "denied")) ||
    saving ||
    !connected ||
    !tasksQuery.data ||
    botBlocked ||
    missingRequired ||
    limitInvalid ||
    modeDenial !== undefined ||
    invalidTriggerError !== null;

  const recap = botBlocked
    ? gt`Choose a compatible host`
    : !form.name.trim() || !form.instructions.trim()
      ? gt`Enter a name and standing instructions`
      : limitInvalid
        ? gt`Enter a positive whole run time`
        : modeDenial
          ? modeDenial
          : invalidTriggerError
            ? invalidTriggerError
            : partialFailures.length > 0
              ? gt`Retry remaining trigger changes`
              : !form.enabled
                ? gt`Save as paused`
                : triggers.length > 0
                  ? gt`${plural(
                      { count: triggers.length },
                      {
                        one: part`Save Bot with ${{ count: triggers.length }} trigger`,
                        other: part`Save Bot with ${{ count: triggers.length }} triggers`,
                      },
                    )}`
                  : gt`On demand only`;

  return (
    <>
      <DialogHeader>
        <div className="flex items-start justify-between gap-3 pe-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="flex size-10 shrink-0 items-center justify-center rounded-xl text-white"
              style={{ backgroundColor: botColor(form.id) }}
            >
              <BotIcon className="size-5" />
            </span>
            <div className="min-w-0">
              <DialogTitle>{persistedBot ? gt`Edit Bot` : gt`New Bot`}</DialogTitle>
              <DialogDescription>
                <T>Standing instructions apply to every run.</T>
              </DialogDescription>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-1">
            <Label htmlFor="bot-editor-enabled">{form.enabled ? gt`Enabled` : gt`Paused`}</Label>
            <Switch
              id="bot-editor-enabled"
              disabled={saving || openingScratch}
              checked={form.enabled}
              onCheckedChange={(enabled) => updateForm({ enabled })}
            />
          </div>
        </div>
      </DialogHeader>

      <DialogPanel>
        <fieldset
          ref={editorFields}
          disabled={saving || openingScratch}
          className="min-w-0 space-y-5"
        >
          {!connected ? (
            <Alert variant="error" size="compact">
              <AlertCircleIcon />
              <AlertDescription>
                <T>Reconnect this environment before saving.</T>
              </AlertDescription>
            </Alert>
          ) : null}

          {botBlocked ? (
            <Alert variant="warning" size="compact">
              <AlertCircleIcon />
              <AlertDescription>{messages(botHostWarning)}</AlertDescription>
            </Alert>
          ) : null}

          {tasksQuery.error ? (
            <Alert variant="error" size="compact">
              <AlertCircleIcon />
              <AlertDescription>{tasksQuery.error}</AlertDescription>
            </Alert>
          ) : null}

          {unavailableNotice ? (
            <Alert variant="warning" size="compact">
              <AlertCircleIcon />
              <AlertDescription>{unavailableNotice}</AlertDescription>
            </Alert>
          ) : null}

          {botSaveError ? (
            <Alert variant="error" size="compact">
              <AlertCircleIcon />
              <AlertTitle>
                <T>Could not save Bot</T>
              </AlertTitle>
              <AlertDescription>{botSaveError}</AlertDescription>
            </Alert>
          ) : null}

          {partialFailures.length > 0 ? (
            <Alert variant="error" size="compact">
              <AlertCircleIcon />
              <AlertTitle>
                {gt`${plural(
                  { count: partialFailures.length },
                  {
                    one: part`Bot saved, but ${{ count: partialFailures.length }} trigger change failed`,
                    other: part`Bot saved, but ${{ count: partialFailures.length }} trigger changes failed`,
                  },
                )}`}
              </AlertTitle>
              <AlertDescription>
                <ul className="list-disc space-y-0.5 pl-4">
                  {partialFailures.map((failure) => (
                    <li key={`${failure.action}:${failure.triggerId}`}>
                      {failure.action === "delete"
                        ? gt`Remove "${{ title: failure.title }}": ${{ error: failure.message }}`
                        : gt`${{ title: failure.title }}: ${{ error: failure.message }}`}
                    </li>
                  ))}
                </ul>
                <p>
                  <T>Fix the trigger or click Retry save. The Bot will not be duplicated.</T>
                </p>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <BotField label={gt`Name`} htmlFor="bot-editor-name">
              <Input
                id="bot-editor-name"
                maxLength={60}
                placeholder={gt`Give your Bot a name`}
                value={form.name}
                onChange={(event) => updateForm({ name: event.target.value })}
              />
            </BotField>

            <BotField label={gt`Runs on`} htmlFor="bot-editor-environment">
              <Select
                value={
                  (persistedBot === null &&
                    applyToAllEnvironments &&
                    connectedEnvironments.length > 1) ||
                  (persistedBot !== null && (initialTargets?.length ?? 0) > 1)
                    ? ALL_ENVIRONMENTS_VALUE
                    : environmentId
                }
                disabled={persistedBot !== null || saving || openingScratch}
                onValueChange={(id) => {
                  if (persistedBot === null && id === ALL_ENVIRONMENTS_VALUE) {
                    setApplyToAllEnvironments(true);
                    return;
                  }
                  const next = connectedEnvironments.find((entry) => entry.environmentId === id);
                  if (!next) return;
                  setApplyToAllEnvironments(false);
                  setEnvironmentId(next.environmentId);
                  updateForm({
                    projectId: defaultScheduledTaskProjectId(projectsOn(next.environmentId), scope),
                    modelSelection: null,
                    fallbackModelSelection: null,
                    cloudMode: undefined,
                  });
                }}
              >
                <SelectTrigger id="bot-editor-environment" size="sm">
                  <SelectValue>
                    {(persistedBot === null &&
                      applyToAllEnvironments &&
                      connectedEnvironments.length > 1) ||
                    (persistedBot !== null && (initialTargets?.length ?? 0) > 1) ? (
                      <span className="flex items-center gap-2">
                        <LayersIcon aria-hidden className="size-4" />
                        {persistedBot !== null &&
                        (initialTargets?.length ?? 0) < connectedEnvironments.length
                          ? `${environment?.label ?? gt`Unavailable environment`} (+${(initialTargets?.length ?? 1) - 1})`
                          : gt`All environments`}
                      </span>
                    ) : (
                      <span className="flex items-center gap-2">
                        <EnvironmentMachineIcon
                          kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
                          className="size-4"
                        />
                        {environment?.label ?? gt`Unavailable environment`}
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {persistedBot === null && connectedEnvironments.length > 1 ? (
                    <SelectItem value={ALL_ENVIRONMENTS_VALUE} label={gt`All environments`}>
                      <span className="flex min-w-0 items-center gap-2">
                        <LayersIcon aria-hidden className="size-4" />
                        <span className="truncate">{gt`All environments`}</span>
                      </span>
                    </SelectItem>
                  ) : null}
                  {connectedEnvironments.map((entry) => {
                    const { secondary } = settingsScopeEnvironmentLabels(
                      entry,
                      connectedEnvironments,
                    );
                    return (
                      <SelectItem
                        key={entry.environmentId}
                        value={entry.environmentId}
                        label={entry.label}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <EnvironmentMachineIcon
                            kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                            className="size-4"
                          />
                          <span className="min-w-0">
                            <span className="block truncate">{entry.label}</span>
                            {secondary ? (
                              <span className="block max-w-72 truncate text-xs text-muted-foreground">
                                {secondary}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </BotField>
          </div>

          <BotField
            label={gt`Avatar description`}
            hint={gt`Saving a new one asks the Bot to draw four options in its chat`}
            htmlFor="bot-editor-avatar"
          >
            <div className="flex gap-2">
              <Input
                id="bot-editor-avatar"
                maxLength={512}
                placeholder={gt`Describe any character`}
                value={form.avatarDescription}
                onChange={(event) => updateForm({ avatarDescription: event.target.value })}
              />
              {initialBot?.avatar || initialBot?.avatarDraft ? (
                <Button type="button" size="sm" variant="outline" onClick={resetAvatar}>
                  <T>Reset avatar</T>
                </Button>
              ) : null}
            </div>
          </BotField>
          <BotField label={gt`Standing instructions`} htmlFor="bot-editor-instructions">
            <Textarea
              id="bot-editor-instructions"
              className="max-h-56 overflow-y-auto"
              placeholder={gt`What should this Bot do every time it wakes up?`}
              dir={markdownProseDirection(form.instructions)}
              value={form.instructions}
              onChange={(event) => updateForm({ instructions: event.target.value })}
            />
          </BotField>

          <section className="space-y-3 rounded-xl border border-border/70 bg-muted/20 p-3.5">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  <T>Triggers</T>
                </h3>
                {triggers.length > 0 ? <Badge variant="secondary">{triggers.length}</Badge> : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {triggers.length > 0 ? (
                  <T>Each trigger runs the Bot independently. You can also run it on demand.</T>
                ) : (
                  <T>On demand only. Add a trigger to run this Bot automatically.</T>
                )}
              </p>
            </div>

            {triggers.length > 0 ? (
              <div className="space-y-2">
                {triggers.map((trigger, index) => {
                  const title = resolvedTitles.get(trigger.id) ?? gt`Trigger`;
                  const liveTask =
                    tasksQuery.data?.tasks.find((task) => task.id === trigger.id) ?? null;
                  const forecast = computeBotTriggerForecast(trigger, {
                    nowMs,
                    timeZone,
                    count: 1,
                    locale,
                    timestampFormat,
                    offersOnce: offersOnce || trigger.persisted,
                    webhookDenial,
                    persistedNextRunAt: liveTask?.nextRunAt,
                    resolve: messages,
                  });
                  const firstRun = forecast.runs[0];
                  const hasCustomName = trigger.name.trim().length > 0;
                  const statusPart = !trigger.enabled
                    ? gt`Trigger off`
                    : !form.enabled
                      ? gt`Trigger on · waits until the Bot is enabled`
                      : trigger.mode === "webhook"
                        ? gt`When a request arrives`
                        : firstRun
                          ? gt`Next run ${{ when: formatUpcomingTimestamp(firstRun.toISOString(), timestampFormat, nowMs, trigger.mode === "fixed" ? timeZone : undefined, messages) }}`
                          : gt`Not scheduled`;
                  const detail =
                    trigger.mode === "webhook"
                      ? gt`Webhook · ${{ status: statusPart }}`
                      : hasCustomName
                        ? `${forecast.summary} · ${statusPart}`
                        : statusPart;
                  const triggerFailure = failureByTriggerId.get(trigger.id);

                  return (
                    <div
                      key={trigger.id}
                      className="flex items-center gap-3 rounded-lg border border-border/70 bg-background px-3 py-2.5"
                    >
                      <span
                        className={
                          trigger.mode === "webhook"
                            ? "flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground"
                            : "flex size-8 shrink-0 items-center justify-center rounded-lg bg-info/12 text-info-foreground"
                        }
                      >
                        <TriggerModeIcon mode={trigger.mode} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">{title}</p>
                        <p className="truncate text-xs text-muted-foreground">{detail}</p>
                        {trigger.assignment.trim() ? (
                          <p className="mt-0.5 truncate text-xs text-muted-foreground/80">
                            {trigger.assignment.trim()}
                          </p>
                        ) : null}
                        {trigger.dirty && forecast.error ? (
                          <p className="mt-0.5 text-xs text-destructive">{forecast.error}</p>
                        ) : triggerFailure ? (
                          <p className="mt-0.5 text-xs text-destructive">
                            {triggerFailure.message}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Switch
                          checked={trigger.enabled}
                          disabled={saving}
                          aria-label={gt`Enable ${{ title }}`}
                          onCheckedChange={(enabled) => {
                            commitDraftState({
                              triggers: triggers.map((item) =>
                                item.id === trigger.id ? { ...item, enabled, dirty: true } : item,
                              ),
                            });
                          }}
                        />
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          aria-label={gt`Edit ${{ title }}`}
                          onClick={() => openTriggerDraft(index)}
                        >
                          <T>Edit</T>
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full"
              onClick={() => openTriggerDraft(-1)}
            >
              <PlusIcon className="size-3.5" />
              <T>Add trigger</T>
            </Button>
          </section>

          <div className="rounded-xl border border-border/70 bg-muted/15">
            <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
              <CollapsibleTrigger className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs">
                <SlidersHorizontalIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="shrink-0 font-semibold text-foreground">
                  <T>Run settings</T>
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {runSettingsSummary}
                </span>
                <ChevronDownIcon
                  className={
                    advancedOpen
                      ? "size-4 shrink-0 rotate-180 text-muted-foreground transition-transform"
                      : "size-4 shrink-0 text-muted-foreground transition-transform"
                  }
                />
              </CollapsibleTrigger>
              {/* Unlike hidden, clip can't be scrolled by focus or scrollIntoView mid-expansion, which would carry an open menu off-screen. */}
              <CollapsiblePanel className="overflow-clip">
                <div className="space-y-4 border-t border-border/60 px-3.5 py-3.5">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <BotField label={gt`Project`} htmlFor="bot-editor-project">
                      <Select
                        value={selectedProjectId}
                        disabled={openingScratch}
                        onValueChange={(projectId) => {
                          if (projectId === "__scratch__") {
                            void chooseScratchProject();
                            return;
                          }
                          updateForm({ projectId: projectId ?? "" });
                        }}
                      >
                        <SelectTrigger size="sm" id="bot-editor-project">
                          <SelectValue
                            placeholder={gt`Select a project`}
                            dir={selectedProject ? textDirection(selectedProject.title) : undefined}
                          >
                            {openingScratch || selectedProject?.isScratch
                              ? gt`No project`
                              : selectedProject?.title}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {!projects.some((project) => project.isScratch) ? (
                            <SelectItem value="__scratch__">
                              <T>No project</T>
                            </SelectItem>
                          ) : null}
                          {projects.map((project) => (
                            <SelectItem key={project.id} value={project.id} label={project.title}>
                              <span className="block truncate">
                                {project.isScratch ? gt`No project` : project.title}
                              </span>
                              {allProjects.some(
                                (other) =>
                                  other.title === project.title &&
                                  (other.environmentId !== project.environmentId ||
                                    other.id !== project.id),
                              ) ? (
                                <span className="block max-w-72 truncate text-xs text-muted-foreground">
                                  {project.workspaceRoot}
                                </span>
                              ) : null}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </BotField>

                    <BotField label={gt`Approval mode`} htmlFor="bot-editor-approval">
                      <Select
                        value={form.runtimeMode}
                        onValueChange={(value) => {
                          if (value) updateForm({ runtimeMode: value as RuntimeMode });
                        }}
                      >
                        <SelectTrigger size="sm" id="bot-editor-approval">
                          <SelectValue>{messages(APPROVAL_LABELS[form.runtimeMode])}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {(Object.entries(APPROVAL_LABELS) as [RuntimeMode, string][]).map(
                            ([value, label]) => (
                              <SelectItem value={value} key={value}>
                                {messages(label)}
                              </SelectItem>
                            ),
                          )}
                        </SelectPopup>
                      </Select>
                    </BotField>
                  </div>

                  <BotField label={gt`Model`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ProviderModelPicker
                        environmentId={environmentId}
                        disabled={saving || !connected}
                        activeInstanceId={activeInstanceId}
                        model={activeModel}
                        lockedProvider={null}
                        instanceEntries={instanceEntries}
                        modelOptionsByInstance={modelOptionsByInstance}
                        isComposerOwned={false}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        onInstanceModelChange={(instanceId, model) => {
                          if (
                            instanceId === activeSelection?.instanceId &&
                            model === activeSelection.model
                          ) {
                            return;
                          }
                          updateForm({ modelSelection: createModelSelection(instanceId, model) });
                        }}
                      />
                      {activeSelection && activeEntry ? (
                        <TraitsPicker
                          provider={activeEntry.driverKind}
                          models={activeEntry.models}
                          model={activeModel}
                          modelOptions={activeSelection.options ?? []}
                          allowPromptInjectedEffort={false}
                          includePlanAgent={selectsPlanAgent(activeSelection.options)}
                          disabled={saving || !connected}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          onModelOptionsChange={(options) =>
                            updateForm({
                              modelSelection: createModelSelection(
                                activeInstanceId,
                                activeModel,
                                options,
                              ),
                            })
                          }
                        />
                      ) : null}
                    </div>
                  </BotField>

                  {showFallbackField && shownFallback ? (
                    <BotField
                      label={gt`Fallback model`}
                      hint={gt`Used when the Bot's model can't run.`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <ProviderModelPicker
                          environmentId={environmentId}
                          disabled={saving || !connected}
                          activeInstanceId={shownFallback.instanceId}
                          model={shownFallback.model}
                          lockedProvider={null}
                          instanceEntries={instanceEntries}
                          modelOptionsByInstance={getCustomModelOptionsByInstance(
                            settings,
                            providers,
                            shownFallback.instanceId,
                            shownFallback.model,
                          )}
                          isComposerOwned={false}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          triggerAriaLabel={gt`Fallback model`}
                          {...(form.fallbackModelSelection === null
                            ? { triggerLabel: gt({ context: "no fallback model" })`None` }
                            : {})}
                          onInstanceModelChange={(instanceId, model) =>
                            updateForm({
                              fallbackModelSelection: pickModelSelection(
                                form.fallbackModelSelection,
                                instanceId,
                                model,
                              ),
                            })
                          }
                        />
                        {form.fallbackModelSelection && fallbackEntry ? (
                          <TraitsPicker
                            provider={fallbackEntry.driverKind}
                            models={fallbackEntry.models}
                            model={form.fallbackModelSelection.model}
                            modelOptions={form.fallbackModelSelection.options ?? []}
                            allowPromptInjectedEffort={false}
                            includePlanAgent={selectsPlanAgent(form.fallbackModelSelection.options)}
                            disabled={saving || !connected}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            onModelOptionsChange={(options) =>
                              updateForm({
                                fallbackModelSelection: createModelSelection(
                                  shownFallback.instanceId,
                                  shownFallback.model,
                                  options,
                                ),
                              })
                            }
                          />
                        ) : null}
                        {form.fallbackModelSelection ? (
                          <SettingResetButton
                            ariaLabel={gt`Clear fallback model`}
                            tooltip={gt`Clear fallback model`}
                            disabled={saving || !connected}
                            onClick={() => updateForm({ fallbackModelSelection: null })}
                          />
                        ) : null}
                      </div>
                    </BotField>
                  ) : null}

                  <BotField label={gt`Conversation`} htmlFor="bot-editor-conversation">
                    <Select
                      value={form.threadMode}
                      onValueChange={(value) => {
                        if (!value) return;
                        const nextMode = value as ScheduledTaskThreadMode;
                        const matchesDefault =
                          form.autoSettle === (form.threadMode === "new_thread");
                        updateForm({
                          threadMode: nextMode,
                          ...(matchesDefault ? { autoSettle: nextMode === "new_thread" } : {}),
                        });
                      }}
                    >
                      <SelectTrigger size="sm" id="bot-editor-conversation">
                        <SelectValue>{messages(THREAD_MODE_LABELS[form.threadMode])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                          (mode) => (
                            <SelectItem value={mode} key={mode}>
                              {messages(THREAD_MODE_LABELS[mode])}
                            </SelectItem>
                          ),
                        )}
                      </SelectPopup>
                    </Select>
                  </BotField>

                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 px-3 py-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <Label htmlFor="bot-editor-auto-settle">{gt`Auto-settle after run`}</Label>
                      <p className="text-2xs text-muted-foreground">
                        {gt`Move completed runs to Settled automatically. Failed or interrupted runs stay active.`}
                      </p>
                    </div>
                    <Switch
                      id="bot-editor-auto-settle"
                      checked={form.autoSettle}
                      onCheckedChange={(checked) => updateForm({ autoSettle: Boolean(checked) })}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <BotField label={gt`Maximum run time (minutes)`} htmlFor="bot-editor-limit">
                        <Input
                          id="bot-editor-limit"
                          type="number"
                          nativeInput
                          min={1}
                          placeholder={gt`No limit`}
                          value={form.limit}
                          onChange={(event) => updateForm({ limit: event.target.value })}
                        />
                      </BotField>

                      <BotField
                        label={gt`Schedules the Bot can manage`}
                        htmlFor="bot-editor-scheduling"
                      >
                        <Select
                          value={form.scheduling}
                          onValueChange={(value) => {
                            if (value) updateForm({ scheduling: value as UltraBot["scheduling"] });
                          }}
                        >
                          <SelectTrigger size="sm" id="bot-editor-scheduling">
                            <SelectValue>{messages(schedulingLabels[form.scheduling])}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="disabled">
                              <T>Disabled</T>
                            </SelectItem>
                            <SelectItem value="self">
                              <T>Manage Self</T>
                            </SelectItem>
                            <SelectItem value="all">
                              <T>Manage All</T>
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      </BotField>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <T>
                        These permissions control what the Bot can schedule. You can always set its
                        triggers here.
                      </T>
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <BotField
                      label={gt`Mobile push notifications`}
                      htmlFor="bot-editor-notifications"
                    >
                      <Select
                        value={form.notifications}
                        onValueChange={(value) => {
                          if (value === "attention" || value === "all" || value === "off") {
                            updateForm({ notifications: value });
                          }
                        }}
                      >
                        <SelectTrigger size="sm" id="bot-editor-notifications">
                          <SelectValue>
                            {messages(botNotificationLabels[form.notifications])}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="attention">
                            {messages(botNotificationLabels.attention)}
                          </SelectItem>
                          <SelectItem value="all">{messages(botNotificationLabels.all)}</SelectItem>
                          <SelectItem value="off">{messages(botNotificationLabels.off)}</SelectItem>
                        </SelectPopup>
                      </Select>
                    </BotField>
                    <p className="text-xs text-muted-foreground">
                      {form.notifications === "off" ? (
                        <T>Mute all mobile push alerts from this Bot.</T>
                      ) : form.notifications === "all" ? (
                        <T>Send mobile push alerts for every run, failure, and question.</T>
                      ) : (
                        <T>
                          Stay quiet on routine runs; alert on failures, questions, approvals, or
                          explicit Bot notifications.
                        </T>
                      )}
                    </p>
                  </div>

                  <div className="space-y-3 rounded-lg border border-border/70 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <Label htmlFor="bot-editor-mcp-tool">{gt`Expose as MCP tool`}</Label>
                        <p className="text-2xs text-muted-foreground">
                          {gt`Agents in your threads can start this Bot as a tool. Its answer comes back to the thread that asked.`}
                        </p>
                      </div>
                      <Switch
                        id="bot-editor-mcp-tool"
                        checked={form.mcpToolEnabled}
                        onCheckedChange={(checked) =>
                          updateForm({ mcpToolEnabled: Boolean(checked) })
                        }
                      />
                    </div>
                    {form.mcpToolEnabled ? (
                      <div className="space-y-3">
                        <BotField label={gt`Tool name`} htmlFor="bot-editor-mcp-tool-name">
                          <Input
                            id="bot-editor-mcp-tool-name"
                            maxLength={BOT_MCP_TOOL_NAME_MAX_CHARS}
                            placeholder={normalizeBotMcpToolName(form.name)}
                            value={form.mcpToolName}
                            onChange={(event) => updateForm({ mcpToolName: event.target.value })}
                          />
                        </BotField>
                        <BotField
                          label={gt`Tool description`}
                          htmlFor="bot-editor-mcp-tool-description"
                        >
                          <Input
                            id="bot-editor-mcp-tool-description"
                            maxLength={1024}
                            placeholder={gt`What the Bot does, for the agent choosing a tool`}
                            value={form.mcpToolDescription}
                            onChange={(event) =>
                              updateForm({ mcpToolDescription: event.target.value })
                            }
                          />
                        </BotField>
                        {form.threadMode === "continue" ? (
                          <p className="text-xs text-muted-foreground">
                            <T>
                              This Bot keeps one conversation, so calls from several agents share it
                              and run one after another.
                            </T>
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {showCloudField ? (
                    <div className="space-y-1.5">
                      <BotField label={gt`Cloudflare execution`} htmlFor="bot-editor-cloud">
                        <Select
                          value={cloudSelectValue}
                          onValueChange={(value) => {
                            if (value === "local") updateForm({ cloudMode: undefined });
                            else if (value === "pinned" || value === "any")
                              updateForm({ cloudMode: value });
                          }}
                        >
                          <SelectTrigger size="sm" id="bot-editor-cloud">
                            <SelectValue>
                              {messages(botCloudModeLabels[cloudSelectValue])}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="local">
                              {messages(botCloudModeLabels.local)}
                            </SelectItem>
                            {botFeatures.cloud || form.cloudMode === "pinned" ? (
                              <SelectItem value="pinned">
                                {messages(botCloudModeLabels.pinned)}
                              </SelectItem>
                            ) : null}
                            {botFeatures.cloud || form.cloudMode === "any" ? (
                              <SelectItem value="any">
                                {messages(botCloudModeLabels.any)}
                              </SelectItem>
                            ) : null}
                          </SelectPopup>
                        </Select>
                      </BotField>
                      <p className="text-xs text-muted-foreground">
                        {!botFeatures.cloud ? (
                          <T>
                            Cloudflare dispatch is not configured on this host. Switch to Local or
                            configure Cloudflare on the host.
                          </T>
                        ) : form.cloudMode === "pinned" ? (
                          <T>
                            Scheduled in the cloud and dispatched only to this host. Cloud webhooks
                            require the sender to be connected to Tailscale.
                          </T>
                        ) : form.cloudMode === "any" ? (
                          <T>
                            Scheduled in the cloud for any eligible online host. Another host needs
                            a matching copy of this Bot to run it. Ask Ultra to set one up. Cloud
                            webhooks require the sender to be connected to Tailscale.
                          </T>
                        ) : (
                          <T>Runs directly on this host while it is online.</T>
                        )}
                      </p>
                    </div>
                  ) : null}

                  {showSkillsField ? (
                    <div className="space-y-2">
                      <BotField
                        label={gt`Assigned skills`}
                        hint={gt`Optional`}
                        htmlFor="bot-editor-skill-input"
                      >
                        {form.skills.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {form.skills.map((skillName) => (
                              <Badge key={skillName} variant="secondary">
                                <BookOpenIcon className="size-3" />
                                <span>{skillName}</span>
                                {botFeatures.skills ? (
                                  <button
                                    type="button"
                                    aria-label={gt`Remove skill ${{ skill: skillName }}`}
                                    className="ml-0.5 inline-flex items-center rounded-sm hover:text-foreground"
                                    onClick={() => removeSkillName(skillName)}
                                  >
                                    <XIcon className="size-3" />
                                  </button>
                                ) : null}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                        {botFeatures.skills ? (
                          <div className="flex items-center gap-2">
                            <div className="grid min-w-0 flex-1 grid-cols-1">
                              <Input
                                id="bot-editor-skill-input"
                                placeholder={gt`Add a skill name`}
                                disabled={form.skills.length >= MAX_BOT_SKILLS}
                                value={skillInput}
                                onChange={(event) =>
                                  commitDraftState({ skillInput: event.target.value })
                                }
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" && skillInput.trim()) {
                                    event.preventDefault();
                                    addSkillName(skillInput);
                                  }
                                }}
                              />
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={!skillInput.trim() || form.skills.length >= MAX_BOT_SKILLS}
                              onClick={() => addSkillName(skillInput)}
                            >
                              <PlusIcon className="size-3.5" />
                              <T>Add</T>
                            </Button>
                          </div>
                        ) : null}
                      </BotField>
                      {botFeatures.skills && unselectedAvailableSkills.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {unselectedAvailableSkills.slice(0, 12).map((skill) => (
                            <Button
                              key={skill.name}
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={form.skills.length >= MAX_BOT_SKILLS}
                              onClick={() => addSkillName(skill.name)}
                            >
                              <PlusIcon className="size-3" />
                              {skill.name}
                            </Button>
                          ))}
                        </div>
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Explicitly ask this Bot to use these skills on every run. Does not change
                          tool permissions.
                        </T>
                      </p>
                    </div>
                  ) : null}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </fieldset>
      </DialogPanel>

      <DialogFooter className="flex-wrap items-center justify-between">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{recap}</span>
        <div className="flex items-center gap-2">
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={saveDisabled} onClick={() => void submit()}>
            {partialFailures.length > 0 ? <T>Retry save</T> : <T>Save Bot</T>}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

/** Standalone quick-add / edit dialog for a single trigger owned by an existing Bot. */
export function BotTriggerDialog({
  environmentId,
  bot,
  task,
  openedBotRevision,
  onUnsavedChangesChange,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  readonly task: ScheduledTask | null;
  /** The Bot's revision when the dialog opened; the write is pinned to it. */
  readonly openedBotRevision?: number | undefined;
  readonly onUnsavedChangesChange?: ((dirty: boolean) => void) | undefined;
  readonly onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <BotTriggerDialogForm
          environmentId={environmentId}
          bot={bot}
          task={task}
          openedBotRevision={openedBotRevision}
          saving={saving}
          onSavingChange={setSaving}
          onUnsavedChangesChange={onUnsavedChangesChange}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function BotTriggerDialogForm({
  environmentId,
  bot,
  task,
  openedBotRevision,
  saving,
  onSavingChange: setSaving,
  onUnsavedChangesChange,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  readonly task: ScheduledTask | null;
  readonly openedBotRevision: number | undefined;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onUnsavedChangesChange?: ((dirty: boolean) => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const environment = useEnvironment(environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const offersOnce =
    environment?.serverConfig?.environment.capabilities.oneTimeSchedules === true ||
    task?.schedule.type === "once";
  const offersThreadModes =
    environment?.serverConfig?.environment.capabilities.scheduledTaskThreadModes === true;
  const tasksQuery = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
    messages,
  );
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "bot trigger upsert",
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "bot trigger delete",
  });
  const canMutateBot = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const runMutation = useBotMutationRunner();
  // The revision this dialog was opened on; a save never overwrites a newer one.
  const [openedRevisions] = useState(() => openedTriggerRevisions(task ? [task] : []));
  const writePath = triggerWritePath({ catalog: tasksQuery.data, canMutate: canMutateBot });
  const webhookDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "webhookTasks",
    messages,
  );
  const [initialDraft] = useState<BotTriggerDraft>(() =>
    task
      ? taskToBotTriggerDraft(task)
      : createEmptyBotTriggerDraft(randomUUID, { mode: "interval", nowMs }),
  );
  const [unsavedState, setUnsavedState] = useState<BotTriggerDialogUnsavedState>(() => ({
    draftDirty: initialDraft.dirty,
    actionFailed: false,
  }));
  const submissionPending = useRef(false);

  const commitUnsavedState = (
    patch: Partial<BotTriggerDialogUnsavedState>,
    nextSaving?: boolean,
  ) => {
    const resolvedSaving = nextSaving ?? saving;
    const next: BotTriggerDialogUnsavedState = { ...unsavedState, ...patch };
    setUnsavedState((current) => ({ ...current, ...patch }));
    if (nextSaving !== undefined) {
      setSaving(nextSaving);
    }
    onUnsavedChangesChange?.(hasBotTriggerDialogUnsavedChanges(next, resolvedSaving));
  };

  const liveTask = task
    ? (tasksQuery.data?.tasks.find((entry) => entry.id === task.id) ?? task)
    : null;
  const siblings = (tasksQuery.data?.tasks ?? [])
    .filter((entry) => entry.botId === bot.id)
    .map(taskToBotTriggerDraft);

  // Revision-checked write with a durable operation; an unanswered send stays for a retry.
  const saveGuarded = async (planned: EditorTriggerPlan, failureTitle: string) => {
    if (planned.kind !== "planned") {
      commitUnsavedState({ actionFailed: true });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description:
            planned.kind === "stale"
              ? gt`This trigger changed since you opened it. Close and reopen it to see the latest.`
              : gt`This change can't be sent as entered.`,
        }),
      );
      return;
    }
    const { planId } = planned.plan;
    const store = browserBotMutationStore();
    submissionPending.current = true;
    commitUnsavedState({ actionFailed: false }, true);
    try {
      await store.begin(startBotMutationProgress(planned.plan), planned.credentials);
    } catch {
      submissionPending.current = false;
      commitUnsavedState({ actionFailed: true }, false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description: gt`Progress could not be saved on this device, so nothing was sent.`,
        }),
      );
      return;
    }
    const destination = botMutationDestination({
      environmentId,
      connected,
      canMutate: canMutateBot,
      catalog: tasksQuery.data ?? undefined,
    });
    const progress = await runMutation(planId, [destination]);
    submissionPending.current = false;
    const outcome = progress === null ? null : editorTriggerOutcomes(progress, [destination])[0];
    if (outcome !== undefined && outcome !== null && outcome.kind !== "failed") {
      commitUnsavedState({ actionFailed: false }, false);
      onClose();
      return;
    }
    if (outcome?.kind === "failed" && outcome.failure !== "unconfirmed") {
      // Nothing was written; the draft stays here to correct and send as a new change.
      await store.discard(planId);
      commitUnsavedState({ actionFailed: true }, false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description: triggerFailureText(gt, outcome, environment?.label ?? ""),
        }),
      );
      return;
    }
    commitUnsavedState({ actionFailed: false }, false);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: gt`Change not confirmed yet`,
        description: gt`It is kept on this device. Retry it from Settings › Bots.`,
      }),
    );
    onClose();
  };

  const planSingle = (
    change: { readonly save: EditorTriggerSave } | { readonly removal: EditorTriggerRemoval },
  ) =>
    planEditorTriggers({
      planId: randomUUID(),
      environmentId,
      bot,
      expectedBotRevision: openedBotRevision,
      revisions: openedRevisions,
      saves: "save" in change ? [change.save] : [],
      removals: "removal" in change ? [change.removal] : [],
      newOperationId: randomUUID,
    });

  const saveSingle = async (draft: BotTriggerDraft) => {
    if (
      !canOperate ||
      !connected ||
      submissionPending.current ||
      saving ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    const title = resolveBotTriggerTitle(
      draft,
      task ? siblings.map((s) => (s.id === draft.id ? draft : s)) : [...siblings, draft],
      {
        nowMs,
        timeZone: tasksQuery.data?.timeZone,
        locale,
        timestampFormat,
        resolve: messages,
      },
    );
    if (writePath === "waiting" || writePath === "denied") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save trigger`,
          description:
            writePath === "denied"
              ? gt`You can't change this Bot's triggers on ${{ host: environment?.label ?? "" }}.`
              : gt`Still loading this Bot's triggers. Try again in a moment.`,
        }),
      );
      return;
    }
    const signatureResolution = resolveBotTriggerWebhookSignatureConflict(draft, liveTask);
    if (signatureResolution.kind === "conflict") {
      commitUnsavedState({ actionFailed: true });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save trigger`,
          description: gt`Another device enabled webhook signature verification for "${{ title }}". Reopen it to review before saving.`,
        }),
      );
      return;
    }
    const clampedRuntime =
      clampManagedRuntimeMode(environment?.serverConfig?.managedPolicy, bot.runtimeMode) ??
      bot.runtimeMode;
    const input = buildBotTriggerUpsertInput({
      bot,
      draft,
      title,
      creationSource: "web",
      offersThreadModes,
      runtimeMode: clampedRuntime,
      liveTask,
    });
    if (!input) return;
    if (writePath === "guarded") {
      await saveGuarded(
        planSingle({
          save: {
            triggerId: draft.id,
            title,
            persisted: task !== null,
            trigger: triggerDefinitionOf(input),
          },
        }),
        gt`Could not save trigger`,
      );
      return;
    }
    submissionPending.current = true;
    commitUnsavedState({ actionFailed: false }, true);
    const result = await upsertTask({ environmentId, input });
    if (result._tag === "Failure") {
      submissionPending.current = false;
      commitUnsavedState({ actionFailed: true }, false);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save trigger`,
            description: String(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    commitUnsavedState({ actionFailed: false }, false);
    onClose();
  };

  const removeSingle = async () => {
    if (!task || !canOperate || !connected || submissionPending.current || saving) return;
    if (writePath === "waiting" || writePath === "denied") return;
    if (writePath === "guarded") {
      await saveGuarded(
        planSingle({ removal: { triggerId: task.id, title: task.title } }),
        gt`Could not remove trigger`,
      );
      return;
    }
    submissionPending.current = true;
    commitUnsavedState({ actionFailed: false }, true);
    const result = await deleteTask({ environmentId, input: { id: task.id } });
    if (result._tag === "Failure") {
      submissionPending.current = false;
      commitUnsavedState({ actionFailed: true }, false);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not remove trigger`,
            description: String(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    commitUnsavedState({ actionFailed: false }, false);
    onClose();
  };

  return (
    <BotTriggerDraftEditor
      environmentId={environmentId}
      botName={bot.name}
      environmentLabel={environment?.label ?? gt`Unavailable environment`}
      botEnabled={bot.enabled}
      isCloudBot={readBotCloudMode(bot) !== undefined}
      initialDraft={initialDraft}
      isNew={task === null}
      liveTask={liveTask}
      timeZone={tasksQuery.data?.timeZone}
      offersOnce={offersOnce}
      webhookDenial={webhookDenial}
      fullAccess={bot.runtimeMode === "full-access"}
      disabled={
        saving || !connected || !canOperate || writePath === "waiting" || writePath === "denied"
      }
      submitLabel={gt`Save trigger`}
      onUnsavedChangesChange={(dirty) => commitUnsavedState({ draftDirty: dirty })}
      onCancel={onClose}
      onRemove={task ? () => void removeSingle() : undefined}
      onApply={(draft) => void saveSingle(draft)}
    />
  );
}
