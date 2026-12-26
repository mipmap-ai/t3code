import {
  botConflictRevisions,
  botMutationView,
  decodeBotMutationProgress,
  encodeBotMutationProgress,
  type BotMutationDestination,
  type BotMutationHold,
  type BotMutationHostPlan,
  type BotMutationHostRequest,
  type BotMutationPlan,
  type BotMutationPlannedStep,
  type BotMutationPlanIssue,
  type BotMutationProgress,
  type BotMutationRequest,
  type BotMutationStepState,
  type BotMutationStepView,
  type BotMutationView,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import type { BotTriggerPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import {
  BOT_EVENT_DELAY_UNIT_SECONDS,
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  formatBotTriggerForecastSlot,
  intervalFromEveryMs,
  reconcileSavedBotTriggerDraft,
  resolveBotTriggerTitle,
  toLocalDateTimeInput,
  validateBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { webhookFilterDrafts } from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  type EnvironmentId,
  type ProjectId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { BOT_MUTATION_VERSION, type BotTriggerDefinition } from "@t3tools/contracts/botFleet";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type {
  ScheduledTask,
  ScheduledTaskListResult,
  ScheduledTaskUpsertSchedule,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { DEFAULT_BOT_LIMIT_MINUTES } from "@t3tools/shared/botReadiness";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural } from "gt-i18n";

import type { MessageResolver } from "../../../i18n/messages.ts";
import {
  botTriggerDraftSignature,
  normalizeFriendlyBotTrigger,
  type RemovedBotTrigger,
} from "../botFormHelpers.ts";

// ── Recovery file ───────────────────────────────────────────────────────────

/** One cache file for every unfinished reviewed change, written atomically like the thread outbox. */
export const BOT_CHANGES_FILE = "bot-changes.json";

export interface BotChange {
  readonly planId: string;
  /** The Bot's name at review, for lists. Never a credential. */
  readonly label: string;
  readonly createdAt: number;
  readonly progress: BotMutationProgress;
  /** New Bot draft trigger IDs by operation, so a restart can rebuild a correction exactly. */
  readonly triggerKeys?: Readonly<Record<string, string>> | undefined;
}

const StoredChange = Schema.Struct({
  planId: Schema.String,
  label: Schema.String,
  createdAt: Schema.Number,
  progress: Schema.String,
  triggerKeys: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), changes: Schema.Array(Schema.Unknown) }),
  ),
);
const decodeStoredChange = Schema.decodeUnknownOption(StoredChange);

export function encodeBotChangesFile(changes: Iterable<BotChange>): string {
  return JSON.stringify({
    version: 1,
    changes: [...changes].map((change) => ({
      planId: change.planId,
      label: change.label,
      createdAt: change.createdAt,
      progress: encodeBotMutationProgress(change.progress),
      ...(change.triggerKeys === undefined ? {} : { triggerKeys: change.triggerKeys }),
    })),
  });
}

/** Every change that decodes with the shared codec. One unreadable change drops only itself. */
export function decodeBotChangesFile(text: string | undefined): readonly BotChange[] {
  if (text === undefined || text === "") return [];
  const file = decodeFile(text);
  if (Option.isNone(file)) return [];
  const changes: BotChange[] = [];
  const seen = new Set<string>();
  for (const raw of file.value.changes) {
    const stored = decodeStoredChange(raw);
    if (Option.isNone(stored)) continue;
    const progress = decodeBotMutationProgress(stored.value.progress);
    if (progress === null || progress.plan.planId !== stored.value.planId) continue;
    if (seen.has(stored.value.planId)) continue;
    seen.add(stored.value.planId);
    changes.push({
      planId: stored.value.planId,
      label: stored.value.label,
      createdAt: stored.value.createdAt,
      progress,
      ...(stored.value.triggerKeys === undefined ? {} : { triggerKeys: stored.value.triggerKeys }),
    });
  }
  return changes;
}

/** A change is listed when any of its hosts is in the current Settings scope. */
export function botChangeInScope(
  change: Pick<BotChange, "progress">,
  scope: ReadonlySet<EnvironmentId>,
): boolean {
  return change.progress.plan.hosts.some((host) => scope.has(host.environmentId));
}

/** Nothing left that a run could still send; refused steps are final for their plan. */
export function botChangeSettled(view: BotMutationView): boolean {
  return !view.retryable && !view.waiting;
}

/**
 * The open changes with `change` recorded in place of the exact settled changes it corrects, for
 * the one write made before anything is sent. Null when any of them moved on since review: changed,
 * gone, sending, for another Bot or no longer settled.
 */
export function supersedeBotChanges(input: {
  readonly current: ReadonlyMap<string, BotChange>;
  readonly change: BotChange;
  readonly superseded: readonly BotChange[];
  readonly running: ReadonlySet<string>;
  readonly destinations: readonly BotMutationDestination[];
}): ReadonlyMap<string, BotChange> | null {
  const { current, change, superseded } = input;
  const stale = superseded.some(
    (older) =>
      current.get(older.planId) !== older ||
      input.running.has(older.planId) ||
      older.progress.plan.logicalBotId !== change.progress.plan.logicalBotId ||
      !botChangeSettled(botMutationView(older.progress, input.destinations)),
  );
  if (stale) return null;
  const next = new Map(current);
  for (const older of superseded) next.delete(older.planId);
  return next.set(change.planId, change);
}

/** Undoes {@link supersedeBotChanges} after its write failed, keeping anything else that moved. */
export function restoreSupersededBotChanges(
  current: ReadonlyMap<string, BotChange>,
  planId: string,
  superseded: readonly BotChange[],
): ReadonlyMap<string, BotChange> {
  const next = new Map(current);
  next.delete(planId);
  for (const older of superseded) if (!next.has(older.planId)) next.set(older.planId, older);
  return next;
}

/** Which drafts have a save in flight. `claim` is synchronous and fails while the key is held. */
export interface DraftSaveHolds {
  readonly claim: (key: string) => boolean;
  readonly release: (key: string) => void;
}

/**
 * One save per draft at a time, across repeated taps and a reopened review. The draft is held from
 * before the first await until `apply` has recorded what the save left, so the next attempt reads
 * the plan this one made. Returns null, without saving, while another save holds the draft.
 */
export async function saveDraftOnce<T>(
  holds: DraftSaveHolds,
  key: string,
  save: () => Promise<T>,
  apply: (result: T) => void,
): Promise<T | null> {
  if (!holds.claim(key)) return null;
  try {
    const result = await save();
    apply(result);
    return result;
  } finally {
    holds.release(key);
  }
}

// ── Feature detection ───────────────────────────────────────────────────────

export function botMutationsSupported(catalog: ScheduledTaskListResult | null | undefined) {
  return (catalog?.botFeatures?.mutationVersion ?? 0) >= BOT_MUTATION_VERSION;
}

/**
 * How this client may write a Bot on one host right now. The older unguarded commands apply only
 * when a loaded catalog proves the host predates reviewed changes; an unloaded one waits.
 */
export type BotWriteAccess = "guarded" | "legacy" | "denied" | "unknown";

export function botWriteAccess(destination: BotMutationDestination | undefined): BotWriteAccess {
  if (destination === undefined || !destination.connected) return "unknown";
  if (!destination.canMutate) return "denied";
  if (destination.legacy === true) return "legacy";
  return (destination.mutationVersion ?? 0) >= BOT_MUTATION_VERSION ? "guarded" : "unknown";
}

