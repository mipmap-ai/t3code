import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  effectiveScheduledTaskRunsOn,
  scheduledTaskLastRunElsewhereMessage,
  scheduledTaskRunsOnUpsertValue,
} from "./scheduledTaskRunsOn.ts";

describe("scheduledTaskRunsOn", () => {
  it("forces runsOn back to here whenever the task shape cannot leave this machine", () => {
    expect(effectiveScheduledTaskRunsOn("auto", undefined)).toBe("auto");
    expect(effectiveScheduledTaskRunsOn("auto", "workspace")).toBe("here");
    expect(effectiveScheduledTaskRunsOn("auto", "gate-script")).toBe("here");
    expect(effectiveScheduledTaskRunsOn("auto", "thread")).toBe("here");
  });

  it("omits runsOn for older servers and unchanged tasks, and clears auto when ineligible", () => {
    expect(
      scheduledTaskRunsOnUpsertValue({
        offersRunsOn: false,
        runsOn: "auto",
        savedRunsOn: undefined,
        staysHereReason: undefined,
      }),
    ).toBeUndefined();
    expect(
      scheduledTaskRunsOnUpsertValue({
        offersRunsOn: true,
        runsOn: "here",
        savedRunsOn: undefined,
        staysHereReason: undefined,
      }),
    ).toBeUndefined();
    expect(
      scheduledTaskRunsOnUpsertValue({
        offersRunsOn: true,
        runsOn: "auto",
        savedRunsOn: undefined,
        staysHereReason: undefined,
      }),
    ).toBe("auto");
    expect(
      scheduledTaskRunsOnUpsertValue({
        offersRunsOn: true,
        runsOn: "auto",
        savedRunsOn: "auto",
        staysHereReason: undefined,
      }),
    ).toBeUndefined();
    expect(
      scheduledTaskRunsOnUpsertValue({
        offersRunsOn: true,
        runsOn: "auto",
        savedRunsOn: "auto",
        staysHereReason: "gate-script",
      }),
    ).toBe("here");
    expect(
      scheduledTaskRunsOnUpsertValue({
        offersRunsOn: true,
        runsOn: "auto",
        savedRunsOn: undefined,
        staysHereReason: "workspace",
      }),
    ).toBeUndefined();
  });

  it("formats starting vs finished remote runs", () => {
    const environmentId = EnvironmentId.make("studio");
    expect(scheduledTaskLastRunElsewhereMessage({ lastRunStatus: "succeeded" })).toBeNull();
    const starting = scheduledTaskLastRunElsewhereMessage({
      lastRunStatus: "running",
      lastRunElsewhere: { environmentId, label: "Studio", threadId: null },
    });
    expect(starting ? mSource(starting) : null).toBe("Starting on Studio");

    const finished = scheduledTaskLastRunElsewhereMessage({
      lastRunStatus: "succeeded",
      lastRunElsewhere: {
        environmentId,
        label: "Studio",
        threadId: ThreadId.make("thread-1"),
      },
    });
    expect(finished ? mSource(finished) : null).toBe("Last run on Studio");
  });
});
