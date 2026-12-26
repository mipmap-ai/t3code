import { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import {
  botTriggerRowWrite,
  botTriggerWritePath,
  firstStaleTrigger,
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

describe("guarded exact-host trigger writes", () => {
  it("expects the revision the editor opened, never the host's live one", () => {
    expect(guardedTriggerUpsert(input(true), { [triggerId]: 4 })).toMatchObject({
      type: "upsertTrigger",
      botId: "bot-1",
      triggerId,
      expectedTriggerRevision: 4,
      trigger: { schedule: { type: "event", ref: "main", cooldownSeconds: 120 } },
    });
    // A new trigger requires its id to be unused on the host.
    expect(guardedTriggerUpsert(input(false), undefined)).toMatchObject({
      expectedTriggerRevision: null,
    });
    // With no opened revision for an existing trigger, nothing is guessed.
    expect(guardedTriggerUpsert(input(true), undefined)).toBeNull();
    expect(guardedTriggerUpsert(input(true), { other: 7 })).toBeNull();
    expect(guardedTriggerDelete("bot-1", triggerId, { [triggerId]: 4 })).toEqual({
      type: "deleteTrigger",
      botId: "bot-1",
      triggerId,
      expectedTriggerRevision: 4,
    });
    expect(guardedTriggerDelete("bot-1", triggerId, undefined)).toBeNull();
    expect(firstStaleTrigger([input(false), input(true)], [], { [triggerId]: 4 })).toBeNull();
    expect(firstStaleTrigger([input(true)], [], {})).toBe(triggerId);
    expect(firstStaleTrigger([], [triggerId], undefined)).toBe(triggerId);
  });

  it("uses the legacy commands only on a loaded catalog that predates guarded writes", () => {
    const current = { tasks: [], botFeatures: { skills: true, cloud: false, mutationVersion: 1 } };
    expect(botTriggerWritePath(current, true)).toBe("guarded");
    expect(botTriggerWritePath(current, false)).toBe("denied");
    expect(botTriggerWritePath(null, true)).toBe("waiting");
    expect(botTriggerWritePath(undefined, false)).toBe("waiting");
    expect(botTriggerWritePath({ tasks: [] }, true)).toBe("legacy");
    expect(
      botTriggerWritePath({ tasks: [], botFeatures: { skills: true, cloud: false } }, false),
    ).toBe("legacy");
  });

  it("pauses and deletes a Bot trigger row against its revision, keeping untouched settings", () => {
    const row = (schedule: ScheduledTask["schedule"], revision?: number) =>
      ({
        id: triggerId,
        botId: "bot-1",
        title: "Release",
        prompt: "",
        enabled: true,
        schedule,
        ...(revision === undefined ? {} : { revision }),
      }) as ScheduledTask;
    const event = {
      type: "event",
      event: "git.remote_ref.updated",
      ref: "main",
      cooldownSeconds: 120,
      delaySeconds: 30,
    } as const;
    expect(botTriggerRowWrite(row(event, 5), "bot-1", "toggle")).toEqual({
      kind: "guarded",
      step: {
        type: "upsertTrigger",
        botId: "bot-1",
        triggerId,
        expectedTriggerRevision: 5,
        trigger: { title: "Release", prompt: "", enabled: false, schedule: event },
      },
    });
    // A signed webhook omits its settings so the host keeps the stored secret.
    const signed = {
      ...row(
        {
          type: "webhook",
          signature: { header: "X-Hub-Signature-256", encoding: "hex", prefix: "sha256=" },
          maxDeliveryAgeMinutes: 10,
        },
        2,
      ),
      webhook: { hasSecret: true },
    } as ScheduledTask;
    expect(botTriggerRowWrite(signed, "bot-1", "toggle")).toEqual({
      kind: "guarded",
      step: {
        type: "upsertTrigger",
        botId: "bot-1",
        triggerId,
        expectedTriggerRevision: 2,
        trigger: { title: "Release", prompt: "", enabled: false, schedule: { type: "webhook" } },
      },
    });
    expect(botTriggerRowWrite(row(event, 5), "bot-1", "delete")).toEqual({
      kind: "guarded",
      step: { type: "deleteTrigger", botId: "bot-1", triggerId, expectedTriggerRevision: 5 },
    });
    // A legacy sub-minute interval cannot be restated, so only its enable flag flips.
    expect(
      botTriggerRowWrite(row({ type: "interval", everyMs: 30_000 }, 5), "bot-1", "toggle"),
    ).toEqual({ kind: "enable_flag" });
    expect(botTriggerRowWrite(row(event), "bot-1", "delete")).toEqual({ kind: "stale" });
    expect(botTriggerRowWrite(row(event), "bot-1", "toggle")).toEqual({ kind: "stale" });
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
