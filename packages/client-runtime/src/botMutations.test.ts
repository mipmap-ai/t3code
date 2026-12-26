import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  SecretRef,
} from "@t3tools/contracts/baseSchemas";
import type {
  BotMutationInput,
  BotMutationResult,
  BotTriggerDefinition,
} from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import {
  botConflictRevisions,
  botMutationDestination,
  botMutationPersister,
  botMutationView,
  decodeBotMutationProgress,
  encodeBotMutationProgress,
  loadBotMutations,
  planBotMutation,
  runBotMutationPlan,
  startBotMutationProgress,
  type BotMutationCredentials,
  type BotMutationDestination,
  type BotMutationPlan,
  type BotMutationProgress,
  type BotMutationRecord,
  type BotMutationRequest,
  type BotMutationStorage,
} from "./botMutations.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const SECRET = "hunter2-signing-secret";

const bot = (overrides: Partial<UltraBot> = {}): UltraBot => ({
  id: "draft",
  name: "Scout",
  description: "",
  instructions: "Watch the queue",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  ...overrides,
});

const interval: BotTriggerDefinition = {
  title: "Hourly",
  prompt: "Check",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
};
const signedWebhook = (secret: { secret?: string; secretRef?: SecretRef } = {}) =>
  ({
    title: "Hook",
    prompt: "{{body}}",
    enabled: true,
    schedule: {
      type: "webhook",
      signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", ...secret },
    },
  }) satisfies BotTriggerDefinition;

const ids = () => {
  let operation = 0;
  let trigger = 0;
  return {
    newOperationId: () => `op-${++operation}`,
    newTriggerId: () => ScheduledTaskId.make(`trigger-${++trigger}`),
  };
};

const ready = (...environmentIds: EnvironmentId[]): BotMutationDestination[] =>
  environmentIds.map((environmentId) => ({
    environmentId,
    connected: true,
    canMutate: true,
    mutationVersion: 1,
  }));

const plan = (request: Omit<BotMutationRequest, "planId" | "logicalBotId">) => {
  const planned = planBotMutation({ planId: "plan-1", logicalBotId: "scout", ...request }, ids());
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  return planned;
};

const stepBotId = (input: BotMutationInput) =>
  input.step.type === "createBot" ? input.step.bot.id : input.step.botId;
const stepTriggerId = (input: BotMutationInput) =>
  input.step.type === "upsertTrigger" || input.step.type === "deleteTrigger"
    ? { triggerId: input.step.triggerId }
    : {};

const applied = (input: BotMutationInput): BotMutationResult => ({
  status: "applied",
  version: 1,
  operationId: input.operationId,
  step: input.step.type,
  botId: stepBotId(input),
  ...stepTriggerId(input),
  botRevision: 1,
  appliedAt: "2026-12-20T00:00:00.000Z",
  replayed: false,
});
const rejected = (input: BotMutationInput, message = "Refused by policy."): BotMutationResult => ({
  status: "rejected",
  version: 1,
  operationId: input.operationId,
  step: input.step.type,
  botId: stepBotId(input),
  ...stepTriggerId(input),
  reason: "refused",
  message,
});
const conflict = (input: BotMutationInput): BotMutationResult => ({
  status: "conflict",
  version: 1,
  operationId: input.operationId,
  step: input.step.type,
  botId: stepBotId(input),
  ...stepTriggerId(input),
  target: "trigger",
  expectedRevision: 2,
  currentRevision: 3,
});

type Decision = "apply" | "lose" | "throw" | BotMutationResult;

/** A host that keeps receipts like the server: a repeated operation replays and writes nothing. */
const fakeHosts = (decide: (environmentId: EnvironmentId, input: BotMutationInput) => Decision) => {
  const receipts = new Map<string, BotMutationResult>();
  const calls: { environmentId: EnvironmentId; input: BotMutationInput }[] = [];
  let writes = 0;
  const send = async (environmentId: EnvironmentId, input: BotMutationInput) => {
    calls.push({ environmentId, input });
    const receipt = receipts.get(`${environmentId}:${input.operationId}`);
    if (receipt) return { ...receipt, replayed: true };
    const decision = decide(environmentId, input);
    if (decision === "throw") throw new Error("socket closed");
    if (decision === "apply" || decision === "lose") {
      writes += 1;
      const result = applied(input);
      receipts.set(`${environmentId}:${input.operationId}`, result);
      if (decision === "lose") throw new Error("reply lost");
      return result;
    }
    return decision;
  };
  return { send, calls, writes: () => writes };
};

