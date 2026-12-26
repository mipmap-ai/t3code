import {
  botMutationDestination,
  botMutationView,
  encodeBotMutationProgress,
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
  type BotMutationIds,
  type BotMutationProgress,
} from "@t3tools/client-runtime/bot-mutations";
import {
  createEmptyBotTriggerDraft,
  validateBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_MUTATION_VERSION,
  type BotMutationInput,
  type BotMutationResult,
} from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  createBotMutationStore,
  TRIGGER_ROW_ACTION,
  withoutEnvironment,
} from "../../../state/botMutationStore";
import {
  applyTriggerEdit,
  buildCreateRequest,
  canCorrect,
  copyTriggerTo,
  correctCreateDraft,
  createBotDraft,
  createContextOf,
  createCorrectionSession,
  createHostReadiness,
  createPlanId,
  emptyCreateHost,
  enableTargetsAfterCreate,
  hasUnresolved,
  linkPlanToDrafts,
  mirrorPeers,
  mirrorZoneDifferences,
  removalRequest,
  stepStatus,
  triggerEditRequest,
  type BotCreateContext,
  type BotCreateDraft,
  type BotCreateHostContext,
} from "./botMutations.logic";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };
const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "fallback" };
const AT = "2026-12-20T12:00:00.000Z";

const counterIds = (prefix: string): BotMutationIds => {
  let operation = 0;
  let trigger = 0;
  return {
    newOperationId: () => `${prefix}-op-${++operation}`,
    newTriggerId: () => ScheduledTaskId.make(`${prefix}-trigger-${++trigger}`),
  };
};

const intervalTrigger = (
  id: string,
  overrides: Partial<BotTriggerDraft> = {},
): BotTriggerDraft => ({
  ...createEmptyBotTriggerDraft(() => id, { mode: "interval", nowMs: Date.parse(AT) }),
  intervalAmount: "15",
  ...overrides,
});

const context = (environmentId: EnvironmentId): BotCreateHostContext => ({
  projectIds: new Set([`project-${environmentId}`]),
  defaultModel: model,
  runtimeDenial: undefined,
  triggerError: undefined,
  cloud: true,
});

const hostWith = (environmentId: EnvironmentId, triggers: BotTriggerDraft[] = []) => ({
  ...emptyCreateHost(environmentId, ProjectId.make(`project-${environmentId}`)),
  triggers,
});

const draftOf = (hosts: BotCreateDraft["hosts"]): BotCreateDraft => ({
  ...createBotDraft("logical-1"),
  name: "Release bot",
  instructions: "Ship it",
  hosts,
});

const ready = (environmentId: EnvironmentId): BotMutationDestination => ({
  environmentId,
  connected: true,
  canMutate: true,
  mutationVersion: BOT_MUTATION_VERSION,
});

const applied = (
  _environmentId: EnvironmentId,
  input: BotMutationInput,
  revision = 1,
): BotMutationResult => {
  const { step } = input;
  return {
    status: "applied",
    version: BOT_MUTATION_VERSION,
    operationId: input.operationId,
    step: step.type,
    botId: step.type === "createBot" ? step.bot.id : step.botId,
    ...(step.type === "upsertTrigger" || step.type === "deleteTrigger"
      ? { triggerId: step.triggerId }
      : {}),
    ...(step.type === "createBot" ? { botRevision: revision } : {}),
    ...(step.type === "upsertTrigger" ? { triggerRevision: 1 } : {}),
    appliedAt: AT,
    replayed: false,
  } as BotMutationResult;
};

const refused = (input: BotMutationInput, message: string): BotMutationResult => {
  const { step } = input;
  return {
    status: "rejected",
    version: BOT_MUTATION_VERSION,
    operationId: input.operationId,
    step: step.type,
    botId: step.type === "createBot" ? step.bot.id : step.botId,
    ...(step.type === "upsertTrigger" || step.type === "deleteTrigger"
      ? { triggerId: step.triggerId }
      : {}),
    reason: "refused",
    message,
  } as BotMutationResult;
};

function plannedCreate(draft: BotCreateDraft) {
  const built = buildCreateRequest(draft, {
    planId: "plan-1",
    context,
    titleOf: (_host, trigger) => trigger.name || `Every 15 minutes ${trigger.id}`,
  });
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  const planned = planBotMutation(built.request, counterIds("p1"));
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  return { built, planned };
}

