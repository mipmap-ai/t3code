import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { readLocalStorageValue } from "../hooks/useLocalStorage";
import {
  clearNotificationTimelineReveals,
  NOTIFICATION_CENTER_STORAGE_KEY,
  NotificationCenterItemsSchema,
  peekNotificationTimelineReveal,
  recordNotificationCenterItem,
} from "../notificationCenter";
import { useRightPanelStore } from "../rightPanelStore";
import {
  forgetTimelinePosition,
  readTimelinePosition,
  rememberTimelinePosition,
} from "./chat/timelineScrollAnchoring";
import { NotificationCenterButton } from "./NotificationCenterPopover";
import { useGuideRunStore } from "./pullRequest/guide/guideRunStore";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

const ENV_ONE = EnvironmentId.make("env-1");
const PROJECT_ONE = ProjectId.make("proj-1");
const THREAD_ALPHA = ThreadId.make("thread-alpha");
const THREAD_BETA = ThreadId.make("thread-beta");
const THREAD_SUBAGENT = ThreadId.make("thread-subagent");
const RUN_BETA = RunId.make("run-beta");
const BATCH_ICONS = TurnItemId.make("batch-icons");

function isolatedNotificationStorage(): Disposable {
  window.localStorage.removeItem(NOTIFICATION_CENTER_STORAGE_KEY);
  clearNotificationTimelineReveals();
  forgetTimelinePosition("env-1:thread-beta");
  forgetTimelinePosition("env-1:thread-subagent");
  return {
    [Symbol.dispose]() {
      window.localStorage.removeItem(NOTIFICATION_CENTER_STORAGE_KEY);
      clearNotificationTimelineReveals();
      forgetTimelinePosition("env-1:thread-beta");
      forgetTimelinePosition("env-1:thread-subagent");
    },
  };
}

