import {
  botHostKey,
  compareBotField,
  createBotConfigurationDraft,
  missingBotReviewHosts,
  reviewBotConfiguration,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotConfigurationProgress,
  type BotConfigurationReview,
  type BotFieldScope,
  type BotHostReview,
  type BotLinkRepair,
  type BotReviewIssue,
  type SharedBotField,
  type SharedBotModel,
  type SharedBotValues,
} from "@t3tools/client-runtime/bot-configuration";
import { botNotificationLabels, schedulingLabels } from "@t3tools/client-runtime/bot-editor";
import { installationKey } from "@t3tools/client-runtime/bot-identity";
import { botGroupsOverlap } from "@t3tools/client-runtime/bot-manage-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_CONFIG_PATCH_VERSION } from "@t3tools/contracts/botFleet";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../../i18n/messages";

/** One multi-host Configure draft, kept per logical Bot so leaving the page keeps it. */
export interface ConfigureSession {
  readonly draft: BotConfigurationDraft;
  /** `compare` is read-only: live values and links with nothing staged, so nothing to save. */
  readonly stage: "edit" | "review" | "compare";
  /** Frozen when Review opens: its destinations, revisions and operation ids are what Save sends. */
  readonly review: BotConfigurationReview | null;
  readonly progress: BotConfigurationProgress | null;
  readonly saving: boolean;
}

/**
 * Shared fields by section: exactly the linkable ones. Project, skills, MCP tool, avatar, cloud and
 * pause stay in each environment's own editor.
 */
export const CONFIGURE_SECTIONS: readonly {
  readonly key: string;
  readonly title: string | Msg;
  readonly fields: readonly SharedBotField[];
}[] = [
  { key: "general", title: msg("General"), fields: ["name", "description"] },
  {
    key: "model",
    title: msg("Model & instructions"),
    fields: ["modelSelection", "interactionMode", "instructions"],
  },
  { key: "execution", title: msg("Execution"), fields: ["runtimeMode", "limitMinutes"] },
  { key: "conversation", title: msg("Conversation"), fields: ["threadMode", "autoSettle"] },
  { key: "permissions", title: msg("Permissions"), fields: ["scheduling"] },
  { key: "notifications", title: msg("Notifications"), fields: ["notifications"] },
];

const FIELD_ORDER = CONFIGURE_SECTIONS.flatMap((section) => section.fields);

export const FIELD_LABELS: Record<SharedBotField, string | Msg> = {
  name: msg("Name"),
  description: msg("Description"),
  instructions: msg("Standing instructions"),
  modelSelection: msg("Model"),
  runtimeMode: msg("Approval mode"),
  interactionMode: msg("Interaction mode"),
  threadMode: msg("Conversation"),
  autoSettle: msg("Auto-settle after run"),
  scheduling: msg("Schedule permissions"),
  limitMinutes: msg("Runtime limit"),
  notifications: msg("Mobile push"),
};

export const RUNTIME_MODE_LABELS: Record<RuntimeMode, string | Msg> = {
  "approval-required": msg("Approval required"),
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg("Auto"),
  "full-access": msg("Full access"),
};

const INTERACTION_MODE_LABELS: Record<ProviderInteractionMode, string | Msg> = {
  default: msg({ context: "Bot interaction mode" })`Default`,
  plan: msg({ context: "Bot interaction mode" })`Plan`,
};

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string | Msg> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, continuing the conversation"),
  fresh_session: msg("One thread, fresh session each run"),
};

/** The choices a select field offers; free-text and model fields have none. */
export const FIELD_CHOICES: Partial<Record<SharedBotField, Record<string, string | Msg>>> = {
  runtimeMode: RUNTIME_MODE_LABELS,
  interactionMode: INTERACTION_MODE_LABELS,
  threadMode: THREAD_MODE_LABELS,
  scheduling: schedulingLabels,
  notifications: botNotificationLabels,
};

export type HostAvailability = "ready" | "unsupported" | "stale" | "offline" | "denied";

/** Mirrors the planner: only a current, reachable, permitted host can be written. */
export function hostAvailability(host: BotConfigurationHost): HostAvailability {
  if (
    host.revision === undefined ||
    host.configPatchVersion === undefined ||
    host.configPatchVersion < BOT_CONFIG_PATCH_VERSION
  )
    return "unsupported";
  return host.status;
}

