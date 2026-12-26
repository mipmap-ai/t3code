import {
  botHostKey,
  compareBotField,
  createBotConfigurationDraft,
  reviewBotConfiguration,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotConfigurationIds,
  type BotConfigurationProgress,
  type BotConfigurationReview,
  type BotFieldScope,
  type BotReviewIssue,
  type SharedBotField,
  type SharedBotModel,
  type SharedBotValues,
} from "@t3tools/client-runtime/bot-configuration";
import type { BotConfigurationScopeIssue } from "@t3tools/client-runtime/bot-configuration-scope";
import { botNotificationLabels, schedulingLabels } from "@t3tools/client-runtime/bot-editor";
import { installationKey } from "@t3tools/client-runtime/bot-identity";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_CONFIG_PATCH_VERSION,
  type BotConfigPatchRejection,
} from "@t3tools/contracts/botFleet";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  ULTRA_BOT_LINKABLE_FIELDS,
  type ScheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../../i18n/messages.ts";

export const BOT_CONFIGURE_FIELDS: readonly SharedBotField[] = ULTRA_BOT_LINKABLE_FIELDS;

/** Ids for plans that are only shown, never sent. */
export const PREVIEW_IDS: BotConfigurationIds = {
  newGroupId: () => "preview",
  newOperationId: () => "preview",
};

export function canEditBotHost(host: BotConfigurationHost): boolean {
  return (
    host.status === "ready" &&
    host.revision !== undefined &&
    host.configPatchVersion !== undefined &&
    host.configPatchVersion >= BOT_CONFIG_PATCH_VERSION
  );
}

/** Every editable installation, or only `preferred` when the user came from that host. */
export function initialBotSelection(
  hosts: readonly BotConfigurationHost[],
  preferred?: EnvironmentId,
): string[] {
  const editable = hosts.filter(canEditBotHost);
  const chosen = editable.find((host) => host.environmentId === preferred);
  return (chosen === undefined ? editable : [chosen]).map(botHostKey);
}

export const hasBotConfigurationEdits = (draft: BotConfigurationDraft) =>
  Object.keys(draft.edits).length > 0;

/**
 * Enabled saved environments in every Settings scope, with their labels. The scope guard reads
 * their catalogs for link membership and names hidden hosts with these labels, never their values.
 */
export function enabledBotEnvironments(
  presentations: ReadonlyMap<
    EnvironmentId,
    { readonly entry: { readonly enabled: boolean; readonly target: { readonly label: string } } }
  >,
): ReadonlyMap<EnvironmentId, string> {
  return new Map(
    [...presentations]
      .filter(([, presentation]) => presentation.entry.enabled)
      .map(([environmentId, presentation]) => [environmentId, presentation.entry.target.label]),
  );
}

/** Selected installations this view cannot write: gone, hidden by the Settings scope, or blocked. */
export function unavailableBotSelection(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): string[] {
  const editable = new Set(hosts.filter(canEditBotHost).map(botHostKey));
  return draft.selected.filter((key) => !editable.has(key));
}

/**
 * Changes which installations the draft edits. Once a field is staged the only change allowed is
 * dropping an unavailable installation, which keeps the edits and their base; a staged edit never
 * moves to destinations the user did not pick it for, and the selection never empties.
 */
export function toggleBotSelection(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  key: string,
): BotConfigurationDraft | null {
  if (hasBotConfigurationEdits(draft)) {
    if (!unavailableBotSelection(draft, hosts).includes(key) || draft.selected.length === 1)
      return null;
    return { ...draft, selected: draft.selected.filter((entry) => entry !== key) };
  }
  const host = hosts.find((candidate) => botHostKey(candidate) === key);
  const selected = draft.selected.includes(key)
    ? draft.selected.filter((entry) => entry !== key)
    : host !== undefined && canEditBotHost(host)
      ? [...draft.selected, key]
      : draft.selected;
  if (selected.length === 0 || selected === draft.selected) return null;
  const order = hosts.map(botHostKey);
  return createBotConfigurationDraft(
    hosts,
    selected.toSorted((left, right) => order.indexOf(left) - order.indexOf(right)),
  );
}

/**
 * Keeps the staged edits and every reviewed destination but restarts from what each host holds
 * now, for a fresh review. A destination that vanished, left the view or lost permission stays
 * selected, with its old base, so the review blocks on it until the user drops it.
 */
