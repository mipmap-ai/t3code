import {
  botConflictRevisions,
  type BotMutationHostRequest,
  type BotMutationIds,
  type BotMutationPlan,
  type BotMutationProgress,
  type BotMutationRequest,
} from "@t3tools/client-runtime/bot-mutations";
import {
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  taskToBotTriggerDraft,
  validateBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  ScheduledTaskId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { BotMutationResult, BotTriggerDefinition } from "@t3tools/contracts/botFleet";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  ScheduledTask,
  ScheduledTaskSchedule,
  ScheduledTaskThreadMode,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { DEFAULT_BOT_LIMIT_MINUTES } from "@t3tools/shared/botReadiness";

export type NewBotCloudMode = "local" | "pinned" | "any";

/** One destination of a new Bot, with its own local settings. */
export type NewBotHost = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly modelSelection: ModelSelection | null;
  /** Used when the Bot's own model can't run; absent for none. */
  readonly fallbackModelSelection?: ModelSelection | undefined;
  readonly enabled: boolean;
} & ({ readonly created: false } | { readonly created: true; readonly botRevision: number });

/** One trigger and the destinations that get it. Each destination gets its own copy. */
export interface NewBotTrigger {
  /** Stable across edits and saves; the cloud-any mirror key. */
  readonly key: string;
  /** Never holds a signing secret; those are entered per destination in `secrets`. */
  readonly draft: BotTriggerDraft;
  readonly hosts: readonly EnvironmentId[];
  /** Signing secrets by destination, in memory only. Never copied between destinations. */
  readonly secrets: Readonly<Record<string, string>>;
  /** Trigger ids an earlier save already created, by destination. */
  readonly saved: Readonly<Record<string, ScheduledTaskId>>;
  /** The cloud-any id an earlier plan fixed, possibly on an environment no longer listed here. */
  readonly mirrorId?: ScheduledTaskId;
}

export interface NewBotDraft {
  /** Minted once, so every destination and every corrected save names the same logical Bot. */
  readonly logicalBotId: string;
  readonly name: string;
  readonly instructions: string;
  readonly cloudMode: NewBotCloudMode;
  readonly hosts: readonly NewBotHost[];
  readonly triggers: readonly NewBotTrigger[];
}

/** What this client knows about a destination while the draft is edited. */
export interface NewBotHostContext {
  readonly environmentId: EnvironmentId;
  /** Why the host cannot take a new Bot through reviewed saves right now, or null. */
  readonly unavailable: "offline" | "denied" | "unsupported" | null;
  readonly cloud: boolean;
  /** The host saves and uses a fallback model. */
  readonly fallbackModel?: boolean | undefined;
  readonly offersOnce: boolean;
  readonly offersThreadModes: boolean;
  readonly webhookDenial: string | undefined;
  /** The host's own zone for fixed times; the viewer's zone is never assumed. */
  readonly timeZone: string | undefined;
  /** The new Bot's run mode after the host's managed ceiling. */
  readonly runtimeMode: RuntimeMode;
  readonly projectIds: ReadonlySet<string>;
}

export type NewBotIssue =
  | { readonly type: "name" | "instructions" | "hosts" | "nothing" }
  | {
      readonly type: "host_unavailable" | "project" | "model" | "cloud";
      readonly environmentId: EnvironmentId;
    }
  | { readonly type: "trigger_hosts"; readonly key: string }
  | {
      readonly type: "trigger_invalid";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly message: string;
    }
  | { readonly type: "secret"; readonly key: string; readonly environmentId: EnvironmentId };

export const NEW_BOT_RUNTIME_MODE: RuntimeMode = "approval-required";
const NEW_BOT_THREAD_MODE: ScheduledTaskThreadMode = "new_thread";

export function startNewBotDraft(logicalBotId: string): NewBotDraft {
  return { logicalBotId, name: "", instructions: "", cloudMode: "local", hosts: [], triggers: [] };
}

/** Unsaved work leaving New Bot would drop. */
export function newBotHasChanges(draft: NewBotDraft | null) {
  if (draft === null) return false;
  return (
    draft.name.trim().length > 0 ||
    draft.instructions.trim().length > 0 ||
    draft.hosts.length > 0 ||
    draft.triggers.length > 0
  );
}

