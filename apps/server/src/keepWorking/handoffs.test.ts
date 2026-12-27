import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  makeMessage,
  makePersistenceLayers,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { collectHandoffs } from "./handoffs.ts";

const threadId = ThreadId.make("assignment");
const run = (ordinal: number) => RunId.make(`run:${ordinal}`);
const at = (ordinal: number) => DateTime.makeUnsafe(ordinal * 1000);
const split = "Ultra · Keep working\nDelegate independent parts in parallel where supported.";
const integrate = "Ultra · Keep working\nIntegrate the collected worker results.";
const report = "Private report /workspace/secret.txt";
const { layerStores } = makePersistenceLayers();

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ProjectionStoreV2;
  const turn = Effect.fnUntraced(function* (
    ordinal: number,
    text: string,
    fields: Partial<OrchestrationV2ConversationMessage> = {},
    driver = "codex",
  ) {
    const now = at(ordinal);
    const id = run(ordinal);
    const providerThreadId = ProviderThreadId.make("session:" + ordinal);
    const message = makeMessage(
      threadId,
      MessageId.make(`keep-working:g:${run(ordinal - 1)}`),
      now,
      {
        runId: id,
        role: "user",
        createdBy: "agent",
        creationSource: "server",
        text,
        ...fields,
      },
    );
    yield* store.apply(
      providerThreadUpdatedEvent(
        "provider:" + id,
        makeProviderThread(threadId, providerThreadId, now, {
          driver: ProviderDriverKind.make(driver),
          firstRunOrdinal: ordinal,
          lastRunOrdinal: ordinal,
        }),
      ),
    );
    yield* store.apply(
      runEvent(
        "created:" + id,
        "run.created",
        makeRun(threadId, id, now, {
          ordinal,
          providerThreadId,
          userMessageId: message.id,
        }),
      ),
    );
    yield* store.apply(messageUpdatedEvent("message:" + id, message));
  });
  const direct = (ordinal: number) =>
    turn(ordinal, "Do the work", {
      id: MessageId.make("request:" + ordinal),
      createdBy: "user",
      creationSource: "web",
    });
  const task = (name: string, fields: Partial<OrchestrationV2Subagent> = {}) => {
    const payload: OrchestrationV2Subagent = {
      id: NodeId.make(name),
      threadId,
      runId: run(2),
      parentNodeId: NodeId.make("root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: TEST_PROVIDER_DRIVER,
      providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
      providerThreadId: null,
      childThreadId: ThreadId.make("child:" + name),
      nativeTaskRef: null,
      prompt: "private prompt",
      title: null,
      model: null,
      status: "completed",
      completionDelivery: { state: "acknowledged", observedByRunId: run(2) },
      result: report,
      startedAt: at(2),
      completedAt: at(2),
      updatedAt: at(2),
      ...fields,
    };
    return store.apply({
      id: EventId.make("task:" + name),
      type: "subagent.updated",
      threadId: payload.threadId,
      nodeId: payload.id,
      driver: payload.driver,
      providerInstanceId: payload.providerInstanceId,
      occurredAt: payload.updatedAt,
      payload,
    });
  };
  yield* direct(1);
  yield* turn(2, split);
  return {
    task,
    turn,
    direct,
    read: (last = 2, generation = "g") => collectHandoffs(sql, threadId, 1, last, generation),
  };
});

