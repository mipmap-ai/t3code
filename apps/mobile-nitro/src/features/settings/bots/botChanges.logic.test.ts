import {
  botMutationView,
  encodeBotMutationProgress,
  planBotMutation,
  runBotMutationPlan,
  startBotMutationProgress,
  type BotMutationDestination,
  type BotMutationProgress,
  type BotMutationRequest,
} from "@t3tools/client-runtime/bot-mutations";
import {
  createEmptyBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type BotMutationInput,
  type BotMutationResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  applyBotTriggerChangeResult,
  botChangeRefusal,
  botRemovalRequest,
  createdHosts,
  decodeBotChangesFile,
  encodeBotChangesFile,
  guardedTriggerChanges,
  newBotDraftFromRefused,
  newBotRequest,
  refusedCreateHosts,
  type BotPendingTriggerChange,
  type NewBotDraft,
  type NewBotHostContext,
} from "./botChanges.logic.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

const ready = (...ids: EnvironmentId[]): BotMutationDestination[] =>
  ids.map((environmentId) => ({
    environmentId,
    connected: true,
    canMutate: true,
    mutationVersion: 1,
  }));

const trigger = (id: string, overrides: Partial<BotTriggerDraft> = {}): BotTriggerDraft => ({
  ...createEmptyBotTriggerDraft(() => id, { nowMs: Date.parse("2026-12-20T09:00:00Z") }),
  assignment: "Check the queue",
  ...overrides,
});

const context: NewBotHostContext = {
  timeZone: "UTC",
  offersOnce: true,
  webhookDenial: undefined,
  cloud: true,
  projectIds: new Set(["project-a", "project-b", "project-c"]),
  runtimeMode: (mode) => mode,
};

const newDraft = (): NewBotDraft => ({
  key: "draft-1",
  logicalBotId: "scout",
  name: "Scout",
  instructions: "Watch the queue",
  enabled: true,
  hosts: [envA, envB, envC].map((environmentId, index) => ({
    environmentId,
    projectId: ProjectId.make(`project-${"abc"[index]}`),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: `model-${index}` },
    runtimeMode: index === 1 ? "full-access" : "approval-required",
    cloudMode: "local",
  })),
  triggers: [trigger("hourly")],
  created: [],
});

const plan = (request: Omit<BotMutationRequest, "planId">) => {
  let operation = 0;
  let triggerId = 0;
  const planned = planBotMutation(
    { ...request, planId: "plan-1" },
    {
      newOperationId: () => `op-${++operation}`,
      newTriggerId: () => ScheduledTaskId.make(`new-${++triggerId}`),
    },
  );
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  return planned.plan;
};

const result = (
  input: BotMutationInput,
  outcome: "applied" | "rejected" | "conflict",
  triggerRevision = 2,
): BotMutationResult => {
  const base = {
    version: 1,
    operationId: input.operationId,
    step: input.step.type,
    botId: input.step.type === "createBot" ? input.step.bot.id : input.step.botId,
    ...(input.step.type === "upsertTrigger" || input.step.type === "deleteTrigger"
      ? { triggerId: input.step.triggerId }
      : {}),
  };
  if (outcome === "applied")
    return {
      ...base,
      status: "applied",
      botRevision: 1,
      ...(input.step.type === "upsertTrigger" ? { triggerRevision } : {}),
      appliedAt: "2026-12-20T09:00:00.000Z",
      replayed: false,
    };
  if (outcome === "conflict")
    return {
      ...base,
      status: "conflict",
      target: "trigger",
      expectedRevision: 1,
      currentRevision: 5,
    };
  return { ...base, status: "rejected", reason: "refused", message: "Model not allowed here." };
};

const runWith = async (
  progress: BotMutationProgress,
  destinations: readonly BotMutationDestination[],
  answer: (environmentId: EnvironmentId, input: BotMutationInput) => BotMutationResult | null,
) => {
  const { progress: next } = await runBotMutationPlan(progress, {
    destinations,
    persist: async () => {},
    send: async (environmentId, input) => {
      const answered = answer(environmentId, input);
      if (answered === null) throw new Error("connection dropped");
      return answered;
    },
  });
  return next;
};