export function toggleNewBotHost(draft: NewBotDraft, environmentId: EnvironmentId): NewBotDraft {
  const existing = draft.hosts.find((host) => host.environmentId === environmentId);
  if (existing?.created) return draft;
  if (existing)
    return {
      ...draft,
      hosts: draft.hosts.filter((host) => host.environmentId !== environmentId),
      triggers: draft.triggers.map((trigger) => withoutTriggerHost(trigger, environmentId)),
    };
  return {
    ...draft,
    hosts: [
      ...draft.hosts,
      { environmentId, projectId: null, modelSelection: null, enabled: true, created: false },
    ],
  };
}

function withoutTriggerHost(trigger: NewBotTrigger, environmentId: EnvironmentId): NewBotTrigger {
  if (trigger.saved[environmentId] !== undefined) return trigger;
  const { [environmentId]: _secret, ...secrets } = trigger.secrets;
  return {
    ...trigger,
    hosts: trigger.hosts.filter((host) => host !== environmentId),
    secrets,
  };
}

export function updateNewBotHost(
  draft: NewBotDraft,
  environmentId: EnvironmentId,
  update: (host: NewBotHost) => NewBotHost,
): NewBotDraft {
  return {
    ...draft,
    hosts: draft.hosts.map((host) =>
      host.environmentId === environmentId && !host.created ? update(host) : host,
    ),
  };
}

/** Whether a trigger can still be edited here: nothing of it was saved or mirrored yet. */
export const newBotTriggerEditable = (trigger: NewBotTrigger) =>
  Object.keys(trigger.saved).length === 0 && trigger.mirrorId === undefined;

/**
 * Adds or replaces a trigger by its stable key. A trigger that any destination already saved is
 * never rewritten here, so a correction cannot diverge from what that host holds.
 */
export function putNewBotTrigger(
  draft: NewBotDraft,
  trigger: Omit<NewBotTrigger, "saved">,
): NewBotDraft {
  const existing = draft.triggers.find((entry) => entry.key === trigger.key);
  if (existing && !newBotTriggerEditable(existing)) return draft;
  const secrets = Object.fromEntries(
    Object.entries(trigger.secrets).filter(([host]) =>
      trigger.hosts.includes(host as EnvironmentId),
    ),
  );
  const next: NewBotTrigger = {
    ...trigger,
    draft: { ...trigger.draft, signatureSecret: "" },
    secrets,
    saved: {},
  };
  return existing
    ? { ...draft, triggers: draft.triggers.map((entry) => (entry === existing ? next : entry)) }
    : { ...draft, triggers: [...draft.triggers, next] };
}

export function removeNewBotTrigger(draft: NewBotDraft, key: string): NewBotDraft {
  const existing = draft.triggers.find((entry) => entry.key === key);
  if (!existing) return draft;
  if (newBotTriggerEditable(existing))
    return { ...draft, triggers: draft.triggers.filter((entry) => entry !== existing) };
  if (draft.cloudMode === "any") return draft;
  // Saved copies stay; only the destinations still waiting for it are dropped.
  const hosts = existing.hosts.filter((host) => existing.saved[host] !== undefined);
  if (hosts.length === 0)
    return { ...draft, triggers: draft.triggers.filter((entry) => entry !== existing) };
  return {
    ...draft,
    triggers: draft.triggers.map((entry) =>
      entry === existing
        ? {
            ...entry,
            hosts,
            secrets: Object.fromEntries(
              Object.entries(entry.secrets).filter(([host]) =>
                hosts.includes(host as EnvironmentId),
              ),
            ),
          }
        : entry,
    ),
  };
}

/**
 * Moves the destinations of a partly saved local trigger that are still waiting into a new,
 * editable trigger, so a refused copy can be corrected without touching the saved ones.
 * Cloud-any mirrors must match exactly and are never split.
 */
export function splitUnsavedNewBotTrigger(
  draft: NewBotDraft,
  key: string,
  ids: { readonly newKey: () => string },
): { readonly draft: NewBotDraft; readonly key: string } | null {
  const existing = draft.triggers.find((entry) => entry.key === key);
  if (!existing || newBotTriggerEditable(existing) || draft.cloudMode === "any") return null;
  const waiting = existing.hosts.filter((host) => existing.saved[host] === undefined);
  if (waiting.length === 0) return null;
  const newKey = ids.newKey();
  const keep = (hosts: readonly EnvironmentId[]) =>
    Object.fromEntries(
      Object.entries(existing.secrets).filter(([host]) => hosts.includes(host as EnvironmentId)),
    );
  const saved = existing.hosts.filter((host) => existing.saved[host] !== undefined);
  return {
    key: newKey,
    draft: {
      ...draft,
      triggers: [
        ...draft.triggers.map((entry) =>
          entry === existing ? { ...entry, hosts: saved, secrets: keep(saved) } : entry,
        ),
        {
          key: newKey,
          draft: {
            ...existing.draft,
            id: ScheduledTaskId.make(newKey),
            persisted: false,
            dirty: true,
          },
          hosts: waiting,
          secrets: keep(waiting),
          saved: {},
        },
      ],
    },
  };
}

