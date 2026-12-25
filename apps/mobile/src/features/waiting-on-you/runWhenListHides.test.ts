import type { AppState, AppStateStatus } from "react-native";
import { describe, expect, it } from "vite-plus/test";

import { runWhenListHides } from "./runWhenListHides";

describe("held answers when the list hides", () => {
  it("go out in the background, when covered and when closed, and not before", () => {
    const states = new Set<(state: AppStateStatus) => void>();
    const blurs = new Set<() => void>();
    let hidden = 0;
    const appState = {
      addEventListener: (_type: string, listener: (state: AppStateStatus) => void) => {
        states.add(listener);
        return { remove: () => void states.delete(listener) };
      },
    } as Pick<typeof AppState, "addEventListener">;
    const stop = runWhenListHides(
      appState,
      {
        addListener: (_type, listener) => {
          blurs.add(listener);
          return () => void blurs.delete(listener);
        },
      },
      () => void (hidden += 1),
    );
    const enter = (state: AppStateStatus) => states.forEach((listener) => listener(state));
    enter("inactive");
    enter("active");
    expect(hidden).toBe(0);
    enter("background");
    expect(hidden).toBe(1);
    blurs.forEach((listener) => listener());
    expect(hidden).toBe(2);
    stop();
    expect(hidden).toBe(3);
    expect([states.size, blurs.size]).toEqual([0, 0]);
  });
});
