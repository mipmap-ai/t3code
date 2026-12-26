import {
  botConflictRevisions,
  botMutationView,
  type BotMutationDestination,
  type BotMutationHold,
  type BotMutationPlan,
  type BotMutationProgress,
  type BotMutationRequest,
  type BotMutationStepView,
  type BotMutationView,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import {
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  taskToBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  ProjectId,
  type EnvironmentId,
  type ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import {
  BOT_MUTATION_VERSION,
  type BotMutationRejection,
  type BotMutationStep,
  type BotTriggerDefinition,
} from "@t3tools/contracts/botFleet";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  ScheduledTask,
  ScheduledTaskListResult,
  ScheduledTaskSchedule,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { DEFAULT_BOT_LIMIT_MINUTES } from "@t3tools/shared/botReadiness";

import type { BotsHost } from "./botsFleet.logic";

// ── New Bot ─────────────────────────────────────────────────────────────────

/** Where this installation's timed triggers are scheduled. Event triggers always start on the host. */
export type BotCreateCloudMode = "local" | "pinned" | "any";

export interface BotCreateHost {
  readonly environmentId: EnvironmentId;
  /** Empty until a project on this environment is chosen. */
  readonly projectId: ProjectId | "";
  /** Null uses this environment's default model. */
  readonly modelSelection: ModelSelection | null;
  /** Used when the Bot's own model can't run; absent for none. */
  readonly fallbackModelSelection?: ModelSelection | undefined;
  /** This environment's own triggers. Any signing secret stays in memory only. */
  readonly triggers: readonly BotTriggerDraft[];
  /** Mirror key per trigger draft id on a cloud-any host; absent uses the trigger's own id. */
  readonly mirrors: Readonly<Record<string, string>>;
  /** The Bot already exists here from an earlier step of this setup. */
  readonly created: boolean;
  /** The Bot revision this host reported on creation; later triggers are pinned to it. */
  readonly botRevision?: number | undefined;
}

export interface BotCreateDraft {
  /** Fixed for the whole setup, so a corrected step installs the same logical Bot. */
  readonly logicalBotId: string;
  readonly name: string;
  readonly instructions: string;
  readonly runtimeMode: RuntimeMode;
  /** One choice for every installation, so a local copy never runs beside a cloud mirror. */
  readonly cloudMode: BotCreateCloudMode;
  readonly hosts: readonly BotCreateHost[];
  /** Trigger ids that cloud-any mirrors already hold on another host, by mirror key. */
  readonly mirrorIds: Readonly<Record<string, ScheduledTaskId>>;
}

/** What this client knows about one destination when the draft is reviewed. */
export interface BotCreateHostContext {
  readonly projectIds: ReadonlySet<string>;
  readonly defaultModel: ModelSelection | null;
  /** The host's managed policy refuses the approval mode. */
  readonly runtimeDenial: string | undefined;
  /** First invalid trigger on this host, already translated. */
  readonly triggerError: string | undefined;
  /** The host has Cloudflare dispatch configured. */
  readonly cloud: boolean;
}

export type BotCreateIssue =
  | { readonly kind: "name" | "instructions" | "hosts" }
  | {
      readonly kind: "unknown" | "project" | "model" | "cloud";
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly kind: "runtime" | "trigger";
      readonly environmentId: EnvironmentId;
      readonly message: string;
    }
  | {
      /** Mirrored copies must match exactly, signing secret included, or the cloud refuses them. */
      readonly kind: "mirror" | "mirror_secret";
      readonly title: string;
      readonly environmentIds: readonly EnvironmentId[];
    };

const CREATE_PLAN_PREFIX = "create:";

/** New Bot plans are recognizable after a restart, when only the stored plan is left. */
export const createPlanId = (uuid: string) => `${CREATE_PLAN_PREFIX}${uuid}`;

export function createBotDraft(logicalBotId: string): BotCreateDraft {
  return {
    logicalBotId,
    name: "",
    instructions: "",
    runtimeMode: "approval-required",
    cloudMode: "local",
    hosts: [],
    mirrorIds: {},
  };
}

export function emptyCreateHost(
  environmentId: EnvironmentId,
  projectId: ProjectId | "",
): BotCreateHost {
  return {
    environmentId,
    projectId,
    modelSelection: null,
    triggers: [],
    mirrors: {},
    created: false,
  };
}

/** The mirror group of a trigger on a cloud-any host. Events always stay with their own host. */
export function mirrorKeyOf(
  draft: Pick<BotCreateDraft, "cloudMode">,
  host: Pick<BotCreateHost, "mirrors">,
  trigger: Pick<BotTriggerDraft, "id" | "mode">,
): string | undefined {
  if (draft.cloudMode !== "any") return undefined;
  if (trigger.mode === "event") return trigger.id;
  return host.mirrors[trigger.id] ?? trigger.id;
}

/** Other hosts holding a mirror of this trigger. */
export function mirrorPeers(
  draft: BotCreateDraft,
  environmentId: EnvironmentId,
  trigger: BotTriggerDraft,
): readonly EnvironmentId[] {
  const host = draft.hosts.find((entry) => entry.environmentId === environmentId);
  const key = host && trigger.mode !== "event" ? mirrorKeyOf(draft, host, trigger) : undefined;
  if (key === undefined) return [];
  return draft.hosts.flatMap((other) =>
    other.environmentId !== environmentId &&
    other.triggers.some(
      (entry) => entry.mode !== "event" && mirrorKeyOf(draft, other, entry) === key,
    )
      ? [other.environmentId]
      : [],
  );
}

export type TriggerCopyKind = "mirror" | "copy" | "present";

/** A cloud-any Bot shares a mirror; anything else gets an independent copy with its own id. */
export function triggerCopyKind(
  draft: BotCreateDraft,
  from: EnvironmentId,
  trigger: BotTriggerDraft,
  to: EnvironmentId,
): TriggerCopyKind {
  if (draft.cloudMode !== "any" || trigger.mode === "event") return "copy";
  return mirrorPeers(draft, from, trigger).includes(to) ? "present" : "mirror";
}

/** Adds the trigger to another host. A copy never carries a signing secret. */
export function copyTriggerTo(
  draft: BotCreateDraft,
  from: EnvironmentId,
  trigger: BotTriggerDraft,
  to: EnvironmentId,
  newId: ScheduledTaskId,
): BotCreateDraft {
  const kind = triggerCopyKind(draft, from, trigger, to);
  const source = draft.hosts.find((host) => host.environmentId === from);
  if (kind === "present" || !source) return draft;
  const copy: BotTriggerDraft = {
    ...trigger,
    id: newId,
    signatureSecret: "",
    hasStoredSecret: false,
    dirty: true,
    persisted: false,
  };
  const key = kind === "mirror" ? mirrorKeyOf(draft, source, trigger) : undefined;
  return {
    ...draft,
    hosts: draft.hosts.map((host) =>
      host.environmentId !== to
        ? host
        : {
            ...host,
            triggers: [...host.triggers, copy],
            mirrors: key === undefined ? host.mirrors : { ...host.mirrors, [newId]: key },
          },
    ),
  };
}

/**
 * Saves one trigger on one host. On a cloud-any host the change also reaches its mirrors, which
 * keep their own ids and secrets.
 */
export function applyTriggerEdit(
  draft: BotCreateDraft,
  environmentId: EnvironmentId,
  next: BotTriggerDraft,
): BotCreateDraft {
  const host = draft.hosts.find((entry) => entry.environmentId === environmentId);
  if (!host) return draft;
  const marked: BotTriggerDraft = { ...next, dirty: true, persisted: false };
  const previous = host.triggers.find((trigger) => trigger.id === next.id);
  const key =
    previous && previous.mode !== "event" ? mirrorKeyOf(draft, host, previous) : undefined;
  return {
    ...draft,
    hosts: draft.hosts.map((entry) => {
      if (entry.environmentId === environmentId)
        return {
          ...entry,
          triggers: previous
            ? entry.triggers.map((trigger) => (trigger.id === marked.id ? marked : trigger))
            : [...entry.triggers, marked],
        };
      if (key === undefined) return entry;
      return {
        ...entry,
        triggers: entry.triggers.map((trigger) =>
          trigger.mode !== "event" && mirrorKeyOf(draft, entry, trigger) === key
            ? {
                ...marked,
                id: trigger.id,
                signatureSecret: trigger.signatureSecret,
                hasStoredSecret: trigger.hasStoredSecret,
              }
            : trigger,
        ),
      };
    }),
  };
}

/** This host's Bot. New installations start paused, as the setup promises. */
function createdBotFor(
  draft: BotCreateDraft,
  host: BotCreateHost,
  modelSelection: ModelSelection,
): UltraBot {
  return {
    id: draft.logicalBotId,
    name: draft.name.trim(),
    description: "",
    instructions: draft.instructions.trim(),
    enabled: false,
    projectId: host.projectId as ProjectId,
    modelSelection,
    ...(host.fallbackModelSelection ? { fallbackModelSelection: host.fallbackModelSelection } : {}),
    runtimeMode: draft.runtimeMode,
    interactionMode: "default",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: DEFAULT_BOT_LIMIT_MINUTES,
    ...(draft.cloudMode === "local" ? {} : { cloudMode: draft.cloudMode }),
  };
}

function triggerDefinition(
  trigger: BotTriggerDraft,
  title: string,
  liveTask: ScheduledTask | null = null,
): BotTriggerDefinition | null {
  const schedule = botTriggerScheduleFromDraft(trigger, { liveTask });
  const trimmed = title.trim();
  if (schedule === null || trimmed.length === 0) return null;
  return { title: trimmed, prompt: trigger.assignment.trim(), enabled: trigger.enabled, schedule };
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  );

function signingSecretOf(definition: BotTriggerDefinition): string | undefined {
  const { schedule } = definition;
  return schedule.type === "webhook" ? schedule.signature?.secret : undefined;
}

/** What mirrors must agree on: everything but the secret's value, which is compared apart. */
function mirrorShape(definition: BotTriggerDefinition): string {
  const { schedule } = definition;
  if (schedule.type !== "webhook" || !schedule.signature) return canonical(definition);
  const { secret, secretRef, ...signature } = schedule.signature;
  return canonical({
    ...definition,
    schedule: { ...schedule, signature },
    signed: secret !== undefined || secretRef !== undefined,
  });
}

/**
 * Turns the reviewed draft into exact per-host requests. Each host carries its own project, model,
 * cloud mode and triggers; nothing is copied from another host. Hosts whose Bot already exists
 * only send their remaining triggers, pinned to the Bot revision they reported.
 */
export function buildCreateRequest(
  draft: BotCreateDraft,
  input: {
    readonly planId: string;
    readonly context: (environmentId: EnvironmentId) => BotCreateHostContext | undefined;
    readonly titleOf: (host: BotCreateHost, trigger: BotTriggerDraft) => string;
  },
):
  | {
      readonly ok: true;
      readonly request: BotMutationRequest;
      /** Trigger draft ids per host, in the order their steps are planned. */
      readonly triggerOrder: ReadonlyMap<EnvironmentId, readonly ScheduledTaskId[]>;
    }
  | { readonly ok: false; readonly issues: readonly BotCreateIssue[] } {
  const issues: BotCreateIssue[] = [];
  const creating = draft.hosts.some((host) => !host.created);
  if (creating && draft.name.trim().length === 0) issues.push({ kind: "name" });
  if (creating && draft.instructions.trim().length === 0) issues.push({ kind: "instructions" });
  if (draft.hosts.length === 0) issues.push({ kind: "hosts" });
  const hosts: BotMutationRequest["hosts"][number][] = [];
  const triggerOrder = new Map<EnvironmentId, ScheduledTaskId[]>();
  // Mirrors take the first copy's title, so generated names cannot drift between hosts.
  const mirrors = new Map<
    string,
    { title: string; members: { environmentId: EnvironmentId; definition: BotTriggerDefinition }[] }
  >();
  for (const host of draft.hosts) {
    const { environmentId } = host;
    const context = input.context(environmentId);
    if (context === undefined) {
      issues.push({ kind: "unknown", environmentId });
      continue;
    }
    if (!host.created && draft.cloudMode !== "local" && !context.cloud)
      issues.push({ kind: "cloud", environmentId });
    if (context.triggerError !== undefined)
      issues.push({ kind: "trigger", environmentId, message: context.triggerError });
    const triggers: { trigger: BotTriggerDefinition; id: ScheduledTaskId; match?: string }[] = [];
    for (const trigger of host.triggers) {
      const match = mirrorKeyOf(draft, host, trigger);
      const group = match === undefined ? undefined : mirrors.get(match);
      const definition = triggerDefinition(trigger, group?.title ?? input.titleOf(host, trigger));
      if (definition === null) {
        if (context.triggerError === undefined)
          issues.push({ kind: "trigger", environmentId, message: "" });
        continue;
      }
      if (match !== undefined) {
        const entry = group ?? { title: definition.title, members: [] };
        entry.members.push({ environmentId, definition });
        mirrors.set(match, entry);
      }
      triggers.push({ trigger: definition, id: trigger.id, ...(match ? { match } : {}) });
    }
    triggerOrder.set(
      environmentId,
      triggers.map(({ id }) => id),
    );
    const cloudMode = draft.cloudMode === "local" ? {} : { cloudMode: draft.cloudMode };
    if (host.created) {
      if (triggers.length > 0)
        hosts.push({
          kind: "triggers",
          environmentId,
          botId: draft.logicalBotId,
          ...cloudMode,
          ...(host.botRevision === undefined ? {} : { expectedBotRevision: host.botRevision }),
          changes: triggers.map(({ trigger, match }) => ({
            type: "create",
            trigger,
            ...(match ? { match } : {}),
          })),
        });
      continue;
    }
    if (!host.projectId || !context.projectIds.has(host.projectId))
      issues.push({ kind: "project", environmentId });
    const modelSelection = host.modelSelection ?? context.defaultModel;
    if (modelSelection === null) issues.push({ kind: "model", environmentId });
    if (context.runtimeDenial !== undefined)
      issues.push({ kind: "runtime", environmentId, message: context.runtimeDenial });
    if (modelSelection === null) continue;
    hosts.push({
      kind: "create",
      environmentId,
      bot: createdBotFor(draft, host, modelSelection),
      triggers: triggers.map(({ trigger, match }) => ({ trigger, ...(match ? { match } : {}) })),
    });
  }
  for (const { title, members } of mirrors.values()) {
    if (members.length < 2) continue;
    const environmentIds = [...new Set(members.map((member) => member.environmentId))];
    if (
      environmentIds.length < members.length ||
      new Set(members.map((member) => mirrorShape(member.definition))).size > 1
    ) {
      issues.push({ kind: "mirror", title, environmentIds });
      continue;
    }
    const secrets = new Set(
      members.flatMap((member) => {
        const secret = signingSecretOf(member.definition);
        return secret === undefined ? [] : [secret];
      }),
    );
    if (secrets.size > 1) issues.push({ kind: "mirror_secret", title, environmentIds });
  }
  if (issues.length > 0) return { ok: false, issues };
  const savedMirrorIds = new Map(Object.entries(draft.mirrorIds));
  return {
    ok: true,
    request: {
      planId: input.planId,
      logicalBotId: draft.logicalBotId,
      hosts,
      ...(savedMirrorIds.size > 0 ? { savedMirrorIds } : {}),
    },
    triggerOrder,
  };
}

/**
 * Cloud-any fixed-time mirrors on hosts with different time zones. The cloud runs a mirror once,
 * so the same wall-clock time cannot hold on every host.
 */
export function mirrorZoneDifferences(
  draft: BotCreateDraft,
  zoneOf: (environmentId: EnvironmentId) => string | undefined,
): readonly {
  readonly triggerId: ScheduledTaskId;
  readonly environmentIds: readonly EnvironmentId[];
}[] {
  const groups = new Map<string, { triggerId: ScheduledTaskId; environmentIds: EnvironmentId[] }>();
  for (const host of draft.hosts)
    for (const trigger of host.triggers) {
      const key = mirrorKeyOf(draft, host, trigger);
      if (key === undefined || trigger.mode !== "fixed") continue;
      const group = groups.get(key) ?? { triggerId: trigger.id, environmentIds: [] };
      group.environmentIds.push(host.environmentId);
      groups.set(key, group);
    }
  return [...groups.values()].filter(
    (group) =>
      group.environmentIds.length > 1 &&
      new Set(group.environmentIds.map((environmentId) => zoneOf(environmentId) ?? "")).size > 1,
  );
}

/** Which trigger draft each planned trigger step came from, by operation id. */
export function linkPlanToDrafts(
  plan: BotMutationPlan,
  triggerOrder: ReadonlyMap<EnvironmentId, readonly ScheduledTaskId[]>,
): ReadonlyMap<string, ScheduledTaskId> {
  const links = new Map<string, ScheduledTaskId>();
  for (const host of plan.hosts) {
    const order = triggerOrder.get(host.environmentId) ?? [];
    host.steps
      .filter((step) => step.step.type === "upsertTrigger")
      .forEach((step, index) => {
        const draftId = order[index];
        if (draftId !== undefined) links.set(step.operationId, draftId);
      });
  }
  return links;
}

/** The setup draft and plan links, kept in memory beside a create plan. */
export interface BotCreateContext {
  readonly kind: "create";
  readonly draft: BotCreateDraft;
  readonly links: ReadonlyMap<string, ScheduledTaskId>;
}

function isCreateContext(value: unknown): value is BotCreateContext {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly kind?: unknown }).kind === "create"
  );
}

