import type { BotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import {
  DEFAULT_SERVER_SETTINGS,
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ServerConfig,
  type ServerProviderModel,
  type ThreadId,
  type UltraBot,
} from "@t3tools/contracts";
import { botTriggerDraftSignature, type RemovedBotTrigger } from "./botFormHelpers.ts";
import type { BotPendingTriggerChange } from "./bots/botChanges.logic.ts";
import { withImplicitFastModeDefault } from "@t3tools/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { buildModelOptions, isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";
import { DEFAULT_SCHEDULE, scheduleDraftForTask, type ScheduleDraft } from "./scheduledTaskForm.ts";

export type ScheduledTaskWorkspace = "worktree" | "root" | "existing_worktree";

export type ScheduledTaskDraft = import("@t3tools/client-runtime/bot-editor").BotEditorFields & {
  readonly task: ScheduledTask | null;
  readonly title: string;
  readonly prompt: string;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly modelSelection: ModelSelection | null;
  readonly modelSelectionIsExplicit: boolean;
  readonly schedule: ScheduleDraft;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly workspace: ScheduledTaskWorkspace;
  readonly baseRef: string;
  readonly checkoutPath: string;
  readonly enabled: boolean;
  readonly startFromOrigin: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly gateScript: string;
  readonly botDraftId?: string | undefined;
  readonly botBaseline?: UltraBot | null | undefined;
  readonly botTriggers?: ReadonlyArray<BotTriggerDraft> | undefined;
  readonly botTriggerBaselines?: Readonly<Record<string, BotTriggerDraft>> | undefined;
  readonly removedBotTriggerIds?: ReadonlyArray<RemovedBotTrigger> | undefined;
  readonly botSaveFailure?: string | null | undefined;
  readonly botTriggerErrors?: Readonly<Record<string, string>> | undefined;
  /** Each loaded trigger's host revision, so a guarded save names the version this editor opened. */
  readonly botTriggerRevisions?: Readonly<Record<string, number>> | undefined;
  /** A reviewed trigger change still waiting for answers; Save retries it before planning more. */
  readonly botPendingChange?: BotPendingTriggerChange | null | undefined;
};

export type ScheduledTaskEditorSession = {
  readonly key: string;
  readonly initialEnvironmentId: EnvironmentId;
  readonly initialDraft: ScheduledTaskDraft;
  readonly environmentId: EnvironmentId;
  readonly draft: ScheduledTaskDraft;
};

export const scheduledTaskEditorSessionsAtom = Atom.make<
  ReadonlyMap<string, ScheduledTaskEditorSession>
>(new Map()).pipe(Atom.keepAlive);

let scheduledTaskEditorOrder: string[] = [];

export const scheduledTaskEditorAtom = Atom.make<ScheduledTaskEditorSession | null>(null).pipe(
  Atom.keepAlive,
);

export function setScheduledTaskEditorSession(session: ScheduledTaskEditorSession | null): void {
  if (session === null) {
    scheduledTaskEditorOrder = [];
    appAtomRegistry.set(scheduledTaskEditorSessionsAtom, new Map());
    appAtomRegistry.set(scheduledTaskEditorAtom, null);
    return;
  }
  const next = new Map(appAtomRegistry.get(scheduledTaskEditorSessionsAtom));
  next.set(session.key, session);
  scheduledTaskEditorOrder = [
    ...scheduledTaskEditorOrder.filter((key) => key !== session.key),
    session.key,
  ];
  appAtomRegistry.set(scheduledTaskEditorSessionsAtom, next);
  appAtomRegistry.set(scheduledTaskEditorAtom, session);
}

export function clearScheduledTaskEditorSession(key: string): void {
  const current = appAtomRegistry.get(scheduledTaskEditorSessionsAtom);
  if (!current.has(key)) {
    if (appAtomRegistry.get(scheduledTaskEditorAtom)?.key === key) {
      appAtomRegistry.set(scheduledTaskEditorAtom, null);
    }
    return;
  }
  const next = new Map(current);
  next.delete(key);
  scheduledTaskEditorOrder = scheduledTaskEditorOrder.filter((entry) => entry !== key);
  const topKey = scheduledTaskEditorOrder.at(-1);
  appAtomRegistry.set(scheduledTaskEditorSessionsAtom, next);
  appAtomRegistry.set(
    scheduledTaskEditorAtom,
    topKey !== undefined ? (next.get(topKey) ?? null) : null,
  );
}

export function scheduledTaskEditorHasChanges(session: ScheduledTaskEditorSession | null): boolean {
  return Boolean(
    session &&
    (session.initialEnvironmentId !== session.environmentId ||
      hasScheduledTaskDraftChanges(session.initialDraft, session.draft)),
  );
}

export function updateScheduledTaskEditorDraft(
  update: (current: ScheduledTaskDraft) => ScheduledTaskDraft,
  key?: string,
): void {
  const active = appAtomRegistry.get(scheduledTaskEditorAtom);
  const targetKey = key ?? active?.key;
  if (targetKey === undefined) return;
  const current = appAtomRegistry.get(scheduledTaskEditorSessionsAtom);
  const session = current.get(targetKey) ?? (active?.key === targetKey ? active : undefined);
  if (session === undefined) return;
  const updated: ScheduledTaskEditorSession = {
    ...session,
    draft: update(session.draft),
  };
  const next = new Map(current);
  next.set(targetKey, updated);
  appAtomRegistry.set(scheduledTaskEditorSessionsAtom, next);
  if (active?.key === targetKey) {
    appAtomRegistry.set(scheduledTaskEditorAtom, updated);
  }
}

export function readScheduledTaskEditorSession(key?: string): ScheduledTaskEditorSession | null {
  if (key !== undefined) {
    return appAtomRegistry.get(scheduledTaskEditorSessionsAtom).get(key) ?? null;
  }
  return appAtomRegistry.get(scheduledTaskEditorAtom);
}

/** Spells out the Fast off the picker shows, or a provider such as Cursor applies its own default. */
export function withImplicitFastModeSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }>,
): ModelSelection {
  const capabilities = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.capabilities;
  const options = capabilities
    ? withImplicitFastModeDefault(capabilities, selection.options)
    : selection.options;
  return options === selection.options ? selection : { ...selection, options };
}