const memoryStorage = () => {
  const entries = new Map<string, string>();
  const writes: string[] = [];
  const storage: BotMutationStorage = {
    read: async (planId) => entries.get(planId) ?? null,
    write: async (planId, text) => {
      writes.push(text);
      entries.set(planId, text);
    },
    remove: async (planId) => {
      entries.delete(planId);
    },
    list: async () => [...entries.keys()],
  };
  return { storage, entries, writes };
};

const states = (progress: BotMutationProgress, destinations = ready(envA, envB, envC)) =>
  Object.fromEntries(
    botMutationView(progress, destinations).hosts.map((host) => [
      host.environmentId,
      host.steps.map(({ key, state }) => [key, state.kind]),
    ]),
  );

describe("planBotMutation", () => {
  it("freezes one logical Bot id, local trigger ids per host and matched cloud-any ids", () => {
    const local = plan({
      hosts: [envA, envB].map((environmentId) => ({
        kind: "create" as const,
        environmentId,
        bot: bot({ projectId: ProjectId.make(`project-${environmentId}`) }),
        triggers: [{ trigger: interval, match: "hourly" }],
      })),
    }).plan;
    expect(local.hosts.map((host) => host.botId)).toEqual(["scout", "scout"]);
    const createBot = local.hosts[1]!.steps[0]!.step;
    expect(createBot.type === "createBot" && createBot.bot.projectId).toBe("project-env-b");
    const localTriggers = local.hosts.map((host) => host.steps[1]!.key);
    expect(new Set(localTriggers).size).toBe(2);
    expect(local.hosts.every((host) => host.steps[1]!.match === undefined)).toBe(true);

    const mirrored = plan({
      hosts: [envA, envB].map((environmentId) => ({
        kind: "create" as const,
        environmentId,
        bot: bot({ cloudMode: "any" }),
        triggers: [{ trigger: interval, match: "hourly" }],
      })),
    }).plan;
    expect(mirrored.hosts.map((host) => host.steps[1]!.key)).toEqual([
      "trigger:trigger-1",
      "trigger:trigger-1",
    ]);
    const operations = mirrored.hosts.flatMap((host) => host.steps.map((s) => s.operationId));
    expect(new Set(operations).size).toBe(operations.length);
  });

  it("retains the reviewed Bot revision for trigger creates, edits and removals after restart", async () => {
    const reviewed = plan({
      hosts: [
        {
          kind: "triggers",
          environmentId: envA,
          botId: "scout",
          expectedBotRevision: 8,
          changes: [
            { type: "create", trigger: interval },
            {
              type: "update",
              triggerId: ScheduledTaskId.make("existing"),
              expectedRevision: 2,
              trigger: interval,
            },
            { type: "delete", triggerId: ScheduledTaskId.make("obsolete"), expectedRevision: 4 },
          ],
        },
      ],
    });
    const restored = decodeBotMutationProgress(
      encodeBotMutationProgress(startBotMutationProgress(reviewed.plan)),
    )!;
    const hosts = fakeHosts(() => "apply");
    await runBotMutationPlan(restored, {
      send: hosts.send,
      destinations: ready(envA),
      persist: async () => undefined,
    });
    expect(hosts.calls.map(({ input }) => input.step)).toMatchObject([
      { type: "upsertTrigger", expectedBotRevision: 8, expectedTriggerRevision: null },
      { type: "upsertTrigger", expectedBotRevision: 8, expectedTriggerRevision: 2 },
      { type: "deleteTrigger", expectedBotRevision: 8, expectedTriggerRevision: 4 },
    ]);
  });

  it("matches saved cloud IDs by key across reordered hosts and triggers", () => {
    const savedMirrorIds = new Map([
      ["first", ScheduledTaskId.make("first-id")],
      ["second", ScheduledTaskId.make("second-id")],
    ]);
    const corrected = plan({
      savedMirrorIds,
      hosts: [envC, envB].map((environmentId) => ({
        kind: "create",
        environmentId,
        bot: bot({ cloudMode: "any" }),
        triggers: (environmentId === envC ? ["second", "first"] : ["first", "second"]).map(
          (match) => ({ trigger: interval, match }),
        ),
      })),
    });
    expect(corrected.plan.hosts.map((host) => host.steps.slice(1).map((step) => step.key))).toEqual(
      [
        ["trigger:second-id", "trigger:first-id"],
        ["trigger:first-id", "trigger:second-id"],
      ],
    );
    const mismatch = planBotMutation(
      {
        planId: "correct",
        logicalBotId: "scout",
        savedMirrorIds,
        hosts: [
          {
            kind: "triggers",
            environmentId: envB,
            botId: "scout",
            cloudMode: "any",
            changes: [
              {
                type: "update",
                match: "first",
                triggerId: ScheduledTaskId.make("other"),
                expectedRevision: 1,
                trigger: interval,
              },
            ],
          },
        ],
      },
      ids(),
    );
    expect(mismatch).toMatchObject({
      ok: false,
      issues: [{ type: "mirror_mismatch", match: "first" }],
    });
  });

  it("adds a host to a cloud-any mirror under the existing trigger id", () => {
    const { plan: added } = plan({
      hosts: [
        {
          kind: "triggers",
          environmentId: envA,
          botId: "scout",
          cloudMode: "any",
          changes: [
            {
              type: "update",
              triggerId: ScheduledTaskId.make("cloud-1"),
              expectedRevision: 4,
              trigger: interval,
              match: "hourly",
            },
          ],
        },
        {
          kind: "triggers",
          environmentId: envB,
          botId: "scout",
          cloudMode: "any",
          changes: [{ type: "create", trigger: interval, match: "hourly" }],
        },
      ],
    });
    expect(added.hosts[1]!.steps[0]!.step).toMatchObject({
      type: "upsertTrigger",
      triggerId: "cloud-1",
      expectedTriggerRevision: null,
    });
  });

  it("refuses mismatched or unmatched mirrors and never copies a secret across hosts", () => {
    const mirror = (secrets: (string | undefined)[]) =>
      planBotMutation(
        {
          planId: "p",
          logicalBotId: "scout",
          hosts: secrets.map((secret, index) => ({
            kind: "create" as const,
            environmentId: [envA, envB, envC][index]!,
            bot: bot({ cloudMode: "any" }),
            triggers: [
              { trigger: signedWebhook(secret === undefined ? {} : { secret }), match: "hook" },
            ],
          })),
        },
        ids(),
      );
    expect(mirror([SECRET, "other-secret"])).toMatchObject({
      ok: false,
      issues: [{ type: "mirror_mismatch", match: "hook", environmentIds: [envA, envB] }],
    });
    expect(mirror([SECRET, undefined])).toMatchObject({
      ok: false,
      issues: [{ type: "mirror_mismatch" }],
    });
    const same = mirror([SECRET, SECRET]);
    expect(same.ok && [...same.credentials.values()]).toEqual([
      { secret: SECRET },
      { secret: SECRET },
    ]);

    expect(
      planBotMutation(
        {
          planId: "p",
          logicalBotId: "scout",
          hosts: [
            {
              kind: "create",
              environmentId: envA,
              bot: bot({ cloudMode: "any" }),
              triggers: [{ trigger: interval }],
            },
          ],
        },
        ids(),
      ),
    ).toEqual({ ok: false, issues: [{ type: "mirror_unmatched", environmentId: envA }] });
  });

  it("plans only listed changes and removes exactly the chosen installation", () => {
    const { plan: removal } = plan({
      hosts: [{ kind: "remove", environmentId: envA, botId: "scout", expectedRevision: 7 }],
    });
    expect(removal.hosts).toEqual([
      {
        environmentId: envA,
        botId: "scout",
        cloudAny: false,
        steps: [
          {
            key: "bot",
            operationId: "op-1",
            credential: false,
            step: { type: "deleteBot", botId: "scout", expectedRevision: 7 },
          },
        ],
      },
    ]);
    expect(
      planBotMutation(
        {
          planId: "p",
          logicalBotId: "scout",
          hosts: [{ kind: "triggers", environmentId: envA, botId: "scout", changes: [] }],
        },
        ids(),
      ),
    ).toEqual({ ok: false, issues: [{ type: "empty" }] });
  });
});

