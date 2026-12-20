import {
  botMutationView,
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
  type BotMutationStorage,
} from "@t3tools/client-runtime/bot-mutations";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type BotMutationInput,
  type BotMutationResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../../state/atom-registry";
import {
  botMutationsAtom,
  readBotMutation,
  recoverBotMutations,
  runBotMutation,
  setBotMutationCredential,
  setBotMutationStorageForTests,
  startBotMutation,
} from "./botMutationRuns";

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
