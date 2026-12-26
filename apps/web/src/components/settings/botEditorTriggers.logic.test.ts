import {
  botMutationView,
  runBotMutationPlan,
  startBotMutationProgress,
  type BotMutationDestination,
  type BotMutationProgress,
} from "@t3tools/client-runtime/bot-mutations";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_MUTATION_VERSION,
  type BotMutationInput,
  type BotMutationResult,
  type BotTriggerDefinition,
} from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import {
  catalogBotRevision,
  editorTriggerOutcomes,
  openedTriggerRevisions,
  planEditorTriggers,
  planTriggerRowAction,
  settleEditorTriggers,
  triggerRowWritePath,
  triggerWritePath,
} from "./botEditorTriggers.logic";

const env = EnvironmentId.make("laptop");
const AT = "2026-12-20T12:00:00.000Z";
const bot = { id: "ops-bot" };
const destination: BotMutationDestination = {
  environmentId: env,
  connected: true,
  canMutate: true,
  mutationVersion: BOT_MUTATION_VERSION,
};
const hourly: BotTriggerDefinition = {
  title: "Hourly check",
  prompt: "",
  enabled: false,
  schedule: { type: "interval", everyMs: 3_600_000 },
};
const id = (value: string) => ScheduledTaskId.make(value);

const opIds = () => {
  let next = 0;
  return () => `op-${++next}`;
};

const catalog = (mutationVersion?: number): ScheduledTaskListResult => ({
  tasks: [],
  botIdentities: [{ botId: bot.id, logicalBotId: bot.id, revision: 7 }],
  botFeatures: {
    skills: true,
    cloud: true,
    ...(mutationVersion === undefined ? {} : { mutationVersion }),
  },
});

/** A host that answers each step from a script, recording every input it saw. */
function scriptedHost(answer: (input: BotMutationInput) => BotMutationResult | "drop") {
  const seen: BotMutationInput[] = [];
  return {
    seen,
    send: async (_environmentId: EnvironmentId, input: BotMutationInput) => {
      seen.push(input);
      const result = answer(input);
      if (result === "drop") throw new Error("connection lost");
      return result;
    },
  };
}

const base = (input: BotMutationInput) => {
  const { step } = input;
  return {
    version: BOT_MUTATION_VERSION,
    operationId: input.operationId,
    step: step.type,
    botId: step.type === "createBot" ? step.bot.id : step.botId,
    ...(step.type === "upsertTrigger" || step.type === "deleteTrigger"
      ? { triggerId: step.triggerId }
      : {}),
  };
};
const applied = (input: BotMutationInput, triggerRevision?: number): BotMutationResult => ({
  status: "applied",
  ...base(input),
  botRevision: 7,
  ...(triggerRevision === undefined ? {} : { triggerRevision }),
  appliedAt: AT,
  replayed: false,
});
const conflict = (input: BotMutationInput, target: "bot" | "trigger"): BotMutationResult => ({
  status: "conflict",
  ...base(input),
  target,
  expectedRevision: 3,
  currentRevision: 4,
});
const triggerOf = (input: BotMutationInput) =>
  input.step.type === "upsertTrigger" || input.step.type === "deleteTrigger"
    ? input.step.triggerId
    : undefined;

async function run(progress: BotMutationProgress, send: ReturnType<typeof scriptedHost>["send"]) {
  let stored = progress;
  const result = await runBotMutationPlan(progress, {
    send,
    destinations: [destination],
    persist: async (next) => {
      stored = next;
    },
  });
  expect(result.saved).toBe(true);
  expect(result.progress).toStrictEqual(stored);
  return result.progress;
}

describe("triggerWritePath", () => {
  it("keeps the unchecked path for older hosts only", () => {
    expect(triggerWritePath({ catalog: null, canMutate: true })).toBe("waiting");
    expect(triggerWritePath({ catalog: catalog(), canMutate: true })).toBe("legacy");
    expect(triggerWritePath({ catalog: catalog(1), canMutate: true })).toBe("guarded");
    // A current host without the grant never falls back to an unchecked overwrite.
    expect(triggerWritePath({ catalog: catalog(1), canMutate: false })).toBe("denied");
  });

  it("reads the Bot and trigger revisions an editor opens with", () => {
    expect(catalogBotRevision(catalog(1), bot.id)).toBe(7);
    expect(catalogBotRevision(catalog(1), "other")).toBeUndefined();
    expect([
      ...openedTriggerRevisions([{ id: id("a"), revision: 3 }, { id: id("legacy") }]),
    ]).toEqual([[id("a"), 3]]);
  });
});