describe("buildCreateRequest", () => {
  it("gives each host its own project, model, paused Bot and triggers, copying nothing", () => {
    const draft = draftOf([
      { ...hostWith(envA, [intervalTrigger("a-1")]), modelSelection: null },
      { ...hostWith(envB), fallbackModelSelection: fallback },
    ]);
    const { built, planned } = plannedCreate(draft);
    expect(built.request.hosts.map((host) => host.kind)).toEqual(["create", "create"]);
    const [a, b] = planned.plan.hosts;
    expect(a?.steps.map((step) => step.key)).toEqual(["bot", "trigger:p1-trigger-1"]);
    expect(b?.steps.map((step) => step.key)).toEqual(["bot"]);
    const createA = a?.steps[0]?.step;
    expect(createA?.type === "createBot" && createA.bot).toMatchObject({
      id: "logical-1",
      enabled: false,
      projectId: "project-env-a",
      modelSelection: model,
    });
    const createB = b?.steps[0]?.step;
    expect(createB?.type === "createBot" && createB.bot).toMatchObject({
      projectId: "project-env-b",
      fallbackModelSelection: fallback,
    });
    expect(createA).not.toHaveProperty("bot.fallbackModelSelection");
    const restored = createContextOf({
      progress: startBotMutationProgress(planned.plan),
      context: undefined,
    });
    expect(restored?.draft.hosts.map((host) => host.fallbackModelSelection)).toEqual([
      undefined,
      fallback,
    ]);
  });

  it("refuses a draft with a missing project, model or name before anything is planned", () => {
    const built = buildCreateRequest(
      { ...draftOf([{ ...hostWith(envA), projectId: "" }, hostWith(envB)]), name: " " },
      {
        planId: "plan-x",
        context: (environmentId) =>
          environmentId === envB ? { ...context(envB), defaultModel: null } : context(envA),
        titleOf: () => "t",
      },
    );
    expect(built.ok).toBe(false);
    expect(!built.ok && built.issues).toEqual([
      { kind: "name" },
      { kind: "project", environmentId: envA },
      { kind: "model", environmentId: envB },
    ]);
  });

  it("keeps a signing secret out of the stored plan and holds the step after a restart", () => {
    const signed = intervalTrigger("hook", {
      mode: "webhook",
      signatureEnabled: true,
      signatureTouched: true,
      signatureSecret: "top-secret-value",
    });
    const { planned } = plannedCreate(draftOf([hostWith(envA, [signed])]));
    const progress = startBotMutationProgress(planned.plan);
    expect(encodeBotMutationProgress(progress)).not.toContain("top-secret-value");
    expect(planned.credentials.size).toBe(1);
    const hook = planned.plan.hosts[0]!.steps[1]!;
    expect(hook.credential).toBe(true);
    const restored = botMutationView(progress, [ready(envA)], new Map());
    expect(restored.hosts[0]!.steps[1]!.state).toEqual({ kind: "pending", hold: "parent" });
  });
});

