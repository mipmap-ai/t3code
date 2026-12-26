import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as TstackLoopsHttp from "./http.ts";
import { isValidTstackRunId, linkAndSortParsedRuns, parseJournalRun } from "./parser.ts";
import { createTstackLoopsReader } from "./service.ts";

function line(
  seq: number,
  ts: string,
  type: string,
  stage: string,
  payload: Record<string, unknown>,
): string {
  return JSON.stringify({
    seq,
    ts,
    runId: "fs-20261212-100000-abcd1234",
    type,
    stage,
    transitionId: `tx-${seq}`,
    payload,
  });
}

describe("tstackLoops parser & service", () => {
  it("validates lookup run IDs safely", () => {
    expect(isValidTstackRunId("fs-20261212-100000-abcd1234")).toBe(true);
    expect(isValidTstackRunId(".")).toBe(false);
    expect(isValidTstackRunId("..")).toBe(false);
    expect(isValidTstackRunId("../escape")).toBe(false);
    expect(isValidTstackRunId("")).toBe(false);
  });

  it("reduces all 3 loops, explicit harness events, retries without progress inflation, and thread constellation", () => {
    const journal = [
      line(1, "2026-12-12T10:00:00.000Z", "run_created", "intake", {
        schemaVersion: 2,
        pipelineMode: "full",
        repoSlug: "BrettHamlin/t3-patcher",
        repoRoot: "/repo",
        branch: "feat/initial-branch",
        originThreadId: "thread-origin-1",
      }),
      line(2, "2026-12-12T10:00:10.000Z", "transition_completed", "issue", {
        issue: { number: 99, url: "https://github.com/BrettHamlin/t3-patcher/issues/99" },
      }),
      line(3, "2026-12-12T10:00:20.000Z", "transition_completed", "preflight", {
        projectId: "proj-1",
      }),
      line(4, "2026-12-12T10:00:30.000Z", "split_decided", "split", {
        split: false,
      }),
      line(5, "2026-12-12T10:01:00.000Z", "checker_started", "checker", {
        role: "key_writer_a",
        threadId: "thread-key-a",
      }),
      line(6, "2026-12-12T10:01:02.000Z", "checker_started", "checker", {
        role: "key_writer_b",
        threadId: "thread-key-b",
      }),
      line(7, "2026-12-12T10:03:00.000Z", "key_stage_decided", "key", {
        decision: "contract_required",
        lockedSpec: { rules: [{ id: "R1" }, { id: "R2" }, { id: "R3" }, { id: "R4" }] },
      }),
      line(8, "2026-12-12T10:08:00.000Z", "build_completed", "build", {
        branch: "feat/tstack-loops",
        headSha: "a".repeat(40),
        threadId: "thread-builder-1",
      }),
      line(9, "2026-12-12T10:09:00.000Z", "harness_recorded", "harness", {
        attempt: 1,
        status: "passed",
        diffCount: 0,
      }),
      line(10, "2026-12-12T10:12:00.000Z", "proof_recorded", "proof", {
        attempt: 1,
        passed: true,
        commands: ["python3 scripts/check.py --verify-journeys"],
      }),
      line(11, "2026-12-12T10:13:00.000Z", "grade_recorded", "grade", {
        attempt: 1,
        status: "passed",
      }),
      line(12, "2026-12-12T10:14:00.000Z", "integrity_recorded", "integrity", {
        attempt: 1,
        status: "clean",
      }),
      line(13, "2026-12-12T10:15:00.000Z", "review_round_started", "review", {
        round: 1,
        maxRounds: 3,
      }),
      line(14, "2026-12-12T10:15:05.000Z", "checker_started", "checker", {
        role: "reviewer",
        threadId: "thread-reviewer-r1",
      }),
      line(15, "2026-12-12T10:18:00.000Z", "review_round_completed", "review", {
        round: 1,
        verdict: "CHANGES",
        findings: [
          { id: "F1", severity: "blocker" },
          { id: "F2", severity: "blocker" },
          { id: "F3", severity: "blocker", in_scope: false },
        ],
      }),
      line(16, "2026-12-12T10:18:05.000Z", "finding_category_downgraded", "review", {
        findingId: "F2",
        from: "blocker",
        to: "should",
      }),
      line(17, "2026-12-12T10:18:10.000Z", "pending_fix_started", "review", {
        stage: "review",
        clientRequestId: "fix-req-1",
        fixRole: "fix_builder",
        threadId: "thread-fix-1",
      }),
      line(18, "2026-12-12T10:18:30.000Z", "pending_fix_progress", "review", {
        clientRequestId: "fix-req-1",
        threadId: "thread-fix-1",
        firstThreadId: "thread-builder-1",
      }),
      line(19, "2026-12-12T10:19:00.000Z", "pending_fix_progress", "review", {
        clientRequestId: "fix-req-1",
        threadId: "thread-fix-1",
      }),
      line(20, "2026-12-12T10:21:05.000Z", "transition_started", "proof", {
        attempt: 2,
      }),
    ].join("\n");

    const parsed = parseJournalRun({
      runId: "fs-20261212-100000-abcd1234",
      journalContent: journal,
      requestText: "# Add TStack Loops Card\nDetails here",
    });

    expect(parsed).not.toBeNull();
    const summary = parsed!.summary;
    expect(summary.title).toBe("Add TStack Loops Card");
    expect(summary.status).toBe("running");
    expect(summary.middleStageId).toBe("proof_grade");
    expect(summary.middleStageIndex).toBe(6);
    expect(summary.innerStepId).toBe("journeys");
    expect(summary.innerStepIndex).toBe(5);
    expect(summary.retryCount).toBe(1);
    expect(summary.keyRulesCount).toBe(4);
    expect(summary.reviewRound).toBe(1);
    expect(summary.openBlockers).toBe(1);
    expect(summary.issueNumber).toBe(99);
    expect(summary.segments[4]).toBe("done");
    expect(summary.segments[5]).toBe("current");
    expect(summary.segments[7]).toBe("retry");

    const threadIds = summary.threads.map((t) => t.threadId);
    expect(threadIds).toEqual([
      "thread-origin-1",
      "thread-key-a",
      "thread-key-b",
      "thread-builder-1",
      "thread-reviewer-r1",
      "thread-fix-1",
    ]);
  });

  it("tolerates truncated final JSONL lines, corrupt interior lines, stop/resume, and outer correction rule PRs", () => {
    const journal = [
      line(1, "2026-12-12T11:00:00.000Z", "run_created", "intake", {
        originThreadId: "origin-2",
        repoSlug: "BrettHamlin/tstack",
      }),
      "{corrupt-interior-line",
      line(2, "2026-12-12T11:02:00.000Z", "transition_started", "key", {}),
      line(3, "2026-12-12T11:03:00.000Z", "checker_started", "checker", {
        role: "key_writer_a",
        threadId: "thread-key-stop",
      }),
      line(4, "2026-12-12T11:04:00.000Z", "pending_fix_started", "key", {
        clientRequestId: "fix-before-stop",
        threadId: "thread-fix-before-stop",
      }),
      line(5, "2026-12-12T11:05:00.000Z", "run_stopped", "intake", {
        stopReason: "key_spec_ambiguous",
        question: "Should All Loops show completed runs too?",
        threadId: "thread-key-stop",
      }),
      '{"seq":6,"ts":"2026-12-12T11:05:01.000Z","partial":',
    ].join("\n");

    const stopped = parseJournalRun({
      runId: "fs-20261212-110000-ef567890",
      journalContent: journal,
    });
    expect(stopped).not.toBeNull();
    expect(stopped!.summary.truncatedTail).toBe(true);
    expect(stopped!.summary.status).toBe("stopped");
    expect(stopped!.summary.middleStageId).toBe("key");
    expect(stopped!.summary.innerStepId).toBeNull();
    expect(stopped!.summary.stopReason).toBe("key_spec_ambiguous");
    expect(stopped!.summary.stopQuestion).toBe("Should All Loops show completed runs too?");
    expect(stopped!.summary.segments[2]).toBe("stopped");
    expect(stopped!.summary.threads.find((t) => t.threadId === "thread-key-stop")?.role).toBe(
      "key_writer_a",
    );

    const resumedAndMerged = [
      line(1, "2026-12-12T11:00:00.000Z", "run_created", "intake", {
        originThreadId: "origin-2",
        repoSlug: "BrettHamlin/tstack",
      }),
      line(2, "2026-12-12T11:02:00.000Z", "transition_started", "key", {}),
      line(3, "2026-12-12T11:05:00.000Z", "run_stopped", "intake", {
        stopReason: "key_spec_ambiguous",
        question: "Should All Loops show completed runs too?",
      }),
      line(4, "2026-12-12T11:10:00.000Z", "stop_resumed", "intake", {
        stopSeq: 3,
      }),
      line(5, "2026-12-12T11:30:00.000Z", "pr_recorded", "pr", {
        number: 162,
        url: "https://github.com/BrettHamlin/tstack/pull/162",
        title: "feat: loop radar",
      }),
      line(6, "2026-12-12T11:40:00.000Z", "merge_recorded", "merge", {
        prNumber: 162,
        prUrl: "https://github.com/BrettHamlin/tstack/pull/162",
        mergeCommitSha: "b".repeat(40),
      }),
      line(7, "2026-12-12T11:42:00.000Z", "correction_candidates_detected", "correction", {
        candidates: [{ key: "lint-repeat" }],
      }),
      line(8, "2026-12-12T11:45:00.000Z", "correction_loop_recorded", "correction", {
        status: "routed",
        threadId: "thread-corr-1",
        results: [{ pr_url: "https://github.com/BrettHamlin/tstack/pull/163" }],
      }),
      line(9, "2026-12-12T11:45:05.000Z", "run_completed", "report", {
        completedStages: ["intake", "merge", "correction", "report"],
      }),
    ].join("\n");

    const completed = parseJournalRun({
      runId: "fs-20261212-110000-ef567890",
      journalContent: resumedAndMerged,
    });
    expect(completed!.summary.status).toBe("completed");
    expect(completed!.summary.stopReason).toBeNull();
    expect(completed!.summary.prNumber).toBe(162);
    expect(completed!.summary.outerLoop).toEqual({
      status: "routed",
      candidateCount: 1,
      rulePrUrls: ["https://github.com/BrettHamlin/tstack/pull/163"],
      threadId: "thread-corr-1",
    });
  });

  it("folds split child runs into their parent run constellation without duplicate top-level rows", () => {
    const parent = parseJournalRun({
      runId: "fs-20261212-120000-parent01",
      journalContent: [
        line(1, "2026-12-12T12:00:00.000Z", "run_created", "intake", {
          originThreadId: "thread-parent-origin",
          repoSlug: "BrettHamlin/t3-patcher",
        }),
        line(2, "2026-12-12T12:02:00.000Z", "split_decided", "split", {
          split: true,
          parts: [{ id: "p1" }, { id: "p2" }],
        }),
        line(3, "2026-12-12T12:02:10.000Z", "part_started", "split", {
          partId: "p1",
          index: 0,
          childRunId: "fs-20261212-120000-parent01-p1",
        }),
      ].join("\n"),
    });

    const child = parseJournalRun({
      runId: "fs-20261212-120000-parent01-p1",
      journalContent: [
        line(1, "2026-12-12T12:02:12.000Z", "run_created", "intake", {
          originThreadId: "ignored-on-split-child",
          splitParent: { runId: "fs-20261212-120000-parent01", partId: "p1" },
          repoSlug: "BrettHamlin/t3-patcher",
        }),
        line(2, "2026-12-12T12:05:00.000Z", "review_round_started", "review", {
          round: 2,
          maxRounds: 3,
        }),
        line(3, "2026-12-12T12:05:05.000Z", "checker_started", "checker", {
          role: "reviewer",
          threadId: "thread-child-reviewer",
        }),
        line(4, "2026-12-12T12:06:00.000Z", "correction_loop_recorded", "correction", {
          status: "routed",
          results: [{ pr_url: "https://github.com/BrettHamlin/tstack/pull/200" }],
        }),
      ].join("\n"),
    });

    expect(child!.summary.originThreadId).toBeNull();
    const linked = linkAndSortParsedRuns([parent!, child!]);
    expect(linked).toHaveLength(1);
    expect(linked[0]!.runId).toBe("fs-20261212-120000-parent01");
    expect(linked[0]!.splitPartCount).toBe(2);
    expect(linked[0]!.middleStageId).toBe("review");
    expect(linked[0]!.reviewRound).toBe(2);
    expect(linked[0]!.stageRows.map((row) => row.status)).toEqual(linked[0]!.segments);
    expect(linked[0]!.outerLoop.rulePrUrls).toEqual([
      "https://github.com/BrettHamlin/tstack/pull/200",
    ]);
    expect(linked[0]!.threads.map((t) => t.threadId)).toContain("thread-child-reviewer");
  });

  it.effect(
    "reads and caches runs from FULLSEND_STATE_DIR and enforces AuthOrchestrationReadScope on HTTP",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "tstack-loops-test-" });

        const runDir = pathService.join(tmp, "runs", "fs-20261212-130000-11223344");
        yield* fs.makeDirectory(runDir, { recursive: true });
        yield* fs.writeFileString(
          pathService.join(runDir, "request.txt"),
          "Ship TStack Loop details\n",
        );
        yield* fs.writeFileString(
          pathService.join(runDir, "journal.jsonl"),
          `${line(1, "2026-12-12T13:00:00.000Z", "run_created", "intake", {
            originThreadId: "thread-http-1",
            repoSlug: "BrettHamlin/t3-patcher",
          })}\n`,
        );

        const envLayer = ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { FULLSEND_STATE_DIR: `  ${tmp}  ` } }),
        );
        const readSnapshot = createTstackLoopsReader();
        const first = yield* readSnapshot.pipe(Effect.provide(envLayer));
        expect(first.runs).toHaveLength(1);
        expect(first.runs[0]!.title).toBe("Ship TStack Loop details");

        const second = yield* readSnapshot.pipe(Effect.provide(envLayer));
        expect(second.runs).toHaveLength(1);

        const makeWebHandler = (scopes: ReadonlyArray<string> | null) => {
          const authStub = {
            authenticateHttpRequest: () =>
              scopes === null
                ? Effect.fail(new Error("unauthenticated") as never)
                : Effect.succeed({
                    sessionId: "sess-1",
                    subject: "test",
                    method: "bearer-access-token",
                    scopes,
                  } as never),
          } as unknown as EnvironmentAuth.EnvironmentAuth["Service"];

          const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, authStub);
          return HttpRouter.toWebHandler(
            TstackLoopsHttp.layer.pipe(
              Layer.provideMerge(authLayer),
              Layer.provideMerge(envLayer),
              Layer.provideMerge(NodeServices.layer),
            ),
            { disableLogger: true },
          );
        };

        const unauth = makeWebHandler(null);
        yield* Effect.addFinalizer(() => Effect.promise(unauth.dispose));
        const res401 = yield* Effect.promise(() =>
          unauth.handler(new Request("http://localhost/api/tstack-loops/status")),
        );
        expect(res401.status).toBe(401);

        const wrongScope = makeWebHandler([AuthOrchestrationOperateScope]);
        yield* Effect.addFinalizer(() => Effect.promise(wrongScope.dispose));
        const res403 = yield* Effect.promise(() =>
          wrongScope.handler(new Request("http://localhost/api/tstack-loops/status")),
        );
        expect(res403.status).toBe(403);

        const readScope = makeWebHandler([AuthOrchestrationReadScope]);
        yield* Effect.addFinalizer(() => Effect.promise(readScope.dispose));
        const res200 = yield* Effect.promise(() =>
          readScope.handler(new Request("http://localhost/api/tstack-loops/status")),
        );
        expect(res200.status).toBe(200);
        expect(res200.headers.get("cache-control")).toBe("no-store");
        const body = (yield* Effect.promise(() => res200.json())) as {
          runs: Array<{ title: string }>;
        };
        expect(body.runs).toHaveLength(1);
        expect(body.runs[0]!.title).toBe("Ship TStack Loop details");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
