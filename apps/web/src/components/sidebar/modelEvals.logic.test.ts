import { describe, expect, it } from "vite-plus/test";

import type {
  ModelRoutingActiveRunCompleted,
  ModelRoutingDiscovery,
} from "@t3tools/contracts/modelRouting";
import {
  evalRunOutcome,
  scorePercent,
  sortCompletedTargets,
  summarizeDiscoveryCounts,
} from "./modelEvals.logic";

describe("model evals sidebar logic", () => {
  it("summarizes discovery counts cleanly for the compact popover", () => {
    const discovery: ModelRoutingDiscovery = {
      uncatalogedModels: [
        {
          driverKind: "codex",
          providerModelId: "unknown-1",
          canonicalModel: "unknown",
          family: "unknown",
        },
      ],
      unevaluatedModels: [
        {
          driverKind: "codex",
          providerModelId: "m1",
          canonicalModel: "m1",
          family: "openai",
          options: {},
          optionsHash: "a".repeat(64),
          missingEvalIds: ["code-review"],
        },
        {
          driverKind: "codex",
          providerModelId: "m2",
          canonicalModel: "m2",
          family: "openai",
          options: {},
          optionsHash: "b".repeat(64),
          missingEvalIds: ["code-review"],
        },
      ],
      snapshotDrifts: [
        { canonicalModel: "gemini-4-neon", rawModelId: "gemini-4-neon-medium", family: "google" },
      ],
      uncatalogedSnapshots: [
        { canonicalModel: "unknown", rawModelId: "snap-1", family: "unknown" },
      ],
    };

    expect(summarizeDiscoveryCounts(discovery)).toEqual({
      awaitingEvals: 2,
      versionChanged: 1,
      unmappedModels: 2,
    });
  });

  it("sorts completed targets by score descending with failed/null scores last", () => {
    const completed: ReadonlyArray<ModelRoutingActiveRunCompleted> = [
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
        canonicalModel: "broken-model",
        driverKind: "codex",
        optionsSummary: "",
        evalId: "code-review",
        score: null,
        passBar: 0.8,
        passed: false,
        status: "gate_failed",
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
    ];

    expect(sortCompletedTargets(completed).map((entry) => entry.canonicalModel)).toEqual([
      "claude-opus-5-5",
      "gemini-4-neon",
      "gpt-6-sol",
      "broken-model",
    ]);
  });

  it("clamps score percentages cleanly to 0..100", () => {
    expect([scorePercent(-0.1), scorePercent(0), scorePercent(0.864), scorePercent(1.2)]).toEqual([
      0, 0, 86, 100,
    ]);
  });

  it("announces only terminal outcomes across steps and completedTargets", () => {
    expect([
      evalRunOutcome({ running: false, steps: [] }),
      evalRunOutcome({ running: false, steps: [{ evalId: "a", status: "pending" }] }),
      evalRunOutcome({ running: true, steps: [{ evalId: "a", status: "passed" }] }),
      evalRunOutcome({ running: false, steps: [{ evalId: "a", status: "passed" }] }),
      evalRunOutcome({
        running: false,
        steps: [
          { evalId: "a", status: "gate_failed" },
          { evalId: "b", status: "pending" },
        ],
      }),
      evalRunOutcome({
        running: false,
        steps: [],
        completedTargets: [
          {
            canonicalModel: "m1",
            driverKind: "codex",
            optionsSummary: "",
            evalId: "a",
            score: 0.9,
            passBar: 0.8,
            passed: true,
            status: "passed",
          },
        ],
      }),
      evalRunOutcome({
        running: false,
        steps: [],
        completedTargets: [
          {
            canonicalModel: "m1",
            driverKind: "codex",
            optionsSummary: "",
            evalId: "a",
            score: 0.6,
            passBar: 0.8,
            passed: false,
            status: "failed",
          },
        ],
      }),
    ]).toEqual([null, null, null, "completion", "failed", "completion", "failed"]);
  });
});