describe("planEditorTriggers", () => {
  it("settles an already deleted trigger without treating a missing parent as success", async () => {
    const planned = planEditorTriggers({
      planId: "remove-gone",
      environmentId: env,
      bot,
      expectedBotRevision: 7,
      revisions: new Map([[id("gone"), 5]]),
      saves: [],
      removals: [{ triggerId: id("gone"), title: "Old check" }],
      newOperationId: opIds(),
    });
    if (planned.kind !== "planned") throw new Error("expected a plan");
    for (const target of ["trigger", "bot"] as const) {
      const host = scriptedHost((input) => ({
        ...base(input),
        status: "rejected",
        target,
        reason: "not_found",
        message: "Gone",
      }));
      const result = await run(startBotMutationProgress(planned.plan), host.send);
      expect(botMutationView(result, [destination]).complete).toBe(target === "trigger");
      expect(editorTriggerOutcomes(result, [destination])).toMatchObject([
        target === "trigger"
          ? { kind: "removed", triggerId: id("gone") }
          : { kind: "failed", failure: "bot_missing" },
      ]);
    }
  });

  it("plans only the changed triggers, pinned to the opened revisions and Bot", () => {
    const planned = planEditorTriggers({
      planId: "plan-1",
      environmentId: env,
      bot,
      expectedBotRevision: 7,
      revisions: new Map([
        [id("toggle-me"), 3],
        [id("remove-me"), 5],
        [id("untouched"), 9],
      ]),
      saves: [
        { triggerId: id("toggle-me"), title: "Hourly check", persisted: true, trigger: hourly },
        { triggerId: id("new-one"), title: "New", persisted: false, trigger: hourly },
      ],
      removals: [{ triggerId: id("remove-me"), title: "Old check" }],
      newOperationId: opIds(),
    });
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    expect(planned.plan.hosts).toHaveLength(1);
    expect(planned.plan.hosts[0]!.steps.map(({ step }) => step)).toEqual([
      {
        type: "upsertTrigger",
        botId: bot.id,
        triggerId: id("toggle-me"),
        expectedBotRevision: 7,
        expectedTriggerRevision: 3,
        trigger: hourly,
      },
      {
        type: "upsertTrigger",
        botId: bot.id,
        triggerId: id("new-one"),
        expectedBotRevision: 7,
        expectedTriggerRevision: null,
        trigger: hourly,
      },
      {
        type: "deleteTrigger",
        botId: bot.id,
        triggerId: id("remove-me"),
        expectedBotRevision: 7,
        expectedTriggerRevision: 5,
      },
    ]);
  });

  it("leaves the Bot unpinned after this editor saved it, and keeps cloud-any create ids", () => {
    const planned = planEditorTriggers({
      planId: "plan-1",
      environmentId: env,
      bot: { id: bot.id, cloudMode: "any" },
      expectedBotRevision: undefined,
      revisions: new Map(),
      saves: [
        { triggerId: id("first"), title: "A", persisted: false, trigger: hourly },
        { triggerId: id("second"), title: "B", persisted: false, trigger: hourly },
      ],
      removals: [],
      newOperationId: opIds(),
    });
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    const steps = planned.plan.hosts[0]!.steps.map(({ step }) => step);
    expect(steps.map((step) => ("triggerId" in step ? step.triggerId : null))).toEqual([
      id("first"),
      id("second"),
    ]);
    expect(steps.some((step) => "expectedBotRevision" in step)).toBe(false);
  });

  it("keeps a new signing secret out of the stored plan and untouched webhook fields omitted", () => {
    const planned = planEditorTriggers({
      planId: "plan-1",
      environmentId: env,
      bot,
      expectedBotRevision: 7,
      revisions: new Map([
        [id("signed"), 2],
        [id("untouched-signature"), 4],
      ]),
      saves: [
        {
          triggerId: id("signed"),
          title: "Deploys",
          persisted: true,
          trigger: {
            ...hourly,
            schedule: {
              type: "webhook",
              signature: {
                header: "X-Hub-Signature-256",
                encoding: "hex",
                prefix: "sha256=",
                secret: "new-secret",
              },
            },
          },
        },
        {
          triggerId: id("untouched-signature"),
          title: "Alerts",
          persisted: true,
          trigger: { ...hourly, title: "Alerts renamed", schedule: { type: "webhook" } },
        },
      ],
      removals: [],
      newOperationId: opIds(),
    });
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    const [signed, untouched] = planned.plan.hosts[0]!.steps;
    expect(JSON.stringify(planned.plan)).not.toContain("new-secret");
    expect(signed!.credential).toBe(true);
    expect(planned.credentials.get(signed!.operationId)).toEqual({ secret: "new-secret" });
    expect(untouched!.step).toMatchObject({
      trigger: { title: "Alerts renamed", schedule: { type: "webhook" } },
    });
    expect(
      untouched!.step.type === "upsertTrigger" &&
        untouched!.step.trigger.schedule.type === "webhook"
        ? Object.keys(untouched!.step.trigger.schedule)
        : null,
    ).toEqual(["type"]);
  });

  it("refuses an existing trigger with no known revision instead of guessing", () => {
    expect(
      planEditorTriggers({
        planId: "plan-1",
        environmentId: env,
        bot,
        expectedBotRevision: 7,
        revisions: new Map(),
        saves: [{ triggerId: id("old"), title: "Old", persisted: true, trigger: hourly }],
        removals: [],
        newOperationId: opIds(),
      }),
    ).toEqual({ kind: "stale", triggerId: id("old"), title: "Old" });
    expect(
      planEditorTriggers({
        planId: "plan-1",
        environmentId: env,
        bot,
        expectedBotRevision: 7,
        revisions: new Map(),
        saves: [],
        removals: [],
        newOperationId: opIds(),
      }),
    ).toEqual({ kind: "empty" });
  });
});

