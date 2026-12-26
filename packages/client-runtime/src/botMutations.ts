import {
  EnvironmentId,
  TrimmedNonEmptyString,
  type ScheduledTaskId,
  type SecretRef,
} from "@t3tools/contracts/baseSchemas";
import {
  BOT_MUTATION_VERSION,
  BotMutationInput,
  BotMutationResult,
  BotMutationStep,
  type BotMutationApplied,
  type BotMutationConflict,
  type BotMutationRejected,
  type BotTriggerDefinition,
} from "@t3tools/contracts/botFleet";
import type { ScheduledTaskListResult, UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

// ── Plan ────────────────────────────────────────────────────────────────────

const PlannedStep = Schema.Struct({
  /** `bot` for the Bot itself, `trigger:<id>` for one trigger; unique within its host. */
  key: TrimmedNonEmptyString,
  operationId: TrimmedNonEmptyString,
  step: BotMutationStep,
  /** The step signs its webhook with a credential held only in memory, never in the plan. */
  credential: Schema.Boolean,
  /** Cloud-any mirror group shared with the same trigger on other hosts. */
  match: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotMutationPlannedStep = typeof PlannedStep.Type;

const HostPlan = Schema.Struct({
  environmentId: EnvironmentId,
  botId: TrimmedNonEmptyString,
  cloudAny: Schema.Boolean,
  steps: Schema.Array(PlannedStep),
});
export type BotMutationHostPlan = typeof HostPlan.Type;

const Plan = Schema.Struct({
  planId: TrimmedNonEmptyString,
  logicalBotId: TrimmedNonEmptyString,
  hosts: Schema.Array(HostPlan),
});
/** A reviewed change, frozen: exact hosts, ids, revisions and operations. Holds no credentials. */
export type BotMutationPlan = typeof Plan.Type;

const MutationRecord = Schema.Union([
  /** Recorded before sending; with no answer the outcome is unknown. */
  Schema.Struct({ status: Schema.Literal("sent") }),
  Schema.Struct({ status: Schema.Literal("answered"), result: BotMutationResult }),
]);
export type BotMutationRecord = typeof MutationRecord.Type;

export interface BotMutationProgress {
  readonly plan: BotMutationPlan;
  /** Keyed by operation id. A step with no record was never sent. */
  readonly records: ReadonlyMap<string, BotMutationRecord>;
}

export type BotMutationCredential = { readonly secret: string } | { readonly secretRef: SecretRef };
/** Signing credentials by operation id. In memory only; re-entered per destination after restart. */
export type BotMutationCredentials = ReadonlyMap<string, BotMutationCredential>;

export interface BotMutationIds {
  readonly newOperationId: () => string;
  readonly newTriggerId: () => ScheduledTaskId;
}

export type BotTriggerChange =
  | {
      readonly type: "create";
      readonly trigger: BotTriggerDefinition;
      /** On a cloud-any Bot, the same key on each host makes one mirrored trigger. */
      readonly match?: string;
    }
  | {
      readonly type: "update";
      readonly triggerId: ScheduledTaskId;
      readonly expectedRevision: number;
      readonly trigger: BotTriggerDefinition;
      readonly match?: string;
    }
  | {
      readonly type: "delete";
      readonly triggerId: ScheduledTaskId;
      readonly expectedRevision: number;
    };

export type BotMutationHostRequest =
  | {
      readonly kind: "create";
      readonly environmentId: EnvironmentId;
      /** This host's own settings; its id is replaced by the plan's logical Bot id. */
      readonly bot: UltraBot;
      readonly triggers: readonly {
        readonly trigger: BotTriggerDefinition;
        readonly match?: string;
      }[];
    }
  | {
      readonly kind: "triggers";
      readonly environmentId: EnvironmentId;
      readonly botId: string;
      readonly cloudMode?: UltraBot["cloudMode"];
      /** Pin edits to the reviewed installation, including new triggers with no prior revision. */
      readonly expectedBotRevision?: number;
      readonly changes: readonly BotTriggerChange[];
    }
  | {
      /** Removes this one installation and its triggers. */
      readonly kind: "remove";
      readonly environmentId: EnvironmentId;
      readonly botId: string;
      readonly expectedRevision: number;
    };

export interface BotMutationRequest {
  readonly planId: string;
  readonly logicalBotId: string;
  readonly hosts: readonly BotMutationHostRequest[];
  /** Cloud-any trigger IDs already saved on destinations omitted from this correction. */
  readonly savedMirrorIds?: ReadonlyMap<string, ScheduledTaskId>;
}

export type BotMutationPlanIssue =
  | { readonly type: "empty" }
  | { readonly type: "duplicate_host"; readonly environmentId: EnvironmentId }
  | {
      readonly type: "duplicate_trigger";
      readonly environmentId: EnvironmentId;
      readonly key: string;
    }
  | { readonly type: "invalid"; readonly environmentId: EnvironmentId; readonly key: string }
  | { readonly type: "mirror_unmatched"; readonly environmentId: EnvironmentId }
  | {
      readonly type: "mirror_mismatch";
      readonly match: string;
      readonly environmentIds: readonly EnvironmentId[];
    };

type UpsertTriggerStep = Extract<BotMutationStep, { type: "upsertTrigger" }>;

const decodeInputExit = Schema.decodeUnknownExit(BotMutationInput);

const signatureOf = (step: BotMutationStep) =>
  step.type === "upsertTrigger" && step.trigger.schedule.type === "webhook"
    ? step.trigger.schedule.signature
    : undefined;

function credentialOf(step: BotMutationStep): BotMutationCredential | undefined {
  const signature = signatureOf(step);
  if (signature?.secretRef !== undefined) return { secretRef: signature.secretRef };
  if (signature?.secret !== undefined) return { secret: signature.secret };
  return undefined;
}

function withoutCredential(step: BotMutationStep): BotMutationStep {
  const signature = signatureOf(step);
  if (step.type !== "upsertTrigger" || step.trigger.schedule.type !== "webhook" || !signature)
    return step;
  const { secret: _secret, secretRef: _secretRef, ...rest } = signature;
  return {
    ...step,
    trigger: { ...step.trigger, schedule: { ...step.trigger.schedule, signature: rest } },
  };
}

function withCredential(step: BotMutationStep, credential: BotMutationCredential | undefined) {
  const signature = signatureOf(step);
  if (
    credential === undefined ||
    step.type !== "upsertTrigger" ||
    step.trigger.schedule.type !== "webhook" ||
    !signature
  )
    return step;
  return {
    ...step,
    trigger: {
      ...step.trigger,
      schedule: { ...step.trigger.schedule, signature: { ...signature, ...credential } },
    },
  } satisfies UpsertTriggerStep;
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  );

const stepBotId = (step: BotMutationStep) => (step.type === "createBot" ? step.bot.id : step.botId);
const stepTriggerId = (step: BotMutationStep) =>
  step.type === "upsertTrigger" || step.type === "deleteTrigger" ? step.triggerId : undefined;
const stepKey = (step: BotMutationStep) => {
  const triggerId = stepTriggerId(step);
  return triggerId === undefined ? "bot" : `trigger:${triggerId}`;
};

interface DraftStep {
  readonly environmentId: EnvironmentId;
  readonly cloudAny: boolean;
  readonly step: BotMutationStep;
  readonly match?: string;
}

/**
 * Freezes a reviewed change into exact per-host steps. A new Bot gets the logical id on every
 * host; local triggers get their own ids per host and cloud-any mirrors share one id per match
 * key. Each host's entry, including its secret, is its own: nothing is copied between hosts.
 */
export function planBotMutation(
  request: BotMutationRequest,
  ids: BotMutationIds,
):
  | {
      readonly ok: true;
      readonly plan: BotMutationPlan;
      readonly credentials: BotMutationCredentials;
    }
  | { readonly ok: false; readonly issues: readonly BotMutationPlanIssue[] } {
  const issues: BotMutationPlanIssue[] = [];
  const seenHosts = new Set<EnvironmentId>();
  const hostSteps = new Map<
    EnvironmentId,
    { botId: string; cloudAny: boolean; steps: DraftStep[] }
  >();
  // Matched cloud-any triggers: an existing mirror id wins, otherwise one new id per key.
  const matchedIds = new Map(request.savedMirrorIds);
  for (const host of request.hosts)
    if (host.kind === "triggers" && host.cloudMode === "any")
      for (const change of host.changes)
        if (change.type === "update" && change.match !== undefined && !matchedIds.has(change.match))
          matchedIds.set(change.match, change.triggerId);
  const mirrorId = (match: string) => {
    let id = matchedIds.get(match);
    if (id === undefined) {
      id = ids.newTriggerId();
      matchedIds.set(match, id);
    }
    return id;
  };

  for (const host of request.hosts) {
    const { environmentId } = host;
    if (seenHosts.has(environmentId)) {
      issues.push({ type: "duplicate_host", environmentId });
      continue;
    }
    seenHosts.add(environmentId);
    const steps: DraftStep[] = [];
    const parentRevision =
      host.kind === "triggers" && host.expectedBotRevision !== undefined
        ? { expectedBotRevision: host.expectedBotRevision }
        : {};
    let botId: string;
    let cloudAny: boolean;
    const createTrigger = (
      trigger: BotTriggerDefinition,
      match: string | undefined,
    ): DraftStep | undefined => {
      if (cloudAny && match === undefined) {
        issues.push({ type: "mirror_unmatched", environmentId });
        return undefined;
      }
      const triggerId = cloudAny && match !== undefined ? mirrorId(match) : ids.newTriggerId();
      return {
        environmentId,
        cloudAny,
        step: {
          type: "upsertTrigger",
          botId,
          triggerId,
          ...parentRevision,
          expectedTriggerRevision: null,
          trigger,
        },
        ...(cloudAny && match !== undefined ? { match } : {}),
      };
    };
    if (host.kind === "create") {
      const {
        avatar: _avatar,
        avatarDraft: _avatarDraft,
        previousAvatar: _previousAvatar,
        ...bot
      } = host.bot;
      botId = request.logicalBotId;
      cloudAny = bot.cloudMode === "any";
      steps.push({
        environmentId,
        cloudAny,
        step: { type: "createBot", bot: { ...bot, id: botId } },
      });
      for (const { trigger, match } of host.triggers) {
        const step = createTrigger(trigger, match);
        if (step) steps.push(step);
      }
    } else if (host.kind === "remove") {
      botId = host.botId;
      cloudAny = false;
      steps.push({
        environmentId,
        cloudAny,
        step: { type: "deleteBot", botId, expectedRevision: host.expectedRevision },
      });
    } else {
      botId = host.botId;
      cloudAny = host.cloudMode === "any";
      for (const change of host.changes) {
        if (change.type === "create") {
          const step = createTrigger(change.trigger, change.match);
          if (step) steps.push(step);
        } else if (change.type === "update") {
          const match = cloudAny ? change.match : undefined;
          steps.push({
            environmentId,
            cloudAny,
            step: {
              type: "upsertTrigger",
              botId,
              triggerId: change.triggerId,
              ...parentRevision,
              expectedTriggerRevision: change.expectedRevision,
              trigger: change.trigger,
            },
            ...(match === undefined ? {} : { match }),
          });
        } else
          steps.push({
            environmentId,
            cloudAny,
            step: {
              type: "deleteTrigger",
              botId,
              triggerId: change.triggerId,
              ...parentRevision,
              expectedTriggerRevision: change.expectedRevision,
            },
          });
      }
    }
    const keys = new Set<string>();
    for (const { step } of steps) {
      const key = stepKey(step);
      if (keys.has(key)) issues.push({ type: "duplicate_trigger", environmentId, key });
      keys.add(key);
    }
    if (steps.length > 0) hostSteps.set(environmentId, { botId, cloudAny, steps });
  }

  // Mirrors must agree exactly, or the cloud gateway refuses them.
  const groups = new Map<string, DraftStep[]>();
  for (const { steps } of hostSteps.values())
    for (const draft of steps)
      if (draft.match !== undefined)
        groups.set(draft.match, [...(groups.get(draft.match) ?? []), draft]);
  for (const [match, members] of groups) {
    // Secrets count by presence here; literal values are compared below.
    const shape = ({ step }: DraftStep) => {
      const bare = withoutCredential(step) as UpsertTriggerStep;
      return canonical({
        triggerId: bare.triggerId,
        trigger: bare.trigger,
        signed: credentialOf(step) !== undefined,
      });
    };
    const secrets = new Set(
      members.flatMap(({ step }) => {
        const credential = credentialOf(step);
        return credential !== undefined && "secret" in credential ? [credential.secret] : [];
      }),
    );
    const sameHost =
      new Set(members.map(({ environmentId }) => environmentId)).size < members.length;
    const idMismatch = members.some(
      ({ step }) => step.type === "upsertTrigger" && step.triggerId !== matchedIds.get(match),
    );
    if (sameHost || idMismatch || new Set(members.map(shape)).size > 1 || secrets.size > 1)
      issues.push({
        type: "mirror_mismatch",
        match,
        environmentIds: [...new Set(members.map(({ environmentId }) => environmentId))],
      });
  }

  const credentials = new Map<string, BotMutationCredential>();
  const hosts: BotMutationHostPlan[] = [];
  for (const [environmentId, host] of hostSteps) {
    const steps: BotMutationPlannedStep[] = [];
    for (const draft of host.steps) {
      const operationId = ids.newOperationId();
      const key = stepKey(draft.step);
      const decoded = decodeInputExit({
        version: BOT_MUTATION_VERSION,
        operationId,
        step: draft.step,
      });
      if (Exit.isFailure(decoded)) {
        issues.push({ type: "invalid", environmentId, key });
        continue;
      }
      const credential = credentialOf(decoded.value.step);
      if (credential !== undefined) credentials.set(operationId, credential);
      steps.push({
        key,
        operationId,
        step: withoutCredential(decoded.value.step),
        credential: credential !== undefined,
        ...(draft.match === undefined ? {} : { match: draft.match }),
      });
    }
    hosts.push({ environmentId, botId: host.botId, cloudAny: host.cloudAny, steps });
  }
  if (hosts.length === 0 && issues.length === 0) issues.push({ type: "empty" });
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    plan: { planId: request.planId, logicalBotId: request.logicalBotId, hosts },
    credentials,
  };
}

export const startBotMutationProgress = (plan: BotMutationPlan): BotMutationProgress => ({
  plan,
  records: new Map(),
});

// ── Gates and state ─────────────────────────────────────────────────────────

/** What this client knows of a destination right now. Absent from the list means out of scope. */
export interface BotMutationDestination {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  /** This client holds the grant for `bots.mutate` (the command's `permissionAtom`). */
  readonly canMutate: boolean;
  /** Only a successful catalog read can establish that legacy writes are needed. */
  readonly legacy?: true;
  readonly mutationVersion: number | null;
}

export function botMutationDestination(input: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly canMutate: boolean;
  readonly catalog: ScheduledTaskListResult | undefined;
}): BotMutationDestination {
  return {
    environmentId: input.environmentId,
    connected: input.connected,
    canMutate: input.canMutate,
    mutationVersion: input.catalog?.botFeatures?.mutationVersion ?? null,
    ...(input.connected && input.catalog && input.catalog.botFeatures?.mutationVersion === undefined
      ? { legacy: true as const }
      : {}),
  };
}

export type BotMutationHold =
  | "unavailable"
  | "offline"
  | "denied"
  | "unsupported"
  /** The Bot this trigger belongs to is not created yet. */
  | "parent"
  /** A signed trigger whose credential must be entered again for this destination. */
  | "needs_credential"
  /** Two hosts of one cloud-any mirror were given different secrets. */
  | "mirror_mismatch";

const HOST_HOLDS = new Set<BotMutationHold>(["unavailable", "offline", "denied", "unsupported"]);

export type BotMutationStepState =
  | {
      readonly kind: "applied";
      readonly result: BotMutationApplied;
      /** A cloud-any write is local until cloud sync proves otherwise; never verified here. */
      readonly cloud: "unverified" | null;
    }
  | { readonly kind: "conflict"; readonly result: BotMutationConflict }
  | { readonly kind: "rejected"; readonly result: BotMutationRejected }
  /** The Bot this trigger belongs to conflicted or was rejected; the trigger is never sent. */
  | { readonly kind: "blocked" }
  /** `uncertain`: sent without an answer; the next run resends the same operation. */
  | { readonly kind: "pending" | "uncertain"; readonly hold: BotMutationHold | null };

function hostHold(
  host: BotMutationHostPlan,
  destinations: ReadonlyMap<EnvironmentId, BotMutationDestination>,
): BotMutationHold | null {
  const destination = destinations.get(host.environmentId);
  if (destination === undefined) return "unavailable";
  if (!destination.connected) return "offline";
  if (!destination.canMutate) return "denied";
  if (destination.mutationVersion === null || destination.mutationVersion < BOT_MUTATION_VERSION)
    return "unsupported";
  return null;
}

/** Match groups whose literal secrets differ; their unresolved steps wait. */
function mismatchedMirrors(plan: BotMutationPlan, credentials: BotMutationCredentials) {
  const secrets = new Map<string, Set<string>>();
  for (const host of plan.hosts)
    for (const planned of host.steps) {
      const credential = credentials.get(planned.operationId);
      if (planned.match === undefined || credential === undefined || !("secret" in credential))
        continue;
      secrets.set(planned.match, (secrets.get(planned.match) ?? new Set()).add(credential.secret));
    }
  return new Set([...secrets].filter(([, values]) => values.size > 1).map(([match]) => match));
}

function stepState(
  host: BotMutationHostPlan,
  planned: BotMutationPlannedStep,
  records: ReadonlyMap<string, BotMutationRecord>,
  destinations: ReadonlyMap<EnvironmentId, BotMutationDestination>,
  credentials: BotMutationCredentials,
  mismatched: ReadonlySet<string>,
): BotMutationStepState {
  const record = records.get(planned.operationId);
  if (record?.status === "answered") {
    const { result } = record;
    if (result.status === "applied")
      return { kind: "applied", result, cloud: host.cloudAny ? "unverified" : null };
    return result.status === "conflict"
      ? { kind: "conflict", result }
      : { kind: "rejected", result };
  }
  const parent = host.steps[0];
  let parentHold = false;
  if (parent !== undefined && parent !== planned && parent.step.type === "createBot") {
    const parentRecord = records.get(parent.operationId);
    if (parentRecord?.status === "answered" && parentRecord.result.status !== "applied")
      return { kind: "blocked" };
    parentHold = parentRecord?.status !== "answered";
  }
  const kind = record?.status === "sent" ? "uncertain" : "pending";
  const hold =
    hostHold(host, destinations) ??
    (parentHold
      ? "parent"
      : planned.credential && !credentials.has(planned.operationId)
        ? "needs_credential"
        : planned.match !== undefined && mismatched.has(planned.match)
          ? "mirror_mismatch"
          : null);
  return { kind, hold };
}

export interface BotMutationStepView {
  readonly key: string;
  readonly operationId: string;
  readonly type: BotMutationStep["type"];
  readonly triggerId?: ScheduledTaskId;
  readonly state: BotMutationStepState;
}

export interface BotMutationView {
  readonly hosts: readonly {
    readonly environmentId: EnvironmentId;
    readonly botId: string;
    readonly steps: readonly BotMutationStepView[];
  }[];
  /** Every step applied or the requested Bot removal was already satisfied. */
  readonly complete: boolean;
  /** A step conflicted, was rejected or was blocked by its Bot; this plan cannot finish it. */
  readonly needsReview: boolean;
  /** A run now would send something. */
  readonly retryable: boolean;
  /** Something unresolved is held by a gate. */
  readonly waiting: boolean;
}

const destinationMap = (destinations: readonly BotMutationDestination[]) =>
  new Map(destinations.map((destination) => [destination.environmentId, destination]));

export function botMutationView(
  progress: BotMutationProgress,
  destinations: readonly BotMutationDestination[],
  credentials: BotMutationCredentials = new Map(),
): BotMutationView {
  const live = destinationMap(destinations);
  const mismatched = mismatchedMirrors(progress.plan, credentials);
  const hosts = progress.plan.hosts.map((host) => ({
    environmentId: host.environmentId,
    botId: host.botId,
    steps: host.steps.map((planned): BotMutationStepView => {
      const triggerId = stepTriggerId(planned.step);
      return {
        key: planned.key,
        operationId: planned.operationId,
        type: planned.step.type,
        ...(triggerId === undefined ? {} : { triggerId }),
        state: stepState(host, planned, progress.records, live, credentials, mismatched),
      };
    }),
  }));
  // Another client may already have removed this target. Keep the actual response.
  const states = hosts.flatMap((host) =>
    host.steps.flatMap(({ type, state }) =>
      state.kind === "rejected" &&
      state.result.reason === "not_found" &&
      (type === "deleteBot" || (type === "deleteTrigger" && state.result.target === "trigger"))
        ? []
        : [state],
    ),
  );
  return {
    hosts,
    complete: states.every(({ kind }) => kind === "applied"),
    needsReview: states.some(
      ({ kind }) => kind === "conflict" || kind === "rejected" || kind === "blocked",
    ),
    retryable: states.some(
      (state) => (state.kind === "pending" || state.kind === "uncertain") && state.hold === null,
    ),
    waiting: states.some(
      (state) => (state.kind === "pending" || state.kind === "uncertain") && state.hold !== null,
    ),
  };
}

/**
 * The Bot revision each host reported when one of its trigger writes conflicted on the Bot
 * itself, the newest if several did. Only a re-reviewed correction pins to it; retries keep the
 * planned revision, and trigger conflicts, refusals and mismatched answers report nothing.
 */
export function botConflictRevisions(
  progress: BotMutationProgress,
): ReadonlyMap<EnvironmentId, number> {
  const revisions = new Map<EnvironmentId, number>();
  for (const host of progress.plan.hosts)
    for (const planned of host.steps) {
      const record = progress.records.get(planned.operationId);
      if (planned.step.type !== "upsertTrigger" || record?.status !== "answered") continue;
      const { result } = record;
      if (
        result.status !== "conflict" ||
        result.target !== "bot" ||
        result.botId !== host.botId ||
        !answers(planned, result)
      )
        continue;
      const known = revisions.get(host.environmentId);
      revisions.set(host.environmentId, Math.max(known ?? 0, result.currentRevision));
    }
  return revisions;
}

// ── Run ─────────────────────────────────────────────────────────────────────

/** An answer counts only if it names exactly the operation, step, Bot and trigger sent. */
function answers(planned: BotMutationPlannedStep, result: BotMutationResult) {
  const triggerId = stepTriggerId(planned.step);
  return (
    result.operationId === planned.operationId &&
    result.step === planned.step.type &&
    result.botId === stepBotId(planned.step) &&
    result.triggerId === triggerId &&
    (result.step !== "createBot" || result.status !== "applied" || result.botRevision !== undefined)
  );
}

function redact(result: BotMutationResult, credentials: BotMutationCredentials): BotMutationResult {
  if (result.status !== "rejected") return result;
  let message = result.message;
  for (const credential of credentials.values()) {
    const value = "secret" in credential ? credential.secret : credential.secretRef;
    if (value.length > 0) message = message.split(value).join("[redacted]");
  }
  return message === result.message ? result : { ...result, message };
}

export interface BotMutationRun {
  /** The newest state, including any answer that could not be saved. */
  readonly progress: BotMutationProgress;
  /** False when a save failed; the run stopped there and sent nothing it could not record first. */
  readonly saved: boolean;
}

export interface BotMutationRunOptions {
  readonly send: (
    environmentId: EnvironmentId,
    input: BotMutationInput,
  ) => Promise<BotMutationResult>;
  /** Current scope with live connection, grant and feature version, read just before the run. */
  readonly destinations: readonly BotMutationDestination[];
  readonly credentials?: BotMutationCredentials;
  /** Awaited before each send and after each answer; must store the progress durably. */
  readonly persist: (progress: BotMutationProgress) => Promise<void>;
}

const running = new Set<string>();

/**
 * Sends every unresolved step the gates allow, each with its planned operation, and returns the
 * new progress. Run again with that progress, even after a restart, to finish what is left.
 */
export async function runBotMutationPlan(
  progress: BotMutationProgress,
  options: BotMutationRunOptions,
): Promise<BotMutationRun> {
  const { planId } = progress.plan;
  if (running.has(planId)) throw new Error("This Bot change is already being saved.");
  running.add(planId);
  try {
    return await runOnce(progress, options);
  } finally {
    running.delete(planId);
  }
}

async function runOnce(
  progress: BotMutationProgress,
  options: BotMutationRunOptions,
): Promise<BotMutationRun> {
  const { plan } = progress;
  const credentials = options.credentials ?? new Map<string, BotMutationCredential>();
  const live = destinationMap(options.destinations);
  const mismatched = mismatchedMirrors(plan, credentials);
  const records = new Map(progress.records);
  const snapshot = (): BotMutationProgress => ({ plan, records: new Map(records) });

  // Serialized, and each write takes the newest state, so storage never moves backwards.
  let chain: Promise<void> = Promise.resolve();
  let failed = false;
  const checkpoint = async () => {
    const write = chain.then(() => options.persist(snapshot()));
    chain = write.catch(() => undefined);
    try {
      await write;
      return true;
    } catch {
      failed = true;
      return false;
    }
  };

  const runHost = async (host: BotMutationHostPlan) => {
    for (const planned of host.steps) {
      if (failed) return;
      const state = stepState(host, planned, records, live, credentials, mismatched);
      if (state.kind !== "pending" && state.kind !== "uncertain") continue;
      if (state.hold !== null) {
        if (HOST_HOLDS.has(state.hold)) return;
        continue;
      }
      let step = planned.step;
      const parent = host.steps[0];
      if (step.type === "upsertTrigger" && parent?.step.type === "createBot") {
        // A retry must target the Bot as created, even if its live catalog has since advanced.
        const receipt = records.get(parent.operationId);
        if (
          receipt?.status !== "answered" ||
          receipt.result.status !== "applied" ||
          receipt.result.botRevision === undefined
        )
          return;
        step = { ...step, expectedBotRevision: receipt.result.botRevision };
      }
      const previous = records.get(planned.operationId);
      records.set(planned.operationId, { status: "sent" });
      if (!(await checkpoint())) {
        if (previous === undefined) records.delete(planned.operationId);
        else records.set(planned.operationId, previous);
        return;
      }
      let result: BotMutationResult;
      try {
        result = await options.send(host.environmentId, {
          version: BOT_MUTATION_VERSION,
          operationId: planned.operationId,
          step: withCredential(step, credentials.get(planned.operationId)),
        });
      } catch {
        // Unknown outcome: the step stays sent and this host waits for the next run.
        return;
      }
      if (!answers(planned, result)) return;
      records.set(planned.operationId, { status: "answered", result: redact(result, credentials) });
      if (!(await checkpoint())) return;
    }
  };

  await Promise.all(plan.hosts.map(runHost));
  await chain;
  return { progress: snapshot(), saved: !failed };
}

// ── Persistence ─────────────────────────────────────────────────────────────

const StoredProgress = Schema.Struct({
  format: Schema.Literal(1),
  plan: Plan,
  records: Schema.Array(Schema.Tuple([TrimmedNonEmptyString, MutationRecord])),
});
const StoredProgressJson = Schema.fromJsonString(StoredProgress);
const encodeStored = Schema.encodeSync(StoredProgressJson);
const decodeStored = Schema.decodeUnknownExit(StoredProgressJson, { onExcessProperty: "error" });

export function encodeBotMutationProgress(progress: BotMutationProgress): string {
  return encodeStored({ format: 1, plan: progress.plan, records: [...progress.records] });
}

/** A plan this client would have written itself, or null. Never recovers part of a record. */
function validPlan(plan: BotMutationPlan) {
  const operations = new Set<string>();
  const environments = new Set<EnvironmentId>();
  for (const host of plan.hosts) {
    if (environments.has(host.environmentId) || host.steps.length === 0) return false;
    environments.add(host.environmentId);
    const keys = new Set<string>();
    for (const [index, planned] of host.steps.entries()) {
      const { step } = planned;
      if (
        operations.has(planned.operationId) ||
        keys.has(planned.key) ||
        planned.key !== stepKey(step) ||
        stepBotId(step) !== host.botId ||
        credentialOf(step) !== undefined ||
        (planned.credential && !signatureOf(step)) ||
        (planned.match !== undefined && (!host.cloudAny || step.type !== "upsertTrigger")) ||
        ((step.type === "createBot" || step.type === "deleteBot") && index !== 0) ||
        (step.type === "deleteBot" && host.steps.length !== 1) ||
        Exit.isFailure(
          decodeInputExit({
            version: BOT_MUTATION_VERSION,
            operationId: planned.operationId,
            step,
          }),
        )
      )
        return false;
      operations.add(planned.operationId);
      keys.add(planned.key);
    }
  }
  return true;
}

export function decodeBotMutationProgress(text: string): BotMutationProgress | null {
  const decoded = decodeStored(text);
  if (Exit.isFailure(decoded)) return null;
  const { plan, records } = decoded.value;
  if (!validPlan(plan)) return null;
  const planned = new Map(
    plan.hosts.flatMap((host) => host.steps.map((step) => [step.operationId, step] as const)),
  );
  const map = new Map<string, BotMutationRecord>();
  for (const [operationId, record] of records) {
    const step = planned.get(operationId);
    if (step === undefined || map.has(operationId)) return null;
    if (record.status === "answered" && !answers(step, record.result)) return null;
    map.set(operationId, record);
  }
  return { plan, records: map };
}

/** Durable storage the client provides, one entry per plan id. */
export interface BotMutationStorage {
  readonly read: (planId: string) => Promise<string | null>;
  readonly write: (planId: string, encoded: string) => Promise<void>;
  readonly remove: (planId: string) => Promise<void>;
  readonly list: () => Promise<readonly string[]>;
}

export const botMutationPersister =
  (storage: BotMutationStorage) =>
  (progress: BotMutationProgress): Promise<void> =>
    storage.write(progress.plan.planId, encodeBotMutationProgress(progress));

/** Every stored plan that decodes cleanly; `invalid` lists ids that did not, for the client to drop. */
export async function loadBotMutations(storage: BotMutationStorage): Promise<{
  readonly progress: readonly BotMutationProgress[];
  readonly invalid: readonly string[];
}> {
  const progress: BotMutationProgress[] = [];
  const invalid: string[] = [];
  for (const planId of await storage.list()) {
    const text = await storage.read(planId);
    const decoded = text === null ? null : decodeBotMutationProgress(text);
    if (decoded === null || decoded.plan.planId !== planId) invalid.push(planId);
    else progress.push(decoded);
  }
  return { progress, invalid };
}