describe("NotificationCenterPopover", () => {
  it("shows empty state when quiet, badges unread count, clears stale scroll positions, and supports mark-all-read and clear-all", async () => {
    using _storage = isolatedNotificationStorage();
    await page.viewport(1024, 768);
    await using screen = await render(
      <SharedTooltipProvider>
        <NotificationCenterButton />
      </SharedTooltipProvider>,
    );

    const trigger = screen.getByTestId("notification-center-trigger");
    await expect.element(trigger).toHaveAttribute("aria-label", "Notifications");
    expect(screen.container.querySelector('[data-testid="notification-center-badge"]')).toBeNull();

    await userEvent.click(trigger);
    await expect.element(page.getByTestId("notification-center-empty")).toBeVisible();
    await expect.element(page.getByText("No notifications yet")).toBeVisible();
    await userEvent.click(trigger);

    rememberTimelinePosition(
      "env-1:thread-beta",
      {
        rowId: "old-row",
        offsetWithinRow: 10,
        scrollOffset: 300,
        atEnd: false,
      },
      false,
    );

    recordNotificationCenterItem({
      id: "env-1:thread-alpha:completion:run-1",
      environmentId: ENV_ONE,
      threadId: THREAD_ALPHA,
      projectId: PROJECT_ONE,
      threadTitle: "Refactor auth middleware",
      category: "completion",
      createdAt: "2026-11-30T10:00:00.000Z",
      readAt: null,
    });
    recordNotificationCenterItem({
      id: "env-1:thread-beta:attention:approval:req-1",
      environmentId: ENV_ONE,
      threadId: THREAD_BETA,
      projectId: PROJECT_ONE,
      threadTitle: "Deploy staging migration",
      category: "approval",
      createdAt: "2026-11-30T10:02:00.000Z",
      readAt: null,
      target: {
        kind: "thread",
        runId: RUN_BETA,
        childThread: null,
      },
    });

    await expect.element(trigger).toHaveAttribute("aria-label", "Notifications, 2 unread");
    await expect.element(screen.getByTestId("notification-center-badge")).toHaveTextContent("2");

    await userEvent.click(trigger);
    await expect.element(page.getByTestId("notification-center-popover")).toBeVisible();
    const rows = page.getByTestId("notification-center-item");
    await vi.waitFor(() => expect(rows.elements()).toHaveLength(2));
    expect(rows.elements()[0]?.textContent).toContain("Approval needed");
    expect(rows.elements()[0]?.textContent).toContain("Deploy staging migration");
    expect(rows.elements()[1]?.textContent).toContain("Thread completed");
    expect(rows.elements()[1]?.textContent).toContain("Refactor auth middleware");

    await userEvent.click(rows.first());
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/env-1/thread-beta");
    });
    expect(readTimelinePosition("env-1:thread-beta")).toBeUndefined();
    expect(peekNotificationTimelineReveal("env-1:thread-beta")?.runId).toBe(RUN_BETA);
    await expect.element(trigger).toHaveAttribute("aria-label", "Notifications, 1 unread");
    await expect.element(screen.getByTestId("notification-center-badge")).toHaveTextContent("1");

    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(page.getByTestId("notification-center-item").elements()).toHaveLength(2),
    );
    expect(
      page.getByTestId("notification-center-item").elements()[0]?.getAttribute("data-unread"),
    ).toBe("false");
    expect(
      page.getByTestId("notification-center-item").elements()[1]?.getAttribute("data-unread"),
    ).toBe("true");

    await userEvent.click(page.getByTestId("notification-center-mark-all-read"));
    await expect.element(trigger).toHaveAttribute("aria-label", "Notifications");
    expect(screen.container.querySelector('[data-testid="notification-center-badge"]')).toBeNull();
    expect(
      readLocalStorageValue(
        NOTIFICATION_CENTER_STORAGE_KEY,
        [],
        NotificationCenterItemsSchema,
      ).every((item) => item.readAt !== null),
    ).toBe(true);

    await userEvent.click(page.getByTestId("notification-center-dismiss").first());
    await vi.waitFor(() =>
      expect(page.getByTestId("notification-center-item").elements()).toHaveLength(1),
    );

    await userEvent.click(page.getByTestId("notification-center-clear-all"));
    await expect.element(page.getByTestId("notification-center-empty")).toBeVisible();
    expect(
      readLocalStorageValue(NOTIFICATION_CENTER_STORAGE_KEY, [], NotificationCenterItemsSchema),
    ).toEqual([]);
  });

  it("deep-links subagent requests into the right panel, review guides to the PR guide tab, and picks to the batch darkroom", async () => {
    using _storage = isolatedNotificationStorage();
    await page.viewport(1024, 768);
    await using screen = await render(
      <SharedTooltipProvider>
        <NotificationCenterButton />
      </SharedTooltipProvider>,
    );

    const trigger = screen.getByTestId("notification-center-trigger");

    recordNotificationCenterItem({
      id: "env-1:thread-alpha:attention:input:subagent-q1",
      environmentId: ENV_ONE,
      threadId: THREAD_ALPHA,
      projectId: PROJECT_ONE,
      threadTitle: "Parent feature branch",
      category: "input",
      createdAt: "2026-11-30T10:05:00.000Z",
      readAt: null,
      target: {
        kind: "thread",
        runId: RUN_BETA,
        childThread: {
          environmentId: ENV_ONE,
          threadId: THREAD_SUBAGENT,
          title: "Schema audit subagent",
          sideChat: false,
        },
      },
    });
    recordNotificationCenterItem({
      id: "guide:env-1:acme/web#42:ready:1",
      environmentId: ENV_ONE,
      threadId: null,
      projectId: PROJECT_ONE,
      threadTitle: "Tighten CSP headers",
      category: "guide-ready",
      createdAt: "2026-11-30T10:06:00.000Z",
      readAt: null,
      target: {
        kind: "pull-request-guide",
        runKey: "env-1:acme/web#42",
        repository: "acme/web",
        number: 42,
        host: null,
      },
    });
    recordNotificationCenterItem({
      id: "env-1:picks:batch-icons",
      environmentId: ENV_ONE,
      threadId: THREAD_ALPHA,
      projectId: PROJECT_ONE,
      threadTitle: "Parent feature branch",
      category: "picks",
      createdAt: "2026-11-30T10:07:00.000Z",
      readAt: null,
      target: {
        kind: "picks",
        batchId: BATCH_ICONS,
        batchTitle: "App icon candidates",
        firstPrompt: "Which icon reads clearest?",
      },
    });

    await userEvent.click(trigger);
    const items = page.getByTestId("notification-center-item");
    await vi.waitFor(() => expect(items.elements()).toHaveLength(3));
    expect(items.elements()[0]?.textContent).toContain("Picks requested");
    expect(items.elements()[0]?.textContent).toContain("App icon candidates");
    expect(items.elements()[1]?.textContent).toContain("Review guide ready");
    expect(items.elements()[1]?.textContent).toContain("Tighten CSP headers");
    expect(items.elements()[2]?.textContent).toContain("Schema audit subagent");

    await userEvent.click(items.nth(0));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/picks");
    });
    expect(screen.router?.state.location.search).toMatchObject({
      environmentId: ENV_ONE,
      threadId: THREAD_ALPHA,
      batchId: BATCH_ICONS,
    });

    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(page.getByTestId("notification-center-item").elements()).toHaveLength(3),
    );
    await userEvent.click(page.getByTestId("notification-center-item").nth(1));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/pull-requests");
    });
    expect(useGuideRunStore.getState().pageDetailTabs["env-1:acme/web#42"]).toBe("guide");

    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(page.getByTestId("notification-center-item").elements()).toHaveLength(3),
    );
    await userEvent.click(page.getByTestId("notification-center-item").nth(2));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/env-1/thread-alpha");
    });
    const parentPanel =
      useRightPanelStore.getState().byThreadKey[
        scopedThreadKey(scopeThreadRef(ENV_ONE, THREAD_ALPHA))
      ];
    expect(parentPanel?.isOpen).toBe(true);
    expect(parentPanel?.activeSurfaceId).toBe("thread:thread-subagent");
    expect(peekNotificationTimelineReveal("env-1:thread-subagent")?.runId).toBe(RUN_BETA);
  });
});
