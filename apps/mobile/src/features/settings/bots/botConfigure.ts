import {
  botHostKey,
  compareBotField,
  createBotConfigurationDraft,
  missingBotReviewHosts,
  reviewBotConfiguration,
  sharedBotValues,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotConfigurationIds,
  type BotConfigurationProgress,
  type BotConfigurationReview,
  type BotFieldScope,
  type BotLinkRepair,
  type BotReviewIssue,
  type SharedBotField,
  type SharedBotModel,
  type SharedBotValues,
} from "@t3tools/client-runtime/bot-configuration";
import { botNotificationLabels, schedulingLabels } from "@t3tools/client-runtime/bot-editor";
import {
  botConfigurationScopeIssues,
  type BotConfigurationScopeIssue,
  type BotScopeCatalogs,
} from "@t3tools/client-runtime/bot-configuration-scope";
import { installationKey } from "@t3tools/client-runtime/bot-identity";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_CONFIG_PATCH_VERSION } from "@t3tools/contracts/botFleet";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";
import { RUNTIME_MODE_CHOICES } from "../../threads/thread-settings-options";

export const botConfigureSections: readonly {
  readonly title: string;
  readonly fields: readonly SharedBotField[];
}[] = [
  { title: msg("Identity"), fields: ["name", "description"] },
  { title: msg("Model and instructions"), fields: ["modelSelection", "instructions"] },
  {
    title: msg("Runs"),
    fields: ["runtimeMode", "interactionMode", "threadMode", "autoSettle", "limitMinutes"],
  },
  { title: msg("Scheduling and alerts"), fields: ["scheduling", "notifications"] },
];

export const botFieldLabels: Record<SharedBotField, string> = {
  name: msg("Name"),
  description: msg("Description"),
  instructions: msg("Instructions"),
  modelSelection: msg("Model"),
  runtimeMode: msg("Approval mode"),
  interactionMode: msg("Interaction mode"),
  threadMode: msg("Conversation"),
  autoSettle: msg("Settle finished threads"),
  scheduling: msg("Schedule permissions"),
  limitMinutes: msg("Runtime limit"),
  notifications: msg("Notifications"),
};

export const botThreadModeLabels: Record<SharedBotValues["threadMode"], string> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, same conversation"),
  fresh_session: msg("One thread, fresh session"),
};

export const botInteractionModeLabels: Record<SharedBotValues["interactionMode"], string> = {
  default: msg("Default"),
  plan: msg("Plan first"),
};

/** Choice-list fields and their values; text, model and limit fields have their own controls. */
export function botFieldChoices(field: SharedBotField): readonly unknown[] | null {
  switch (field) {
    case "runtimeMode":
      return RUNTIME_MODE_CHOICES.map((choice) => choice.mode);
    case "interactionMode":
      return Object.keys(botInteractionModeLabels);
    case "threadMode":
      return Object.keys(botThreadModeLabels);
    case "autoSettle":
      return [true, false, undefined];
    case "scheduling":
      return Object.keys(schedulingLabels);
    case "notifications":
      return Object.keys(botNotificationLabels);
    default:
      return null;
  }
}

export function formatBotFieldValue(field: SharedBotField, value: unknown, m: MessageResolver) {
  switch (field) {
    case "modelSelection": {
      const { model, options = [] } = value as SharedBotModel;
      return [model, ...options.map((option) => `${option.id}: ${String(option.value)}`)].join(
        " · ",
      );
    }
    case "runtimeMode": {
      const choice = RUNTIME_MODE_CHOICES.find((entry) => entry.mode === value);
      return choice ? m(choice.label) : String(value);
    }
    case "interactionMode":
      return m(botInteractionModeLabels[value as SharedBotValues["interactionMode"]]);
    case "threadMode":
      return m(botThreadModeLabels[value as SharedBotValues["threadMode"]]);
    case "autoSettle":
      return value === undefined
        ? m(msg("Follow conversation default"))
        : value
          ? m(msg("On"))
          : m(msg("Off"));
    case "scheduling":
      return m(schedulingLabels[value as SharedBotValues["scheduling"]]);
    case "limitMinutes":
      return value === undefined
        ? m(msg("Unlimited"))
        : m(msg`${{ minutes: value as number }} min`);
    case "notifications":
      return m(botNotificationLabels[(value as SharedBotValues["notifications"]) ?? "attention"]);
    case "description":
      return (value as string).trim() === "" ? m(msg("None")) : (value as string);
    default:
      return String(value);
  }
}

