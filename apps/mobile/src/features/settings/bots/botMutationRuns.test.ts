import {
  botMutationView,
  decodeBotMutationProgress,
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
  type BotMutationPlan,
  type BotMutationStorage,
} from "@t3tools/client-runtime/bot-mutations";
import {
  createEmptyBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type {
  BotMutationInput,
  BotMutationResult,
  BotMutationStep,
} from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../../state/atom-registry";
import {
  botMutationsAtom,
  correctNewBotMutation,
  dropBotMutationEnvironment,
  readBotMutation,
  readNewBotSession,
  recoverBotMutations,
  runBotMutation,
  runExactHostTrigger,
  setBotMutationCredential,
  setBotMutationStorageForTests,
  setNewBotSession,
  startBotMutation,
  updateNewBotDraft,
} from "./botMutationRuns";
import {
  newBotDraftFromProgress,
  newBotIssues,
  newBotRequest,
  newBotStepOrigins,
  putNewBotTrigger,
  startNewBotDraft,
  toggleNewBotHost,
  updateNewBotHost,
  type NewBotCloudMode,
  type NewBotDraft,
  type NewBotHostContext,
} from "./botNewBot";

const envA = EnvironmentId.make("env-a");
const SECRET = "signing-secret-a";

function memoryStorage() {
  const files = new Map<string, string>();
  const storage: BotMutationStorage = {
    read: async (planId) => files.get(planId) ?? null,
    write: async (planId, text) => void files.set(planId, text),
    remove: async (planId) => void files.delete(planId),
    list: async () => [...files.keys()],
  };
  return { files, storage };
}

const destinations: BotMutationDestination[] = [
  { environmentId: envA, connected: true, canMutate: true, mutationVersion: 1 },
];

function signedPlan() {
  let sequence = 0;
  const planned = planBotMutation(
    {
      planId: "plan-1",
      logicalBotId: "logical-scout",
      hosts: [
        {
          kind: "create",
          environmentId: envA,
          bot: {
            id: "ignored",
            name: "Scout",
            description: "",
            instructions: "Watch",
            enabled: true,
            projectId: ProjectId.make("project"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            threadMode: "new_thread",
            scheduling: "disabled",
            limitMinutes: null,
          },
          triggers: [
            {
              trigger: {
                title: "Hook",
                prompt: "",
                enabled: true,
                schedule: {
                  type: "webhook",
                  signature: { header: "x-sig", encoding: "hex", prefix: "", secret: SECRET },
                },
              },
            },
          ],
        },
      ],
    },
    {
      newOperationId: () => `op-${++sequence}`,
      newTriggerId: () => ScheduledTaskId.make(`trigger-${++sequence}`),
    },
  );
  if (!planned.ok) throw new Error("plan failed");
  return planned;
}

const applied = (input: BotMutationInput): BotMutationResult => ({
  status: "applied",
  version: 1,
  operationId: input.operationId,
  step: input.step.type,
  botId: input.step.type === "createBot" ? input.step.bot.id : input.step.botId,
  ...(input.step.type === "upsertTrigger" ? { triggerId: input.step.triggerId } : {}),
  botRevision: 1,
  appliedAt: "2026-12-20T12:00:00.000Z",
  replayed: false,
});

describe("Bot change recovery on this device", () => {
  it("stores progress before sending, recovers it without secrets or sends, and clears it when done", async () => {
    const { files, storage } = memoryStorage();
    setBotMutationStorageForTests(storage);
    appAtomRegistry.set(botMutationsAtom, new Map());
    const planned = signedPlan();
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials);
    expect(files.size).toBe(0);

    // The host drops the connection after the Bot is created and before the trigger answers.
    const sent: string[] = [];
    await runBotMutation("plan-1", destinations, async (_environmentId, input) => {
      expect(files.has("plan-1")).toBe(true);
      sent.push(input.step.type);
      if (input.step.type === "upsertTrigger") throw new Error("connection lost");
      return applied(input);
    });
    expect(sent).toEqual(["createBot", "upsertTrigger"]);
    expect(files.get("plan-1")).not.toContain(SECRET);

    // A restart: memory is gone, the file is all that is left.
    appAtomRegistry.set(botMutationsAtom, new Map());
    setBotMutationStorageForTests(storage);
    await recoverBotMutations();
    const recovered = readBotMutation("plan-1")!;
    expect(recovered.recovered).toBe(true);
    expect(recovered.credentials.size).toBe(0);
    const view = botMutationView(recovered.progress, destinations, recovered.credentials);
    expect(view.hosts[0]!.steps.map((step) => step.state)).toMatchObject([
      { kind: "applied" },
      { kind: "uncertain", hold: "needs_credential" },
    ]);

    // Retry without the secret sends nothing; with it, only the unanswered trigger goes again.
    const retried: string[] = [];
    const send = async (_environmentId: EnvironmentId, input: BotMutationInput) => {
      retried.push(input.step.type);
      return applied(input);
    };
    await runBotMutation("plan-1", destinations, send);
    expect(retried).toEqual([]);
    const triggerOperation = recovered.progress.plan.hosts[0]!.steps[1]!.operationId;
    setBotMutationCredential("plan-1", triggerOperation, { secret: SECRET });
    await runBotMutation("plan-1", destinations, send);
    expect(retried).toEqual(["upsertTrigger"]);
    expect(files.has("plan-1")).toBe(false);
  });

  it("never sends to a host outside the current scope and drops files that do not decode", async () => {
    const { files, storage } = memoryStorage();
    files.set("broken", "{not json");
    setBotMutationStorageForTests(storage);
    appAtomRegistry.set(botMutationsAtom, new Map());
    await recoverBotMutations();
    expect(files.has("broken")).toBe(false);

    const planned = signedPlan();
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials);
    const sent: string[] = [];
    await runBotMutation("plan-1", [], async (_environmentId, input) => {
      sent.push(input.step.type);
      return applied(input);
    });
    expect(sent).toEqual([]);
    expect(files.has("plan-1")).toBe(true);
  });
});

