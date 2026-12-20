import {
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
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  BOT_MUTATION_VERSION,
  type BotMutationRejection,
  type BotTriggerDefinition,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskListResult,
  type UltraBot,
} from "@t3tools/contracts";

import type { BotsHost } from "./botsFleet.logic";

// ── New Bot ─────────────────────────────────────────────────────────────────

export interface BotCreateHost {
  readonly environmentId: EnvironmentId;
  /** Empty until a project on this environment is chosen. */
  readonly projectId: ProjectId | "";
  /** Null uses this environment's default model. */
  readonly modelSelection: ModelSelection | null;
  /** This environment's own triggers. Any signing secret stays in memory only. */
  readonly triggers: readonly BotTriggerDraft[];
  /** The Bot already exists here from an earlier step of this setup. */
  readonly created: boolean;
}

export interface BotCreateDraft {
  /** Fixed for the whole setup, so a corrected step installs the same logical Bot. */
  readonly logicalBotId: string;
  readonly name: string;
  readonly instructions: string;
  readonly runtimeMode: RuntimeMode;
  readonly hosts: readonly BotCreateHost[];
}

/** What this client knows about one destination when the draft is reviewed. */
export interface BotCreateHostContext {
  readonly projectIds: ReadonlySet<string>;
  readonly defaultModel: ModelSelection | null;
  /** The host's managed policy refuses the approval mode. */
  readonly runtimeDenial: string | undefined;
  /** First invalid trigger on this host, already translated. */
  readonly triggerError: string | undefined;
}

export type BotCreateIssue =
  | { readonly kind: "name" | "instructions" | "hosts" }
  | { readonly kind: "unknown" | "project" | "model"; readonly environmentId: EnvironmentId }
  | {
      readonly kind: "runtime" | "trigger";
      readonly environmentId: EnvironmentId;
      readonly message: string;
    };

export function createBotDraft(logicalBotId: string): BotCreateDraft {
  return {
    logicalBotId,
    name: "",
    instructions: "",
    runtimeMode: "approval-required",
    hosts: [],
  };
}

export function emptyCreateHost(
  environmentId: EnvironmentId,
  projectId: ProjectId | "",
): BotCreateHost {
  return { environmentId, projectId, modelSelection: null, triggers: [], created: false };
}

/** This host's Bot. New installations start paused, as the setup promises. */
export function createdBotFor(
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
    runtimeMode: draft.runtimeMode,
    interactionMode: "default",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
  };
}

export function triggerDefinition(
  trigger: BotTriggerDraft,
  title: string,
  liveTask: ScheduledTask | null = null,
): BotTriggerDefinition | null {
  const schedule = botTriggerScheduleFromDraft(trigger, { liveTask });
  const trimmed = title.trim();
  if (schedule === null || trimmed.length === 0) return null;
  return { title: trimmed, prompt: trigger.assignment.trim(), enabled: trigger.enabled, schedule };
}

/**
 * Turns the reviewed draft into exact per-host requests. Each host carries its own project, model
 * and triggers; nothing is copied from another host. Hosts whose Bot already exists only send
 * their remaining triggers.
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
  for (const host of draft.hosts) {
    const { environmentId } = host;
    const context = input.context(environmentId);
    if (context === undefined) {
      issues.push({ kind: "unknown", environmentId });
      continue;
    }
    if (context.triggerError !== undefined)
      issues.push({ kind: "trigger", environmentId, message: context.triggerError });
    const triggers: { trigger: BotTriggerDefinition; id: ScheduledTaskId }[] = [];
    for (const trigger of host.triggers) {
      const definition = triggerDefinition(trigger, input.titleOf(host, trigger));
      if (definition === null) {
        if (context.triggerError === undefined)
          issues.push({ kind: "trigger", environmentId, message: "" });
        continue;
      }
      triggers.push({ trigger: definition, id: trigger.id });
    }
    triggerOrder.set(
      environmentId,
      triggers.map(({ id }) => id),
    );
    if (host.created) {
      if (triggers.length > 0)
        hosts.push({
          kind: "triggers",
          environmentId,
          botId: draft.logicalBotId,
          changes: triggers.map(({ trigger }) => ({ type: "create", trigger })),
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
      triggers: triggers.map(({ trigger }) => ({ trigger })),
    });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    request: { planId: input.planId, logicalBotId: draft.logicalBotId, hosts },
    triggerOrder,
  };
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

export function isCreateContext(value: unknown): value is BotCreateContext {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly kind?: unknown }).kind === "create"
  );
}

/**
 * What is left to fix after a create plan settled: hosts whose Bot was created keep only the
 * triggers that did not apply, and hosts with nothing left drop out. Nothing applied is resent.
 */
export function correctCreateDraft(
  context: BotCreateContext,
  progress: BotMutationProgress,
): BotCreateDraft {
  const applied = (operationId: string) => {
    const record = progress.records.get(operationId);
    return record?.status === "answered" && record.result.status === "applied";
  };
  const hosts = context.draft.hosts.flatMap((host): BotCreateHost[] => {
    const planned = progress.plan.hosts.find((entry) => entry.environmentId === host.environmentId);
    if (planned === undefined) return host.triggers.length > 0 || !host.created ? [host] : [];
    const created =
      host.created ||
      planned.steps.some((step) => step.step.type === "createBot" && applied(step.operationId));
    const done = new Set(
      planned.steps
        .filter((step) => step.step.type === "upsertTrigger" && applied(step.operationId))
        .map((step) => context.links.get(step.operationId)),
    );
    const triggers = host.triggers.filter((trigger) => !done.has(trigger.id));
    return created && triggers.length === 0 ? [] : [{ ...host, created, triggers }];
  });
  return { ...context.draft, hosts };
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

/** Every step has an answer, and at least one cannot finish under this plan. */
export function canCorrect(view: BotMutationView): boolean {
  return (
    view.needsReview &&
    view.hosts.every((host) =>
      host.steps.every(({ state }) => state.kind !== "pending" && state.kind !== "uncertain"),
    )
  );
}

/** Hosts where every step applied, for a short summary. */
export function settledHosts(view: BotMutationView) {
  return view.hosts.filter((host) => host.steps.every(({ state }) => state.kind === "applied"));
}
