import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KeepWorkingSnapshot } from "@t3tools/contracts/keepWorking";
import { describe, expect, it } from "vite-plus/test";

import {
  buildKeepWorkingSetInput,
  keepWorkingSwitchKey,
  shouldResetKeepWorkingSwitch,
} from "./keepWorkingSwitch";

const THREAD_ID = ThreadId.make("thread-1");

function makeSnapshot(
  overrides: Partial<Omit<KeepWorkingSnapshot, "revision">> & {
    readonly revision?: string | undefined;
  } = {},
): KeepWorkingSnapshot {
  const enabled = overrides.enabled ?? false;
  const revision = "revision" in overrides ? overrides.revision : "0";
  return {
    threadId: THREAD_ID,
    enabled,
    status: overrides.status ?? (enabled ? "queued" : "off"),
    detail: overrides.detail ?? "",
    nextCheckAt: overrides.nextCheckAt ?? null,
    ...(revision !== undefined ? { revision } : {}),
  };
}

/** Models iOS RCTSwitchComponentView: remount sets isOn unconditionally, while in-place updates can lose to Switch.js's pending setValue command. */
class IosSwitchModel {
  key: string | undefined;
  mountCount = 0;
  committedPropValue: boolean;
  nativeIsOn: boolean;
  private pendingRevertCommand: boolean | null = null;

  constructor(key: string | undefined, value: boolean) {
    this.key = key;
    this.mountCount = 1;
    this.committedPropValue = value;
    this.nativeIsOn = value;
  }

  tap(onValueChange: (next: boolean) => void) {
    const next = !this.nativeIsOn;
    this.nativeIsOn = next;
    onValueChange(next);
    // Switch.js useLayoutEffect sees nativeTap (next) !== props.value (committedPropValue)
    // while the async RPC is in flight and dispatches SwitchCommands.setValue(committedPropValue).
    if (next !== this.committedPropValue) {
      this.pendingRevertCommand = this.committedPropValue;
      this.nativeIsOn = this.committedPropValue;
    }
  }

  render(key: string | undefined, value: boolean) {
    if (key !== this.key) {
      this.key = key;
      this.mountCount += 1;
      this.committedPropValue = value;
      this.nativeIsOn = value;
      this.pendingRevertCommand = null;
      return;
    }
    if (this.committedPropValue !== value) {
      this.committedPropValue = value;
      // Models the in-flight SwitchCommands.setValue(oldValue) racing with updateProps(newValue).
      if (this.pendingRevertCommand !== null) {
        this.nativeIsOn = this.pendingRevertCommand;
        this.pendingRevertCommand = null;
      } else {
        this.nativeIsOn = value;
      }
    }
  }
}