export function rebaseBotConfigurationDraft(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): BotConfigurationDraft {
  const fresh = createBotConfigurationDraft(hosts, draft.selected);
  const base = new Map(fresh.base);
  for (const key of draft.selected) {
    const old = draft.base.get(key);
    if (!base.has(key) && old !== undefined) base.set(key, old);
  }
  return { ...fresh, base, edits: draft.edits };
}

export type BotLinkState = "linked" | "partial" | "independent";

export interface BotFieldSummary {
  readonly differs: boolean;
  /** The shared value when the selection agrees. */
  readonly value: unknown;
  readonly values: readonly { readonly value: unknown; readonly keys: readonly string[] }[];
  readonly link: BotLinkState;
  /** Every installation in the selection's one link group, when `link` is "linked". */
  readonly linkedKeys: readonly string[];
  /** Installations outside the selection that share a link group with a selected one. */
  readonly outsideLinked: readonly string[];
}

export function botFieldSummary(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
): BotFieldSummary {
  const inSelection = hosts.filter((host) => selected.includes(botHostKey(host)));
  const { differs, values } = compareBotField(inSelection, field);
  const groups = new Set(inSelection.map((host) => host.links[field]));
  const defined = [...groups].filter((group) => group !== undefined);
  const link: BotLinkState =
    defined.length === 0
      ? "independent"
      : groups.size === 1 && inSelection.length > 0
        ? "linked"
        : "partial";
  const members = (group: string | undefined) =>
    hosts.filter((host) => group !== undefined && host.links[field] === group).map(botHostKey);
  return {
    differs,
    value: values[0]?.value,
    values,
    link,
    linkedKeys: link === "linked" ? members(defined[0]) : [],
    outsideLinked: hosts
      .filter((host) => {
        const group = host.links[field];
        return (
          group !== undefined && defined.includes(group) && !selected.includes(botHostKey(host))
        );
      })
      .map(botHostKey),
  };
}

/**
 * Link choices that mean something for this selection, in the order they are offered. Bots grouped
 * only by name (`linkable` false) keep the links they have and never gain one.
 */
export function botFieldScopes(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
  linkable = true,
): BotFieldScope[] {
  if (!linkable) return ["keepLinks"];
  const summary = botFieldSummary(hosts, selected, field);
  return [
    "once",
    ...(selected.length > 1 ? (["linked"] as const) : []),
    ...(summary.outsideLinked.length > 0 ? (["withLinked"] as const) : []),
  ];
}

/** Keeps a link exactly as wide as the selection; anything else starts as a one-off change. */
export function defaultBotFieldScope(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
): BotFieldScope {
  const summary = botFieldSummary(hosts, selected, field);
  return selected.length > 1 && summary.link === "linked" && summary.outsideLinked.length === 0
    ? "linked"
    : "once";
}

/** The installations a value would be written to under `scope`. */
export function botFieldTargets(
  hosts: readonly BotConfigurationHost[],
  selected: readonly string[],
  field: SharedBotField,
  scope: BotFieldScope,
): string[] {
  if (scope !== "withLinked") return [...selected];
  const outside = botFieldSummary(hosts, selected, field).outsideLinked;
  return [...selected, ...outside];
}

export interface BotFieldImpact {
  /** False when the value and links already match; staging it would change nothing. */
  readonly changes: boolean;
  readonly outsideValue: readonly string[];
  readonly outsideLinkOnly: readonly string[];
  readonly insideLinkOnly: readonly string[];
  readonly issues: readonly BotReviewIssue[];
}

/** What one field edit would do on its own, planned by the same reviewer the save uses. */
export function botFieldImpact<F extends SharedBotField>(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  field: F,
  value: SharedBotValues[F],
  scope: BotFieldScope,
): BotFieldImpact {
  const trial: BotConfigurationDraft = { ...draft, edits: { [field]: { value, scope } } };
  const review = reviewBotConfiguration(trial, hosts, PREVIEW_IDS);
  const keys = (predicate: (host: BotConfigurationReview["hosts"][number]) => boolean) =>
    review.hosts.filter(predicate).map((host) => host.key);
  return {
    changes: review.hosts.length > 0,
    outsideValue: keys((host) => host.outsideSelection && !host.linkOnly),
    outsideLinkOnly: keys((host) => host.outsideSelection && host.linkOnly),
    insideLinkOnly: keys((host) => !host.outsideSelection && host.linkOnly),
    issues: review.issues,
  };
}

