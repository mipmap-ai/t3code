import {
  BOT_CONFIG_PATCH_VERSION,
  ULTRA_BOT_LINKABLE_FIELDS,
  type BotConfigPatchInput,
  type BotConfigPatchResult,
  type BotConfigPatchSet,
  type EnvironmentId,
  type ProviderOptionSelection,
  type UltraBot,
  type UltraBotClearableField,
  type UltraBotFieldLink,
  type UltraBotLinkableField,
} from "@t3tools/contracts";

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
 * hosts, `withLinked` also writes every host already linked to a selected one.
 */
export type BotFieldScope = "once" | "linked" | "withLinked";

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
    if (edit.scope !== "once" && targets.size > 1) {
      const [only] = touchedGroups;
      const reusable =
        only !== undefined &&
        touchedGroups.size === 1 &&
        [...byKey].every(([key, host]) => host.links[field] !== only || targets.has(key));
      next = reusable ? only : ids.newGroupId();
    }

    for (const key of targets) {
      const host = byKey.get(key)!;
      const current = sharedBotValues(host.bot)[field];
      const changesValue = !sameValue(field, current, edit.value);
      const from = host.links[field];
      const changesLink = (from ?? null) !== next;
      if (!changesValue && !changesLink) continue;
      written.add(key);
      const base = draft.base.get(key);
      if (!base || !sameValue(field, base.values[field], current))
        report({ kind: "drift", key, field });
      if (changesValue) {
        push(valueChanges, key, { field, from: current, to: edit.value });
        if (field === "modelSelection") {
          const issue = modelIssue(key, host, edit.value as SharedBotModel);
          if (issue) report(issue);
        }
      }
      if (changesLink) push(linkChanges, key, { field, from, to: next });
    }

    // A link group this edit leaves with one member is no link at all; unlink the survivor.
    const survivors = new Map<string, string[]>();
    for (const [key, host] of byKey) {
      const group = host.links[field];
      if (group !== undefined && touchedGroups.has(group) && !targets.has(key))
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
