import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderInstanceId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  botTriggerScheduleFromDraft,
  createEmptyBotTriggerDraft,
  resolveBotTriggerTitle,
  taskToBotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  addBotSkill,
  applyBotSaveResult,
  commitBotTriggerList,
  countInvalidBotTriggers,
  isBotFieldsDirty,
  normalizeFriendlyBotTrigger,
  removeBotTriggerFromList,
  toggleBotSkill,
} from "./botFormHelpers";
import {
  changeDraftProject,
  createDraft,
  editDraft,
  hasScheduledTaskDraftChanges,
  scheduledTaskDefaultModel,
  DEFAULT_SCHEDULE,
  scheduleDraftForTask,
  scheduleFromDraft,
} from "./scheduledTaskDraft";

describe("scheduleDraftForTask", () => {
  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null, dedupe: {} });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });

  it("round-trips webhook filters and refuses an invalid one", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.label.name", op: "in", value: ["needs review", "agent:fix"] },
    ] as const;
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, filters } });
    // Untouched rows are left out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(1) })).toMatchObject({
      filters: filters.slice(1),
    });
    expect(
      scheduleFromDraft({ ...draft, filters: [{ id: "f1", path: "", op: "exists", value: "" }] }),
    ).toBeNull();
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", ""])("rejects invalid interval minutes: %s", (intervalMinutes) => {
    expect(
      scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
    ).toBeNull();
  });
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const resolve = scheduledTaskDefaultModel;
  it("prefers the project's configured model", () => {
    expect(resolve(config, { id: projectId, defaultModelSelection: projectSelection })).toEqual(
      projectSelection,
    );
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...config.settings,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: projectSelection },
            },
          },
        },
        { id: projectId },
      ),
    ).toEqual(projectSelection);
  });
});

describe("scheduled task worktree base", () => {
  const rootTask = {
    id: ScheduledTaskId.make("task"),
    title: "Review issues",
    prompt: "Review open issues",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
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

  it("clears the old project's base branch and checkout when the project changes", () => {
    const other = ProjectId.make("other");
    const worktree = editDraft({
      ...rootTask,
      workspaceStrategy: { type: "worktree", baseRef: "release", startFromOrigin: false },
    });
    expect(changeDraftProject(worktree, rootTask.projectId)).toBe(worktree);
    expect(changeDraftProject(worktree, other)).toMatchObject({
      projectId: other,
      workspace: "worktree",
      baseRef: "",
      startFromOrigin: false,
    });
    const checkout = editDraft({
      ...rootTask,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/work/project-a" },
    });
    const movedCheckout = changeDraftProject(checkout, other);
    expect(movedCheckout).toMatchObject({ workspace: "existing_worktree", checkoutPath: "" });
    expect(changeDraftProject(movedCheckout, rootTask.projectId).checkoutPath).toBe(
      "/work/project-a",
    );
    const bound = editDraft({
      ...rootTask,
      threadId: ThreadId.make("thread-bound"),
      threadMode: "continue",
    });
    const moved = changeDraftProject(bound, other);
    expect(moved.threadId).toBeNull();
    expect(changeDraftProject(moved, rootTask.projectId).threadId).toBe("thread-bound");
  });
});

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
    expect(commitBotTriggerList([persisted], 0, { ...persisted })[0]?.dirty).toBe(false);
    expect(commitBotTriggerList([persisted], 0, { ...persisted, name: "Updated" })[0]?.dirty).toBe(
      true,
    );

    // Removing unsaved draft emits no server delete; removing persisted trigger records explicit removal.
    expect(removeBotTriggerFromList([fresh], [], 0, "Every 30 minutes").removed).toEqual([]);
    expect(removeBotTriggerFromList([persisted, fresh], [], 0, "Morning").removed).toEqual([
      { id: "trig-1", title: "Morning" },
    ]);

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