export function botWriteAccessText(
  access: Exclude<BotWriteAccess, "guarded" | "legacy">,
  resolve: MessageResolver = mSource,
): string {
  return access === "denied"
    ? resolve(msg("You can’t change Bots on this environment"))
    : resolve(msg("This environment’s Bots are not loaded yet. Reconnect and try again."));
}

/** A live run or queued request on this installation; removing it now would cut that off. */
export function botInstallationRunning(
  live: { readonly active: number; readonly queued: number } | undefined,
  triggers: readonly Pick<ScheduledTask, "lastRunStatus">[],
): boolean {
  return (
    (live?.active ?? 0) + (live?.queued ?? 0) > 0 ||
    triggers.some((trigger) => trigger.lastRunStatus === "running")
  );
}

const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  );

// ── Presentation ────────────────────────────────────────────────────────────

export type BotChangeTone = "done" | "waiting" | "danger" | "muted";

export interface BotChangeStepRow {
  readonly key: string;
  readonly title: string;
  readonly state: BotMutationStepState;
  readonly text: string;
  readonly tone: BotChangeTone;
}

export function botChangeStepTitle(
  planned: BotMutationPlannedStep,
  liveTriggerTitle: string | undefined,
  resolve: MessageResolver = mSource,
): string {
  const { step } = planned;
  switch (step.type) {
    case "createBot":
      return resolve(msg`Create “${{ name: step.bot.name }}”`);
    case "deleteBot":
      return resolve(msg("Remove the Bot and its triggers"));
    case "upsertTrigger":
      return step.expectedTriggerRevision === null
        ? resolve(msg`Add trigger “${{ title: step.trigger.title }}”`)
        : resolve(msg`Update trigger “${{ title: step.trigger.title }}”`);
    case "deleteTrigger":
      return liveTriggerTitle === undefined
        ? resolve(msg("Remove a trigger"))
        : resolve(msg`Remove trigger “${{ title: liveTriggerTitle }}”`);
  }
}

export function botChangeStateText(
  state: BotMutationStepState,
  resolve: MessageResolver = mSource,
): { readonly text: string; readonly tone: BotChangeTone } {
  switch (state.kind) {
    case "applied":
      return {
        text:
          state.cloud === "unverified"
            ? resolve(msg("Saved here · cloud sync not confirmed yet"))
            : resolve(msg({ context: "a saved Bot change" })`Saved`),
        tone: "done",
      };
    case "blocked":
      return {
        text: resolve(msg("Not sent because the Bot was not created")),
        tone: "danger",
      };
    case "conflict":
      return {
        text:
          state.result.target === "bot"
            ? resolve(msg("The Bot changed on this environment after review. Nothing was written."))
            : state.result.expectedRevision === null
              ? resolve(msg("A trigger with this ID already exists. Nothing was written."))
              : resolve(
                  msg(
                    "This trigger changed on this environment after review. Nothing was written.",
                  ),
                ),
        tone: "danger",
      };
    case "rejected":
      return { text: botRejectionText(state.result, resolve), tone: "danger" };
    case "pending":
    case "uncertain":
      return holdText(state.kind, state.hold, resolve);
  }
}

function botRejectionText(
  result: Extract<BotMutationStepState, { kind: "rejected" }>["result"],
  resolve: MessageResolver,
): string {
  switch (result.reason) {
    case "refused":
      return result.message.trim() === ""
        ? resolve(msg("This environment refused the change."))
        : result.message;
    case "not_found":
      return result.target === "trigger"
        ? resolve(msg("This trigger no longer exists here."))
        : resolve(msg("This Bot no longer exists here."));
    case "foreign":
      return resolve(msg("This trigger belongs to something else on this environment."));
    case "already_exists":
      return resolve(msg("A Bot with this ID already exists on this environment."));
    case "operation_reused":
      return resolve(msg("This environment already applied a different change with this ID."));
    case "unsupported_version":
      return resolve(msg("Update this environment to save from here."));
  }
}

function holdText(
  kind: "pending" | "uncertain",
  hold: BotMutationHold | null,
  resolve: MessageResolver,
): { readonly text: string; readonly tone: BotChangeTone } {
  switch (hold) {
    case null:
      return kind === "uncertain"
        ? { text: resolve(msg("Sent · outcome unknown. Retry to check.")), tone: "waiting" }
        : { text: resolve(msg("Not sent yet")), tone: "muted" };
    case "unavailable":
      return { text: resolve(msg("Outside the selected environments")), tone: "muted" };
    case "offline":
      return { text: resolve(msg("Offline · waiting to reconnect")), tone: "waiting" };
    case "denied":
      return { text: resolve(msg("You can’t change Bots on this environment")), tone: "danger" };
    case "unsupported":
      return { text: resolve(msg("Update this environment to save from here.")), tone: "danger" };
    case "parent":
      return { text: resolve(msg("Waits for the Bot to be created")), tone: "muted" };
    case "needs_credential":
      return { text: resolve(msg("Needs its signing secret entered again")), tone: "danger" };
    case "mirror_mismatch":
      return { text: resolve(msg("Signing secrets differ between environments")), tone: "danger" };
  }
}

/** Plan and view steps in the same order, ready to list. */
export function botChangeStepRows(
  host: BotMutationHostPlan,
  viewSteps: readonly BotMutationStepView[],
  liveTriggerTitles: ReadonlyMap<string, string>,
  resolve: MessageResolver = mSource,
): readonly BotChangeStepRow[] {
  return host.steps.flatMap((planned, index) => {
    const view = viewSteps[index];
    if (view === undefined || view.operationId !== planned.operationId) return [];
    const triggerId = view.triggerId;
    const { text, tone } = botChangeStateText(view.state, resolve);
    return [
      {
        key: planned.operationId,
        title: botChangeStepTitle(
          planned,
          triggerId === undefined ? undefined : liveTriggerTitles.get(triggerId),
          resolve,
        ),
        state: view.state,
        text,
        tone,
      },
    ];
  });
}

/** One line for a change in a list: what is saved, what waits and what needs another look. */
export function botChangeSummary(
  view: BotMutationView,
  resolve: MessageResolver = mSource,
): string {
  const states = view.hosts.flatMap((host) => host.steps.map((step) => step.state.kind));
  const saved = states.filter((kind) => kind === "applied").length;
  const refused = states.filter(
    (kind) => kind === "conflict" || kind === "rejected" || kind === "blocked",
  ).length;
  const open = states.length - saved - refused;
  const parts = [resolve(msg`${{ saved }} of ${{ total: states.length }} saved`)];
  if (refused > 0)
    parts.push(
      resolve(
        msg`${plural(
          { count: refused },
          {
            one: part`${{ count: refused }} needs review`,
            other: part`${{ count: refused }} need review`,
          },
        )}`,
      ),
    );
  if (open > 0) parts.push(resolve(msg`${{ count: open }} waiting`));
  return parts.join(" · ");
}

/** Applies the destinations a client knows now; hosts it cannot see are held, never sent. */
export function viewBotChange(
  change: Pick<BotChange, "progress">,
  destinations: readonly BotMutationDestination[],
): BotMutationView {
  return botMutationView(change.progress, destinations);
}

