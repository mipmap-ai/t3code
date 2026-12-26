import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { GitRefName, ThreadId } from "./baseSchemas.ts";
import {
  ScheduledTaskListResult,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
  UltraBot,
  scheduledTaskStaysHere,
} from "./scheduledTask.ts";
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);
const decodeBot = Schema.decodeUnknownSync(UltraBot);
const decodeListResult = Schema.decodeUnknownSync(ScheduledTaskListResult);

describe("ScheduledTaskSchedule", () => {
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

describe("ScheduledTaskEventSchedule delaySeconds", () => {
  it("defaults to omitted delaySeconds and accepts valid non-negative bounds", () => {
    expect(decodeUpsertSchedule({ type: "event", event: "host.disk.low" })).toEqual({
      type: "event",
      event: "host.disk.low",
    });
    expect(
      decodeUpsertSchedule({ type: "event", event: "host.disk.low", delaySeconds: 0 }),
    ).toEqual({
      type: "event",
      event: "host.disk.low",
      delaySeconds: 0,
    });
    expect(
      decodeUpsertSchedule({ type: "event", event: "host.disk.low", delaySeconds: 300 }),
    ).toEqual({
      type: "event",
      event: "host.disk.low",
      delaySeconds: 300,
    });
    expect(
      decodeUpsertSchedule({ type: "event", event: "host.disk.low", delaySeconds: 86_400 }),
    ).toEqual({
      type: "event",
      event: "host.disk.low",
      delaySeconds: 86_400,
    });
  });

  it("rejects negative, fractional, or over-limit delaySeconds", () => {
    for (const delaySeconds of [-1, 1.5, 86_401]) {
      expect(() =>
        decodeUpsertSchedule({ type: "event", event: "host.disk.low", delaySeconds }),
      ).toThrow();
    }
  });
});

describe("UltraBot cloud and skills contract", () => {
  const baseBot = {
    id: "bot:1",
    name: "Reviewer",
    description: "",
    instructions: "Review changes.",
    enabled: true,
    projectId: "project:1",
    modelSelection: { instanceId: "codex", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
  };

  it("preserves legacy bots and accepts optional skills and cloudMode", () => {
    expect(decodeBot(baseBot)).toMatchObject({ id: "bot:1" });
    const withOptions = decodeBot({
      ...baseBot,
      skills: ["file-pr", "anthropic-skills:review"],
      cloudMode: "pinned",
    });
    expect(withOptions.skills).toEqual(["file-pr", "anthropic-skills:review"]);
    expect(withOptions.cloudMode).toBe("pinned");
    expect(decodeBot({ ...baseBot, cloudMode: "any" }).cloudMode).toBe("any");
  });

  it("rejects invalid cloudMode or control characters in skill names", () => {
    expect(() => decodeBot({ ...baseBot, cloudMode: "global" })).toThrow();
    expect(() => decodeBot({ ...baseBot, skills: ["ok", "bad\nline"] })).toThrow();
    expect(() => decodeBot({ ...baseBot, skills: ["   "] })).toThrow();
  });

  it("decodes ScheduledTaskListResult with and without botFeatures", () => {
    expect(decodeListResult({ tasks: [] }).botFeatures).toBeUndefined();
    expect(
      decodeListResult({ tasks: [], botFeatures: { skills: true, cloud: false } }).botFeatures,
    ).toEqual({ skills: true, cloud: false });
  });

  it("decodes field links from new hosts, older hosts and links a client does not know", () => {
    const old = decodeListResult({
      tasks: [],
      botIdentities: [{ botId: "a", logicalBotId: "a", revision: 3 }],
    });
    expect(old.botIdentities?.[0]?.fieldLinks).toBeUndefined();
    const newer = decodeListResult({
      tasks: [],
      botFeatures: { skills: true, cloud: false, fleetVersion: 1, configPatchVersion: 2 },
      botIdentities: [
        {
          botId: "a",
          logicalBotId: "a",
          revision: 4,
          fieldLinks: [
            { field: "limitMinutes", linkGroupId: "group-1" },
            { field: "futureField", linkGroupId: "group-2" },
          ],
        },
      ],
    });
    expect(newer.botFeatures).toMatchObject({ fleetVersion: 1, configPatchVersion: 2 });
    expect(newer.botIdentities?.[0]?.fieldLinks).toEqual([
      { field: "limitMinutes", linkGroupId: "group-1" },
    ]);
  });
});

describe("scheduledTaskStaysHere", () => {
  const worktreeFromOrigin = {
    type: "worktree" as const,
    baseRef: GitRefName.make("main"),
    startFromOrigin: true,
  };

  it("allows new-thread worktree schedules starting from origin", () => {
    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: worktreeFromOrigin,
      }),
    ).toBeUndefined();
  });

  it("keeps Bot triggers, continuing/fresh threads, gate scripts, and non-origin workspaces here", () => {
    expect(
      scheduledTaskStaysHere({
        botId: "bot:1",
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: worktreeFromOrigin,
      }),
    ).toBe("bot");

    expect(
      scheduledTaskStaysHere({
        threadId: ThreadId.make("thread:1"),
        workspaceStrategy: worktreeFromOrigin,
      }),
    ).toBe("thread");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "continue",
        workspaceStrategy: worktreeFromOrigin,
      }),
    ).toBe("thread");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "fresh_session",
        workspaceStrategy: worktreeFromOrigin,
      }),
    ).toBe("thread");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "new_thread",
        gateScript: "test -f ready",
        workspaceStrategy: worktreeFromOrigin,
      }),
    ).toBe("gate-script");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
      }),
    ).toBe("workspace");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/tmp/wt" },
      }),
    ).toBe("workspace");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "worktree", baseRef: GitRefName.make("main") },
      }),
    ).toBe("workspace");

    expect(
      scheduledTaskStaysHere({
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: {
          ...worktreeFromOrigin,
          repositories: [{ path: "subrepo" }],
        },
      }),
    ).toBe("workspace");
  });
});

describe("WebhookFilterPath", () => {
  it.each(["body", "headers.x-event", "body.items[].name", "body.[].id"])(
    "accepts valid filter path %s",
    (path) => {
      expect(decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] })).toEqual({
        type: "webhook",
        filters: [{ path, op: "exists" }],
      });
    },
  );

  it.each(["body.", "body..action", "body.action.", "query.", "body.a. .b", "unknown.action"])(
    "rejects invalid filter path %s on save",
    (path) => {
      expect(() =>
        decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] }),
      ).toThrow();
    },
  );

  it.each(["body..action", "body.action."])("keeps legacy filter path %s readable", (path) => {
    expect(
      decodeSchedule({ type: "webhook", signature: null, filters: [{ path, op: "exists" }] }),
    ).toEqual({
      type: "webhook",
      signature: null,
      filters: [{ path, op: "exists" }],
    });
  });
});
