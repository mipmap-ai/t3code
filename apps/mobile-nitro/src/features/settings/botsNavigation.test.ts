import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import {
  AGENT_SETTINGS_ROWS,
  selectAutomationPageData,
  selectedSettingsRowId,
} from "./automationPages.ts";
import {
  parseBotSettingsTarget,
  planNitroBotSettingsNavigation,
} from "./botSettingsNavigation.logic.ts";
import { filterSettingsSections } from "./settingsSearch.ts";

describe("mobile-nitro Bots and Scheduled tasks navigation separation", () => {
  it("defines separate Agents navigation rows, icons, routes, search terms, and split selection", () => {
    expect(
      AGENT_SETTINGS_ROWS.map((row) => ({
        id: row.id,
        icon: row.icon,
        title: mSource(row.title),
        destination: row.destination,
      })),
    ).toEqual([
      {
        id: "providers",
        icon: "person.crop.circle",
        title: "Providers",
        destination: { kind: "page", screen: "Providers" },
      },
      {
        id: "threads",
        icon: "text.bubble",
        title: "Threads",
        destination: { kind: "server", page: "threads" },
      },
      {
        id: "bots",
        icon: "robot",
        title: "Bots",
        destination: { kind: "page", screen: "Bots" },
      },
      {
        id: "scheduled-tasks",
        icon: "clock",
        title: "Scheduled tasks",
        destination: { kind: "page", screen: "ScheduledTasks" },
      },
    ]);

    const sections = [
      {
        title: "Agents",
        rows: AGENT_SETTINGS_ROWS.map((row) => ({
          id: row.id,
          title: mSource(row.title),
          terms: row.terms,
        })),
      },
    ];
    expect(
      filterSettingsSections(sections, "bots", mSource).flatMap((s) => s.rows.map((r) => r.id)),
    ).toEqual(["bots"]);
    expect(
      filterSettingsSections(sections, "triggers", mSource).flatMap((s) => s.rows.map((r) => r.id)),
    ).toEqual(["bots"]);
    expect(
      filterSettingsSections(sections, "cron", mSource).flatMap((s) => s.rows.map((r) => r.id)),
    ).toEqual(["scheduled-tasks"]);
    expect(
      filterSettingsSections(sections, "automations", mSource).flatMap((s) =>
        s.rows.map((r) => r.id),
      ),
    ).toEqual(["bots", "scheduled-tasks"]);

    expect(selectedSettingsRowId({ name: "AccessPermissions", params: {} })).toBe("access");
    expect(selectedSettingsRowId({ name: "TextGeneratorModels", params: {} })).toBe("providers");
    expect(selectedSettingsRowId({ name: "CustomModel", params: {} })).toBe("providers");
    expect(selectedSettingsRowId({ name: "AccessClient", params: {} })).toBe("access");
    expect(selectedSettingsRowId({ name: "PairingLink", params: {} })).toBe("access");
    expect(selectedSettingsRowId({ name: "ToolsServer", params: {} })).toBe("tools");
    expect(selectedSettingsRowId({ name: "ProviderEnvironments", params: {} })).toBe("providers");
    expect(selectedSettingsRowId({ name: "Bots", params: {} })).toBe("bots");
    expect(selectedSettingsRowId({ name: "ScheduledTasks", params: {} })).toBe("scheduled-tasks");
    expect(selectedSettingsRowId({ name: "ScheduledTask", params: { botAction: "new" } })).toBe(
      "bots",
    );
    expect(selectedSettingsRowId({ name: "ScheduledTask", params: { botId: "bot:1" } })).toBe(
      "bots",
    );
    expect(selectedSettingsRowId({ name: "ScheduledTask", params: { taskId: null } })).toBe(
      "scheduled-tasks",
    );

    // Targeted Bot navigation on SettingsTab never dispatches SHOW_DETAIL: retained Settings detail
    // screens (unsaved Project rename, Worktrees draft, dirty editor) stay mounted without unmount
    // side effects, while an already-open matching Bot editor simply focuses the tab.
    const targetEnv = EnvironmentId.make("env-remote");
    const target = parseBotSettingsTarget({ environmentId: targetEnv, botId: "bot-joker" });
    expect(target).not.toBeNull();
    if (target !== null) {
      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-1",
          settingsStack: undefined,
          hasDirtyScheduledTaskEditor: false,
        }),
      ).toEqual({
        kind: "navigate-initial",
        params: { environmentId: targetEnv, botId: "bot-joker", requestId: "req-1" },
      });

      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-2",
          settingsStack: {
            key: "settings-stack",
            routes: [
              { key: "r-settings", name: "Settings" },
              { key: "r-projects", name: "Projects" },
              { key: "r-project", name: "Project", params: { groupKey: "g-1" } },
            ],
          },
          hasDirtyScheduledTaskEditor: false,
        }),
      ).toEqual({
        kind: "push-bots",
        stackKey: "settings-stack",
        params: { environmentId: targetEnv, botId: "bot-joker", requestId: "req-2" },
      });

      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-3",
          settingsStack: {
            key: "settings-stack",
            routes: [
              { key: "r-settings", name: "Settings" },
              { key: "r-worktrees", name: "ServerSettings", params: { page: "worktrees" } },
            ],
          },
          hasDirtyScheduledTaskEditor: false,
        }),
      ).toEqual({
        kind: "push-bots",
        stackKey: "settings-stack",
        params: { environmentId: targetEnv, botId: "bot-joker", requestId: "req-3" },
      });

      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-4",
          settingsStack: {
            key: "settings-stack",
            routes: [
              { key: "r-settings", name: "Settings" },
              { key: "r-bots", name: "Bots" },
              {
                key: "r-joker",
                name: "ScheduledTask",
                params: {
                  environmentId: targetEnv,
                  taskId: null,
                  botAction: "edit",
                  botId: "bot-joker",
                },
              },
            ],
          },
          hasDirtyScheduledTaskEditor: true,
        }),
      ).toEqual({ kind: "focus-tab" });

      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-5",
          settingsStack: {
            key: "settings-stack",
            routes: [
              { key: "r-settings", name: "Settings" },
              { key: "r-bots", name: "Bots" },
              {
                key: "r-other",
                name: "ScheduledTask",
                params: {
                  environmentId: targetEnv,
                  taskId: null,
                  botAction: "edit",
                  botId: "bot-other",
                },
              },
            ],
          },
          hasDirtyScheduledTaskEditor: true,
        }),
      ).toEqual({
        kind: "push-bots",
        stackKey: "settings-stack",
        params: { environmentId: targetEnv, botId: "bot-joker", requestId: "req-5" },
      });

      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-6",
          settingsStack: {
            key: "settings-stack",
            routes: [
              { key: "r-settings", name: "Settings" },
              { key: "r-bots", name: "Bots" },
              {
                key: "r-other",
                name: "ScheduledTask",
                params: {
                  environmentId: targetEnv,
                  taskId: null,
                  botAction: "edit",
                  botId: "bot-other",
                },
              },
            ],
          },
          hasDirtyScheduledTaskEditor: false,
        }),
      ).toEqual({
        kind: "pop-clean-editor-to-bots",
        stackKey: "settings-stack",
        params: { environmentId: targetEnv, botId: "bot-joker", requestId: "req-6" },
      });

      expect(
        planNitroBotSettingsNavigation({
          target,
          requestId: "req-7",
          settingsStack: {
            key: "settings-stack",
            routes: [
              { key: "r-settings", name: "Settings" },
              { key: "r-bots", name: "Bots" },
            ],
          },
          hasDirtyScheduledTaskEditor: false,
        }),
      ).toEqual({
        kind: "update-top-bots",
        stackKey: "settings-stack",
        routeKey: "r-bots",
        params: { environmentId: targetEnv, botId: "bot-joker", requestId: "req-7" },
      });
    }
  });

  it("returns to the Fleet through Overview and Manage without discarding a dirty Bot editor", () => {
    expect(selectedSettingsRowId({ name: "BotsManage", params: {} })).toBe("bots");
    expect(selectedSettingsRowId({ name: "BotOverview", params: { logicalBotId: "l" } })).toBe(
      "bots",
    );
    expect(
      selectedSettingsRowId({ name: "BotConfigureReview", params: { logicalBotId: "l" } }),
    ).toBe("bots");
    const targetEnv = EnvironmentId.make("env-remote");
    const target = parseBotSettingsTarget({ environmentId: targetEnv, botId: "bot-joker" })!;
    const editor = (botId: string) => ({
      key: `r-edit-${botId}`,
      name: "ScheduledTask",
      params: { environmentId: targetEnv, taskId: null, botAction: "edit", botId },
    });
    const plan = (
      routes: { key: string; name: string; params?: Record<string, unknown> }[],
      dirty: boolean,
      unsavedConfiguration = false,
    ) =>
      planNitroBotSettingsNavigation({
        target,
        requestId: "req",
        settingsStack: {
          key: "settings-stack",
          routes: [
            { key: "r-settings", name: "Settings" },
            { key: "r-bots", name: "Bots" },
            ...routes,
          ],
        },
        hasDirtyScheduledTaskEditor: dirty,
        hasUnsavedBotConfiguration: unsavedConfiguration,
      });
    const params = { environmentId: targetEnv, botId: "bot-joker", requestId: "req" };
    const overview = { key: "r-overview", name: "BotOverview", params: { logicalBotId: "l" } };
    const manage = { key: "r-manage", name: "BotsManage" };

    expect(plan([manage, overview], false)).toEqual({
      kind: "pop-clean-editor-to-bots",
      stackKey: "settings-stack",
      params,
    });
    expect(plan([manage, overview, editor("bot-other")], false)).toEqual({
      kind: "pop-clean-editor-to-bots",
      stackKey: "settings-stack",
      params,
    });
    // A dirty editor above the Fleet pages stays mounted; the request opens on top instead.
    expect(plan([overview, editor("bot-other")], true)).toEqual({
      kind: "push-bots",
      stackKey: "settings-stack",
      params,
    });
    // The exact host's editor is already open: focus it rather than reopening.
    expect(plan([overview, editor("bot-joker")], true)).toEqual({ kind: "focus-tab" });
    // A multi-host Configure draft or unfinished save stays mounted; a clean one pops.
    const configure = { key: "r-configure", name: "BotConfigure", params: { logicalBotId: "l" } };
    const review = { key: "r-review", name: "BotConfigureReview", params: { logicalBotId: "l" } };
    expect(plan([overview, configure, review], false, true)).toEqual({
      kind: "push-bots",
      stackKey: "settings-stack",
      params,
    });
    expect(plan([overview, configure, review], false, false)).toEqual({
      kind: "pop-clean-editor-to-bots",
      stackKey: "settings-stack",
      params,
    });
    // A field screen may hold typed text that is not staged, so it never pops.
    const field = {
      key: "r-field",
      name: "BotConfigureField",
      params: { logicalBotId: "l", field: "name" },
    };
    expect(plan([overview, configure, field], false, false)).toEqual({
      kind: "push-bots",
      stackKey: "settings-stack",
      params,
    });
    // A non-Bot page between keeps its state.
    expect(
      plan([overview, { key: "r-task", name: "ScheduledTask", params: { taskId: "t" } }], false),
    ).toEqual({ kind: "push-bots", stackKey: "settings-stack", params });
  });

  it("partitions Bots and owned triggers away from standalone Scheduled tasks (positive and negative)", () => {
    const bot: UltraBot = {
      id: "bot:release",
      name: "Release Bot",
      instructions: "Coordinate releases.",
      description: "Hidden legacy text",
      enabled: true,
      projectId: ProjectId.make("proj-1"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      threadMode: "new_thread",
      scheduling: "disabled",
      limitMinutes: null,
    };
    const ownedTrigger: ScheduledTask = {
      id: ScheduledTaskId.make("trig-1"),
      botId: bot.id,
      title: "Release trigger",
      prompt: "Check release tags",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId: bot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const standaloneTask: ScheduledTask = {
      ...ownedTrigger,
      id: ScheduledTaskId.make("task-1"),
      botId: undefined,
      title: "Nightly cleanup",
      prompt: "Prune stale caches",
    };

    const botsPage = selectAutomationPageData("bots", {
      bots: [bot],
      tasks: [ownedTrigger, standaloneTask],
    });
    expect(botsPage.bots.map((entry) => entry.name)).toEqual(["Release Bot"]);
    expect(botsPage.triggersByBotId.get(bot.id)?.map((entry) => entry.title)).toEqual([
      "Release trigger",
    ]);
    expect(botsPage.standaloneTasks).toEqual([]);

    const scheduledTasksPage = selectAutomationPageData("scheduledTasks", {
      bots: [bot],
      tasks: [ownedTrigger, standaloneTask],
    });
    expect(scheduledTasksPage.standaloneTasks.map((entry) => entry.title)).toEqual([
      "Nightly cleanup",
    ]);
    expect(scheduledTasksPage.bots).toEqual([]);
    expect(scheduledTasksPage.triggersByBotId.size).toBe(0);
  });
});