describe("runBotMutationPlan", () => {
  const createABC = () =>
    plan({
      hosts: [envA, envB, envC].map((environmentId) => ({
        kind: "create" as const,
        environmentId,
        bot: bot(),
        triggers: [{ trigger: interval }, { trigger: { ...interval, title: "Second" } }],
      })),
    });

  it("A applies, B refuses, C saves the Bot and fails one trigger; a retry sends nothing new", async () => {
    const { plan: created } = createABC();
    const hosts = fakeHosts((environmentId, input) => {
      if (environmentId === envB) return rejected(input);
      if (
        environmentId === envC &&
        input.step.type === "upsertTrigger" &&
        input.operationId === "op-8"
      )
        return conflict(input);
      return "apply";
    });
    const { storage } = memoryStorage();
    const persist = botMutationPersister(storage);
    const first = (
      await runBotMutationPlan(startBotMutationProgress(created), {
        send: hosts.send,
        destinations: ready(envA, envB, envC),
        persist,
      })
    ).progress;

    expect(states(first)).toEqual({
      [envA]: [
        ["bot", "applied"],
        ["trigger:trigger-1", "applied"],
        ["trigger:trigger-2", "applied"],
      ],
      [envB]: [
        ["bot", "rejected"],
        ["trigger:trigger-3", "blocked"],
        ["trigger:trigger-4", "blocked"],
      ],
      [envC]: [
        ["bot", "applied"],
        ["trigger:trigger-5", "conflict"],
        ["trigger:trigger-6", "applied"],
      ],
    });
    expect(hosts.calls.filter(({ environmentId }) => environmentId === envB)).toHaveLength(1);
    const view = botMutationView(first, ready(envA, envB, envC));
    expect(view).toMatchObject({ complete: false, needsReview: true, retryable: false });

    const again = (
      await runBotMutationPlan(first, {
        send: hosts.send,
        destinations: ready(envA, envB, envC),
        persist,
      })
    ).progress;
    expect(hosts.calls).toHaveLength(7);
    expect(again.records).toEqual(first.records);
  });

  it("holds children on an incomplete create receipt and waits for exact trigger receipts", async () => {
    const { plan } = createABC();
    const { progress } = await runBotMutationPlan(startBotMutationProgress(plan), {
      destinations: ready(envA, envB),
      persist: async () => undefined,
      send: async (environmentId, input) => {
        const result = applied(input);
        if (environmentId === envA) {
          if (result.status !== "applied") return result;
          const { botRevision: _revision, ...rest } = result;
          return rest;
        }
        const { triggerId: _triggerId, ...rest } = result;
        return rest;
      },
    });
    expect(states(progress)[envA]).toEqual([
      ["bot", "uncertain"],
      ["trigger:trigger-1", "pending"],
      ["trigger:trigger-2", "pending"],
    ]);
    expect(states(progress)[envB]).toEqual([
      ["bot", "applied"],
      ["trigger:trigger-3", "uncertain"],
      ["trigger:trigger-4", "pending"],
    ]);
  });

  it("pins child writes to the original create receipt across a restart", async () => {
    const { plan } = createABC();
    const { storage } = memoryStorage();
    const sent: BotMutationInput[] = [];
    const options = {
      destinations: ready(envA),
      persist: botMutationPersister(storage),
      send: async (_environmentId: EnvironmentId, input: BotMutationInput) => {
        if (input.step.type === "createBot") return { ...applied(input), botRevision: 7 };
        sent.push(input);
        if (sent.length === 1) throw new Error("Lost reply");
        return applied(input);
      },
    };
    await runBotMutationPlan(startBotMutationProgress(plan), options);
    const { progress } = await loadBotMutations(storage);
    await runBotMutationPlan(progress[0]!, options);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    for (const input of sent) expect(input.step).toMatchObject({ expectedBotRevision: 7 });
  });

  it("after a lost reply and a restart, resends only unresolved steps with their operations", async () => {
    const { plan: created } = createABC();
    let lost = false;
    const hosts = fakeHosts((environmentId, input) => {
      if (environmentId === envB && input.step.type === "createBot") return "throw";
      if (environmentId === envC && input.step.type === "upsertTrigger" && !lost) {
        lost = true;
        return "lose";
      }
      return "apply";
    });
    const { storage, entries } = memoryStorage();
    const first = (
      await runBotMutationPlan(startBotMutationProgress(created), {
        send: hosts.send,
        destinations: ready(envA, envB, envC),
        persist: botMutationPersister(storage),
      })
    ).progress;
    expect(states(first)[envB]).toEqual([
      ["bot", "uncertain"],
      ["trigger:trigger-3", "pending"],
      ["trigger:trigger-4", "pending"],
    ]);
    expect(states(first)[envC]).toEqual([
      ["bot", "applied"],
      ["trigger:trigger-5", "uncertain"],
      ["trigger:trigger-6", "pending"],
    ]);
    expect(hosts.writes()).toBe(5);

    // Restart: only what storage holds survives.
    const { progress: recovered, invalid } = await loadBotMutations(storage);
    expect(invalid).toEqual([]);
    expect(entries.size).toBe(1);
    const healed = fakeHosts(() => "apply");
    const second = (
      await runBotMutationPlan(recovered[0]!, {
        send: async (environmentId, input) =>
          environmentId === envC
            ? hosts.send(environmentId, input)
            : healed.send(environmentId, input),
        destinations: ready(envA, envB, envC),
        persist: botMutationPersister(storage),
      })
    ).progress;

    const resent = [...healed.calls, ...hosts.calls.slice(6)].map(
      ({ environmentId, input }) => `${environmentId}:${input.operationId}`,
    );
    expect(resent.sort()).toEqual(
      ["env-b:op-4", "env-b:op-5", "env-b:op-6", "env-c:op-8", "env-c:op-9"].sort(),
    );
    const replay = second.records.get("op-8");
    expect(replay?.status === "answered" && replay.result).toMatchObject({
      status: "applied",
      replayed: true,
    });
    expect(hosts.writes()).toBe(6);
    expect(botMutationView(second, ready(envA, envB, envC)).complete).toBe(true);
  });

  it("holds unreachable, out-of-scope, denied and old hosts while others proceed", async () => {
    const { plan: created } = createABC();
    const hosts = fakeHosts(() => "apply");
    const destinations: BotMutationDestination[] = [
      { environmentId: envA, connected: true, canMutate: false, mutationVersion: 1 },
      botMutationDestination({
        environmentId: envB,
        connected: true,
        canMutate: true,
        catalog: { tasks: [] },
      }),
    ];
    const progress = (
      await runBotMutationPlan(startBotMutationProgress(created), {
        send: hosts.send,
        destinations,
        persist: async () => undefined,
      })
    ).progress;
    expect(hosts.calls).toEqual([]);
    const view = botMutationView(progress, destinations);
    expect(view.hosts.map((host) => host.steps[0]!.state)).toEqual([
      { kind: "pending", hold: "denied" },
      { kind: "pending", hold: "unsupported" },
      { kind: "pending", hold: "unavailable" },
    ]);
    expect(view.hosts[2]!.steps[1]!.state).toEqual({ kind: "pending", hold: "unavailable" });

    const back = (
      await runBotMutationPlan(progress, {
        send: hosts.send,
        destinations: ready(envC),
        persist: async () => undefined,
      })
    ).progress;
    expect(hosts.calls.every(({ environmentId }) => environmentId === envC)).toBe(true);
    expect(states(back, ready(envC))[envC]!.every(([, kind]) => kind === "applied")).toBe(true);
  });

  it("settles an already absent Bot without hiding a refusal on another host", async () => {
    const check = async (includeRefusal: boolean) => {
      const removal = plan({
        hosts: (includeRefusal ? [envA, envB] : [envA]).map((environmentId) => ({
          kind: "remove",
          environmentId,
          botId: "scout",
          expectedRevision: 1,
        })),
      });
      const { progress } = await runBotMutationPlan(startBotMutationProgress(removal.plan), {
        destinations: ready(envA, envB),
        persist: async () => undefined,
        send: async (id, input) =>
          id === envA
            ? {
                version: 1,
                operationId: input.operationId,
                step: "deleteBot",
                botId: "scout",
                status: "rejected",
                reason: "not_found",
                target: "bot",
                message: "Gone",
              }
            : rejected(input),
      });
      return botMutationView(progress, ready(envA, envB));
    };
    expect(await check(false)).toMatchObject({ complete: true, needsReview: false });
    expect(await check(true)).toMatchObject({ complete: false, needsReview: true });
  });

  it("removes only the chosen installation with its expected revision", async () => {
    const { plan: removal } = plan({
      hosts: [{ kind: "remove", environmentId: envB, botId: "scout", expectedRevision: 7 }],
    });
    const hosts = fakeHosts(() => "apply");
    await runBotMutationPlan(startBotMutationProgress(removal), {
      send: hosts.send,
      destinations: ready(envA, envB, envC),
      persist: async () => undefined,
    });
    expect(hosts.calls).toEqual([
      {
        environmentId: envB,
        input: {
          version: 1,
          operationId: "op-1",
          step: { type: "deleteBot", botId: "scout", expectedRevision: 7 },
        },
      },
    ]);
  });

  it("persists before sending, and sends nothing when that save fails", async () => {
    const { plan: removal } = plan({
      hosts: [{ kind: "remove", environmentId: envA, botId: "scout", expectedRevision: 2 }],
    });
    const hosts = fakeHosts(() => "apply");
    const persisted: string[] = [];
    const run = await runBotMutationPlan(startBotMutationProgress(removal), {
      send: async (environmentId, input) => {
        expect(persisted.at(-1)).toContain('"sent"');
        return hosts.send(environmentId, input);
      },
      destinations: ready(envA),
      persist: async (progress) => {
        persisted.push(encodeBotMutationProgress(progress));
      },
    });
    expect(run.saved).toBe(true);
    expect(persisted).toHaveLength(2);
    expect(decodeBotMutationProgress(persisted[1]!)?.records.get("op-1")?.status).toBe("answered");

    const failing = fakeHosts(() => "apply");
    const unsaved = await runBotMutationPlan(startBotMutationProgress(removal), {
      send: failing.send,
      destinations: ready(envA),
      persist: async () => {
        throw new Error("disk full");
      },
    });
    expect(unsaved.saved).toBe(false);
    expect(unsaved.progress.records.size).toBe(0);
    expect(failing.calls).toEqual([]);
  });

  it("leaves a step uncertain when the answer names another operation", async () => {
    const { plan: removal } = plan({
      hosts: [{ kind: "remove", environmentId: envA, botId: "scout", expectedRevision: 2 }],
    });
    const progress = (
      await runBotMutationPlan(startBotMutationProgress(removal), {
        send: async (_environmentId, input) => applied({ ...input, operationId: "someone-else" }),
        destinations: ready(envA),
        persist: async () => undefined,
      })
    ).progress;
    expect(states(progress, ready(envA))[envA]).toEqual([["bot", "uncertain"]]);
  });
});