/** Why a host cannot take a patch now; undefined when it can. */
export function botHostBlock(host: BotConfigurationHost) {
  if (
    host.revision === undefined ||
    host.configPatchVersion === undefined ||
    host.configPatchVersion < BOT_CONFIG_PATCH_VERSION
  )
    return "unsupported" as const;
  return host.status === "ready" ? undefined : host.status;
}

export const botHostBlockLabels = {
  unsupported: msg("Update this environment to configure it here"),
  stale: msg("Waiting for current settings"),
  offline: msg("Offline"),
  denied: msg("No permission to change Bots"),
} as const;

export function startBotConfigurationDraft(hosts: readonly BotConfigurationHost[]) {
  return createBotConfigurationDraft(
    hosts,
    hosts.filter((host) => botHostBlock(host) === undefined).map(botHostKey),
  );
}

/**
 * Keeps the selection and edits, but compares against what each host holds now. A selected
 * installation that vanished stays selected so the review keeps reporting it: dropping it here
 * would silently shrink a linked edit to fewer hosts, or empty the plan altogether.
 */
export function rebaseBotConfigurationDraft(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationDraft {
  return { ...createBotConfigurationDraft(hosts, draft.selected), edits: draft.edits };
}

/** Selected installations the live hosts no longer have. */
export function botMissingSelection(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
) {
  const live = new Set(hosts.map(botHostKey));
  return draft.selected.filter((key) => !live.has(key));
}

/** Drops every staged edit and starts over from current values, keeping targets that still exist. */
export function discardBotConfigurationEdits(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationDraft {
  const missing = new Set(botMissingSelection(draft, hosts));
  const kept = draft.selected.filter((key) => !missing.has(key));
  return kept.length > 0
    ? createBotConfigurationDraft(hosts, kept)
    : startBotConfigurationDraft(hosts);
}

/** Targets change only with nothing staged; choosing them again also drops vanished ones. */
export function toggleBotConfigurationHost(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  key: string,
): BotConfigurationDraft {
  if (Object.keys(draft.edits).length > 0) return draft;
  const missing = new Set(botMissingSelection(draft, hosts));
  const kept = draft.selected.filter((entry) => !missing.has(entry));
  const selected = kept.includes(key) ? kept.filter((entry) => entry !== key) : [...kept, key];
  return selected.length === 0 ? draft : { ...draft, selected };
}

/**
 * One multi-host Configure session. It lives in an atom so the draft, the frozen review and its
 * operation ids survive pushed editor screens, rotation and fold changes until saved or discarded.
 */
export interface BotConfigureSession {
  readonly logicalBotId: string;
  readonly draft: BotConfigurationDraft;
  /** Frozen when Review opens; Save and Retry send exactly this. */
  readonly review: BotConfigurationReview | null;
  readonly progress: BotConfigurationProgress | null;
  readonly saving: boolean;
}

/** A save is running or has answers; the draft and frozen review stay as they are until settled. */
export const botConfigureLocked = (session: BotConfigureSession) =>
  session.saving || session.progress !== null;

/** Applies a draft change and drops the stale review, unless the session is locked. */
export function changeBotConfigureDraft(
  session: BotConfigureSession,
  update: (draft: BotConfigurationDraft) => BotConfigurationDraft,
): BotConfigureSession {
  if (botConfigureLocked(session)) return session;
  const draft = update(session.draft);
  return draft === session.draft ? session : { ...session, draft, review: null };
}

/** Freezes the plan Save sends. A locked session keeps the review its progress belongs to. */
export function freezeBotConfigureReview(
  session: BotConfigureSession,
  hosts: readonly BotConfigurationHost[],
  ids: BotConfigurationIds,
): BotConfigureSession {
  if (botConfigureLocked(session)) return session;
  return { ...session, review: reviewBotConfiguration(session.draft, hosts, ids) };
}

/**
 * Plans the same edits again from current values. Refused while saving, and while a partial save
 * can still retry its exact review; allowed once a host needs a fresh review.
 */
export function reviewBotConfigureAgain(
  session: BotConfigureSession,
  hosts: readonly BotConfigurationHost[],
  ids: BotConfigurationIds,
): BotConfigureSession {
  const { progress } = session;
  if (session.saving || (progress !== null && progress.needsReview.length === 0)) return session;
  const draft = rebaseBotConfigurationDraft(session.draft, hosts);
  return { ...session, draft, review: reviewBotConfiguration(draft, hosts, ids), progress: null };
}

/** Object keys sorted and maps as sorted entries, so equal plans always serialize the same. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry instanceof Map)
      return [...entry].sort(([left], [right]) => (String(left) < String(right) ? -1 : 1));
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : 1)),
    );
  });
}

const sortedBy = <T>(entries: readonly T[], keyOf: (entry: T) => string) =>
  [...entries].sort((left, right) => (keyOf(left) < keyOf(right) ? -1 : 1));

/**
 * Everything a review would send and every host it was checked against, without its generated
 * ids: operation ids are dropped and a link group no host held when reviewed reads as `new`.
 */
export function botReviewSignature(review: BotConfigurationReview): string {
  const known = new Set([...review.baseLinks.values()].flatMap((links) => Object.values(links)));
  const group = (id: string | null | undefined) =>
    id === null || id === undefined || known.has(id) ? (id ?? null) : "new";
  return stableJson({
    ready: review.ready,
    issues: sortedBy(review.issues.map(stableJson), (entry) => entry),
    hosts: sortedBy(review.hosts, (host) => host.key).map((host) => ({
      ...host,
      links: host.links.map((link) => ({ ...link, to: group(link.to) })),
    })),
    patches: sortedBy(review.patches, (patch) =>
      installationKey(patch.environmentId, patch.input.botId),
    ).map(({ environmentId, input: { operationId: _operationId, ...input } }) => ({
      environmentId,
      input: {
        ...input,
        links: input.links?.map((link) => ({ ...link, linkGroupId: group(link.linkGroupId) })),
      },
    })),
    deferred: sortedBy(review.deferred, (repair) =>
      installationKey(repair.environmentId, repair.botId),
    ),
    baseLinks: review.baseLinks,
  });
}

/**
 * Whether the live hosts would no longer get exactly the review on screen: a revision, value,
 * link membership, permission or availability moved, or an installation left the view. Only
 * checked before the first send; a partial save retries its exact review instead.
 */
export function botConfigureReviewOutdated(
  session: BotConfigureSession,
  hosts: readonly BotConfigurationHost[],
) {
  if (session.review === null || session.progress !== null) return false;
  return (
    botReviewSignature(previewBotConfiguration(session.draft, hosts)) !==
    botReviewSignature(session.review)
  );
}

/**
 * The session marked saving, or null when Save may not send now. A reviewed installation that
 * is out of view also refuses: the shared save would mark it for a fresh review and drop the
 * progress, while waiting keeps its operation for when that exact installation returns.
 */
export function beginBotConfigureSave(
  session: BotConfigureSession,
  hosts: readonly BotConfigurationHost[],
  scopeIssueCount: number,
): BotConfigureSession | null {
  if (
    session.saving ||
    session.review === null ||
    scopeIssueCount > 0 ||
    !canSendBotConfiguration(session.review, session.progress) ||
    botConfigureReviewOutdated(session, hosts) ||
    missingBotReviewHosts(session.review, session.progress, hosts).length > 0
  )
    return null;
  return { ...session, saving: true };
}

/** Always ends saving; progress only attaches to the review it was sent for. */
export function settleBotConfigureSave(
  session: BotConfigureSession,
  frozen: BotConfigurationReview,
  next?: BotConfigurationProgress,
): BotConfigureSession {
  return next !== undefined && session.review === frozen
    ? { ...session, saving: false, progress: next }
    : { ...session, saving: false };
}

/** What leaving Review does: wait for a running save, start fresh after a finished one. */
export function botConfigureReviewExit(session: BotConfigureSession | null) {
  if (session === null) return "leave" as const;
  if (session.saving) return "wait" as const;
  return session.progress?.complete ? ("restart" as const) : ("leave" as const);
}

/**
 * Installations an unfinished save still owes a step, including its deferred link repairs, that
 * the live hosts no longer show. Empty while saving, before the first send and once a host needs
 * a fresh review, which have their own way out.
 */
export function botStrandedHosts(
  session: BotConfigureSession,
  hosts: readonly BotConfigurationHost[],
): readonly string[] {
  const { review, progress } = session;
  if (
    session.saving ||
    review === null ||
    progress === null ||
    progress.review !== review ||
    progress.complete ||
    progress.needsReview.length > 0
  )
    return [];
  const repairs = progress.deferred
    .filter((repair) => botRepairReach(repair, hosts) === "missing")
    .map((repair) => installationKey(repair.environmentId, repair.botId));
  return [...new Set([...missingBotReviewHosts(review, progress, hosts), ...repairs])];
}

/**
 * Whether a Stop retrying confirmation shown for `opened` may still end the session: refused once
 * a save started, progress moved, the session was replaced, or nothing is stranded any more.
 */
export const canStopBotConfigureRetry = (
  opened: BotConfigureSession,
  current: BotConfigureSession | null,
  hosts: readonly BotConfigurationHost[],
) => current === opened && botStrandedHosts(current, hosts).length > 0;

/** Link repairs still owed: the save's own when it has answers, the plan's before. */
export const botPendingRepairs = (
  review: BotConfigurationReview,
  progress: BotConfigurationProgress | null,
) => progress?.deferred ?? review.deferred;

export type BotRepairReach = "ready" | "missing" | "unsupported" | "stale" | "offline" | "denied";

/** Why a deferred link repair cannot be sent now, or `ready` once Retry can reach its host. */
export function botRepairReach(
  repair: BotLinkRepair,
  hosts: readonly BotConfigurationHost[],
): BotRepairReach {
  const key = installationKey(repair.environmentId, repair.botId);
  const host = hosts.find((entry) => botHostKey(entry) === key);
  return host === undefined ? "missing" : (botHostBlock(host) ?? "ready");
}

/** Installations Retry still has to reach; a lost repair is both retried and deferred. */
export function botRemainingHosts(progress: BotConfigurationProgress) {
  return new Set([
    ...progress.retry.map((patch) => installationKey(patch.environmentId, patch.input.botId)),
    ...progress.deferred.map((repair) => installationKey(repair.environmentId, repair.botId)),
  ]).size;
}

export type BotFieldLinkState = "linked" | "partial" | "independent";

/** What the selected hosts hold for one field, as a row in Configure shows it. */
export function summarizeBotField(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
) {
  const chosen = hosts.filter((host) => selected.includes(botHostKey(host)));
  const compared = compareBotField(chosen, field);
  const groups = chosen.map((host) => host.links[field]);
  const shared = groups[0];
  const link: BotFieldLinkState =
    shared !== undefined && groups.every((group) => group === shared)
      ? "linked"
      : groups.some((group) => group !== undefined)
        ? "partial"
        : "independent";
  const linkedCount =
    shared === undefined ? 0 : hosts.filter((host) => host.links[field] === shared).length;
  return {
    same: !compared.differs,
    value: compared.values[0]?.value,
    values: chosen.map((host) => ({
      key: botHostKey(host),
      host,
      value: sharedBotValues(host.bot)[field],
    })),
    link,
    linkedCount,
  };
}

/** The other installations a host shares this field with, empty when independent. */
export function botFieldPeers(
  hosts: readonly BotConfigurationHost[],
  host: BotConfigurationHost,
  field: SharedBotField,
) {
  const group = host.links[field];
  if (group === undefined) return [];
  return hosts.filter((other) => other !== host && other.links[field] === group);
}

/** Bots grouped only by name (`linkable` false) keep the links they have and never gain one. */
export function botFieldScopes(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
  linkable = true,
): readonly BotFieldScope[] {
  if (!linkable) return ["keepLinks"];
  const scopes: BotFieldScope[] = ["once"];
  if (selected.length > 1) scopes.push("linked");
  const chosen = hosts.filter((host) => selected.includes(botHostKey(host)));
  const reachesOutside = chosen.some((host) =>
    botFieldPeers(hosts, host, field).some((peer) => !selected.includes(botHostKey(peer))),
  );
  if (reachesOutside) scopes.push("withLinked");
  return scopes;
}

/** Linked when the selection is already exactly one link group, otherwise a one-off change. */
export function defaultBotFieldScope(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
): BotFieldScope {
  if (selected.length < 2) return "once";
  const groups = new Set(
    hosts.filter((host) => selected.includes(botHostKey(host))).map((host) => host.links[field]),
  );
  const [group] = groups;
  if (groups.size !== 1 || group === undefined) return "once";
  const members = hosts.filter((host) => host.links[field] === group).map(botHostKey);
  return members.length === selected.length && members.every((key) => selected.includes(key))
    ? "linked"
    : "once";
}

const previewIds = {
  newGroupId: () => "preview",
  newOperationId: () => "preview",
};

/** The whole draft as the planner sees it now, for counts; Review freezes its own with real ids. */
export const previewBotConfiguration = (
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
) => reviewBotConfiguration(draft, hosts, previewIds);

/**
 * Plans one field edit alone with the shared planner, so the editor names exactly which hosts it
 * writes, including hosts outside the selection that change or leave a link.
 */
export function previewBotFieldEdit<F extends SharedBotField>(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  field: F,
  value: SharedBotValues[F],
  scope: BotFieldScope,
) {
  const review = reviewBotConfiguration(
    { ...draft, edits: { [field]: { value, scope } } },
    hosts,
    previewIds,
  );
  const outside = review.hosts.filter((host) => host.outsideSelection);
  return {
    writes: review.hosts.length,
    selectedChanged: review.hosts.filter((host) => !host.outsideSelection).map((host) => host.key),
    outsideChanged: outside.filter((host) => !host.linkOnly).map((host) => host.key),
    outsideUnlinked: outside.filter((host) => host.linkOnly).map((host) => host.key),
    invalid: review.issues.find(
      (issue) => (issue.kind === "required" || issue.kind === "invalid") && issue.field === field,
    )?.kind,
  };
}

/** Fields where an empty value is a real choice: no runtime limit, or no description. */
export const botFieldClearable = (field: SharedBotField) =>
  field === "limitMinutes" || field === "description";

/**
 * The value a typed field would stage. Over differing values nothing is staged until the user
 * types or taps Clear, so opening a mixed field never clears it; blank text clears the limit.
 */
export function botTextCandidate(
  field: SharedBotField,
  text: string,
  entered: boolean,
): { readonly value: unknown } | null {
  if (!entered) return null;
  if (field !== "limitMinutes") return { value: text };
  const limit = parseBotLimit(text);
  return limit === "invalid" ? null : { value: limit };
}

/** Blank clears to unlimited; anything but a positive whole number is invalid. */
export function parseBotLimit(text: string): number | undefined | "invalid" {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const minutes = Number(trimmed);
  return Number.isSafeInteger(minutes) && minutes > 0 ? minutes : "invalid";
}

export interface BotModelChoice {
  readonly model: string;
  readonly label: string;
  /** Selected hosts whose provider does not offer this model. */
  readonly missingOn: readonly string[];
}

/** Every model a selected host's own provider offers, with where it is missing. */
export function botModelChoices(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  providers: ReadonlyMap<string, readonly ServerProvider[]>,
): readonly BotModelChoice[] {
  const chosen = hosts.filter((host) => selected.includes(botHostKey(host)));
  const labels = new Map<string, string>();
  for (const host of chosen) {
    const provider = providers
      .get(host.environmentId)
      ?.find((entry) => entry.instanceId === host.bot.modelSelection.instanceId);
    for (const model of provider?.models ?? [])
      if (!labels.has(model.slug)) labels.set(model.slug, model.name || model.slug);
    for (const entry of host.models ?? [])
      if (!labels.has(entry.model)) labels.set(entry.model, entry.model);
  }
  return [...labels].map(([model, label]) => ({
    model,
    label,
    missingOn: chosen
      .filter((host) => host.models !== undefined && !host.models.some((e) => e.model === model))
      .map(botHostKey),
  }));
}

/** Option values every selected host offers for a model, by option id. */
export function botModelOptionValues(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  model: string,
): ReadonlyMap<string, readonly (string | boolean)[]> {
  const entries = hosts
    .filter((host) => selected.includes(botHostKey(host)))
    .map((host) => host.models?.find((candidate) => candidate.model === model));
  const [first, ...rest] = entries;
  const common = new Map<string, readonly (string | boolean)[]>();
  if (first === undefined || rest.some((entry) => entry === undefined)) return common;
  for (const { id, values } of first.options ?? []) {
    const kept = values.filter((value) =>
      rest.every((entry) =>
        entry?.options?.find((option) => option.id === id)?.values.includes(value),
      ),
    );
    if (kept.length > 0) common.set(id, kept);
  }
  return common;
}

/** The model with only the options every selected host still offers for it. */
export function fitBotModelOptions(
  value: SharedBotModel,
  offered: ReadonlyMap<string, readonly (string | boolean)[]>,
): SharedBotModel {
  const options = (value.options ?? []).filter((option) =>
    offered.get(option.id)?.includes(option.value),
  );
  return options.length > 0 ? { model: value.model, options } : { model: value.model };
}

export type BotHostSaveState =
  | "saved"
  | "pending"
  | "needsReview"
  | "missing"
  | "waiting"
  | "unsent";

/** Where one reviewed host stands; `missing` names an unfinished one that is out of view. */
export function botHostSaveState(
  key: string,
  progress: BotConfigurationProgress | null,
  missing: readonly string[] = [],
): BotHostSaveState {
  if (progress?.applied.includes(key)) return "saved";
  if (progress?.needsReview.includes(key)) return "needsReview";
  if (missing.includes(key)) return "missing";
  if (progress === null) return "unsent";
  if (
    progress.deferred.some((repair) => installationKey(repair.environmentId, repair.botId) === key)
  )
    return "waiting";
  return "pending";
}

/** Why a host needs a fresh review: what it answered, or a link change made elsewhere. */
export function botNeedsReviewReason(
  key: string,
  progress: BotConfigurationProgress,
  m: MessageResolver,
) {
  const result = progress.results.get(key);
  if (result?.status === "conflict") return m(msg("Changed elsewhere since you reviewed"));
  if (result?.status === "rejected") return result.message || result.reason;
  return m(msg("Its links changed elsewhere since you reviewed"));
}

/** Whether Save may send now: a ready review with steps left that no host has to re-review. */
export function canSendBotConfiguration(
  review: BotConfigurationReview,
  progress: BotConfigurationProgress | null,
) {
  if (!review.ready || review.patches.length + review.deferred.length === 0) return false;
  if (progress === null) return true;
  return !progress.complete && progress.needsReview.length === 0;
}

export function botReviewIssueText(
  issue: BotReviewIssue,
  hostLabel: (key: string) => string,
  m: MessageResolver,
) {
  switch (issue.kind) {
    case "missing":
      return m(msg`${{ host: hostLabel(issue.key) }} no longer has this Bot.`);
    case "unsupported":
      return m(msg`${{ host: hostLabel(issue.key) }} must be updated before it can be configured.`);
    case "stale":
      return m(msg`${{ host: hostLabel(issue.key) }} has not reported its current settings.`);
    case "offline":
      return m(msg`${{ host: hostLabel(issue.key) }} is offline.`);
    case "denied":
      return m(
        msg`You no longer have permission to change Bots on ${{ host: hostLabel(issue.key) }}.`,
      );
    case "drift":
      return m(
        msg`${{ field: m(botFieldLabels[issue.field]) }} changed on ${{ host: hostLabel(issue.key) }} after you started.`,
      );
    case "required":
      return m(msg`${{ field: m(botFieldLabels[issue.field]) }} needs a value.`);
    case "invalid":
      return m(msg`${{ field: m(botFieldLabels[issue.field]) }} has a value that cannot be saved.`);
    case "model-unverified":
      return m(
        msg`${{ host: hostLabel(issue.key) }} has not reported its models, so ${{ model: issue.model }} cannot be checked.`,
      );
    case "model-unavailable":
      return m(
        msg`${{ model: issue.model }} is not available on ${{ host: hostLabel(issue.key) }}.`,
      );
    case "option-unavailable":
      return m(
        msg`${{ host: hostLabel(issue.key) }} does not offer that ${{ option: issue.optionId }} setting for ${{ model: issue.model }}.`,
      );
  }
}

/** Whether the issue clears by comparing against the newest values, keeping the edits. */
export const isBotDriftIssue = (issue: BotReviewIssue) =>
  issue.kind === "drift" || issue.kind === "missing";

/** Installations that share `groupId` for a field once the review is saved, other than `key`. */
export function botLinkPeersAfter(
  review: BotConfigurationReview,
  field: SharedBotField,
  groupId: string,
  key: string,
) {
  const peers: string[] = [];
  for (const [other, links] of review.baseLinks) {
    if (other === key) continue;
    const change = review.hosts
      .find((host) => host.key === other)
      ?.links.find((link) => link.field === field);
    const after = change === undefined ? links[field] : change.to;
    if (after === groupId) peers.push(other);
  }
  return peers;
}

/** Scope issues one staged field edit would add, checked before it joins the draft. */
export function botFieldScopeIssues<F extends SharedBotField>(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  catalogs: BotScopeCatalogs,
  field: F,
  value: SharedBotValues[F],
  scope: BotFieldScope,
) {
  return botConfigurationScopeIssues(
    { ...draft, edits: { [field]: { value, scope } } },
    hosts,
    catalogs,
  );
}

/**
 * Names the host and field only: a hidden installation's values never reach this view. Hidden
 * members clear by widening the filter; unknown membership clears once the host's catalog reads.
 */
export function botScopeIssueText(
  issue: BotConfigurationScopeIssue,
  hostLabel: (environmentId: EnvironmentId) => string,
  m: MessageResolver,
) {
  const host = hostLabel(issue.environmentId);
  const field = m(botFieldLabels[issue.field]);
  if (issue.kind === "outside-scope")
    return m(
      msg`${{ field }} is linked with an installation on ${{ host }} that the current environment filter hides. Widen the filter to include it before changing this setting.`,
    );
  return issue.loading
    ? m(msg`Checking whether ${{ host }} shares ${{ field }} with this Bot…`)
    : m(
        msg`${{ host }} is unavailable, so it is unknown whether it shares ${{ field }} with this Bot. Reconnect it before changing this setting.`,
      );
}
