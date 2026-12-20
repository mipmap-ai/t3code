import { botPreset } from "@t3tools/client-runtime/bot-editor";
import {
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  resolveBotTriggerTitle,
  taskToBotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { describe, expect, it } from "@effect/vitest";
import { initializeGT, m } from "gt-i18n";
import {
  addBotSkill,
  applyBotSaveResult,
  commitBotTriggerList,
  countInvalidBotTriggers,
  isBotFieldsDirty,
  normalizeFriendlyBotTrigger,
  removeBotTriggerFromList,
  toggleBotSkill,
} from "./botFormHelpers.ts";
import { describeSchedule } from "./scheduledTaskForm.ts";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskId,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";

import {
  changeDraftProject,
  clearScheduledTaskEditorSession,
  createDraft,
  editDraft,
  hasScheduledTaskDraftChanges,
  readScheduledTaskEditorSession,
  scheduledTaskEditorHasChanges,
  setScheduledTaskEditorSession,
  moveDraftToThread,
  scheduledTaskDefaultModel,
  unbindDraftFromThread,
} from "./scheduledTaskDraft.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const thread1 = ThreadId.make("thread-1");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

describe("scheduledTaskDraft", () => {
  it("keeps Bot instructions out of trigger assignments and preserves saved model options", () => {
    const draft = createDraft(projectA, selection);
    const bot = {
      id: "sample",
      name: "Fixture",
      instructions: "Review",
      description: "Legacy hidden summary",
      enabled: true,
      projectId: projectB,
      modelSelection: { ...selection, options: [{ id: "effort", value: "low" }] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      threadMode: "fresh_session",
      scheduling: "self",
      limitMinutes: 3,
    } as const;
    const edit = { ...draft, ...botPreset({ kind: "edit", bot }) };
    expect(edit).not.toHaveProperty("description");
    expect(isBotFieldsDirty(bot, { ...bot, description: "" })).toBe(false);
    expect(edit).toMatchObject({
      prompt: bot.instructions,
      limit: "3",
      modelSelection: bot.modelSelection,
    });
    expect(hasScheduledTaskDraftChanges(edit, { ...edit, limit: "" })).toBe(true);
    expect({ ...draft, ...botPreset({ kind: "trigger", bot }) }).toMatchObject({
      triggerBotId: bot.id,
      projectId: projectB,
      prompt: "",
      threadId: null,
    });
  });

  it("defaults new drafts to a new worktree starting from origin in full-access mode", () => {
    const draft = createDraft(projectA, selection);
    expect(draft.workspace).toBe("worktree");
    expect(draft.startFromOrigin).toBe(true);
    expect(draft.threadMode).toBe("new_thread");
    expect(draft.runtimeMode).toBe("full-access");
  });

  it("binds a thread and switches new_thread mode to continue", () => {
    const draft = createDraft(projectA, selection);
    const bound = moveDraftToThread(draft, { id: thread1, projectId: projectB });
    expect(bound.threadId).toBe(thread1);
    expect(bound.projectId).toBe(projectB);
    expect(bound.threadMode).toBe("continue");
  });

  it("unbinds a thread and moves root checkouts back to a fresh worktree", () => {
    const bound = {
      ...moveDraftToThread(createDraft(projectA, selection), { id: thread1, projectId: projectA }),
      workspace: "root" as const,
      startFromOrigin: false,
    };
    const unbound = unbindDraftFromThread(bound);
    expect(unbound.threadId).toBeNull();
    expect(unbound.workspace).toBe("worktree");
    expect(unbound.startFromOrigin).toBe(true);
  });

  it("clears branch, checkout path, and thread when changing projects", () => {
    const draft = {
      ...moveDraftToThread(createDraft(projectA, selection), { id: thread1, projectId: projectA }),
      baseRef: "develop",
      checkoutPath: "/repo/wt",
    };
    const changed = changeDraftProject(draft, projectB);
    expect(changed.projectId).toBe(projectB);
    expect(changed.threadId).toBeNull();
    expect(changed.baseRef).toBe("");
    expect(changed.checkoutPath).toBe("");
  });

  it("restores the saved thread and checkout when the project changes back", () => {
    const task = {
      id: ScheduledTaskId.make("task"),
      title: "Review issues",
      prompt: "Review open issues",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: projectA,
      threadId: thread1,
      threadMode: "continue",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/wt" },
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-09-17T00:00:00.000Z",
      updatedAt: "2026-09-17T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    } satisfies ScheduledTask;
    const moved = changeDraftProject(editDraft(task), projectB);
    expect(moved).toMatchObject({ threadId: null, checkoutPath: "" });
    expect(changeDraftProject(moved, projectA)).toMatchObject({
      threadId: thread1,
      checkoutPath: "/repo/wt",
    });
    expect(changeDraftProject({ ...moved, threadMode: "new_thread" }, projectA)).toMatchObject({
      threadId: null,
      checkoutPath: "/repo/wt",
    });
  });

  it("keeps a default model saved as the alias of the provider's default", () => {
    const antigravity = ProviderInstanceId.make("antigravity");
    const saved = {
      instanceId: antigravity,
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [{ id: "thought_level", value: "high" }],
    };
    const config = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: saved,
        providerInstances: { [antigravity]: { driver: "antigravity", enabled: true } },
      },
      providers: [
        {
          instanceId: antigravity,
          driver: "antigravity",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "gemini-3.8-flash", name: "Flash", isCustom: false, capabilities: null },
            {
              slug: "gemini-4-carbon",
              name: "Carbon",
              isCustom: false,
              isDefault: true,
              aliases: [ANTIGRAVITY_DEFAULT_MODEL],
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(config, null)).toEqual(saved);
  });

  it("detects draft changes accurately", () => {
    const initial = createDraft(projectA, selection);
    expect(hasScheduledTaskDraftChanges(initial, { ...initial })).toBe(false);
    expect(
      hasScheduledTaskDraftChanges(initial, { ...initial, runtimeMode: "approval-required" }),
    ).toBe(true);
    expect(
      hasScheduledTaskDraftChanges(initial, {
        ...initial,
        skills: addBotSkill(initial.skills, "review"),
      }),
    ).toBe(true);
    expect(hasScheduledTaskDraftChanges(initial, { ...initial, cloudMode: "any" })).toBe(true);
    expect(toggleBotSkill(["review"], "REVIEW")).toEqual([]);
  });

  it("keeps event trigger data through Bot-only saves and marks each event-only edit dirty", () => {
    const eventTask: ScheduledTask = {
      id: ScheduledTaskId.make("trig-event"),
      botId: "bot-1",
      title: "On push",
      prompt: "Review the push",
      enabled: true,
      schedule: {
        type: "event",
        event: "git.remote_ref.updated",
        ref: "refs/heads/main",
        delaySeconds: 120,
        cooldownSeconds: 900,
      },
      projectId: projectA,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: selection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const loaded = taskToBotTriggerDraft(eventTask);
    // A Bot-only save sends only dirty triggers; reopening and applying unchanged stays clean.
    const untouched = commitBotTriggerList([loaded], 0, { ...loaded });
    expect(untouched.filter((trigger) => trigger.dirty)).toEqual([]);
    expect(botTriggerScheduleFromDraft(untouched[0]!)).toEqual(eventTask.schedule);
    // Renaming in the legacy editor keeps the event, ref, delay and cooldown.
    const renamed = commitBotTriggerList([loaded], 0, { ...loaded, name: "On main push" })[0]!;
    expect(renamed.dirty).toBe(true);
    expect(botTriggerScheduleFromDraft(renamed)).toEqual(eventTask.schedule);

    for (const edit of [
      { eventName: "host.disk.low" as const },
      { eventRef: "" },
      { eventRef: "refs/heads/ultra" },
      { eventDelayAmount: "" },
      { eventDelayAmount: "0" },
      { eventDelayUnit: "hours" as const },
      { eventCooldownSeconds: "60" },
    ]) {
      expect(commitBotTriggerList([loaded], 0, { ...loaded, ...edit })[0]?.dirty).toBe(true);
    }
  });

  it("tracks Bot triggers, explicit removals, and partial-save retry state cleanly", () => {
    const base = createDraft(projectA, selection);
    const persisted = taskToBotTriggerDraft({
      id: ScheduledTaskId.make("trig-1"),
      botId: "bot-1",
      title: "Morning",
      prompt: "Check logs",
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      projectId: projectA,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: selection,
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
    expect(commitBotTriggerList([persisted], 0, { ...persisted })[0]?.dirty).toBe(false);
    expect(
      commitBotTriggerList([persisted], 0, { ...persisted, name: "Weekday check" })[0]?.dirty,
    ).toBe(true);
    expect(removeBotTriggerFromList([fresh], [], 0, "Every 30 minutes").removed).toEqual([]);
    expect(removeBotTriggerFromList([persisted, fresh], [], 0, "Morning").removed).toEqual([
      { id: "trig-1", title: "Morning" },
    ]);

    const savedBot = {
      id: "bot-1",
      name: "Monitor",
      instructions: "Watch alerts",
      description: "",
      enabled: true,
      projectId: projectA,
      modelSelection: selection,
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
      skills: ["review"],
      cloudMode: "pinned" as const,
    };
    const afterPartial = applyBotSaveResult(
      {
        ...base,
        bot: null,
        botBaseline: null,
        botTriggers: [{ ...persisted, dirty: true }, fresh],
        removedBotTriggerIds: [{ id: ScheduledTaskId.make("trig-del"), title: "Old" }],
      },
      savedBot,
      {
        botSaved: true,
        botError: null,
        savedTriggerIds: [persisted.id],
        deletedTriggerIds: [ScheduledTaskId.make("trig-del")],
        failures: [
          {
            triggerId: fresh.id,
            title: "Every 30 minutes",
            action: "upsert",
            message: "Server unavailable",
          },
        ],
      },
    );
    expect(afterPartial.bot).toEqual(savedBot);
    expect(isBotFieldsDirty(afterPartial.botBaseline, savedBot)).toBe(false);
    expect(isBotFieldsDirty(savedBot, { ...savedBot, mcpTool: { enabled: true } })).toBe(true);
    expect(isBotFieldsDirty({ ...savedBot, mcpTool: { enabled: false } }, savedBot)).toBe(false);
    expect(afterPartial.removedBotTriggerIds).toEqual([]);
    expect(afterPartial.botTriggers?.[0]).toMatchObject({ persisted: true, dirty: false });
    expect(afterPartial.botTriggers?.[1]).toMatchObject({ persisted: false, dirty: true });
    expect(afterPartial.botSaveFailure).toContain("without duplicating the Bot");
  });

  it("omits untouched webhook fields, persists generated titles and savedRunAt on partial save, tracks dirty session state, and uses friendly 6-hour interval summaries", async () => {
    await initializeGT({ defaultLocale: "en", locales: ["en"] });
    const unsignedWebhook: ScheduledTask = {
      id: ScheduledTaskId.make("trig-wh"),
      botId: "bot-1",
      title: "Hook",
      prompt: "",
      enabled: true,
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: null, dedupe: {} },
      projectId: projectA,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: selection,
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
        maxDeliveryAgeMinutes: 60,
        dedupe: { coalesceKey: "{{body.id}}" },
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
    const onceDraft = createEmptyBotTriggerDraft(() => "trig-once", {
      mode: "once",
      nowMs,
    });
    const failedDraft = createEmptyBotTriggerDraft(() => "trig-fail", {
      nowMs,
    });
    const savedBot = {
      id: "bot-1",
      name: "Monitor",
      instructions: "Watch alerts",
      description: "",
      enabled: true,
      projectId: projectA,
      modelSelection: selection,
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const afterPartial = applyBotSaveResult(
      {
        ...createDraft(projectA, selection),
        bot: null,
        botBaseline: null,
        botTriggers: [onceDraft, failedDraft],
        removedBotTriggerIds: [],
      },
      savedBot,
      {
        botSaved: true,
        botError: null,
        savedTriggerIds: [onceDraft.id],
        deletedTriggerIds: [],
        failures: [
          {
            triggerId: failedDraft.id,
            title: "Every 30 minutes",
            action: "upsert",
            message: "Timeout",
          },
        ],
      },
      undefined,
      {
        [onceDraft.id]: {
          savedRunAt: "2026-12-17T10:00:00.000Z",
          savedTitle: "Once · Dec 17, 10:00 AM",
        },
      },
    );
    expect(afterPartial.botTriggers?.[0]).toMatchObject({
      persisted: true,
      dirty: false,
      name: "Once · Dec 17, 10:00 AM",
      savedRunAt: "2026-12-17T10:00:00.000Z",
    });
    // Past scheduled time for the already-saved once trigger must not block retrying failedDraft.
    expect(
      countInvalidBotTriggers(afterPartial.botTriggers ?? [], {
        nowMs: Date.parse("2026-12-17T12:00:00Z"),
        offersOnce: true,
      }),
    ).toBe(0);

    // Post-save generated title persistence: removing failed first unnamed 30m trigger never reuses (2).
    const dup1 = createEmptyBotTriggerDraft(() => "dup-1", { nowMs });
    const dup2 = createEmptyBotTriggerDraft(() => "dup-2", { nowMs });
    const dup2Title = resolveBotTriggerTitle(dup2, [dup1, dup2], { nowMs });
    expect(dup2Title).toBe("Every 30 minutes (2)");
    const dupPartial = applyBotSaveResult(
      {
        ...createDraft(projectA, selection),
        bot: null,
        botBaseline: null,
        botTriggers: [dup1, dup2],
        removedBotTriggerIds: [],
      },
      savedBot,
      {
        botSaved: true,
        botError: null,
        savedTriggerIds: [dup2.id],
        deletedTriggerIds: [],
        failures: [
          {
            triggerId: dup1.id,
            title: "Every 30 minutes",
            action: "upsert",
            message: "Timeout",
          },
        ],
      },
      undefined,
      {
        [dup2.id]: {
          savedTitle: dup2Title,
          savedSchedule: { type: "interval", everyMs: 1_800_000 },
        },
      },
    );
    const savedDup2 = dupPartial.botTriggers?.[1];
    expect(savedDup2).toBeDefined();
    if (!savedDup2) throw new Error("expected persisted second trigger");
    expect(savedDup2.name).toBe("Every 30 minutes (2)");
    const dup3 = createEmptyBotTriggerDraft(() => "dup-3", { nowMs });
    const dup4 = createEmptyBotTriggerDraft(() => "dup-4", { nowMs });
    expect(resolveBotTriggerTitle(dup3, [savedDup2, dup3], { nowMs })).toBe("Every 30 minutes");
    expect(resolveBotTriggerTitle(dup4, [savedDup2, dup3, dup4], { nowMs })).toBe(
      "Every 30 minutes (3)",
    );

    // Editor session tracks initial baseline for dirty navigation guards and clears only by matching key.
    const envId = EnvironmentId.make("env-1");
    const initDraft = createDraft(projectA, selection);
    setScheduledTaskEditorSession({
      key: "route-1:env-1:new",
      initialEnvironmentId: envId,
      initialDraft: initDraft,
      environmentId: envId,
      draft: initDraft,
    });
    expect(scheduledTaskEditorHasChanges(readScheduledTaskEditorSession())).toBe(false);
    setScheduledTaskEditorSession({
      key: "route-1:env-1:new",
      initialEnvironmentId: envId,
      initialDraft: initDraft,
      environmentId: envId,
      draft: { ...initDraft, title: "Edited" },
    });
    expect(scheduledTaskEditorHasChanges(readScheduledTaskEditorSession())).toBe(true);
    // Opening a second Bot editor over an active dirty draft preserves the underlying draft and
    // restores it as active when the top editor closes.
    setScheduledTaskEditorSession({
      key: "route-2:env-1:edit:bot-joker",
      initialEnvironmentId: envId,
      initialDraft: initDraft,
      environmentId: envId,
      draft: initDraft,
    });
    expect(readScheduledTaskEditorSession()?.key).toBe("route-2:env-1:edit:bot-joker");
    expect(readScheduledTaskEditorSession("route-1:env-1:new")?.draft.title).toBe("Edited");
    clearScheduledTaskEditorSession("route-2:env-1:edit:bot-joker");
    expect(readScheduledTaskEditorSession()?.key).toBe("route-1:env-1:new");
    expect(scheduledTaskEditorHasChanges(readScheduledTaskEditorSession())).toBe(true);
    clearScheduledTaskEditorSession("other-key");
    expect(readScheduledTaskEditorSession()).not.toBeNull();
    clearScheduledTaskEditorSession("route-1:env-1:new");
    expect(readScheduledTaskEditorSession()).toBeNull();

    // Friendly interval summary: 360 min -> 6 hours in both editor draft and Bot list description.
    expect(
      normalizeFriendlyBotTrigger({
        ...failedDraft,
        intervalAmount: "360",
        intervalUnit: "minutes",
      }),
    ).toMatchObject({ intervalAmount: "6", intervalUnit: "hours" });
    expect(
      describeSchedule(
        { schedule: { type: "interval", everyMs: 360 * 60_000 }, nextRunAt: null },
        undefined,
        m,
        "en-US",
      ),
    ).toBe("Every 6 hours");
  });
});