/** The webhook asks for a signing secret the host does not store yet. */
export const newBotTriggerNeedsSecret = (trigger: NewBotTrigger) =>
  trigger.draft.mode === "webhook" && trigger.draft.signatureEnabled;

/** Triggers this destination still needs, in draft order. */
export const newBotTriggersFor = (draft: NewBotDraft, environmentId: EnvironmentId) =>
  draft.triggers.filter(
    (trigger) =>
      trigger.hosts.includes(environmentId) && trigger.saved[environmentId] === undefined,
  );

const selectedHosts = (draft: NewBotDraft) => draft.hosts;

/** The trigger as one destination saves it, with only that destination's secret. */
export function newBotTriggerForHost(
  trigger: NewBotTrigger,
  environmentId: EnvironmentId,
): BotTriggerDraft {
  return { ...trigger.draft, signatureSecret: trigger.secrets[environmentId] ?? "" };
}

export function newBotIssues(
  draft: NewBotDraft,
  contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>,
  nowMs: number,
  resolve?: NonNullable<Parameters<typeof validateBotTriggerDraft>[1]>["resolve"],
): readonly NewBotIssue[] {
  const issues: NewBotIssue[] = [];
  // Name and instructions only travel with a create; a created Bot keeps what its host holds.
  const creating = draft.hosts.length === 0 || draft.hosts.some((host) => !host.created);
  if (creating && !draft.name.trim()) issues.push({ type: "name" });
  if (creating && !draft.instructions.trim()) issues.push({ type: "instructions" });
  if (selectedHosts(draft).length === 0) issues.push({ type: "hosts" });
  let work = 0;
  for (const host of selectedHosts(draft)) {
    const context = contexts.get(host.environmentId);
    const owed = newBotTriggersFor(draft, host.environmentId);
    if (!host.created || owed.length > 0) work += 1;
    if (context === undefined || context.unavailable !== null) {
      if (!host.created || owed.length > 0)
        issues.push({ type: "host_unavailable", environmentId: host.environmentId });
      continue;
    }
    if (!host.created) {
      if (host.projectId === null || !context.projectIds.has(host.projectId))
        issues.push({ type: "project", environmentId: host.environmentId });
      if (host.modelSelection === null)
        issues.push({ type: "model", environmentId: host.environmentId });
      if (draft.cloudMode !== "local" && !context.cloud)
        issues.push({ type: "cloud", environmentId: host.environmentId });
    }
  }
  for (const trigger of draft.triggers) {
    if (trigger.hosts.length === 0) {
      issues.push({ type: "trigger_hosts", key: trigger.key });
      continue;
    }
    for (const environmentId of trigger.hosts) {
      if (trigger.saved[environmentId] !== undefined) continue;
      const context = contexts.get(environmentId);
      if (context === undefined) continue;
      if (newBotTriggerNeedsSecret(trigger) && !(trigger.secrets[environmentId] ?? "").trim()) {
        issues.push({ type: "secret", key: trigger.key, environmentId });
        continue;
      }
      const message = validateBotTriggerDraft(newBotTriggerForHost(trigger, environmentId), {
        offersOnce: context.offersOnce,
        webhookDenial: context.webhookDenial,
        requiresSignature: context.runtimeMode === "full-access",
        nowMs,
        ...(resolve ? { resolve } : {}),
      });
      if (message !== null)
        issues.push({ type: "trigger_invalid", key: trigger.key, environmentId, message });
    }
  }
  if (issues.length === 0 && work === 0) issues.push({ type: "nothing" });
  return issues;
}

