import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  makeMessage,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { collectHandoffs } from "./handoffs.ts";

const threadId = ThreadId.make("assignment");
const run = (ordinal: number) => RunId.make(`run:${ordinal}`);
const at = (ordinal: number) => DateTime.makeUnsafe(ordinal * 1000);
const split = "Ultra · Keep working\nDelegate independent parts in parallel where supported.";
const integrate = "Ultra · Keep working\nIntegrate the collected worker results.";
const recover = "Ultra · Keep working\nRecover the missing worker results sequentially.";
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
    status: "completed" | "failed" = "completed",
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
          status,
          completedAt: at(ordinal + 0.75),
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
    read: (last = 2, first = 1) => collectHandoffs(sql, threadId, first, last),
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

it.effect("keeps a split through generation changes and nudges within the assignment", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    yield* turn(2, split, { id: MessageId.make("keep-working:prior:run:1") });
    yield* task("a");
    yield* task("b");
    assert.equal((yield* read()).status, "ready");
    yield* turn(3, "Continue.", {
      id: MessageId.make("request:3"),
      createdBy: "user",
      creationSource: "web",
    });
    yield* turn(4, integrate);
    assert.equal((yield* read(4)).status, "integrated");
    assert.equal((yield* read(4, 3)).status, "none");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("ignores unrelated tasks and rejects splits without a valid in-window source", () =>
  Effect.gen(function* () {
    const { task, turn, direct, read } = yield* setup;
    yield* task("previous", { runId: run(1) });
    yield* task("other", { threadId: ThreadId.make("other") });
    yield* turn(3, split, { creationSource: "mcp" });
    yield* task("external", { runId: run(3) });
    assert.equal((yield* read(3)).status, "unavailable");
    yield* direct(4);
    yield* turn(5, split, { id: MessageId.make("keep-working:stale:run:2") });
    yield* turn(6, split, { id: MessageId.make("keep-working::run:4") });
    yield* turn(7, split, { id: MessageId.make("keep-working:fake:extra:run:4") });
    assert.equal((yield* read(7, 4)).status, "none");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("keeps workers launched by a failed split, but requires completed integration", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    yield* turn(2, split, {}, "codex", "failed");
    yield* turn(3, "Ultra · Keep working\nRecover from the transient failure.");
    const completionDelivery = { state: "acknowledged", observedByRunId: run(3) } as const;
    yield* task("a", { completionDelivery });
    yield* task("b", { completionDelivery });
    assert.equal((yield* read(3)).status, "ready");
    yield* turn(4, integrate, {}, "codex", "failed");
    assert.equal((yield* read(4)).status, "ready");
    yield* turn(5, integrate);
    assert.equal((yield* read(5)).status, "integrated");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("preserves the original inline receipt on reread but invalidates a changed result", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    yield* task("a");
    yield* task("b", { completionDelivery: { state: "delivered", observedByRunId: null } });
    yield* turn(
      3,
      `Delegated task b in child thread child:b [completed]:\n${report}`,
      {
        id: MessageId.make("wake"),
        delegatedCompletion: { parentRunId: run(2), generation: 1, taskIds: [NodeId.make("b")] },
      },
      "claudeAgent",
    );
    yield* turn(4, integrate);
    assert.equal((yield* read(4)).status, "integrated");
    const reread = {
      completionDelivery: { state: "acknowledged", observedByRunId: run(4) },
      updatedAt: at(4.5),
    } as const;
    yield* task("b", reread);
    assert.equal((yield* read(4)).status, "integrated");
    yield* task("b", { ...reread, result: "Private report" });
    assert.equal((yield* read(4)).status, "ready");
    yield* task("b", { ...reread, completedAt: at(4.25) });
    assert.equal((yield* read(4)).status, "ready");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("only a completed dedicated recovery clears settled failures and missing receipts", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    yield* task("a");
    yield* turn(3, integrate);
    assert.equal((yield* read(3)).status, "partial");
    yield* turn(4, recover);
    assert.equal((yield* read(4)).status, "recovered");
    yield* task("a", {
      completionDelivery: { state: "acknowledged", observedByRunId: run(4) },
      updatedAt: at(4.5),
    });
    assert.equal((yield* read(4)).status, "recovered");
    yield* task("a", {
      result: "Late revision",
      completionDelivery: { state: "acknowledged", observedByRunId: run(4) },
      updatedAt: at(4.9),
    });
    assert.equal((yield* read(4)).status, "partial");
    yield* task("b", { status: "failed", completedAt: at(5), updatedAt: at(5) });
    yield* turn(5, recover, {}, "codex", "failed");
    assert.equal((yield* read(5)).status, "failed");
    yield* task("replacement", {
      runId: run(6),
      completionDelivery: { state: "acknowledged", observedByRunId: run(6) },
      completedAt: at(6),
      updatedAt: at(6),
    });
    yield* turn(6, "Ultra · Keep working\nInspect the failure.");
    yield* turn(7, integrate);
    assert.equal((yield* read(7)).status, "failed");
    yield* turn(8, recover);
    const recovered = yield* read(8);
    assert.equal(recovered.status, "recovered");
    assert.include(recovered.evidence[0]!, "2 distinct worker results");
    yield* turn(9, "Ultra · Keep working\nVerify the combined result.");
    yield* task("b", {
      completionDelivery: { state: "acknowledged", observedByRunId: run(9) },
      completedAt: at(8.5),
      updatedAt: at(9),
    });
    assert.equal((yield* read(9)).status, "ready");
  }).pipe(Effect.provide(layerStores)),
);

it.effect("accounts for native work without assuming delivery or recovering while busy", () =>
  Effect.gen(function* () {
    const { task, turn, read } = yield* setup;
    const native = { origin: "provider_native", completionDelivery: undefined } as const;
    yield* task("native", native);
    const partial = yield* read();
    assert.equal(partial.status, "partial");
    assert.include(partial.evidence[0]!, "0 distinct worker results");
    yield* task("native", { ...native, status: "failed" });
    assert.equal((yield* read()).status, "failed");
    yield* turn(3, recover);
    assert.equal((yield* read(3)).status, "recovered");
    for (const status of ["pending", "running", "waiting"] as const) {
      yield* task("native", { ...native, status, completedAt: null });
      assert.equal((yield* read(3)).status, "partial");
    }
    yield* task("native", { ...native, completedAt: at(3.5), updatedAt: at(3.5) });
    assert.equal((yield* read(3)).status, "partial");
    yield* turn(4, recover);
    assert.equal((yield* read(4)).status, "recovered");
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
