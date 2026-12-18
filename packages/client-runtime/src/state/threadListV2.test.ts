import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      showActiveHeader: true,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      "v2-active-header",
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
    expect(rows[0]).toEqual({
      type: "v2-active-header",
      key: "v2-active-header",
      count: 2,
      expanded: true,
      disabled: false,
    });
  });

  it("collapses the active section while preserving its count and open route thread", () => {
    const threads = [{ ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" }, active!, working!];
    const collapsed = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      activeShelfExpanded: false,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: false,
      selectedThreadKey: null,
    });

    expect(collapsed.items).toEqual([]);
    expect(collapsed).toMatchObject({
      activeCount: 2,
      workingCount: 1,
      workingShelfHeaderIndex: 0,
    });

    const collapsedRows = buildThreadListV2ListItems({
      ...collapsed,
      pendingTasks: [],
      showActiveHeader: true,
      activeShelfExpanded: false,
      workingShelfExpanded: false,
    });
    expect(collapsedRows).toEqual([
      {
        type: "v2-active-header",
        key: "v2-active-header",
        count: 2,
        expanded: false,
        disabled: false,
      },
      {
        type: "v2-working-shelf",
        key: "v2-working-shelf",
        count: 1,
        expanded: false,
        disabled: false,
      },
    ]);

    const collapsedWithSelected = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      activeShelfExpanded: false,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: false,
      selectedThreadKey: `${active!.environmentId}:${active!.id}`,
    });
    expect(collapsedWithSelected.items.map((item) => item.thread.id)).toEqual([active!.id]);
    expect(collapsedWithSelected.activeCount).toBe(2);
  });

  it("places active Bot threads under Active Bots and settled Bot threads under Settled", () => {
    const activeBot = { ...active!, id: working!.id, title: "◇ Disk Cleanup" };
    const settledBot = {
      ...settledOther!,
      title: "◇ Nightly Sync",
      settledOverride: "settled" as const,
    };
    const pinnedBot = {
      ...pinned!,
      title: "◇ Pinned Bot",
      pinnedAt: "2026-06-01T00:00:00.000Z",
    };
    const layout = buildThreadListV2Items({
      threads: [active!, activeBot, settledBot, pinnedBot],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      activeBotsShelfExpanded: true,
      settledShelfExpanded: true,
    });

    expect(layout).toMatchObject({
      activeCount: 2,
      activeBotsCount: 1,
      activeBotsShelfHeaderIndex: 2,
      settledCount: 1,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      showActiveHeader: true,
      activeBotsShelfExpanded: true,
      settledShelfExpanded: true,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      "v2-active-header",
      pinnedBot.id,
      active!.id,
      "v2-active-bots-shelf",
      activeBot.id,
      "v2-settled-shelf",
      settledBot.id,
    ]);
  });
});
