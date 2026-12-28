import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProviderTurnId,
  ProviderThreadId,
  RuntimeRequestId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
} from "../../testkit/CheckpointFixtures.ts";
import {
  TEST_PROVIDER_DRIVER,
  makeNode,
  nodeUpdatedEvent,
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { collectVerification } from "./verification.ts";

const threadId = ThreadId.make("assignment");
const target = "PlacementHistory.ts";
const request = "Fix the sleep gap. Change only PlacementHistory.ts. Preserve regular sampling.";
const { layerStores } = makePersistenceLayers();
const at = (ordinal: number) => DateTime.makeUnsafe(ordinal * 1000);
const run = (ordinal: number) => RunId.make("run:" + ordinal);
const scope = CheckpointScopeId.make("scope:root");
const checkpointId = (ordinal: number) => CheckpointId.make("checkpoint:" + ordinal);
const verify =
  "Ultra · Keep working\nIndependently check the original artifacts and report exact evidence for any missing requirements.";
type Command = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

const setup = Effect.fnUntraced(function* (kinds: Record<number, string> = {}) {
  const store = yield* ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const addRun = Effect.fnUntraced(function* (ordinal: number, kind = "auto", owner = ordinal - 1) {
    const id = run(ordinal);
    const direct = ordinal === 1 || ordinal === 5 || ["continue", "compact"].includes(kind);
    const answer = kind === "answer";
    const message = makeMessage(
      threadId,
      MessageId.make(
        direct
          ? "user:" + ordinal
          : answer
            ? "async-answer:q"
            : kind === "child"
              ? "child:done"
              : "keep-working:g" + ordinal + ":" + run(owner),
      ),
      at(ordinal),
      {
        role: "user",
        runId: id,
        createdBy: direct || answer ? "user" : "agent",
        creationSource: direct ? "web" : "server",
        text:
          kind === "compact"
            ? "/compact focus on tests"
            : kind === "verify"
              ? verify
              : kind === "continue"
                ? "Continue."
                : direct
                  ? request
                  : "Ultra · Keep working",
        ...(kind === "child"
          ? {
              delegatedCompletion: {
                parentRunId: run(owner),
                generation: 1,
                taskIds: [NodeId.make("child")],
              },
            }
          : {}),
        ...(ordinal === 4 ? { scheduledTaskId: ScheduledTaskId.make("scheduled") } : {}),
      },
    );
    yield* store.apply(
      runEvent(
        "created:" + id,
        "run.created",
        makeRun(threadId, id, at(ordinal), {
          ordinal,
          userMessageId: message.id,
          status: kind === "failed" || kind === "interrupted" ? kind : "completed",
          checkpointId: checkpointId(ordinal),
        }),
      ),
    );
    yield* store.apply(messageUpdatedEvent("message:" + id, message));
  });
  for (const ordinal of [1, 2, 3, 4, 5]) yield* addRun(ordinal, kinds[ordinal]);
  const base = (turn: number, ordinal: number) => ({
    id: TurnItemId.make("item:" + ordinal),
    threadId,
    runId: run(turn),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("turn:" + turn),
    parentItemId: null,
    ordinal,
    title: null,
    status: "completed" as const,
    startedAt: at(ordinal),
    completedAt: at(ordinal),
    updatedAt: at(ordinal),
  });
  const edit = (fileName: string, ordinal = 20, turn = 2) =>
    store.apply(
      turnItemUpdatedEvent("edit:" + ordinal, {
        ...base(turn, ordinal),
        type: "file_change",
        nativeItemRef: null,
        fileName,
        operation: "edit",
        diffStr: "private diff",
      }),
    );
  const check = (fields: Partial<Command> = {}, ordinal = 30, turn = 3) =>
    store.apply(
      turnItemUpdatedEvent("test:" + ordinal, {
        ...base(turn, ordinal),
        type: "command_execution",
        nativeItemRef: {
          driver: TEST_PROVIDER_DRIVER,
          nativeId: "cmd:" + ordinal,
          strength: "strong",
        },
        input: "/bin/zsh -lc 'node --test PlacementHistory.test.ts'",
        output: "private output",
        exitCode: 0,
        ...fields,
      }),
    );
  const checkpoint = (paths: string[], status: "ready" | "missing" = "ready", turn = 2) =>
    store.apply(
      checkpointCapturedEvent(
        "capture:" + turn,
        makeCheckpoint(threadId, scope, turn, at(turn * 10 + 5), {
          id: checkpointId(turn),
          runId: turn ? run(turn) : null,
          appRunOrdinal: turn || null,
          parentCheckpointId: turn ? checkpointId(turn - 1) : null,
          status,
          files: paths.map((path) => ({ path, kind: "modified", additions: 1, deletions: 0 })),
        }),
      ),
    );
  yield* store.apply(
    checkpointScopeCreatedEvent("scope", makeCheckpointScope(threadId, scope, at(0))),
  );
  return {
    store,
    addRun,
    edit,
    check,
    checkpoint,
    collect: (instruction = request, first = 1, last = 3) =>
      collectVerification(sql, threadId, first, last, instruction, "/repo"),
  };
});

it.effect(
  "keeps three edit states distinct across automatic turns and rechecks late failures",
  () =>
    Effect.gen(function* () {
      const { collect, edit, check, checkpoint } = yield* setup();

      const absent = yield* collect();
      yield* edit("PlacementHistory.alt.ts");
      const wrong = yield* collect();
      yield* edit(target, 21);
      yield* edit("PlacementHistory.alt.ts", 22);
      yield* checkpoint([], "ready", 1);
      yield* checkpoint([target]);
      const named = yield* collect();
      assert.equal(new Set([absent, wrong, named].map((r) => r.evidence.join())).size, 3);
      for (const result of [absent, wrong, named]) {
        assert.isNotNull(result.requiredCheck);
        assert.notInclude(JSON.stringify(result), "PlacementHistory");
        assert.notInclude(JSON.stringify(result), "private");
      }
      yield* check();
      const passed = yield* collect();
      assert.isNull(passed.requiredCheck);
      assert.notInclude(JSON.stringify(passed), "private");
      yield* check({
        exitCode: undefined,
        output: "x".repeat(70_000) + "\nProcess exited with code 1",
      });
      const failed = yield* collect();
      assert.notEqual(failed.fingerprint, passed.fingerprint);
      assert.isNotNull(failed.requiredCheck);
      yield* check({ input: "npm test" }, 31);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check({}, 32);
      assert.isNull((yield* collect()).requiredCheck);
      yield* check({ exitCode: undefined }, 33);
      assert.isNull((yield* collect()).requiredCheck);
      yield* check({}, 34);
      yield* edit(target, 35, 3);
      assert.isNotNull((yield* collect()).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect(
  "requires a real post-edit receipt on the assignment and reports absent exit codes as unknown",
  () =>
    Effect.gen(function* () {
      const { collect, edit, check } = yield* setup();
      yield* edit(target);
      yield* check({}, 10, 1);
      yield* check({}, 40, 4);
      yield* check({}, 50, 5);
      yield* check({ threadId: ThreadId.make("other") }, 31);
      assert.isNotNull((yield* collect(request, 1, 5)).requiredCheck);
      for (const fields of [
        { nativeItemRef: null },
        {
          nativeItemRef: {
            driver: TEST_PROVIDER_DRIVER,
            nativeId: "weak",
            strength: "weak" as const,
          },
        },
        { providerTurnId: null },
        { providerThreadId: ProviderThreadId.make("other") },
        { toolNonExecutionKind: "declined" },
        { startedAt: at(19) },
        { status: "failed" as const },
        { exitCode: 1 },
        { outputIndicatesFailure: true },
        { output: "Tests 1 failed", exitCode: undefined },
        ...[
          "echo npm test",
          "npm install",
          "npm test || true",
          "node --test Other.test.ts",
          "node --test --help",
          "vp test run; true",
          "vitest run > out",
          "pytest --collect-only",
          "/bin/zsh -lc 'npm test && true'",
          "pwd",
        ].map((input) => ({ input })),
      ]) {
        yield* check(fields);
        assert.isNotNull((yield* collect()).requiredCheck, JSON.stringify(fields));
      }
      yield* check({ exitCode: undefined });
      const unknown = yield* collect();
      assert.include(unknown.evidence, "Relevant test after change · unknown");
      assert.isNotNull(unknown.requiredCheck);
      yield* check({ input: "vp test run src/PlacementHistory.test.ts" });
      assert.isNull((yield* collect()).requiredCheck);
      assert.isNotNull((yield* collect(request, 1, 2)).requiredCheck);
      assert.isNotNull((yield* collect(request, 5, 5)).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect("a passing test cannot substitute for the specific requested edit", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* check({}, 22, 2);
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* edit("elsewhere/PlacementHistory.ts");
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* edit("./PlacementHistory.ts", 21);
    assert.isNotNull((yield* collect()).requiredCheck);
    assert.isNull((yield* collect("Change PlacementHistory.ts.")).requiredCheck);
    yield* edit("another.ts", 23);
    assert.isNotNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("uses actual host changes, respects exact scope and ignores stale checkpoints", () =>
  Effect.gen(function* () {
    const { collect, edit, check, checkpoint } = yield* setup();
    const instruction = "Please edit only `src/lib/parser.v2.ts`.";
    const path = "src/lib/parser.v2.ts";
    yield* check({ input: "pnpm test" });
    yield* checkpoint([path], "missing");
    assert.isNotNull((yield* collect(instruction)).requiredCheck);
    yield* checkpoint([path]);
    assert.isNull((yield* collect(instruction)).requiredCheck);
    yield* checkpoint([path, "private.txt"]);
    assert.isNotNull((yield* collect(instruction)).requiredCheck);
    yield* edit(path);
    yield* checkpoint(["elsewhere/parser.v2.ts"]);
    assert.isNotNull((yield* collect(instruction)).requiredCheck);
    assert.isNotNull((yield* collect("Change only parser.v2.ts.")).requiredCheck);
    yield* checkpoint(["src/parser.py"]);
    yield* check({ input: "python -m pytest -q tests/test_parser.py" });
    assert.isNull((yield* collect("Edit './src/parser.py' only.")).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("leaves questions, prohibitions and ambiguous targets to ordinary review", () =>
  Effect.gen(function* () {
    const { collect } = yield* setup();
    for (const text of [
      "Change parser.ts?",
      "Edit README.md.",
      "Create icon.svg.",
      "Update package.json.",
      "How do I fix parser.ts",
      "Do not change parser.ts.",
      "Fix parser.ts. Never modify it.",
      "Change parser.ts and other.ts.",
      "Review parser.ts.",
      "Fix the crash. See parser.ts.",
      "If necessary, change parser.ts.",
    ]) {
      assert.deepEqual((yield* collect(text)).evidence, [], text);
    }
  }).pipe(Effect.provide(layerStores)),
);

it.effect("requires a matching suite for Go and Rust work", () =>
  Effect.gen(function* () {
    const { collect, check, checkpoint } = yield* setup();
    for (const [file, input] of [
      ["parser.go", "go test ./..."],
      ["parser.rs", "cargo test"],
    ] as const) {
      yield* checkpoint([file]);
      yield* check({ input: "npm test" });
      assert.isNotNull((yield* collect("Fix " + file + ".")).requiredCheck);
      yield* check({ input });
      assert.isNull((yield* collect("Fix " + file + ".")).requiredCheck);
    }
  }).pipe(Effect.provide(layerStores)),
);

it.effect(
  "compares the initial and final host snapshots across separate edits, including a reverted target",
  () =>
    Effect.gen(function* () {
      const { collect, edit, check, checkpoint } = yield* setup();
      yield* checkpoint([], "ready", 0);
      yield* edit("wrong.ts", 10, 1);
      yield* checkpoint(["wrong.ts"], "ready", 1);
      yield* edit(target, 20);
      yield* edit("wrong.ts", 21);
      yield* checkpoint(["wrong.ts", target]);
      yield* check();
      assert.isNotNull((yield* collect()).requiredCheck);
      const compare = (paths: string[]) =>
        collect().pipe(
          Effect.provide(
            checkpointStoreTestLayer({
              diffCheckpoints: (input) => {
                assert.equal(input.cwd, "/repo");
                assert.equal(input.fromCheckpointRef, "refs/t3/test/scope:root/0");
                assert.equal(input.toCheckpointRef, "refs/t3/test/scope:root/2");
                assert.equal(input.ignoreWhitespace, false);
                return Effect.succeed(paths.map((path) => "1\t1\t" + path + "\0").join(""));
              },
            }),
          ),
        );
      assert.isNull((yield* compare([target])).requiredCheck);
      assert.isNotNull((yield* compare([target, "wrong.ts"])).requiredCheck);
      assert.isNotNull((yield* compare([])).requiredCheck);
      yield* checkpoint([], "missing", 0);
      assert.isNotNull((yield* compare([target])).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect("resolves absolute edits only inside the assignment workspace", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* check();
    yield* edit("/repo/../other/" + target, 19);
    yield* edit("/repo-other/" + target);
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* edit("/repo/" + target, 21);
    assert.isNotNull((yield* collect()).requiredCheck);
    assert.isNull((yield* collect("Edit PlacementHistory.ts.")).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect.each(["failed", "child", "continue", "answer"])(
  "keeps edits from a %s turn with a verified origin",
  (kind) =>
    Effect.gen(function* () {
      const { collect, edit, check, store } = yield* setup({ [kind === "failed" ? 1 : 2]: kind });
      yield* edit(target, 20, kind === "failed" ? 1 : 2);
      yield* check();
      if (kind === "answer") {
        assert.isNotNull((yield* collect()).requiredCheck);
        const id = RuntimeRequestId.make("q");
        const nodeId = NodeId.make("question");
        yield* store.apply(
          nodeUpdatedEvent(
            "question",
            makeNode(threadId, nodeId, at(1), {
              runId: run(1),
              kind: "user_input_request",
              runtimeRequestId: id,
              status: "completed",
            }),
          ),
        );
        yield* store.apply({
          id: EventId.make("resolved"),
          type: "runtime-request.updated",
          threadId,
          runId: run(1),
          occurredAt: at(2),
          payload: {
            id,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            status: "resolved",
            createdAt: at(1),
            resolvedAt: at(2),
            responseCapability: { type: "message" },
            kind: "user_input",
            answers: { choice: "blue" },
          },
        });
      }
      assert.isNull((yield* collect()).requiredCheck);
      if (kind === "child" || kind === "answer")
        assert.isNotNull((yield* collect(request, 2, 3)).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect(
  "only accepts a positive exitless summary from strong native Claude on a relevant test",
  () =>
    Effect.gen(function* () {
      const { collect, edit, check } = yield* setup();
      yield* edit(target);
      const nativeItemRef = {
        driver: ProviderDriverKind.make("claudeAgent"),
        strength: "strong" as const,
        nativeId: "claude-bash",
      };
      const receipt = { output: "Tests 2 passed (2)", exitCode: undefined };
      yield* check(receipt);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check({ ...receipt, nativeItemRef, input: "pwd" }, 31);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check({ ...receipt, nativeItemRef, outputIndicatesFailure: true }, 32);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check({ ...receipt, nativeItemRef: { ...nativeItemRef, nativeId: "rerun" } }, 33);
      assert.include((yield* collect()).evidence, "Relevant test after change · passed");
    }).pipe(Effect.provide(layerStores)),
);

it.effect("does not mistake output from an independent check for a successful exit", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup({ 3: "verify" });
    yield* edit(target);
    for (const [i, input] of ["npm test", "make test"].entries()) {
      yield* check({ input, exitCode: undefined, output: "Starting tests" }, 31 + i);
      const result = yield* collect();
      assert.include(result.evidence, "Relevant test after change · unknown");
      assert.isNotNull(result.requiredCheck);
    }
  }).pipe(Effect.provide(layerStores)),
);

it.effect.each([{ input: "make test" }, { input: "just test" }])(
  "leaves an uncertain $input result to reviewers only with an independent receipt",
  (fields) =>
    Effect.gen(function* () {
      const { collect, edit, check } = yield* setup({ 3: "verify" });
      yield* edit(target);
      yield* check(fields, 21, 2);
      assert.isNotNull((yield* collect()).requiredCheck);
      for (const [i, input] of [
        "pwd",
        "npm run test:list",
        "make test && true",
        "node --test Other.test.ts",
      ].entries()) {
        yield* check({ input }, 30 + i);
        assert.isNotNull((yield* collect()).requiredCheck);
      }
      yield* check({ exitCode: undefined, output: "" }, 35);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check(fields, 36);
      const reviewed = yield* collect();
      assert.isNull(reviewed.requiredCheck);
      assert.include(reviewed.evidence, "Relevant test after change · unknown");
      yield* check({ exitCode: 1 }, 37);
      yield* check(fields, 38);
      assert.isNotNull((yield* collect()).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect("excludes a scheduled turn's child and a different workspace's checkpoint", () =>
  Effect.gen(function* () {
    const { collect, store, addRun, edit, check, checkpoint } = yield* setup({ 5: "continue" });
    yield* addRun(6, "child", 4);
    yield* edit(target, 60, 6);
    yield* check({}, 61, 6);
    assert.include((yield* collect(request, 1, 6)).evidence, "Net change · none");
    yield* store.apply(
      checkpointScopeCreatedEvent(
        "other",
        makeCheckpointScope(threadId, scope, at(2), { cwd: "/other" }),
      ),
    );
    yield* checkpoint([target]);
    yield* check();
    assert.isNotNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect(
  "does not let a later successful check clear an unproven revert or a changed assignment",
  () =>
    Effect.gen(function* () {
      const { edit, check, collect, checkpoint } = yield* setup();
      yield* edit("wrong.ts", 10, 1);
      yield* edit("wrong.ts", 11, 1);
      yield* edit(target);
      yield* checkpoint([target]);
      yield* check();
      assert.isNotNull((yield* collect()).requiredCheck);
      assert.isNull((yield* collect("Edit PlacementHistory.ts.")).requiredCheck);
      assert.isNotNull((yield* collect("Edit PlacementHistory.ts.", 1, 5)).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect.each(["interrupted", "compact"])("retains the original change after %s", (kind) =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup({ 1: "interrupted", 2: kind, 3: "continue" });
    yield* edit(target, 11, 1);
    yield* check();
    assert.isNull((yield* collect()).requiredCheck);
    if (kind === "interrupted") {
      yield* edit("other.ts", 21, 2);
      assert.isNotNull((yield* collect()).requiredCheck);
    }
  }).pipe(Effect.provide(layerStores)),
);

it.effect("requires a new check when a shell command follows a passing test in the edit turn", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* edit(target);
    yield* check({}, 21, 2);
    assert.isNull((yield* collect()).requiredCheck);
    yield* check({ input: "sed -i s/old/new/ PlacementHistory.ts" }, 22, 2);
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* check();
    assert.isNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect.each([
  {
    input: "vp test run",
    output: " Test Files  1 failed | 8 passed (9)\n      Tests  5 failed | 234 passed (239)",
  },
  {
    input: "jest",
    output: "Tests: 1 skipped, 5 passed, 6 total\nTest Suites: 1 failed, 1 passed, 2 total",
  },
  { input: "node --test", output: "# pass 1\n# fail 1" },
  { input: "pytest", file: "parser.py", output: "=== 1 failed, 1 passed in 0.03s ===" },
  {
    input: "cargo test",
    file: "parser.rs",
    output: "test result: FAILED. 1 passed; 1 failed; 0 ignored;",
  },
  { input: "go test ./...", file: "parser.go", output: "FAIL\tmodule/pkg\t0.04s" },
])(
  "rejects an explicit $input failure summary even with zero exit",
  ({ input, output, file = target }) =>
    Effect.gen(function* () {
      const { collect, edit, check } = yield* setup();
      yield* edit(file);
      yield* check({ input, output, exitCode: 0 });
      const result = yield* collect("Fix " + file + ".");
      assert.include(result.evidence, "Relevant test after change · failed");
      assert.isNotNull(result.requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect("keeps a failed parallel Bun process pending until the package script passes", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    const header = "bun test v1.3.10\n";
    const end = "Ran 1 test across 1 file. [5ms]\n";
    const pass = " 1 pass\n 0 fail\n" + end;
    const mixed =
      header +
      header +
      "bad.test.ts:\n(fail) wrong\n" +
      end +
      "Bailed out after 1 failure\n" +
      pass;
    const input = "npm test";
    yield* check({ input, output: mixed }, 10, 1);
    yield* edit(target);
    yield* check({ input, output: mixed }, 31);
    yield* check({ input: "bun test", output: mixed }, 32);
    const pending = yield* collect();
    assert.include(pending.evidence, "Relevant test after change · failed");
    assert.include(
      pending.evidence,
      "Earlier failing test commands · 0 of 1 passed again after the last change",
    );
    assert.isNotNull(pending.requiredCheck);
    yield* check({ input, output: header + pass }, 33);
    const fixed = yield* collect();
    assert.include(
      fixed.evidence,
      "Earlier failing test commands · 1 of 1 passed again after the last change",
    );
    assert.isNull(fixed.requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("clears a suite failure only after a nonoverlapping rerun of the same command", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    const input = "vp test run";
    const output = "Tests 1 passed (1)";
    yield* edit(target);
    yield* check({ input, output: "Tests \u001B[31m1 failed\u001B[0m (1)", completedAt: at(35) });
    yield* check({ input: input + " PlacementHistory.test.ts", output }, 31);
    assert.isNotNull((yield* collect()).requiredCheck);
    // A second failure can finish before the first. It must not move the
    // boundary back and let an overlapping retry clear both.
    yield* check({ input, exitCode: 1 }, 32);
    yield* check({ input, output, startedAt: at(34) }, 37);
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* check({ input, output, startedAt: null }, 38);
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* check({ input, output }, 39);
    assert.isNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("uses the exit status when successful tests log expected error messages", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* edit(target);
    for (const output of [
      "Error: bad row\n✓ reports 2 errors\n✓ handles ENOENT\nTests 2 passed (2)",
      "stderr | parser.test.ts > rejects bad input\nAssertionError: expected\n1 failed request\nTests 1 passed (1)",
      "FAIL expected fixture\n✓ handles 1 failed request\nTests 1 passed (1)",
      "stderr | child run\n1 failed\nTests 1 passed (1)",
      "stderr | parser.test.ts > parses a failure\nTests 1 failed (1)\n\nTests 1 passed (1)",
    ]) {
      yield* check({ output });
      assert.isNull((yield* collect()).requiredCheck, output);
    }
    yield* check({ input: "just test", exitCode: undefined }, 31);
    assert.isNull((yield* collect()).requiredCheck);
    yield* check({ output: "No tests found" }, 32);
    assert.isNotNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("keeps successful evidence after a long run of unrelated commands", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* edit(target);
    for (let i = 0; i < 257; i++) yield* check({ input: "pwd" }, 30 + i);
    yield* check({}, 300);
    assert.isNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect.each([
  "declined",
  "interrupted",
  "weak",
  "project test",
  "different session",
  "interrupted write",
])("never hides a post-test write behind a %s receipt", (kind) =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* edit(target);
    yield* check({}, 21, 2);
    yield* check(
      {
        input: "sed -i s/old/new/ PlacementHistory.ts",
        status: kind === "interrupted write" ? "interrupted" : "completed",
      },
      22,
      2,
    );
    if (kind !== "interrupted write")
      yield* check(
        {
          input: kind === "project test" ? "make test" : "git push",
          ...(kind === "declined" ? { toolNonExecutionKind: "declined" as const } : {}),
          ...(kind === "interrupted" ? { status: "interrupted" as const } : {}),
          ...(kind === "weak" ? { nativeItemRef: null } : {}),
          ...(kind === "different session"
            ? { providerThreadId: ProviderThreadId.make("different") }
            : {}),
        },
        23,
        2,
      );
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* check();
    assert.isNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect.each([
  {
    file: "src/parser.rs",
    input: "cargo test parser",
    empty: "running 0 tests\ntest result: ok. 0 passed; 0 failed; 7 filtered out",
    passed: "running 1 test\ntest result: ok. 1 passed; 0 failed;",
  },
  {
    file: "pkg/parser.go",
    input: "go test ./pkg",
    empty: "?   example.com/pkg [no test files]",
    passed: "ok   example.com/pkg 0.027s",
  },
])("requires a nonempty suite for $input", ({ file, input, empty, passed }) =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* edit(file);
    yield* check({ input, output: empty });
    assert.isNotNull((yield* collect("Fix " + file + ".")).requiredCheck);
    yield* check({ input, output: passed + "\n" + empty }, 31);
    assert.isNull((yield* collect("Fix " + file + ".")).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("retains failing examples across edits without treating other successes as reruns", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    const input = "vp test run PlacementHistory.test.ts";
    yield* check(
      { input, output: "private output\nTests 5 failed | 234 passed (239)", exitCode: 1 },
      10,
      1,
    );
    yield* edit(target);
    yield* check({ input: "node --test", output: "# pass 2\n# fail 0" });
    const partial = yield* collect();
    assert.include(
      partial.evidence,
      "Earlier failing test commands · 0 of 1 passed again after the last change",
    );
    assert.notInclude(partial.evidence.join(), "private");
    assert.notInclude(partial.evidence.join(), "PlacementHistory");
    // A substitute can be valid. Reviewers decide whether it covered the example.
    assert.isNull(partial.requiredCheck);
    yield* check({ input, output: "Tests 239 passed (239)" }, 31);
    const rerun = yield* collect();
    assert.include(
      rerun.evidence,
      "Earlier failing test commands · 1 of 1 passed again after the last change",
    );
    assert.notEqual(partial.fingerprint, rerun.fingerprint);
    yield* edit(target, 32, 3);
    assert.include(
      (yield* collect()).evidence,
      "Earlier failing test commands · 0 of 1 passed again after the last change",
    );
    assert.notInclude((yield* collect(request, 5, 5)).evidence.join(), "Earlier failing");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("does not turn foreign, weak or expected failure text into a prior defect", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    const failure = { output: "Tests 1 failed (1)", exitCode: 1 };
    yield* check({ ...failure, nativeItemRef: null }, 10, 1);
    yield* check({ ...failure, input: "vp test run unrelated.test.ts" }, 11, 1);
    yield* check({ output: "FAIL expected fixture\nTests 2 passed (2)" }, 12, 1);
    yield* edit(target);
    yield* check();
    assert.notInclude((yield* collect()).evidence.join(), "Earlier failing");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("reads a trimmed native result once, without synthesizing another failure", () =>
  Effect.gen(function* () {
    const { collect, edit, check } = yield* setup();
    yield* edit("parser.py");
    yield* check({
      input: "pytest -q",
      output: "1 failed in 0.03s\n.\n1 passed in 0.02s",
      nativeItemRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        strength: "strong",
        nativeId: "native-pytest",
      },
      exitCode: undefined,
    });
    const result = yield* collect("Fix parser.py.");
    assert.include(result.evidence, "Relevant test after change · passed");
    assert.isNull(result.requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);
