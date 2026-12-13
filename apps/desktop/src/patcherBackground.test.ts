import { describe, expect, it } from "vite-plus/test";

import {
  type BackgroundElectronTarget,
  type BackgroundIpcHost,
  type BackgroundWindowTarget,
  installBackgroundHooks,
} from "./patcherBackground.ts";

describe("installBackgroundHooks", () => {
  it("hides the Dock, suppresses window activation, locks background throttling off, and answers IPC requests", async () => {
    let dockHideCalls = 0;
    let quitCalls = 0;
    let windowListener: ((_event: unknown, window: BackgroundWindowTarget) => void) | undefined;
    let messageListener: ((message: unknown) => void) | undefined;
    let unrefCalls = 0;
    const replies: Array<unknown> = [];
    const throttlingCalls: Array<boolean> = [];
    const resized: Array<readonly [number, number]> = [];
    let showHandler: (() => void) | undefined;

    const proto = {
      show: (): void => {
        throw new Error("window.show should be suppressed");
      },
      focus: (): void => {
        throw new Error("window.focus should be suppressed");
      },
    };

    const windowTarget: BackgroundWindowTarget = {
      isDestroyed: () => false,
      isVisible: () => false,
      setContentSize: (width, height) => {
        resized.push([width, height]);
      },
      on: (_event, listener) => {
        showHandler = listener;
      },
      webContents: {
        setBackgroundThrottling: (allowed) => {
          throttlingCalls.push(allowed);
        },
      },
    };

    const target: BackgroundElectronTarget = {
      app: {
        dock: {
          hide: () => {
            dockHideCalls += 1;
          },
        },
        focus: () => {
          throw new Error("app.focus should be suppressed");
        },
        whenReady: () => Promise.resolve(),
        on: (_event, listener) => {
          windowListener = listener;
        },
        quit: () => {
          quitCalls += 1;
        },
      },
      BrowserWindow: {
        prototype: proto,
        getAllWindows: () => [windowTarget],
      },
      dialog: {
        showErrorBox: () => {
          throw new Error("dialog.showErrorBox should be suppressed");
        },
      },
    };

    const env: Record<string, string | undefined> = { NODE_CHANNEL_FD: "3" };
    const host: BackgroundIpcHost = {
      env,
      channel: {
        unref: () => {
          unrefCalls += 1;
        },
      },
      send: (message) => {
        replies.push(message);
        return true;
      },
      on: (_event, listener) => {
        messageListener = listener;
      },
    };

    const state = installBackgroundHooks(target, host);
    await Promise.resolve();

    expect(env.NODE_CHANNEL_FD).toBeUndefined();
    expect(unrefCalls).toBe(1);
    expect(dockHideCalls).toBe(2);

    target.app.focus();
    target.dialog.showErrorBox("Boom", "Ignored");
    proto.show();
    proto.focus();

    windowListener?.({}, windowTarget);
    windowTarget.webContents.setBackgroundThrottling(true);
    expect(throttlingCalls).toEqual([false]);

    messageListener?.({ id: "1", type: "visibility" });
    messageListener?.({ id: "2", type: "set-content-size", width: 1100, height: 780 });
    showHandler?.();
    messageListener?.({ id: "3", type: "visibility" });
    messageListener?.({ id: "4", type: "quit" });

    expect(state.wasWindowShown()).toBe(true);
    expect(resized).toEqual([[1100, 780]]);
    expect(quitCalls).toBe(1);
    expect(replies).toEqual([
      { id: "1", ok: true, shown: false },
      { id: "2", ok: true, count: 1 },
      { id: "3", ok: true, shown: true },
      { id: "4", ok: true },
    ]);
  });
});