interface Draft {
  readonly id: ScheduledTaskId;
  readonly persisted: boolean;
  readonly dirty: boolean;
  readonly label: string;
}
const draft = (value: string, overrides: Partial<Draft> = {}): Draft => ({
  id: id(value),
  persisted: true,
  dirty: true,
  label: value,
  ...overrides,
});
const reconcile = (item: Draft): Draft => ({ ...item, persisted: true, dirty: false });

describe("editor trigger runs", () => {
  it("saves what applies, reports conflicts and missing targets, and resends only the unanswered step", async () => {
    const saved = draft("saved");
    const changed = draft("changed");
    const deleted = draft("deleted");
    const dropped = draft("dropped");
    const planned = planEditorTriggers({
      planId: "plan-1",
      environmentId: env,
      bot,
      expectedBotRevision: 7,
      revisions: new Map([
        [id("saved"), 1],
        [id("changed"), 3],
        [id("deleted"), 2],
        [id("dropped"), 6],
      ]),
      saves: [saved, changed, deleted, dropped].map((item) => ({
        triggerId: item.id,
        title: item.label,
        persisted: true,
        trigger: hourly,
      })),
      removals: [],
      newOperationId: opIds(),
    });
    if (planned.kind !== "planned") throw new Error("expected a plan");
    const sent = new Map(
      [saved, changed, deleted, dropped].map((item) => [
        item.id,
        { draft: item, title: item.label },
      ]),
    );

    const first = scriptedHost((input) => {
      switch (triggerOf(input)) {
        case id("saved"):
          return applied(input, 2);
        case id("changed"):
          return conflict(input, "trigger");
        case id("deleted"):
          return {
            status: "rejected",
            ...base(input),
            reason: "not_found",
            message: "Trigger not found",
            target: "trigger",
          };
        default:
          return "drop";
      }
    });
    const afterFirst = await run(startBotMutationProgress(planned.plan), first.send);
    const settled = settleEditorTriggers({
      triggers: [saved, changed, deleted, dropped],
      removed: [],
      revisions: new Map([
        [id("saved"), 1],
        [id("changed"), 3],
        [id("deleted"), 2],
        [id("dropped"), 6],
      ]),
      botRevision: 7,
      sent,
      outcomes: editorTriggerOutcomes(afterFirst, [destination]),
      reconcile,
    });
    expect(settled.triggers.map((item) => [item.label, item.dirty])).toEqual([
      ["saved", false],
      ["changed", true],
      ["deleted", true],
      ["dropped", true],
    ]);
    expect(settled.revisions.get(id("saved"))).toBe(2);
    // A conflict or deletion elsewhere leaves this editor's baseline alone.
    expect(settled.revisions.get(id("changed"))).toBe(3);
    expect(settled.failures.map(({ triggerId, failure }) => [triggerId, failure])).toEqual([
      [id("changed"), "trigger_changed"],
      [id("deleted"), "trigger_missing"],
      [id("dropped"), "unconfirmed"],
    ]);

    // The retry resends only the unanswered step, under its original operation.
    const droppedOperation = first.seen.find((input) => triggerOf(input) === id("dropped"));
    const second = scriptedHost((input) => applied(input, 7));
    const afterSecond = await run(afterFirst, second.send);
    expect(second.seen).toEqual([droppedOperation]);
    const resolved = settleEditorTriggers({
      triggers: settled.triggers,
      removed: settled.removed,
      revisions: settled.revisions,
      botRevision: settled.botRevision,
      sent,
      outcomes: editorTriggerOutcomes(afterSecond, [destination]).filter(
        (outcome) => outcome.triggerId === id("dropped"),
      ),
      reconcile,
    });
    expect(resolved.failures).toEqual([]);
    expect(resolved.triggers.find((item) => item.id === id("dropped"))?.dirty).toBe(false);
    expect(resolved.revisions.get(id("dropped"))).toBe(7);

    // Retrying the deleted trigger names the opened revision again, so it is never recreated.
    const retry = planEditorTriggers({
      planId: "plan-2",
      environmentId: env,
      bot,
      expectedBotRevision: resolved.botRevision,
      revisions: resolved.revisions,
      saves: [{ triggerId: id("deleted"), title: "deleted", persisted: true, trigger: hourly }],
      removals: [],
      newOperationId: opIds(),
    });
    expect(retry.kind === "planned" ? retry.plan.hosts[0]!.steps[0]!.step : null).toMatchObject({
      expectedTriggerRevision: 2,
    });
  });

  it("keeps an edit made while its save was unanswered, targeting the revision this editor wrote", async () => {
    const original = draft("toggle-me");
    const planned = planEditorTriggers({
      planId: "plan-1",
      environmentId: env,
      bot,
      expectedBotRevision: 7,
      revisions: new Map([[original.id, 3]]),
      saves: [{ triggerId: original.id, title: "Toggle", persisted: true, trigger: hourly }],
      removals: [],
      newOperationId: opIds(),
    });
    if (planned.kind !== "planned") throw new Error("expected a plan");
    const host = scriptedHost((input) => applied(input, 4));
    const progress = await run(startBotMutationProgress(planned.plan), host.send);
    const edited = { ...original, label: "edited again" };
    const settled = settleEditorTriggers({
      triggers: [edited],
      removed: [],
      revisions: new Map([[original.id, 3]]),
      botRevision: 7,
      sent: new Map([[original.id, { draft: original, title: "Toggle" }]]),
      outcomes: editorTriggerOutcomes(progress, [destination]),
      reconcile,
    });
    expect(settled.triggers).toEqual([{ ...edited, persisted: true }]);
    expect(settled.revisions.get(original.id)).toBe(4);
    expect(settled.botRevision).toBe(7);
  });

  it("queues removal of a trigger whose create applied after its draft was removed", () => {
    const settled = settleEditorTriggers<Draft>({
      triggers: [],
      removed: [],
      revisions: new Map(),
      botRevision: undefined,
      sent: new Map([[id("late"), { draft: draft("late", { persisted: false }), title: "Late" }]]),
      outcomes: [{ kind: "saved", triggerId: id("late"), revision: 1, botRevision: undefined }],
      reconcile,
    });
    expect(settled.removed).toEqual([{ id: id("late"), title: "Late" }]);
    expect(settled.revisions.get(id("late"))).toBe(1);
  });

  it("reports a Bot changed elsewhere instead of writing its triggers", async () => {
    const planned = planEditorTriggers({
      planId: "plan-1",
      environmentId: env,
      bot,
      expectedBotRevision: 7,
      revisions: new Map([[id("gone"), 2]]),
      saves: [],
      removals: [{ triggerId: id("gone"), title: "Gone" }],
      newOperationId: opIds(),
    });
    if (planned.kind !== "planned") throw new Error("expected a plan");
    const host = scriptedHost((input) => conflict(input, "bot"));
    const progress = await run(startBotMutationProgress(planned.plan), host.send);
    const settled = settleEditorTriggers<Draft>({
      triggers: [],
      removed: [{ id: id("gone"), title: "Gone" }],
      revisions: new Map([[id("gone"), 2]]),
      botRevision: 7,
      sent: new Map([[id("gone"), { title: "Gone" }]]),
      outcomes: editorTriggerOutcomes(progress, [destination]),
      reconcile,
    });
    expect(settled.removed).toEqual([{ id: id("gone"), title: "Gone" }]);
    expect(settled.failures).toEqual([
      {
        triggerId: id("gone"),
        title: "Gone",
        action: "delete",
        failure: "bot_changed",
        message: "",
      },
    ]);
  });
});

