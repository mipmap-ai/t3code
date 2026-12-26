import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_CONFIG_PATCH_VERSION,
  type BotConfigPatchInput,
  type BotConfigPatchResult,
  type BotConfigPatchSet,
  type UltraBotClearableField,
} from "@t3tools/contracts/botFleet";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import {
  ULTRA_BOT_LINKABLE_FIELDS,
  type UltraBot,
  type UltraBotFieldLink,
  type UltraBotLinkableField,
} from "@t3tools/contracts/scheduledTask";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";

import type { BotFleetHost } from "./botFleet.ts";
import type { LogicalBotHealth } from "./botFleetHealth.ts";
import { installationKey } from "./botIdentity.ts";

/**
 * Fields one edit may write across hosts: exactly the linkable ones. Projects, provider instances,
 * skills, MCP tools and credentials stay local, and pause and cloud state are separate operations.
 */
export type SharedBotField = UltraBotLinkableField;

type ClearableSharedField = SharedBotField & UltraBotClearableField;
const CLEARABLE = new Set<SharedBotField>([
  "autoSettle",
  "limitMinutes",
  "notifications",
] satisfies ClearableSharedField[]);
const isClearable = (field: SharedBotField): field is ClearableSharedField => CLEARABLE.has(field);

/** The model half of a selection; each host keeps its own provider instance. */
export interface SharedBotModel {
  readonly model: string;
  readonly options?: readonly ProviderOptionSelection[];
}

export interface SharedBotValues {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly modelSelection: SharedBotModel;
  readonly runtimeMode: UltraBot["runtimeMode"];
  readonly interactionMode: UltraBot["interactionMode"];
  readonly threadMode: UltraBot["threadMode"];
  readonly autoSettle: boolean | undefined;
  readonly scheduling: UltraBot["scheduling"];
  readonly limitMinutes: number | undefined;
  readonly notifications: UltraBot["notifications"];
}

/** Opaque link group per field. Hosts share a field only when they hold the same group id. */
export type BotFieldLinks = { readonly [F in SharedBotField]?: string };

export const botFieldLinks = (
  fieldLinks: readonly UltraBotFieldLink[] | undefined,
): BotFieldLinks =>
  Object.fromEntries((fieldLinks ?? []).map(({ field, linkGroupId }) => [field, linkGroupId]));

export interface BotModelCatalogEntry {
  readonly model: string;
  readonly options?: readonly {
    readonly id: string;
    readonly values: readonly (string | boolean)[];
  }[];
}

export interface BotConfigurationHost {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  /** Absent on hosts without Bot identities. */
  readonly revision: number | undefined;
  /** The host's `botFeatures.configPatchVersion`; absent on hosts that cannot take patches. */
  readonly configPatchVersion: number | undefined;
  readonly links: BotFieldLinks;
  readonly status: "ready" | "stale" | "offline" | "denied";
  /** Models the Bot's local provider instance offers; absent when the host has not reported them. */
  readonly models?: readonly BotModelCatalogEntry[] | undefined;
}

/**
 * `once` writes the selected hosts and unlinks them, `linked` writes and links only the selected
 * hosts, `withLinked` also writes every host already linked to a selected one. `keepLinks` writes
 * the selected hosts and keeps the links they already have with each other, never adding one; it is
 * for selections that span separate Bots.
 */
export type BotFieldScope = "once" | "linked" | "withLinked" | "keepLinks";

export interface BotFieldEdit<F extends SharedBotField = SharedBotField> {
  /** `undefined` clears a clearable field. A field without an edit is left alone. */
  readonly value: SharedBotValues[F];
  readonly scope: BotFieldScope;
}
export type BotFieldEdits = { readonly [F in SharedBotField]?: BotFieldEdit<F> };

export interface BotHostSnapshot {
  readonly values: SharedBotValues;
  readonly links: BotFieldLinks;
}

export interface BotConfigurationDraft {
  readonly selected: readonly string[];
  /** What each host held when the draft started, to catch edits made elsewhere since. */
  readonly base: ReadonlyMap<string, BotHostSnapshot>;
  readonly edits: BotFieldEdits;
}

/** One host's patch. Retry it unchanged: the operation id makes a repeat return the receipt. */
export interface BotConfigurationPatch {
  readonly environmentId: EnvironmentId;
  readonly input: BotConfigPatchInput;
}