describe("botConflictRevisions", () => {
  it("reads only this host's Bot conflicts on its own trigger writes, newest first", () => {
    const corrected = plan({
      hosts: [envA, envB, envC].map((environmentId) => ({
        kind: "triggers" as const,
        environmentId,
        botId: "scout",
        expectedBotRevision: 1,
        changes: [0, 1, 2].map((index) => ({
          type: "create" as const,
          trigger: { ...interval, title: `T${index}` },
        })),
      })),
    }).plan;
    const input = (host: number, step: number): BotMutationInput => ({
      version: 1,
      operationId: corrected.hosts[host]!.steps[step]!.operationId,
      step: corrected.hosts[host]!.steps[step]!.step,
    });
    const onBot = (host: number, step: number, currentRevision: number): BotMutationResult => ({
      ...(conflict(input(host, step)) as Extract<BotMutationResult, { status: "conflict" }>),
      target: "bot",
      expectedRevision: 1,
      currentRevision,
    });
    const answered = (result: BotMutationResult) => ({ status: "answered" as const, result });
    const records = new Map<string, BotMutationRecord>([
      [input(0, 0).operationId, answered(onBot(0, 0, 6))],
      [input(0, 1).operationId, answered(onBot(0, 1, 4))],
      [input(0, 2).operationId, answered(rejected(input(0, 2)))],
      [input(1, 0).operationId, answered(conflict(input(1, 0)))],
      [input(1, 1).operationId, answered({ ...onBot(1, 1, 9), botId: "other" })],
      [input(1, 2).operationId, answered({ ...onBot(1, 2, 9), operationId: "op-foreign" })],
      [input(2, 0).operationId, { status: "sent" as const }],
    ]);
    expect([...botConflictRevisions({ plan: corrected, records })]).toEqual([[envA, 6]]);
  });
});