function hostBot(
  draft: NewBotDraft,
  host: NewBotHost,
  context: NewBotHostContext,
): UltraBot | null {
  if (host.projectId === null || host.modelSelection === null) return null;
  return {
    id: draft.logicalBotId,
    name: draft.name.trim(),
    description: "",
    instructions: draft.instructions.trim(),
    enabled: host.enabled,
    projectId: host.projectId,
    modelSelection: host.modelSelection,
    ...(host.fallbackModelSelection ? { fallbackModelSelection: host.fallbackModelSelection } : {}),
    runtimeMode: context.runtimeMode,
    interactionMode: "default",
    threadMode: NEW_BOT_THREAD_MODE,
    scheduling: "disabled",
    limitMinutes: DEFAULT_BOT_LIMIT_MINUTES,
    ...(draft.cloudMode === "local" ? {} : { cloudMode: draft.cloudMode }),
  };
}

export interface NewBotRequest {
  readonly request: BotMutationRequest;
  /** Trigger keys by host and planned order, to read results back into the draft. */
  readonly origins: readonly {
    readonly environmentId: EnvironmentId;
    readonly keys: readonly string[];
  }[];
  readonly ids: BotMutationIds;
}

/**
 * The reviewed request for what is still owed: a create for each destination without the Bot,
 * and trigger creates for destinations that have it. Saved Bots and triggers are never resent.
 * Each destination's entry is built from its own settings and secret only.
 */
export function newBotRequest(
  draft: NewBotDraft,
  contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>,
  options: {
    readonly planId: string;
    readonly title: (trigger: NewBotTrigger, environmentId: EnvironmentId) => string;
    readonly newOperationId: () => string;
    readonly newTriggerId: () => ScheduledTaskId;
  },
): NewBotRequest | null {
  const cloudAny = draft.cloudMode === "any";
  const hosts: BotMutationHostRequest[] = [];
  const origins: { environmentId: EnvironmentId; keys: string[] }[] = [];
  for (const host of selectedHosts(draft)) {
    const owed = newBotTriggersFor(draft, host.environmentId);
    if (host.created && owed.length === 0) continue;
    const context = contexts.get(host.environmentId);
    if (context === undefined) return null;
    const triggers: { trigger: BotTriggerDefinition; match?: string }[] = [];
    for (const trigger of owed) {
      const forHost = newBotTriggerForHost(trigger, host.environmentId);
      const schedule = botTriggerScheduleFromDraft(forHost);
      if (schedule === null) return null;
      triggers.push({
        trigger: {
          title: options.title(trigger, host.environmentId),
          prompt: forHost.assignment.trim(),
          enabled: forHost.enabled,
          schedule,
        },
        ...(cloudAny ? { match: trigger.key } : {}),
      });
    }
    const keys = owed.map((trigger) => trigger.key);
    if (!host.created) {
      const bot = hostBot(draft, host, context);
      if (bot === null) return null;
      hosts.push({ kind: "create", environmentId: host.environmentId, bot, triggers });
      origins.push({ environmentId: host.environmentId, keys });
    } else if (triggers.length > 0) {
      hosts.push({
        kind: "triggers",
        environmentId: host.environmentId,
        expectedBotRevision: host.botRevision,
        botId: draft.logicalBotId,
        ...(draft.cloudMode === "local" ? {} : { cloudMode: draft.cloudMode }),
        changes: triggers.map(({ trigger, match }) => ({
          type: "create" as const,
          trigger,
          ...(match === undefined ? {} : { match }),
        })),
      });
      origins.push({ environmentId: host.environmentId, keys });
    }
  }
  const savedMirrorIds = new Map<string, ScheduledTaskId>();
  if (cloudAny) {
    for (const trigger of draft.triggers) {
      const ids = Object.values(trigger.saved);
      if (trigger.mirrorId !== undefined) ids.push(trigger.mirrorId);
      for (const id of ids) {
        const existing = savedMirrorIds.get(trigger.key);
        if (existing !== undefined && existing !== id) return null;
        savedMirrorIds.set(trigger.key, id);
      }
    }
  }
  return {
    request: { planId: options.planId, logicalBotId: draft.logicalBotId, hosts, savedMirrorIds },
    origins,
    ids: { newOperationId: options.newOperationId, newTriggerId: options.newTriggerId },
  };
}

/** Trigger keys by operation id, so results can be read back into the draft. */
export function newBotStepOrigins(
  plan: BotMutationPlan,
  origins: NewBotRequest["origins"],
): ReadonlyMap<string, string> | null {
  const byOperation = new Map<string, string>();
  for (const origin of origins) {
    const host = plan.hosts.find((entry) => entry.environmentId === origin.environmentId);
    const triggerSteps =
      host?.steps.filter((planned) => planned.step.type === "upsertTrigger") ?? [];
    if (triggerSteps.length !== origin.keys.length) return null;
    triggerSteps.forEach((planned, index) =>
      byOperation.set(planned.operationId, planned.match ?? origin.keys[index]!),
    );
  }
  return byOperation;
}