/** Text fields that can be emptied on purpose, with the value that empties them. */
export const BOT_CLEAR_VALUES = { description: "", limitMinutes: undefined } as const;

export const isBotClearableText = (field: SharedBotField): field is keyof typeof BOT_CLEAR_VALUES =>
  field in BOT_CLEAR_VALUES;

/**
 * What a text box holds as an edit. An empty box over differing values reads as untouched, so it
 * stages nothing; clearing those needs the explicit clear choice. A blank limit counts as empty.
 */
export function botTextInput(
  field: SharedBotField,
  text: string,
  differs: boolean,
): { readonly value: unknown } | null {
  if (field !== "limitMinutes") return text === "" && differs ? null : { value: text };
  const minutes = text.trim();
  if (minutes === "") return differs ? null : { value: undefined };
  return { value: Number(minutes) };
}

/** Models every target offers, with the options each of them accepts; labels from the first. */
export function commonBotModels(
  hosts: readonly BotConfigurationHost[],
  keys: readonly string[],
): {
  readonly models: readonly {
    readonly model: string;
    readonly options: readonly {
      readonly id: string;
      readonly values: readonly (string | boolean)[];
    }[];
  }[];
  /** Targets that have not reported their models, so nothing can be offered for them. */
  readonly unreported: readonly string[];
} {
  const targets = hosts.filter((host) => keys.includes(botHostKey(host)));
  const unreported = targets.filter((host) => host.models === undefined).map(botHostKey);
  if (targets.length === 0 || unreported.length > 0) return { models: [], unreported };
  const [first, ...rest] = targets;
  const models = (first!.models ?? []).flatMap((entry) => {
    const others = rest.map((host) => host.models!.find(({ model }) => model === entry.model));
    if (others.some((other) => other === undefined)) return [];
    const options = (entry.options ?? []).flatMap((option) => {
      const values = option.values.filter((value) =>
        others.every((other) =>
          other!.options?.find(({ id }) => id === option.id)?.values.includes(value),
        ),
      );
      return values.length > 0 ? [{ id: option.id, values }] : [];
    });
    return [{ model: entry.model, options }];
  });
  return { models, unreported };
}

/** Keeps only option choices the chosen model accepts on every target. */
export function fitBotModelOptions(
  selection: SharedBotModel,
  available: ReturnType<typeof commonBotModels>["models"],
): SharedBotModel {
  const entry = available.find(({ model }) => model === selection.model);
  const options = (selection.options ?? []).filter((option) =>
    entry?.options.find(({ id }) => id === option.id)?.values.includes(option.value),
  );
  return options.length > 0 ? { model: selection.model, options } : { model: selection.model };
}

/** Everything the save would send, without its ids, so a review shown can be checked unchanged. */
export function botReviewSignature(review: BotConfigurationReview): string {
  return JSON.stringify({
    ready: review.ready,
    issues: review.issues,
    hosts: review.hosts,
    deferred: review.deferred,
    patches: review.patches.map(({ environmentId, input }) => {
      const { operationId: _operationId, ...rest } = input;
      return [environmentId, rest];
    }),
    baseLinks: [...review.baseLinks],
  });
}

export interface FrozenBotReview {
  readonly review: BotConfigurationReview;
  readonly signature: string;
}

export function freezeBotReview(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  ids: BotConfigurationIds,
): FrozenBotReview {
  return {
    review: reviewBotConfiguration(draft, hosts, ids),
    signature: botReviewSignature(reviewBotConfiguration(draft, hosts, PREVIEW_IDS)),
  };
}

/** True when the hosts moved since the review was shown, so sending it would not match it. */
export function isBotReviewOutdated(
  frozen: FrozenBotReview,
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
): boolean {
  return botReviewSignature(reviewBotConfiguration(draft, hosts, PREVIEW_IDS)) !== frozen.signature;
}

export type BotHostSaveState =
  | { readonly kind: "saved" | "waiting" | "moved" | "link-pending" | "conflict" }
  | {
      readonly kind: "rejected";
      readonly reason: BotConfigPatchRejection;
      readonly message: string;
    };