/** Unlinks a host outside the edit that could not be written; it still holds `from`. */
export interface BotLinkRepair {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly links: readonly { readonly field: SharedBotField; readonly from: string }[];
}

type HostBlock = "unsupported" | "stale" | "offline" | "denied";

export type BotReviewIssue =
  | { readonly kind: "missing" | HostBlock; readonly key: string }
  | { readonly kind: "drift"; readonly key: string; readonly field: SharedBotField }
  | { readonly kind: "required" | "invalid"; readonly field: SharedBotField }
  | {
      readonly kind: "model-unverified" | "model-unavailable";
      readonly key: string;
      readonly model: string;
    }
  | {
      readonly kind: "option-unavailable";
      readonly key: string;
      readonly model: string;
      readonly optionId: string;
    };

export interface BotHostReview {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  /** Changed though not selected: a linked member, or a host left alone in a dissolved link. */
  readonly outsideSelection: boolean;
  /** No value changes, only link membership. */
  readonly linkOnly: boolean;
  readonly values: readonly {
    readonly field: SharedBotField;
    readonly from: unknown;
    readonly to: unknown;
  }[];
  readonly links: readonly {
    readonly field: SharedBotField;
    readonly from: string | undefined;
    readonly to: string | null;
  }[];
}

export interface BotConfigurationReview {
  readonly ready: boolean;
  readonly issues: readonly BotReviewIssue[];
  readonly hosts: readonly BotHostReview[];
  /** Empty unless `ready`. */
  readonly patches: readonly BotConfigurationPatch[];
  /** Link-only repairs for unreachable hosts outside the edit; the edit is incomplete until sent. */
  readonly deferred: readonly BotLinkRepair[];
  /** Every host's links when reviewed, so a save can refuse membership that moved since. */
  readonly baseLinks: ReadonlyMap<string, BotFieldLinks>;
}

export interface BotConfigurationIds {
  /** Must match `UltraBotLinkGroupId`. */
  readonly newGroupId: () => string;
  readonly newOperationId: () => string;
}

export const botHostKey = (host: Pick<BotConfigurationHost, "environmentId" | "bot">) =>
  installationKey(host.environmentId, host.bot.id);

export function sharedBotValues(bot: UltraBot): SharedBotValues {
  const { model, options } = bot.modelSelection;
  return {
    name: bot.name,
    description: bot.description,
    instructions: bot.instructions,
    modelSelection: options && options.length > 0 ? { model, options } : { model },
    runtimeMode: bot.runtimeMode,
    interactionMode: bot.interactionMode,
    threadMode: bot.threadMode,
    autoSettle: bot.autoSettle,
    scheduling: bot.scheduling,
    limitMinutes: bot.limitMinutes ?? undefined,
    notifications: bot.notifications,
  };
}

function canonical(field: SharedBotField, value: unknown): string | undefined {
  if (field === "notifications") return (value as string | undefined) ?? "attention";
  if (field === "modelSelection") {
    const { model, options = [] } = value as SharedBotModel;
    const sorted = [...options].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return JSON.stringify([model, sorted.map(({ id, value }) => [id, value])]);
  }
  return value === undefined ? undefined : JSON.stringify(value);
}

const sameValue = (field: SharedBotField, left: unknown, right: unknown) =>
  canonical(field, left) === canonical(field, right);

