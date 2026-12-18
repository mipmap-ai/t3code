import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import {
  AGENT_SETTINGS_ROWS,
  selectAutomationPageData,
  selectedSettingsRowId,
} from "./automationPages.ts";
import { filterSettingsSections } from "./settingsSearch.ts";

describe("mobile-nitro Bots and Scheduled tasks navigation separation", () => {
  it("defines separate Agents navigation rows, icons, routes, search terms, and split selection", () => {
    expect(
      AGENT_SETTINGS_ROWS.map((row) => ({
        id: row.id,
        icon: row.icon,
        title: mFallback(row.title),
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
          title: mFallback(row.title),
          terms: row.terms,
        })),
      },
    ];
    expect(
      filterSettingsSections(sections, "bots", mFallback).flatMap((s) => s.rows.map((r) => r.id)),
    ).toEqual(["bots"]);
    expect(
      filterSettingsSections(sections, "triggers", mFallback).flatMap((s) =>
        s.rows.map((r) => r.id),
      ),
    ).toEqual(["bots"]);
    expect(
      filterSettingsSections(sections, "cron", mFallback).flatMap((s) => s.rows.map((r) => r.id)),
    ).toEqual(["scheduled-tasks"]);
    expect(
      filterSettingsSections(sections, "automations", mFallback).flatMap((s) =>
        s.rows.map((r) => r.id),
      ),
    ).toEqual(["bots", "scheduled-tasks"]);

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