/**
 * Installations whose link repair is still owed because they could not be written (offline,
 * reconnecting or without access): what the save has left once it has run, otherwise everything
 * the review defers.
 */
export function deferredBotHostKeys(
  review: BotConfigurationReview,
  progress: BotConfigurationProgress | null,
): ReadonlySet<string> {
  return new Set(
    (progress?.deferred ?? review.deferred).map((repair) =>
      installationKey(repair.environmentId, repair.botId),
    ),
  );
}

/**
 * What an owed link repair waits on now: `lost` when its unlink was sent but no reply came, `ready`
 * when the installation can take it again, otherwise why it cannot be written yet (`outdated`: it
 * is reachable but too old to take patches). Nothing ends the link on its own; only a Retry that
 * reaches the installation does.
 */
export type BotRepairWait =
  | "lost"
  | "ready"
  | "offline"
  | "reconnecting"
  | "denied"
  | "outdated"
  | "missing";

export function botRepairWait(
  key: string,
  hosts: readonly BotConfigurationHost[],
  progress: BotConfigurationProgress | null,
): BotRepairWait {
  const host = hosts.find((candidate) => botHostKey(candidate) === key);
  if (host === undefined) return "missing";
  if (host.status === "denied") return "denied";
  if (host.status === "offline") return "offline";
  if (host.status === "stale") return "reconnecting";
  if (!canEditBotHost(host)) return "outdated";
  const sent = progress?.retry.some(
    (patch) => installationKey(patch.environmentId, patch.input.botId) === key,
  );
  return sent ? "lost" : "ready";
}

/**
 * Why an unfinished save stopped. `waiting` means every sent step was answered and only link
 * repairs the save could not send remain; `interrupted` means a patch, or a link repair whose reply was lost, is
 * still unanswered.
 */
export type BotSavePause = "review" | "interrupted" | "waiting";

export function botSavePause(progress: BotConfigurationProgress | null): BotSavePause | null {
  if (progress === null || progress.complete) return null;
  if (progress.needsReview.length > 0) return "review";
  if (progress.retry.length > 0 || progress.deferred.length === 0) return "interrupted";
  return "waiting";
}

/**
 * How Review explains the reviewed installations `missingBotReviewHosts` reports out of view.
 * Retry waits for each one; a saved one keeps its changes but must be shown again so its links can
 * be checked before the rest is sent. After a conflict only a fresh review continues, never Retry.
 */
export function botUnseenNotice(
  progress: BotConfigurationProgress | null,
  unseen: readonly string[],
) {
  if (unseen.length === 0) return null;
  if (progress === null) return { kind: "unsent", hosts: unseen } as const;
  if (botSavePause(progress) === "review") return { kind: "review", hosts: unseen } as const;
  return {
    kind: "retry",
    owed: unseen.filter((key) => !progress.applied.includes(key)),
    saved: unseen.filter((key) => progress.applied.includes(key)),
  } as const;
}

/** Where each reviewed installation stands after a save attempt. */
export function botSaveStates(
  review: BotConfigurationReview,
  progress: BotConfigurationProgress,
): ReadonlyMap<string, BotHostSaveState> {
  const deferred = deferredBotHostKeys(review, progress);
  const unanswered = new Set(
    progress.retry.map((patch) => installationKey(patch.environmentId, patch.input.botId)),
  );
  const states = new Map<string, BotHostSaveState>();
  for (const { key } of review.hosts) {
    const result = progress.results.get(key);
    if (progress.applied.includes(key)) states.set(key, { kind: "saved" });
    else if (result?.status === "conflict") states.set(key, { kind: "conflict" });
    else if (result?.status === "rejected")
      states.set(key, { kind: "rejected", reason: result.reason, message: result.message });
    else if (progress.needsReview.includes(key)) states.set(key, { kind: "moved" });
    else if (deferred.has(key) && !unanswered.has(key)) states.set(key, { kind: "link-pending" });
    else states.set(key, { kind: "waiting" });
  }
  for (const key of progress.needsReview) if (!states.has(key)) states.set(key, { kind: "moved" });
  return states;
}

// ── Copy ────────────────────────────────────────────────────────────────────

const RUNTIME_MODE_LABELS: Record<RuntimeMode, string> = {
  "approval-required": msg("Supervised"),
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg("Auto"),
  "full-access": msg("Full access"),
};

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("Continue one thread"),
  fresh_session: msg("Fresh session in one thread"),
};