describe("keepWorkingSwitch", () => {
  it("remounts the iOS switch on plain Off -> On -> Off cycles so Off never stays stuck checked", () => {
    let state = makeSnapshot({ enabled: false, revision: "6" });
    let resetCount = 0;
    const sw = new IosSwitchModel(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);

    // Plain tap On (rev6 -> rev7)
    let sentInput: ReturnType<typeof buildKeepWorkingSetInput> | null = null;
    sw.tap((next) => {
      sentInput = buildKeepWorkingSetInput(THREAD_ID, state, next);
    });
    expect(sentInput).toEqual({ threadId: THREAD_ID, enabled: true, expectedRevision: "6" });

    const onRev7 = makeSnapshot({ enabled: true, status: "queued", revision: "7" });
    expect(shouldResetKeepWorkingSwitch(state, { _tag: "Success", value: onRev7 })).toBe(false);
    state = onRev7;
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);

    expect(sw.mountCount).toBe(2);
    expect(sw.nativeIsOn).toBe(true);

    // Plain tap Off (rev7 -> rev8)
    sw.tap((next) => {
      sentInput = buildKeepWorkingSetInput(THREAD_ID, state, next);
    });
    expect(sentInput).toEqual({ threadId: THREAD_ID, enabled: false });

    const offRev8 = makeSnapshot({ enabled: false, status: "off", revision: "8" });
    expect(shouldResetKeepWorkingSwitch(state, { _tag: "Success", value: offRev8 })).toBe(false);
    state = offRev8;
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);

    expect(sw.mountCount).toBe(3);
    expect(sw.nativeIsOn).toBe(false);
  });

  it("handles stale rejection, fresh On, Off, idle polls, and external rev updates on iOS", () => {
    let state = makeSnapshot({ enabled: false, revision: "0" });
    let resetCount = 0;
    const sw = new IosSwitchModel(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);

    // Stale mobile tap On against rev0 while server is already Off rev1.
    let sentInput: ReturnType<typeof buildKeepWorkingSetInput> | null = null;
    sw.tap((next) => {
      sentInput = buildKeepWorkingSetInput(THREAD_ID, state, next);
    });
    expect(sentInput).toEqual({ threadId: THREAD_ID, enabled: true, expectedRevision: "0" });

    expect(shouldResetKeepWorkingSwitch(state, { _tag: "Failure" })).toBe(true);
    resetCount += 1;
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);
    expect(sw.mountCount).toBe(2);
    expect(sw.nativeIsOn).toBe(false);

    // Refresh brings Off rev1.
    state = makeSnapshot({ enabled: false, revision: "1" });
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);
    expect(sw.nativeIsOn).toBe(false);

    // Fresh tap On succeeds rev2.
    sw.tap((next) => {
      sentInput = buildKeepWorkingSetInput(THREAD_ID, state, next);
    });
    expect(sentInput).toEqual({ threadId: THREAD_ID, enabled: true, expectedRevision: "1" });
    const onRev2 = makeSnapshot({ enabled: true, status: "queued", revision: "2" });
    if (shouldResetKeepWorkingSwitch(state, { _tag: "Success", value: onRev2 })) resetCount += 1;
    state = onRev2;
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);
    expect(sw.nativeIsOn).toBe(true);

    // Tap Off succeeds rev3.
    sw.tap((next) => {
      sentInput = buildKeepWorkingSetInput(THREAD_ID, state, next);
    });
    expect(sentInput).toEqual({ threadId: THREAD_ID, enabled: false });
    const offRev3 = makeSnapshot({ enabled: false, status: "off", revision: "3" });
    if (shouldResetKeepWorkingSwitch(state, { _tag: "Success", value: offRev3 })) resetCount += 1;
    state = offRev3;
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);
    expect(sw.nativeIsOn).toBe(false);
    const rev3Mounts = sw.mountCount;

    // Routine 10s poll with identical snapshot must not remount the switch.
    state = makeSnapshot({ enabled: false, status: "off", revision: "3" });
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);
    expect(sw.mountCount).toBe(rev3Mounts);

    // Another client toggles rev4 -> rev6 ending Off rev6: switch resyncs and remains unchecked.
    state = makeSnapshot({ enabled: false, status: "off", revision: "6" });
    sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);
    expect(sw.mountCount).toBe(rev3Mounts + 1);
    expect(sw.nativeIsOn).toBe(false);
  });

  it("restores the previous confirmed iOS switch state on failures with unchanged revision", () => {
    for (const initialEnabled of [true, false]) {
      const state = makeSnapshot({ enabled: initialEnabled, revision: "2" });
      let resetCount = 0;
      const sw = new IosSwitchModel(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);

      sw.tap(() => {});
      expect(shouldResetKeepWorkingSwitch(state, { _tag: "Failure" })).toBe(true);
      resetCount += 1;
      sw.render(keepWorkingSwitchKey("ios", state, resetCount), state.enabled);

      expect(sw.mountCount).toBe(2);
      expect(sw.nativeIsOn).toBe(initialEnabled);
    }
  });

  it("resets on unchanged enabled responses and older servers without revision", () => {
    const onNoRev = makeSnapshot({ enabled: true, status: "queued", revision: undefined });
    const offNoRev = makeSnapshot({ enabled: false, status: "off", revision: undefined });
    expect(shouldResetKeepWorkingSwitch(onNoRev, { _tag: "Success", value: offNoRev })).toBe(true);

    const onRev2 = makeSnapshot({ enabled: true, status: "queued", revision: "2" });
    const sameEnabledRev3 = makeSnapshot({ enabled: true, status: "queued", revision: "3" });
    expect(shouldResetKeepWorkingSwitch(onRev2, { _tag: "Success", value: sameEnabledRev3 })).toBe(
      true,
    );
  });

  it("keeps the Android switch key undefined so Compose switches do not remount", () => {
    const offRev0 = makeSnapshot({ enabled: false, revision: "0" });
    const onRev1 = makeSnapshot({ enabled: true, revision: "1" });
    expect(keepWorkingSwitchKey("android", offRev0, 0)).toBeUndefined();
    expect(keepWorkingSwitchKey("android", onRev1, 0)).toBeUndefined();
    expect(keepWorkingSwitchKey("android", onRev1, 3)).toBeUndefined();
  });
});
