import { describe, expect, it } from "vite-plus/test";
import { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  resolveBotTriggerTitle,
  taskToBotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  addBotSkill,
  applyBotSaveResult,
  commitBotTriggerEdit,
  countInvalidBotTriggers,
  isBotFieldsDirty,
  normalizeFriendlyBotTrigger,
  removeBotTriggerEdit,
  toggleBotSkill,
} from "../botFormHelpers";
import { createDraft, hasScheduledTaskDraftChanges } from "../scheduledTaskDraft";

describe("bot editor trigger & skill helpers", () => {
  it("tracks dirty triggers, explicit removals, skills, cloudMode, and partial-save retries", () => {
    const base = createDraft(ProjectId.make("project"), {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    });
    const persisted = taskToBotTriggerDraft({
      id: ScheduledTaskId.make("trig-1"),
      botId: "bot-1",
      title: "Morning",
      prompt: "",
      enabled: true,
      schedule: { type: "interval", everyMs: 60 * 60_000 },
      projectId: ProjectId.make("project"),
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    });
    const fresh = createEmptyBotTriggerDraft(() => "trig-2", {
      nowMs: Date.parse("2026-12-17T09:00:00Z"),
    });
    // Untouched commit keeps persisted trigger clean; edit marks it dirty.
    const opened = { original: persisted, isNew: false };
    const untouched = commitBotTriggerEdit([persisted], [], opened, { ...persisted });
    expect(untouched.conflict === null && untouched.triggers[0]?.dirty).toBe(false);
    const renamed = commitBotTriggerEdit([persisted], [], opened, {
      ...persisted,
      name: "Updated",
    });
    expect(renamed.conflict === null && renamed.triggers[0]?.dirty).toBe(true);

    // Removing unsaved draft emits no server delete; removing persisted trigger records explicit removal.
    expect(removeBotTriggerEdit([fresh], [], fresh, "Every 30 minutes")).toMatchObject({
      conflict: null,
      triggers: [],
      removed: [],
    });
    expect(removeBotTriggerEdit([persisted, fresh], [], persisted, "Morning")).toMatchObject({
      conflict: null,
      triggers: [fresh],
      removed: [{ id: "trig-1", title: "Morning" }],
    });

    // Draft change detection covers skills, cloudMode, triggers, and removals.
    const initialBotDraft = { ...base, bot: null, botTriggers: [persisted], skills: [] };
    expect(
      hasScheduledTaskDraftChanges(initialBotDraft, {
        ...initialBotDraft,
        skills: addBotSkill(initialBotDraft.skills, "code-review"),
      }),
    ).toBe(true);
    expect(
      hasScheduledTaskDraftChanges(initialBotDraft, {
        ...initialBotDraft,
        cloudMode: "pinned",
      }),
    ).toBe(true);
    expect(toggleBotSkill(["code-review"], "CODE-REVIEW")).toEqual([]);

    // Partial save persists Bot and clears dirty only for succeeded trigger; retry sees bot unchanged.
    const savedBot = {
      id: "bot-1",
      name: "Helper",
      instructions: "Help",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const afterPartial = applyBotSaveResult(
      {
        ...base,
        bot: null,
        botBaseline: null,
        botTriggers: [{ ...persisted, dirty: true }, fresh],
        removedBotTriggerIds: [],
      },
      savedBot,
      {
        botSaved: true,
        botError: null,
        savedTriggerIds: [persisted.id],
        deletedTriggerIds: [],
        failures: [
          {
            triggerId: fresh.id,
            title: "Every 30 minutes",
            action: "upsert",
            message: "Network timeout",
          },
        ],
      },
    );
    expect(afterPartial.bot).toEqual(savedBot);
    expect(isBotFieldsDirty(afterPartial.botBaseline, savedBot)).toBe(false);
    expect(isBotFieldsDirty(savedBot, { ...savedBot, mcpTool: { enabled: true } })).toBe(true);
    expect(isBotFieldsDirty({ ...savedBot, mcpTool: { enabled: false } }, savedBot)).toBe(false);
    expect(afterPartial.botTriggers?.[0]).toMatchObject({ persisted: true, dirty: false });
    expect(afterPartial.botTriggers?.[1]).toMatchObject({ persisted: false, dirty: true });
    expect(afterPartial.botTriggerErrors?.[fresh.id]).toBe("Network timeout");
    expect(afterPartial.botSaveFailure).toContain("without duplicating the Bot");

    // Triggers went first and the Bot was refused: the retry still has the Bot change to send.
    const raised = { ...savedBot, runtimeMode: "full-access" as const };
    const refused = applyBotSaveResult(
      { ...afterPartial, botTriggers: [{ ...persisted, dirty: true }] },
      raised,
      {
        botSaved: false,
        botPersisted: true,
        botError: "Refused",
        savedTriggerIds: [persisted.id],
        deletedTriggerIds: [],
        failures: [],
      },
    );
    expect(isBotFieldsDirty(refused.botBaseline, raised)).toBe(true);
    expect(refused.botTriggers?.[0]).toMatchObject({ dirty: false });
    expect(refused.botSaveFailure).toBe("Refused");
  });

  it("applies and removes nested trigger edits by stable ID, refusing reordered-away, deleted, or changed targets", () => {
    const task = (
      id: string,
      title: string,
      schedule: ScheduledTask["schedule"],
    ): ScheduledTask => ({
      id: ScheduledTaskId.make(id),
      botId: "bot-1",
      title,
      prompt: "",
      enabled: true,
      schedule,
      projectId: ProjectId.make("project"),
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      ...(schedule.type === "webhook"
        ? { webhook: { path: `/hooks/${id}`, url: null, hasSecret: true } }
        : {}),
    });
    const interval = taskToBotTriggerDraft(
      task("t-interval", "Heartbeat", { type: "interval", everyMs: 30 * 60_000 }),
    );
    const once = taskToBotTriggerDraft(
      task("t-once", "Once", { type: "once", runAt: "2027-01-02T09:00:00.000Z" }),
    );
    const fixed = taskToBotTriggerDraft(
      task("t-fixed", "Morning", { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] }),
    );
    const signed = taskToBotTriggerDraft(
      task("t-webhook", "Hook", {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      }),
    );
    const event = taskToBotTriggerDraft(
      task("t-event", "Ref watch", {
        type: "event",
        event: "git.remote_ref.updated",
        ref: "refs/heads/main",
        cooldownSeconds: 120,
        delaySeconds: 600,
      }),
    );
    const list = [interval, once, fixed, signed, event];
    const triggersOf = (edit: ReturnType<typeof commitBotTriggerEdit>) => {
      if (edit.conflict !== null) throw new Error(`Unexpected ${edit.conflict} conflict`);
      return edit.triggers;
    };

    // Opened at row 1, then the list is reordered: the edit still lands on the same trigger.
    const reordered = [event, signed, fixed, once, interval];
    const renamedOnce = triggersOf(
      commitBotTriggerEdit(
        reordered,
        [],
        { original: once, isNew: false },
        {
          ...once,
          name: "Renamed",
        },
      ),
    );
    expect(renamedOnce.map((entry) => entry.id)).toEqual(reordered.map((entry) => entry.id));
    expect(renamedOnce.find((entry) => entry.id === once.id)).toMatchObject({
      name: "Renamed",
      dirty: true,
    });
    expect(renamedOnce.find((entry) => entry.id === signed.id)).toBe(signed);

    // A trigger deleted while its editor was open is neither revived nor redirected.
    const withoutFixed = list.filter((entry) => entry.id !== fixed.id);
    const removed = [{ id: fixed.id, title: "Morning" }];
    expect(
      commitBotTriggerEdit(
        withoutFixed,
        removed,
        { original: fixed, isNew: false },
        {
          ...fixed,
          name: "Late edit",
        },
      ),
    ).toEqual({ conflict: "missing" });
    expect(removeBotTriggerEdit(withoutFixed, removed, fixed, "Morning")).toEqual({
      conflict: "missing",
    });

    // A trigger changed since its editor opened refuses both apply and remove.
    const changedInterval = { ...interval, intervalAmount: "45", dirty: true };
    const changedList = list.map((entry) => (entry.id === interval.id ? changedInterval : entry));
    expect(
      commitBotTriggerEdit(changedList, [], { original: interval, isNew: false }, interval),
    ).toEqual({ conflict: "changed" });
    expect(removeBotTriggerEdit(changedList, [], interval, "Heartbeat")).toEqual({
      conflict: "changed",
    });

    // An edit can never be rekeyed onto another trigger, and a new trigger never replaces one.
    expect(
      commitBotTriggerEdit(
        list,
        [],
        { original: interval, isNew: false },
        {
          ...interval,
          id: signed.id,
        },
      ),
    ).toEqual({ conflict: "changed" });
    expect(commitBotTriggerEdit(list, [], { original: signed, isNew: true }, signed)).toEqual({
      conflict: "changed",
    });
    const fresh = createEmptyBotTriggerDraft(() => "t-new", {
      nowMs: Date.parse("2026-12-17T09:00:00Z"),
    });
    expect(
      triggersOf(commitBotTriggerEdit(list, [], { original: fresh, isNew: true }, fresh)).at(-1),
    ).toMatchObject({ id: "t-new", dirty: true });

    // Opening and applying each kind untouched keeps it clean, so a Bot-only save sends nothing.
    for (const trigger of list) {
      const applied = triggersOf(
        commitBotTriggerEdit(list, [], { original: trigger, isNew: false }, { ...trigger }),
      );
      expect(applied.find((entry) => entry.id === trigger.id)?.dirty).toBe(false);
    }
    expect(event).toMatchObject({
      eventName: "git.remote_ref.updated",
      eventRef: "refs/heads/main",
      eventCooldownSeconds: "120",
      eventDelayAmount: "10",
      eventDelayUnit: "minutes",
    });
    expect(signed).toMatchObject({ signatureEnabled: true, hasStoredSecret: true });

    // Each event-only field, including clearing it or setting zero, marks only that trigger dirty.
    for (const change of [
      { eventRef: "" },
      { eventRef: "refs/heads/release" },
      { eventCooldownSeconds: "" },
      { eventCooldownSeconds: "60" },
      { eventDelayAmount: "" },
      { eventDelayAmount: "0" },
      { eventDelayUnit: "hours" as const },
      { eventName: "host.disk.low" as const },
    ]) {
      const applied = triggersOf(
        commitBotTriggerEdit(list, [], { original: event, isNew: false }, { ...event, ...change }),
      );
      expect(applied.find((entry) => entry.id === event.id)).toMatchObject({
        ...change,
        dirty: true,
      });
      expect(applied.filter((entry) => entry.dirty).map((entry) => entry.id)).toEqual([event.id]);
    }
  });

  it("omits untouched webhook fields, persists generated titles on partial save, skips clean past once triggers, and normalizes 360 min to 6 hours", () => {
    const unsignedWebhook: ScheduledTask = {
      id: ScheduledTaskId.make("trig-wh"),
      botId: "bot-1",
      title: "Hook",
      prompt: "",
      enabled: true,
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: null, dedupe: {} },
      projectId: ProjectId.make("project"),
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: { path: "/hooks/trig-wh", url: null, hasSecret: false },
    };
    const baseline = taskToBotTriggerDraft(unsignedWebhook);
    const liveSigned: ScheduledTask = {
      ...unsignedWebhook,
      schedule: {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: 30,
        dedupe: { replayKey: "{{headers.id}}" },
      },
      webhook: { path: "/hooks/trig-wh", url: null, hasSecret: true },
    };
    const serialized = botTriggerScheduleFromDraft(
      { ...baseline, name: "Renamed", dirty: true },
      { liveTask: liveSigned },
    );
    expect(serialized).toEqual({ type: "webhook" });
    expect(serialized).not.toHaveProperty("signature");
    expect(serialized).not.toHaveProperty("maxDeliveryAgeMinutes");
    expect(serialized).not.toHaveProperty("dedupe");
    expect(serialized).not.toHaveProperty("filters");

    const nowMs = Date.parse("2026-12-17T09:00:00Z");
    const first = createEmptyBotTriggerDraft(() => "trig-1", { nowMs });
    const second = createEmptyBotTriggerDraft(() => "trig-2", { nowMs });
    const savedBot = {
      id: "bot-1",
      name: "Helper",
      instructions: "Help",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const title2 = resolveBotTriggerTitle(second, [first, second], { nowMs });
    expect(title2).toBe("Every 30 minutes (2)");
    const partial = applyBotSaveResult(
      {
        ...createDraft(ProjectId.make("project"), savedBot.modelSelection),
        bot: null,
        botBaseline: null,
        botTriggers: [first, second],
        removedBotTriggerIds: [],
      },
      savedBot,
      {
        botSaved: true,
        botError: null,
        savedTriggerIds: [second.id],
        deletedTriggerIds: [],
        failures: [
          {
            triggerId: first.id,
            title: "Every 30 minutes",
            action: "upsert",
            message: "Timeout",
          },
        ],
      },
      undefined,
      {
        [second.id]: {
          savedTitle: title2,
          savedSchedule: { type: "interval", everyMs: 1_800_000 },
        },
      },
    );
    const persistedSecond = partial.botTriggers?.[1];
    expect(persistedSecond).toBeDefined();
    if (!persistedSecond) throw new Error("expected persisted second trigger");
    expect(persistedSecond.name).toBe("Every 30 minutes (2)");
    const third = createEmptyBotTriggerDraft(() => "trig-3", { nowMs });
    const fourth = createEmptyBotTriggerDraft(() => "trig-4", { nowMs });
    expect(resolveBotTriggerTitle(third, [persistedSecond, third], { nowMs })).toBe(
      "Every 30 minutes",
    );
    expect(resolveBotTriggerTitle(fourth, [persistedSecond, third, fourth], { nowMs })).toBe(
      "Every 30 minutes (3)",
    );

    const threeSixty = createEmptyBotTriggerDraft(() => "trig-360", {
      nowMs,
    });
    expect(
      normalizeFriendlyBotTrigger({
        ...threeSixty,
        intervalAmount: "360",
        intervalUnit: "minutes",
      }),
    ).toMatchObject({ intervalAmount: "6", intervalUnit: "hours" });

    // Clean persisted once trigger whose time has passed must not block retrying another trigger.
    const cleanPastOnce = {
      ...createEmptyBotTriggerDraft(() => "trig-once", {
        mode: "once",
        nowMs,
      }),
      persisted: true,
      dirty: false,
      savedRunAt: "2026-12-17T10:00:00.000Z",
    };
    expect(
      countInvalidBotTriggers([cleanPastOnce], {
        nowMs: Date.parse("2026-12-17T12:00:00Z"),
        offersOnce: true,
      }),
    ).toBe(0);
  });
});