function defaultableSelection(
  config: ServerConfig | null,
  selection: ModelSelection | null | undefined,
  projectId: ProjectId | null,
): ModelSelection | null {
  if (!selection) return null;
  return isModelSelectionUnavailable(config, selection, projectId) ? null : selection;
}

export function scheduledTaskDefaultModel(
  config: ServerConfig | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectId = project?.id ?? null;
  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  const preferred =
    defaultableSelection(config, configured, projectId) ??
    defaultableSelection(config, settings.defaultModelSelection, projectId);
  if (preferred) return preferred;
  const options = buildModelOptions(config, null, projectId);
  return options.find((option) => option.isDefault)?.selection ?? options[0]?.selection ?? null;
}

export function resolveWorktreeBranchLabel(
  input: {
    readonly branchName: string | null;
    readonly startFromOrigin: boolean;
  },
  resolve: MessageResolver,
): string {
  const branch = input.branchName?.trim() ?? "";
  if (!branch) return resolve(msg("Loading…"));
  return input.startFromOrigin ? resolve(msg`${{ branch }} · from origin`) : branch;
}

function draftSignature(draft: ScheduledTaskDraft): string {
  return JSON.stringify([
    draft.title,
    draft.prompt,
    draft.projectId,
    draft.threadId,
    draft.modelSelection?.instanceId,
    draft.modelSelection?.model,
    [...(draft.modelSelection?.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((option) => [option.id, option.value]),
    draft.schedule.mode,
    draft.schedule.timeOfDay,
    draft.schedule.runAt,
    [...draft.schedule.weekdays].sort((a, b) => a - b),
    draft.schedule.intervalMinutes,
    draft.schedule.maxDeliveryAgeMinutes,
    draft.schedule.replayKey,
    draft.schedule.coalesceKey,
    draft.schedule.coalesceWindowSeconds,
    draft.schedule.filters.map(({ path, op, value }) => [path, op, value]),
    draft.threadMode,
    draft.workspace,
    draft.baseRef,
    draft.checkoutPath,
    draft.enabled,
    draft.startFromOrigin,
    draft.runtimeMode,
    draft.gateScript,
    draft.bot?.id,
    draft.bot === null,
    draft.triggerBotId,
    draft.scheduling,
    draft.limit,
    draft.skills ?? [],
    draft.cloudMode ?? null,
    draft.mcpToolEnabled ?? null,
    draft.mcpToolName?.trim() ?? "",
    draft.mcpToolDescription?.trim() ?? "",
    draft.avatarDescription?.trim() ?? "",
    (draft.botTriggers ?? []).map(botTriggerDraftSignature),
    (draft.removedBotTriggerIds ?? []).map((entry) => entry.id),
  ]);
}

export function hasScheduledTaskDraftChanges(
  initial: ScheduledTaskDraft,
  current: ScheduledTaskDraft,
): boolean {
  return draftSignature(initial) !== draftSignature(current);
}

export function moveDraftToThread(
  draft: ScheduledTaskDraft,
  thread: { readonly id: ThreadId; readonly projectId: ProjectId },
): ScheduledTaskDraft {
  return {
    ...draft,
    threadId: thread.id,
    projectId: thread.projectId,
    threadMode: draft.threadMode === "new_thread" ? "continue" : draft.threadMode,
  };
}

/** Leaves the thread but keeps the mode. Matches MCP: new threads stay out of the shared checkout. */
export function unbindDraftFromThread(draft: ScheduledTaskDraft): ScheduledTaskDraft {
  if (draft.threadId === null) return draft;
  return {
    ...draft,
    threadId: null,
    ...(draft.workspace === "root"
      ? { workspace: "worktree" as const, startFromOrigin: true }
      : {}),
  };
}

function workspaceDraft(strategy: ScheduledTask["workspaceStrategy"]) {
  return {
    workspace: strategy.type,
    baseRef: strategy.type === "worktree" ? strategy.baseRef : "",
    checkoutPath: strategy.type === "existing_worktree" ? strategy.worktreePath : "",
    startFromOrigin: strategy.type === "worktree" ? (strategy.startFromOrigin ?? false) : true,
  } satisfies Partial<ScheduledTaskDraft>;
}

/** Back in the task's own project, its saved thread and workspace return; a read-only picker can't offer them. */
export function changeDraftProject(
  draft: ScheduledTaskDraft,
  projectId: ProjectId,
): ScheduledTaskDraft {
  if (projectId === draft.projectId) return draft;
  const saved = draft.task;
  if (saved && projectId === saved.projectId) {
    const restored = {
      ...draft,
      ...workspaceDraft(saved.workspaceStrategy),
      projectId,
      threadId: saved.threadId,
    };
    return draft.threadMode === "new_thread" ? unbindDraftFromThread(restored) : restored;
  }
  return { ...unbindDraftFromThread(draft), projectId, baseRef: "", checkoutPath: "" };
}

export function createDraft(
  projectId: ProjectId | null,
  modelSelection: ModelSelection | null,
): ScheduledTaskDraft {
  return {
    task: null,
    title: "",
    prompt: "",
    projectId,
    threadId: null,
    modelSelection,
    modelSelectionIsExplicit: false,
    schedule: DEFAULT_SCHEDULE,
    threadMode: "new_thread",
    workspace: "worktree",
    baseRef: "",
    checkoutPath: "",
    enabled: true,
    startFromOrigin: true,
    runtimeMode: "full-access",
    gateScript: "",
  };
}

export function editDraft(task: ScheduledTask): ScheduledTaskDraft {
  return {
    task,
    title: task.title,
    prompt: task.prompt,
    projectId: task.projectId,
    threadId: task.threadId,
    modelSelection: task.modelSelection,
    modelSelectionIsExplicit: true,
    schedule: scheduleDraftForTask(task),
    threadMode: scheduledTaskThreadMode(task),
    ...workspaceDraft(task.workspaceStrategy),
    enabled: task.enabled,
    runtimeMode: task.runtimeMode,
    gateScript: task.gateScript ?? "",
  };
}