type UpsertTriggerStep = Extract<BotMutationStep, { type: "upsertTrigger" }>;

const RECOVERED_AT = "1970-01-01T00:00:00.000Z";

/**
 * A new trigger's draft rebuilt from its stored step. Its signing secret was never stored, so a
 * signed trigger asks for it again on this host.
 */
function triggerDraftFromStep(step: UpsertTriggerStep): BotTriggerDraft {
  const { trigger, triggerId } = step;
  const { schedule } = trigger;
  const stored: ScheduledTaskSchedule =
    schedule.type === "webhook"
      ? {
          type: "webhook",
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
  const loaded = taskToBotTriggerDraft({
    id: triggerId,
    title: trigger.title,
    prompt: trigger.prompt,
    enabled: trigger.enabled,
    schedule: stored,
    projectId: ProjectId.make("recovered"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    sendMode: "queue",
    modelSelection: { instanceId: ProviderInstanceId.make("recovered"), model: "recovered" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: RECOVERED_AT,
    updatedAt: RECOVERED_AT,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  });
  // Nothing exists on the host yet, so every field is sent as written.
  const fresh = createEmptyBotTriggerDraft(() => triggerId);
  return {
    ...loaded,
    persisted: false,
    dirty: true,
    savedNextRunAt: null,
    savedEnabled: false,
    savedSignatureEnabled: fresh.savedSignatureEnabled,
    savedSignatureHeader: fresh.savedSignatureHeader,
    savedSignatureEncoding: fresh.savedSignatureEncoding,
    savedSignaturePrefix: fresh.savedSignaturePrefix,
    signatureTouched: loaded.signatureEnabled,
    signatureSecret: "",
    hasStoredSecret: false,
    savedMaxDeliveryAgeMinutes: "",
    savedReplayKey: "",
    savedCoalesceKey: "",
    savedCoalesceWindowSeconds: "",
    savedFilters: [],
  };
}

/** The setup rebuilt from a stored create plan alone, as after a restart. */
function createContextFromPlan(plan: BotMutationPlan): BotCreateContext {
  const bots = plan.hosts.flatMap((host) =>
    host.steps.flatMap(({ step }) => (step.type === "createBot" ? [step.bot] : [])),
  );
  // A previous plan may already have saved a mirror on a host omitted from this correction.
  const mirrorIds: Record<string, ScheduledTaskId> = {};
  const links = new Map<string, ScheduledTaskId>();
  const hosts = plan.hosts.map((host): BotCreateHost => {
    const bot = host.steps.flatMap(({ step }) => (step.type === "createBot" ? [step.bot] : []))[0];
    const triggers = host.steps.flatMap((planned) =>
      planned.step.type === "upsertTrigger" && planned.step.expectedTriggerRevision === null
        ? [{ planned, step: planned.step }]
        : [],
    );
    for (const { planned, step } of triggers) {
      links.set(planned.operationId, step.triggerId);
      if (planned.match !== undefined) mirrorIds[planned.match] = step.triggerId;
    }
    const botRevision = bot ? undefined : triggers[0]?.step.expectedBotRevision;
    return {
      environmentId: host.environmentId,
      projectId: bot?.projectId ?? "",
      modelSelection: bot?.modelSelection ?? null,
      ...(bot?.fallbackModelSelection
        ? { fallbackModelSelection: bot.fallbackModelSelection }
        : {}),
      triggers: triggers.map(({ step }) => triggerDraftFromStep(step)),
      mirrors: Object.fromEntries(
        triggers.flatMap(({ planned, step }) =>
          planned.match === undefined ? [] : [[step.triggerId, planned.match]],
        ),
      ),
      created: bot === undefined,
      ...(botRevision === undefined ? {} : { botRevision }),
    };
  });
  return {
    kind: "create",
    draft: {
      logicalBotId: plan.logicalBotId,
      name: bots[0]?.name ?? "",
      instructions: bots[0]?.instructions ?? "",
      runtimeMode: bots[0]?.runtimeMode ?? "approval-required",
      // A host without its create step keeps only whether it mirrors through the cloud.
      cloudMode: bots[0]
        ? (bots[0].cloudMode ?? "local")
        : plan.hosts.some((host) => host.cloudAny)
          ? "any"
          : "local",
      hosts,
      mirrorIds,
    },
    links,
  };
}

/** The setup behind a create plan: kept in memory, or rebuilt from the stored plan. */
export function createContextOf(entry: {
  readonly progress: BotMutationProgress;
  readonly context: unknown;
}): BotCreateContext | null {
  if (isCreateContext(entry.context)) return entry.context;
  const { plan } = entry.progress;
  return plan.planId.startsWith(CREATE_PLAN_PREFIX) || planKind(plan) === "create"
    ? createContextFromPlan(plan)
    : null;
}

/** Keep the original recovery record until the reviewed replacement is on disk. */
export function createCorrectionSession(entry: Parameters<typeof createContextOf>[0]) {
  if (!canCorrect(botMutationView(entry.progress, []))) return null;
  const context = createContextOf(entry);
  if (!context) return null;
  return {
    draft: correctCreateDraft(context, entry.progress),
    stage: "edit" as const,
    planId: null,
    supersedes: entry.progress.plan.planId,
  };
}

/**
 * What is left to fix after a create plan settled: hosts whose Bot was created keep only the
 * triggers that did not apply, and hosts with nothing left drop out. Nothing applied is resent.
 * Cloud modes stay, and mirrors keep the exact id they already hold on another host. A Bot that
 * changed since it was created is pinned to the revision its own trigger conflict reported.
 */
export function correctCreateDraft(
  context: BotCreateContext,
  progress: BotMutationProgress,
): BotCreateDraft {
  const resultOf = (operationId: string) => {
    const record = progress.records.get(operationId);
    return record?.status === "answered" ? record.result : undefined;
  };
  const applied = (operationId: string) => resultOf(operationId)?.status === "applied";
  const conflicts = botConflictRevisions(progress);
  const mirrorIds: Record<string, ScheduledTaskId> = { ...context.draft.mirrorIds };
  const mirrorTitles = new Map<string, string>();
  for (const host of progress.plan.hosts)
    for (const planned of host.steps)
      if (
        planned.match !== undefined &&
        planned.step.type === "upsertTrigger" &&
        applied(planned.operationId)
      ) {
        mirrorIds[planned.match] = planned.step.triggerId;
        mirrorTitles.set(planned.match, planned.step.trigger.title);
      }
  const hosts = context.draft.hosts.flatMap((host): BotCreateHost[] => {
    const planned = progress.plan.hosts.find((entry) => entry.environmentId === host.environmentId);
    if (planned === undefined) return host.triggers.length > 0 || !host.created ? [host] : [];
    const createStep = planned.steps.find((step) => step.step.type === "createBot");
    const createResult = createStep === undefined ? undefined : resultOf(createStep.operationId);
    const created = host.created || createResult?.status === "applied";
    const receipt =
      createResult?.status === "applied"
        ? (createResult.botRevision ?? host.botRevision)
        : host.botRevision;
    const reported = conflicts.get(host.environmentId);
    const botRevision = reported === undefined ? receipt : Math.max(reported, receipt ?? 0);
    const done = new Set(
      planned.steps
        .filter((step) => step.step.type === "upsertTrigger" && applied(step.operationId))
        .map((step) => context.links.get(step.operationId)),
    );
    const triggers = host.triggers
      .filter((trigger) => !done.has(trigger.id))
      .map((trigger) => {
        const key = mirrorKeyOf(context.draft, host, trigger);
        const title = key === undefined ? undefined : mirrorTitles.get(key);
        return title === undefined ? trigger : { ...trigger, name: title };
      });
    if (created && triggers.length === 0) return [];
    return [
      {
        ...host,
        created,
        triggers,
        ...(botRevision === undefined ? {} : { botRevision }),
      },
    ];
  });
  return { ...context.draft, hosts, mirrorIds };
}

export type CreateHostReadiness = "ready" | "offline" | "outdated" | "denied" | "unsupported";

/** Only a connected, current host that serves revision-checked writes and grants them is offered. */
export function createHostReadiness(
  host: BotsHost,
  destination: BotMutationDestination | undefined,
): CreateHostReadiness {
  if (!host.connected) return "offline";
  if (host.outdated) return "outdated";
  if (destination === undefined || destination.mutationVersion === null) return "unsupported";
  if (!destination.canMutate) return "denied";
  return "ready";
}

// ── Removal and exact-host trigger edits ────────────────────────────────────

export interface RemovalTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly revision: number;
}

export function removalRequest(
  planId: string,
  logicalBotId: string,
  targets: readonly RemovalTarget[],
): BotMutationRequest {
  return {
    planId,
    logicalBotId,
    hosts: targets.map((target) => ({
      kind: "remove",
      environmentId: target.environmentId,
      botId: target.botId,
      expectedRevision: target.revision,
    })),
  };
}

/** The host serves revision-checked Bot and trigger writes. */
export function supportsBotMutations(catalog: ScheduledTaskListResult | null | undefined) {
  return (catalog?.botFeatures?.mutationVersion ?? 0) >= BOT_MUTATION_VERSION;
}

export type TriggerEdit =
  | {
      readonly type: "save";
      readonly triggerId: ScheduledTaskId;
      /** Null creates the trigger under this id. */
      readonly expectedRevision: number | null;
      readonly trigger: BotTriggerDefinition;
    }
  | {
      readonly type: "delete";
      readonly triggerId: ScheduledTaskId;
      readonly expectedRevision: number;
    };

/** One trigger change on one exact installation; untouched triggers get no step. */
export function triggerEditRequest(input: {
  readonly planId: string;
  readonly environmentId: EnvironmentId;
  readonly bot: Pick<UltraBot, "id" | "cloudMode">;
  readonly edit: TriggerEdit;
}): BotMutationRequest {
  const { edit } = input;
  const change: BotTriggerChange =
    edit.type === "delete"
      ? { type: "delete", triggerId: edit.triggerId, expectedRevision: edit.expectedRevision }
      : edit.expectedRevision === null
        ? // A cloud-any create needs a mirror key; this exact-host edit mirrors nothing else.
          { type: "create", trigger: edit.trigger, match: edit.triggerId }
        : {
            type: "update",
            triggerId: edit.triggerId,
            expectedRevision: edit.expectedRevision,
            trigger: edit.trigger,
          };
  return {
    planId: input.planId,
    logicalBotId: input.bot.id,
    hosts: [
      {
        kind: "triggers",
        environmentId: input.environmentId,
        botId: input.bot.id,
        ...(input.bot.cloudMode !== undefined ? { cloudMode: input.bot.cloudMode } : {}),
        changes: [change],
      },
    ],
  };
}

// ── Progress ────────────────────────────────────────────────────────────────

export type BotMutationPlanKind = "create" | "remove" | "triggers";

export function planKind(plan: BotMutationPlan): BotMutationPlanKind {
  const types = plan.hosts.flatMap((host) => host.steps.map((step) => step.step.type));
  if (types.includes("createBot")) return "create";
  if (types.includes("deleteBot")) return "remove";
  return "triggers";
}

export type BotStepStatus =
  | { readonly kind: "applied"; readonly cloudUnverified: boolean }
  | { readonly kind: "conflict"; readonly target: "bot" | "trigger" }
  | { readonly kind: "rejected"; readonly reason: BotMutationRejection; readonly message: string }
  | { readonly kind: "blocked" | "sending" | "not_sent" | "uncertain" }
  | { readonly kind: "held"; readonly hold: BotMutationHold; readonly uncertain: boolean };

export function stepStatus(step: BotMutationStepView, running: boolean): BotStepStatus {
  const { state } = step;
  switch (state.kind) {
    case "applied":
      return { kind: "applied", cloudUnverified: state.cloud === "unverified" };
    case "conflict":
      return { kind: "conflict", target: state.result.target };
    case "rejected":
      return { kind: "rejected", reason: state.result.reason, message: state.result.message };
    case "blocked":
      return { kind: "blocked" };
    case "pending":
    case "uncertain":
      if (state.hold !== null)
        return { kind: "held", hold: state.hold, uncertain: state.kind === "uncertain" };
      if (running) return { kind: "sending" };
      return { kind: state.kind === "uncertain" ? "uncertain" : "not_sent" };
  }
}

/** A step is still to be sent or still waiting on an answer; it keeps its operation here. */
export function hasUnresolved(view: BotMutationView): boolean {
  return view.hosts.some((host) =>
    host.steps.some(({ state }) => state.kind === "pending" || state.kind === "uncertain"),
  );
}

/** Every step has an answer, and at least one cannot finish under this plan. */
export function canCorrect(view: BotMutationView): boolean {
  return view.needsReview && !hasUnresolved(view);
}

/** Every step on every host of this plan was applied. */
export function planFullyApplied(progress: BotMutationProgress): boolean {
  return progress.plan.hosts.every((host) =>
    host.steps.every((step) => {
      const record = progress.records.get(step.operationId);
      return record?.status === "answered" && record.result.status === "applied";
    }),
  );
}

export interface BotEnableTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

/**
 * Where "Create and enable" turns the new Bot on. A Bot is created paused everywhere first; it is
 * enabled only once the whole setup, including any corrections, applied on every host, so a
 * partial setup never leaves some copies running while others are missing.
 */
export function enableTargetsAfterCreate(
  progress: BotMutationProgress,
  requested: readonly BotEnableTarget[] | undefined,
): readonly BotEnableTarget[] {
  if (requested === undefined || requested.length === 0 || !planFullyApplied(progress)) return [];
  return requested;
}
