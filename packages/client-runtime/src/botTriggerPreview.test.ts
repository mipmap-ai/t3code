import { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import { taskToBotTriggerDraft } from "./botTriggerDraft.ts";
import {
  computeBotTriggerDraftPreview,
  computeBotTriggerPreview,
  type BotTriggerPreviewInput,
  type BotTriggerPreviewSavedTask,
} from "./botTriggerPreview.ts";

const NY = "America/New_York";
const ms = (iso: string) => Date.parse(iso);
const isos = (preview: { slots: ReadonlyArray<{ iso: string }> }) =>
  preview.slots.map((slot) => slot.iso);
const bases = (preview: { slots: ReadonlyArray<{ basis: string }> }) =>
  preview.slots.map((slot) => slot.basis);

const localBot = { enabled: true } as const;

function preview(input: Partial<BotTriggerPreviewInput> & Pick<BotTriggerPreviewInput, "nowMs">) {
  return computeBotTriggerPreview({
    schedule: null,
    enabled: true,
    bot: localBot,
    hostTimeZone: NY,
    ...input,
  });
}

function saved(overrides: Partial<BotTriggerPreviewSavedTask>): BotTriggerPreviewSavedTask {
  return {
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    ...overrides,
  };
}

describe("computeBotTriggerPreview fixed time", () => {
  const weekdays9 = { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] } as const;

  it("resolves weekday slots in the host zone, skipping the weekend", () => {
    // Friday 2026-07-03 10:00 in New York.
    const result = preview({ nowMs: ms("2026-07-03T14:00:00.000Z"), schedule: weekdays9 });
    expect(result.state).toBe("scheduled");
    expect(result.timeZone).toEqual({ id: NY, source: "host" });
    expect(isos(result)).toEqual([
      "2026-07-06T13:00:00.000Z",
      "2026-07-07T13:00:00.000Z",
      "2026-07-08T13:00:00.000Z",
    ]);
    expect(bases(result)).toEqual(["computed", "computed", "computed"]);
    expect(result.notes).toContain("fixed_time_grace");
  });

  it("runs a spring-forward wall time once, in the shifted hour", () => {
    const result = preview({
      nowMs: ms("2026-03-08T05:00:00.000Z"),
      schedule: { type: "fixed_time", timeOfDay: "02:30" },
    });
    expect(isos(result)).toEqual([
      "2026-03-08T07:30:00.000Z",
      "2026-03-09T06:30:00.000Z",
      "2026-03-10T06:30:00.000Z",
    ]);
  });

  it("runs a repeated fall-back wall time once", () => {
    const result = preview({
      nowMs: ms("2026-11-01T04:00:00.000Z"),
      schedule: { type: "fixed_time", timeOfDay: "01:30" },
    });
    expect(isos(result)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-02T06:30:00.000Z",
      "2026-11-03T06:30:00.000Z",
    ]);
  });

  it("keeps the stored next run when schedule and enabled are unchanged", () => {
    const result = preview({
      nowMs: ms("2026-07-03T14:00:00.000Z"),
      schedule: { type: "fixed_time", timeOfDay: "9:00", weekdays: [5, 1, 2, 3, 4] },
      saved: saved({ schedule: weekdays9, nextRunAt: "2026-07-06T13:00:00.000Z" }),
    });
    expect(bases(result)).toEqual(["saved", "computed", "computed"]);
  });

  it("runs a slot still inside the ten-minute grace once", () => {
    const result = preview({
      nowMs: ms("2026-07-06T13:09:00.000Z"),
      schedule: weekdays9,
      saved: saved({ schedule: weekdays9, nextRunAt: "2026-07-06T13:00:00.000Z" }),
    });
    expect(result.state).toBe("due");
    expect(result.dueAtMs).toBe(ms("2026-07-06T13:00:00.000Z"));
    expect(result.skipped).toEqual([]);
    expect(isos(result)[0]).toBe("2026-07-07T13:00:00.000Z");
  });

  it("skips a slot past grace and shows the next one", () => {
    const result = preview({
      nowMs: ms("2026-07-06T13:11:00.000Z"),
      schedule: weekdays9,
      saved: saved({ schedule: weekdays9, nextRunAt: "2026-07-06T13:00:00.000Z" }),
    });
    expect(result.state).toBe("scheduled");
    expect(result.skipped).toEqual([
      {
        atMs: ms("2026-07-06T13:00:00.000Z"),
        iso: "2026-07-06T13:00:00.000Z",
        reason: "missed_grace",
      },
    ]);
    expect(isos(result)[0]).toBe("2026-07-07T13:00:00.000Z");
  });

  it("runs today's on-time slot after missing an earlier one while offline", () => {
    const result = preview({
      nowMs: ms("2026-07-07T13:05:00.000Z"),
      schedule: weekdays9,
      saved: saved({ schedule: weekdays9, nextRunAt: "2026-07-06T13:00:00.000Z" }),
    });
    expect(result.state).toBe("due");
    expect(result.dueAtMs).toBe(ms("2026-07-07T13:00:00.000Z"));
    expect(result.skipped.map((entry) => entry.iso)).toEqual(["2026-07-06T13:00:00.000Z"]);
  });

  it("labels the device zone when the host does not report one", () => {
    const result = preview({
      nowMs: ms("2026-07-03T14:00:00.000Z"),
      schedule: weekdays9,
      hostTimeZone: undefined,
    });
    expect(result.timeZone?.source).toBe("device");
    expect(result.notes).toContain("zone_from_device");
  });
});