it.effect("requires two distinct collected workers, then a subsequent integration turn", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    assert.equal((yield* read()).status, "unavailable");
    yield* task("a");
    yield* task("a");
    yield* task("b", { childThreadId: ThreadId.make("child:a") });
    assert.equal((yield* read()).status, "partial");
    yield* task("b", { completionDelivery: { state: "claimed", observedByRunId: null } });
    assert.equal((yield* read()).status, "partial");
    yield* task("b", { result: "Child task completed without an assistant result." });
    assert.equal((yield* read()).status, "partial");
    yield* task("b");
    const ready = yield* read();
    assert.equal(ready.status, "ready");
    assert.notInclude(JSON.stringify(ready), "Private report");
    assert.notInclude(JSON.stringify(ready), "/workspace");
    yield* task("b", { result: "Changed report" });
    assert.notEqual((yield* read()).fingerprint, ready.fingerprint);
    yield* turn(3, integrate);
    assert.equal((yield* read(3)).status, "integrated");
    yield* turn(4, "Ultra · Keep working\nVerify both artifacts.");
    yield* task("b", {
      updatedAt: at(4),
      completionDelivery: { state: "acknowledged", observedByRunId: run(4) },
    });
    assert.equal((yield* read(3)).status, "partial");
    assert.equal((yield* read(4)).status, "ready");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("ignores stale generations, other assignments, and unrelated child tasks", () =>
  Effect.gen(function* () {
    const { task, turn, direct, read } = yield* setup;
    assert.equal((yield* read(2, "old")).status, "none");
    yield* task("previous", { runId: run(1) });
    yield* task("other", { threadId: ThreadId.make("other") });
    yield* task("native", { origin: "provider_native" });
    yield* turn(3, split, { creationSource: "mcp" });
    yield* task("external", { runId: run(3) });
    assert.equal((yield* read(3)).status, "unavailable");
    yield* direct(4);
    yield* turn(5, split, { id: MessageId.make("keep-working:stale:run:4") });
    assert.equal((yield* read(5)).status, "none");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("does not accept failed, interrupted, cancelled or disposed tasks", () =>
  Effect.gen(function* () {
    const { task, read } = yield* setup;
    yield* task("a");
    yield* task("b");
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      yield* task("c", { status });
      assert.equal((yield* read()).status, "failed");
    }
    yield* task("c", { completionDelivery: { state: "disposed", observedByRunId: null } });
    assert.equal((yield* read()).status, "failed");
  }).pipe(Effect.provide(layerStores)),
);

it.effect.each(["codex", "claudeAgent"])(
  "checks the actual result delivery on a %s completion wake",
  (driver) =>
    Effect.gen(function* () {
      const { task, turn, read } = yield* setup;
      yield* task("a");
      yield* task("b", { completionDelivery: { state: "delivered", observedByRunId: null } });
      assert.equal((yield* read()).status, "partial");
      yield* turn(
        3,
        `Delegated task b in child thread child:b [completed]:\n${report}`,
        {
          id: MessageId.make("wake"),
          delegatedCompletion: { parentRunId: run(2), generation: 1, taskIds: [NodeId.make("b")] },
        },
        driver,
      );
      assert.equal((yield* read(3)).status, driver === "codex" ? "partial" : "ready");
      yield* task("b", { completionDelivery: { state: "acknowledged", observedByRunId: run(3) } });
      assert.equal((yield* read(3)).status, "ready");
      yield* turn(4, integrate);
      assert.equal((yield* read(4)).status, "integrated");
    }).pipe(Effect.provide(layerStores)),
);

it.effect("requires a read for the reference-only task in a batched wake", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    const delivery = { state: "delivered", observedByRunId: null } as const;
    yield* task("a", { completionDelivery: delivery });
    yield* task("b", { completionDelivery: delivery, result: "b".repeat(16_001) });
    yield* turn(
      3,
      `Delegated task a in child thread child:a [completed]:\n${report}\n\n` +
        "Delegated task b in child thread child:b [completed]. Use task_status with taskId b to read the result.",
      {
        id: MessageId.make("wake"),
        delegatedCompletion: {
          parentRunId: run(2),
          generation: 1,
          taskIds: [NodeId.make("a"), NodeId.make("b")],
        },
      },
      "claudeAgent",
    );
    assert.equal((yield* read(3)).status, "partial");
    yield* task("b", {
      result: "b".repeat(16_001),
      completionDelivery: { state: "acknowledged", observedByRunId: run(3) },
    });
    assert.equal((yield* read(3)).status, "ready");
    yield* turn(4, split);
    assert.equal((yield* read(4)).status, "unavailable");
  }).pipe(Effect.provide(layerStores)),
);