describe("credentials", () => {
  const signedPlan = () =>
    plan({
      hosts: [
        {
          kind: "triggers",
          environmentId: envA,
          botId: "scout",
          changes: [{ type: "create", trigger: signedWebhook({ secret: SECRET }) }],
        },
        {
          kind: "triggers",
          environmentId: envB,
          botId: "scout",
          changes: [
            {
              type: "create",
              trigger: signedWebhook({ secretRef: SecretRef.make("ref-b-123") }),
            },
          ],
        },
      ],
    });

  it("never stores a secret or secret ref, and redacts one echoed in a refusal", async () => {
    const { plan: signed, credentials } = signedPlan();
    expect(JSON.stringify(signed)).not.toContain(SECRET);
    expect(JSON.stringify(signed)).not.toContain("ref-b-123");
    const hosts = fakeHosts((environmentId, input) =>
      environmentId === envA ? rejected(input, `Secret ${SECRET} is too weak.`) : "apply",
    );
    const { storage, writes } = memoryStorage();
    const progress = (
      await runBotMutationPlan(startBotMutationProgress(signed), {
        send: hosts.send,
        destinations: ready(envA, envB),
        credentials,
        persist: botMutationPersister(storage),
      })
    ).progress;
    expect(hosts.calls.map(({ input }) => input.step)).toMatchObject([
      { trigger: { schedule: { signature: { secret: SECRET } } } },
      { trigger: { schedule: { signature: { secretRef: "ref-b-123" } } } },
    ]);
    expect(writes.length).toBeGreaterThan(0);
    for (const text of writes) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("ref-b-123");
    }
    const refusal = progress.records.get("op-1");
    expect(refusal?.status === "answered" && refusal.result).toMatchObject({
      message: "Secret [redacted] is too weak.",
    });
  });

  it("holds a signed step after restart until its own destination's credential is entered", async () => {
    const { plan: signed } = signedPlan();
    const hosts = fakeHosts(() => "apply");
    const restarted = startBotMutationProgress(signed);
    const held = (
      await runBotMutationPlan(restarted, {
        send: hosts.send,
        destinations: ready(envA, envB),
        persist: async () => undefined,
      })
    ).progress;
    expect(hosts.calls).toEqual([]);
    expect(botMutationView(held, ready(envA, envB)).hosts.map((h) => h.steps[0]!.state)).toEqual([
      { kind: "pending", hold: "needs_credential" },
      { kind: "pending", hold: "needs_credential" },
    ]);

    const onlyA: BotMutationCredentials = new Map([["op-1", { secret: SECRET }]]);
    await runBotMutationPlan(held, {
      send: hosts.send,
      destinations: ready(envA, envB),
      credentials: onlyA,
      persist: async () => undefined,
    });
    expect(hosts.calls.map(({ environmentId }) => environmentId)).toEqual([envA]);
  });

  it("holds cloud-any mirrors whose re-entered secrets differ", async () => {
    const { plan: mirrored } = plan({
      hosts: [envA, envB].map((environmentId) => ({
        kind: "create" as const,
        environmentId,
        bot: bot({ cloudMode: "any" }),
        triggers: [{ trigger: signedWebhook({ secret: SECRET }), match: "hook" }],
      })),
    });
    const hosts = fakeHosts(() => "apply");
    const credentials: BotMutationCredentials = new Map([
      ["op-2", { secret: SECRET }],
      ["op-4", { secret: "typo" }],
    ]);
    const progress = (
      await runBotMutationPlan(startBotMutationProgress(mirrored), {
        send: hosts.send,
        destinations: ready(envA, envB),
        credentials,
        persist: async () => undefined,
      })
    ).progress;
    expect(hosts.calls.map(({ input }) => input.step.type)).toEqual(["createBot", "createBot"]);
    const view = botMutationView(progress, ready(envA, envB), credentials);
    expect(view.hosts.map((host) => host.steps[0]!.state)).toMatchObject([
      { kind: "applied", cloud: "unverified" },
      { kind: "applied", cloud: "unverified" },
    ]);
    expect(view.hosts.map((host) => host.steps[1]!.state)).toEqual([
      { kind: "pending", hold: "mirror_mismatch" },
      { kind: "pending", hold: "mirror_mismatch" },
    ]);
  });
});

