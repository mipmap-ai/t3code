import { RegistryProvider } from "@effect/atom-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SidebarModelEvalsPill } from "./SidebarModelEvalsPill";
import type {
  ModelRoutingStatusResponse,
  ModelRoutingUnevaluatedTarget,
} from "@t3tools/contracts/modelRouting";

const model: ModelRoutingUnevaluatedTarget = {
  driverKind: "codex",
  providerModelId: "new-model-alias",
  canonicalModel: "new-model",
  family: "openai",
  options: { fast: true },
  optionsHash: "a".repeat(64),
  missingEvalIds: ["smoke"],
};

const available: ModelRoutingStatusResponse = {
  setupStatus: "configured",
  discovery: {
    uncatalogedModels: [
      {
        driverKind: "codex",
        providerModelId: "unknown-model",
        canonicalModel: "unknown",
        family: "unknown",
      },
    ],
    unevaluatedModels: [model],
    snapshotDrifts: [
      { canonicalModel: "previous-model", rawModelId: "new-snapshot", family: "openai" },
    ],
    uncatalogedSnapshots: [
      {
        canonicalModel: "unknown",
        family: "unknown",
        rawModelId: "unknown-snapshot",
      },
    ],
  },
  sync: {
    lastPulledAt: "2026-12-07T12:00:00.000Z",
    unpushedCount: 2,
    lastSyncError: "Remote unavailable",
  },
  activeRun: { running: false, steps: [], runningTargets: [], completedTargets: [] },
};

function mockApi(read: () => ModelRoutingStatusResponse | Response) {
  const fetchTest = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/api/model-routing/status" && request.method === "GET") {
      const status = read();
      return status instanceof Response ? status : Response.json(status);
    }
    throw new Error(`${request.method} ${path} was unexpected`);
  });
  return { fetchTest };
}

function renderPill() {
  return render(
    <RegistryProvider>
      <SidebarModelEvalsPill />
    </RegistryProvider>,
  );
}

describe("SidebarModelEvalsPill", () => {
  it("shows compact attention summary rows without scrollable per-model lists", async () => {
    const api = mockApi(() => available);
    using _fetch = stubGlobal("fetch", api.fetchTest);
    await using screen = await renderPill();
    await userEvent.click(screen.getByRole("button", { name: "Model Evals" }));
    const popover = page.getByTestId("model-evals-popover");

    await expect
      .element(popover.getByTestId("model-evals-row-awaiting"))
      .toHaveTextContent("Awaiting evals1Evals →");
    await expect
      .element(popover.getByTestId("model-evals-row-drift"))
      .toHaveTextContent("Model version changed1Setup →");
    await expect
      .element(popover.getByTestId("model-evals-row-unmapped"))
      .toHaveTextContent("Unmapped models2Setup →");
    await expect
      .element(popover.getByTestId("model-evals-row-sync-error"))
      .toHaveTextContent("Sync error: Remote unavailableSetup →");
    await expect
      .element(popover.getByTestId("model-evals-open-settings"))
      .toHaveTextContent("Open Model Routing→");
  });

  it("shows all-clear state when no models need attention and sync is healthy", async () => {
    const api = mockApi(() => ({
      ...available,
      discovery: {
        uncatalogedModels: [],
        unevaluatedModels: [],
        snapshotDrifts: [],
        uncatalogedSnapshots: [],
      },
      sync: {
        lastPulledAt: "2026-12-07T12:00:00.000Z",
        unpushedCount: 0,
        lastSyncError: null,
      },
    }));
    using _fetch = stubGlobal("fetch", api.fetchTest);
    await using screen = await renderPill();
    await userEvent.click(screen.getByRole("button", { name: "Model Evals" }));
    const popover = page.getByTestId("model-evals-popover");

    await expect
      .element(popover.getByTestId("model-evals-all-clear"))
      .toHaveTextContent("All models up to date");
    await expect.element(popover.getByText(/^Synced /)).toBeVisible();
  });

  it("renders running models on top and the completed horizontal bar chart underneath", async () => {
    const api = mockApi(() => ({
      ...available,
      sync: { ...available.sync, lastSyncError: null },
      activeRun: {
        running: true,
        targetLabel: "codex/gpt-6.1-sol (+4 more)",
        evalId: "code-review",
        passBar: 0.8,
        steps: [{ evalId: "code-review", status: "running" }],
        runningTargets: [
          {
            canonicalModel: "gpt-6.1-sol",
            driverKind: "codex",
            optionsSummary: "effort=low",
            evalId: "code-review",
            stepIndex: 2,
            totalSteps: 2,
            status: "running",
          },
          {
            canonicalModel: "gpt-6-astra",
            driverKind: "codex",
            optionsSummary: "effort=medium",
            evalId: "code-review",
            stepIndex: 1,
            totalSteps: 2,
            status: "pending",
          },
        ],
        completedTargets: [
          {
            canonicalModel: "gpt-6-sol",
            driverKind: "codex",
            optionsSummary: "",
            evalId: "code-review",
            score: 0.68,
            passBar: 0.8,
            passed: false,
            status: "failed",
          },
          {
            canonicalModel: "claude-opus-5-5",
            driverKind: "claudeAgent",
            optionsSummary: "",
            evalId: "code-review",
            score: 0.94,
            passBar: 0.8,
            passed: true,
            status: "passed",
          },
          {
            canonicalModel: "gemini-4-neon",
            driverKind: "antigravity",
            optionsSummary: "",
            evalId: "code-review",
            score: 0.86,
            passBar: 0.8,
            passed: true,
            status: "passed",
          },
        ],
      },
    }));
    using _fetch = stubGlobal("fetch", api.fetchTest);
    await using screen = await renderPill();
    await userEvent.click(screen.getByRole("button", { name: "Model Evals" }));
    const popover = page.getByTestId("model-evals-popover");

    await expect
      .element(popover.getByTestId("model-evals-run-summary"))
      .toHaveTextContent("1 running · 3 done");
    const runningList = popover.getByTestId("model-evals-running-list");
    await expect.element(runningList.getByText("gpt-6.1-sol")).toBeVisible();
    await expect.element(runningList.getByText("gpt-6-astra")).toBeVisible();

    const chart = popover.getByTestId("model-evals-completed-chart");
    await expect.element(chart.getByText("Pass ≥ 0.80")).toBeVisible();
    await expect.element(chart.getByText("claude-opus-5-5")).toBeVisible();
    await expect.element(chart.getByText("0.94")).toBeVisible();
    await expect.element(chart.getByText("gemini-4-neon")).toBeVisible();
    await expect.element(chart.getByText("0.86")).toBeVisible();
    await expect.element(chart.getByText("gpt-6-sol")).toBeVisible();
    await expect.element(chart.getByText("0.68")).toBeVisible();
  });

  it("keeps the pill hidden when the ledger is unconfigured", async () => {
    const api = mockApi(() => ({
      ...available,
      setupStatus: "ledger_not_configured",
      discovery: {
        uncatalogedModels: [],
        unevaluatedModels: [],
        snapshotDrifts: [],
        uncatalogedSnapshots: [],
      },
    }));
    using _fetch = stubGlobal("fetch", api.fetchTest);
    await using screen = await renderPill();
    await vi.waitFor(() => expect(api.fetchTest).toHaveBeenCalledTimes(1));
    await expect.element(screen.getByTestId("model-evals-pill")).not.toBeInTheDocument();
  });
});