const INTERACTION_MODE_LABELS = {
  default: msg({ context: "agent interaction mode" })`Default`,
  plan: msg({ context: "agent interaction mode" })`Plan`,
} as const;

export const BOT_CHOICE_FIELDS = {
  runtimeMode: Object.keys(RUNTIME_MODE_LABELS) as RuntimeMode[],
  interactionMode: Object.keys(INTERACTION_MODE_LABELS) as (keyof typeof INTERACTION_MODE_LABELS)[],
  threadMode: Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[],
  scheduling: Object.keys(schedulingLabels) as SharedBotValues["scheduling"][],
  notifications: Object.keys(botNotificationLabels) as NonNullable<
    SharedBotValues["notifications"]
  >[],
} as const;

export function botFieldLabel(field: SharedBotField, resolve: MessageResolver): string {
  switch (field) {
    case "name":
      return resolve(msg("Name"));
    case "description":
      return resolve(msg("Description"));
    case "instructions":
      return resolve(msg("Instructions"));
    case "modelSelection":
      return resolve(msg("Model"));
    case "runtimeMode":
      return resolve(msg("Approval mode"));
    case "interactionMode":
      return resolve(msg({ context: "agent interaction mode setting" })`Interaction mode`);
    case "threadMode":
      return resolve(msg("Conversation"));
    case "autoSettle":
      return resolve(msg("Auto-settle after run"));
    case "scheduling":
      return resolve(msg("Scheduling permission"));
    case "limitMinutes":
      return resolve(msg("Maximum run time"));
    case "notifications":
      return resolve(msg("Notifications"));
  }
}

/** A field's value as one line of text; `modelLabel` names a model the way its host does. */
export function botFieldValueText(
  field: SharedBotField,
  value: unknown,
  resolve: MessageResolver,
  modelLabel: (model: SharedBotModel) => string = ({ model }) => model,
): string {
  switch (field) {
    case "modelSelection":
      return modelLabel(value as SharedBotModel);
    case "runtimeMode":
      return resolve(RUNTIME_MODE_LABELS[value as RuntimeMode] ?? String(value));
    case "interactionMode":
      return resolve(
        INTERACTION_MODE_LABELS[value as keyof typeof INTERACTION_MODE_LABELS] ?? String(value),
      );
    case "threadMode":
      return resolve(THREAD_MODE_LABELS[value as ScheduledTaskThreadMode] ?? String(value));
    case "scheduling":
      return resolve(schedulingLabels[value as SharedBotValues["scheduling"]] ?? String(value));
    case "notifications":
      return resolve(
        botNotificationLabels[(value as SharedBotValues["notifications"]) ?? "attention"],
      );
    case "autoSettle":
      return value === undefined
        ? resolve(msg({ context: "auto-settle follows the conversation setting" })`Default`)
        : value
          ? resolve(msg("On"))
          : resolve(msg("Off"));
    case "limitMinutes":
      return value === undefined
        ? resolve(msg("No limit"))
        : resolve(msg`${{ minutes: value as number }} min`);
    case "description":
    case "instructions":
    case "name": {
      const text = String(value ?? "").trim();
      return text === "" ? resolve(msg({ context: "empty Bot field" })`None`) : text;
    }
  }
}

export function botChoiceText(
  field: keyof typeof BOT_CHOICE_FIELDS,
  value: string,
  resolve: MessageResolver,
): string {
  return botFieldValueText(field, value, resolve);
}

export function botScopeTitle(
  scope: BotFieldScope,
  selectedCount: number,
  resolve: MessageResolver,
): string {
  switch (scope) {
    case "once":
    case "keepLinks":
      return selectedCount > 1
        ? resolve(msg({ context: "Bot field link choice" })`Apply once`)
        : resolve(msg({ context: "Bot field link choice" })`Change only this environment`);
    case "linked":
      return resolve(msg({ context: "Bot field link choice" })`Keep selected environments linked`);
    case "withLinked":
      return resolve(msg({ context: "Bot field link choice" })`Include linked environments`);
  }
}