/**
 * Records what a run applied: a created Bot fixes that host's settings, and each created trigger
 * is remembered per destination so a corrected save never creates it again. A created Bot that
 * changed since is pinned to the revision its own trigger conflict reported, for the correction.
 */
export function applyNewBotProgress(
  draft: NewBotDraft,
  progress: BotMutationProgress,
  origins: ReadonlyMap<string, string>,
): NewBotDraft {
  if (progress.plan.logicalBotId !== draft.logicalBotId) return draft;
  const created = new Map<EnvironmentId, number>();
  const savedTriggers = new Map<string, Record<string, ScheduledTaskId>>();
  for (const host of progress.plan.hosts)
    for (const planned of host.steps) {
      const record = progress.records.get(planned.operationId);
      if (record?.status !== "answered" || record.result.status !== "applied") continue;
      if (planned.step.type === "createBot" && record.result.botRevision !== undefined)
        created.set(host.environmentId, record.result.botRevision);
      if (planned.step.type === "upsertTrigger") {
        const key = origins.get(planned.operationId);
        if (key === undefined) continue;
        savedTriggers.set(key, {
          ...savedTriggers.get(key),
          [host.environmentId]: planned.step.triggerId,
        });
      }
    }
  const reported = botConflictRevisions(progress);
  return {
    ...draft,
    hosts: draft.hosts.map((host) => {
      const revision =
        created.get(host.environmentId) ?? (host.created ? host.botRevision : undefined);
      if (revision === undefined) return host;
      return {
        ...host,
        created: true,
        botRevision: Math.max(revision, reported.get(host.environmentId) ?? 0),
      };
    }),
    triggers: draft.triggers.map((trigger) => {
      const saved = savedTriggers.get(trigger.key);
      return saved ? { ...trigger, saved: { ...trigger.saved, ...saved } } : trigger;
    }),
  };
}

/** A stored trigger definition as a fresh, unsaved trigger draft that serializes back to it. */
function newBotTriggerDraftFromDefinition(
  id: ScheduledTaskId,
  definition: BotTriggerDefinition,
): BotTriggerDraft {
  const { schedule } = definition;
  const stored: ScheduledTaskSchedule =
    schedule.type === "webhook"
      ? {
          type: "webhook",
          // The plan never holds a secret; each destination enters its own again.
          signature: schedule.signature
            ? {
                header: schedule.signature.header,
                encoding: schedule.signature.encoding,
                prefix: schedule.signature.prefix,
              }
            : null,
          ...(schedule.maxDeliveryAgeMinutes === undefined
            ? {}
            : { maxDeliveryAgeMinutes: schedule.maxDeliveryAgeMinutes }),
          ...(schedule.dedupe === undefined ? {} : { dedupe: schedule.dedupe }),
          ...(schedule.filters === undefined ? {} : { filters: schedule.filters }),
        }
      : schedule;
  const task: Pick<
    ScheduledTask,
    "id" | "title" | "prompt" | "enabled" | "schedule" | "nextRunAt" | "webhook"
  > = {
    id,
    title: definition.title,
    prompt: definition.prompt,
    enabled: definition.enabled,
    schedule: stored,
    nextRunAt: null,
    webhook: undefined,
  };
  // `taskToBotTriggerDraft` reads only the fields above.
  const loaded = taskToBotTriggerDraft(task as ScheduledTask);
  // Nothing exists on the host yet, so every baseline is a new trigger's.
  const fresh = createEmptyBotTriggerDraft(() => id, { nowMs: 0 });
  return {
    ...loaded,
    persisted: false,
    dirty: true,
    savedEveryMs: fresh.savedEveryMs,
    savedNextRunAt: fresh.savedNextRunAt,
    savedEnabled: fresh.savedEnabled,
    savedSignatureEnabled: fresh.savedSignatureEnabled,
    savedSignatureHeader: fresh.savedSignatureHeader,
    savedSignatureEncoding: fresh.savedSignatureEncoding,
    savedSignaturePrefix: fresh.savedSignaturePrefix,
    signatureTouched: false,
    signatureSecret: "",
    hasStoredSecret: false,
    savedMaxDeliveryAgeMinutes: fresh.savedMaxDeliveryAgeMinutes,
    savedReplayKey: fresh.savedReplayKey,
    savedCoalesceKey: fresh.savedCoalesceKey,
    savedCoalesceWindowSeconds: fresh.savedCoalesceWindowSeconds,
    savedFilters: fresh.savedFilters,
  };
}