describe("partial create across three hosts", () => {
  const draft = draftOf([
    hostWith(envA, [intervalTrigger("a-1")]),
    hostWith(envB, [intervalTrigger("b-1")]),
    hostWith(envC, [intervalTrigger("c-1"), intervalTrigger("c-2")]),
  ]);

  async function runFirst() {
    const { built, planned } = plannedCreate(draft);
    const sent: { environmentId: EnvironmentId; operationId: string; type: string }[] = [];
    const store = createBotMutationStore(memoryStorage());
    const links = linkPlanToDrafts(planned.plan, built.triggerOrder);
    const createContext: BotCreateContext = { kind: "create", draft, links };
    await store.begin(startBotMutationProgress(planned.plan), planned.credentials, createContext);
    const progress = await store.run(planned.plan.planId, {
      destinations: [ready(envA), ready(envB), ready(envC)],
      send: async (environmentId, input) => {
        sent.push({ environmentId, operationId: input.operationId, type: input.step.type });
        if (environmentId === envB && input.step.type === "createBot")
          return refused(input, "Project is archived");
        const step = input.step;
        if (
          environmentId === envC &&
          step.type === "upsertTrigger" &&
          links.get(input.operationId) === "c-2"
        )
          return refused(input, "Interval too short");
        return applied(environmentId, input);
      },
    });
    return { store, planned, progress: progress!, sent, createContext };
  }

  it("never sends B's trigger after its Bot was refused, and reports each step apart", async () => {
    const { progress, sent } = await runFirst();
    expect(sent.filter((entry) => entry.environmentId === envB).map((entry) => entry.type)).toEqual(
      ["createBot"],
    );
    const view = botMutationView(progress, [ready(envA), ready(envB), ready(envC)]);
    const kinds = view.hosts.map((host) => host.steps.map((step) => stepStatus(step, false).kind));
    expect(kinds).toEqual([
      ["applied", "applied"],
      ["rejected", "blocked"],
      ["applied", "applied", "rejected"],
    ]);
    expect(view.complete).toBe(false);
    expect(canCorrect(view)).toBe(true);
  });

  it("enables nothing for Create and enable while any host's setup is unfinished", async () => {
    const { progress, planned } = await runFirst();
    const everyHost = planned.plan.hosts.map((host) => ({
      environmentId: host.environmentId,
      botId: host.botId,
    }));
    expect(enableTargetsAfterCreate(progress, everyHost)).toEqual([]);
  });

  it("corrects only B and C's refused trigger, never recreating A or C's Bot", async () => {
    const { progress, createContext } = await runFirst();
    const corrected = correctCreateDraft(createContext, progress);
    expect(
      corrected.hosts.map((host) => ({
        environmentId: host.environmentId,
        created: host.created,
        triggers: host.triggers.map((trigger) => trigger.id),
      })),
    ).toEqual([
      { environmentId: envB, created: false, triggers: ["b-1"] },
      { environmentId: envC, created: true, triggers: ["c-2"] },
    ]);
    const next = buildCreateRequest(corrected, {
      planId: "plan-2",
      context,
      titleOf: (_host, trigger) => `Every 15 minutes ${trigger.id}`,
    });
    expect(next.ok && next.request.hosts.map((host) => host.kind)).toEqual(["create", "triggers"]);
  });

  it("resends only the unanswered step after the link drops, with the same operation", async () => {
    const { planned } = plannedCreate(draftOf([hostWith(envA, [intervalTrigger("a-1")])]));
    const store = createBotMutationStore(memoryStorage());
    await store.begin(startBotMutationProgress(planned.plan), planned.credentials);
    const first: string[] = [];
    await store.run(planned.plan.planId, {
      destinations: [ready(envA)],
      send: async (environmentId, input) => {
        first.push(input.operationId);
        if (input.step.type === "upsertTrigger") throw new Error("socket closed");
        return applied(environmentId, input);
      },
    });
    const pending = store.getSnapshot().get(planned.plan.planId)!;
    const view = botMutationView(pending.progress, [ready(envA)]);
    expect(view.hosts[0]!.steps.map((step) => stepStatus(step, false).kind)).toEqual([
      "applied",
      "uncertain",
    ]);
    const second: string[] = [];
    const done = await store.run(planned.plan.planId, {
      destinations: [ready(envA)],
      send: async (environmentId, input) => {
        second.push(input.operationId);
        return {
          ...(applied(environmentId, input) as object),
          replayed: true,
        } as BotMutationResult;
      },
    });
    expect(second).toEqual([first[1]]);
    expect(done && botMutationView(done, []).complete).toBe(true);
    expect(store.getSnapshot().has(planned.plan.planId)).toBe(false);
  });

  it("enables every requested host only after the whole setup applied, and never unasked", async () => {
    const { planned } = plannedCreate(
      draftOf([hostWith(envA, [intervalTrigger("a-1")]), hostWith(envB)]),
    );
    const store = createBotMutationStore(memoryStorage());
    await store.begin(startBotMutationProgress(planned.plan), planned.credentials);
    const done = await store.run(planned.plan.planId, {
      destinations: [ready(envA), ready(envB)],
      send: async (environmentId, input) => applied(environmentId, input),
    });
    const requested = planned.plan.hosts.map((host) => ({
      environmentId: host.environmentId,
      botId: host.botId,
    }));
    expect(enableTargetsAfterCreate(done!, requested)).toEqual([
      { environmentId: envA, botId: "logical-1" },
      { environmentId: envB, botId: "logical-1" },
    ]);
    expect(enableTargetsAfterCreate(done!, undefined)).toEqual([]);
    expect(enableTargetsAfterCreate(startBotMutationProgress(planned.plan), requested)).toEqual([]);
  });

  it("holds every step on a host outside the current scope", async () => {
    const { planned } = plannedCreate(draftOf([hostWith(envA)]));
    const view = botMutationView(startBotMutationProgress(planned.plan), []);
    expect(stepStatus(view.hosts[0]!.steps[0]!, false)).toEqual({
      kind: "held",
      hold: "unavailable",
      uncertain: false,
    });
  });
});

