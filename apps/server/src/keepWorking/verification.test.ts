import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2TurnItem,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  TEST_PROVIDER_DRIVER,
  makeMessage,
  makePersistenceLayers,
  makeRun,
  messageUpdatedEvent,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { collectVerification } from "./verification.ts";

const threadId = ThreadId.make("assignment");
const target = "PlacementHistory.ts";
const request = "Fix the sleep gap. Change only PlacementHistory.ts. Preserve regular sampling.";
const { layerStores } = makePersistenceLayers();
const at = (ordinal: number) => DateTime.makeUnsafe(ordinal * 1000);
const run = (ordinal: number) => RunId.make("run:" + ordinal);
const checkpointId = CheckpointId.make("checkpoint:edit");
type Command = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

const setup = Effect.gen(function* () {
  const store = yield* ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  for (const ordinal of [1, 2, 3, 4, 5]) {
    const id = run(ordinal);
    const direct = ordinal === 1 || ordinal === 5;
    const message = makeMessage(
      threadId,
      MessageId.make(direct ? "user:" + ordinal : "keep-working:g:" + run(ordinal - 1)),
      at(ordinal),
      {
        role: "user",
        runId: id,
        createdBy: direct ? "user" : "agent",
        creationSource: direct ? "web" : "server",
        text: direct ? request : "Ultra · Keep working",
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
          checkpointId: ordinal === 2 ? checkpointId : null,
        }),
      ),
    );
    yield* store.apply(messageUpdatedEvent("message:" + id, message));
  }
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
  const checkpoint = (paths: string[], status: "ready" | "missing" = "ready") =>
    store.apply({
      id: EventId.make("event:checkpoint"),
      type: "checkpoint.captured",
      threadId,
      occurredAt: at(25),
      payload: {
        id: checkpointId,
        threadId,
        scopeId: CheckpointScopeId.make("scope:root"),
        runId: run(2),
        nodeId: NodeId.make("node:2"),
        parentCheckpointId: null,
        ordinalWithinScope: 2,
        appRunOrdinal: 2,
        ref: CheckpointRef.make("refs/t3/root/2"),
        status,
        files: paths.map((path) => ({ path, kind: "modified", additions: 1, deletions: 0 })),
        capturedAt: at(25),
      },
    });
  return {
    edit,
    check,
    checkpoint,
    collect: (instruction = request, first = 1, last = 3) =>
      collectVerification(sql, threadId, first, last, instruction),
  };
});

it.effect(
  "keeps three edit states distinct across automatic turns and rechecks late failures",
  () =>
    Effect.gen(function* () {
      const { collect, edit, check, checkpoint } = yield* setup;
      yield* checkpoint([]);
      const absent = yield* collect();
      yield* edit("PlacementHistory.alt.ts");
      const wrong = yield* collect();
      yield* edit(target);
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
      yield* check({ output: "x".repeat(70_000) + "\nProcess exited with code 1" });
      const failed = yield* collect();
      assert.notEqual(failed.fingerprint, passed.fingerprint);
      assert.isNotNull(failed.requiredCheck);
      yield* check({ input: "npm test" }, 31);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check({}, 32);
      assert.isNull((yield* collect()).requiredCheck);
      yield* check({ exitCode: undefined }, 33);
      assert.isNotNull((yield* collect()).requiredCheck);
      yield* check({}, 34);
      yield* edit(target, 35, 3);
      assert.isNotNull((yield* collect()).requiredCheck);
    }).pipe(Effect.provide(layerStores)),
);

it.effect(
  "requires a real post-edit receipt on the assignment and reports absent exit codes as unknown",
  () =>
    Effect.gen(function* () {
      const { collect, edit, check } = yield* setup;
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
        { toolNonExecutionKind: "declined" },
        { startedAt: at(19) },
        { status: "failed" as const },
        { exitCode: 1 },
        { outputIndicatesFailure: true },
        { output: "Tests 1 failed" },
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
    const { collect, edit, check } = yield* setup;
    yield* check({}, 22, 2);
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* edit("elsewhere/PlacementHistory.ts");
    assert.isNotNull((yield* collect()).requiredCheck);
    yield* edit("./PlacementHistory.ts");
    assert.isNull((yield* collect()).requiredCheck);
    yield* edit("another.ts", 21);
    assert.isNotNull((yield* collect()).requiredCheck);
  }).pipe(Effect.provide(layerStores)),
);

it.effect("uses actual host changes, respects exact scope and ignores stale checkpoints", () =>
  Effect.gen(function* () {
    const { collect, edit, check, checkpoint } = yield* setup;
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
    const { collect } = yield* setup;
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
    const { collect, check, checkpoint } = yield* setup;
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
