import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TSTACK_MIDDLE_STAGE_IDS,
  type TstackLoopRunSummary,
  type TstackLoopsStatusResponse,
} from "@t3tools/contracts/tstackLoops";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SidebarTstackLoopsPill } from "../sidebar/SidebarTstackLoopsPill";
import { SidebarProvider } from "../ui/sidebar";
import { PanelLayoutControls } from "./PanelLayoutControls";
import { ThreadDetailsTstackLoopsPanel } from "./ThreadDetailsTstackLoopsPanel";

const ENV_ID = EnvironmentId.make("env-test");
const ORIGIN_THREAD_ID = ThreadId.make("thread-origin");
const REVIEWER_THREAD_ID = ThreadId.make("thread-reviewer");
const PAUSED_THREAD_ID = ThreadId.make("thread-paused");
const NORMAL_THREAD_ID = ThreadId.make("thread-normal");

function buildRun(overrides: Partial<TstackLoopRunSummary> = {}): TstackLoopRunSummary {
  const segments = TSTACK_MIDDLE_STAGE_IDS.map((_, idx) =>
    idx === 5 ? "retry" : idx < 7 ? "done" : idx === 7 ? "current" : "pending",
  ) as TstackLoopRunSummary["segments"];

  return {
    runId: "fs-20261212-100000-abcd1234",
    title: "Stack apply flow",
    repoSlug: "BrettHamlin/t3-patcher",
    repoRoot: "/repo",
    projectId: "proj-1",
    branch: "feat/stack-apply",
    originThreadId: ORIGIN_THREAD_ID,
    primaryThreadId: ORIGIN_THREAD_ID,
    splitParentRunId: null,
    splitPartCount: null,
    status: "running",
    middleStageId: "review",
    middleStageIndex: 8,
    segments,
    innerStepId: "journeys",
    innerStepIndex: 5,
    outerLoop: {
      status: "routed",
      candidateCount: 1,
      rulePrUrls: ["https://github.com/BrettHamlin/tstack/pull/159"],
      threadId: null,
    },
    retryCount: 2,
    reviewRound: 2,
    maxReviewRounds: 3,
    openBlockers: 1,
    keyRulesCount: 6,
    issueNumber: 99,
    issueUrl: "https://github.com/BrettHamlin/t3-patcher/issues/99",
    prNumber: 162,
    prUrl: "https://github.com/BrettHamlin/t3-patcher/pull/162",
    ciSummary: null,
    stopReason: null,
    stopQuestion: null,
    startedAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:34:00.000Z",
    elapsedMs: 34 * 60_000,
    truncatedTail: false,
    threads: [
      { threadId: ORIGIN_THREAD_ID, role: "origin", stageId: "intake_issue", active: false },
      { threadId: REVIEWER_THREAD_ID, role: "reviewer", stageId: "review", active: true },
    ],
    stageRows: TSTACK_MIDDLE_STAGE_IDS.map((stageId, idx) => ({
      stageId,
      index: idx + 1,
      status: segments[idx]!,
      attempts: idx <= 7 ? 1 : 0,
      durationMs: idx < 7 ? 120_000 : null,
      threadId: stageId === "review" ? REVIEWER_THREAD_ID : null,
      url: null,
      rulesCount: stageId === "key" ? 6 : null,
      reviewRound: stageId === "review" ? 2 : null,
      maxReviewRounds: stageId === "review" ? 3 : null,
      openBlockers: stageId === "review" ? 1 : null,
      prNumber: null,
      ciSummary: null,
    })),
    ...overrides,
  };
}

function mockStatusFetch(runs: ReadonlyArray<TstackLoopRunSummary>) {
  const payload: TstackLoopsStatusResponse = {
    runs,
    scannedAt: "2026-12-12T10:35:00.000Z",
  };
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/api/tstack-loops/status" && request.method === "GET") {
      return Response.json(payload);
    }
    return new Response("not found", { status: 404 });
  });
}