describe("computeBotTriggerPreview interval and once", () => {
  const hourly = { type: "interval", everyMs: 3_600_000 } as const;

  it("counts elapsed time across the spring-forward change", () => {
    const result = preview({
      nowMs: ms("2026-03-08T06:30:00.000Z"),
      schedule: hourly,
      saved: saved({ schedule: hourly, nextRunAt: "2026-03-08T06:45:00.000Z" }),
    });
    expect(isos(result)).toEqual([
      "2026-03-08T06:45:00.000Z",
      "2026-03-08T07:45:00.000Z",
      "2026-03-08T08:45:00.000Z",
    ]);
    expect(bases(result)).toEqual(["saved", "estimate", "estimate"]);
    expect(result.timeZone).toBeNull();
    expect(result.notes).toContain("interval_from_completion");
  });

  it("recomputes from now when the cadence or enabled state changes", () => {
    const nowMs = ms("2026-07-03T14:00:00.000Z");
    const stored = saved({ schedule: hourly, nextRunAt: "2026-07-03T14:20:00.000Z" });
    const changed = preview({
      nowMs,
      schedule: { type: "interval", everyMs: 7_200_000 },
      saved: stored,
    });
    expect(changed.slots[0]).toEqual({
      atMs: nowMs + 7_200_000,
      iso: "2026-07-03T16:00:00.000Z",
      basis: "computed",
    });
    const resumed = preview({ nowMs, schedule: hourly, saved: { ...stored, enabled: false } });
    expect(resumed.slots[0]?.iso).toBe("2026-07-03T15:00:00.000Z");
  });

  it("treats a legacy sub-minute interval at the scheduler minimum", () => {
    const result = preview({
      nowMs: ms("2026-07-03T14:00:00.000Z"),
      schedule: { type: "interval", everyMs: 5_000 },
    });
    expect(isos(result)[0]).toBe("2026-07-03T14:01:00.000Z");
  });

  it("runs an overdue interval once, then estimates from completion", () => {
    const result = preview({
      nowMs: ms("2026-07-03T18:00:00.000Z"),
      schedule: hourly,
      saved: saved({ schedule: hourly, nextRunAt: "2026-07-03T14:00:00.000Z" }),
    });
    expect(result.state).toBe("due");
    expect(result.dueAtMs).toBe(ms("2026-07-03T14:00:00.000Z"));
    expect(isos(result)[0]).toBe("2026-07-03T19:00:00.000Z");
    expect(bases(result)).toEqual(["estimate", "estimate", "estimate"]);
  });

  it("waits for a running interval to finish before fixing the next slot", () => {
    const result = preview({
      nowMs: ms("2026-07-03T14:10:00.000Z"),
      schedule: hourly,
      saved: saved({
        schedule: hourly,
        nextRunAt: "2026-07-03T14:00:00.000Z",
        lastRunAt: "2026-07-03T14:00:00.000Z",
        lastRunStatus: "running",
      }),
    });
    expect(result.state).toBe("running");
    expect(result.slots[0]).toMatchObject({ iso: "2026-07-03T15:10:00.000Z", basis: "estimate" });
  });

  const once = { type: "once", runAt: "2026-07-03T15:00:00.000Z" } as const;

  it("keeps an overdue one-time run due rather than skipping it", () => {
    const result = preview({
      nowMs: ms("2026-07-04T09:00:00.000Z"),
      schedule: once,
      saved: saved({ schedule: once, nextRunAt: once.runAt }),
    });
    expect(result.state).toBe("due");
    expect(result.slots).toEqual([]);
  });

  it("distinguishes a consumed one-time run from one that elapsed unrun", () => {
    const nowMs = ms("2026-07-04T09:00:00.000Z");
    expect(
      preview({
        nowMs,
        schedule: once,
        saved: saved({
          schedule: once,
          lastRunAt: "2026-07-03T15:00:01.000Z",
          lastRunStatus: "succeeded",
        }),
      }).state,
    ).toBe("consumed");
    expect(preview({ nowMs, schedule: once, saved: saved({ schedule: once }) }).state).toBe(
      "elapsed",
    );
    expect(preview({ nowMs, schedule: once }).state).toBe("elapsed");
  });
});