const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const hosts = [envA, envB, envC];
const allDestinations: BotMutationDestination[] = hosts.map((environmentId) => ({
  environmentId,
  connected: true,
  canMutate: true,
  mutationVersion: 1,
}));
const contexts = new Map(
  hosts.map((environmentId): [EnvironmentId, NewBotHostContext] => [
    environmentId,
    {
      environmentId,
      unavailable: null,
      cloud: true,
      offersOnce: true,
      offersThreadModes: true,
      webhookDenial: undefined,
      timeZone: "America/New_York",
      runtimeMode: "approval-required",
      projectIds: new Set([`project-${environmentId}`]),
    },
  ]),
);
let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

function newBotOn(cloudMode: NewBotCloudMode, triggers: readonly BotTriggerDraft[]) {
  let draft: NewBotDraft = {
    ...startNewBotDraft("logical-scout"),
    name: "Scout",
    instructions: "Watch the queue",
    cloudMode,
  };
  for (const environmentId of hosts) {
    draft = toggleNewBotHost(draft, environmentId);
    draft = updateNewBotHost(draft, environmentId, (host) => ({
      ...host,
      projectId: ProjectId.make(`project-${environmentId}`),
      modelSelection: {
        instanceId: ProviderInstanceId.make(`codex-${environmentId}`),
        model: "gpt-test",
      },
    }));
  }
  for (const trigger of triggers)
    draft = putNewBotTrigger(draft, {
      key: trigger.id,
      draft: trigger,
      hosts,
      secrets: trigger.signatureEnabled ? Object.fromEntries(hosts.map((id) => [id, SECRET])) : {},
    });
  return draft;
}