describe("correcting after the created Bot changed", () => {
  const botConflict = (input: BotMutationInput, currentRevision: number): BotMutationResult => {
    const step = input.step;
    if (step.type !== "upsertTrigger") throw new Error("expected trigger");
    return {
      status: "conflict",
      version: BOT_MUTATION_VERSION,
      operationId: input.operationId,
      step: step.type,
      botId: step.botId,
      triggerId: step.triggerId,
      target: "bot",
      expectedRevision: step.expectedBotRevision ?? null,
      currentRevision,
    };
  };

  async function correctAndRun(
    store: ReturnType<typeof createBotMutationStore>,
    supersedes: string,
    planId: string,
    answer: (input: BotMutationInput) => BotMutationResult,
  ) {
    const session = createCorrectionSession(store.getSnapshot().get(supersedes)!);
    if (session === null) throw new Error("not correctable");
    const built = buildCreateRequest(session.draft, {
      planId,
      context,
      titleOf: (_host, trigger) => `Every 15 minutes ${trigger.id}`,
    });
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    const planned = planBotMutation(built.request, counterIds(planId));
    if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
    const links = linkPlanToDrafts(planned.plan, built.triggerOrder);
    await store.begin(startBotMutationProgress(planned.plan), planned.credentials, {
      kind: "create",
      draft: session.draft,
      links,
    } satisfies BotCreateContext);
    await store.run(planId, {
      destinations: [ready(envA)],
      send: async (_, input) => answer(input),
    });
    return planned.plan.hosts[0]!.steps.map(({ operationId, step }) => ({
      operationId,
      ...(step.type === "upsertTrigger"
        ? { triggerId: step.triggerId, botRevision: step.expectedBotRevision }
        : {}),
    }));
  }

  it("pins each later correction to the Bot's reported revision, live and after a restart", async () => {
    const storage = memoryStorage();
    const store = createBotMutationStore(storage);
    const { planned } = plannedCreate(draftOf([hostWith(envA, [intervalTrigger("a-1")])]));
    const first = { ...planned.plan, planId: createPlanId("1") };
    await store.begin(startBotMutationProgress(first), planned.credentials);
    await store.run(first.planId, {
      destinations: [ready(envA)],
      send: async (environmentId, input) =>
        input.step.type === "upsertTrigger"
          ? refused(input, "Interval too short")
          : applied(environmentId, input),
    });

    const second = await correctAndRun(store, first.planId, createPlanId("2"), (input) =>
      botConflict(input, 3),
    );
    expect(second).toMatchObject([{ botRevision: 1 }]);
    const third = await correctAndRun(store, createPlanId("2"), createPlanId("3"), (input) =>
      refused(input, "Still too short"),
    );
    expect(third).toMatchObject([{ botRevision: 3 }]);

    const restarted = createBotMutationStore(storage);
    await restarted.load();
    expect(restarted.getSnapshot().get(createPlanId("2"))!.context).toBeUndefined();
    const fromConflict = createCorrectionSession(restarted.getSnapshot().get(createPlanId("2"))!);
    expect(fromConflict!.draft.hosts.map((host) => host.botRevision)).toEqual([3]);
    const fourth = await correctAndRun(restarted, createPlanId("3"), createPlanId("4"), (input) =>
      refused(input, "Still too short"),
    );
    expect(fourth).toMatchObject([{ botRevision: 3 }]);
    const ids = [second, third, fourth].flat();
    expect(new Set(ids.map((step) => step.operationId)).size).toBe(3);
    expect(new Set(ids.map((step) => step.triggerId)).size).toBe(3);
  });
});

describe("store persistence", () => {
  it("keeps the first row action in the row and exposes a lost reply for recovery", async () => {
    const storage = memoryStorage();
    const { planned } = plannedCreate(draftOf([hostWith(envA)]));
    const store = createBotMutationStore(storage);
    const { planId } = planned.plan;
    await store.begin(startBotMutationProgress(planned.plan), new Map(), TRIGGER_ROW_ACTION);
    const visible = () => store.getSnapshot().get(planId)?.context !== TRIGGER_ROW_ACTION;
    expect(visible()).toBe(false);
    const during: boolean[] = [];
    await store.run(planId, {
      destinations: [ready(envA)],
      send: async () => {
        during.push(visible());
        throw new Error("lost reply");
      },
    });
    expect(during).toEqual([false]);
    expect(store.getSnapshot().has(planId)).toBe(true);
    expect(visible()).toBe(true);
    const restarted = createBotMutationStore(storage);
    await restarted.load();
    expect(restarted.getSnapshot().get(planId)?.recovered).toBe(true);
  });

  it("recovers plans after a restart, drops invalid records and never stores credentials", async () => {
    const storage = memoryStorage();
    const signed = intervalTrigger("hook", {
      mode: "webhook",
      signatureEnabled: true,
      signatureTouched: true,
      signatureSecret: "write-only",
    });
    const { planned } = plannedCreate(draftOf([hostWith(envA, [signed])]));
    const first = createBotMutationStore(storage);
    await first.begin(startBotMutationProgress(planned.plan), planned.credentials);
    await storage.write("broken", "{not json");
    expect([...storage.values()].join("")).not.toContain("write-only");

    const restarted = createBotMutationStore(storage);
    await restarted.load();
    const entry = restarted.getSnapshot().get(planned.plan.planId);
    expect(entry?.recovered).toBe(true);
    expect(entry?.credentials.size).toBe(0);
    expect(await storage.read("broken")).toBeNull();
  });

  it("removes a deleted environment's steps and keeps the others recoverable", async () => {
    const storage = memoryStorage();
    const { planned } = plannedCreate(draftOf([hostWith(envA), hostWith(envB)]));
    const store = createBotMutationStore(storage);
    await store.begin(startBotMutationProgress(planned.plan), new Map());
    await store.dropEnvironment(envA);
    expect(
      store
        .getSnapshot()
        .get(planned.plan.planId)
        ?.progress.plan.hosts.map((h) => h.environmentId),
    ).toEqual([envB]);
    await store.dropEnvironment(envB);
    expect(store.getSnapshot().size).toBe(0);
    expect(await storage.list()).toEqual([]);
  });

  it("does not send when progress cannot be saved first", async () => {
    const storage = memoryStorage();
    const { planned } = plannedCreate(draftOf([hostWith(envA)]));
    const store = createBotMutationStore(storage);
    await store.begin(startBotMutationProgress(planned.plan), new Map());
    storage.failWrites = true;
    const sent: string[] = [];
    await store.run(planned.plan.planId, {
      destinations: [ready(envA)],
      send: async (environmentId, input) => {
        sent.push(input.operationId);
        return applied(environmentId, input);
      },
    });
    expect(sent).toEqual([]);
    expect(store.getSnapshot().get(planned.plan.planId)?.saveFailed).toBe(true);
  });

  it("withoutEnvironment drops that host's records too", () => {
    const { planned } = plannedCreate(draftOf([hostWith(envA), hostWith(envB)]));
    const progress: BotMutationProgress = {
      plan: planned.plan,
      records: new Map(
        planned.plan.hosts.map((host) => [host.steps[0]!.operationId, { status: "sent" as const }]),
      ),
    };
    const next = withoutEnvironment(progress, envA)!;
    expect([...next.records.keys()]).toEqual([planned.plan.hosts[1]!.steps[0]!.operationId]);
  });
});

