import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { SecretStorePersistError } from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  alreadyHandled,
  dismissal,
  isAgentFollowUp,
  makeThreadAlerts,
  settledItself,
  type Dismissal,
} from "./UltraThreadAlerts.ts";

const threadId = ThreadId.make("thread");
const result = { threadId, at: 1_000, attention: false };
const ask = { ...result, attention: true };
const event = (by: Dismissal["by"], at: number, extra: Partial<Dismissal> = {}): Dismissal => ({
  threadId,
  by,
  at,
  ...extra,
});
const store = Effect.map(Ref.make(Option.none<Uint8Array>()), (data) => ({
  get: () => Ref.get(data),
  set: (_: string, bytes: Uint8Array) => Ref.set(data, Option.some(bytes)),
}));

describe("Ultra thread alerts", () => {
  it.effect("clears a result once however it was read, including after a restart", () =>
    Effect.gen(function* () {
      const saved = yield* store;
      const alerts = yield* makeThreadAlerts(saved);
      assert.isFalse(yield* alerts.dismiss(event("seen", 2_000)));
      yield* alerts.shown(result, "run");
      assert.isFalse(yield* alerts.dismiss(event("seen", 999)));
      const restarted = yield* makeThreadAlerts(saved);
      assert.isTrue(yield* restarted.dismiss(event("seen", 2_000)));
      assert.isFalse(yield* restarted.dismiss(event("seen", 3_000)));
    }),
  );

  it.effect("keeps a request for the user until they act on it", () =>
    Effect.gen(function* () {
      const alerts = yield* makeThreadAlerts(yield* store);
      yield* alerts.shown(ask, "run");
      assert.isFalse(yield* alerts.dismiss(event("seen", 2_000)));
      assert.isTrue(yield* alerts.dismiss(event("handled", 2_000)));
      yield* alerts.shown({ ...ask, requestId: "current" }, "run");
      assert.isFalse(yield* alerts.dismiss(event("answered", 2_000, { requestId: "older" })));
      assert.isTrue(yield* alerts.dismiss(event("answered", 2_000, { requestId: "current" })));
    }),
  );

  it.effect("tells a thread that settled itself from one the user settled at the same moment", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const settle = Effect.fnUntraced(function* (id: string, commandId: string) {
        yield* sql`INSERT INTO orchestration_v2_events(event_id,command_id,thread_id,event_type,occurred_at,payload_json)
          VALUES(${`${id}:${commandId}`},${commandId},${id},'thread.settled','2026','{}')`;
        return yield* settledItself(sql, ThreadId.make(id));
      });
      assert.isTrue(yield* settle("agent", "server:settle-after-run:run:1"));
      assert.isTrue(yield* settle("timer", "server:auto-settle:timer:1"));
      assert.isFalse(yield* settle("user", "client-command"));
      assert.isFalse(yield* settle("agent", "client-command"));
      const alerts = yield* makeThreadAlerts(yield* store);
      yield* alerts.shown(ask, "run");
      assert.isTrue(yield* alerts.dismiss(event("settled", ask.at)));
    }).pipe(
      Effect.provide(SqlitePersistence.layerMemory),
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    ),
  );

  it.effect("keeps a Bot's own message until it is read, even when its run finishes", () =>
    Effect.gen(function* () {
      const alerts = yield* makeThreadAlerts(yield* store);
      yield* alerts.shown({ ...ask, pinned: "run" }, "run");
      assert.isFalse(yield* alerts.shown({ ...result, at: 2_000 }, "run"));
      assert.isTrue(alerts.covered(threadId, "run"));
      assert.isTrue(yield* alerts.shown({ ...result, at: 2_500, pinned: "run" }, "run"));
      assert.isTrue(yield* alerts.shown({ ...ask, at: 3_000 }, "run"));
      assert.isFalse(alerts.covered(threadId, "later run"));
      yield* alerts.dismiss(event("handled", 4_000));
      assert.isFalse(alerts.covered(threadId, "run"));
      assert.isTrue(yield* alerts.shown({ ...result, at: 5_000 }, "run"));
    }),
  );

  it.effect("still clears the phone when the store cannot be written", () =>
    Effect.gen(function* () {
      const alerts = yield* makeThreadAlerts({
        get: () => Effect.succeed(Option.none<Uint8Array>()),
        set: () =>
          Effect.fail(
            new SecretStorePersistError({ resource: "ultra-thread-alerts", cause: "disk full" }),
          ),
      });
      assert.isTrue(yield* alerts.shown(result, "run"));
      assert.isTrue(yield* alerts.dismiss(event("seen", 2_000)));
    }),
  );

  it("maps only the user's own actions to a dismissal", () => {
    const base = { id: EventId.make("event"), threadId, occurredAt: DateTime.makeUnsafe(5_000) };
    const by = (input: object) =>
      dismissal({ ...base, ...input } as unknown as OrchestrationV2DomainEvent);
    const visit = { type: "thread.visit-recorded", payload: { lastVisitedAt: null } };
    assert.equal(by(visit)?.by, "seen");
    const opens = { openedAt: 5_000, score: 1, picks: [] };
    assert.equal(by({ ...visit, payload: { ...visit.payload, opens } })?.by, "handled");
    assert.equal(by({ type: "thread.settled", payload: {} })?.by, "settled");
    assert.equal(by({ type: "thread.archived", payload: {} })?.by, "handled");
    const message = {
      id: MessageId.make("message"),
      role: "user",
      createdBy: "user",
      createdAt: DateTime.makeUnsafe(1_000),
    };
    assert.deepEqual(by({ type: "message.updated", payload: message }), {
      threadId,
      at: 1_000,
      by: "handled",
    });
    assert.isNull(by({ type: "message.updated", payload: { ...message, createdBy: "agent" } }));
    assert.isNull(by({ type: "message.updated", payload: { ...message, role: "assistant" } }));
    const request = { id: RuntimeRequestId.make("request"), status: "resolved" };
    assert.equal(by({ type: "runtime-request.updated", payload: request })?.requestId, "request");
    assert.isNull(
      by({ type: "runtime-request.updated", payload: { ...request, status: "pending" } }),
    );
    assert.isNull(by({ type: "thread.marked-unread", payload: {} }));
  });

  it.effect("does not let a late older alert replace the newest one", () =>
    Effect.gen(function* () {
      const alerts = yield* makeThreadAlerts(yield* store);
      yield* alerts.shown({ ...ask, at: 5_000 }, "run");
      yield* alerts.shown(result, "run");
      assert.isFalse(yield* alerts.dismiss(event("handled", 2_000)));
    }),
  );

  it("treats a focused window as reading results but not requests", () => {
    const seen = { lastVisitedAt: DateTime.makeUnsafe(1_050) };
    assert.isTrue(alreadyHandled(seen, 1_000, false));
    assert.isFalse(alreadyHandled(seen, 1_000, true));
    assert.isFalse(alreadyHandled(seen, 2_000, false));
    const opened = { ...seen, opens: { openedAt: 1_050, score: 1, picks: [] } };
    assert.isTrue(alreadyHandled(opened, 1_000, true));
  });

  it.effect("skips only follow-ups another agent sent into an existing thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const add = Effect.fnUntraced(function* (
        id: string,
        ordinal: number,
        sender: object,
        steered = false,
      ) {
        const messages: ReadonlyArray<readonly [string, object]> = [
          [id, sender],
          ...(steered ? [[id + "-steer", { createdBy: "user" }] as const] : []),
        ];
        for (const [messageId, body] of messages)
          yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
            VALUES(${messageId},${id},${id},'user',0,'2026','2026',${JSON.stringify(body)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES(${id},${id},${ordinal},'codex','completed','2026',${JSON.stringify({ userMessageId: id })})`;
        return yield* isAgentFollowUp(sql, RunId.make(id));
      });
      const agent = { createdBy: "agent", creationSource: "mcp", senderThreadId: "lead" };
      assert.isTrue(yield* add("follow-up", 2, agent));
      assert.isFalse(yield* add("launch", 1, agent));
      assert.isFalse(yield* add("user", 2, { createdBy: "user", creationSource: "web" }));
      assert.isFalse(yield* add("wake", 2, { ...agent, creationSource: "server" }));
      assert.isFalse(yield* add("scheduled", 2, { createdBy: "agent", creationSource: "mcp" }));
      assert.isFalse(yield* add("own", 2, { ...agent, senderThreadId: "own" }));
      assert.isFalse(yield* add("joined", 2, agent, true));
    }).pipe(
      Effect.provide(SqlitePersistence.layerMemory),
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    ),
  );
});
