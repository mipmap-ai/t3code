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
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  BOT_MUTATION_VERSION,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type BotMutationInput,
  type BotMutationResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createBotMutationStore, withoutEnvironment } from "../../../state/botMutationStore";
import {
  buildCreateRequest,
  canCorrect,
  correctCreateDraft,
  createBotDraft,
  createHostReadiness,
  emptyCreateHost,
  linkPlanToDrafts,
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
      hostWith(envB),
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
    expect(createB?.type === "createBot" && createB.bot.projectId).toBe("project-env-b");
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

describe("store persistence", () => {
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