// ── New Bot ─────────────────────────────────────────────────────────────────

export type NewBotCloudMode = "local" | "pinned" | "any";

/** One destination's own settings. Nothing here is copied to another host. */
export interface NewBotHostDraft {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly modelSelection: ModelSelection | null;
  /** Used when the Bot's own model can't run; absent for none. */
  readonly fallbackModelSelection?: ModelSelection | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly cloudMode: NewBotCloudMode;
}

/** A destination that already has this Bot, at the revision its creation returned. */
export interface NewBotCreated {
  readonly environmentId: EnvironmentId;
  readonly botRevision: number;
}

type ById<T> = Readonly<Record<string, T>>;

export interface NewBotDraft {
  readonly key: string;
  /** Planned once, so every destination and every retry names the same logical Bot. */
  readonly logicalBotId: string;
  readonly name: string;
  readonly instructions: string;
  readonly enabled: boolean;
  /** Destinations with work left. A created one only takes the triggers it still lacks. */
  readonly hosts: readonly NewBotHostDraft[];
  /** Shared trigger settings. Signing is per destination: `signed` and `secrets`. */
  readonly triggers: readonly BotTriggerDraft[];
  /** Never planned to create again; their later triggers name this revision. */
  readonly created: readonly NewBotCreated[];
  /** Trigger IDs each destination already saved, by draft trigger ID then environment. */
  readonly saved: ById<ById<ScheduledTaskId>>;
  /** Cloud-any mirror IDs already planned, by draft trigger ID, so corrections keep them. */
  readonly mirrors: ById<ScheduledTaskId>;
  /** Destinations a trigger is limited to; absent means every destination. */
  readonly targets: ById<readonly EnvironmentId[]>;
  /** Webhook triggers that check a signature. The header settings live on the trigger. */
  readonly signed: ById<boolean>;
  /** Signing secrets by draft trigger ID then environment. In memory only, never copied. */
  readonly secrets: ById<ById<string>>;
}

export function emptyNewBotDraft(key: string, logicalBotId: string): NewBotDraft {
  return {
    key,
    logicalBotId,
    name: "",
    instructions: "",
    enabled: false,
    hosts: [],
    triggers: [],
    created: [],
    saved: {},
    mirrors: {},
    targets: {},
    signed: {},
    secrets: {},
  };
}

export type NewBotHostStatus =
  | "ready"
  | "offline"
  | "loading"
  | "outdated"
  | "unsupported"
  | "denied";

/** Whether a destination can take a new Bot now; only `ready` ones can be chosen. */
export function newBotHostStatus(input: {
  readonly connected: boolean;
  readonly outdated: boolean;
  readonly configLoaded: boolean;
  readonly canMutate: boolean;
  readonly catalog: ScheduledTaskListResult | null;
}): NewBotHostStatus {
  if (!input.connected) return "offline";
  if (input.outdated) return "outdated";
  if (input.catalog === null || !input.configLoaded) return "loading";
  if (!botMutationsSupported(input.catalog)) return "unsupported";
  return input.canMutate ? "ready" : "denied";
}

/** What a destination allows, read from its live config and catalog. */
export interface NewBotHostContext {
  readonly timeZone: string | undefined;
  readonly offersOnce: boolean;
  readonly webhookDenial: string | undefined;
  readonly cloud: boolean;
  readonly projectIds: ReadonlySet<string>;
  readonly runtimeMode: (requested: RuntimeMode) => RuntimeMode;
}

export type NewBotIssue =
  | { readonly kind: "name" | "instructions" | "hosts" }
  | {
      readonly kind: "project" | "model" | "cloud" | "unavailable";
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly kind: "trigger";
      readonly environmentId: EnvironmentId;
      readonly triggerId: ScheduledTaskId;
      readonly message: string;
    }
  | {
      readonly kind: "secret";
      readonly environmentId: EnvironmentId;
      readonly triggerId: ScheduledTaskId;
    }
  /** Cloud-any destinations of one signed trigger were given different secrets. */
  | { readonly kind: "secret_mismatch"; readonly triggerId: ScheduledTaskId }
  | { readonly kind: "plan"; readonly issue: BotMutationPlanIssue };

export function newBotCreatedRevision(
  draft: Pick<NewBotDraft, "created">,
  environmentId: EnvironmentId,
): number | undefined {
  return draft.created.find((entry) => entry.environmentId === environmentId)?.botRevision;
}

/** Destinations that should get this trigger, saved or not. */
export function newBotTriggerHosts(
  draft: Pick<NewBotDraft, "hosts" | "targets">,
  triggerId: string,
): readonly EnvironmentId[] {
  const chosen = draft.hosts.map((host) => host.environmentId);
  const limit = draft.targets[triggerId];
  return limit === undefined ? chosen : chosen.filter((id) => limit.includes(id));
}

/** Triggers this destination still needs, in draft order. */
export function newBotTriggersFor(
  draft: NewBotDraft,
  environmentId: EnvironmentId,
): readonly BotTriggerDraft[] {
  return draft.triggers.filter(
    (trigger) =>
      newBotTriggerHosts(draft, trigger.id).includes(environmentId) &&
      draft.saved[trigger.id]?.[environmentId] === undefined,
  );
}

/** Destinations this submission plans: no Bot yet, or a Bot still missing a trigger. */
export function pendingNewBotHosts(draft: NewBotDraft): readonly NewBotHostDraft[] {
  return draft.hosts.filter(
    (host) =>
      newBotCreatedRevision(draft, host.environmentId) === undefined ||
      newBotTriggersFor(draft, host.environmentId).length > 0,
  );
}

/** Destinations whose Bot this submission creates; only these take project and model. */
export function uncreatedNewBotHosts(draft: NewBotDraft): readonly NewBotHostDraft[] {
  return draft.hosts.filter(
    (host) => newBotCreatedRevision(draft, host.environmentId) === undefined,
  );
}

/** A trigger any destination saved is fixed: every other copy must match it. */
export function newBotTriggerEditable(draft: NewBotDraft, triggerId: string): boolean {
  return Object.keys(draft.saved[triggerId] ?? {}).length === 0;
}

export function newBotTriggerSigned(draft: NewBotDraft, trigger: BotTriggerDraft): boolean {
  return trigger.mode === "webhook" && draft.signed[trigger.id] === true;
}

/** The trigger as one destination saves it, with only that destination's secret. */
export function newBotTriggerForHost(
  draft: NewBotDraft,
  trigger: BotTriggerDraft,
  environmentId: EnvironmentId,
): BotTriggerDraft {
  const signed = newBotTriggerSigned(draft, trigger);
  return normalizeFriendlyBotTrigger({
    ...trigger,
    signatureEnabled: signed,
    savedSignatureEnabled: false,
    signatureTouched: signed,
    signatureSecret: signed ? (draft.secrets[trigger.id]?.[environmentId] ?? "") : "",
    hasStoredSecret: false,
  });
}

/** Drops a destination's own copy of a secret; it is never moved to another destination. */
function withoutSecretsOutside(
  secrets: ById<ById<string>>,
  keep: (triggerId: string, environmentId: string) => boolean,
): ById<ById<string>> {
  return Object.fromEntries(
    Object.entries(secrets).map(([triggerId, byHost]) => [
      triggerId,
      Object.fromEntries(
        Object.entries(byHost).filter(([environmentId]) => keep(triggerId, environmentId)),
      ),
    ]),
  );
}