export function botScopeDescription(
  scope: BotFieldScope,
  names: { readonly selected: string; readonly outside: string; readonly count: number },
  resolve: MessageResolver,
): string {
  switch (scope) {
    case "keepLinks":
      if (names.count > 1)
        return resolve(
          msg("Existing links between the selected environments stay. No new links are added."),
        );
      return resolve(msg("The setting will be independent on each environment you write."));
    case "once":
      return resolve(msg("The setting will be independent on each environment you write."));
    case "linked":
      return resolve(msg`Future edits can update ${{ hosts: names.selected }} together.`);
    case "withLinked":
      return resolve(msg`Also writes ${{ hosts: names.outside }}, keeping them linked.`);
  }
}

/** Explains the edit's effect outside the selection; an empty array means there is none. */
export function botImpactLines(
  impact: BotFieldImpact,
  scope: BotFieldScope,
  labelOf: (key: string) => string,
  list: (labels: readonly string[]) => string,
  resolve: MessageResolver,
): string[] {
  if (!impact.changes) return [resolve(msg("Nothing changes for this field."))];
  const lines: string[] = [];
  if (impact.outsideValue.length > 0)
    lines.push(
      resolve(
        msg`Also changes ${{ hosts: list(impact.outsideValue.map(labelOf)) }}, outside your selection.`,
      ),
    );
  if (impact.outsideLinkOnly.length > 0)
    lines.push(
      resolve(
        msg`${{ hosts: list(impact.outsideLinkOnly.map(labelOf)) }} keeps its current value, but its link to this selection ends.`,
      ),
    );
  if (lines.length === 0)
    lines.push(
      scope === "once" || scope === "keepLinks"
        ? resolve(msg("Only the selected environments change."))
        : resolve(msg("Only the selected environments change, and they stay linked.")),
    );
  return lines;
}

export function botReviewIssueText(
  issue: BotReviewIssue,
  labelOf: (key: string) => string,
  resolve: MessageResolver,
): string {
  switch (issue.kind) {
    case "missing":
      return resolve(
        msg`${{ host: labelOf(issue.key) }} no longer has this Bot, or it is outside the loaded environments.`,
      );
    case "unsupported":
      return resolve(msg`Update ${{ host: labelOf(issue.key) }} to edit this Bot from here.`);
    case "stale":
      return resolve(
        msg`${{ host: labelOf(issue.key) }} is reconnecting. Its values may be out of date.`,
      );
    case "offline":
      return resolve(msg`${{ host: labelOf(issue.key) }} is offline.`);
    case "denied":
      return resolve(
        msg`You do not have permission to edit Bots on ${{ host: labelOf(issue.key) }}.`,
      );
    case "drift":
      return resolve(
        msg`${{ field: botFieldLabel(issue.field, resolve) }} changed on ${{ host: labelOf(issue.key) }} since you started editing.`,
      );
    case "required":
      return resolve(msg`${{ field: botFieldLabel(issue.field, resolve) }} cannot be empty.`);
    case "invalid":
      return resolve(msg`${{ field: botFieldLabel(issue.field, resolve) }} is not valid.`);
    case "model-unverified":
      return resolve(
        msg`${{ host: labelOf(issue.key) }} has not reported its models, so ${{ model: issue.model }} cannot be checked.`,
      );
    case "model-unavailable":
      return resolve(
        msg`${{ model: issue.model }} is not available on ${{ host: labelOf(issue.key) }}.`,
      );
    case "option-unavailable":
      return resolve(
        msg`${{ host: labelOf(issue.key) }} does not offer that ${{ option: issue.optionId }} setting for ${{ model: issue.model }}.`,
      );
  }
}

export function botSaveStateText(state: BotHostSaveState, resolve: MessageResolver): string {
  switch (state.kind) {
    case "saved":
      return resolve(msg({ context: "Bot configuration save state" })`Saved`);
    case "waiting":
      return resolve(msg({ context: "Bot configuration save state" })`Not saved yet`);
    case "link-pending":
      return resolve(msg({ context: "Bot configuration save state" })`Link not ended yet`);
    case "conflict":
      return resolve(msg({ context: "Bot configuration save state" })`Changed elsewhere`);
    case "moved":
      return resolve(msg({ context: "Bot configuration save state" })`Links changed elsewhere`);
    case "rejected":
      return state.message.trim() !== ""
        ? state.message
        : resolve(msg({ context: "Bot configuration save state" })`Refused by this environment`);
  }
}