/** Every host this client can write starts selected; Review still shows each destination. */
export function initialConfigureSelection(hosts: readonly BotConfigurationHost[]): string[] {
  return hosts.filter((host) => hostAvailability(host) === "ready").map(botHostKey);
}

export function startConfigureSession(hosts: readonly BotConfigurationHost[]): ConfigureSession {
  return {
    draft: createBotConfigurationDraft(hosts, initialConfigureSelection(hosts)),
    stage: "edit",
    review: null,
    progress: null,
    saving: false,
  };
}

/**
 * A session holding work that must outlive a narrowed scope: staged edits, a frozen review, or a
 * save in flight or partly done. A clean Compare or selection holds nothing and can be dropped.
 */
export function hasKeptConfigureSession(session: ConfigureSession | undefined): boolean {
  return (
    session !== undefined &&
    (session.saving ||
      session.progress !== null ||
      session.review !== null ||
      Object.keys(session.draft.edits).length > 0)
  );
}

/**
 * The kept session an entry must reopen. A same-name group gains and loses members as hosts come
 * and go, so unfinished work is found by any member they share, not only by the exact entry.
 */
export function keptConfigureKey(
  sessions: ReadonlyMap<string, ConfigureSession>,
  logicalBotId: string,
): string | undefined {
  if (hasKeptConfigureSession(sessions.get(logicalBotId))) return logicalBotId;
  for (const [key, session] of sessions)
    if (hasKeptConfigureSession(session) && botGroupsOverlap(key, logicalBotId)) return key;
  return undefined;
}

