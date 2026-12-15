import { describe, expect, it } from "vite-plus/test";

import {
  insertThreadListShelfSpacer,
  THREAD_LIST_SHELF_SPACER_KEY,
} from "./thread-list-shelf-spacer";

const activeHeader = (expanded: boolean) => ({
  type: "v2-active-header",
  key: "v2-active-header",
  expanded,
});
const thread = { type: "v2-thread", key: "thread" };
const working = { type: "v2-working-shelf", key: "v2-working-shelf" };
const settled = { type: "v2-settled-shelf", key: "v2-settled-shelf" };

const keysOf = (items: ReadonlyArray<{ readonly key: string }>) => items.map((item) => item.key);

describe("insertThreadListShelfSpacer", () => {
  it("docks shelves at the bottom below an expanded Active section", () => {
    expect(
      keysOf(insertThreadListShelfSpacer([activeHeader(true), thread, working, settled])),
    ).toEqual([
      "v2-active-header",
      "thread",
      THREAD_LIST_SHELF_SPACER_KEY,
      "v2-working-shelf",
      "v2-settled-shelf",
    ]);
  });

  it("keeps shelves right below a collapsed Active header", () => {
    const items = [activeHeader(false), working, settled];
    expect(insertThreadListShelfSpacer(items)).toBe(items);
  });

  it("leaves a list without shelves unchanged", () => {
    const items = [activeHeader(true), thread];
    expect(insertThreadListShelfSpacer(items)).toBe(items);
  });
});