export function toggleNewBotHost(draft: NewBotDraft, host: NewBotHostDraft): NewBotDraft {
  const { environmentId } = host;
  if (newBotCreatedRevision(draft, environmentId) !== undefined) return draft;
  if (draft.hosts.some((entry) => entry.environmentId === environmentId))
    return {
      ...draft,
      hosts: draft.hosts.filter((entry) => entry.environmentId !== environmentId),
      secrets: withoutSecretsOutside(draft.secrets, (_, id) => id !== environmentId),
    };
  return { ...draft, hosts: [...draft.hosts, host] };
}

export function setNewBotTriggerSigned(
  draft: NewBotDraft,
  triggerId: string,
  signed: boolean,
): NewBotDraft {
  if (!newBotTriggerEditable(draft, triggerId)) return draft;
  const { [triggerId]: _dropped, ...secrets } = draft.secrets;
  return {
    ...draft,
    signed: { ...draft.signed, [triggerId]: signed },
    ...(signed ? {} : { secrets }),
  };
}

export function setNewBotTriggerSecret(
  draft: NewBotDraft,
  triggerId: string,
  environmentId: EnvironmentId,
  secret: string,
): NewBotDraft {
  return {
    ...draft,
    secrets: {
      ...draft.secrets,
      [triggerId]: { ...draft.secrets[triggerId], [environmentId]: secret.trim() },
    },
  };
}

/** Removes a trigger from destinations still waiting for it; saved copies stay. */
export function removeNewBotTrigger(draft: NewBotDraft, triggerId: string): NewBotDraft {
  const saved = Object.keys(draft.saved[triggerId] ?? {}) as EnvironmentId[];
  const secrets = withoutSecretsOutside(draft.secrets, (id) => id !== triggerId);
  if (saved.length === 0)
    return {
      ...draft,
      triggers: draft.triggers.filter((trigger) => trigger.id !== triggerId),
      secrets,
    };
  return { ...draft, targets: { ...draft.targets, [triggerId]: saved }, secrets };
}

/**
 * Moves the destinations still waiting for a partly saved trigger into a new, editable copy, so
 * a refused one can be corrected without touching saved ones. Cloud-any copies must match their
 * mirror exactly and are never split.
 */
export function splitNewBotTrigger(
  draft: NewBotDraft,
  triggerId: string,
  newId: ScheduledTaskId,
): NewBotDraft | null {
  const trigger = draft.triggers.find((entry) => entry.id === triggerId);
  if (trigger === undefined || newBotTriggerEditable(draft, triggerId)) return null;
  const hosts = newBotTriggerHosts(draft, triggerId);
  const saved = draft.saved[triggerId] ?? {};
  const waiting = hosts.filter((id) => saved[id] === undefined);
  const cloudAny = (id: EnvironmentId) =>
    draft.hosts.find((host) => host.environmentId === id)?.cloudMode === "any";
  if (waiting.length === 0 || waiting.some(cloudAny)) return null;
  const secrets = draft.secrets[triggerId] ?? {};
  return {
    ...draft,
    triggers: [...draft.triggers, { ...trigger, id: newId, persisted: false, dirty: true }],
    targets: {
      ...draft.targets,
      [triggerId]: hosts.filter((id) => saved[id] !== undefined),
      [newId]: waiting,
    },
    signed: { ...draft.signed, [newId]: draft.signed[triggerId] === true },
    secrets: {
      ...withoutSecretsOutside(draft.secrets, (id) => id !== triggerId),
      [newId]: Object.fromEntries(
        Object.entries(secrets).filter(([id]) => waiting.includes(id as EnvironmentId)),
      ),
    },
  };
}

/** One title per trigger, the same on every destination so cloud mirrors match exactly. */
export function newBotTriggerTitles(
  draft: Pick<NewBotDraft, "triggers">,
  options: {
    readonly nowMs: number;
    readonly timeZone: string | undefined;
    readonly locale: string;
    readonly resolve: MessageResolver;
  },
): ReadonlyMap<ScheduledTaskId, string> {
  const normalized = draft.triggers.map(normalizeFriendlyBotTrigger);
  return new Map(
    normalized.map((trigger) => [trigger.id, resolveBotTriggerTitle(trigger, normalized, options)]),
  );
}

/** The zone every chosen destination shares, or undefined when they differ or one is unknown. */
export function sharedTimeZone(zones: readonly (string | undefined)[]): string | undefined {
  const [first] = zones;
  return first !== undefined && zones.every((zone) => zone === first) ? first : undefined;
}

export function newBotIssues(
  draft: NewBotDraft,
  contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>,
  options: { readonly nowMs: number; readonly resolve: MessageResolver },
): readonly NewBotIssue[] {
  const issues: NewBotIssue[] = [];
  const hosts = pendingNewBotHosts(draft);
  const creates = uncreatedNewBotHosts(draft).length > 0;
  if (draft.name.trim() === "") issues.push({ kind: "name" });
  if (creates && draft.instructions.trim() === "") issues.push({ kind: "instructions" });
  if (hosts.length === 0) issues.push({ kind: "hosts" });
  for (const host of hosts) {
    const context = contexts.get(host.environmentId);
    if (context === undefined) {
      issues.push({ kind: "unavailable", environmentId: host.environmentId });
      continue;
    }
    if (newBotCreatedRevision(draft, host.environmentId) === undefined) {
      if (host.projectId === null || !context.projectIds.has(host.projectId))
        issues.push({ kind: "project", environmentId: host.environmentId });
      if (host.modelSelection === null)
        issues.push({ kind: "model", environmentId: host.environmentId });
      if (host.cloudMode !== "local" && !context.cloud)
        issues.push({ kind: "cloud", environmentId: host.environmentId });
    }
    for (const trigger of newBotTriggersFor(draft, host.environmentId)) {
      const forHost = newBotTriggerForHost(draft, trigger, host.environmentId);
      if (forHost.signatureEnabled && forHost.signatureSecret === "") {
        issues.push({ kind: "secret", environmentId: host.environmentId, triggerId: trigger.id });
        continue;
      }
      const message = validateBotTriggerDraft(forHost, {
        offersOnce: context.offersOnce,
        webhookDenial: context.webhookDenial,
        requiresSignature: context.runtimeMode(host.runtimeMode) === "full-access",
        nowMs: options.nowMs,
        resolve: options.resolve,
      });
      if (message)
        issues.push({
          kind: "trigger",
          environmentId: host.environmentId,
          triggerId: trigger.id,
          message,
        });
    }
  }
  // The cloud refuses mirrors signed with different secrets; each host still types its own.
  for (const trigger of draft.triggers) {
    if (!newBotTriggerSigned(draft, trigger)) continue;
    const entered = hosts
      .filter(
        (host) =>
          host.cloudMode === "any" &&
          newBotTriggersFor(draft, host.environmentId).some((entry) => entry.id === trigger.id),
      )
      .map((host) => draft.secrets[trigger.id]?.[host.environmentId] ?? "")
      .filter((secret) => secret !== "");
    if (new Set(entered).size > 1) issues.push({ kind: "secret_mismatch", triggerId: trigger.id });
  }
  return issues;
}

