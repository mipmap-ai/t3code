import type {
  BotMutationHostRequest,
  BotMutationIds,
  BotMutationPlan,
  BotMutationProgress,
  BotMutationRequest,
} from "@t3tools/client-runtime/bot-mutations";
import {
  botTriggerScheduleFromDraft,
  validateBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  ScheduledTaskId,
  type BotTriggerDefinition,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScheduledTaskThreadMode,
  type UltraBot,
} from "@t3tools/contracts";

export type NewBotCloudMode = "local" | "pinned" | "any";

/** One destination of a new Bot, with its own local settings. */
export type NewBotHost = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly modelSelection: ModelSelection | null;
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

/** Whether a trigger can still be edited here: nothing of it was saved yet. */
export const newBotTriggerEditable = (trigger: NewBotTrigger) =>
  Object.keys(trigger.saved).length === 0;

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
  // Saved copies stay; only the destinations still waiting for it are dropped.
  const hosts = existing.hosts.filter((host) => existing.saved[host] !== undefined);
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
  if (!draft.name.trim()) issues.push({ type: "name" });
  if (!draft.instructions.trim()) issues.push({ type: "instructions" });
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
    runtimeMode: context.runtimeMode,
    interactionMode: "default",
    threadMode: NEW_BOT_THREAD_MODE,
    scheduling: "disabled",
    limitMinutes: null,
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
    const context = contexts.get(host.environmentId);
    if (context === undefined) return null;
    const owed = newBotTriggersFor(draft, host.environmentId);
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
  // A mirror that one destination already saved must keep its id on the others. The planner
  // mints one id per match key in request order, so hand it the saved ids in that order; the
  // result is checked afterwards with `newBotMirrorIdsHeld`.
  const queue: ScheduledTaskId[] = [];
  if (cloudAny) {
    const seen = new Set<string>();
    for (const origin of origins)
      for (const key of origin.keys) {
        if (seen.has(key)) continue;
        seen.add(key);
        const trigger = draft.triggers.find((entry) => entry.key === key);
        const savedId = trigger ? Object.values(trigger.saved)[0] : undefined;
        queue.push(savedId ?? options.newTriggerId());
      }
  }
  return {
    request: { planId: options.planId, logicalBotId: draft.logicalBotId, hosts },
    origins,
    ids: {
      newOperationId: options.newOperationId,
      newTriggerId: () => queue.shift() ?? options.newTriggerId(),
    },
  };
}

const plannedTriggerIds = (plan: BotMutationPlan, environmentId: EnvironmentId) =>
  plan.hosts
    .find((host) => host.environmentId === environmentId)
    ?.steps.flatMap((planned) =>
      planned.step.type === "upsertTrigger" ? [planned.step.triggerId] : [],
    ) ?? [];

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
      byOperation.set(planned.operationId, origin.keys[index]!),
    );
  }
  return byOperation;
}

/** Every saved cloud-any mirror kept its id in this plan; otherwise the plan must not be sent. */
export function newBotMirrorIdsHeld(draft: NewBotDraft, plan: BotMutationPlan) {
  if (draft.cloudMode !== "any") return true;
  for (const trigger of draft.triggers) {
    const savedId = Object.values(trigger.saved)[0];
    if (savedId === undefined) continue;
    for (const environmentId of trigger.hosts) {
      if (trigger.saved[environmentId] !== undefined) continue;
      if (!plannedTriggerIds(plan, environmentId).includes(savedId)) return false;
    }
  }
  return true;
}

/**
 * Records what a run applied: a created Bot fixes that host's settings, and each created trigger
 * is remembered per destination so a corrected save never creates it again.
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
  return {
    ...draft,
    hosts: draft.hosts.map((host) => {
      const botRevision = created.get(host.environmentId);
      return botRevision === undefined ? host : { ...host, created: true, botRevision };
    }),
    triggers: draft.triggers.map((trigger) => {
      const saved = savedTriggers.get(trigger.key);
      return saved ? { ...trigger, saved: { ...trigger.saved, ...saved } } : trigger;
    }),
  };
}