describe("computeBotTriggerPreview eligibility", () => {
  const nowMs = ms("2026-07-03T14:00:00.000Z");
  const hourly = { type: "interval", everyMs: 3_600_000 } as const;

  it("reports invalid, paused and blocked states without slots", () => {
    expect(preview({ nowMs }).state).toBe("invalid");
    expect(preview({ nowMs, schedule: hourly, enabled: false }).state).toBe("paused_trigger");
    expect(preview({ nowMs, schedule: hourly, bot: { enabled: false } }).state).toBe("paused_bot");
    const blocked = preview({
      nowMs,
      schedule: { type: "webhook", signature: null },
      webhookPolicyBlock: "Blocked by Acme policy.",
    });
    expect(blocked).toMatchObject({ state: "blocked", policyBlock: "Blocked by Acme policy." });
    expect(blocked.slots).toEqual([]);
    // A policy block on the saved webhook does not follow the trigger to another type.
    expect(
      preview({
        nowMs,
        schedule: hourly,
        saved: saved({ schedule: { type: "webhook", signature: null }, blockedByPolicy: "No." }),
      }).state,
    ).toBe("scheduled");
  });

  it("uses the cloud's stored slot and estimates the rest", () => {
    const result = preview({
      nowMs,
      schedule: hourly,
      bot: { enabled: true, cloudMode: "pinned" },
      saved: saved({ schedule: hourly, nextRunAt: "2026-07-03T14:30:00.000Z" }),
    });
    expect(result.dispatch).toBe("cloud_pinned");
    expect(bases(result)).toEqual(["saved", "estimate", "estimate"]);
    expect(result.notes).toContain("cloud_timing");
    expect(result.notes).not.toContain("cloud_any_winner_unknown");
  });

  it("does not apply local grace to cloud timing or promise a cloud-any host", () => {
    const daily = { type: "fixed_time", timeOfDay: "09:00" } as const;
    const result = preview({
      nowMs: ms("2026-07-03T14:00:00.000Z"),
      schedule: daily,
      bot: { enabled: true, cloudMode: "any" },
      saved: saved({ schedule: daily, nextRunAt: "2026-07-03T13:00:00.000Z" }),
    });
    expect(result).toMatchObject({ state: "due", dispatch: "cloud_any", skipped: [] });
    expect(result.notes).toContain("cloud_any_winner_unknown");
    expect(result.notes).not.toContain("fixed_time_grace");
  });

  it("describes webhook ingress without the URL, token or secret", () => {
    const token = "tok_abcdefghijklmnopqrstuvwxyz";
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex",
      prefix: "sha256=",
    } as const;
    const savedHook = saved({
      schedule: { type: "webhook", signature },
      webhook: {
        path: `/api/hooks/task-1/${token}`,
        url: `https://relay.example/hooks/task-1/${token}`,
        hasSecret: true,
      },
    });
    const local = preview({ nowMs, schedule: { type: "webhook" }, saved: savedHook });
    expect(local.webhook).toEqual({ ingress: "host_relay", urlReady: true, signed: true });
    expect(JSON.stringify(local)).not.toContain(token);
    const cloud = preview({
      nowMs,
      schedule: { type: "webhook", signature: { ...signature, secret: "s3cret-value" } },
      bot: { enabled: true, cloudMode: "any" },
    });
    expect(cloud.webhook).toEqual({ ingress: "cloud_gateway", urlReady: null, signed: true });
    expect(JSON.stringify(cloud)).not.toContain("s3cret-value");
    expect(
      preview({ nowMs, schedule: { type: "webhook", signature: null }, saved: savedHook }).webhook
        ?.signed,
    ).toBe(false);
  });

  it("describes per-host events with ref, delay and cooldown but no guard state", () => {
    const git = preview({
      nowMs,
      schedule: { type: "event", event: "git.remote_ref.updated", delaySeconds: 300 },
      bot: { enabled: true, cloudMode: "any" },
    });
    expect(git).toMatchObject({
      state: "on_event",
      dispatch: "this_host",
      slots: [],
      event: {
        event: "git.remote_ref.updated",
        scope: "project",
        ref: "HEAD",
        delaySeconds: 300,
        cooldownSeconds: 1800,
      },
      notes: ["event_guard_state_unknown"],
    });
    const disk = preview({
      nowMs,
      schedule: { type: "event", event: "host.disk.low", cooldownSeconds: 60 },
      saved: saved({
        schedule: { type: "event", event: "host.disk.low" },
        lastRunStatus: "running",
      }),
    });
    expect(disk.event).toMatchObject({ scope: "host", ref: null, cooldownSeconds: 60 });
    expect(disk.notes).toEqual(["event_skipped_while_running", "event_guard_state_unknown"]);
    const paused = preview({
      nowMs,
      schedule: { type: "event", event: "host.disk.low" },
      bot: { enabled: false, cloudMode: "any" },
    });
    expect(paused).toMatchObject({ state: "paused_bot", dispatch: "this_host" });
  });
});

describe("computeBotTriggerDraftPreview", () => {
  it("previews a loaded draft against its live task", () => {
    const task: ScheduledTask = {
      id: ScheduledTaskId.make("task-1"),
      botId: "bot-1",
      title: "Morning check",
      prompt: "",
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
      projectId: ProjectId.make("project"),
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      createdAt: "2026-07-01T09:00:00.000Z",
      updatedAt: "2026-07-01T09:00:00.000Z",
      nextRunAt: "2026-07-04T13:00:00.000Z",
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const draft = taskToBotTriggerDraft(task);
    const options = {
      nowMs: ms("2026-07-03T14:00:00.000Z"),
      bot: localBot,
      hostTimeZone: NY,
      liveTask: task,
    };
    expect(bases(computeBotTriggerDraftPreview(draft, options))[0]).toBe("saved");
    const edited = computeBotTriggerDraftPreview({ ...draft, timeOfDay: "10:00" }, options);
    expect(edited.slots[0]).toMatchObject({ iso: "2026-07-04T14:00:00.000Z", basis: "computed" });
  });
});