export function botTriggerDefinition(
  trigger: BotTriggerDraft,
  title: string,
): BotTriggerDefinition | null {
  const normalized = normalizeFriendlyBotTrigger(trigger);
  const schedule = botTriggerScheduleFromDraft(normalized, { liveTask: null });
  if (schedule === null || title.trim() === "") return null;
  return {
    title: title.trim(),
    prompt: normalized.assignment.trim(),
    enabled: normalized.enabled,
    schedule,
  };
}

/**
 * A draft trigger that serializes back to `definition`, for a change recovered after a restart.
 * Signing secrets are not part of a definition here; each destination enters its own again.
 */
export function botTriggerDraftFromDefinition(
  definition: BotTriggerDefinition,
  id: ScheduledTaskId,
  nowMs: number,
): { readonly trigger: BotTriggerDraft; readonly signed: boolean } {
  const base: BotTriggerDraft = {
    ...createEmptyBotTriggerDraft(() => id, { nowMs }),
    name: definition.title,
    assignment: definition.prompt,
    enabled: definition.enabled,
  };
  const { schedule } = definition;
  switch (schedule.type) {
    case "interval": {
      const interval = intervalFromEveryMs(schedule.everyMs);
      return {
        trigger: {
          ...base,
          mode: "interval",
          intervalAmount: interval.amount,
          intervalUnit: interval.unit,
          preservedEveryMs: interval.amount === "" ? schedule.everyMs : null,
        },
        signed: false,
      };
    }
    case "fixed_time":
      return {
        trigger: {
          ...base,
          mode: "fixed",
          timeOfDay: schedule.timeOfDay,
          weekdays: schedule.weekdays ?? [0, 1, 2, 3, 4, 5, 6],
        },
        signed: false,
      };
    case "once":
      return {
        trigger: {
          ...base,
          mode: "once",
          runAt: toLocalDateTimeInput(new Date(Date.parse(schedule.runAt))),
          savedRunAt: schedule.runAt,
        },
        signed: false,
      };
    case "event": {
      const delay = schedule.delaySeconds ?? 0;
      const unit = delay % 3600 === 0 ? "hours" : delay % 60 === 0 ? "minutes" : "seconds";
      return {
        trigger: {
          ...base,
          mode: "event",
          eventName: schedule.event,
          eventRef: schedule.ref ?? "",
          eventCooldownSeconds:
            schedule.cooldownSeconds === undefined ? "" : String(schedule.cooldownSeconds),
          eventDelayAmount: delay > 0 ? String(delay / BOT_EVENT_DELAY_UNIT_SECONDS[unit]) : "",
          eventDelayUnit: delay > 0 ? unit : "minutes",
        },
        signed: false,
      };
    }
    case "webhook": {
      const { signature, dedupe } = schedule;
      return {
        trigger: {
          ...base,
          mode: "webhook",
          ...(signature
            ? {
                signatureHeader: signature.header,
                signatureEncoding: signature.encoding,
                signaturePrefix: signature.prefix,
              }
            : {}),
          maxDeliveryAgeMinutes:
            schedule.maxDeliveryAgeMinutes == null ? "" : String(schedule.maxDeliveryAgeMinutes),
          replayKey: dedupe?.replayKey ?? "",
          coalesceKey: dedupe?.coalesceKey ?? "",
          coalesceWindowSeconds:
            dedupe?.coalesceWindowSeconds === undefined ? "" : String(dedupe.coalesceWindowSeconds),
          filters: webhookFilterDrafts(schedule.filters),
        },
        signed: signature != null,
      };
    }
  }
}

function newBotInstallation(
  draft: NewBotDraft,
  host: NewBotHostDraft,
  context: NewBotHostContext,
): UltraBot | null {
  if (host.projectId === null || host.modelSelection === null) return null;
  return {
    id: draft.logicalBotId,
    name: draft.name.trim(),
    description: "",
    instructions: draft.instructions.trim(),
    enabled: draft.enabled,
    projectId: host.projectId,
    modelSelection: host.modelSelection,
    ...(host.fallbackModelSelection ? { fallbackModelSelection: host.fallbackModelSelection } : {}),
    runtimeMode: context.runtimeMode(host.runtimeMode),
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: DEFAULT_BOT_LIMIT_MINUTES,
    ...(host.cloudMode === "local" ? {} : { cloudMode: host.cloudMode }),
  };
}

export interface NewBotRequest {
  readonly request: Omit<BotMutationRequest, "planId">;
  /** Draft trigger IDs by destination, in the order its trigger steps are planned. */
  readonly origins: readonly {
    readonly environmentId: EnvironmentId;
    readonly keys: readonly string[];
  }[];
}

/**
 * The reviewed request for what is still owed: a create with every trigger for a destination
 * without the Bot, and only missing triggers, pinned to the creation revision, for one that has
 * it. A trigger's draft ID is its cloud-any match key; saved mirrors keep their ID.
 */
export function newBotRequest(
  draft: NewBotDraft,
  titles: ReadonlyMap<ScheduledTaskId, string>,
  contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>,
): NewBotRequest | null {
  const hosts: BotMutationHostRequest[] = [];
  const origins: { environmentId: EnvironmentId; keys: string[] }[] = [];
  for (const host of pendingNewBotHosts(draft)) {
    const context = contexts.get(host.environmentId);
    if (context === undefined) return null;
    const owed = newBotTriggersFor(draft, host.environmentId);
    const triggers: { trigger: BotTriggerDefinition; match: string }[] = [];
    for (const trigger of owed) {
      const definition = botTriggerDefinition(
        newBotTriggerForHost(draft, trigger, host.environmentId),
        titles.get(trigger.id) ?? "",
      );
      if (definition === null) return null;
      triggers.push({ trigger: definition, match: trigger.id });
    }
    const botRevision = newBotCreatedRevision(draft, host.environmentId);
    if (botRevision === undefined) {
      const bot = newBotInstallation(draft, host, context);
      if (bot === null) return null;
      hosts.push({ kind: "create", environmentId: host.environmentId, bot, triggers });
    } else
      hosts.push({
        kind: "triggers",
        environmentId: host.environmentId,
        botId: draft.logicalBotId,
        expectedBotRevision: botRevision,
        ...(host.cloudMode === "local" ? {} : { cloudMode: host.cloudMode }),
        changes: triggers.map(({ trigger, match }) => ({ type: "create", trigger, match })),
      });
    origins.push({ environmentId: host.environmentId, keys: owed.map((trigger) => trigger.id) });
  }
  return {
    request: {
      logicalBotId: draft.logicalBotId,
      hosts,
      savedMirrorIds: new Map(
        Object.entries(draft.mirrors).filter(([key]) =>
          draft.triggers.some((trigger) => trigger.id === key),
        ),
      ),
    },
    origins,
  };
}

/** Draft trigger IDs by operation, so answers map back to the draft even after a restart. */
export function newBotStepKeys(
  plan: BotMutationPlan,
  origins: NewBotRequest["origins"],
): Readonly<Record<string, string>> | null {
  const keys: Record<string, string> = {};
  for (const origin of origins) {
    const host = plan.hosts.find((entry) => entry.environmentId === origin.environmentId);
    const steps = host?.steps.filter((planned) => planned.step.type === "upsertTrigger") ?? [];
    if (steps.length !== origin.keys.length) return null;
    steps.forEach((planned, index) => {
      keys[planned.operationId] = origin.keys[index]!;
    });
  }
  return keys;
}