describe("trigger row actions", () => {
  const task = (schedule: ScheduledTask["schedule"], extra?: Partial<ScheduledTask>) =>
    ({
      id: id("t"),
      botId: bot.id,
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
      createdAt: AT,
      updatedAt: AT,
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      revision: 4,
      ...extra,
    }) satisfies ScheduledTask;
  const plan = (
    target: ScheduledTask,
    action: "toggle" | "delete",
    to: BotMutationDestination | undefined = destination,
  ) =>
    planTriggerRowAction({
      planId: "row-plan",
      destination: to,
      bot,
      task: target,
      action,
      newOperationId: opIds(),
    });
  const hourlyTask = task({ type: "interval", everyMs: 3_600_000 });

  it("uses the unchecked commands only on a host proven to predate reviewed changes", () => {
    const legacy = { ...destination, legacy: true as const, mutationVersion: null };
    expect(triggerRowWritePath(undefined)).toBe("waiting");
    expect(triggerRowWritePath({ ...destination, connected: false })).toBe("waiting");
    // Connected but its catalog has not loaded yet.
    expect(triggerRowWritePath({ ...destination, mutationVersion: null })).toBe("waiting");
    expect(triggerRowWritePath(legacy)).toBe("legacy");
    expect(triggerRowWritePath({ ...legacy, canMutate: false })).toBe("legacy");
    expect(triggerRowWritePath(destination)).toBe("guarded");
    expect(triggerRowWritePath({ ...destination, canMutate: false })).toBe("denied");

    expect(plan(hourlyTask, "delete", legacy)).toEqual({ kind: "legacy" });
    expect(plan(hourlyTask, "toggle", { ...destination, canMutate: false })).toEqual({
      kind: "refused",
      reason: "denied",
    });
    expect(plan(hourlyTask, "delete", { ...destination, mutationVersion: null })).toEqual({
      kind: "refused",
      reason: "waiting",
    });
    const { revision: _revision, ...unrevised } = hourlyTask;
    expect(plan(unrevised, "delete")).toEqual({
      kind: "refused",
      reason: "stale",
    });
  });

  it("deletes against the row's revision, so an edit elsewhere conflicts instead of being lost", async () => {
    const planned = plan(hourlyTask, "delete");
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    expect(planned.plan.hosts[0]!.steps.map(({ step }) => step)).toEqual([
      { type: "deleteTrigger", botId: bot.id, triggerId: id("t"), expectedTriggerRevision: 4 },
    ]);
    const host = scriptedHost((input) => conflict(input, "trigger"));
    const progress = await run(startBotMutationProgress(planned.plan), host.send);
    expect(editorTriggerOutcomes(progress, [destination])).toMatchObject([
      { kind: "failed", action: "delete", failure: "trigger_changed" },
    ]);
  });

  it("pauses through the stored trigger, keeping its schedule and webhook signing", () => {
    const toggled = (target: ScheduledTask) => {
      const planned = plan(target, "toggle");
      if (planned.kind !== "planned") return planned;
      const [step] = planned.plan.hosts[0]!.steps;
      expect(step!.credential).toBeFalsy();
      return step!.step;
    };
    expect(toggled(hourlyTask)).toEqual({
      type: "upsertTrigger",
      botId: bot.id,
      triggerId: id("t"),
      expectedTriggerRevision: 4,
      trigger: { title: "Nightly", prompt: "Check", enabled: false, schedule: hourlyTask.schedule },
    });
    const signed = task(
      {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      },
      { enabled: false, webhook: { path: "/hooks/t", url: null, hasSecret: true } },
    );
    // An omitted signature keeps the stored one and its secret.
    expect(toggled(signed)).toMatchObject({
      trigger: { enabled: true, schedule: { type: "webhook" } },
    });
    const step = toggled(signed);
    expect(
      "trigger" in step && step.trigger.schedule.type === "webhook"
        ? Object.keys(step.trigger.schedule)
        : null,
    ).toEqual(["type"]);
    // All seven explicit weekdays survive without passing through draft normalization.
    const everyDay = task({
      type: "fixed_time",
      timeOfDay: "07:00",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(toggled(everyDay)).toMatchObject({
      expectedTriggerRevision: 4,
      trigger: { schedule: everyDay.schedule },
    });
    expect(plan(task({ type: "interval", everyMs: 30000 }), "toggle")).toEqual({ kind: "legacy" });
    expect(plan(everyDay, "delete").kind).toBe("planned");
  });
});