/** A fresh base from live hosts that keeps the edits and selection, after an explicit refresh. */
export function rebaseConfigureDraft(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationDraft {
  return { ...createBotConfigurationDraft(hosts, draft.selected), edits: draft.edits };
}

/**
 * Staged edits were planned for the current destinations, so the selection is fixed while any
 * exist or a field editor is open; changing it first means discarding the edits.
 */
export function configureSelectionLocked(draft: BotConfigurationDraft, editorOpen: boolean) {
  return editorOpen || Object.keys(draft.edits).length > 0;
}

/**
 * Adds or removes one destination while nothing is staged. The last live host cannot be removed,
 * but a host that no longer runs the Bot always can, so it never traps the selection.
 */
export function toggleConfigureHost(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  key: string,
) {
  if (configureSelectionLocked(draft, false)) return draft;
  if (!draft.selected.includes(key)) return { ...draft, selected: [...draft.selected, key] };
  const known = new Set(hosts.map(botHostKey));
  const remaining = draft.selected.filter((entry) => entry !== key);
  if (known.has(key) && !remaining.some((entry) => known.has(entry))) return draft;
  return { ...draft, selected: remaining };
}

/** Selects every writable host, dropping ones that no longer run the Bot; only while unstaged. */
export function selectAllConfigureHosts(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
) {
  if (configureSelectionLocked(draft, false)) return draft;
  return { ...draft, selected: initialConfigureSelection(hosts) };
}

/**
 * Drops the staged edits so destinations can change, keeping the live part of the selection and
 * starting a fresh base so the next edit is checked against what hosts hold now.
 */
export function releaseConfigureSelection(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationDraft {
  const known = new Set(hosts.map(botHostKey));
  const kept = draft.selected.filter((key) => known.has(key));
  return createBotConfigurationDraft(
    hosts,
    kept.length > 0 ? kept : initialConfigureSelection(hosts),
  );
}

export type FieldLinkState = "linked" | "partial" | "independent";

export interface ConfigureFieldState {
  /** Values among the selected hosts, each with the hosts holding it. */
  readonly values: readonly { readonly value: unknown; readonly keys: readonly string[] }[];
  readonly differs: boolean;
  readonly link: FieldLinkState;
  /** Every host sharing the selection's link group when `linked`, the selected ones included. */
  readonly linkedKeys: readonly string[];
  /** Linked hosts outside the selection that a `withLinked` edit would also write. */
  readonly outsideLinked: readonly string[];
}

export function configureFieldState(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
): ConfigureFieldState {
  const chosen = hosts.filter((host) => selected.includes(botHostKey(host)));
  const comparison = compareBotField(chosen, field);
  const groupOf = (key: string) => hosts.find((host) => botHostKey(host) === key)?.links[field];
  const membersOf = (group: string | undefined) =>
    group === undefined
      ? []
      : hosts.filter((host) => host.links[field] === group).map((host) => botHostKey(host));
  const groups = new Set(chosen.map((host) => host.links[field]));
  const [only] = groups;
  const linked =
    chosen.length > 0 && groups.size === 1 && only !== undefined && membersOf(only).length > 1;
  const outsideLinked = [
    ...new Set(
      chosen.flatMap((host) =>
        membersOf(host.links[field]).filter((key) => !selected.includes(key)),
      ),
    ),
  ];
  const anyLinked = chosen.some((host) => membersOf(groupOf(botHostKey(host))).length > 1);
  return {
    values: comparison.values,
    differs: comparison.differs,
    link: linked ? "linked" : anyLinked ? "partial" : "independent",
    linkedKeys: linked ? membersOf(only) : [],
    outsideLinked,
  };
}

/** Starts linked only when the selection is exactly one existing link group. */
export function defaultFieldScope(state: ConfigureFieldState, selected: readonly string[]) {
  return selected.length > 1 &&
    state.link === "linked" &&
    state.linkedKeys.length === selected.length
    ? ("linked" as const)
    : ("once" as const);
}

/** Bots grouped only by name (`linkable` false) keep the links they have and never gain one. */
export function scopeChoices(
  state: ConfigureFieldState,
  selected: readonly string[],
  linkable = true,
) {
  if (!linkable) return ["keepLinks"] satisfies BotFieldScope[];
  return [
    "once",
    ...(selected.length > 1 ? (["linked"] as const) : []),
    ...(state.outsideLinked.length > 0 ? (["withLinked"] as const) : []),
  ] satisfies BotFieldScope[];
}

const PREVIEW_IDS = { newGroupId: () => "preview", newOperationId: () => "preview" };

export interface FieldPreview {
  /** Hosts the edit writes, selected or not. */
  readonly hosts: readonly BotHostReview[];
  /** Selected hosts whose value changes. */
  readonly changes: readonly string[];
  /** Hosts outside the selection whose value changes (only under `withLinked`). */
  readonly alsoChanges: readonly string[];
  /** Hosts outside the selection whose link ends, their value untouched. */
  readonly linkEnds: readonly string[];
  /** Value problems for this field alone; host and drift issues are shown at Review. */
  readonly invalid: "required" | "invalid" | null;
  readonly noop: boolean;
}

/** What staging one field would do, from the real planner with only that edit in the draft. */
export function previewFieldEdit<F extends SharedBotField>(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  field: F,
  value: SharedBotValues[F],
  scope: BotFieldScope,
): FieldPreview {
  const review = reviewBotConfiguration(
    { ...draft, edits: { [field]: { value, scope } } },
    hosts,
    PREVIEW_IDS,
  );
  const invalid = review.issues.find(
    (issue): issue is Extract<BotReviewIssue, { kind: "required" | "invalid" }> =>
      issue.kind === "required" || issue.kind === "invalid",
  );
  return {
    hosts: review.hosts,
    changes: review.hosts
      .filter((host) => !host.outsideSelection && !host.linkOnly)
      .map((host) => host.key),
    alsoChanges: review.hosts
      .filter((host) => host.outsideSelection && !host.linkOnly)
      .map((host) => host.key),
    linkEnds: review.hosts
      .filter((host) => host.outsideSelection && host.linkOnly)
      .filter((host) => host.links.some((link) => link.to === null))
      .map((host) => host.key),
    invalid: invalid?.kind ?? null,
    noop: review.hosts.length === 0,
  };
}

/** The draft as a review that is never sent, for live counts and to spot changes after Review. */
export function previewReview(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationReview {
  return reviewBotConfiguration(draft, hosts, PREVIEW_IDS);
}

/** Every host as it stands now with nothing staged, for the read-only comparison. */
export function compareReview(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationReview {
  return reviewBotConfiguration({ ...draft, edits: {} }, hosts, PREVIEW_IDS);
}

/** Whether saving a review would send anything at all, a deferred link repair included. */
export function reviewWritesAnything(review: BotConfigurationReview): boolean {
  return review.hosts.length > 0 || review.deferred.length > 0;
}

/**
 * What a review would write, without its generated ids. A frozen review whose fingerprint no
 * longer matches the live hosts must be reviewed again before anything is sent.
 */
export function reviewFingerprint(
  review: BotConfigurationReview,
  hosts: readonly BotConfigurationHost[],
): string {
  const existing = new Set(hosts.flatMap((host) => Object.values(host.links)));
  const revisions = new Map(
    review.patches.map((patch) => [
      installationKey(patch.environmentId, patch.input.botId),
      patch.input.expectedRevision,
    ]),
  );
  return JSON.stringify([
    review.ready,
    review.issues,
    review.hosts.map((host) => [
      host.key,
      revisions.get(host.key) ?? null,
      host.outsideSelection,
      host.values.map(({ field, from, to }) => [field, from ?? null, to ?? null]),
      host.links.map(({ field, from, to }) => [
        field,
        from ?? null,
        to === null ? null : existing.has(to) ? to : "new",
      ]),
    ]),
    review.deferred.map((repair) => [repair.environmentId, repair.botId, repair.links]),
  ]);
}

/**
 * Each host's providers as reported. A host that has not reported yet is left out, so its models
 * stay unverified instead of reading as an empty catalog where nothing is available.
 */
export function reportedProviders(
  environmentIds: readonly EnvironmentId[],
  lists: readonly (readonly ServerProvider[] | undefined)[],
): Map<EnvironmentId, readonly ServerProvider[]> {
  const reported = new Map<EnvironmentId, readonly ServerProvider[]>();
  environmentIds.forEach((environmentId, index) => {
    const list = lists[index];
    if (list !== undefined) reported.set(environmentId, list);
  });
  return reported;
}

/**
 * A link member's environment name, from this Bot's installations first and then every known
 * environment, so a host the filter hides or that hasn't been read is still named.
 */
export function linkEnvironmentLabel(
  environmentId: EnvironmentId,
  installations: readonly {
    readonly health: { readonly environmentId: EnvironmentId };
    readonly label: string;
  }[],
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
): string | undefined {
  return (
    installations.find((entry) => entry.health.environmentId === environmentId)?.label ??
    environmentLabels.get(environmentId)
  );
}

/**
 * The environment name for an installation key, by its environment, so a selected or reviewed host
 * that no longer runs the Bot (or was replaced on that environment) is still named.
 */
export function installationKeyLabel(
  key: string,
  installations: readonly {
    readonly health: { readonly environmentId: EnvironmentId };
    readonly label: string;
  }[],
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
): string | undefined {
  const on = (environmentId: EnvironmentId) => key.startsWith(`${environmentId}\0`);
  return (
    installations.find((entry) => on(entry.health.environmentId))?.label ??
    [...environmentLabels].find(([environmentId]) => on(environmentId))?.[1]
  );
}

/**
 * Runs one save at a time. React state updates land after a render, so two quick clicks would
 * both see `saving: false`; this flag flips synchronously.
 */
export function createSaveGuard() {
  let busy = false;
  return async <A>(task: () => Promise<A>): Promise<A | undefined> => {
    if (busy) return undefined;
    busy = true;
    try {
      return await task();
    } finally {
      busy = false;
    }
  };
}

export interface ModelChoice {
  readonly model: string;
  readonly name: string;
  /** Selected hosts whose provider instance reports models without this one. */
  readonly missingOn: readonly string[];
}

function providerFor(
  host: BotConfigurationHost,
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
) {
  return providers
    .get(host.environmentId)
    ?.find((provider) => provider.instanceId === host.bot.modelSelection.instanceId);
}

export function modelName(
  hosts: readonly BotConfigurationHost[],
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
  model: string,
): string {
  for (const host of hosts) {
    const name = providerFor(host, providers)?.models.find((entry) => entry.slug === model)?.name;
    if (name) return name;
  }
  return model;
}

/** Models the selected hosts' own provider instances offer, plus the ones they run now. */
export function modelChoices(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
): ModelChoice[] {
  const chosen = hosts.filter((host) => selected.includes(botHostKey(host)));
  const slugs = new Set<string>();
  for (const host of chosen) {
    for (const entry of host.models ?? []) slugs.add(entry.model);
    slugs.add(host.bot.modelSelection.model);
  }
  return [...slugs]
    .map((model) => ({
      model,
      name: modelName(chosen, providers, model),
      missingOn: chosen
        .filter((host) => host.models !== undefined)
        .filter((host) => !host.models!.some((entry) => entry.model === model))
        .map(botHostKey),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/** The chosen model's provider options, as the first selected host offering it describes them. */
export function modelOptionDescriptors(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
  model: string,
): readonly ProviderOptionDescriptor[] {
  for (const host of hosts) {
    if (!selected.includes(botHostKey(host))) continue;
    const entry = providerFor(host, providers)?.models.find(
      (candidate) => candidate.slug === model,
    );
    const descriptors = entry?.capabilities?.optionDescriptors;
    if (descriptors && descriptors.length > 0) return descriptors;
  }
  return [];
}

/** Sets one provider option, or drops it to use the provider's default. */
export function withModelOption(
  value: SharedBotModel,
  id: string,
  choice: string | boolean | undefined,
): SharedBotModel {
  const options = (value.options ?? []).filter((option) => option.id !== id);
  const next = choice === undefined ? options : [...options, { id, value: choice }];
  return next.length > 0 ? { model: value.model, options: next } : { model: value.model };
}

export interface DisplayContext {
  readonly resolve: MessageResolver;
  readonly modelName: (model: string) => string;
  readonly optionLabel?: ((id: string, value: string | boolean) => string) | undefined;
}

export function displayFieldValue(
  field: SharedBotField,
  value: unknown,
  context: DisplayContext,
): string {
  const { resolve } = context;
  switch (field) {
    case "modelSelection": {
      const { model, options = [] } = value as SharedBotModel;
      const label = context.optionLabel;
      return [
        context.modelName(model),
        ...options.map((option) =>
          label ? label(option.id, option.value) : `${option.id}: ${String(option.value)}`,
        ),
      ].join(" · ");
    }
    case "limitMinutes":
      return value === undefined
        ? resolve(msg("Unlimited"))
        : resolve(msg`${{ minutes: value as number }} min`);
    case "autoSettle":
      return value === undefined
        ? resolve(msg("Follows conversation mode"))
        : value
          ? resolve(msg({ context: "Bot setting" })`On`)
          : resolve(msg({ context: "Bot setting" })`Off`);
    case "notifications":
      return resolve(
        botNotificationLabels[(value as keyof typeof botNotificationLabels) ?? "attention"],
      );
    case "name":
    case "description":
    case "instructions": {
      const text = String(value ?? "").trim();
      return text === "" ? resolve(msg("None")) : text;
    }
    default: {
      const choices = FIELD_CHOICES[field];
      const label = choices?.[value as string];
      return label === undefined ? String(value) : resolve(label);
    }
  }
}

export interface ReviewCell {
  readonly key: string;
  readonly outsideSelection: boolean;
  /** Null when the host keeps this field as it is. */
  readonly change: {
    readonly from: unknown;
    readonly to: unknown;
    readonly valueChanges: boolean;
    readonly linkFrom: readonly string[];
    readonly linkTo: readonly string[];
  } | null;
  /** The value it holds now, for unchanged hosts. */
  readonly current: unknown;
  readonly currentLinks: readonly string[];
}

export interface ReviewRow {
  readonly field: SharedBotField;
  readonly cells: readonly ReviewCell[];
}

/**
 * The review per field, with every installation of the Bot in its own column so unchanged hosts
 * are visibly untouched, and link membership spelled out before and after. `allFields` also lists
 * fields nothing changes, as they stand now.
 */
export function reviewRows(
  review: BotConfigurationReview,
  hosts: readonly BotConfigurationHost[],
  current: (key: string, field: SharedBotField) => unknown,
  allFields = false,
): ReviewRow[] {
  const byKey = new Map(review.hosts.map((host) => [host.key, host]));
  const keys = hosts.map(botHostKey);
  const changedFields = new Set(
    review.hosts.flatMap((host) => [...host.values, ...host.links].map(({ field }) => field)),
  );
  const linkNow = (key: string, field: SharedBotField) =>
    hosts.find((host) => botHostKey(host) === key)?.links[field];
  const linkAfter = (key: string, field: SharedBotField) => {
    const change = byKey.get(key)?.links.find((link) => link.field === field);
    return change === undefined ? linkNow(key, field) : (change.to ?? undefined);
  };
  const peers = (
    key: string,
    group: string | undefined,
    linkOf: typeof linkNow,
    field: SharedBotField,
  ) =>
    group === undefined
      ? []
      : keys.filter((other) => other !== key && linkOf(other, field) === group);
  return FIELD_ORDER.filter((field) => allFields || changedFields.has(field)).map((field) => ({
    field,
    cells: keys.map((key): ReviewCell => {
      const host = byKey.get(key);
      const value = host?.values.find((entry) => entry.field === field);
      const link = host?.links.find((entry) => entry.field === field);
      const before = linkNow(key, field);
      return {
        key,
        outsideSelection: host?.outsideSelection ?? false,
        change:
          value === undefined && link === undefined
            ? null
            : {
                from: value?.from ?? current(key, field),
                to: value === undefined ? current(key, field) : value.to,
                valueChanges: value !== undefined,
                linkFrom: peers(key, before, linkNow, field),
                linkTo: peers(key, linkAfter(key, field), linkAfter, field),
              },
        current: current(key, field),
        currentLinks: peers(key, before, linkNow, field),
      };
    }),
  }));
}

/**
 * Why a deferred link repair has not run. Nothing repairs on its own: once the host is reachable
 * and writable again, Retry sends it.
 */
export type RepairWait = "unreachable" | "denied" | "retry";

function repairWait(repair: BotLinkRepair, hosts: readonly BotConfigurationHost[]): RepairWait {
  const host = hosts.find(
    (entry) => entry.environmentId === repair.environmentId && entry.bot.id === repair.botId,
  );
  if (host === undefined) return "unreachable";
  const availability = hostAvailability(host);
  return availability === "ready" ? "retry" : availability === "denied" ? "denied" : "unreachable";
}

/** Deferred repair hosts grouped by why they wait, keyed by `botHostKey`. */
export function repairWaits(
  deferred: readonly BotLinkRepair[],
  hosts: readonly BotConfigurationHost[],
): Record<RepairWait, string[]> {
  const groups: Record<RepairWait, string[]> = { unreachable: [], denied: [], retry: [] };
  for (const repair of deferred)
    groups[repairWait(repair, hosts)].push(installationKey(repair.environmentId, repair.botId));
  return groups;
}

export type ProgressState =
  /** `hidden`: saved, but out of view while Retry still needs it shown to check its links. */
  | { readonly kind: "saved"; readonly hidden?: true }
  | { readonly kind: "pending" }
  | { readonly kind: "conflict" }
  | { readonly kind: "rejected"; readonly message: string }
  | { readonly kind: "moved" }
  | { readonly kind: "missing" }
  | { readonly kind: "waiting"; readonly reason: RepairWait };

/**
 * Each written or repaired host's place in a save. `missing` is an unanswered destination out of
 * view: its frozen operation waits for that exact installation to return.
 */
export function progressRows(
  review: BotConfigurationReview,
  progress: BotConfigurationProgress,
  hosts: readonly BotConfigurationHost[],
): { readonly key: string; readonly linkOnly: boolean; readonly state: ProgressState }[] {
  const repairKey = (repair: BotLinkRepair) => installationKey(repair.environmentId, repair.botId);
  const keys = [
    ...new Set([...review.hosts.map((host) => host.key), ...review.deferred.map(repairKey)]),
  ];
  const missing = new Set(missingBotReviewHosts(review, progress, hosts));
  return keys.map((key) => {
    const result = progress.results.get(key);
    const repair = progress.deferred.find((entry) => repairKey(entry) === key);
    const waiting =
      repair !== undefined &&
      !progress.retry.some(
        (patch) => installationKey(patch.environmentId, patch.input.botId) === key,
      );
    const state: ProgressState = progress.applied.includes(key)
      ? missing.has(key)
        ? { kind: "saved", hidden: true }
        : { kind: "saved" }
      : progress.needsReview.includes(key)
        ? result?.status === "conflict"
          ? { kind: "conflict" }
          : result?.status === "rejected"
            ? { kind: "rejected", message: result.message }
            : { kind: "moved" }
        : missing.has(key)
          ? { kind: "missing" }
          : waiting
            ? { kind: "waiting", reason: repairWait(repair, hosts) }
            : { kind: "pending" };
    return {
      key,
      linkOnly: review.hosts.find((host) => host.key === key)?.linkOnly ?? true,
      state,
    };
  });
}

/**
 * Why Retry is held: `owed` hosts still owe this save an answer; `hidden` ones already saved, but
 * share a link group the remaining steps change, so Retry waits until they are in view again.
 */
export function heldRetryHosts(
  review: BotConfigurationReview,
  progress: BotConfigurationProgress,
  hosts: readonly BotConfigurationHost[],
): { readonly owed: readonly string[]; readonly hidden: readonly string[] } {
  const missing = missingBotReviewHosts(review, progress, hosts);
  const saved = new Set(progress.applied);
  return {
    owed: missing.filter((key) => !saved.has(key)),
    hidden: missing.filter((key) => saved.has(key)),
  };
}

/** Retry resends only unanswered steps, and only while nothing needs a fresh review. */
export function canRetrySave(progress: BotConfigurationProgress): boolean {
  return (
    !progress.complete &&
    progress.needsReview.length === 0 &&
    (progress.retry.length > 0 || progress.deferred.length > 0)
  );
}

/**
 * Reviewing again replans from live hosts and drops the save's progress. Progress that only waits
 * on Retry holds frozen operation ids and deferred link repairs a returning host must answer, so it
 * is never replanned; only a refusal (conflict, rejection, moved links) or an unsent review is.
 */
export function canReviewAgain(session: Pick<ConfigureSession, "saving" | "progress">): boolean {
  return !session.saving && (session.progress === null || session.progress.needsReview.length > 0);
}

/**
 * Lands a finished save on the session that started it. A session that was discarded or replanned
 * since keeps its own state, so a late reply never clears it or overwrites its progress. `null`
 * progress means the save failed before reporting anything.
 */
export function landSaveProgress(
  session: ConfigureSession | undefined,
  review: BotConfigurationReview,
  progress: BotConfigurationProgress | null,
): ConfigureSession | null | undefined {
  if (session === undefined || session.review !== review) return undefined;
  if (progress?.complete) return null;
  return progress === null
    ? { ...session, saving: false }
    : { ...session, saving: false, progress };
}

export interface DiscardSummary {
  /** Hosts already changed; discarding leaves them changed. */
  readonly applied: readonly string[];
  /** Hosts sent or owed a change with no answer yet; one may already have applied it. */
  readonly unconfirmed: readonly string[];
  /** Outside hosts whose link was due to end; discarding leaves them linked. */
  readonly linksLeft: readonly string[];
}

/** What stays as it is if the rest of a partial save is discarded instead of retried. */
export function discardSummary(progress: BotConfigurationProgress): DiscardSummary {
  // A repair stays deferred until acknowledged, even when its request may already have succeeded.
  const unconfirmed = new Set(
    progress.retry.map((patch) => installationKey(patch.environmentId, patch.input.botId)),
  );
  const linksLeft = progress.deferred
    .map((repair) => installationKey(repair.environmentId, repair.botId))
    .filter((key) => !unconfirmed.has(key));
  return { applied: progress.applied, unconfirmed: [...unconfirmed], linksLeft };
}

/** A provider option's descriptor as any host offering the model describes it. */
export function findOptionDescriptor(
  hosts: readonly BotConfigurationHost[],
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
  model: string,
  id: string,
): ProviderOptionDescriptor | undefined {
  for (const host of hosts) {
    const entry = providerFor(host, providers)?.models.find(
      (candidate) => candidate.slug === model,
    );
    const descriptor = entry?.capabilities?.optionDescriptors?.find((option) => option.id === id);
    if (descriptor) return descriptor;
  }
  return undefined;
}
