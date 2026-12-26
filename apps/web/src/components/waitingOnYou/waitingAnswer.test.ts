import type { WaitingThread } from "@t3tools/client-runtime/state/waiting-on-you";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useRightPanelStore } from "../../rightPanelStore";
import { waitingOnYou } from "../../state/waitingOnYou";
import { openWaitingEntry, threadsOnScreen } from "./waitingAnswer";

const environmentId = EnvironmentId.make("here");
const parent = { environmentId, threadId: ThreadId.make("parent") };
const child = { environmentId, threadId: ThreadId.make("child") };

function routerAt(params: object, onNavigate = () => {}) {
  return { state: { matches: [{ params }] }, navigate: onNavigate } as unknown as AnyRouter;
}

beforeEach(() => useRightPanelStore.setState({ byThreadKey: {} }));

describe("answering from the list", () => {
  it("counts the open thread and the one beside it as on screen", () => {
    expect(threadsOnScreen(routerAt({}))).toEqual([]);
    expect(threadsOnScreen(routerAt(parent))).toEqual([parent]);
    useRightPanelStore.getState().openThread(parent, child.threadId);
    expect(threadsOnScreen(routerAt(parent))).toEqual([parent, child]);
  });

  it("sends a thread's held answer before opening it", () => {
    const registry = AtomRegistry.make();
    const order: string[] = [];
    const requestId = RuntimeRequestId.make("request");
    const entry: WaitingThread = {
      ...child,
      type: "thread",
      key: "child",
      projectId: ProjectId.make("project"),
      title: "child",
      askedAt: 0,
      kind: "approval",
      requestId,
      alsoOpen: false,
      isChild: false,
    };
    waitingOnYou.hold(
      registry,
      { ...child, requestId, title: "child", finishesThread: true },
      () => {
        order.push("sent");
        return Promise.resolve({ type: "sent" });
      },
      { immediate: false },
    );
    openWaitingEntry({ registry, router: routerAt(parent, () => order.push("opened")) }, entry);
    expect(order).toEqual(["sent", "opened"]);
  });
});