describe("Nitro reviewed Bot changes", () => {
  it("recovers each readable change from one file and drops only unreadable ones", () => {
    const progress = startBotMutationProgress(
      plan(
        newBotRequest(
          newDraft(),
          new Map([[ScheduledTaskId.make("hourly"), "Hourly"]]),
          new Map([
            [envA, context],
            [envB, context],
            [envC, context],
          ]),
        )!,
      ),
    );
    const file = JSON.parse(
      encodeBotChangesFile([{ planId: "plan-1", label: "Scout", createdAt: 1, progress }]),
    ) as { version: 1; changes: unknown[] };
    file.changes.push(
      { planId: "plan-2", label: "Broken", createdAt: 2, progress: "{not json" },
      { ...(file.changes[0] as object), planId: "other-plan" },
      file.changes[0],
    );

    const recovered = decodeBotChangesFile(JSON.stringify(file));

    expect(recovered.map((change) => change.planId)).toEqual(["plan-1"]);
    expect(encodeBotMutationProgress(recovered[0]!.progress)).toBe(
      encodeBotMutationProgress(progress),
    );
    expect(decodeBotChangesFile("garbage")).toEqual([]);
  });

  it("plans each destination with its own settings and one match key per trigger", () => {
    const request = newBotRequest(
      newDraft(),
      new Map([[ScheduledTaskId.make("hourly"), "Hourly"]]),
      new Map([
        [envA, context],
        [envB, context],
        [envC, context],
      ]),
    );

    expect(
      request?.hosts.map((host) =>
        host.kind === "create"
          ? {
              environmentId: host.environmentId,
              projectId: host.bot.projectId,
              runtimeMode: host.bot.runtimeMode,
              model: host.bot.modelSelection.model,
              matches: host.triggers.map((entry) => entry.match),
            }
          : null,
      ),
    ).toEqual([
      {
        environmentId: envA,
        projectId: "project-a",
        runtimeMode: "approval-required",
        model: "model-0",
        matches: ["hourly"],
      },
      {
        environmentId: envB,
        projectId: "project-b",
        runtimeMode: "full-access",
        model: "model-1",
        matches: ["hourly"],
      },
      {
        environmentId: envC,
        projectId: "project-c",
        runtimeMode: "approval-required",
        model: "model-2",
        matches: ["hourly"],
      },
    ]);
    expect(newBotRequest(newDraft(), new Map(), new Map([[envA, context]]))).toBeNull();
  });

  it("corrects only refused creates and never replans destinations that succeeded", async () => {
    const draft = newDraft();
    const progress = startBotMutationProgress(
      plan(
        newBotRequest(
          draft,
          new Map([[ScheduledTaskId.make("hourly"), "Hourly"]]),
          new Map([
            [envA, context],
            [envB, context],
            [envC, context],
          ]),
        )!,
      ),
    );
    // A saves everything; B refuses the Bot; C creates the Bot but refuses its trigger.
    const next = await runWith(progress, ready(envA, envB, envC), (environmentId, input) =>
      environmentId === envB || (environmentId === envC && input.step.type === "upsertTrigger")
        ? result(input, "rejected")
        : result(input, "applied"),
    );
    const view = botMutationView(next, ready(envA, envB, envC));

    expect(createdHosts(next)).toEqual([envA, envC]);
    expect(refusedCreateHosts(next)).toEqual([envB]);
    expect(view.needsReview).toBe(true);
    expect(botChangeRefusal(view)).toBe("Model not allowed here.");
    const hostB = view.hosts.find((host) => host.environmentId === envB);
    expect(hostB?.steps.map((step) => step.state.kind)).toEqual(["rejected", "blocked"]);

    const correction = newBotDraftFromRefused(next, "draft-2");
    expect(correction).toMatchObject({
      logicalBotId: "scout",
      created: [envA, envC],
      hosts: [{ environmentId: envB, projectId: "project-b", runtimeMode: "full-access" }],
    });
    const replanned = newBotRequest(correction!, new Map(), new Map([[envB, context]]));
    expect(replanned?.hosts.map((host) => host.environmentId)).toEqual([envB]);
  });

  it("removes exactly the chosen installations by their revisions", () => {
    expect(
      botRemovalRequest("scout", [
        { environmentId: envA, botId: "scout", revision: 3 },
        { environmentId: envB, botId: "scout-b", revision: 7 },
      ]).hosts,
    ).toEqual([
      { kind: "remove", environmentId: envA, botId: "scout", expectedRevision: 3 },
      { kind: "remove", environmentId: envB, botId: "scout-b", expectedRevision: 7 },
    ]);
  });

  it("keeps the older trigger save path when an edited trigger has no revision", () => {
    const edited = trigger("edited", { persisted: true });
    const schedule = { type: "interval", everyMs: 1_800_000 } as const;

    expect(
      guardedTriggerChanges({
        triggers: [{ trigger: edited, title: "Edited", schedule }],
        removed: [],
        revisions: {},
      }),
    ).toBeNull();
    expect(
      guardedTriggerChanges({
        triggers: [],
        removed: [{ id: ScheduledTaskId.make("gone") }],
        revisions: {},
      }),
    ).toBeNull();
  });

  it("applies one host's answers without resending what saved", async () => {
    const schedule = { type: "interval", everyMs: 1_800_000 } as const;
    const kept = trigger("kept", { persisted: true, dirty: true, name: "Kept" });
    const raced = trigger("raced", { persisted: true, dirty: true, name: "Raced" });
    const refused = trigger("refused", { persisted: true, dirty: true, name: "Refused" });
    const created = trigger("created", { name: "Created" });
    const prepared = [kept, raced, refused, created].map((entry) => ({
      trigger: entry,
      title: entry.name,
      schedule,
    }));
    const guarded = guardedTriggerChanges({
      triggers: prepared,
      removed: [
        { id: ScheduledTaskId.make("gone") },
        { id: ScheduledTaskId.make("offline-delete") },
      ],
      revisions: { kept: 1, raced: 1, refused: 1, gone: 4, "offline-delete": 2 },
    });
    expect(guarded?.createIds).toEqual(["created"]);
    const ids = [...guarded!.createIds];
    const planned = planBotMutation(
      {
        planId: "plan-t",
        logicalBotId: "scout",
        hosts: [
          { kind: "triggers", environmentId: envA, botId: "scout", changes: guarded!.changes },
        ],
      },
      {
        newOperationId: (() => {
          let n = 0;
          return () => `op-${++n}`;
        })(),
        newTriggerId: () => ids.shift()!,
      },
    );
    if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
    const next = await runWith(startBotMutationProgress(planned.plan), ready(envA), (_, input) => {
      const step = input.step;
      if (step.type === "deleteTrigger" && step.triggerId === "offline-delete") return null;
      if (step.type === "upsertTrigger" && step.triggerId === "refused")
        return result(input, "conflict");
      return result(input, "applied", 9);
    });
    const host = planned.plan.hosts[0]!;
    const steps = botMutationView(next, ready(envA)).hosts[0]!.steps;
    const editorDraft = {
      // "raced" was edited again while its first save was in flight.
      botTriggers: [kept, { ...raced, assignment: "Newer words" }, refused, created],
      botTriggerRevisions: { kept: 1, raced: 1, refused: 1, gone: 4, "offline-delete": 2 },
      removedBotTriggerIds: [
        { id: ScheduledTaskId.make("gone"), title: "Gone" },
        { id: ScheduledTaskId.make("offline-delete"), title: "Offline" },
      ],
      botTriggerErrors: undefined as Readonly<Record<string, string>> | undefined,
      botPendingChange: null as BotPendingTriggerChange | null,
    };

    const applied = applyBotTriggerChangeResult(
      editorDraft,
      "plan-t",
      host,
      steps,
      guarded!.submissions,
    );

    const byId = new Map(applied.draft.botTriggers?.map((entry) => [entry.id, entry]));
    expect(applied.refused).toBe(1);
    expect(applied.unresolved).toBe(1);
    expect(byId.get(ScheduledTaskId.make("kept"))).toMatchObject({ dirty: false, persisted: true });
    expect(byId.get(ScheduledTaskId.make("created"))).toMatchObject({
      dirty: false,
      persisted: true,
    });
    expect(byId.get(ScheduledTaskId.make("raced"))).toMatchObject({
      dirty: true,
      persisted: true,
      assignment: "Newer words",
    });
    expect(byId.get(ScheduledTaskId.make("refused"))?.dirty).toBe(true);
    expect(applied.draft.botTriggerRevisions).toEqual({
      kept: 9,
      raced: 9,
      refused: 1,
      created: 9,
      "offline-delete": 2,
    });
    expect(Object.keys(applied.draft.botTriggerErrors ?? {})).toEqual(["refused"]);
    expect(applied.draft.removedBotTriggerIds?.map((entry) => entry.id)).toEqual([
      "offline-delete",
    ]);
    expect(applied.draft.botPendingChange).toMatchObject({
      planId: "plan-t",
      triggerIds: ["offline-delete"],
    });
  });
});
