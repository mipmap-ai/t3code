import { describe, expect, it } from "vite-plus/test";
import { layoutShortcuts } from "./navigationEntries.ts";

describe("sidebar capacity", () => {
  const ids = ["usage", "issues", "settings", "picks"];
  it("reclaims the last slot when all fit", () => {
    expect(layoutShortcuts(ids, [], 4)).toEqual({ visible: ids, overflow: [] });
    expect(layoutShortcuts(ids, [], 3)).toEqual({
      visible: ["usage", "issues"],
      overflow: ["settings", "picks"],
    });
  });
  it("preserves priority and every destination at all widths", () => {
    for (let capacity = 0; capacity <= 7; capacity++) {
      for (let mask = 0; mask < 16; mask++) {
        const disabled = ids.filter((_, i) => mask & (1 << i));
        const { visible, overflow } = layoutShortcuts(ids, disabled, capacity);
        expect([...visible, ...overflow].sort()).toEqual([...ids].sort());
        expect(visible).toEqual(
          ids
            .filter((id) => !disabled.includes(id))
            .slice(0, Math.max(0, capacity - Number(overflow.length > 0))),
        );
        expect(overflow).toEqual(ids.filter((id) => !visible.includes(id)));
      }
    }
  });
});