function review(draft: NewBotDraft) {
  const built = newBotRequest(draft, contexts, {
    planId: nextId("plan"),
    title: (trigger) => trigger.draft.name,
    newOperationId: () => nextId("op"),
    newTriggerId: () => ScheduledTaskId.make(nextId("trigger")),
  });
  if (built === null) throw new Error("request not built");
  const planned = planBotMutation(built.request, built.ids);
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  const origins = newBotStepOrigins(planned.plan, built.origins);
  if (origins === null) throw new Error("origins not matched");
  return { ...planned, origins };
}

const answerAs = (
  input: BotMutationInput,
  status: "applied" | "refused",
  botRevision = 1,
): BotMutationResult => {
  const base = {
    version: 1,
    operationId: input.operationId,
    step: input.step.type,
    botId: input.step.type === "createBot" ? input.step.bot.id : input.step.botId,
    ...(input.step.type === "upsertTrigger" ? { triggerId: input.step.triggerId } : {}),
  };
  return status === "applied"
    ? {
        ...base,
        status: "applied",
        botRevision,
        triggerRevision: 1,
        appliedAt: "2026-12-20T12:00:00.000Z",
        replayed: false,
      }
    : { ...base, status: "rejected", reason: "refused", message: "Refused." };
};

const stepsOf = (plan: BotMutationPlan, environmentId: EnvironmentId) =>
  plan.hosts.find((host) => host.environmentId === environmentId)?.steps ?? [];
const definitionOf = (step: BotMutationStep) =>
  step.type === "upsertTrigger" ? step.trigger : undefined;

function restart(storage: BotMutationStorage) {
  appAtomRegistry.set(botMutationsAtom, new Map());
  setNewBotSession(null);
  setBotMutationStorageForTests(storage);
}

