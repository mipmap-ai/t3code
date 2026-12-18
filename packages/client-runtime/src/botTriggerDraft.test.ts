import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  type UltraBot,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  botTriggerScheduleFromDraft,
  buildBotTriggerUpsertInput,
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  executeBotSave,
  hasAdvancedWebhookOptions,
  intervalFromEveryMs,
  resolveBotTriggerTitle,
  taskToBotTriggerDraft,
  validateBotTriggerDraft,
} from "./botTriggerDraft.ts";

const projectId = ProjectId.make("project");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const bot: UltraBot = {
  id: "bot-1",
  name: "Joker",
  description: "",
  instructions: "Tell a joke",
  enabled: true,
  projectId,
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "continue",
  scheduling: "disabled",
  limitMinutes: null,
};

const baseTask: ScheduledTask = {
  id: ScheduledTaskId.make("task-1"),
  botId: bot.id,
  title: "Morning check",
  prompt: "Focus on alerts",
  enabled: true,
  schedule: { type: "interval", everyMs: 30 * 60_000 },
  projectId,
  threadId: null,
  threadMode: "continue",
  workspaceStrategy: { type: "root" },
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-17T09:00:00.000Z",
  updatedAt: "2026-12-17T09:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

describe("botTriggerDraft", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("converts intervals to largest clean unit and flags legacy sub-minute tasks", () => {
    expect(intervalFromEveryMs(30 * 60_000)).toEqual({
      amount: "30",
      unit: "minutes",
      legacySubMinute: false,
    });
    expect(intervalFromEveryMs(6 * 60 * 60_000)).toEqual({
      amount: "6",
      unit: "hours",
      legacySubMinute: false,
    });
    expect(intervalFromEveryMs(2 * 24 * 60 * 60_000)).toEqual({
      amount: "2",
      unit: "days",
      legacySubMinute: false,
    });
    expect(intervalFromEveryMs(15_000)).toEqual({
      amount: "1",
      unit: "minutes",
      legacySubMinute: true,
    });
  });

  it("validates interval bounds and computes live next runs", () => {
    const nowMs = Date.parse("2026-12-17T09:00:00.000Z");
    const draft = createEmptyBotTriggerDraft(() => "t-1", { mode: "interval", nowMs });
    const forecast = computeBotTriggerForecast(draft, { nowMs });
    expect(forecast.error).toBeNull();
    expect(forecast.summary).toBe("Every 30 minutes");
    expect(forecast.cadenceHint).toBe("48 per day");
    expect(forecast.runs.map((d) => d.toISOString())).toEqual([
      "2026-12-17T09:30:00.000Z",
      "2026-12-17T10:00:00.000Z",
      "2026-12-17T10:30:00.000Z",
    ]);

    expect(validateBotTriggerDraft({ ...draft, intervalAmount: "0" })).not.toBeNull();
    expect(validateBotTriggerDraft({ ...draft, intervalAmount: "1.5" })).not.toBeNull();
    expect(
      validateBotTriggerDraft({ ...draft, intervalAmount: "3651", intervalUnit: "days" }),
    ).not.toBeNull();
    expect(
      validateBotTriggerDraft({ ...draft, intervalAmount: "3650", intervalUnit: "days" }),
    ).toBeNull();
  });

  it("computes fixed-time runs in the server time zone", () => {
    // 2026-12-17 is Thursday. 14:00Z is 09:00 EST (America/New_York).
    const nowMs = Date.parse("2026-12-17T14:00:00.000Z");
    const draft = {
      ...createEmptyBotTriggerDraft(() => "t-fixed", { mode: "fixed", nowMs }),
      timeOfDay: "10:00",
      weekdays: [1, 2, 3, 4, 5],
    };
    const forecast = computeBotTriggerForecast(draft, {
      nowMs,
      timeZone: "America/New_York",
      timestampFormat: "12-hour",
    });
    expect(forecast.error).toBeNull();
    expect(forecast.summary).toBe("Weekdays at 10:00 AM");
    expect(forecast.cadenceHint).toBe("5 per week");
    // Thu Dec 17 10:00 EST (15:00Z), Fri Dec 18 10:00 EST (15:00Z), Mon Dec 21 10:00 EST (15:00Z).
    expect(forecast.runs.map((d) => d.toISOString())).toEqual([
      "2026-12-17T15:00:00.000Z",
      "2026-12-18T15:00:00.000Z",
      "2026-12-21T15:00:00.000Z",
    ]);
  });

  it("preserves DST offset and rejects skipped times or unsupported hosts for one-time triggers", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const persistedOnce = taskToBotTriggerDraft({
      ...baseTask,
      schedule: { type: "once", runAt: "2026-11-01T09:30:00.000Z" },
    });
    expect(botTriggerScheduleFromDraft({ ...persistedOnce, runAt: "2026-11-01T01:35" })).toEqual({
      type: "once",
      runAt: "2026-11-01T09:35:00.000Z",
    });
    expect(validateBotTriggerDraft({ ...persistedOnce, runAt: "2027-03-14T02:30" })).not.toBeNull();
    expect(validateBotTriggerDraft(persistedOnce, { offersOnce: false })).not.toBeNull();
  });

  it("preserves advanced webhook options, stored secrets, and untouched filters on round-trip", () => {
    const filters = [
      { path: "headers.x-event", op: "equals", value: "alert" },
      { path: "body.severity", op: "in", value: ["high", "critical"] },
    ] as const;
    const webhookTask: ScheduledTask = {
      ...baseTask,
      schedule: {
        type: "webhook",
        signature: { header: "x-sig", encoding: "base64", prefix: "" },
        maxDeliveryAgeMinutes: 45,
        dedupe: {
          replayKey: "{{headers.x-delivery}}",
          coalesceKey: "{{body.id}}",
          coalesceWindowSeconds: 90,
        },
        filters,
      },
      webhook: { path: "/api/hooks/task-1/tok", url: null, hasSecret: true },
    };
    const draft = taskToBotTriggerDraft(webhookTask);
    expect(hasAdvancedWebhookOptions(draft)).toBe(true);
    expect(draft.hasStoredSecret).toBe(true);
    expect(draft.signatureSecret).toBe("");

    // Unedited filters are omitted so server preserves stored filters; blank secret keeps stored secret.
    const unchanged = botTriggerScheduleFromDraft({ ...draft, name: "Renamed" });
    expect(unchanged).toEqual({
      type: "webhook",
      signature: { header: "x-sig", encoding: "base64", prefix: "" },
      maxDeliveryAgeMinutes: 45,
      dedupe: {
        replayKey: "{{headers.x-delivery}}",
        coalesceKey: "{{body.id}}",
        coalesceWindowSeconds: 90,
      },
    });
    expect(unchanged).not.toHaveProperty("filters");

    // Clearing filters sends an explicit empty array.
    expect(botTriggerScheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
  });

  it("generates readable unique fallback titles when optional names are left blank", () => {
    const nowMs = Date.parse("2026-12-17T09:00:00.000Z");
    const first = createEmptyBotTriggerDraft(() => "t-1", { mode: "interval", nowMs });
    const second = createEmptyBotTriggerDraft(() => "t-2", { mode: "interval", nowMs });
    const third = {
      ...createEmptyBotTriggerDraft(() => "t-3", { mode: "interval", nowMs }),
      name: "Every 30 minutes (2)",
    };
    const fourth = createEmptyBotTriggerDraft(() => "t-4", { mode: "webhook", nowMs });
    const all = [first, second, third, fourth];

    expect(resolveBotTriggerTitle(first, all, { nowMs })).toBe("Every 30 minutes");
    // Avoids colliding with the explicit custom title "Every 30 minutes (2)".
    expect(resolveBotTriggerTitle(second, all, { nowMs })).toBe("Every 30 minutes (3)");
    expect(resolveBotTriggerTitle(third, all, { nowMs })).toBe("Every 30 minutes (2)");
    expect(resolveBotTriggerTitle(fourth, all, { nowMs })).toBe("On webhook request");
  });

  it("executes partial saves cleanly and retries without duplicating the Bot or saved triggers", async () => {
    const nowMs = Date.parse("2026-12-17T09:00:00.000Z");
    const t1 = createEmptyBotTriggerDraft(() => "uuid-1", { mode: "interval", nowMs });
    const t2 = createEmptyBotTriggerDraft(() => "uuid-2", { mode: "webhook", nowMs });
    const savedInput1 = buildBotTriggerUpsertInput({
      bot,
      draft: t1,
      title: "Every 30 minutes",
      creationSource: "web",
    })!;
    const savedInput2 = buildBotTriggerUpsertInput({
      bot,
      draft: t2,
      title: "On webhook request",
      creationSource: "web",
    })!;
    expect(savedInput1.id).toBe(ScheduledTaskId.make("uuid-1"));
    expect(savedInput1.requireExisting).toBeUndefined();

    const saveBotMock = vi.fn(async () => ({ ok: true as const }));
    const upsertMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const })
      .mockResolvedValueOnce({ ok: false as const, error: "Webhook blocked" });
    const deleteMock = vi.fn(async () => ({ ok: true as const }));

    const firstAttempt = await executeBotSave({
      botPersisted: false,
      botDirty: true,
      saveBot: saveBotMock,
      triggers: [
        { draft: t1, title: "Every 30 minutes", input: savedInput1 },
        { draft: t2, title: "On webhook request", input: savedInput2 },
      ],
      removedTriggers: [],
      upsertTrigger: upsertMock,
      deleteTrigger: deleteMock,
    });

    expect(firstAttempt.botSaved).toBe(true);
    expect(firstAttempt.savedTriggerIds).toEqual([ScheduledTaskId.make("uuid-1")]);
    expect(firstAttempt.failures).toEqual([
      {
        triggerId: ScheduledTaskId.make("uuid-2"),
        title: "On webhook request",
        action: "upsert",
        message: "Webhook blocked",
      },
    ]);
    expect(saveBotMock).toHaveBeenCalledWith(true);

    // Retry: Bot already persisted & clean, t1 is now persisted & clean, only t2 retries with its stable UUID.
    saveBotMock.mockClear();
    upsertMock.mockReset().mockResolvedValueOnce({ ok: true as const });
    const retry = await executeBotSave({
      botPersisted: firstAttempt.botSaved,
      botDirty: false,
      saveBot: saveBotMock,
      triggers: [
        {
          draft: { ...t1, persisted: true, dirty: false },
          title: "Every 30 minutes",
          input: savedInput1,
        },
        { draft: t2, title: "On webhook request", input: savedInput2 },
      ],
      removedTriggers: [],
      upsertTrigger: upsertMock,
      deleteTrigger: deleteMock,
    });

    expect(saveBotMock).not.toHaveBeenCalled();
    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: ScheduledTaskId.make("uuid-2") }),
    );
    expect(retry.failures).toEqual([]);
  });

  it("only upserts dirty triggers with requireExisting and deletes explicit removals on edit", async () => {
    const clean = taskToBotTriggerDraft(baseTask);
    const edited = {
      ...taskToBotTriggerDraft({ ...baseTask, id: ScheduledTaskId.make("task-2") }),
      name: "Updated",
      dirty: true,
    };
    const editedInput = buildBotTriggerUpsertInput({
      bot,
      draft: edited,
      title: "Updated",
      creationSource: "web",
    })!;
    expect(editedInput.requireExisting).toBe(true);

    const saveBotMock = vi.fn(async () => ({ ok: true as const }));
    const upsertMock = vi.fn(async () => ({ ok: true as const }));
    const deleteMock = vi.fn(async () => ({ ok: true as const }));

    const result = await executeBotSave({
      botPersisted: true,
      botDirty: true,
      saveBot: saveBotMock,
      triggers: [
        {
          draft: clean,
          title: clean.name,
          input: buildBotTriggerUpsertInput({
            bot,
            draft: clean,
            title: clean.name,
            creationSource: "web",
          })!,
        },
        { draft: edited, title: "Updated", input: editedInput },
      ],
      removedTriggers: [{ id: ScheduledTaskId.make("task-removed"), title: "Old" }],
      upsertTrigger: upsertMock,
      deleteTrigger: deleteMock,
    });

    expect(saveBotMock).toHaveBeenCalledWith(false);
    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: ScheduledTaskId.make("task-2"), requireExisting: true }),
    );
    expect(deleteMock).toHaveBeenCalledExactlyOnceWith(ScheduledTaskId.make("task-removed"));
    expect(result.deletedTriggerIds).toEqual([ScheduledTaskId.make("task-removed")]);
  });
});