describe("createHostReadiness", () => {
  const host = (overrides: Partial<{ connected: boolean; outdated: boolean }> = {}) => ({
    environmentId: envA,
    label: "A",
    connected: true,
    outdated: false,
    machine: "server" as const,
    ...overrides,
  });
  it("offers only connected, current hosts that serve and grant revision-checked writes", () => {
    expect(createHostReadiness(host(), ready(envA))).toBe("ready");
    expect(createHostReadiness(host({ connected: false }), ready(envA))).toBe("offline");
    expect(createHostReadiness(host({ outdated: true }), ready(envA))).toBe("outdated");
    expect(createHostReadiness(host(), { ...ready(envA), mutationVersion: null })).toBe(
      "unsupported",
    );
    expect(createHostReadiness(host(), { ...ready(envA), canMutate: false })).toBe("denied");
    expect(createHostReadiness(host(), undefined)).toBe("unsupported");
  });
});

describe("removal and exact-host trigger requests", () => {
  it("removes only the chosen installation with its revision", () => {
    const planned = planBotMutation(
      removalRequest("remove-1", "logical-1", [
        { environmentId: envB, botId: "bot-b", revision: 4 },
      ]),
      counterIds("r"),
    );
    expect(planned.ok && planned.plan.hosts).toEqual([
      expect.objectContaining({
        environmentId: envB,
        steps: [
          expect.objectContaining({
            step: { type: "deleteBot", botId: "bot-b", expectedRevision: 4 },
          }),
        ],
      }),
    ]);
  });

  it("edits one trigger by id and revision and touches no other trigger", () => {
    const triggerId = ScheduledTaskId.make("t-7");
    const planned = planBotMutation(
      triggerEditRequest({
        planId: "edit-1",
        environmentId: envA,
        bot: { id: "bot-a", cloudMode: undefined },
        edit: {
          type: "save",
          triggerId,
          expectedRevision: 3,
          trigger: {
            title: "Nightly",
            prompt: "",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "02:00" },
          },
        },
      }),
      counterIds("e"),
    );
    expect(planned.ok && planned.plan.hosts[0]!.steps.map((step) => step.step)).toEqual([
      expect.objectContaining({
        type: "upsertTrigger",
        triggerId,
        expectedTriggerRevision: 3,
      }),
    ]);
  });

  it("plans a new trigger on a cloud-any Bot under its draft id", () => {
    const triggerId = ScheduledTaskId.make("draft-9");
    const planned = planBotMutation(
      triggerEditRequest({
        planId: "edit-2",
        environmentId: envA,
        bot: { id: "bot-a", cloudMode: "any" },
        edit: {
          type: "save",
          triggerId,
          expectedRevision: null,
          trigger: {
            title: "Hook",
            prompt: "",
            enabled: true,
            schedule: { type: "webhook" },
          },
        },
      }),
      { newOperationId: () => "op", newTriggerId: () => triggerId },
    );
    expect(planned.ok && planned.plan.hosts[0]!.steps[0]!.key).toBe("trigger:draft-9");
  });

  it("reads a host's mutation support from its catalog", () => {
    expect(
      botMutationDestination({
        environmentId: envA,
        connected: true,
        canMutate: true,
        catalog: { tasks: [], botFeatures: { skills: true, cloud: true } },
      }).mutationVersion,
    ).toBeNull();
  });
});