/**
 * The New Bot draft a stored create plan came from, for correcting it once memory is gone. Created
 * Bots keep their receipt revision, applied triggers stay saved by id, cloud-any ids stay fixed by
 * key, and refused or unsent triggers stay owed. Secrets are re-entered per destination. Null for
 * other plans or while a step has no answer.
 */
export function newBotDraftFromProgress(
  progress: BotMutationProgress,
  fallback: { readonly name: string; readonly cloudMode: NewBotCloudMode },
): NewBotDraft | null {
  const { plan } = progress;
  const answer = (operationId: string): BotMutationResult | undefined => {
    const record = progress.records.get(operationId);
    return record?.status === "answered" ? record.result : undefined;
  };
  if (plan.hosts.length === 0) return null;
  let name = fallback.name;
  let instructions = "";
  let cloudMode: NewBotCloudMode | null = null;
  const reported = botConflictRevisions(progress);
  const hosts: NewBotHost[] = [];
  const triggers = new Map<
    string,
    {
      draft: BotTriggerDraft;
      hosts: EnvironmentId[];
      saved: Record<string, ScheduledTaskId>;
      mirrorId?: ScheduledTaskId;
    }
  >();
  for (const host of plan.hosts) {
    if (host.botId !== plan.logicalBotId) return null;
    if (host.steps.some((planned) => progress.records.get(planned.operationId)?.status === "sent"))
      return null;
    const [first, ...rest] = host.steps;
    if (first === undefined) return null;
    let owed = host.steps;
    if (first.step.type === "createBot") {
      const { bot } = first.step;
      name = bot.name;
      instructions = bot.instructions;
      cloudMode ??= bot.cloudMode ?? "local";
      const result = answer(first.operationId);
      const settings = {
        environmentId: host.environmentId,
        projectId: bot.projectId,
        modelSelection: bot.modelSelection,
        ...(bot.fallbackModelSelection
          ? { fallbackModelSelection: bot.fallbackModelSelection }
          : {}),
        enabled: bot.enabled,
      };
      if (result?.status === "applied") {
        if (result.botRevision === undefined) return null;
        hosts.push({
          ...settings,
          created: true,
          botRevision: Math.max(result.botRevision, reported.get(host.environmentId) ?? 0),
        });
      } else hosts.push({ ...settings, created: false });
      owed = rest;
    } else {
      const revision = first.step.type === "upsertTrigger" ? first.step.expectedBotRevision : null;
      if (revision === undefined || revision === null) return null;
      hosts.push({
        environmentId: host.environmentId,
        projectId: null,
        modelSelection: null,
        enabled: true,
        created: true,
        botRevision: Math.max(revision, reported.get(host.environmentId) ?? 0),
      });
    }
    for (const planned of owed) {
      const { step } = planned;
      if (step.type !== "upsertTrigger" || step.expectedTriggerRevision !== null) return null;
      const key = planned.match ?? step.triggerId;
      let entry = triggers.get(key);
      if (entry === undefined) {
        entry = {
          draft: newBotTriggerDraftFromDefinition(step.triggerId, step.trigger),
          hosts: [],
          saved: {},
          ...(planned.match === undefined ? {} : { mirrorId: step.triggerId }),
        };
        triggers.set(key, entry);
      }
      entry.hosts.push(host.environmentId);
      if (answer(planned.operationId)?.status === "applied")
        entry.saved[host.environmentId] = step.triggerId;
    }
  }
  if (plan.hosts.some((host) => host.cloudAny)) cloudMode = "any";
  return {
    logicalBotId: plan.logicalBotId,
    name,
    instructions,
    cloudMode: cloudMode ?? fallback.cloudMode,
    hosts,
    triggers: [...triggers].map(([key, entry]) => ({
      key,
      draft: entry.draft,
      hosts: entry.hosts,
      secrets: {},
      saved: entry.saved,
      ...(entry.mirrorId === undefined ? {} : { mirrorId: entry.mirrorId }),
    })),
  };
}