describe("Fixing refused New Bot steps after a restart", () => {
  it("rebuilds the correction from the stored plan when A succeeds, B is refused and C's trigger is refused", async () => {
    const { files, storage } = memoryStorage();
    restart(storage);
    const beat = {
      ...createEmptyBotTriggerDraft(() => "beat", { nowMs: NOW }),
      name: "Beat",
      intervalAmount: "1",
      intervalUnit: "hours" as const,
    };
    const hook = {
      ...createEmptyBotTriggerDraft(() => "hook", { nowMs: NOW, mode: "webhook" }),
      name: "Hook",
      signatureEnabled: true,
      signatureTouched: true,
      replayKey: "{{headers.x-delivery}}",
    };
    const draft = newBotOn("any", [beat, hook]);
    const first = review(draft);
    const { planId } = first.plan;
    startBotMutation(startBotMutationProgress(first.plan), first.credentials, first.origins);
    setNewBotSession({ draft, planId });
    await runBotMutation(planId, allDestinations, async (environmentId, input) => {
      if (environmentId === envB && input.step.type === "createBot")
        return answerAs(input, "refused");
      if (environmentId === envC && definitionOf(input.step)?.title === "Hook")
        return answerAs(input, "refused");
      return answerAs(input, "applied", environmentId === envA ? 4 : 9);
    });
    expect(files.get(planId)).not.toContain(SECRET);

    // The in-memory draft and its trigger links are gone; only the stored plan is left.
    restart(storage);
    await recoverBotMutations();
    expect(correctNewBotMutation(planId, { name: "", cloudMode: "local" })).toBe("opened");
    const rebuilt = readNewBotSession()!;
    expect(rebuilt.supersedes).toBe(planId);
    expect(rebuilt.draft).toMatchObject({ name: "Scout", cloudMode: "any" });
    expect(rebuilt.draft.hosts).toEqual([
      expect.objectContaining({ environmentId: envA, created: true, botRevision: 4 }),
      expect.objectContaining({
        environmentId: envB,
        created: false,
        projectId: "project-env-b",
        modelSelection: { instanceId: "codex-env-b", model: "gpt-test" },
      }),
      expect.objectContaining({ environmentId: envC, created: true, botRevision: 9 }),
    ]);
    const mirrorIdOf = (title: string) =>
      (
        stepsOf(first.plan, envA).find((step) => definitionOf(step.step)?.title === title)!
          .step as { triggerId: ScheduledTaskId }
      ).triggerId;
    expect(rebuilt.draft.triggers).toEqual([
      expect.objectContaining({
        hosts,
        mirrorId: mirrorIdOf("Beat"),
        saved: { [envA]: mirrorIdOf("Beat"), [envC]: mirrorIdOf("Beat") },
        secrets: {},
      }),
      expect.objectContaining({
        hosts,
        mirrorId: mirrorIdOf("Hook"),
        saved: { [envA]: mirrorIdOf("Hook") },
        secrets: {},
      }),
    ]);
    // Secrets are never recovered: each destination that still owes the signed trigger is asked.
    const hookKey = rebuilt.draft.triggers[1]!.key;
    expect(newBotIssues(rebuilt.draft, contexts, NOW)).toEqual([
      { type: "secret", key: hookKey, environmentId: envB },
      { type: "secret", key: hookKey, environmentId: envC },
    ]);

    // Another restart before the correction is saved still finds the stored plan.
    expect(files.has(planId)).toBe(true);
    restart(storage);
    await recoverBotMutations();
    expect(correctNewBotMutation(planId, { name: "", cloudMode: "local" })).toBe("opened");
    expect(readNewBotSession()!.draft).toEqual(rebuilt.draft);

    updateNewBotDraft((current) => ({
      ...current,
      triggers: current.triggers.map((trigger) =>
        trigger.key === hookKey
          ? { ...trigger, secrets: { [envB]: SECRET, [envC]: SECRET } }
          : trigger,
      ),
    }));
    const correctedDraft = readNewBotSession()!.draft;
    expect(newBotIssues(correctedDraft, contexts, NOW)).toEqual([]);
    const second = review(correctedDraft);
    expect(second.plan.hosts.map((host) => host.environmentId)).toEqual([envB, envC]);
    expect(stepsOf(second.plan, envB).map((step) => step.step)).toEqual([
      expect.objectContaining({ type: "createBot" }),
      expect.objectContaining({ triggerId: mirrorIdOf("Beat") }),
      expect.objectContaining({ triggerId: mirrorIdOf("Hook") }),
    ]);
    expect(stepsOf(second.plan, envC).map((step) => step.step)).toEqual([
      expect.objectContaining({ triggerId: mirrorIdOf("Hook"), expectedBotRevision: 9 }),
    ]);
    // The refused trigger is sent exactly as reviewed, never under an operation already used.
    expect(definitionOf(stepsOf(second.plan, envC)[0]!.step)).toEqual(
      definitionOf(stepsOf(first.plan, envC).find((step) => step.credential)!.step),
    );
    const used = new Set(
      first.plan.hosts.flatMap((host) => host.steps.map((step) => step.operationId)),
    );
    for (const host of second.plan.hosts)
      for (const step of host.steps) expect(used.has(step.operationId)).toBe(false);

    // Rebuilt from the correction itself, where A is no longer listed, mirrors keep their ids.
    const again = newBotDraftFromProgress(startBotMutationProgress(second.plan), {
      name: "Scout",
      cloudMode: "local",
    })!;
    const third = review({
      ...again,
      triggers: again.triggers.map((trigger) => ({
        ...trigger,
        secrets: { [envB]: SECRET, [envC]: SECRET },
      })),
    });
    expect(
      third.plan.hosts.flatMap((host) =>
        host.steps.flatMap(({ step }) => (step.type === "upsertTrigger" ? [step.triggerId] : [])),
      ),
    ).toEqual([mirrorIdOf("Beat"), mirrorIdOf("Hook"), mirrorIdOf("Hook")]);

    const session = readNewBotSession()!;
    startBotMutation(startBotMutationProgress(second.plan), second.credentials, second.origins);
    setNewBotSession({ ...session, planId: second.plan.planId });
    const sent: string[] = [];
    await runBotMutation(second.plan.planId, allDestinations, async (environmentId, input) => {
      sent.push(`${environmentId}:${input.step.type}`);
      return answerAs(input, "applied", 9);
    });
    // Hosts run in parallel; A and C's Bot are never sent again.
    expect(sent.toSorted()).toEqual([
      "env-b:createBot",
      "env-b:upsertTrigger",
      "env-b:upsertTrigger",
      "env-c:upsertTrigger",
    ]);
    // Storing the corrected plan retired the refused one.
    expect(files.has(planId)).toBe(false);
    expect(readBotMutation(planId)).toBeUndefined();
    expect(readNewBotSession()!.supersedes).toBeUndefined();
  });

  it("brings back every owed local trigger with its exact schedule, and never while a step is unanswered", async () => {
    const { storage } = memoryStorage();
    restart(storage);
    const empty = (id: string, mode: BotTriggerDraft["mode"]) =>
      createEmptyBotTriggerDraft(() => id, { nowMs: NOW, mode });
    const triggers = [
      { ...empty("fixed", "fixed"), name: "Weekdays", timeOfDay: "08:30", weekdays: [1, 3, 5] },
      { ...empty("once", "once"), name: "Launch", runAt: "2031-06-01T09:00" },
      {
        ...empty("event", "event"),
        name: "Release",
        eventName: "git.remote_ref.updated" as const,
        eventRef: "main",
        eventCooldownSeconds: "120",
        eventDelayAmount: "30",
        eventDelayUnit: "seconds" as const,
      },
      {
        ...empty("hook", "webhook"),
        name: "Hook",
        coalesceWindowSeconds: "60",
        coalesceKey: "{{headers.x-id}}",
      },
    ];
    const first = review(newBotOn("local", triggers));
    const { planId } = first.plan;
    startBotMutation(startBotMutationProgress(first.plan), first.credentials, first.origins);
    await runBotMutation(planId, allDestinations, async (environmentId, input) => {
      if (environmentId === envB && input.step.type === "createBot")
        return answerAs(input, "refused");
      if (environmentId === envC && input.step.type === "upsertTrigger")
        return answerAs(input, "refused");
      return answerAs(input, "applied", 5);
    });

    restart(storage);
    await recoverBotMutations();
    const recovered = readBotMutation(planId)!;
    // A step sent without an answer may have applied, so it is never replanned.
    const [unanswered] = stepsOf(recovered.progress.plan, envC);
    const records = new Map(recovered.progress.records);
    records.set(unanswered!.operationId, { status: "sent" });
    expect(
      newBotDraftFromProgress({ ...recovered.progress, records }, { name: "", cloudMode: "local" }),
    ).toBeNull();

    expect(correctNewBotMutation(planId, { name: "", cloudMode: "local" })).toBe("opened");
    const draft = readNewBotSession()!.draft;
    // Local copies keep their own identity: B's blocked and C's refused triggers are each owed.
    expect(draft.triggers).toHaveLength(12);
    expect(draft.triggers.filter((trigger) => Object.keys(trigger.saved).length > 0)).toHaveLength(
      4,
    );
    const second = review(draft);
    expect(second.plan.hosts.map((host) => host.environmentId)).toEqual([envB, envC]);
    for (const environmentId of [envB, envC])
      expect(
        stepsOf(second.plan, environmentId)
          .filter((step) => step.step.type === "upsertTrigger")
          .map((step) => definitionOf(step.step)),
      ).toEqual(
        stepsOf(first.plan, environmentId)
          .filter((step) => step.step.type === "upsertTrigger")
          .map((step) => definitionOf(step.step)),
      );
  });

  it("asks before replacing another unsaved New Bot draft", async () => {
    const { storage } = memoryStorage();
    restart(storage);
    const first = review(newBotOn("local", []));
    startBotMutation(startBotMutationProgress(first.plan), first.credentials, first.origins);
    await runBotMutation(first.plan.planId, allDestinations, async (environmentId, input) =>
      answerAs(input, environmentId === envB ? "refused" : "applied", 2),
    );
    restart(storage);
    await recoverBotMutations();
    const other = { ...startNewBotDraft("logical-other"), name: "Other" };
    setNewBotSession({ draft: other, planId: null });
    const fallback = { name: "", cloudMode: "local" as const };
    expect(correctNewBotMutation(first.plan.planId, fallback)).toBe("draft_open");
    expect(readNewBotSession()!.draft).toBe(other);
    expect(correctNewBotMutation(first.plan.planId, fallback, { replace: true })).toBe("opened");
    expect(readNewBotSession()!.draft.logicalBotId).toBe("logical-scout");
  });
});