const answeredApplied = (progress: BotMutationProgress, operationId: string) => {
  const record = progress.records.get(operationId);
  return record?.status === "answered" && record.result.status === "applied" ? record.result : null;
};

/**
 * Records what a change applied: each created Bot with its revision, each saved trigger per
 * destination (its title fixed, so later copies match) and every planned cloud-any mirror ID.
 * A created Bot that changed since takes the revision its own trigger conflict reported.
 * Applying the same progress twice changes nothing.
 */
export function applyNewBotProgress(
  draft: NewBotDraft,
  change: Pick<BotChange, "progress" | "triggerKeys">,
): NewBotDraft {
  const { progress } = change;
  if (progress.plan.logicalBotId !== draft.logicalBotId) return draft;
  const created = new Map(draft.created.map((entry) => [entry.environmentId, entry.botRevision]));
  const saved: Record<string, Record<string, ScheduledTaskId>> = Object.fromEntries(
    Object.entries(draft.saved).map(([key, byHost]) => [key, { ...byHost }]),
  );
  const mirrors: Record<string, ScheduledTaskId> = { ...draft.mirrors };
  const titles = new Map<string, string>();
  for (const host of progress.plan.hosts)
    for (const planned of host.steps) {
      const applied = answeredApplied(progress, planned.operationId);
      const { step } = planned;
      if (step.type === "createBot" && applied?.botRevision !== undefined)
        created.set(host.environmentId, applied.botRevision);
      if (step.type !== "upsertTrigger") continue;
      const key = change.triggerKeys?.[planned.operationId] ?? planned.match;
      if (key === undefined) continue;
      if (planned.match !== undefined) mirrors[key] = step.triggerId;
      if (applied === null) continue;
      saved[key] = { ...saved[key], [host.environmentId]: step.triggerId };
      titles.set(key, step.trigger.title);
    }
  for (const [environmentId, current] of botConflictRevisions(progress)) {
    const known = created.get(environmentId);
    if (known !== undefined && current > known) created.set(environmentId, current);
  }
  return {
    ...draft,
    created: [...created].map(([environmentId, botRevision]) => ({ environmentId, botRevision })),
    saved,
    mirrors,
    triggers: draft.triggers.map((trigger) => {
      const title = titles.get(trigger.id);
      return title === undefined || trigger.name === title ? trigger : { ...trigger, name: title };
    }),
  };
}

/** Destinations whose Bot this change created. */
export function createdHosts(progress: BotMutationProgress): readonly EnvironmentId[] {
  return progress.plan.hosts.flatMap((host) => {
    const first = host.steps[0];
    return first?.step.type === "createBot" && answeredApplied(progress, first.operationId)
      ? [host.environmentId]
      : [];
  });
}

/** Destinations whose create was refused, so a corrected draft can plan them again. */
export function refusedCreateHosts(progress: BotMutationProgress): readonly EnvironmentId[] {
  return progress.plan.hosts.flatMap((host) => {
    const first = host.steps[0];
    if (first?.step.type !== "createBot") return [];
    const record = progress.records.get(first.operationId);
    return record?.status === "answered" && record.result.status !== "applied"
      ? [host.environmentId]
      : [];
  });
}

/** Steps of a New Bot change only: creates, and trigger creates pinned to a creation revision. */
export function isNewBotPlan(plan: BotMutationPlan): boolean {
  return plan.hosts.every((host) =>
    host.steps.every(
      ({ step }, index) =>
        (step.type === "createBot" && index === 0) ||
        (step.type === "upsertTrigger" &&
          step.expectedTriggerRevision === null &&
          (host.steps[0]?.step.type === "createBot" || step.expectedBotRevision !== undefined)),
    ),
  );
}

/**
 * The draft that corrects a settled New Bot change, rebuilt from the change alone when the
 * original draft did not survive a restart. Saved Bots and triggers are recorded so they are
 * never sent again; refused creates keep their settings and every trigger they would have made,
 * and refused triggers on created Bots stay owed there. Secrets are entered again.
 */
export function newBotDraftFromChange(
  change: Pick<BotChange, "label" | "progress" | "triggerKeys">,
  options: { readonly key: string; readonly nowMs: number; readonly newId: () => string },
): NewBotDraft | null {
  const { progress } = change;
  const { plan } = progress;
  if (!isNewBotPlan(plan)) return null;
  const view = botMutationView(progress, []);
  if (view.hosts.some((host) => host.steps.some((step) => !isSettledStep(step.state)))) return null;
  const draft = emptyNewBotDraft(options.key, plan.logicalBotId);
  const reported = botConflictRevisions(progress);
  const mirrors: Record<string, ScheduledTaskId> = {};
  const saved: Record<string, ById<ScheduledTaskId>> = {};
  let shared: UltraBot | undefined;
  const hosts: NewBotHostDraft[] = [];
  const triggers = new Map<string, BotTriggerDraft>();
  const targets: Record<string, EnvironmentId[]> = {};
  const signed: Record<string, boolean> = {};
  const created: NewBotCreated[] = [];
  const byDefinition = new Map<string, string>();
  for (const host of plan.hosts) {
    const first = host.steps[0]?.step;
    let cloudMode: NewBotCloudMode = host.cloudAny ? "any" : "local";
    let settings: Pick<
      NewBotHostDraft,
      "projectId" | "modelSelection" | "fallbackModelSelection" | "runtimeMode"
    > = {
      projectId: null,
      modelSelection: null,
      runtimeMode: "approval-required",
    };
    if (first?.type === "createBot") {
      shared ??= first.bot;
      cloudMode = first.bot.cloudMode ?? "local";
      settings = {
        projectId: first.bot.projectId,
        modelSelection: first.bot.modelSelection,
        ...(first.bot.fallbackModelSelection
          ? { fallbackModelSelection: first.bot.fallbackModelSelection }
          : {}),
        runtimeMode: first.bot.runtimeMode,
      };
      const applied = answeredApplied(progress, host.steps[0]!.operationId);
      if (applied?.botRevision !== undefined)
        created.push({
          environmentId: host.environmentId,
          botRevision: Math.max(applied.botRevision, reported.get(host.environmentId) ?? 0),
        });
    } else if (first?.type === "upsertTrigger" && first.expectedBotRevision !== undefined)
      created.push({
        environmentId: host.environmentId,
        botRevision: Math.max(first.expectedBotRevision, reported.get(host.environmentId) ?? 0),
      });
    let owesWork = !created.some((entry) => entry.environmentId === host.environmentId);
    for (const planned of host.steps) {
      const { step } = planned;
      if (step.type !== "upsertTrigger") continue;
      const fingerprint = canonicalJson(step.trigger);
      const key =
        change.triggerKeys?.[planned.operationId] ??
        planned.match ??
        byDefinition.get(fingerprint) ??
        options.newId();
      byDefinition.set(fingerprint, key);
      if (!triggers.has(key)) {
        const restored = botTriggerDraftFromDefinition(
          step.trigger,
          ScheduledTaskId.make(key),
          options.nowMs,
        );
        triggers.set(key, restored.trigger);
        if (restored.signed) signed[key] = true;
      }
      if (planned.match !== undefined) mirrors[key] = step.triggerId;
      if (answeredApplied(progress, planned.operationId))
        saved[key] = { ...saved[key], [host.environmentId]: step.triggerId };
      else {
        targets[key] = [...(targets[key] ?? []), host.environmentId];
        owesWork = true;
      }
    }
    if (owesWork) hosts.push({ environmentId: host.environmentId, cloudMode, ...settings });
  }
  // Only triggers some destination still owes are listed; saved ones stay recorded above.
  const owed = [...triggers].filter(([key]) => targets[key] !== undefined);
  return {
    ...draft,
    name: shared?.name ?? change.label,
    instructions: shared?.instructions ?? "",
    enabled: shared?.enabled ?? false,
    hosts,
    created,
    saved,
    mirrors,
    triggers: owed.map(([, trigger]) => trigger),
    targets: Object.fromEntries(owed.map(([key]) => [key, targets[key]!])),
    signed: Object.fromEntries(owed.flatMap(([key]) => (signed[key] ? [[key, true]] : []))),
  };
}