describe("cloud modes and mirrors", () => {
  const titleOf = (_host: unknown, trigger: BotTriggerDraft) =>
    trigger.name || `Trigger ${trigger.id}`;
  const mirrored = () => {
    let draft: BotCreateDraft = {
      ...draftOf([
        hostWith(envA, [intervalTrigger("m1")]),
        hostWith(envB),
        hostWith(envC, [intervalTrigger("e1", { mode: "event", eventName: "host.disk.low" })]),
      ]),
      cloudMode: "any",
    };
    const source = draft.hosts[0]!.triggers[0]!;
    draft = copyTriggerTo(draft, envA, source, envB, ScheduledTaskId.make("m1-b"));
    draft = copyTriggerTo(draft, envA, source, envC, ScheduledTaskId.make("m1-c"));
    return draft;
  };

  it("shares one id per mirror, keeps events and local copies independent, and copies no secret", () => {
    const draft = mirrored();
    expect(mirrorPeers(draft, envA, draft.hosts[0]!.triggers[0]!)).toEqual([envB, envC]);
    const { planned } = plannedCreate(draft);
    const ids = planned.plan.hosts.map((host) =>
      host.steps.flatMap(({ step }) => (step.type === "upsertTrigger" ? [step.triggerId] : [])),
    );
    const [mirrorA] = ids[0]!;
    expect(ids[1]).toEqual([mirrorA]);
    expect(ids[2]).toHaveLength(2);
    expect(ids[2]).toContain(mirrorA);
    const eventId = ids[2]!.find((id) => id !== mirrorA);
    expect(eventId).toBeDefined();
    expect(
      planned.plan.hosts.every(
        (host) =>
          host.cloudAny &&
          host.steps[0]?.step.type === "createBot" &&
          host.steps[0].step.bot.cloudMode === "any",
      ),
    ).toBe(true);

    const local = { ...mirrored(), cloudMode: "local" as const };
    const signed = intervalTrigger("hook", {
      mode: "webhook",
      signatureEnabled: true,
      signatureTouched: true,
      signatureSecret: "only-on-a",
    });
    const copied = copyTriggerTo(
      { ...local, hosts: [hostWith(envA, [signed]), hostWith(envB)] },
      envA,
      signed,
      envB,
      ScheduledTaskId.make("hook-b"),
    );
    const copy = copied.hosts[1]!.triggers[0]!;
    expect(copy.signatureSecret).toBe("");
    expect(copied.hosts[1]!.mirrors).toEqual({});
    const localPlan = plannedCreate({
      ...local,
      hosts: local.hosts.map((host) => ({
        ...host,
        triggers: host.triggers.filter((trigger) => trigger.mode !== "event"),
      })),
    }).planned.plan;
    const localIds = localPlan.hosts.flatMap((host) =>
      host.steps.flatMap(({ step }) => (step.type === "upsertTrigger" ? [step.triggerId] : [])),
    );
    expect(new Set(localIds).size).toBe(localIds.length);
  });

  it("carries an edit to every mirror while each keeps its own id and secret", () => {
    const draft = mirrored();
    const withSecret: BotCreateDraft = {
      ...draft,
      hosts: draft.hosts.map((host) =>
        host.environmentId === envB
          ? {
              ...host,
              triggers: host.triggers.map((trigger) => ({ ...trigger, signatureSecret: "b-own" })),
            }
          : host,
      ),
    };
    const edited = applyTriggerEdit(withSecret, envA, {
      ...withSecret.hosts[0]!.triggers[0]!,
      intervalAmount: "45",
      name: "Sweep",
    });
    const b = edited.hosts[1]!.triggers[0]!;
    expect(b).toMatchObject({
      id: "m1-b",
      intervalAmount: "45",
      name: "Sweep",
      signatureSecret: "b-own",
    });
    const event = edited.hosts[2]!.triggers.find((trigger) => trigger.mode === "event")!;
    expect(event.intervalAmount).toBe("15");
  });

  it("flags mismatched mirrors, differing secrets and hosts without cloud dispatch", () => {
    const draft = mirrored();
    const drifted: BotCreateDraft = {
      ...draft,
      hosts: draft.hosts.map((host) =>
        host.environmentId === envB
          ? { ...host, triggers: host.triggers.map((trigger) => ({ ...trigger, enabled: false })) }
          : host,
      ),
    };
    const built = buildCreateRequest(drifted, {
      planId: "p",
      context: (environmentId) =>
        environmentId === envC ? { ...context(envC), cloud: false } : context(environmentId),
      titleOf,
    });
    expect(!built.ok && built.issues).toEqual([
      { kind: "cloud", environmentId: envC },
      { kind: "mirror", title: "Trigger m1", environmentIds: [envA, envB, envC] },
    ]);

    const hook = (id: string, secret: string) =>
      intervalTrigger(id, {
        mode: "webhook",
        signatureEnabled: true,
        signatureTouched: true,
        signatureSecret: secret,
      });
    const secrets: BotCreateDraft = {
      ...draftOf([
        { ...hostWith(envA, [hook("h", "one")]) },
        { ...hostWith(envB, [hook("h-b", "two")]), mirrors: { "h-b": "h" } },
      ]),
      cloudMode: "any",
    };
    const refused = buildCreateRequest(secrets, { planId: "p", context, titleOf });
    expect(!refused.ok && refused.issues).toEqual([
      { kind: "mirror_secret", title: "Trigger h", environmentIds: [envA, envB] },
    ]);
  });

  it("names fixed-time mirrors whose hosts keep different time zones", () => {
    let draft: BotCreateDraft = {
      ...draftOf([hostWith(envA, [intervalTrigger("f", { mode: "fixed" })]), hostWith(envB)]),
      cloudMode: "any",
    };
    draft = copyTriggerTo(
      draft,
      envA,
      draft.hosts[0]!.triggers[0]!,
      envB,
      ScheduledTaskId.make("f-b"),
    );
    const zones: Record<string, string> = { [envA]: "America/New_York", [envB]: "Europe/London" };
    expect(mirrorZoneDifferences(draft, (id) => zones[id])).toEqual([
      { triggerId: "f", environmentIds: [envA, envB] },
    ]);
    expect(mirrorZoneDifferences(draft, () => "UTC")).toEqual([]);
  });
});