describe("Removing an environment from unfinished Bot changes", () => {
  const hook = () => ({
    ...createEmptyBotTriggerDraft(() => "hook", { nowMs: NOW, mode: "webhook" }),
    name: "Hook",
    signatureEnabled: true,
    signatureTouched: true,
    replayKey: "{{headers.x-delivery}}",
  });
  const operationsOf = (plan: BotMutationPlan, environmentId: EnvironmentId) =>
    stepsOf(plan, environmentId).map((step) => step.operationId);
  const storedHosts = (files: Map<string, string>, planId: string) =>
    decodeBotMutationProgress(files.get(planId)!)!.plan.hosts.map((host) => host.environmentId);

  it("prunes a stored plan even while it is first loading, and forgets it once nothing is left", async () => {
    const { files, storage } = memoryStorage();
    restart(storage);
    const planned = review(newBotOn("any", [hook()]));
    const { planId } = planned.plan;
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials, planned.origins);
    await runBotMutation(planId, [allDestinations[1]!], async (_id, input) =>
      answerAs(input, "applied"),
    );
    // Leaving A and C out of scope holds their steps; it never removes them.
    expect(storedHosts(files, planId)).toEqual([envA, envB, envC]);

    restart(storage);
    await Promise.all([recoverBotMutations(), dropBotMutationEnvironment(envA)]);
    const entry = readBotMutation(planId)!;
    expect(entry.progress.plan.hosts.map((host) => host.environmentId)).toEqual([envB, envC]);
    expect(storedHosts(files, planId)).toEqual([envB, envC]);
    for (const environmentId of [envB, envC])
      expect(operationsOf(entry.progress.plan, environmentId)).toEqual(
        operationsOf(planned.plan, environmentId),
      );
    for (const operationId of operationsOf(planned.plan, envB))
      expect(entry.progress.records.get(operationId)?.status).toBe("answered");
    for (const operationId of operationsOf(planned.plan, envA))
      expect(entry.progress.records.has(operationId)).toBe(false);

    // B already finished, so dropping C leaves nothing to recover.
    await dropBotMutationEnvironment(envC);
    expect(files.has(planId)).toBe(false);
    restart(storage);
    await recoverBotMutations();
    expect(readBotMutation(planId)).toBeUndefined();
  });

  it("drops the removed host's secrets and trigger keys from a plan not yet saved", async () => {
    const { files, storage } = memoryStorage();
    restart(storage);
    const planned = review(newBotOn("any", [hook()]));
    const { planId } = planned.plan;
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials, planned.origins);
    await dropBotMutationEnvironment(envA);
    const entry = readBotMutation(planId)!;
    expect(files.size).toBe(0);
    for (const operationId of operationsOf(planned.plan, envA)) {
      expect(entry.credentials.has(operationId)).toBe(false);
      expect(entry.origins?.has(operationId)).toBe(false);
    }
    const kept = [...operationsOf(planned.plan, envB), ...operationsOf(planned.plan, envC)];
    expect([...entry.credentials.keys()].every((id) => kept.includes(id))).toBe(true);
    expect(entry.credentials.size).toBeGreaterThan(0);
  });

  it("keeps a removal made while the plan is sending, on disk and in memory", async () => {
    const { files, storage } = memoryStorage();
    restart(storage);
    const planned = review(newBotOn("any", [hook()]));
    const { planId } = planned.plan;
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials, planned.origins);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const sent: EnvironmentId[] = [];
    let dropped = false;
    const running = runBotMutation(planId, allDestinations, async (environmentId, input) => {
      if (dropped) sent.push(environmentId);
      if (environmentId === envB && input.step.type === "createBot") await held;
      return answerAs(input, environmentId === envC ? "refused" : "applied");
    });
    await Promise.resolve();
    expect(readBotMutation(planId)?.running).toBe(true);
    await dropBotMutationEnvironment(envA);
    dropped = true;
    release();
    expect(await running).toBe("ran");
    expect(sent).not.toContain(envA);
    expect(readBotMutation(planId)?.progress.plan.hosts.map((host) => host.environmentId)).toEqual([
      envB,
      envC,
    ]);
    expect(storedHosts(files, planId)).toEqual([envB, envC]);
    restart(storage);
    await recoverBotMutations();
    expect(readBotMutation(planId)?.progress.plan.hosts.map((host) => host.environmentId)).toEqual([
      envB,
      envC,
    ]);
  });
});