describe("ThreadDetailsTstackLoopsPanel & SidebarTstackLoopsPill", () => {
  it("renders zero loop chrome for non-loop threads and when zero runs exist", async () => {
    using _fetch = stubGlobal("fetch", mockStatusFetch([]));
    await using view = await render(
      <RegistryProvider>
        <SidebarProvider>
          <ThreadDetailsTstackLoopsPanel environmentId={ENV_ID} threadId={NORMAL_THREAD_ID} />
          <SidebarTstackLoopsPill />
          <PanelLayoutControls
            terminalAvailable={false}
            terminalOpen={false}
            terminalShortcutLabel={null}
            threadPanelOpen={false}
            threadPanelPresentation="inline"
            threadPanelShortcutLabel={null}
            rightPanelAvailable={false}
            rightPanelOpen={false}
            rightPanelShortcutLabel={null}
            onToggleTerminal={() => {}}
            onToggleThreadPanel={() => {}}
            onToggleRightPanel={() => {}}
          />
        </SidebarProvider>
      </RegistryProvider>,
      { router: `/${ENV_ID}/${NORMAL_THREAD_ID}` },
    );

    await expect
      .element(view.getByTestId("thread-details-tstack-loop-section"))
      .not.toBeInTheDocument();
    await expect.element(view.getByTestId("tstack-loops-pill")).not.toBeInTheDocument();
    await expect.element(view.getByTestId("thread-details-loop-badge")).not.toBeInTheDocument();
  });

  it("shows single-thread 3-ring dial, retry/inner badges, collapsed toggle pill, and flips to All Loops radar", async () => {
    const activeRun = buildRun();
    const pausedRun = buildRun({
      runId: "fs-20261212-110000-paused99",
      title: "Model routing ambiguity",
      originThreadId: PAUSED_THREAD_ID,
      primaryThreadId: PAUSED_THREAD_ID,
      status: "stopped",
      middleStageId: "key",
      middleStageIndex: 3,
      innerStepId: null,
      innerStepIndex: null,
      retryCount: 0,
      stopReason: "key_spec_ambiguous",
      stopQuestion: "Should completed runs remain visible in All Loops?",
      threads: [{ threadId: PAUSED_THREAD_ID, role: "origin", stageId: "key", active: false }],
    });

    using _fetch = stubGlobal("fetch", mockStatusFetch([activeRun, pausedRun]));
    await using view = await render(
      <RegistryProvider>
        <SidebarProvider>
          <PanelLayoutControls
            terminalAvailable={false}
            terminalOpen={false}
            terminalShortcutLabel={null}
            threadPanelOpen={false}
            threadPanelPresentation="inline"
            threadPanelShortcutLabel={null}
            rightPanelAvailable={false}
            rightPanelOpen={false}
            rightPanelShortcutLabel={null}
            onToggleTerminal={() => {}}
            onToggleThreadPanel={() => {}}
            onToggleRightPanel={() => {}}
          />
          <ThreadDetailsTstackLoopsPanel environmentId={ENV_ID} threadId={REVIEWER_THREAD_ID} />
          <SidebarTstackLoopsPill />
        </SidebarProvider>
      </RegistryProvider>,
      { router: `/${ENV_ID}/${REVIEWER_THREAD_ID}` },
    );

    await expect.element(view.getByTestId("thread-details-tstack-loop-section")).toBeVisible();
    await expect.element(view.getByTestId("tstack-loop-thread-rings")).toBeVisible();
    await expect
      .element(view.getByTestId("tstack-loop-current-stage"))
      .toHaveTextContent("8. Review (R2)");
    await expect.element(view.getByTestId("tstack-loop-retry-badge")).toHaveTextContent("↻2");
    await expect
      .element(view.getByTestId("tstack-loop-inner-step"))
      .toHaveTextContent("● Inner: 5/6 Journeys");
    await expect.element(view.getByTestId("tstack-loop-jump-origin")).toBeVisible();
    await expect
      .element(view.getByTestId("thread-details-loop-badge"))
      .toHaveTextContent("8/10 · ↻2");

    await userEvent.click(view.getByTestId("tstack-loop-tab-all"));
    await expect.element(view.getByTestId("tstack-loop-fleet-rings")).toBeVisible();
    await expect.element(view.getByText("Model routing ambiguity")).toBeVisible();

    await view.rerender(
      <RegistryProvider>
        <SidebarProvider>
          <ThreadDetailsTstackLoopsPanel environmentId={ENV_ID} threadId={PAUSED_THREAD_ID} />
          <SidebarTstackLoopsPill />
        </SidebarProvider>
      </RegistryProvider>,
    );
    await expect.element(view.getByTestId("tstack-loop-paused-badge")).toBeVisible();

    await view.rerender(
      <RegistryProvider>
        <SidebarProvider>
          <ThreadDetailsTstackLoopsPanel environmentId={ENV_ID} threadId={REVIEWER_THREAD_ID} />
          <SidebarTstackLoopsPill />
        </SidebarProvider>
      </RegistryProvider>,
    );
    await expect.element(view.getByTestId("tstack-loop-thread-rings")).toBeVisible();

    await userEvent.click(view.getByTestId("tstack-loops-pill"));
    await expect.element(page.getByTestId("tstack-loops-popover")).toBeVisible();
  });

  it("shows the paused stop question and resume command helper when a run is stopped", async () => {
    const pausedRun = buildRun({
      runId: "fs-20261212-110000-paused99",
      title: "Model routing ambiguity",
      originThreadId: PAUSED_THREAD_ID,
      primaryThreadId: PAUSED_THREAD_ID,
      status: "stopped",
      middleStageId: "key",
      middleStageIndex: 3,
      innerStepId: null,
      innerStepIndex: null,
      retryCount: 0,
      stopReason: "key_spec_ambiguous",
      stopQuestion: "Should completed runs remain visible in All Loops?",
      threads: [{ threadId: PAUSED_THREAD_ID, role: "origin", stageId: "key", active: false }],
    });

    using _fetch = stubGlobal("fetch", mockStatusFetch([pausedRun]));
    await using view = await render(
      <RegistryProvider>
        <ThreadDetailsTstackLoopsPanel environmentId={ENV_ID} threadId={PAUSED_THREAD_ID} />
      </RegistryProvider>,
      { router: `/${ENV_ID}/${PAUSED_THREAD_ID}` },
    );

    await expect.element(view.getByTestId("tstack-loop-paused-badge")).toBeVisible();
    await expect.element(view.getByTestId("tstack-loop-stop-callout")).toBeVisible();
    await expect
      .element(view.getByText("Should completed runs remain visible in All Loops?"))
      .toBeVisible();
    await expect.element(view.getByTestId("tstack-loop-copy-resume")).toBeVisible();
  });
});
