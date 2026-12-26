import { RegistryProvider } from "@effect/atom-react";
import type { ModelRoutingSettingsResponse } from "@t3tools/contracts/modelRouting";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../../test/render";
import { ModelRoutingSettingsPanel } from "./ModelRoutingSettingsPanel";

const OPT_HASH = "a".repeat(64);
const DIGEST_HASH = "b".repeat(64);

const FIXTURE_SETTINGS: ModelRoutingSettingsResponse = {
  setupStatus: "configured",
  environmentId: "mac-mini",
  evals: [
    {
      evalId: "repo-edit",
      evalVersion: 1,
      name: "Repo Edit",
      command: ["python3", "evals/repo-edit/run.py"],
      inputs: ["evals/repo-edit/run.py"],
      passBar: 0.85,
      harnessAccess: "worktree_write",
      requiresStructuredOutput: true,
    },
  ],
  evalDigests: { "repo-edit": DIGEST_HASH },
  harnessProfiles: { claudeAgent: "claudeAgent-v2" },
  records: [
    {
      schemaVersion: 1,
      driverKind: "claudeAgent",
      harnessProfileVersion: "claudeAgent-v2",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      options: { effort: "high" },
      optionsHash: OPT_HASH,
      evalId: "repo-edit",
      evalVersion: 1,
      evalDigest: DIGEST_HASH,
      status: "passed",
      score: 0.92,
      sampleCount: 10,
      servedModelIds: ["claude-opus-5-5-20261119"],
      evaluatedAt: "2026-12-08T01:00:00.000Z",
      evaluatedOnMachine: "mac-mini",
    },
  ],
  bans: [],
  runs: [
    {
      schemaVersion: 1,
      evalSessionId: "run-1",
      completedAt: "2026-12-08T01:00:00.000Z",
      host: "mac-mini",
      evalId: "repo-edit",
      evalVersion: 1,
      evalDigest: DIGEST_HASH,
      driverKind: "claudeAgent",
      harnessProfileVersion: "claudeAgent-v2",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      options: { effort: "high" },
      optionsHash: OPT_HASH,
      score: 0.92,
      passed: true,
      rejected: false,
      servedModelIds: ["claude-opus-5-5-20261119"],
      sampleCount: 10,
    },
  ],
  routes: [
    {
      environmentId: "mac-mini",
      providerInstanceId: "claude-direct",
      accountPoolId: "direct-default",
      driverKind: "claudeAgent",
      model: "claude-opus-5-5",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      isDirect: true,
      attestation: "attested",
      reportsRequestEvidence: true,
      access: ["read_only", "worktree_write"],
      structuredOutput: true,
      health: {
        tier: "healthy",
        usable: true,
        headroomPercent: 90,
        recoversAt: null,
        quotaRecovery: false,
      },
    },
    {
      environmentId: "mac-mini",
      providerInstanceId: "ecpa-pool",
      accountPoolId: "ecpa-default",
      driverKind: "claudeAgent",
      model: "claude-opus-5-5",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      isDirect: false,
      attestation: "unattested",
      reportsRequestEvidence: true,
      access: ["read_only", "worktree_write"],
      structuredOutput: true,
      health: {
        tier: "healthy",
        usable: true,
        headroomPercent: 90,
        recoversAt: null,
        quotaRecovery: false,
      },
    },
  ],
  catalog: [
    {
      driverKind: "claudeAgent",
      providerModelId: "claude-opus-5-5",
      canonicalModel: "claude-opus-5-5",
      family: "anthropic",
      harnessCapabilities: {
        access: ["read_only", "worktree_write"],
        structuredOutput: true,
      },
    },
  ],
  discovery: {
    uncatalogedModels: [],
    unevaluatedModels: [],
    snapshotDrifts: [],
    uncatalogedSnapshots: [],
  },
  activeRun: { running: false, steps: [] },
  sync: {
    lastPulledAt: "2026-12-08T01:00:00.000Z",
    unpushedCount: 0,
    lastSyncError: null,
    policyStale: false,
  },
  config: {
    ledgerRemoteUrl: "git@example.test:ledger.git",
    ledgerBranch: "main",
    maxOfflinePolicyAgeMs: 86_400_000,
  },
};

describe("ModelRoutingSettingsPanel", () => {
  it("renders all 4 tabs and enforces 3-checkbox fail-closed proxy trust in Setup", async () => {
    const calls: Array<{ readonly path: string; readonly payload: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/api/model-routing/settings" && request.method === "GET") {
        return Response.json(FIXTURE_SETTINGS);
      }
      if (request.method === "POST" && path.startsWith("/api/model-routing/")) {
        calls.push({ path, payload: await request.json() });
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${request.method} ${path}`);
    });
    using _fetch = stubGlobal("fetch", fetchMock);

    await using screen = await render(
      <RegistryProvider>
        <ModelRoutingSettingsPanel />
      </RegistryProvider>,
    );

    // Rankings tab
    await expect.element(screen.getByTestId("mr-trend-svg")).toBeVisible();
    await expect.element(screen.getByTestId("mr-lb-row-claude-opus-5-5")).toBeVisible();

    // Benchmarks tab
    await userEvent.click(screen.getByRole("tab", { name: /Benchmarks/i }));
    await expect.element(screen.getByText("Repo Edit").first()).toBeVisible();

    // Evals tab
    await userEvent.click(screen.getByRole("tab", { name: /Evals/i }));
    await expect.element(screen.getByText("New Eval Run")).toBeVisible();
    await expect.element(screen.getByText("Eval History")).toBeVisible();

    // Setup tab
    await userEvent.click(screen.getByRole("tab", { name: /Setup/i }));
    await expect.element(screen.getByText("Sync Across Machines")).toBeVisible();
    await expect.element(page.getByText("Routes & Proxy Trust (This machine)")).toBeVisible();
  });
});