describe("Exact-host trigger saves", () => {
  const triggerStep: BotMutationStep = {
    type: "upsertTrigger",
    botId: "bot-1",
    triggerId: ScheduledTaskId.make("trig-1"),
    expectedTriggerRevision: 3,
    trigger: {
      title: "Hook",
      prompt: "",
      enabled: true,
      schedule: {
        type: "webhook",
        signature: { header: "x-sig", encoding: "hex", prefix: "", secret: SECRET },
      },
    },
  };
  const run = (
    send: (environmentId: EnvironmentId, input: BotMutationInput) => Promise<unknown>,
    destination: BotMutationDestination = destinations[0]!,
  ) =>
    runExactHostTrigger({
      environmentId: envA,
      step: triggerStep,
      cloudAny: false,
      destination,
      send,
      newId: () => nextId("exact"),
    });

  it("keeps an unanswered save through a restart and resends it as the same operation", async () => {
    const { files, storage } = memoryStorage();
    restart(storage);
    const operations: string[] = [];
    const lost = await run(async (_environmentId, input) => {
      operations.push(input.operationId);
      expect(input.step).toEqual(triggerStep);
      throw new Error("connection lost");
    });
    expect(lost.kind).toBe("uncertain");
    expect(files.size).toBe(1);
    expect([...files.values()][0]).not.toContain(SECRET);

    // The editor closed and the app restarted; saving the same change again resumes it.
    restart(storage);
    const resumed = await run(async (_environmentId, input) => {
      operations.push(input.operationId);
      expect(input.step).toEqual(triggerStep);
      return { ...applied(input), triggerRevision: 4, replayed: true };
    });
    expect(resumed).toMatchObject({ kind: "answered", result: { status: "applied" } });
    expect(operations).toHaveLength(2);
    expect(operations[1]).toBe(operations[0]);
    expect(files.size).toBe(0);
    expect(appAtomRegistry.get(botMutationsAtom).size).toBe(0);
  });

  it("leaves nothing behind for an answered refusal or a change that was never sent", async () => {
    const { files, storage } = memoryStorage();
    restart(storage);
    const refused = await run(async (_environmentId, input) => ({
      status: "conflict",
      version: 1,
      operationId: input.operationId,
      step: input.step.type,
      botId: "bot-1",
      triggerId: "trig-1",
      target: "trigger",
      expectedRevision: 3,
      currentRevision: 5,
    }));
    expect(refused).toMatchObject({ kind: "answered", result: { status: "conflict" } });
    const denied = await run(
      async () => {
        throw new Error("must not send");
      },
      { ...destinations[0]!, canMutate: false },
    );
    expect(denied).toEqual({ kind: "not_sent", reason: "held" });
    expect(files.size).toBe(0);
    expect(appAtomRegistry.get(botMutationsAtom).size).toBe(0);
  });
});