const isSettledStep = (state: BotMutationStepState) =>
  state.kind !== "pending" && state.kind !== "uncertain";

// ── Removal ─────────────────────────────────────────────────────────────────

export interface BotInstallationRef {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  /** `botIdentities[].revision` as last read; a newer Bot under the same ID then conflicts. */
  readonly revision: number;
}

export function botRemovalRequest(
  logicalBotId: string,
  installations: readonly BotInstallationRef[],
): Omit<BotMutationRequest, "planId"> {
  return {
    logicalBotId,
    hosts: installations.map((installation) => ({
      kind: "remove",
      environmentId: installation.environmentId,
      botId: installation.botId,
      expectedRevision: installation.revision,
    })),
  };
}

/** The installation's revision on its host, or null when that host predates revisions. */
export function botInstallationRevision(
  catalog: ScheduledTaskListResult | null | undefined,
  botId: string,
): number | null {
  if (!botMutationsSupported(catalog)) return null;
  return catalog?.botIdentities?.find((identity) => identity.botId === botId)?.revision ?? null;
}

// ── Guarded trigger edits on one host ───────────────────────────────────────

/** What was sent for one trigger, so its answer can be applied to the editor's draft. */
export interface BotTriggerSubmission {
  readonly trigger: BotTriggerDraft;
  readonly signature: string;
  readonly title: string;
  readonly schedule: ScheduledTaskUpsertSchedule;
}

export interface BotPendingTriggerChange {
  readonly planId: string;
  /** Every trigger with an unanswered step, including removals. */
  readonly triggerIds: readonly string[];
  readonly submissions: Readonly<Record<string, BotTriggerSubmission>>;
}

export interface PreparedBotTrigger {
  readonly trigger: BotTriggerDraft;
  readonly title: string;
  readonly schedule: ScheduledTaskUpsertSchedule;
}

/**
 * Changes for one host's triggers by stable ID and the revision the editor opened on. Null when
 * an edited or removed trigger has no known revision, so the caller keeps the older path.
 */
export function guardedTriggerChanges(input: {
  readonly triggers: readonly PreparedBotTrigger[];
  readonly removed: readonly Pick<RemovedBotTrigger, "id">[];
  readonly revisions: Readonly<Record<string, number>>;
}): {
  readonly changes: readonly BotTriggerChange[];
  readonly submissions: Readonly<Record<string, BotTriggerSubmission>>;
  /** IDs to hand the planner for creates, in order, so each keeps its draft ID. */
  readonly createIds: readonly ScheduledTaskId[];
} | null {
  const changes: BotTriggerChange[] = [];
  const submissions: Record<string, BotTriggerSubmission> = {};
  const createIds: ScheduledTaskId[] = [];
  for (const { trigger, title, schedule } of input.triggers) {
    const definition: BotTriggerDefinition = {
      title,
      prompt: trigger.assignment.trim(),
      enabled: trigger.enabled,
      schedule,
    };
    submissions[trigger.id] = {
      trigger,
      signature: botTriggerDraftSignature(trigger),
      title,
      schedule,
    };
    if (trigger.persisted) {
      const expectedRevision = input.revisions[trigger.id];
      if (expectedRevision === undefined) return null;
      changes.push({
        type: "update",
        triggerId: trigger.id,
        expectedRevision,
        trigger: definition,
      });
    } else {
      createIds.push(trigger.id);
      changes.push({ type: "create", trigger: definition, match: trigger.id });
    }
  }
  for (const { id } of input.removed) {
    const expectedRevision = input.revisions[id];
    if (expectedRevision === undefined) return null;
    changes.push({ type: "delete", triggerId: id, expectedRevision });
  }
  return { changes, submissions, createIds };
}

/** Hands out `ids` in order, then falls back; the planner asks once per created trigger. */
export function queuedTriggerIds(
  ids: readonly ScheduledTaskId[],
  fallback: () => ScheduledTaskId,
): () => ScheduledTaskId {
  const queue = [...ids];
  return () => queue.shift() ?? fallback();
}

type GuardedDraft = {
  readonly botTriggers?: ReadonlyArray<BotTriggerDraft> | undefined;
  readonly botTriggerBaselines?: Readonly<Record<string, BotTriggerDraft>> | undefined;
  readonly botTriggerRevisions?: Readonly<Record<string, number>> | undefined;
  readonly removedBotTriggerIds?: ReadonlyArray<RemovedBotTrigger> | undefined;
  readonly botTriggerErrors?: Readonly<Record<string, string>> | undefined;
  readonly botSaveFailure?: string | null | undefined;
  readonly botPendingChange?: BotPendingTriggerChange | null | undefined;
};

/**
 * Applies one host's answers to the editor draft. A saved trigger becomes clean unless it was
 * edited again since it was sent; then it keeps the newer edit and takes the new revision.
 * Refused triggers stay dirty with the host's reason; unanswered ones stay pending on the plan.
 */
