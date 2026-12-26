import type { DesktopPatchUpdateState } from "@t3tools/contracts/ipc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDesktopPatchUpdateStateAtom } from "./desktopPatchUpdate";

const idle: DesktopPatchUpdateState = {
  status: "idle",
  updates: [],
  runnable: true,
  t3Version: null,
  changes: null,
  steps: [],
  message: null,
  errorContext: null,
  logPath: null,
  checkedAt: null,
};

describe("desktopPatchUpdateStateAtom", () => {
  it("starts from the main process's state, then follows each change it sends", async () => {
    let listener: ((state: DesktopPatchUpdateState) => void) | undefined;
    const atom = createDesktopPatchUpdateStateAtom(() => ({
      getPatchUpdateState: () => Promise.resolve(idle),
      onPatchUpdateState: (next) => {
        listener = next;
        return () => undefined;
      },
    }));
    const registry = AtomRegistry.make();
    registry.mount(atom);
    const current = () => AsyncResult.getOrElse(registry.get(atom), () => null);

    await vi.waitFor(() => expect(current()).toEqual(idle));
    const available: DesktopPatchUpdateState = {
      ...idle,
      status: "available",
      updates: [{ id: "picks", title: "Picks", installedVersion: 1, availableVersion: 2 }],
    };
    listener?.(available);
    await vi.waitFor(() => expect(current()).toEqual(available));
    registry.dispose();
  });

  it("is null outside the desktop app", async () => {
    const atom = createDesktopPatchUpdateStateAtom(() => undefined);
    const registry = AtomRegistry.make();
    registry.mount(atom);
    await vi.waitFor(() =>
      expect(AsyncResult.getOrElse(registry.get(atom), () => idle)).toEqual(null),
    );
    registry.dispose();
  });
});