describe("correcting a cloud-any create", () => {
  async function runPartial() {
    let draft: BotCreateDraft = {
      ...draftOf([
        hostWith(envA, [intervalTrigger("m1")]),
        hostWith(envB),
        hostWith(envC, [intervalTrigger("e1", { mode: "event" })]),
      ]),
      cloudMode: "any",
    };
    const source = draft.hosts[0]!.triggers[0]!;
    draft = copyTriggerTo(draft, envA, source, envB, ScheduledTaskId.make("m1-b"));
    draft = copyTriggerTo(draft, envA, source, envC, ScheduledTaskId.make("m1-c"));
    const built = buildCreateRequest(draft, {
      planId: createPlanId("one"),
      context,
      titleOf: (_host, trigger) => trigger.name || "Sweep",
    });
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    const planned = planBotMutation(built.request, counterIds("p1"));
    if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
    const links = linkPlanToDrafts(planned.plan, built.triggerOrder);
    const storage = memoryStorage();
    const store = createBotMutationStore(storage);
    await store.begin(startBotMutationProgress(planned.plan), planned.credentials, {
      kind: "create",
      draft,
      links,
    } satisfies BotCreateContext);
    const progress = await store.run(planned.plan.planId, {
      destinations: [ready(envA), ready(envB), ready(envC)],
      send: async (environmentId, input) => {
        if (environmentId === envB && input.step.type === "createBot")
          return refused(input, "Project is archived");
        if (environmentId === envC && links.get(input.operationId) === "m1-c")
          return refused(input, "Cloud is busy");
        return applied(environmentId, input, environmentId === envC ? 7 : 1);
      },
    });
    const mirrorId = planned.plan.hosts[0]!.steps[1]!.step;
    if (mirrorId.type !== "upsertTrigger") throw new Error("expected trigger");
    return { draft, links, progress: progress!, storage, mirrorId: mirrorId.triggerId };
  }

  const expectCorrection = (corrected: BotCreateDraft, mirrorId: ScheduledTaskId) => {
    expect(corrected.cloudMode).toBe("any");
    expect(
      corrected.hosts.map((host) => ({
        environmentId: host.environmentId,
        created: host.created,
        botRevision: host.botRevision,
        triggers: host.triggers.length,
      })),
    ).toEqual([
      { environmentId: envB, created: false, botRevision: undefined, triggers: 1 },
      { environmentId: envC, created: true, botRevision: 7, triggers: 1 },
    ]);
    const next = buildCreateRequest(corrected, {
      planId: createPlanId("two"),
      context,
      titleOf: (_host, trigger) => trigger.name || "Changed title",
    });
    if (!next.ok) throw new Error(JSON.stringify(next.issues));
    const replan = planBotMutation(next.request, counterIds("p2"));
    if (!replan.ok) throw new Error(JSON.stringify(replan.issues));
    const [b, c] = replan.plan.hosts;
    expect(b!.steps.map(({ step }) => step.type)).toEqual(["createBot", "upsertTrigger"]);
    expect(c!.steps).toHaveLength(1);
    for (const host of [b!, c!]) {
      const trigger = host.steps.at(-1)!.step;
      expect(trigger.type === "upsertTrigger" && trigger.triggerId).toBe(mirrorId);
      expect(trigger.type === "upsertTrigger" && trigger.trigger.title).toBe("Sweep");
    }
    const cStep = c!.steps[0]!.step;
    expect(cStep.type === "upsertTrigger" && cStep.expectedBotRevision).toBe(7);
    return replan;
  };

  it("keeps the first mirror ID when a correction is refused again and reloaded", async () => {
    const { draft, links, progress, mirrorId } = await runPartial();
    const correction = expectCorrection(
      correctCreateDraft({ kind: "create", draft, links }, progress),
      mirrorId,
    );
    const storage = memoryStorage();
    const store = createBotMutationStore(storage);
    await store.begin(startBotMutationProgress(correction.plan), correction.credentials);
    await store.run(correction.plan.planId, {
      destinations: [ready(envB), ready(envC)],
      send: async (_, input) => refused(input, "Still refused"),
    });
    const restarted = createBotMutationStore(storage);
    await restarted.load();
    const entry = restarted.getSnapshot().get(correction.plan.planId)!;
    const recovered = createCorrectionSession(entry);
    expect(Object.values(recovered!.draft.mirrorIds)).toContain(mirrorId);
    expectCorrection(recovered!.draft, mirrorId);
  });

  it("keeps the cloud mode, the exact mirror id and the created Bot's revision", async () => {
    const { draft, links, progress, mirrorId } = await runPartial();
    expectCorrection(correctCreateDraft({ kind: "create", draft, links }, progress), mirrorId);
  });

  it("rebuilds the same correction from the stored plan alone after a restart", async () => {
    const { storage, progress, mirrorId } = await runPartial();
    const restarted = createBotMutationStore(storage);
    await restarted.load();
    const entry = restarted.getSnapshot().get(progress.plan.planId)!;
    expect(entry.context).toBeUndefined();
    const context = createContextOf(entry);
    expect(context).not.toBeNull();
    const view = botMutationView(entry.progress, [ready(envA), ready(envB), ready(envC)]);
    expect(canCorrect(view)).toBe(true);
    const session = createCorrectionSession(entry);
    expect(session?.supersedes).toBe(progress.plan.planId);
    expectCorrection(session!.draft, mirrorId);
    expect(
      createCorrectionSession({ ...entry, progress: startBotMutationProgress(progress.plan) }),
    ).toBeNull();
  });

  it("asks again for a signing secret per host and sends the same definition after a restart", async () => {
    const signed = intervalTrigger("hook", {
      mode: "webhook",
      name: "Deploy hook",
      signatureEnabled: true,
      signatureTouched: true,
      signatureHeader: "x-hub-signature-256",
      signaturePrefix: "sha256=",
      signatureSecret: "first-secret",
      maxDeliveryAgeMinutes: "5",
    });
    const { planned } = plannedCreate(draftOf([hostWith(envA, [signed, intervalTrigger("i")])]));
    const storage = memoryStorage();
    const store = createBotMutationStore(storage);
    await store.begin(
      startBotMutationProgress({ ...planned.plan, planId: createPlanId("signed") }),
      planned.credentials,
    );
    await store.run(createPlanId("signed"), {
      destinations: [ready(envA)],
      send: async (environmentId, input) =>
        input.step.type === "upsertTrigger" && input.step.trigger.schedule.type === "webhook"
          ? refused(input, "Webhooks are off on this host")
          : applied(environmentId, input),
    });
    expect([...storage.values()].join("")).not.toContain("first-secret");

    const restarted = createBotMutationStore(storage);
    await restarted.load();
    const entry = restarted.getSnapshot().get(createPlanId("signed"))!;
    const corrected = correctCreateDraft(createContextOf(entry)!, entry.progress);
    expect(corrected.hosts).toHaveLength(1);
    const [host] = corrected.hosts;
    expect(host!.created).toBe(true);
    const [hook] = host!.triggers;
    expect(hook).toMatchObject({
      name: "Deploy hook",
      signatureEnabled: true,
      signatureSecret: "",
    });
    expect(validateBotTriggerDraft(hook!)).toBe("Enter the signature header and secret.");

    const again = buildCreateRequest(
      {
        ...corrected,
        hosts: [{ ...host!, triggers: [{ ...hook!, signatureSecret: "entered-again" }] }],
      },
      { planId: createPlanId("fix"), context, titleOf: (_host, trigger) => trigger.name },
    );
    if (!again.ok) throw new Error(JSON.stringify(again.issues));
    const original = planned.plan.hosts[0]!.steps[1]!.step;
    const resent = again.request.hosts[0]!;
    expect(resent.kind === "triggers" && resent.changes[0]).toEqual({
      type: "create",
      trigger: {
        ...(original.type === "upsertTrigger" ? original.trigger : {}),
        schedule: {
          type: "webhook",
          signature: {
            header: "x-hub-signature-256",
            encoding: "hex",
            prefix: "sha256=",
            secret: "entered-again",
          },
          maxDeliveryAgeMinutes: 5,
        },
      },
    });
  });

  it("waits for unresolved steps before a new review, and ignores plans that create nothing", async () => {
    const { planned } = plannedCreate(draftOf([hostWith(envA), hostWith(envB)]));
    const progress: BotMutationProgress = {
      plan: planned.plan,
      records: new Map([
        [
          planned.plan.hosts[0]!.steps[0]!.operationId,
          {
            status: "answered" as const,
            result: refused(
              {
                version: BOT_MUTATION_VERSION,
                operationId: planned.plan.hosts[0]!.steps[0]!.operationId,
                step: planned.plan.hosts[0]!.steps[0]!.step,
              },
              "No",
            ),
          },
        ],
      ]),
    };
    const view = botMutationView(progress, [ready(envA), ready(envB)]);
    expect(view.needsReview).toBe(true);
    expect(hasUnresolved(view)).toBe(true);
    expect(canCorrect(view)).toBe(false);
    const removal = planBotMutation(
      removalRequest("remove-2", "logical-1", [{ environmentId: envA, botId: "b", revision: 1 }]),
      counterIds("r"),
    );
    expect(
      removal.ok &&
        createContextOf({ progress: startBotMutationProgress(removal.plan), context: undefined }),
    ).toBeNull();
  });
});

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    failWrites: false,
    values: () => values.values(),
    read: async (planId: string) => values.get(planId) ?? null,
    async write(planId: string, encoded: string) {
      if (this.failWrites) throw new Error("quota");
      values.set(planId, encoded);
    },
    remove: async (planId: string) => {
      values.delete(planId);
    },
    list: async () => [...values.keys()],
  };
}