/** A pending link repair's status line, saying what it waits on. */
export function botRepairStatusText(wait: BotRepairWait, resolve: MessageResolver): string {
  switch (wait) {
    case "offline":
      return resolve(
        msg({ context: "Bot link repair status" })`Offline · retry after it reconnects`,
      );
    case "reconnecting":
      return resolve(
        msg({ context: "Bot link repair status" })`Reconnecting · retry once connected`,
      );
    case "denied":
      return resolve(msg({ context: "Bot link repair status" })`No access · link not ended`);
    case "outdated":
      return resolve(msg({ context: "Bot link repair status" })`Needs update · link not ended`);
    case "missing":
      return resolve(msg({ context: "Bot link repair status" })`Not in this view · link not ended`);
    case "lost":
      return resolve(msg({ context: "Bot link repair status" })`Reply lost · tap Retry`);
    case "ready":
      return resolve(msg({ context: "Bot link repair status" })`Available again · tap Retry`);
  }
}

/**
 * Explains a pending link repair under its installation. `saved` is false before the first save,
 * when Retry is not offered yet. Never says the link ends by itself.
 */
export function botRepairFooterText(
  wait: BotRepairWait,
  saved: boolean,
  resolve: MessageResolver,
): string {
  switch (wait) {
    case "offline":
      return saved
        ? resolve(
            msg("Offline. Its value stays the same. Tap Retry once it reconnects to end its link."),
          )
        : resolve(
            msg(
              "Offline. Its value stays the same. After you save, tap Retry once it reconnects to end its link.",
            ),
          );
    case "reconnecting":
      return saved
        ? resolve(
            msg(
              "Reconnecting. Its value stays the same. Tap Retry once it is connected to end its link.",
            ),
          )
        : resolve(
            msg(
              "Reconnecting. Its value stays the same. After you save, tap Retry once it is connected to end its link.",
            ),
          );
    case "denied":
      return saved
        ? resolve(
            msg(
              "You cannot edit this Bot on this environment. Its value stays the same and it stays linked. Tap Retry if your access is restored, or ask someone with access to end the link.",
            ),
          )
        : resolve(
            msg(
              "You cannot edit this Bot on this environment. Its value stays the same and it stays linked. Ask someone with access to end the link.",
            ),
          );
    case "outdated":
      return saved
        ? resolve(
            msg(
              "This environment needs an update before Bots can be edited from here. Its value stays the same and it stays linked. Tap Retry after it is updated.",
            ),
          )
        : resolve(
            msg(
              "This environment needs an update before Bots can be edited from here. Its value stays the same and it stays linked. Update it, then refresh the review to end its link in this save.",
            ),
          );
    case "missing":
      return saved
        ? resolve(
            msg(
              "Not in this view. Its value stays the same and its link has not ended. Show it in Settings, then tap Retry.",
            ),
          )
        : resolve(
            msg(
              "Not in this view. Its value stays the same and its link has not ended. Show it in Settings, then refresh the review to end its link in this save.",
            ),
          );
    case "lost":
      return resolve(
        msg(
          "The reply to ending its link was lost. Its value stays the same. Tap Retry to resend the same request; it is not applied twice.",
        ),
      );
    case "ready":
      return saved
        ? resolve(msg("Available again. Its value stays the same. Tap Retry to end its link."))
        : resolve(
            msg(
              "Available again. Its value stays the same. Refresh the review to end its link in this save.",
            ),
          );
  }
}

/** Says why a link group cannot be checked, naming the host and field but none of its values. */
export function botScopeIssueText(
  issue: BotConfigurationScopeIssue,
  labelOfEnvironment: (environmentId: EnvironmentId) => string,
  resolve: MessageResolver,
): string {
  const field = botFieldLabel(issue.field, resolve);
  const host = labelOfEnvironment(issue.environmentId);
  if (issue.kind === "outside-scope")
    return resolve(
      msg`${{ field }} is also linked to a Bot on ${{ host }} that this view does not include, so it cannot be changed safely here. Show that environment in Settings, or edit the field on each environment.`,
    );
  return issue.loading
    ? resolve(msg`Checking ${{ host }} for other installations linked on ${{ field }}…`)
    : resolve(
        msg`${{ host }} is unavailable, so its links on ${{ field }} cannot be checked. Reconnect it, or change this field only on unlinked environments.`,
      );
}
