import {
  botMutationDestination,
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
  botTriggerToggleDefinition,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { computeBotTriggerDraftPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationInput, BotMutationResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import {
  applyBotTriggerChangeResult,
  botTriggerPreviewCopy,
  botRemovalRequest,
  createdHosts,
  decodeBotChangesFile,
  encodeBotChangesFile,
  guardedTriggerChanges,
  applyNewBotProgress,
  botInstallationRunning,
  botTriggerDefinition,
  botTriggerDraftFromDefinition,
  botWriteAccess,
  emptyNewBotDraft,
  newBotDraftFromChange,
  newBotHostStatus,
  newBotIssues,
  newBotRequest,
  newBotStepKeys,
  newBotTriggerForHost,
  pendingNewBotHosts,
  refusedCreateHosts,
  restoreSupersededBotChanges,
  saveDraftOnce,
  setNewBotTriggerSecret,
  setNewBotTriggerSigned,
  splitNewBotTrigger,
  supersedeBotChanges,
  type BotChange,
  type BotPendingTriggerChange,
  type DraftSaveHolds,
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

const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "fallback" };

const newDraft = (): NewBotDraft => ({
  ...emptyNewBotDraft("draft-1", "scout"),
  name: "Scout",
  instructions: "Watch the queue",
  enabled: true,
  hosts: [envA, envB, envC].map((environmentId, index) => ({
    environmentId,
    projectId: ProjectId.make(`project-${"abc"[index]}`),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: `model-${index}` },
    ...(index === 1 ? { fallbackModelSelection: fallback } : {}),
    runtimeMode: index === 1 ? "full-access" : "approval-required",
    cloudMode: "local",
  })),
  triggers: [trigger("hourly")],
});

const plan = (request: Omit<BotMutationRequest, "planId">, planId = "plan-1") => {
  let operation = 0;
  let triggerId = 0;
  const planned = planBotMutation(
    { ...request, planId },
    {
      newOperationId: () => `${planId}-op-${++operation}`,
      newTriggerId: () => ScheduledTaskId.make(`${planId}-new-${++triggerId}`),
    },
  );
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  return planned.plan;
};

const result = (
  input: BotMutationInput,
  outcome: "applied" | "rejected" | "conflict",
  triggerRevision = 2,
  botRevision = 1,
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
      botRevision,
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
        )!.request,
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
      request?.request.hosts.map((host) =>
        host.kind === "create"
          ? {
              environmentId: host.environmentId,
              projectId: host.bot.projectId,
              runtimeMode: host.bot.runtimeMode,
              model: host.bot.modelSelection.model,
              fallback: host.bot.fallbackModelSelection?.model,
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
        fallback: "fallback",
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

const contexts = (...ids: EnvironmentId[]) => new Map(ids.map((id) => [id, context] as const));
const titlesOf = (draft: NewBotDraft) =>
  new Map(draft.triggers.map((entry) => [entry.id, entry.name || `Title ${entry.id}`]));
const NOW = Date.parse("2026-12-20T09:00:00Z");
let minted = 0;
const restoreOptions = () => ({ key: "restored", nowMs: NOW, newId: () => `minted-${++minted}` });

/** Plans a New Bot request the way the app does, keeping its trigger keys with the change. */
function submitted(draft: NewBotDraft, planId: string, ids: readonly EnvironmentId[]) {
  const built = newBotRequest(draft, titlesOf(draft), contexts(...ids));
  if (built === null) throw new Error("request");
  const planned = plan(built.request, planId);
  const triggerKeys = newBotStepKeys(planned, built.origins);
  if (triggerKeys === null) throw new Error("keys");
  return { built, progress: startBotMutationProgress(planned), triggerKeys };
}

const asChange = (
  progress: BotMutationProgress,
  triggerKeys: Readonly<Record<string, string>>,
): BotChange => ({
  planId: progress.plan.planId,
  label: "Scout",
  createdAt: 1,
  progress,
  triggerKeys,
});

/** Survives the cache file, as after an app restart. */
const restarted = (change: BotChange) => decodeBotChangesFile(encodeBotChangesFile([change]))[0]!;

const stepsOf = (
  source: BotMutationProgress | BotMutationProgress["plan"],
  environmentId: EnvironmentId,
) =>
  ("plan" in source ? source.plan : source).hosts.find(
    (host) => host.environmentId === environmentId,
  )?.steps ?? [];

describe("Nitro New Bot corrections", () => {
  const draft = (): NewBotDraft => ({
    ...newDraft(),
    triggers: [
      trigger("hourly", { name: "Hourly" }),
      trigger("nightly", { name: "Nightly", mode: "fixed", timeOfDay: "02:00" }),
    ],
  });

  /** A saves everything; B refuses the Bot; C creates the Bot (revision 7) but refuses Nightly. */
  async function abc(planId = "plan-1") {
    const first = submitted(draft(), planId, [envA, envB, envC]);
    const progress = await runWith(
      first.progress,
      ready(envA, envB, envC),
      (environmentId, input) => {
        if (environmentId === envB) return result(input, "rejected");
        if (
          environmentId === envC &&
          input.step.type === "upsertTrigger" &&
          input.step.trigger.title === "Nightly"
        )
          return result(input, "rejected");
        return result(input, "applied", 2, environmentId === envC ? 7 : 3);
      },
    );
    return { ...first, change: asChange(progress, first.triggerKeys) };
  }

  const expectCorrection = (corrected: NewBotDraft, original: BotMutationProgress) => {
    expect(pendingNewBotHosts(corrected).map((host) => host.environmentId)).toEqual([envB, envC]);
    const request = newBotRequest(corrected, titlesOf(corrected), contexts(envB, envC))!.request;
    const [hostB, hostC] = request.hosts;
    expect(request.hosts.map((host) => [host.kind, host.environmentId])).toEqual([
      ["create", envB],
      ["triggers", envC],
    ]);
    // B gets exactly the triggers it would have made, never A's or C's ids.
    const originalB = stepsOf(original, envB).flatMap(({ step }) =>
      step.type === "upsertTrigger" ? [step.trigger] : [],
    );
    expect(hostB?.kind === "create" ? hostB.triggers.map((entry) => entry.trigger) : []).toEqual(
      originalB,
    );
    expect(hostC).toMatchObject({ kind: "triggers", botId: "scout", expectedBotRevision: 7 });
    expect(hostC?.kind === "triggers" ? hostC.changes.map((change) => change.type) : []).toEqual([
      "create",
    ]);
    expect(
      hostC?.kind === "triggers" && hostC.changes[0]?.type === "create"
        ? hostC.changes[0].trigger.title
        : null,
    ).toBe("Nightly");
    const replanned = plan(request, "plan-2");
    expect(
      stepsOf(replanned, envC).map(({ step }) =>
        step.type === "upsertTrigger" ? step.expectedBotRevision : null,
      ),
    ).toEqual([7]);
  };

  it("corrects A saved, B refused and C's refused trigger without recreating A or C", async () => {
    const { change } = await abc();

    expect(createdHosts(change.progress)).toEqual([envA, envC]);
    expect(refusedCreateHosts(change.progress)).toEqual([envB]);
    expectCorrection(applyNewBotProgress(draft(), change), change.progress);
    // Applying the same answers again changes nothing.
    const once = applyNewBotProgress(draft(), change);
    expect(applyNewBotProgress(once, change)).toEqual(once);
  });

  it("rebuilds the same correction from the saved change after a restart", async () => {
    const { change } = await abc();
    const restored = newBotDraftFromChange(restarted(change), restoreOptions());

    expect(restored).toMatchObject({
      logicalBotId: "scout",
      name: "Scout",
      instructions: "Watch the queue",
      created: [
        { environmentId: envA, botRevision: 3 },
        { environmentId: envC, botRevision: 7 },
      ],
    });
    expect(restored!.hosts.find((host) => host.environmentId === envB)).toMatchObject({
      projectId: "project-b",
      runtimeMode: "full-access",
      fallbackModelSelection: fallback,
    });
    expectCorrection(restored!, change.progress);
  });

  it("keeps the trigger and revision through a second refusal and restart", async () => {
    const { change } = await abc();
    const corrected = newBotDraftFromChange(restarted(change), restoreOptions())!;
    const second = submitted(corrected, "plan-2", [envB, envC]);
    // Everything refused again; nothing in the corrected plan may be lost.
    const refusedAgain = await runWith(second.progress, ready(envB, envC), (_, input) =>
      result(input, "rejected"),
    );
    const again = newBotDraftFromChange(
      restarted(asChange(refusedAgain, second.triggerKeys)),
      restoreOptions(),
    )!;

    expect(again.created).toEqual([{ environmentId: envC, botRevision: 7 }]);
    expectCorrection(again, change.progress);
  });

  it("uses the conflict revision when a Bot changes before its first trigger lands", async () => {
    const first = submitted(draft(), "first", [envA, envB, envC]);
    const progress = await runWith(
      first.progress,
      ready(envA, envB, envC),
      (environmentId, input) =>
        environmentId === envC && input.step.type === "upsertTrigger"
          ? {
              ...(result(input, "conflict") as Extract<BotMutationResult, { status: "conflict" }>),
              target: "bot",
              expectedRevision: 7,
              currentRevision: 9,
            }
          : result(input, "applied", 2, 7),
    );
    const change = asChange(progress, first.triggerKeys);
    for (const corrected of [
      applyNewBotProgress(draft(), change),
      newBotDraftFromChange(restarted(change), restoreOptions())!,
    ]) {
      expect(corrected.created).toContainEqual({ environmentId: envC, botRevision: 9 });
    }
  });

  it("pins later corrections to a changed Bot's reported revision, live and after a restart", async () => {
    const { change } = await abc();
    const live = applyNewBotProgress(draft(), change);
    const second = submitted(live, "plan-2", [envB, envC]);
    const conflicted = await runWith(second.progress, ready(envB, envC), (environmentId, input) =>
      environmentId === envC
        ? {
            ...(result(input, "conflict") as Extract<BotMutationResult, { status: "conflict" }>),
            target: "bot",
            expectedRevision: 7,
            currentRevision: 9,
          }
        : result(input, "applied"),
    );
    const secondChange = asChange(conflicted, second.triggerKeys);
    const pinnedOnC = (progress: BotMutationProgress) =>
      stepsOf(progress, envC).map(({ operationId, step }) => ({
        operationId,
        ...(step.type === "upsertTrigger"
          ? { triggerId: step.triggerId, expectedBotRevision: step.expectedBotRevision }
          : {}),
      }));

    const third = submitted(applyNewBotProgress(live, secondChange), "plan-3", [envB, envC]);
    expect(third.progress.plan.hosts.map((host) => host.environmentId)).toEqual([envC]);
    expect(pinnedOnC(third.progress)).toMatchObject([{ expectedBotRevision: 9 }]);
    const fromConflict = newBotDraftFromChange(restarted(secondChange), restoreOptions())!;
    expect(fromConflict.created).toContainEqual({ environmentId: envC, botRevision: 9 });
    const refusedAgain = await runWith(third.progress, ready(envC), (_, input) =>
      result(input, "rejected"),
    );
    const fourth = submitted(
      newBotDraftFromChange(
        restarted(asChange(refusedAgain, third.triggerKeys)),
        restoreOptions(),
      )!,
      "plan-4",
      [envB, envC],
    );
    expect(pinnedOnC(fourth.progress)).toMatchObject([{ expectedBotRevision: 9 }]);

    const steps = [second.progress, third.progress, fourth.progress].flatMap(pinnedOnC);
    expect(new Set(steps.map((step) => step.operationId)).size).toBe(3);
    expect(new Set(steps.map((step) => step.triggerId)).size).toBe(3);
  });

  it("replaces the corrected plan in its first write, so a restart before any reply leaves one", async () => {
    const { change: first } = await abc();
    // Same Bot, but not the plan this correction came from.
    const { change: unrelated } = await abc("plan-u");
    const corrected = newBotDraftFromChange(restarted(first), restoreOptions())!;
    const planned = submitted(corrected, "plan-2", [envB, envC]);
    const second = asChange(planned.progress, planned.triggerKeys);
    const open = new Map([first, unrelated].map((change) => [change.planId, change]));
    const replaced = supersedeBotChanges({
      current: open,
      change: second,
      superseded: [first],
      running: new Set(),
      destinations: ready(envA, envB, envC),
    })!;
    // The cache file as the app writes it: first the replacement, then each checkpoint over it.
    let file = encodeBotChangesFile(replaced.values());
    let atFirstSend: string | undefined;
    const unanswered: BotMutationInput[] = [];
    await runBotMutationPlan(second.progress, {
      destinations: ready(envB, envC),
      persist: async (progress) => {
        file = encodeBotChangesFile(
          new Map(replaced).set(second.planId, { ...second, progress }).values(),
        );
      },
      send: async (_, input) => {
        atFirstSend ??= file;
        unanswered.push(input);
        throw new Error("connection dropped");
      },
    });

    const recovered = decodeBotChangesFile(atFirstSend);
    expect(open.size).toBe(2);
    expect(recovered.map((change) => change.planId)).toEqual(["plan-u", "plan-2"]);
    const restored = recovered.find((change) => change.planId === "plan-2")!;
    // Unanswered, so there is nothing to correct until a retry settles it.
    expect(newBotDraftFromChange(restored, restoreOptions())).toBeNull();
    expect(unanswered.map((input) => input.step.type)).toEqual(["createBot", "upsertTrigger"]);

    const retried: { environmentId: EnvironmentId; input: BotMutationInput }[] = [];
    const done = await runWith(restored.progress, ready(envB, envC), (environmentId, input) => {
      retried.push({ environmentId, input });
      return result(input, "applied", 2, environmentId === envC ? 7 : 4);
    });

    expect(botMutationView(done, ready(envB, envC)).complete).toBe(true);
    // The same operations, bot and trigger IDs go again, and C's Bot is never created twice.
    expect(
      unanswered.map(
        (input) => retried.find((entry) => entry.input.operationId === input.operationId)?.input,
      ),
    ).toEqual(unanswered);
    expect(retried.filter((entry) => entry.environmentId === envC)).toMatchObject([
      { input: { step: { type: "upsertTrigger", botId: "scout", expectedBotRevision: 7 } } },
    ]);
  });

  it("keeps the corrected plan when it moved on since review or the first write fails", async () => {
    const { change: first } = await abc();
    const planned = submitted(newBotDraftFromChange(first, restoreOptions())!, "plan-2", [
      envB,
      envC,
    ]);
    const second = asChange(planned.progress, planned.triggerKeys);
    const open = new Map([[first.planId, first]]);
    const supersede = (overrides: Partial<Parameters<typeof supersedeBotChanges>[0]>) =>
      supersedeBotChanges({
        current: open,
        change: second,
        superseded: [first],
        running: new Set(),
        destinations: ready(envA, envB, envC),
        ...overrides,
      });
    const lone = submitted({ ...draft(), hosts: draft().hosts.slice(0, 1) }, "plan-w", [envA]);
    const waiting = asChange(
      await runWith(lone.progress, ready(envA), (_, input) =>
        input.step.type === "createBot" ? result(input, "applied") : null,
      ),
      lone.triggerKeys,
    );

    expect(supersede({ superseded: [restarted(first)] })).toBeNull();
    expect(supersede({ current: new Map() })).toBeNull();
    expect(supersede({ running: new Set([first.planId]) })).toBeNull();
    expect(
      supersede({ current: new Map([[waiting.planId, waiting]]), superseded: [waiting] }),
    ).toBeNull();
    const otherBot = submitted({ ...draft(), logicalBotId: "other" }, "plan-o", [envA, envB, envC]);
    expect(supersede({ change: asChange(otherBot.progress, otherBot.triggerKeys) })).toBeNull();

    // A failed first write sends nothing and puts back exactly what was there.
    const restored = restoreSupersededBotChanges(supersede({})!, second.planId, [first]);
    expect([...restored]).toEqual([[first.planId, first]]);
    expect(restored.get(first.planId)).toBe(first);
  });

  it("holds a draft's Create until its plan is linked, so a reopened Review cannot plan again", async () => {
    const { change: first } = await abc();
    const corrected = newBotDraftFromChange(first, restoreOptions())!;
    const held = new Set<string>();
    const holds: DraftSaveHolds = {
      claim: (key) => !held.has(key) && held.add(key) !== undefined,
      release: (key) => void held.delete(key),
    };
    let open: ReadonlyMap<string, BotChange> = new Map([[first.planId, first]]);
    const links = new Map([[first.planId, "draft"]]);
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    // Review's Create: read the draft's open plans, retire them in the first write, then send.
    const create = (planId: string) =>
      saveDraftOnce(
        holds,
        "draft",
        async () => {
          const earlier = [...links].flatMap(([id]) => open.get(id) ?? []);
          const planned = submitted(corrected, planId, [envB, envC]);
          open = supersedeBotChanges({
            current: open,
            change: asChange(planned.progress, planned.triggerKeys),
            superseded: earlier,
            running: new Set(),
            destinations: ready(envA, envB, envC),
          })!;
          await answered;
          return planId;
        },
        (linked) => {
          expect(held.has("draft")).toBe(true);
          links.set(linked, "draft");
        },
      );

    const sending = create("plan-2");
    // plan-1 is retired and plan-2 not yet linked: exactly when a second Create used to plan anew.
    expect([...open.keys()]).toEqual(["plan-2"]);
    await expect(create("plan-3")).resolves.toBeNull();
    expect([...open.keys()]).toEqual(["plan-2"]);
    // Only this draft is held.
    await expect(
      saveDraftOnce(
        holds,
        "other",
        async () => "other",
        () => {},
      ),
    ).resolves.toBe("other");

    answer();
    await expect(sending).resolves.toBe("plan-2");
    expect(held.size).toBe(0);
    expect(links.get("plan-2")).toBe("draft");

    await expect(
      saveDraftOnce(
        holds,
        "draft",
        () => Promise.reject(new Error("lost")),
        () => {
          throw new Error("applied");
        },
      ),
    ).rejects.toThrow("lost");
    expect(held.size).toBe(0);
  });

  it("does not rebuild a change that is still sending or is not a New Bot", async () => {
    const first = submitted({ ...draft(), hosts: draft().hosts.slice(0, 1) }, "plan-1", [envA]);
    const waiting = await runWith(first.progress, ready(envA), (_, input) =>
      input.step.type === "createBot" ? result(input, "applied") : null,
    );
    expect(
      newBotDraftFromChange(asChange(waiting, first.triggerKeys), restoreOptions()),
    ).toBeNull();
    const removal = startBotMutationProgress(
      plan(botRemovalRequest("scout", [{ environmentId: envA, botId: "scout", revision: 2 }])),
    );
    expect(newBotDraftFromChange(asChange(removal, {}), restoreOptions())).toBeNull();
  });

  it("keeps saved cloud-any mirror IDs when only some destinations are corrected", async () => {
    const cloud: NewBotDraft = {
      ...draft(),
      hosts: draft().hosts.map((host) => ({ ...host, cloudMode: "any" })),
      triggers: [trigger("hourly", { name: "Hourly" })],
    };
    const first = submitted(cloud, "plan-1", [envA, envB, envC]);
    const mirrorId = stepsOf(first.progress, envA).flatMap(({ step }) =>
      step.type === "upsertTrigger" ? [step.triggerId] : [],
    )[0];
    const progress = await runWith(
      first.progress,
      ready(envA, envB, envC),
      (environmentId, input) =>
        environmentId === envA ? result(input, "applied") : result(input, "rejected"),
    );
    const change = asChange(progress, first.triggerKeys);

    for (const corrected of [
      applyNewBotProgress(cloud, change),
      newBotDraftFromChange(restarted(change), restoreOptions())!,
    ]) {
      const built = newBotRequest(corrected, titlesOf(corrected), contexts(envB, envC))!;
      expect(built.request.savedMirrorIds?.get("hourly")).toBe(mirrorId);
      // Planned last, after any other trigger, and still the saved mirror.
      const replanned = plan(built.request, "plan-2");
      for (const environmentId of [envB, envC])
        expect(
          stepsOf(replanned, environmentId).flatMap(({ step }) =>
            step.type === "upsertTrigger" ? [step.triggerId] : [],
          ),
        ).toEqual([mirrorId]);
    }
  });

  it("takes a signing secret per destination and never stores or copies one", async () => {
    const webhook = trigger("hook", { name: "Hook", mode: "webhook" });
    let signed = setNewBotTriggerSigned({ ...newDraft(), triggers: [webhook] }, "hook", true);
    signed = setNewBotTriggerSecret(signed, "hook", envA, " secret-a ");
    signed = setNewBotTriggerSecret(signed, "hook", envB, "secret-b");

    expect(
      newBotIssues(signed, contexts(envA, envB, envC), { nowMs: NOW, resolve: mSource }),
    ).toEqual([{ kind: "secret", environmentId: envC, triggerId: "hook" }]);
    signed = setNewBotTriggerSecret(signed, "hook", envC, "secret-c");
    const first = submitted(signed, "plan-1", [envA, envB, envC]);
    const planned = planBotMutation(
      { ...first.built.request, planId: "plan-s" },
      {
        newOperationId: (() => {
          let n = 0;
          return () => `s-${++n}`;
        })(),
        newTriggerId: () => ScheduledTaskId.make(`s-${++minted}`),
      },
    );
    if (!planned.ok) throw new Error("plan");
    expect([...planned.credentials.values()]).toEqual([
      { secret: "secret-a" },
      { secret: "secret-b" },
      { secret: "secret-c" },
    ]);
    const file = encodeBotChangesFile([asChange(first.progress, first.triggerKeys)]);
    expect(file).not.toMatch(/secret-[abc]/);

    // Planned secrets live only in memory: after a restart the signed step waits for its own
    // destination's secret again instead of being sent unsigned.
    const created = await runWith(first.progress, ready(envA), (_, input) =>
      input.step.type === "createBot" ? result(input, "applied") : null,
    );
    const view = botMutationView(
      restarted(asChange(created, first.triggerKeys)).progress,
      ready(envA),
    );
    expect(view.hosts[0]?.steps[1]?.state).toEqual({ kind: "pending", hold: "needs_credential" });
    const header = newBotTriggerForHost(signed, webhook, envA);
    expect(header).toMatchObject({ signatureEnabled: true, signatureSecret: "secret-a" });
  });

  it("asks cloud-any destinations of one signed trigger for matching secrets", () => {
    const webhook = trigger("hook", { name: "Hook", mode: "webhook" });
    let draft = setNewBotTriggerSigned(
      {
        ...newDraft(),
        hosts: newDraft()
          .hosts.slice(0, 2)
          .map((host) => ({ ...host, cloudMode: "any" })),
        triggers: [webhook],
      },
      "hook",
      true,
    );
    draft = setNewBotTriggerSecret(draft, "hook", envA, "one");
    draft = setNewBotTriggerSecret(draft, "hook", envB, "two");
    expect(newBotIssues(draft, contexts(envA, envB), { nowMs: NOW, resolve: mSource })).toEqual([
      { kind: "secret_mismatch", triggerId: "hook" },
    ]);
  });

  it("rebuilds trigger drafts that save exactly the recorded definition", () => {
    const definitions = [
      { type: "interval", everyMs: 90_000 },
      { type: "interval", everyMs: 7_200_000 },
      { type: "fixed_time", timeOfDay: "07:30", weekdays: [1, 3] },
      { type: "fixed_time", timeOfDay: "07:30" },
      { type: "once", runAt: "2030-03-04T05:06:00.000Z" },
      {
        type: "event",
        event: "git.remote_ref.updated",
        ref: "refs/heads/main",
        cooldownSeconds: 60,
        delaySeconds: 90,
      },
      { type: "event", event: "host.disk.low" },
      {
        type: "webhook",
        signature: { header: "x-signature", encoding: "base64", prefix: "" },
        maxDeliveryAgeMinutes: 15,
        dedupe: { replayKey: "{{headers.x-id}}" },
        filters: [{ path: "body.ref", op: "equals", value: "refs/heads/main" }],
      },
      { type: "webhook" },
    ] as const;
    for (const [index, schedule] of definitions.entries()) {
      const id = ScheduledTaskId.make(`t-${index}`);
      const definition = {
        title: `T ${index}`,
        prompt: "Do it",
        enabled: index % 2 === 0,
        schedule,
      };
      const restored = botTriggerDraftFromDefinition(definition, id, NOW);
      const host = {
        ...newDraft(),
        triggers: [restored.trigger],
        signed: restored.signed ? { [id]: true } : {},
        secrets: restored.signed ? { [id]: { [envA]: "s3cret" } } : {},
      };
      const expected =
        schedule.type === "webhook" && "signature" in schedule
          ? {
              ...definition,
              schedule: { ...schedule, signature: { ...schedule.signature, secret: "s3cret" } },
            }
          : definition;
      expect(
        botTriggerDefinition(newBotTriggerForHost(host, restored.trigger, envA), definition.title),
      ).toEqual(expected);
    }
  });

  it("splits a partly saved local trigger and never a cloud-any one", async () => {
    const { change } = await abc();
    const corrected = applyNewBotProgress(draft(), change);
    const split = splitNewBotTrigger(corrected, "nightly", ScheduledTaskId.make("nightly-2"))!;

    expect(split.targets).toMatchObject({ nightly: [envA], "nightly-2": [envB, envC] });
    expect(pendingNewBotHosts(split).map((host) => host.environmentId)).toEqual([envB, envC]);
    expect(splitNewBotTrigger(corrected, "missing", ScheduledTaskId.make("x"))).toBeNull();
    const cloudAny = {
      ...corrected,
      hosts: corrected.hosts.map((host) => ({ ...host, cloudMode: "any" as const })),
    };
    expect(splitNewBotTrigger(cloudAny, "nightly", ScheduledTaskId.make("x"))).toBeNull();
  });
});

describe("Nitro Bot write gates", () => {
  const catalog = (mutationVersion?: number): ScheduledTaskListResult => ({
    tasks: [],
    botFeatures: {
      skills: true,
      cloud: false,
      ...(mutationVersion === undefined ? {} : { mutationVersion }),
    },
  });
  const access = (input: {
    connected: boolean;
    canMutate: boolean;
    catalog?: ScheduledTaskListResult;
  }) =>
    botWriteAccess(
      botMutationDestination({ environmentId: envA, ...input, catalog: input.catalog }),
    );

  it("keeps the older commands only for a host whose catalog proves it is old", () => {
    expect(botWriteAccess(undefined)).toBe("unknown");
    expect(access({ connected: true, canMutate: true })).toBe("unknown");
    expect(access({ connected: false, canMutate: true, catalog: catalog() })).toBe("unknown");
    expect(access({ connected: true, canMutate: true, catalog: catalog() })).toBe("legacy");
    expect(access({ connected: true, canMutate: false, catalog: catalog() })).toBe("denied");
    expect(access({ connected: true, canMutate: false, catalog: catalog(1) })).toBe("denied");
    expect(access({ connected: true, canMutate: true, catalog: catalog(1) })).toBe("guarded");
  });

  it("offers only ready destinations for a new Bot", () => {
    const base = { connected: true, outdated: false, configLoaded: true, canMutate: true };
    expect(newBotHostStatus({ ...base, catalog: catalog(1) })).toBe("ready");
    expect(newBotHostStatus({ ...base, catalog: null })).toBe("loading");
    expect(newBotHostStatus({ ...base, configLoaded: false, catalog: catalog(1) })).toBe("loading");
    expect(newBotHostStatus({ ...base, catalog: catalog() })).toBe("unsupported");
    expect(newBotHostStatus({ ...base, canMutate: false, catalog: catalog(1) })).toBe("denied");
    expect(newBotHostStatus({ ...base, connected: false, catalog: catalog(1) })).toBe("offline");
  });

  it("holds removal while a run is live or queued", () => {
    expect(botInstallationRunning({ active: 0, queued: 0 }, [])).toBe(false);
    expect(botInstallationRunning({ active: 1, queued: 0 }, [])).toBe(true);
    expect(botInstallationRunning({ active: 0, queued: 2 }, [])).toBe(true);
    expect(botInstallationRunning(undefined, [{ lastRunStatus: "running" }])).toBe(true);
  });

  it("pauses and resumes through the stored trigger, keeping its signature", () => {
    const task = (schedule: ScheduledTask["schedule"], extra?: Partial<ScheduledTask>) =>
      ({
        id: ScheduledTaskId.make("t"),
        botId: "scout",
        title: "Nightly",
        prompt: "Check",
        enabled: true,
        schedule,
        projectId: ProjectId.make("project-a"),
        threadId: null,
        workspaceStrategy: { type: "root" },
        sendMode: "queue",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "m" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        createdAt: "2026-10-22T00:00:00.000Z",
        updatedAt: "2026-10-22T00:00:00.000Z",
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
        revision: 4,
        ...extra,
      }) satisfies ScheduledTask;

    expect(botTriggerToggleDefinition(task({ type: "interval", everyMs: 3_600_000 }))).toEqual({
      title: "Nightly",
      prompt: "Check",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
    expect(
      botTriggerToggleDefinition(
        task(
          {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
          },
          { webhook: { path: "/hooks/t", url: null, hasSecret: true } },
        ),
      )?.schedule,
    ).toEqual({ type: "webhook" });
    // An explicit list of weekdays is preserved, even when all seven are selected.
    expect(
      botTriggerToggleDefinition(
        task({ type: "fixed_time", timeOfDay: "07:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }),
      )?.schedule,
    ).toEqual({ type: "fixed_time", timeOfDay: "07:00", weekdays: [0, 1, 2, 3, 4, 5, 6] });
  });
});

describe("Nitro trigger preview copy", () => {
  const copyFor = (
    draft: BotTriggerDraft,
    bot: { readonly enabled: boolean; readonly cloudMode?: "pinned" | "any" },
  ) =>
    botTriggerPreviewCopy(
      computeBotTriggerDraftPreview(draft, { nowMs: NOW, bot, hostTimeZone: "UTC" }),
      { mode: draft.mode, nowMs: NOW, locale: "en-US", hostTimeZone: "UTC", resolve: mSource },
    );
  const event = trigger("disk", { mode: "event", eventName: "host.disk.low" });
  const webhook = trigger("hook", { mode: "webhook" });
  const ownTimer = "This environment’s own timer, while its server is running.";
  const watches = "This environment watches for the event itself, while its server is running.";

  it("describes event triggers as watched on this environment, paused or cloud", () => {
    expect(copyFor(event, { enabled: false })).toMatchObject({
      state: "Bot paused · no automatic runs",
      dispatch: watches,
    });
    expect(copyFor(event, { enabled: false, cloudMode: "any" }).dispatch).toBe(watches);
    expect(copyFor(event, { enabled: true, cloudMode: "pinned" }).dispatch).toBe(watches);
  });

  it("describes webhook delivery by run mode, paused or not", () => {
    expect(copyFor(webhook, { enabled: false }).dispatch).toBe(
      "Requests go to this environment’s own webhook address, while its server is running.",
    );
    expect(copyFor(webhook, { enabled: false, cloudMode: "any" }).dispatch).toBe(
      "Cloud passes each request to one eligible environment; which one is not known ahead.",
    );
    expect(copyFor(webhook, { enabled: true, cloudMode: "pinned" }).dispatch).toBe(
      "Cloud passes each request only to this environment.",
    );
  });

  it("keeps timed wording for timed triggers", () => {
    expect(copyFor(trigger("hourly"), { enabled: false }).dispatch).toBe(ownTimer);
    expect(copyFor(trigger("hourly"), { enabled: true, cloudMode: "any" }).dispatch).toBe(
      "Cloud picks one eligible environment; which one is not known ahead.",
    );
  });
});
