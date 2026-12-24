import { botPreset } from "@t3tools/client-runtime/bot-editor";
import {
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  resolveBotTriggerTitle,
  resolveBotTriggerWebhookSignatureConflict,
  taskToBotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { describe, expect, it } from "@effect/vitest";
import { initializeGT, m } from "gt-i18n";
import {
  addBotSkill,
  applyBotSaveResult,
  botTriggerEditTarget,
  commitBotTriggerEdit,
  commitBotTriggerList,
  countInvalidBotTriggers,
  isBotFieldsDirty,
  liveBotTriggerConflict,
  normalizeFriendlyBotTrigger,
  removeBotTriggerEdit,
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
import { cannotInheritWebhookSettings } from "@t3tools/client-runtime/scheduled-task-webhook";

import {
  changeDraftProject,
  clearScheduledTaskEditorSession,
  createDraft,
  editDraft,
  hasScheduledTaskDraftChanges,
  readScheduledTaskEditorSession,
  scheduledTaskEditorHasChanges,
  setScheduledTaskEditorSession,
  rebaseScheduledTaskEditorSession,
  scheduledTaskDefaultModel,
  unbindDraftFromThread,
} from "./scheduledTaskDraft.ts";
import { scheduleFromDraft } from "./scheduledTaskForm.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const thread1 = ThreadId.make("thread-1");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const task = {
  id: ScheduledTaskId.make("task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: projectA,
  threadId: thread1,
  threadMode: "continue",
  sendMode: "queue",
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

function editorSession(saved: ScheduledTask) {
  const draft = editDraft(saved);
  const environmentId = EnvironmentId.make("env");
  return {
    key: "session",
    initialEnvironmentId: environmentId,
    initialDraft: draft,
    environmentId,
    draft,
    base: draft,
  };
}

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

  it("unbinds a thread and moves root checkouts back to a fresh worktree", () => {
    const bound = {
      ...createDraft(projectA, selection),
      threadId: thread1,
      threadMode: "continue" as const,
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
      ...createDraft(projectA, selection),
      threadId: thread1,
      threadMode: "continue" as const,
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
      sendMode: "queue",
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
      sendMode: "queue",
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
      sendMode: "queue",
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
      base: initDraft,
    });
    expect(scheduledTaskEditorHasChanges(readScheduledTaskEditorSession())).toBe(false);
    setScheduledTaskEditorSession({
      key: "route-1:env-1:new",
      initialEnvironmentId: envId,
      initialDraft: initDraft,
      environmentId: envId,
      draft: { ...initDraft, title: "Edited" },
      base: initDraft,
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
      base: initDraft,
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

  it("lands open trigger edits on the same trigger ID or surfaces a conflict", () => {
    const task = (
      id: string,
      schedule: ScheduledTask["schedule"],
      extra?: Partial<ScheduledTask>,
    ) =>
      ({
        id: ScheduledTaskId.make(id),
        botId: "bot-1",
        title: id,
        prompt: "",
        enabled: true,
        schedule,
        projectId: projectA,
        threadId: null,
        workspaceStrategy: { type: "root" },
        sendMode: "queue",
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
        ...extra,
      }) satisfies ScheduledTask;
    const intervalTask = task("interval", { type: "interval", everyMs: 3_600_000 });
    const onceTask = task("once", { type: "once", runAt: "2027-01-02T09:00:00.000Z" });
    const fixedTask = task("fixed", { type: "fixed_time", timeOfDay: "07:00", weekdays: [1, 3] });
    const signedTask = task(
      "signed",
      {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        filters: [{ path: "body.ref", op: "equals", value: "refs/heads/main" }],
      },
      { webhook: { path: "/hooks/tok", url: null, hasSecret: true } },
    );
    const eventTask = task("event", {
      type: "event",
      event: "git.remote_ref.updated",
      ref: "refs/heads/main",
      delaySeconds: 300,
      cooldownSeconds: 900,
    });
    const tasks = [intervalTask, onceTask, fixedTask, signedTask, eventTask];
    const loaded = tasks.map(taskToBotTriggerDraft);
    const [interval, once, fixed, signed, event] = loaded as [
      (typeof loaded)[number],
      (typeof loaded)[number],
      (typeof loaded)[number],
      (typeof loaded)[number],
      (typeof loaded)[number],
    ];

    // Reorder while the event editor is open: the edit still lands on the event trigger only.
    const eventTarget = botTriggerEditTarget(event, false);
    const reordered = [event, signed, fixed, once, interval];
    const renamed = commitBotTriggerEdit(reordered, eventTarget, { ...event, name: "On push" });
    if (!("triggers" in renamed)) throw new Error("expected the edit to apply");
    expect(renamed.triggers.map((entry) => entry.id)).toEqual(reordered.map((entry) => entry.id));
    expect(renamed.triggers.filter((entry) => entry.dirty).map((entry) => entry.id)).toEqual([
      event.id,
    ]);
    expect(botTriggerScheduleFromDraft(renamed.triggers[0]!)).toEqual(eventTask.schedule);

    // Deleting a sibling while open is fine; deleting the open trigger never re-appends it.
    const withoutSibling = loaded.filter((entry) => entry.id !== fixed.id);
    expect(commitBotTriggerEdit(withoutSibling, eventTarget, event)).toHaveProperty("triggers");
    const withoutEvent = loaded.filter((entry) => entry.id !== event.id);
    expect(commitBotTriggerEdit(withoutEvent, eventTarget, { ...event, name: "x" })).toEqual({
      conflict: "removed",
    });
    expect(removeBotTriggerEdit(withoutEvent, [], eventTarget, "Event")).toEqual({
      conflict: "removed",
    });

    // A concurrent replacement of the same ID is refused instead of overwritten.
    const replaced = loaded.map((entry) =>
      entry.id === event.id ? { ...entry, eventCooldownSeconds: "120", dirty: true } : entry,
    );
    expect(commitBotTriggerEdit(replaced, eventTarget, { ...event, name: "x" })).toEqual({
      conflict: "changed",
    });
    expect(removeBotTriggerEdit(replaced, [], eventTarget, "Event")).toEqual({
      conflict: "changed",
    });
    expect(
      commitBotTriggerEdit(loaded, eventTarget, { ...event, id: interval.id, name: "x" }),
    ).toEqual({ conflict: "changed" });

    // Removing by ID after a reorder removes that trigger only and records its deletion.
    const removed = removeBotTriggerEdit(reordered, [], botTriggerEditTarget(fixed, false), "x");
    if (!("triggers" in removed)) throw new Error("expected the removal to apply");
    expect(removed.triggers.map((entry) => entry.id)).not.toContain(fixed.id);
    expect(removed.triggers).toHaveLength(4);
    expect(removed.removed).toEqual([{ id: fixed.id, title: "fixed" }]);

    // A new trigger appends once; a colliding ID never overwrites.
    const fresh = createEmptyBotTriggerDraft(() => "fresh", { mode: "event", nowMs: 0 });
    const added = commitBotTriggerEdit(loaded, botTriggerEditTarget(fresh, true), fresh);
    if (!("triggers" in added)) throw new Error("expected the add to apply");
    expect(added.triggers.at(-1)).toMatchObject({ id: fresh.id, dirty: true, mode: "event" });
    expect(
      commitBotTriggerEdit(loaded, botTriggerEditTarget({ ...fresh, id: event.id }, true), {
        ...fresh,
        id: event.id,
      }),
    ).toEqual({ conflict: "changed" });

    // Every mode survives an unrelated rename byte-for-byte, including the signed webhook.
    for (const [index, opened] of loaded.entries()) {
      const result = commitBotTriggerEdit(loaded, botTriggerEditTarget(opened, false), {
        ...opened,
        name: `${opened.name} renamed`,
      });
      if (!("triggers" in result)) throw new Error("expected the rename to apply");
      const schedule = botTriggerScheduleFromDraft(result.triggers[index]!, {
        liveTask: tasks[index],
      });
      if (opened.mode === "webhook") {
        expect(schedule).toMatchObject({ type: "webhook" });
        expect(schedule).not.toHaveProperty("signature");
        expect(resolveBotTriggerWebhookSignatureConflict(opened, signedTask)).toMatchObject({
          kind: "preserve",
        });
      } else {
        expect(schedule).toEqual(tasks[index]!.schedule);
      }
    }

    // Event-only edits, including clearing and zeroing delay and cooldown.
    const eventSchedule = (patch: Partial<typeof event>) => {
      const result = commitBotTriggerEdit(loaded, eventTarget, { ...event, ...patch });
      if (!("triggers" in result)) throw new Error("expected the edit to apply");
      const saved = result.triggers.find((entry) => entry.id === event.id)!;
      expect(saved.dirty).toBe(true);
      return botTriggerScheduleFromDraft(saved);
    };
    expect(eventSchedule({ eventName: "host.disk.low", eventRef: "" })).toEqual({
      type: "event",
      event: "host.disk.low",
      delaySeconds: 300,
      cooldownSeconds: 900,
    });
    expect(eventSchedule({ eventRef: "refs/heads/ultra" })).toMatchObject({
      ref: "refs/heads/ultra",
    });
    expect(eventSchedule({ eventDelayAmount: "" })).not.toHaveProperty("delaySeconds");
    expect(eventSchedule({ eventDelayAmount: "0" })).not.toHaveProperty("delaySeconds");
    expect(eventSchedule({ eventDelayUnit: "hours" })).toMatchObject({ delaySeconds: 18_000 });
    expect(eventSchedule({ eventCooldownSeconds: "" })).not.toHaveProperty("cooldownSeconds");
    expect(eventSchedule({ eventCooldownSeconds: "60" })).toMatchObject({ cooldownSeconds: 60 });
    expect(eventSchedule({ eventCooldownSeconds: "0" })).toBeNull();

    // Saving a trigger straight to its host checks the host copy it opened on.
    expect(liveBotTriggerConflict(event, tasks)).toBeNull();
    expect(liveBotTriggerConflict(event, null)).toBeNull();
    expect(liveBotTriggerConflict(fresh, [])).toBeNull();
    expect(liveBotTriggerConflict(event, [intervalTask])).toBe("removed");
    expect(
      liveBotTriggerConflict(event, [
        {
          ...eventTask,
          schedule: { type: "event", event: "git.remote_ref.updated", ref: "refs/heads/main" },
        },
      ]),
    ).toBe("changed");
    expect(
      liveBotTriggerConflict(event, [{ ...eventTask, nextRunAt: "2027-01-01T00:00:00.000Z" }]),
    ).toBeNull();
  });

  it("keeps what the user changed when the task is updated elsewhere", () => {
    const opened = editorSession({ ...task, threadId: null });
    const edited = {
      ...opened,
      draft: { ...opened.draft, prompt: "Check all open tickets", enabled: false },
    };
    const paused = rebaseScheduledTaskEditorSession(edited, {
      ...task,
      enabled: false,
      title: "Triage",
      sendMode: "auto",
    });
    expect(paused.draft).toMatchObject({
      prompt: "Check all open tickets",
      title: "Triage",
      sendMode: "auto",
      enabled: false,
      threadId: thread1,
    });
    // The server reaching the user's value and leaving it again does not undo their choice.
    expect(rebaseScheduledTaskEditorSession(paused, task).draft).toMatchObject({
      prompt: "Check all open tickets",
      title: "Review issues",
      enabled: false,
    });
  });

  it("keeps a checkout saved elsewhere out of a project chosen here", () => {
    const rooted = {
      ...task,
      threadId: null,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
    } satisfies ScheduledTask;
    const opened = editorSession(rooted);
    const rebased = rebaseScheduledTaskEditorSession(
      { ...opened, draft: changeDraftProject(opened.draft, projectB) },
      { ...rooted, workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/wt" } },
    );
    expect(rebased.draft).toMatchObject({
      projectId: projectB,
      workspace: "root",
      checkoutPath: "",
    });
  });

  it("keeps webhook settings saved elsewhere while its filters are being edited", () => {
    const webhook = {
      ...task,
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action", op: "equals", value: "opened" }],
      },
    } satisfies ScheduledTask;
    const opened = editorSession(webhook);
    const filters = opened.draft.schedule.filters.map((filter) => ({
      ...filter,
      value: "reopened",
    }));
    const dedupe = { replayKey: "{{headers.delivery-id}}" };
    const rebased = rebaseScheduledTaskEditorSession(
      { ...opened, draft: { ...opened.draft, schedule: { ...opened.draft.schedule, filters } } },
      { ...webhook, schedule: { ...webhook.schedule, maxDeliveryAgeMinutes: 5, dedupe } },
    );
    expect(rebased.draft.schedule).toMatchObject({
      maxDeliveryAgeMinutes: "5",
      replayKey: dedupe.replayKey,
      filters,
    });
    expect(scheduleFromDraft(rebased.draft.schedule)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: 5,
      filters: [{ path: "body.action", op: "equals", value: "reopened" }],
    });
  });

  it("sends reverted webhook fields after concurrent remote edits", () => {
    const webhook = {
      ...task,
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action", op: "equals", value: "opened" }],
        dedupe: { replayKey: "{{headers.delivery-id}}" },
      },
    } satisfies ScheduledTask;
    const opened = editorSession(webhook);
    const local = {
      ...opened,
      draft: {
        ...opened.draft,
        schedule: {
          ...opened.draft.schedule,
          filters: opened.draft.schedule.filters.map((filter) => ({
            ...filter,
            value: "local",
          })),
          replayKey: "{{headers.local-id}}",
        },
      },
    };
    const remote = {
      ...webhook,
      schedule: {
        ...webhook.schedule,
        filters: [{ path: "body.action", op: "equals", value: "remote" }],
        dedupe: { replayKey: "{{headers.remote-id}}" },
      },
    } satisfies ScheduledTask;
    const rebased = rebaseScheduledTaskEditorSession(local, remote);
    const reverted = {
      ...rebased,
      draft: {
        ...rebased.draft,
        schedule: {
          ...rebased.draft.schedule,
          filters: opened.draft.schedule.filters,
          replayKey: opened.draft.schedule.replayKey,
        },
      },
    };
    // A later update of another field must not take the restored values for untouched ones.
    const renamed = rebaseScheduledTaskEditorSession(reverted, { ...remote, title: "Renamed" });
    expect(scheduleFromDraft(renamed.draft.schedule)).toMatchObject({
      dedupe: { replayKey: "{{headers.delivery-id}}" },
      filters: [{ path: "body.action", op: "equals", value: "opened" }],
    });
  });

  it("saves the webhook settings the form shows after the schedule type changed elsewhere", () => {
    const filters = [{ path: "body.action", op: "equals", value: "opened" }] as const;
    const dedupe = { replayKey: "{{headers.delivery-id}}" };
    const webhook = {
      ...task,
      schedule: { type: "webhook", signature: null, filters, dedupe },
    } satisfies ScheduledTask;
    const toSave = (session: ReturnType<typeof editorSession>, live: ScheduledTask) => {
      const rebased = rebaseScheduledTaskEditorSession(session, live);
      return scheduleFromDraft(
        rebased.draft.schedule,
        cannotInheritWebhookSettings(rebased.base.schedule.mode, live.schedule.type),
      );
    };

    // The server dropped the filters and key with the webhook, so leaving them out loses them.
    const openedWebhook = editorSession(webhook);
    const aged = {
      ...openedWebhook,
      draft: {
        ...openedWebhook.draft,
        schedule: { ...openedWebhook.draft.schedule, maxDeliveryAgeMinutes: "5" },
      },
    };
    expect(toSave(aged, task)).toMatchObject({ maxDeliveryAgeMinutes: 5, filters, dedupe });
    // Still a webhook on both sides: untouched settings stay out, so the server keeps its own.
    expect(toSave(aged, webhook)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: 5,
    });

    // Switched to a blank webhook here while another device saved a populated one: blanks clear it.
    const openedInterval = editorSession(task);
    const switched = {
      ...openedInterval,
      draft: {
        ...openedInterval.draft,
        schedule: { ...openedInterval.draft.schedule, mode: "webhook" as const },
      },
    };
    expect(toSave(switched, webhook)).toMatchObject({ filters: [], dedupe: {} });
    // Typed to match that webhook: still sent, since it may be gone when the save arrives.
    const typed = {
      ...switched,
      draft: {
        ...switched.draft,
        schedule: {
          ...switched.draft.schedule,
          replayKey: dedupe.replayKey,
          filters: editDraft(webhook).schedule.filters,
        },
      },
    };
    expect(toSave(typed, webhook)).toMatchObject({ filters, dedupe });
  });
});