describe("decodeBotMutationProgress", () => {
  const sample = (): BotMutationProgress => {
    const { plan: created } = plan({
      hosts: [
        { kind: "create", environmentId: envA, bot: bot(), triggers: [{ trigger: interval }] },
      ],
    });
    const records = new Map([
      [
        "op-1",
        {
          status: "answered" as const,
          result: applied({
            version: 1,
            operationId: "op-1",
            step: created.hosts[0]!.steps[0]!.step,
          }),
        },
      ],
      ["op-2", { status: "sent" as const }],
    ]);
    return { plan: created, records };
  };

  it("round-trips progress", () => {
    const progress = sample();
    expect(decodeBotMutationProgress(encodeBotMutationProgress(progress))).toEqual(progress);
  });

  it("refuses anything it would not have written", () => {
    const text = encodeBotMutationProgress(sample());
    const edit = (change: (value: { plan: BotMutationPlan; records: unknown[] }) => void) => {
      const value = JSON.parse(text);
      change(value);
      return decodeBotMutationProgress(JSON.stringify(value));
    };
    expect(decodeBotMutationProgress("not json")).toBeNull();
    expect(edit((value) => Object.assign(value, { extra: true }))).toBeNull();
    expect(edit((value) => value.records.push(["op-9", { status: "sent" }]))).toBeNull();
    expect(
      edit((value) => {
        (value.records[0] as [string, { result: { botId: string } }])[1].result.botId = "other";
      }),
    ).toBeNull();
    expect(
      edit((value) => {
        const host = value.plan.hosts[0]!;
        (host.steps as unknown[]).push({
          key: "trigger:trigger-9",
          operationId: "op-3",
          credential: true,
          step: {
            type: "upsertTrigger",
            botId: "scout",
            triggerId: "trigger-9",
            expectedTriggerRevision: null,
            trigger: signedWebhook({ secret: SECRET }),
          },
        });
      }),
    ).toBeNull();
    expect(
      edit((value) => {
        (value.plan.hosts[0]!.steps[1] as { operationId: string }).operationId = "op-1";
      }),
    ).toBeNull();
  });
});
