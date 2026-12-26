import {
  botMutationView,
  decodeBotMutationProgress,
  encodeBotMutationProgress,
  planBotMutation,
  runBotMutationPlan,
  startBotMutationProgress,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import { createEmptyBotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationInput, BotMutationResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  applyNewBotProgress,
  newBotDraftFromProgress,
  newBotIssues,
  newBotRequest,
  newBotStepOrigins,
  putNewBotTrigger,
  removeNewBotTrigger,
  splitUnsavedNewBotTrigger,
  startNewBotDraft,
  toggleNewBotHost,
  updateNewBotHost,
  type NewBotCloudMode,
  type NewBotDraft,
  type NewBotHostContext,
} from "./botNewBot";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const NOW = Date.parse("2026-12-20T12:00:00.000Z");

const context = (environmentId: EnvironmentId): NewBotHostContext => ({
  environmentId,
  unavailable: null,
  cloud: true,
  offersOnce: true,
  offersThreadModes: true,
  webhookDenial: undefined,
  timeZone: "America/New_York",
  runtimeMode: "approval-required",
  projectIds: new Set([`project-${environmentId}`]),
});
const contexts = new Map([envA, envB, envC].map((id) => [id, context(id)]));
const destinations: BotMutationDestination[] = [envA, envB, envC].map((environmentId) => ({
  environmentId,
  connected: true,
  canMutate: true,
  mutationVersion: 1,
}));

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "fallback" };

function draftOn(cloudMode: NewBotCloudMode = "local"): NewBotDraft {
  let draft: NewBotDraft = {
    ...startNewBotDraft("logical-scout"),
    name: "Scout",
    instructions: "Watch the queue",
    cloudMode,
  };
  for (const environmentId of [envA, envB, envC]) {
    draft = toggleNewBotHost(draft, environmentId);
    draft = updateNewBotHost(draft, environmentId, (host) => ({
      ...host,
      projectId: ProjectId.make(`project-${environmentId}`),
      modelSelection: {
        instanceId: ProviderInstanceId.make(`codex-${environmentId}`),
        model: "gpt-test",
      },
      ...(environmentId === envB ? { fallbackModelSelection: fallback } : {}),
    }));
  }
  const trigger = createEmptyBotTriggerDraft(() => "trigger-hourly", { nowMs: NOW });
  return putNewBotTrigger(draft, {
    key: trigger.id,
    draft: { ...trigger, intervalAmount: "1", intervalUnit: "hours" },
    hosts: [envA, envB, envC],
    secrets: {},
  });
}

function plan(draft: NewBotDraft, visible = contexts) {
  const built = newBotRequest(draft, visible, {
    planId: nextId("plan"),
    title: () => "Hourly",
    newOperationId: () => nextId("op"),
    newTriggerId: () => ScheduledTaskId.make(nextId("trigger")),
  });
  if (built === null) throw new Error("request not built");
  const planned = planBotMutation(built.request, built.ids);
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  const origins = newBotStepOrigins(planned.plan, built.origins);
  if (origins === null) throw new Error("origins not matched");
  return { plan: planned.plan, credentials: planned.credentials, origins };
}

const answer = (input: BotMutationInput, outcome: "applied" | "refused"): BotMutationResult => {
  const base = {
    version: 1,
    operationId: input.operationId,
    step: input.step.type,
    botId: input.step.type === "createBot" ? input.step.bot.id : input.step.botId,
    ...(input.step.type === "upsertTrigger" || input.step.type === "deleteTrigger"
      ? { triggerId: input.step.triggerId }
      : {}),
  };
  return outcome === "applied"
    ? {
        ...base,
        status: "applied",
        botRevision: 7,
        triggerRevision: 1,
        appliedAt: "2026-12-20T12:00:00.000Z",
        replayed: false,
      }
    : { ...base, status: "rejected", reason: "refused", message: "Refused by policy." };
};