export function applyBotTriggerChangeResult<T extends GuardedDraft>(
  draft: T,
  planId: string,
  host: BotMutationHostPlan,
  view: readonly BotMutationStepView[],
  submissions: Readonly<Record<string, BotTriggerSubmission>>,
  resolve: MessageResolver = mSource,
): { readonly draft: T; readonly refused: number; readonly unresolved: number } {
  const triggers = new Map((draft.botTriggers ?? []).map((trigger) => [trigger.id, trigger]));
  const baselines: Record<string, BotTriggerDraft> = { ...draft.botTriggerBaselines };
  const revisions: Record<string, number> = { ...draft.botTriggerRevisions };
  const errors: Record<string, string> = { ...draft.botTriggerErrors };
  const deleted = new Set<string>();
  const pending: Record<string, BotTriggerSubmission> = {};
  const pendingIds: string[] = [];
  let refused = 0;
  let unresolved = 0;
  host.steps.forEach((planned, index) => {
    const state = view[index]?.state;
    const step = planned.step;
    if (state === undefined || (step.type !== "upsertTrigger" && step.type !== "deleteTrigger"))
      return;
    const id = step.triggerId;
    if (state.kind === "applied") {
      delete errors[id];
      if (step.type === "deleteTrigger") {
        deleted.add(id);
        delete baselines[id];
        delete revisions[id];
        return;
      }
      if (state.result.triggerRevision !== undefined) revisions[id] = state.result.triggerRevision;
      const submission = submissions[id];
      const current = triggers.get(id);
      if (submission === undefined || current === undefined) return;
      const saved = reconcileSavedBotTriggerDraft(
        submission.trigger,
        submission.schedule,
        submission.title,
      );
      baselines[id] = saved;
      triggers.set(
        id,
        botTriggerDraftSignature(current) === submission.signature
          ? saved
          : { ...current, persisted: true, dirty: true },
      );
    } else if (state.kind === "pending" || state.kind === "uncertain") {
      unresolved += 1;
      pendingIds.push(id);
      const submission = submissions[id];
      if (submission !== undefined) pending[id] = submission;
    } else {
      refused += 1;
      errors[id] = botChangeStateText(state, resolve).text;
    }
  });
  const removed = (draft.removedBotTriggerIds ?? []).filter((entry) => !deleted.has(entry.id));
  return {
    draft: {
      ...draft,
      botTriggers: (draft.botTriggers ?? []).map((trigger) => triggers.get(trigger.id) ?? trigger),
      botTriggerBaselines: baselines,
      botTriggerRevisions: revisions,
      removedBotTriggerIds: removed,
      botTriggerErrors: Object.keys(errors).length > 0 ? errors : undefined,
      botPendingChange:
        unresolved > 0 ? { planId, triggerIds: pendingIds, submissions: pending } : null,
      botSaveFailure:
        refused > 0
          ? resolve(
              msg`${plural(
                { count: refused },
                {
                  one: part`${{ count: refused }} trigger change was not saved. Fix it and save again; saved changes are not sent again.`,
                  other: part`${{ count: refused }} trigger changes were not saved. Fix them and save again; saved changes are not sent again.`,
                },
              )}`,
            )
          : unresolved > 0
            ? resolve(
                msg("Some trigger changes are not confirmed yet. Save again to retry only those."),
              )
            : null,
    },
    refused,
    unresolved,
  };
}

/** The first refusal among a plan's steps, in words, or null when nothing was refused. */
export function botChangeRefusal(
  view: BotMutationView,
  resolve: MessageResolver = mSource,
): string | null {
  for (const host of view.hosts)
    for (const step of host.steps)
      if (
        step.state.kind === "conflict" ||
        step.state.kind === "rejected" ||
        step.state.kind === "blocked"
      )
        return botChangeStateText(step.state, resolve).text;
  return null;
}

/** Trigger IDs a pending plan still owns, so a new plan never sends them a second time. */
export function pendingTriggerIds(
  pending: BotPendingTriggerChange | null | undefined,
): ReadonlySet<string> {
  return new Set(pending?.triggerIds ?? []);
}

// ── Preview copy ────────────────────────────────────────────────────────────

export interface BotTriggerPreviewCopy {
  readonly state: string;
  readonly tone: BotChangeTone;
  readonly slots: readonly string[];
  readonly dispatch: string;
  readonly notes: readonly string[];
}

/** Words for a scheduler preview. Promises nothing the host decides later (winner, arrivals). */
export function botTriggerPreviewCopy(
  preview: BotTriggerPreview,
  options: {
    /** The draft's trigger mode; paused and blocked previews do not say which kind it is. */
    readonly mode: BotTriggerDraft["mode"];
    readonly nowMs: number;
    readonly locale: string;
    readonly hostTimeZone: string | undefined;
    readonly resolve: MessageResolver;
  },
): BotTriggerPreviewCopy {
  const { resolve } = options;
  const zone = preview.timeZone?.id ?? options.hostTimeZone;
  const slots = preview.slots.map((slot) => {
    const { day, time } = formatBotTriggerForecastSlot(new Date(slot.atMs), {
      nowMs: options.nowMs,
      locale: options.locale,
      timeZone: zone,
      resolve,
    });
    return slot.basis === "estimate"
      ? resolve(msg`${{ day }} ${{ time }} (earliest)`)
      : resolve(msg`${{ day }} ${{ time }}`);
  });
  const state = ((): { text: string; tone: BotChangeTone } => {
    switch (preview.state) {
      case "invalid":
        return { text: resolve(msg("Fix this trigger to preview it")), tone: "danger" };
      case "blocked":
        return {
          text: preview.policyBlock ?? resolve(msg("Blocked by this environment’s policy")),
          tone: "danger",
        };
      case "paused_bot":
        return { text: resolve(msg("Bot paused · no automatic runs")), tone: "muted" };
      case "paused_trigger":
        return { text: resolve(msg("Trigger paused · no automatic runs")), tone: "muted" };
      case "scheduled":
        return { text: resolve(msg("Scheduled")), tone: "done" };
      case "due":
        return { text: resolve(msg("Due at the next scheduler check")), tone: "waiting" };
      case "running":
        return {
          text: resolve(msg("Running now · the next time is set when it finishes")),
          tone: "waiting",
        };
      case "consumed":
        return { text: resolve(msg("Already ran")), tone: "muted" };
      case "elapsed":
        return { text: resolve(msg("Its time has passed, so it will not run")), tone: "danger" };
      case "unscheduled":
        return { text: resolve(msg("No next run is stored on this environment")), tone: "muted" };
      case "on_request":
        return { text: resolve(msg("Runs when its webhook is called")), tone: "done" };
      case "on_event":
        return {
          text: resolve(msg("Runs when the event happens on this environment")),
          tone: "done",
        };
    }
  })();
  const dispatch = ((): string => {
    if (options.mode === "event")
      return resolve(
        msg("This environment watches for the event itself, while its server is running."),
      );
    if (options.mode === "webhook")
      return preview.dispatch === "cloud_any"
        ? resolve(
            msg(
              "Cloud passes each request to one eligible environment; which one is not known ahead.",
            ),
          )
        : preview.dispatch === "cloud_pinned"
          ? resolve(msg("Cloud passes each request only to this environment."))
          : resolve(
              msg(
                "Requests go to this environment’s own webhook address, while its server is running.",
              ),
            );
    return preview.dispatch === "cloud_any"
      ? resolve(msg("Cloud picks one eligible environment; which one is not known ahead."))
      : preview.dispatch === "cloud_pinned"
        ? resolve(msg("Cloud times it and sends it only to this environment."))
        : resolve(msg("This environment’s own timer, while its server is running."));
  })();
  const notes = preview.notes.flatMap((note): string[] => {
    switch (note) {
      case "interval_from_completion":
        return [resolve(msg("Later runs count from when the previous run finishes."))];
      case "fixed_time_grace":
        return [resolve(msg("A run more than 10 minutes late is skipped."))];
      case "cloud_timing":
        return [resolve(msg("Cloud decides the timing; later times are estimates."))];
      case "zone_from_device":
        return [
          resolve(
            msg("This environment did not report its time zone, so times use this device’s."),
          ),
        ];
      case "event_skipped_while_running":
        return [resolve(msg("Events that arrive during a run are skipped."))];
      case "event_guard_state_unknown":
        return [
          resolve(
            msg("Cooldown and duplicate checks happen on the environment and are not shown."),
          ),
        ];
      case "cloud_any_winner_unknown":
        return [];
    }
  });
  return { state: state.text, tone: state.tone, slots, dispatch, notes };
}
