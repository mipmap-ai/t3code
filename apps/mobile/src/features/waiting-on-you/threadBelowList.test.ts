import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { isThreadBelowList } from "./threadBelowList";

const ref = { environmentId: EnvironmentId.make("env-a"), threadId: ThreadId.make("thread-a") };
const home = { name: "Home" };
const list = { name: "WaitingOnYou" };
const thread = { name: "Thread", params: ref };

describe("isThreadBelowList", () => {
  it("finds the thread the list was opened over", () => {
    expect(isThreadBelowList({ routes: [home, thread, list] }, ref)).toBe(true);
    expect(isThreadBelowList({ routes: [home, thread, list, { name: "PickBatch" }] }, ref)).toBe(
      true,
    );
  });

  it("ignores another thread, a covered thread and a list opened from Home", () => {
    const other = { name: "Thread", params: { ...ref, threadId: "thread-b" } };
    const elsewhere = { name: "Thread", params: { ...ref, environmentId: "env-b" } };
    for (const routes of [
      [home, other, list],
      [home, elsewhere, list],
      [home, thread, { name: "ThreadFile", params: ref }, list],
      [home, list],
      [home, thread],
      [list],
    ]) {
      expect(isThreadBelowList({ routes }, ref)).toBe(false);
    }
    expect(isThreadBelowList(undefined, ref)).toBe(false);
  });
});
