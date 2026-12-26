import {
  botMutationDestination,
  decodeBotMutationProgress,
  planBotMutation,
  startBotMutationProgress,
  type BotMutationStorage,
} from "@t3tools/client-runtime/bot-mutations";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { createBotMutationStore } from "./botMutationStore";

const a = EnvironmentId.make("env-a");
const b = EnvironmentId.make("env-b");

function fixture() {
  const data = new Map<string, string>();
  const storage: BotMutationStorage = {
    list: async () => [...data.keys()],
    read: async (id) => data.get(id) ?? null,
    write: async (id, text) => {
      data.set(id, text);
    },
    remove: async (id) => {
      data.delete(id);
    },
  };
  let n = 0;
  const planned = planBotMutation(
    {
      planId: "remove",
      logicalBotId: "bot",
      hosts: [a, b].map((environmentId) => ({
        kind: "remove",
        environmentId,
        botId: "bot",
        expectedRevision: 1,
      })),
    },
    { newOperationId: () => String(++n), newTriggerId: () => ScheduledTaskId.make("unused") },
  );
  if (!planned.ok) throw new Error("Invalid fixture");
  return {
    storage,
    progress: startBotMutationProgress(planned.plan),
    stored: () => decodeBotMutationProgress(data.get("remove")!),
  };
}

it("drops an environment during initial recovery before opening Bots", async () => {
  const { storage, progress, stored } = fixture();
  await createBotMutationStore(storage).begin(progress, new Map());
  const restarted = createBotMutationStore(storage);
  await Promise.all([restarted.load(), restarted.dropEnvironment(a)]);
  expect(
    restarted
      .getSnapshot()
      .get("remove")
      ?.progress.plan.hosts.map((h) => h.environmentId),
  ).toEqual([b]);
  expect(stored()?.plan.hosts.map((h) => h.environmentId)).toEqual([b]);
});

it("also drops stored plans added by another tab after initial load", async () => {
  const { storage, progress, stored } = fixture();
  const first = createBotMutationStore(storage);
  await first.load();
  await createBotMutationStore(storage).begin(progress, new Map());
  await first.dropEnvironment(a);
  expect(stored()?.plan.hosts.map((h) => h.environmentId)).toEqual([b]);
});

it("does not restore a dropped environment from a late reply or a later checkpoint", async () => {
  const { storage, progress, stored } = fixture();
  const store = createBotMutationStore(storage);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await store.begin(
    progress,
    new Map([
      ["1", { secret: "removed" }],
      ["2", { secret: "kept" }],
    ]),
    { draft: true },
  );
  const run = store.run("remove", {
    destinations: [a, b].map((environmentId) => ({
      environmentId,
      connected: true,
      canMutate: true,
      mutationVersion: 1,
    })),
    send: async (id, input) => {
      if (id === b) throw new Error("no answer");
      started.resolve();
      await release.promise;
      return {
        operationId: input.operationId,
        version: 1,
        status: "applied",
        step: "deleteBot",
        botId: "bot",
        appliedAt: "2026-12-20T00:00:00.000Z",
        replayed: false,
      };
    },
  });
  await started.promise;
  await store.dropEnvironment(a);
  release.resolve();
  await run;
  const entry = store.getSnapshot().get("remove")!;
  expect([...entry.credentials.keys()]).toEqual(["2"]);
  expect(entry.context).toBeUndefined();
  expect(entry.progress.plan.hosts.map((h) => h.environmentId)).toEqual([b]);
  expect(stored()).toEqual(entry.progress);
  expect([...entry.progress.records.keys()]).toEqual(["2"]);
});

it("only recognizes a legacy destination after a successful catalog read", () => {
  const host = { environmentId: a, connected: true, canMutate: true };
  expect(botMutationDestination({ ...host, catalog: undefined }).legacy).toBeUndefined();
  expect(botMutationDestination({ ...host, catalog: { tasks: [] } }).legacy).toBe(true);
});
