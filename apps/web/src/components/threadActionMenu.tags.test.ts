import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const state: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: false,
  supports: {
    settlement: false,
    autoSettleOptOut: false,
    snooze: false,
    pinning: false,
    titleRegeneration: false,
  },
  snoozePresets: [],
};

describe("Tags… in the thread menu", () => {
  it("follows Rename where the thread's server supports tags, and is absent elsewhere", () => {
    const ids = (canEditTags: boolean) =>
      buildThreadActionMenuItems({ ...state, canEditTags }).map((item) => item.id);
    expect([ids(true), ids(false)]).toEqual([
      ["rename", "tags", "copy-thread", "copy", "project-settings", "archive", "delete"],
      ["rename", "copy-thread", "copy", "project-settings", "archive", "delete"],
    ]);
    expect(
      buildThreadActionMenuItems({ ...state, canEditTags: true }).find(
        (item) => item.id === "tags",
      ),
    ).toEqual({ id: "tags", label: "Tags…", icon: "tag" });
  });

  it("is disabled for a connection that cannot change threads", () => {
    expect(
      buildThreadActionMenuItems({ ...state, canOperate: false, canEditTags: true }).find(
        (item) => item.id === "tags",
      ),
    ).toEqual({ id: "tags", label: "Tags…", icon: "tag", disabled: true });
  });
});
