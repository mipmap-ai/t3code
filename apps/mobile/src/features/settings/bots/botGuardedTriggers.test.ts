import {
  ProjectId,
  ScheduledTaskId,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canGuardBotTriggerWrites,
  guardedTriggerDelete,
  guardedTriggerOutcome,
  guardedTriggerUpsert,
  mergeTriggerRevisions,
} from "./botGuardedTriggers";

const triggerId = ScheduledTaskId.make("trigger-1");
const input = (requireExisting: boolean): ScheduledTaskUpsertInput =>
  ({
    id: triggerId,
    ...(requireExisting ? { requireExisting: true } : {}),
    botId: "bot-1",
    title: "Release",
    prompt: "",
    enabled: true,
    schedule: { type: "event", event: "git.remote_ref.updated", ref: "main", cooldownSeconds: 120 },
    projectId: ProjectId.make("project"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    creationSource: "mobile",
  }) as ScheduledTaskUpsertInput;
const live = { id: triggerId, revision: 7 } as ScheduledTask;

describe("guarded exact-host trigger writes", () => {
  it("expects the revision the editor opened, not a newer host copy", () => {
    expect(guardedTriggerUpsert(input(true), { [triggerId]: 4 }, live)).toMatchObject({
      type: "upsertTrigger",
      botId: "bot-1",
      triggerId,
      expectedTriggerRevision: 4,
      trigger: { schedule: { type: "event", ref: "main", cooldownSeconds: 120 } },
    });
    // A new trigger requires its id to be unused on the host.
    expect(guardedTriggerUpsert(input(false), undefined, null)).toMatchObject({
      expectedTriggerRevision: null,
    });
    // With no known revision for an existing trigger, the caller keeps the old path.
    expect(guardedTriggerUpsert(input(true), undefined, null)).toBeNull();
    expect(guardedTriggerDelete("bot-1", triggerId, { [triggerId]: 4 }, live)).toEqual({
      type: "deleteTrigger",
      botId: "bot-1",
      triggerId,
      expectedTriggerRevision: 4,
    });
  });

  it("only guards hosts that serve mutations to this client", () => {
    const catalog = { tasks: [], botFeatures: { skills: true, cloud: false, mutationVersion: 1 } };
    expect(canGuardBotTriggerWrites(catalog, true)).toBe(true);
    expect(canGuardBotTriggerWrites(catalog, false)).toBe(false);
    expect(canGuardBotTriggerWrites({ tasks: [] }, true)).toBe(false);
  });

  it("reports a moved trigger as a conflict and keeps revisions current", () => {
    const base = { version: 1, operationId: "op", step: "upsertTrigger" as const, botId: "bot-1" };
    expect(
      guardedTriggerOutcome({
        ...base,
        status: "conflict",
        target: "trigger",
        expectedRevision: 4,
        currentRevision: 5,
      }),
    ).toEqual({ ok: false, reason: "changed" });
    expect(
      guardedTriggerOutcome({
        ...base,
        status: "applied",
        triggerRevision: 5,
        appliedAt: "2026-12-20T12:00:00.000Z",
        replayed: true,
      }),
    ).toEqual({ ok: true, revision: 5 });
    expect(mergeTriggerRevisions({ a: 1, b: 2 }, { a: 3, b: null })).toEqual({ a: 3 });
  });
});