/** How hosts differ on one field. Values and links are reported apart: equal values never link. */
export function compareBotField(hosts: readonly BotConfigurationHost[], field: SharedBotField) {
  const values: { value: unknown; keys: string[] }[] = [];
  const groups = new Map<string, string[]>();
  for (const host of hosts) {
    const key = botHostKey(host);
    const value = sharedBotValues(host.bot)[field];
    const match = values.find((entry) => sameValue(field, entry.value, value));
    if (match) match.keys.push(key);
    else values.push({ value, keys: [key] });
    const group = host.links[field];
    if (group !== undefined) groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  return {
    differs: values.length > 1,
    values,
    groups: [...groups].map(([groupId, keys]) => ({ groupId, keys })),
  };
}

export function createBotConfigurationDraft(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
): BotConfigurationDraft {
  return {
    selected,
    base: new Map(
      hosts.map((host) => [
        botHostKey(host),
        { values: sharedBotValues(host.bot), links: host.links },
      ]),
    ),
    edits: {},
  };
}

export function editBotField<F extends SharedBotField>(
  draft: BotConfigurationDraft,
  field: F,
  value: SharedBotValues[F],
  scope: BotFieldScope,
): BotConfigurationDraft {
  return { ...draft, edits: { ...draft.edits, [field]: { value, scope } } };
}

export function revertBotField(
  draft: BotConfigurationDraft,
  field: SharedBotField,
): BotConfigurationDraft {
  const { [field]: _removed, ...edits } = draft.edits;
  return { ...draft, edits };
}

function invalidValue(field: SharedBotField, value: unknown): "required" | "invalid" | undefined {
  if (value === undefined) return isClearable(field) ? undefined : "required";
  if (field === "description") return undefined;
  if (typeof value === "string" && value.trim() === "") return "required";
  if (field === "modelSelection" && (value as SharedBotModel).model.trim() === "")
    return "required";
  if (field === "limitMinutes" && !(Number.isSafeInteger(value) && (value as number) > 0))
    return "invalid";
  return undefined;
}

function modelIssue(
  key: string,
  host: BotConfigurationHost,
  { model, options = [] }: SharedBotModel,
): BotReviewIssue | undefined {
  if (!host.models) return { kind: "model-unverified", key, model };
  const entry = host.models.find((candidate) => candidate.model === model);
  if (!entry) return { kind: "model-unavailable", key, model };
  const missing = options.find(
    (option) => !entry.options?.find(({ id }) => id === option.id)?.values.includes(option.value),
  );
  return missing ? { kind: "option-unavailable", key, model, optionId: missing.id } : undefined;
}

function hostBlock(host: BotConfigurationHost): HostBlock | undefined {
  if (
    host.revision === undefined ||
    host.configPatchVersion === undefined ||
    host.configPatchVersion < BOT_CONFIG_PATCH_VERSION
  )
    return "unsupported";
  return host.status === "ready" ? undefined : host.status;
}

/**
 * Turns a draft into one minimal, revision-checked patch per host. Hosts outside the selection are
 * never written, except linked members under `withLinked` and a host this edit leaves alone in
 * a link group, which is unlinked. Any link membership the edit relies on must still be what the
 * draft saw, so a host that joined, left or vanished from a touched group blocks the review.
 */
export function reviewBotConfiguration(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  ids: BotConfigurationIds,
): BotConfigurationReview {
  const byKey = new Map(hosts.map((host) => [botHostKey(host), host]));
  const issues: BotReviewIssue[] = [];
  const reported = new Set<string>();
  const report = (issue: BotReviewIssue) => {
    const id = JSON.stringify(issue);
    if (reported.has(id)) return;
    reported.add(id);
    issues.push(issue);
  };
  const selected = draft.selected.filter((key) => {
    if (byKey.has(key)) return true;
    report({ kind: "missing", key });
    return false;
  });
  const valueChanges = new Map<string, BotHostReview["values"][number][]>();
  const linkChanges = new Map<string, BotHostReview["links"][number][]>();
  const written = new Set<string>();
  const push = <T>(changes: Map<string, T[]>, key: string, change: T) =>
    changes.set(key, [...(changes.get(key) ?? []), change]);

  for (const field of ULTRA_BOT_LINKABLE_FIELDS) {
    const edit = draft.edits[field];
    if (!edit) continue;
    const invalid = invalidValue(field, edit.value);
    if (invalid) report({ kind: invalid, field });

    const linkNow = (key: string) => byKey.get(key)?.links[field];
    const linkThen = (key: string) => draft.base.get(key)?.links[field];
    const expand = (linkOf: (key: string) => string | undefined, keys: Iterable<string>) => {
      const targets = new Set(selected);
      if (edit.scope !== "withLinked") return targets;
      const groups = new Set(selected.flatMap((key) => linkOf(key) ?? []));
      for (const key of keys) if (groups.has(linkOf(key) ?? "")) targets.add(key);
      return targets;
    };
    const groupsOf = (keys: Iterable<string>, linkOf: (key: string) => string | undefined) =>
      new Set([...keys].flatMap((key) => linkOf(key) ?? []));

    const targets = expand(linkNow, byKey.keys());
    const touchedGroups = groupsOf(targets, linkNow);
    const thenTargets = expand(linkThen, draft.base.keys());
    const everTouched = new Set([...touchedGroups, ...groupsOf(thenTargets, linkThen)]);
    const involved = new Set([...targets, ...thenTargets]);
    for (const key of byKey.keys()) if (everTouched.has(linkNow(key) ?? "")) involved.add(key);
    for (const key of draft.base.keys())
      if (everTouched.has(linkThen(key) ?? "")) involved.add(key);
    for (const key of involved) {
      if (!byKey.has(key)) report({ kind: "missing", key });
      else if (!draft.base.has(key) || linkNow(key) !== linkThen(key))
        report({ kind: "drift", key, field });
    }

    let next: string | null = null;
    if ((edit.scope === "linked" || edit.scope === "withLinked") && targets.size > 1) {
      const [only] = touchedGroups;
      const reusable =
        only !== undefined &&
        touchedGroups.size === 1 &&
        [...byKey].every(([key, host]) => host.links[field] !== only || targets.has(key));
      next = reusable ? only : ids.newGroupId();
    }

    const changesValue = (key: string) =>
      !sameValue(field, sharedBotValues(byKey.get(key)!.bot)[field], edit.value);
    // Under `keepLinks` a group splits only when some members change and others are left out.
    // Members that change together stay linked to each other, apart from the ones left behind.
    const keptAs = new Map<string, string | null>();
    if (edit.scope === "keepLinks") {
      for (const group of touchedGroups) {
        const members = [...byKey.keys()].filter((key) => linkNow(key) === group);
        const inside = members.filter((key) => targets.has(key));
        const splits = inside.length < members.length && inside.some(changesValue);
        keptAs.set(group, !splits ? group : inside.length > 1 ? ids.newGroupId() : null);
      }
    }

    for (const key of targets) {
      const host = byKey.get(key)!;
      const current = sharedBotValues(host.bot)[field];
      const from = host.links[field];
      const to = (from === undefined ? undefined : keptAs.get(from)) ?? next;
      const changesLink = (from ?? null) !== to;
      if (!changesValue(key) && !changesLink) continue;
      written.add(key);
      const base = draft.base.get(key);
      if (!base || !sameValue(field, base.values[field], current))
        report({ kind: "drift", key, field });
      if (changesValue(key)) {
        push(valueChanges, key, { field, from: current, to: edit.value });
        if (field === "modelSelection") {
          const issue = modelIssue(key, host, edit.value as SharedBotModel);
          if (issue) report(issue);
        }
      }
      if (changesLink) push(linkChanges, key, { field, from, to });
    }

    // A link group this edit leaves with one member is no link at all; unlink the survivor.
    const survivors = new Map<string, string[]>();
    for (const [key, host] of byKey) {
      const group = host.links[field];
      if (
        group !== undefined &&
        touchedGroups.has(group) &&
        keptAs.get(group) !== group &&
        !targets.has(key)
      )
        survivors.set(group, [...(survivors.get(group) ?? []), key]);
    }
    for (const [group, keys] of survivors)
      if (keys.length === 1) push(linkChanges, keys[0]!, { field, from: group, to: null });
  }

  const reviews: BotHostReview[] = [];
  const patches: BotConfigurationPatch[] = [];
  const deferred: BotLinkRepair[] = [];
  for (const [key, host] of byKey) {
    const values = valueChanges.get(key) ?? [];
    const links = linkChanges.get(key) ?? [];
    if (values.length === 0 && links.length === 0) continue;
    reviews.push({
      key,
      environmentId: host.environmentId,
      botId: host.bot.id,
      outsideSelection: !selected.includes(key),
      linkOnly: values.length === 0,
      values,
      links,
    });
    const block = hostBlock(host);
    if (block === undefined) {
      patches.push(patchFor(host, values, links, ids.newOperationId()));
    } else if (block !== "unsupported" && !written.has(key)) {
      deferred.push({
        environmentId: host.environmentId,
        botId: host.bot.id,
        links: links.flatMap(({ field, from }) => (from === undefined ? [] : [{ field, from }])),
      });
    } else {
      report({ kind: block, key });
    }
  }

  const ready = issues.length === 0;
  return {
    ready,
    issues,
    hosts: reviews,
    patches: ready ? patches : [],
    deferred: ready ? deferred : [],
    baseLinks: new Map([...byKey].map(([key, host]) => [key, host.links])),
  };
}

function patchFor(
  host: BotConfigurationHost,
  values: BotHostReview["values"],
  links: BotHostReview["links"],
  operationId: string,
): BotConfigurationPatch {
  const set: Record<string, unknown> = {};
  const clear: UltraBotClearableField[] = [];
  for (const { field, to } of values) {
    if (to === undefined) {
      if (isClearable(field)) clear.push(field);
    } else if (field === "modelSelection") {
      const { model, options } = to as SharedBotModel;
      set[field] = {
        instanceId: host.bot.modelSelection.instanceId,
        model,
        ...(options && options.length > 0 ? { options } : {}),
      };
    } else {
      set[field] = to;
    }
  }
  return {
    environmentId: host.environmentId,
    input: {
      version: BOT_CONFIG_PATCH_VERSION,
      operationId,
      botId: host.bot.id,
      expectedRevision: host.revision!,
      ...(Object.keys(set).length > 0 ? { set: set as BotConfigPatchSet } : {}),
      ...(clear.length > 0 ? { clear } : {}),
      ...(links.length > 0
        ? { links: links.map(({ field, to }) => ({ field, linkGroupId: to })) }
        : {}),
    },
  };
}

/**
 * A deferred repair once its host is back. `done` when the host no longer holds any repaired
 * group, whether repaired already or relinked elsewhere; either way it is not this edit's to undo.
 * Any host other than the repair's own installation leaves it `waiting`.
 */
export function resolveLinkRepair(
  repair: BotLinkRepair,
  host: BotConfigurationHost,
  newOperationId: () => string,
):
  | { readonly status: "waiting" | "done" }
  | { readonly status: "send"; readonly patch: BotConfigurationPatch } {
  if (
    host.environmentId !== repair.environmentId ||
    host.bot.id !== repair.botId ||
    hostBlock(host) !== undefined
  )
    return { status: "waiting" };
  const links = repair.links.filter(({ field, from }) => host.links[field] === from);
  if (links.length === 0) return { status: "done" };
  return {
    status: "send",
    patch: patchFor(
      host,
      [],
      links.map(({ field, from }) => ({ field, from, to: null })),
      newOperationId(),
    ),
  };
}

/**
 * Sorts patch results. Unreached hosts (no answer, or an answer to another operation or Bot) retry
 * the same patch; a conflict or rejection needs a fresh review, since resending cannot succeed. The
 * edit is complete only when the review was ready, every patch applied and no link repair is still
 * deferred.
 */
export function settleBotConfiguration(
  review: Pick<BotConfigurationReview, "ready" | "patches" | "deferred">,
  results: ReadonlyMap<string, BotConfigPatchResult>,
) {
  const applied: string[] = [];
  const needsReview: string[] = [];
  const retry: BotConfigurationPatch[] = [];
  for (const patch of review.patches) {
    const key = installationKey(patch.environmentId, patch.input.botId);
    const result = results.get(key);
    if (
      result === undefined ||
      result.operationId !== patch.input.operationId ||
      result.botId !== patch.input.botId
    )
      retry.push(patch);
    else if (result.status === "applied") applied.push(key);
    else needsReview.push(key);
  }
  return {
    complete:
      review.ready && applied.length === review.patches.length && review.deferred.length === 0,
    applied,
    needsReview,
    retry,
    deferred: review.deferred,
  };
}

function modelOptions(model: ServerProviderModel): NonNullable<BotModelCatalogEntry["options"]> {
  // A profile id the client has not expanded names no options, so none can be verified.
  return (model.capabilities?.optionDescriptors ?? []).map((descriptor) => ({
    id: descriptor.id,
    values: descriptor.type === "select" ? descriptor.options.map(({ id }) => id) : [true, false],
  }));
}

/** The models the Bot's own provider instance offers there; undefined until the host reports any. */
function modelCatalog(
  bot: UltraBot,
  providers: readonly ServerProvider[] | undefined,
): readonly BotModelCatalogEntry[] | undefined {
  if (providers === undefined) return undefined;
  const provider = providers.find(({ instanceId }) => instanceId === bot.modelSelection.instanceId);
  if (provider === undefined || !provider.enabled) return [];
  return provider.models.map((model) => ({ model: model.slug, options: modelOptions(model) }));
}

function hostStatus(host: BotFleetHost | undefined): BotConfigurationHost["status"] {
  switch (host?.reach) {
    case undefined:
    case "unseen":
    case "stale":
      return "stale";
    case "offline":
    case "denied":
      return host.reach;
    case "live":
      // A host that takes patches but refuses this client's grant is denied, not ready.
      return host.configPatchVersion !== null && !host.canPatch ? "denied" : "ready";
  }
}

/**
 * One configuration host per installation of a logical Bot, from the Fleet view and each host's
 * live providers. Every installation keeps its own provider instance, project and local settings.
 */
export function botConfigurationHosts(
  bot: LogicalBotHealth,
  hosts: readonly BotFleetHost[],
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
): readonly BotConfigurationHost[] {
  return bot.installations.map((installation) => {
    const host = hosts.find(({ environmentId }) => environmentId === installation.environmentId);
    return {
      environmentId: installation.environmentId,
      bot: installation.bot,
      revision: installation.revision ?? undefined,
      configPatchVersion: host?.configPatchVersion ?? undefined,
      links: botFieldLinks(installation.fieldLinks),
      status: hostStatus(host),
      models: modelCatalog(installation.bot, providers.get(installation.environmentId)),
    };
  });
}

export interface BotConfigurationProgress {
  /** Answers to this save's patches and link repairs, keyed by `botHostKey`. */
  readonly results: ReadonlyMap<string, BotConfigPatchResult>;
  /** Link repairs not yet done. */
  readonly deferred: readonly BotLinkRepair[];
  /** Patches not answered yet; a later save resends each unchanged. */
  readonly retry: readonly BotConfigurationPatch[];
  /** Hosts that conflicted, were rejected or moved link membership; nothing more is sent. */
  readonly needsReview: readonly string[];
  /** Hosts whose patch or link repair is done. */
  readonly applied: readonly string[];
  readonly complete: boolean;
  /** The review this progress belongs to; a save ignores progress from any other review. */
  readonly review?: BotConfigurationReview;
}

/**
 * Installations a save cannot reach exactly, so would stop on: owed ones out of view or replaced,
 * and, while work is owed, absent members of a touched link group even if applied. Check before
 * saving so the client restores scope instead of re-reviewing away frozen operations. Conflicts
 * and real link drift are left to review.
 */
export function missingBotReviewHosts(
  review: BotConfigurationReview,
  progress: BotConfigurationProgress | null,
  hosts: readonly BotConfigurationHost[],
): string[] {
  if (!review.ready) return [];
  const own = progress?.review === review ? progress : null;
  const live = new Map(hosts.map((host) => [botHostKey(host), host]));
  const settled = new Set([...(own?.applied ?? []), ...(own?.results.keys() ?? [])]);
  const owed = [
    ...review.hosts.map(({ key }) => key),
    ...review.deferred.map((repair) => installationKey(repair.environmentId, repair.botId)),
  ];
  const missing = new Set(owed.filter((key) => !settled.has(key) && !live.has(key)));
  const outstanding =
    own === null
      ? review.patches.length + review.deferred.length > 0
      : own.retry.length + own.deferred.length > 0;
  const conflicted = [...(own?.results.values() ?? [])].some(({ status }) => status !== "applied");
  const vanished = vanishedMembers(review, live);
  const drifted = membershipDrift(review, live).some((key) => !vanished.includes(key));
  if (outstanding && !conflicted && !drifted) for (const key of vanished) missing.add(key);
  return [...missing];
}

const saving = new WeakSet<BotConfigurationReview>();

const changedFields = (review: BotHostReview) =>
  new Set([...review.values, ...review.links].map(({ field }) => field));

const repairKeys = (review: BotConfigurationReview) =>
  new Set(review.deferred.map((repair) => installationKey(repair.environmentId, repair.botId)));

/** Per field the review changes: each host's group before and after its patches, and every group touched. */
function touchedLinks(review: BotConfigurationReview) {
  const reviewed = new Map(review.hosts.map((host) => [host.key, host]));
  const fields = new Set(review.hosts.flatMap((host) => [...changedFields(host)]));
  return [...fields].map((field) => {
    const before = (key: string) => review.baseLinks.get(key)?.[field];
    const after = (key: string) => {
      const change = reviewed.get(key)?.links.find((link) => link.field === field);
      return change === undefined ? before(key) : (change.to ?? undefined);
    };
    const changes = (key: string) => {
      const host = reviewed.get(key);
      return host !== undefined && changedFields(host).has(field);
    };
    const touched = new Set<string>();
    for (const host of review.hosts) {
      if (!changes(host.key)) continue;
      for (const group of [before(host.key), after(host.key)]) if (group) touched.add(group);
    }
    return { field, before, after, changes, touched };
  });
}

/** Hosts the review saw in a touched group that `hosts` no longer shows, except repair-only ones. */
function vanishedMembers(
  review: BotConfigurationReview,
  hosts: ReadonlyMap<string, BotConfigurationHost>,
): string[] {
  const repairs = repairKeys(review);
  const vanished = new Set<string>();
  for (const { field, touched } of touchedLinks(review))
    for (const [key, links] of review.baseLinks)
      if (!hosts.has(key) && !repairs.has(key) && touched.has(links[field] ?? ""))
        vanished.add(key);
  return [...vanished];
}

/**
 * Hosts whose link membership moved since the review in a way its patches did not make: a reviewed
 * host on neither its old nor its new group, or another host that joined, left or vanished from a
 * group the review touches. A repair-only host is left to `resolveLinkRepair`.
 */
function membershipDrift(
  review: BotConfigurationReview,
  hosts: ReadonlyMap<string, BotConfigurationHost>,
): string[] {
  const repairs = repairKeys(review);
  const drift = new Set<string>();
  for (const { field, before, after, changes, touched } of touchedLinks(review)) {
    for (const [key, host] of hosts) {
      if (repairs.has(key)) continue;
      const now = host.links[field];
      if (changes(key)) {
        if (now !== before(key) && now !== after(key)) drift.add(key);
      } else if ((touched.has(now ?? "") || touched.has(before(key) ?? "")) && now !== before(key))
        drift.add(key);
    }
  }
  for (const key of vanishedMembers(review, hosts)) drift.add(key);
  return [...drift];
}

/** A stored repair patch only when it unlinks exactly what its repair names on that installation. */
function repairPatchFor(repair: BotLinkRepair, patch: BotConfigurationPatch | undefined) {
  if (
    patch === undefined ||
    patch.input.set !== undefined ||
    patch.input.clear !== undefined ||
    !patch.input.links?.length ||
    !patch.input.links.every(
      ({ field, linkGroupId }) =>
        linkGroupId === null && repair.links.some((link) => link.field === field),
    )
  )
    return undefined;
  return patch;
}

/**
 * Retry with the same review and progress to preserve unanswered operations. Conflicts,
 * rejections, link drift and missing destinations stop sends before other hosts can change.
 * Link repairs wait until all primary patches have applied.
 */
export async function saveBotConfiguration(
  review: BotConfigurationReview,
  hosts: readonly BotConfigurationHost[],
  send: (patch: BotConfigurationPatch) => Promise<BotConfigPatchResult>,
  ids: BotConfigurationIds,
  previous?: BotConfigurationProgress,
): Promise<BotConfigurationProgress> {
  if (saving.has(review)) throw new Error("This Bot configuration is already being saved.");
  saving.add(review);
  try {
    return await saveOnce(review, hosts, send, ids, previous);
  } finally {
    saving.delete(review);
  }
}

async function saveOnce(
  review: BotConfigurationReview,
  hosts: readonly BotConfigurationHost[],
  send: (patch: BotConfigurationPatch) => Promise<BotConfigPatchResult>,
  ids: BotConfigurationIds,
  previousProgress: BotConfigurationProgress | undefined,
): Promise<BotConfigurationProgress> {
  // Another review's receipts and repairs share host keys but not operations, so they prove nothing.
  const previous = previousProgress?.review === review ? previousProgress : undefined;
  const live = new Map(hosts.map((host) => [botHostKey(host), host]));
  const inScope = new Set(review.hosts.map(({ key }) => key));
  const results = new Map(previous?.results ?? []);
  const done = new Set(previous?.applied ?? []);
  const repairKey = (repair: BotLinkRepair) => installationKey(repair.environmentId, repair.botId);
  const pendingRepairs = new Map<string, BotConfigurationPatch>();
  for (const repair of review.deferred) {
    const key = repairKey(repair);
    const stored = previous?.retry.find(
      (patch) => installationKey(patch.environmentId, patch.input.botId) === key,
    );
    const patch = repairPatchFor(repair, stored);
    if (patch) pendingRepairs.set(key, patch);
  }

  const answered = (patch: BotConfigurationPatch, result: BotConfigPatchResult) =>
    result.operationId === patch.input.operationId && result.botId === patch.input.botId;
  const sendable = (patch: BotConfigurationPatch) => {
    const key = installationKey(patch.environmentId, patch.input.botId);
    const host = live.get(key);
    return (
      inScope.has(key) &&
      host !== undefined &&
      host.environmentId === patch.environmentId &&
      host.bot.id === patch.input.botId &&
      hostBlock(host) === undefined
    );
  };
  const sendAll = (patches: readonly BotConfigurationPatch[]) =>
    Promise.all(
      patches.filter(sendable).map(async (patch) => {
        let result: BotConfigPatchResult;
        try {
          result = await send(patch);
        } catch {
          return;
        }
        if (answered(patch, result))
          results.set(installationKey(patch.environmentId, patch.input.botId), result);
      }),
    );
  const repairResult = (key: string) => {
    const result = results.get(key);
    const patch = pendingRepairs.get(key);
    return result !== undefined && (patch === undefined || answered(patch, result))
      ? result
      : undefined;
  };

  const progress = (drift: readonly string[]): BotConfigurationProgress => {
    const settled = settleBotConfiguration(review, results);
    const applied = [...settled.applied];
    const needsReview = [...settled.needsReview];
    const retry = [...settled.retry];
    const deferred: BotLinkRepair[] = [];
    for (const repair of review.deferred) {
      const key = repairKey(repair);
      const result = repairResult(key);
      if (done.has(key) || result?.status === "applied") {
        applied.push(key);
        continue;
      }
      deferred.push(repair);
      if (result !== undefined) needsReview.push(key);
      else {
        const pending = pendingRepairs.get(key);
        if (pending) retry.push(pending);
      }
    }
    for (const key of drift) if (!needsReview.includes(key)) needsReview.push(key);
    return {
      results: new Map(results),
      deferred,
      retry,
      needsReview,
      applied,
      complete:
        review.ready &&
        needsReview.length === 0 &&
        deferred.length === 0 &&
        settled.applied.length === review.patches.length,
      review,
    };
  };

  if (!review.ready) return progress([]);
  // An unanswered patch or repair whose installation left the live hosts cannot be sent or proven
  // done. Its retry stays, so this review resumes if the same installation comes back.
  const unanswered = [
    ...settleBotConfiguration(review, results).retry.map((patch) =>
      installationKey(patch.environmentId, patch.input.botId),
    ),
    ...review.deferred
      .map(repairKey)
      .filter((key) => !done.has(key) && repairResult(key) === undefined),
  ];
  const drift = [
    ...new Set([...membershipDrift(review, live), ...unanswered.filter((key) => !live.has(key))]),
  ];
  if (drift.length > 0 || progress([]).needsReview.length > 0) return progress(drift);

  await sendAll(settleBotConfiguration(review, results).retry);
  const afterPatches = settleBotConfiguration(review, results);
  if (afterPatches.needsReview.length > 0 || afterPatches.applied.length < review.patches.length)
    return progress([]);

  const repairs: BotConfigurationPatch[] = [];
  for (const repair of review.deferred) {
    const key = repairKey(repair);
    if (done.has(key) || repairResult(key) !== undefined) continue;
    const host = live.get(key);
    if (host === undefined) continue;
    const resolved = resolveLinkRepair(repair, host, ids.newOperationId);
    if (resolved.status === "done") done.add(key);
    else if (resolved.status === "send") {
      // A repair already sent keeps its operation, so a lost reply comes back as its receipt.
      const patch = pendingRepairs.get(key) ?? resolved.patch;
      pendingRepairs.set(key, patch);
      repairs.push(patch);
    }
  }
  await sendAll(repairs);
  return progress([]);
}