describe("New Bot across environments", () => {
  it("creates each Bot from its own settings and resends only what a refusal left out", async () => {
    let draft = draftOn();
    const first = plan(draft);
    const createdOn = (environmentId: EnvironmentId) =>
      first.plan.hosts.find((host) => host.environmentId === environmentId)!.steps[0]!.step;
    // Each host carries its own project and model, under one logical id.
    expect(createdOn(envA)).toMatchObject({
      type: "createBot",
      bot: { id: "logical-scout", projectId: "project-env-a" },
    });
    expect(createdOn(envB)).toMatchObject({ bot: { fallbackModelSelection: fallback } });
    expect(createdOn(envC)).toMatchObject({ bot: { projectId: "project-env-c" } });
    expect(createdOn(envC)).not.toHaveProperty("bot.fallbackModelSelection");
    // Local triggers get their own id on each host.
    const triggerIds = first.plan.hosts.map(
      (host) => (host.steps[1]!.step as { triggerId: string }).triggerId,
    );
    expect(new Set(triggerIds).size).toBe(3);

    const sent: BotMutationInput[] = [];
    const run = await runBotMutationPlan(startBotMutationProgress(first.plan), {
      destinations,
      credentials: first.credentials,
      persist: async () => undefined,
      send: async (environmentId, input) => {
        sent.push(input);
        if (environmentId === envB && input.step.type === "createBot")
          return answer(input, "refused");
        if (environmentId === envC && input.step.type === "upsertTrigger")
          return answer(input, "refused");
        return answer(input, "applied");
      },
    });
    // B's trigger was never sent after its Bot was refused.
    expect(sent.filter((input) => input.step.type === "upsertTrigger")).toHaveLength(2);
    const view = botMutationView(run.progress, destinations, first.credentials);
    expect(view.needsReview).toBe(true);
    expect(view.hosts.find((host) => host.environmentId === envB)!.steps[1]!.state.kind).toBe(
      "blocked",
    );

    draft = applyNewBotProgress(draft, run.progress, first.origins);
    expect(draft.hosts.map((host) => [host.environmentId, host.created])).toEqual([
      [envA, true],
      [envB, false],
      [envC, true],
    ]);
    expect(Object.keys(draft.triggers[0]!.saved)).toEqual([envA]);

    // The correction recreates nothing that was saved: A is done, C only gets its trigger.
    const visible = new Map(contexts);
    visible.delete(envA);
    expect(newBotIssues(draft, visible, NOW)).toEqual([]);
    const second = plan(draft, visible);
    expect(second.plan.hosts.map((host) => host.environmentId)).toEqual([envB, envC]);
    expect(second.plan.hosts[0]!.steps.map((step) => step.step.type)).toEqual([
      "createBot",
      "upsertTrigger",
    ]);
    expect(second.plan.hosts[1]!.steps.map((step) => step.step.type)).toEqual(["upsertTrigger"]);
    expect(second.plan.hosts[1]!.steps[0]!.step).toMatchObject({ expectedBotRevision: 7 });
    const firstOperations = new Set(
      first.plan.hosts.flatMap((host) => host.steps.map((step) => step.operationId)),
    );
    for (const host of second.plan.hosts)
      for (const step of host.steps) expect(firstOperations.has(step.operationId)).toBe(false);
  });

  it("pins later corrections to a changed Bot's reported revision, live and after a restart", async () => {
    const runOn = async (
      planned: ReturnType<typeof plan>,
      decide: (environmentId: EnvironmentId, input: BotMutationInput) => BotMutationResult,
    ) =>
      (
        await runBotMutationPlan(startBotMutationProgress(planned.plan), {
          destinations,
          credentials: planned.credentials,
          persist: async () => undefined,
          send: async (environmentId, input) => decide(environmentId, input),
        })
      ).progress;
    const restart = (progress: Awaited<ReturnType<typeof runOn>>) =>
      newBotDraftFromProgress(decodeBotMutationProgress(encodeBotMutationProgress(progress))!, {
        name: "Scout",
        cloudMode: "local",
      })!;
    const botConflict = (input: BotMutationInput): BotMutationResult => {
      const base = answer(input, "refused");
      if (base.status !== "rejected") throw new Error("expected a refusal");
      const { reason: _reason, message: _message, ...rest } = base;
      return {
        ...rest,
        status: "conflict",
        target: "bot",
        expectedRevision: 7,
        currentRevision: 9,
      };
    };
    const pinned = (planned: ReturnType<typeof plan>) =>
      planned.plan.hosts.map((host) => [host.environmentId, host.steps[0]!.step]);

    const samePlan = plan(draftOn());
    const conflictAtCreation = await runOn(samePlan, (environmentId, input) =>
      environmentId === envA && input.step.type === "upsertTrigger"
        ? botConflict(input)
        : answer(input, "applied"),
    );
    for (const corrected of [
      applyNewBotProgress(draftOn(), conflictAtCreation, samePlan.origins),
      restart(conflictAtCreation),
    ]) {
      expect(pinned(plan(corrected))).toMatchObject([[envA, { expectedBotRevision: 9 }]]);
    }

    const first = plan(draftOn());
    const created = await runOn(first, (environmentId, input) =>
      environmentId === envA && input.step.type === "upsertTrigger"
        ? answer(input, "refused")
        : answer(input, "applied"),
    );
    const live = applyNewBotProgress(draftOn(), created, first.origins);
    const second = plan(live);
    expect(pinned(second)).toMatchObject([[envA, { expectedBotRevision: 7 }]]);
    const conflicted = await runOn(second, (_, input) => botConflict(input));

    const third = plan(applyNewBotProgress(live, conflicted, second.origins));
    expect(pinned(third)).toMatchObject([[envA, { expectedBotRevision: 9 }]]);
    expect(pinned(plan(restart(conflicted)))).toMatchObject([[envA, { expectedBotRevision: 9 }]]);
    const refusedAgain = await runOn(third, (_, input) => answer(input, "refused"));
    const fourth = plan(restart(refusedAgain));
    expect(pinned(fourth)).toMatchObject([[envA, { expectedBotRevision: 9 }]]);

    const steps = [second, third, fourth].map((planned) => planned.plan.hosts[0]!.steps[0]!);
    expect(new Set(steps.map((step) => step.operationId)).size).toBe(3);
    expect(new Set(steps.map((step) => (step.step as { triggerId: string }).triggerId)).size).toBe(
      3,
    );
  });

  it("keeps each environment's signing secret to itself and out of the plan", () => {
    let draft = draftOn();
    const hook = createEmptyBotTriggerDraft(() => "trigger-hook", { nowMs: NOW, mode: "webhook" });
    draft = putNewBotTrigger(draft, {
      key: hook.id,
      draft: { ...hook, signatureEnabled: true, signatureTouched: true },
      hosts: [envA, envB],
      secrets: { [envA]: "secret-a", [envB]: "secret-b" },
    });
    expect(newBotIssues(draft, contexts, NOW)).toEqual([]);
    const { plan: frozen, credentials } = plan(draft);
    expect(JSON.stringify(frozen)).not.toContain("secret-");
    const byHost = (environmentId: EnvironmentId) =>
      frozen.hosts
        .find((host) => host.environmentId === environmentId)!
        .steps.find((step) => step.credential)!;
    expect(credentials.get(byHost(envA).operationId)).toEqual({ secret: "secret-a" });
    expect(credentials.get(byHost(envB).operationId)).toEqual({ secret: "secret-b" });
    expect(frozen.hosts.find((host) => host.environmentId === envC)!.steps).toHaveLength(2);

    // A missing secret on one host is an issue for that host, never filled from another.
    const missing = putNewBotTrigger(draft, {
      ...draft.triggers[1]!,
      secrets: { [envA]: "secret-a" },
    });
    expect(newBotIssues(missing, contexts, NOW)).toEqual([
      { type: "secret", key: hook.id, environmentId: envB },
    ]);
  });

  it("keeps a saved cloud-any mirror's id when it is created on the remaining hosts", () => {
    const draft = draftOn("any");
    const first = plan(draft);
    const ids = first.plan.hosts.map(
      (host) => (host.steps[1]!.step as { triggerId: string }).triggerId,
    );
    expect(new Set(ids).size).toBe(1);
    const progress = {
      plan: first.plan,
      records: new Map(
        first.plan.hosts.flatMap((host) =>
          host.environmentId === envA
            ? host.steps.map(
                (step) =>
                  [
                    step.operationId,
                    {
                      status: "answered" as const,
                      result: answer(
                        { version: 1, operationId: step.operationId, step: step.step },
                        "applied",
                      ),
                    },
                  ] as const,
              )
            : [],
        ),
      ),
    };
    const corrected = applyNewBotProgress(draft, progress, first.origins);
    expect(removeNewBotTrigger(corrected, corrected.triggers[0]!.key)).toBe(corrected);
    const second = plan(corrected);
    for (const host of second.plan.hosts)
      expect(host.steps.find((step) => step.step.type === "upsertTrigger")!.step).toMatchObject({
        triggerId: ids[0],
      });
  });

  it("splits a partly saved local trigger so only the waiting copies change", () => {
    const draft = draftOn();
    const first = plan(draft);
    const progress = {
      plan: first.plan,
      records: new Map(
        first.plan.hosts
          .filter((host) => host.environmentId === envA)
          .flatMap((host) =>
            host.steps.map(
              (step) =>
                [
                  step.operationId,
                  {
                    status: "answered" as const,
                    result: answer(
                      { version: 1, operationId: step.operationId, step: step.step },
                      "applied",
                    ),
                  },
                ] as const,
            ),
          ),
      ),
    };
    const saved = applyNewBotProgress(draft, progress, first.origins);
    const split = splitUnsavedNewBotTrigger(saved, "trigger-hourly", {
      newKey: () => "trigger-fix",
    });
    expect(split).not.toBeNull();
    const [original, copy] = split!.draft.triggers;
    expect(original!.hosts).toEqual([envA]);
    expect(copy).toMatchObject({ key: "trigger-fix", hosts: [envB, envC], saved: {} });
    expect(
      splitUnsavedNewBotTrigger({ ...saved, cloudMode: "any" }, "trigger-hourly", {
        newKey: () => "x",
      }),
    ).toBeNull();
  });

  it("names a host that cannot take the change instead of sending to it", () => {
    const offline = new Map(contexts);
    offline.set(envB, { ...context(envB), unavailable: "offline" });
    expect(newBotIssues(draftOn(), offline, NOW)).toEqual([
      { type: "host_unavailable", environmentId: envB },
    ]);
  });
});
