import * as SqlClient from "effect/sql/SqlClient";
import { readQuestionContext } from "./UltraQuestions.ts";
import { makeWatches, resolveOutcome } from "./VerifiedOutcome.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  PlanId,
  ProjectId,
  TurnItemId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Base64 from "effect/encoding/Base64";
import { jpegPreview, thumbnail } from "./UltraPushThumbnail.ts";
import { DateTime, Result, Effect, Fiber, FileSystem, Layer, Option, Ref } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as Auth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { layerUltraPushRoutes } from "../http.ts";
import {
  contextualQuestion,
  previewText,
  requestPreview,
  candidate,
  clearPayload,
  deliverNotice,
  isPaired,
  loadConfig,
  makeRegistry,
  makeReleaseNotifier,
  pollChannel,
  payload,
  type PushBody,
  resetPayload,
  resolveAutomaticNotice,
  resolveBotAlert,
  shouldNotifyBot,
  UltraPush,
} from "./UltraPush.ts";
import { remindWaiting, waitsForUser } from "./UltraWaitingReminders.ts";

const sessionId = AuthSessionId.make("phone");
const secondId = AuthSessionId.make("tablet");
const first = {
  platform: "ios",
  token: "a".repeat(64),
  preferences: { approval: true, question: true, completion: false, failure: true },
} as const;
const second = { ...first, platform: "android", token: "b".repeat(120) } as const;
const notice = {
  kind: "approval",
  threadId: ThreadId.make("thread"),
  environmentId: EnvironmentId.make("env"),
  sourceId: "request",
} as const;
const context = { projectId: ProjectId.make("project"), title: "Project thread" };
const current = Effect.succeed(context);
const noPreview = () => Effect.succeed({});
const fixture = Effect.gen(function* () {
  const data = yield* Ref.make(Option.none<Uint8Array>());
  const sent: Array<PushBody> = [];
  const revoked = new Set<AuthSessionId>();
  const statuses: number[] = [];
  const create = makeRegistry(
    { get: () => Ref.get(data), set: (_, bytes) => Ref.set(data, Option.some(bytes)) },
    (id) => Effect.sync(() => !revoked.has(id)),
    (body) =>
      Effect.sync(() => {
        sent.push(body);
        return statuses.shift() ?? 204;
      }),
  );
  return { create, sent, revoked, statuses };
});

describe("Ultra push", () => {
  it.effect(
    "looks up human choices, open questions and actual waits across active project threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const question = {
          id: "q",
          header: "Rain alerts",
          question: "When should the storm alert reset?",
          options: [
            { label: "30 minutes", description: "Short", value: "short" },
            { label: "60 minutes", description: "Long", value: "long" },
          ],
        };
        for (const id of [
          "here",
          "prior",
          "other",
          "agent",
          "message",
          "foreign",
          "archived",
          "custom",
          "waiter",
        ]) {
          const status = id === "here" || id === "other" ? "pending" : "resolved";
          yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,archived_at,payload_json)
      VALUES(${id},${id === "foreign" ? "another" : "project"},${id},'codex','full-access','default','2026','2026',${id === "archived" ? "2026" : null},'{}')`;
          if (id === "waiter") continue;
          yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id,thread_id,node_id,kind,status,created_at,payload_json)
      VALUES(${id},${id},${id},'user_input',${status},'2026',${JSON.stringify({ responseCapability: { type: id === "message" ? "message" : "live" }, answers: { q: id === "custom" ? "freeform" : "short" } })})`;
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,node_id,ordinal,type,status,updated_at,payload_json)
      VALUES(${id},${id},${id},1,'user_input_request','completed','2026',${JSON.stringify({ requestId: id, questions: [question] })})`;
          if (status === "resolved")
            yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES(${"async-answer:" + id},${id},'user',0,'2026','2026',${JSON.stringify({ createdBy: id === "agent" ? "agent" : "user", attachments: [] })})`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES('run','waiter',1,'codex','running','2026','{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES('wait','waiter','run',1,'dynamic_tool','running','2026','{"toolName":"t3_thread_wait","input":{"threadId":"here"}}')`;
        const lookup = {
          threadId: ThreadId.make("here"),
          requestId: RuntimeRequestId.make("here"),
        };
        const context = yield* readQuestionContext(lookup);
        assert.isNotNull(context);
        if (!context) return;
        assert.deepEqual(
          context.decisions.map((item) => [item.title, item.answer, item.exact]),
          [["prior", "30 minutes", true]],
        );
        assert.deepEqual(
          context.pending.map((item) => item.title),
          ["other"],
        );
        assert.deepEqual(
          context.waiting.map((item) => item.title),
          ["waiter"],
        );
        assert.include(
          contextualQuestion(question.question, context),
          "Previously chose: 30 minutes",
        );
        const prior = context.decisions[0]!;
        for (const decisions of [
          [{ ...prior, exact: false }],
          [prior, { ...prior, answer: "60 minutes" }],
          [{ ...prior, answer: "secret" }],
        ]) {
          assert.notInclude(
            contextualQuestion(question.question, { ...context, decisions }),
            "Previously chose:",
          );
        }
        yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='resolved' WHERE runtime_request_id='here'`;
        assert.isNull(yield* readQuestionContext(lookup));
      }).pipe(
        Effect.provide(SqlitePersistence.layerMemory),
        Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      ),
  );

  it("derives prompts, progress and terminal states from active domain events", () => {
    const { threadId, environmentId } = notice;
    const now = DateTime.makeUnsafe(0);
    const base = { threadId, id: EventId.make("event"), occurredAt: now };
    const instanceId = ProviderInstanceId.make("codex");
    const run = {
      id: RunId.make("run"),
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      providerThreadId: null,
      userMessageId: MessageId.make("message"),
      rootNodeId: null,
      activeAttemptId: null,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    const request = {
      id: RuntimeRequestId.make("request"),
      nodeId: NodeId.make("node"),
      providerTurnId: null,
      nativeRequestRef: null,
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    } as const;
    for (const status of ["failed", "completed", "interrupted", "running"] as const) {
      const event = { ...base, type: "run.updated", payload: { ...run, status } } as const;
      assert.equal(
        candidate(event, environmentId)?.kind,
        status === "completed" || status === "failed"
          ? status
          : status === "running"
            ? "progress"
            : undefined,
      );
      assert.isNull(candidate({ ...event, cleanup: true }, environmentId));
    }
    const item = {
      id: TurnItemId.make("item"),
      threadId,
      runId: run.id,
      nodeId: request.nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    assert.deepEqual(
      candidate(
        {
          ...base,
          type: "turn-item.updated",
          payload: {
            ...item,
            type: "todo_list",
            planId: PlanId.make("plan"),
            steps: [
              { id: "1", text: "Build", status: "completed" },
              { id: "2", text: "Test", status: "running" },
            ],
          },
        },
        environmentId,
      ),
      {
        threadId,
        environmentId,
        kind: "progress",
        sourceId: run.id,
        stage: "steps",
        progressCurrent: "1",
        progressTotal: "2",
        step: "Test",
        at: 0,
      },
    );
    const question = { id: "sound", header: "Alerts", question: "Play a sound?", options: [] };
    const card = {
      ...item,
      type: "user_input_request",
      requestId: request.id,
      questions: [question],
    } as const;
    assert.deepEqual(requestPreview(card), { detail: question.question, replyable: true });
    assert.deepEqual(requestPreview({ ...card, questions: [question, question] }), {});
    for (const restriction of [{ allowCustomAnswer: false }, { multiSelect: true }]) {
      assert.deepEqual(requestPreview({ ...card, questions: [{ ...question, ...restriction }] }), {
        detail: question.question,
        replyable: false,
      });
    }
    for (const kind of ["command", "user_input", "auth_refresh"] as const) {
      const event = {
        ...base,
        type: "runtime-request.updated",
        payload: { ...request, kind },
      } as const;
      assert.equal(
        candidate(event, environmentId)?.kind,
        kind === "command" ? "approval" : kind === "user_input" ? "question" : undefined,
      );
      assert.isNull(
        candidate({ ...event, payload: { ...event.payload, status: "resolved" } }, environmentId),
      );
    }
  });
  it.effect("falls back to plain alerts only for automatic Bot notifications", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { threadId } = notice;
      const running = Effect.succeed({
        ...context,
        activeRunId: RunId.make("run"),
        archivedAt: null,
        deletedAt: null,
      });
      assert.include(yield* resolveBotAlert(sql, threadId, Effect.fail("offline")), {
        delivered: false,
        errorCode: "thread_lookup_error",
      });
      yield* sql`INSERT INTO ultra_bots(id, definition) VALUES ('bot', '{"notifications":"off"}')`;
      yield* sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
        VALUES ('msg', 'bot', ${threadId}, 'run', '', '2026-12-20', 'new_thread')`;
      assert.include(yield* resolveBotAlert(sql, threadId, running), {
        delivered: false,
        errorCode: "bot_notifications_off",
      });
      assert.isNull(yield* resolveAutomaticNotice(sql, notice));
      yield* sql`UPDATE ultra_bots SET definition='{"notifications":42}'`;
      assert.deepEqual(yield* resolveAutomaticNotice(sql, notice), notice);
      assert.include(yield* resolveBotAlert(sql, threadId, running), {
        delivered: false,
        errorCode: "bot_lookup_error",
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("reports a missing or replaced device during an explicit Bot alert", () =>
    Effect.gen(function* () {
      const { create, sent } = yield* fixture;
      const registry = yield* create;
      for (const change of [registry.unregister(sessionId), registry.register(sessionId, second)]) {
        yield* registry.register(sessionId, first);
        const result = yield* registry.deliverBot(
          { ...notice, kind: "failed" },
          change.pipe(Effect.as(context)),
          noPreview,
        );
        assert.include(result, { delivered: false, errorCode: "device_changed" });
      }
      assert.deepEqual(sent, []);
      assert.deepEqual(
        yield* registry.deliverBot({ ...notice, kind: "failed" }, current, noPreview),
        { delivered: true },
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("reports why no phone accepted an explicit Bot alert", () =>
    Effect.gen(function* () {
      const { create, statuses, revoked } = yield* fixture;
      const registry = yield* create;
      const alert = (kind: "completed" | "failed") =>
        registry.deliverBot({ ...notice, kind }, current, noPreview);
      assert.deepEqual(yield* alert("completed"), {
        delivered: false,
        errorCode: "no_device",
        reason: "No paired push device. Enable push notifications in the mobile app on this host.",
      });
      yield* registry.register(sessionId, first);
      assert.include(yield* alert("completed"), {
        delivered: false,
        errorCode: "notifications_off",
      });
      statuses.push(403, 400, 204);
      assert.include(yield* alert("failed"), { delivered: false, errorCode: "relay_denied" });
      assert.include(yield* alert("failed"), { delivered: false, errorCode: "relay_error" });
      assert.deepEqual(yield* alert("failed"), { delivered: true });
      revoked.add(sessionId);
      assert.include(yield* alert("failed"), { delivered: false, errorCode: "device_expired" });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("retries transient responses with identical IDs and retires a rotated token", () =>
    Effect.gen(function* () {
      const { create, sent, statuses } = yield* fixture;
      const registry = yield* create;
      yield* registry.register(sessionId, first);
      statuses.push(429, 503, 204);
      const task = yield* Effect.forkChild(registry.deliver(notice, current, noPreview));
      yield* TestClock.adjust("6 seconds");
      yield* Fiber.join(task);
      const expected = yield* payload(notice, first);
      assert.deepEqual(sent, [expected, expected, expected]);
      yield* registry.register(sessionId, second);
      yield* registry.register(secondId, second);
      yield* registry.unregister(sessionId);
      yield* registry.deliver(notice, current, noPreview);
      assert.deepEqual(sent.slice(3), [yield* payload(notice, second)]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("sends rich metadata only to capable clients and rechecks privacy on retries", () =>
    Effect.gen(function* () {
      const { create, sent, statuses } = yield* fixture;
      const registry = yield* create;
      const rich = {
        ...first,
        rich: true,
        preferences: { ...first.preferences, previews: true, progress: true },
      } as const;
      const privatePhone = { ...rich, preferences: { ...rich.preferences, previews: false } };
      const preview = { project: "Ultra", detail: "Choose a color", replyable: true };
      const question = { ...notice, kind: "question", resumable: true } as const;
      yield* registry.register(sessionId, rich);
      statuses.push(503);
      const task = yield* Effect.forkChild(
        registry.deliver(question, current, () => Effect.succeed(preview)),
      );
      yield* TestClock.adjust("100 millis");
      yield* registry.register(sessionId, privatePhone);
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(task);
      assert.deepEqual(sent, [
        yield* payload(question, rich, context, preview),
        yield* payload(question, privatePhone, context, preview),
      ]);
      assert.deepInclude(sent[0], {
        rich: "1",
        requestId: "request",
        replyable: "1",
        project: "Ultra",
        detail: "Choose a color",
      });
      assert.deepInclude(sent[1], { rich: "1", requestId: "request", replyable: "1" });
      assert.notProperty(sent[1], "project");
      assert.notProperty(sent[1], "detail");
      assert.equal(sent[0]?.eventId, sent[1]?.eventId);
      assert.equal(previewText("Authorization: Bearer sample", 180), undefined);
      assert.equal(previewText("Yarn token=abc", 180), undefined);
      assert.equal(previewText("Status\nready", 180), "Status ready");
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("titles thread alerts by thread and falls back when the relay predates them", () =>
    Effect.gen(function* () {
      const { create, sent, statuses } = yield* fixture;
      const registry = yield* create;
      const older = {
        ...second,
        rich: true,
        preferences: { ...second.preferences, completion: true, previews: true },
      } as const;
      const phone = { ...older, threadAlerts: true } as const;
      const done = {
        ...notice,
        kind: "completed",
        at: 1_798_141_774_843,
        attention: true,
        summary: "Want me to merge it?",
      } as const;
      yield* registry.register(sessionId, phone);
      statuses.push(400, 204);
      yield* registry.deliver(done, current, noPreview);
      assert.deepEqual(sent, [
        yield* payload(done, phone, context),
        yield* payload(done, older, context),
      ]);
      assert.deepInclude(sent[0], {
        at: "1798141774843",
        attention: "1",
        threadTitle: "Project thread",
        detail: "Want me to merge it?",
      });
      assert.deepInclude(sent[1], { detail: "Project thread" });
      for (const key of ["at", "attention", "threadTitle"]) assert.notProperty(sent[1], key);
      const hidden = yield* payload(
        done,
        { ...phone, preferences: { ...phone.preferences, previews: false } },
        context,
      );
      assert.deepInclude(hidden, { at: "1798141774843", attention: "1" });
      assert.notProperty(hidden, "threadTitle");
      assert.notProperty(hidden, "detail");
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("decides from the reply and the thread whether a finished turn alerts, and how", () =>
    Effect.gen(function* () {
      const at = 10_000;
      const phone = {
        ...second,
        rich: true,
        threadAlerts: true,
        preferences: { ...second.preferences, completion: true, progress: true },
      } as const;
      const done = { ...notice, kind: "completed", sourceId: "run", at } as const;
      const unread = { ...context, settledOverride: null, lastVisitedAt: null, opens: null };
      const run = Effect.fnUntraced(function* (
        input: {
          notice?: Parameters<typeof deliverNotice>[0];
          thread?: Partial<Omit<typeof unread, "lastVisitedAt" | "settledOverride">> & {
            lastVisitedAt?: DateTime.Utc;
            settledOverride?: "settled";
          };
          skip?: Effect.Effect<boolean, string>;
          covered?: boolean;
          reply?: Effect.Effect<string, string>;
        } = {},
      ) {
        const sent: Array<object> = [];
        yield* deliverNotice(input.notice ?? done, {
          current: Effect.succeed({ ...unread, ...input.thread }),
          devices: Effect.succeed([{ ...phone, sessionId }]),
          skip: input.skip ?? Effect.succeed(false),
          reply: input.reply ?? Effect.succeed("Merged.\n\nWant me to deploy it?"),
          track: () => Effect.succeed(!input.covered),
          deliver: (alert, thread) =>
            Effect.map(thread, (found) => {
              if (found) sent.push(alert);
              return true;
            }),
        });
        return sent;
      });
      const asks = { ...done, attention: true, summary: "Want me to deploy it?" };
      const quiet = { ...done, attention: false, summary: "Merged." };
      const lastVisitedAt = DateTime.makeUnsafe(at + 1);
      assert.deepEqual(yield* run(), [asks]);
      assert.deepEqual(yield* run({ thread: { lastVisitedAt } }), [asks]);
      assert.deepEqual(yield* run({ reply: Effect.succeed("Merged.") }), [quiet]);
      assert.deepEqual(
        yield* run({ reply: Effect.succeed("Merged."), thread: { lastVisitedAt } }),
        [],
      );
      assert.deepEqual(yield* run({ thread: { settledOverride: "settled" } }), [quiet]);
      assert.deepEqual(yield* run({ reply: Effect.fail("unreadable") }), [
        { ...done, attention: false },
      ]);
      assert.deepEqual(yield* run({ skip: Effect.succeed(true) }), []);
      assert.deepEqual(yield* run({ skip: Effect.fail("unreadable") }), [asks]);
      assert.deepEqual(yield* run({ covered: true }), []);
      const failed = { ...done, kind: "failed" } as const;
      assert.deepEqual(yield* run({ notice: failed, thread: { lastVisitedAt } }), [failed]);
      assert.deepEqual(yield* run({ notice: failed, skip: Effect.succeed(true) }), []);
    }),
  );
  it.effect("reminds once about a request still open after 10 minutes, even after a restart", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let saved = Option.none<Uint8Array>();
      let writable = true;
      const store: Parameters<typeof remindWaiting>[1] = {
        get: () => Effect.sync(() => saved),
        set: (resource, bytes) =>
          writable
            ? Effect.sync(() => {
                saved = Option.some(bytes);
              })
            : Effect.fail(
                new ServerSecretStore.SecretStorePersistError({ resource, cause: "disk full" }),
              ),
      };
      const settled = new Set<string>();
      const sent: string[] = [];
      // Each sweep reads everything back from storage, as a restarted server does.
      const sweep = remindWaiting(sql, store, (request) =>
        Effect.succeed(
          waitsForUser(
            { settledOverride: settled.has(request.threadId) ? "settled" : null },
            request.kind,
          )
            ? Effect.sync(() => sent.push(request.id))
            : null,
        ),
      );
      const minute = 60_000;
      const start = 1_798_141_774_900;
      const ask = (id: string, minutes: number, type: string, status = "pending") => {
        const createdAt = DateTime.formatIso(DateTime.makeUnsafe(start + minutes * minute));
        return sql`INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id,thread_id,node_id,kind,status,created_at,payload_json)
          VALUES(${id},${id},${id},'user_input',${status},${createdAt},${JSON.stringify({ responseCapability: { type } })})`;
      };
      yield* TestClock.setTime(start);
      yield* ask("overnight", -61, "live");
      yield* ask("answered", 0, "live", "resolved");
      yield* ask("settled", 0, "message");
      yield* ask("live", 0, "live");
      yield* ask("message", 1, "message");
      settled.add("settled");
      yield* TestClock.adjust("9 minutes");
      yield* sweep;
      assert.deepEqual(sent, []);
      yield* TestClock.adjust("1 minute");
      writable = false;
      yield* sweep;
      assert.deepEqual(sent, []);
      writable = true;
      yield* sweep;
      assert.deepEqual(sent, ["live"]);
      yield* TestClock.adjust("1 minute");
      yield* sweep;
      yield* TestClock.adjust("30 minutes");
      yield* sweep;
      assert.deepEqual(sent, ["live", "message"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect("sends a reminder as a new event that still answers the same request", () =>
    Effect.gen(function* () {
      const question = { ...notice, kind: "question", resumable: true, at: 1_000 } as const;
      const phone = { ...second, rich: true, threadAlerts: true } as const;
      const asked = yield* payload(question, phone, context);
      const reminded = yield* payload({ ...question, at: 601_000, reminder: true }, phone, context);
      assert.notEqual(reminded.eventId, asked.eventId);
      assert.deepEqual(reminded, { ...asked, eventId: reminded.eventId, at: "601000" });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("clears a read thread only on phones that show one alert per thread", () =>
    Effect.gen(function* () {
      const { create, sent, revoked } = yield* fixture;
      const registry = yield* create;
      const phone = { ...second, rich: true, threadAlerts: true } as const;
      yield* registry.register(sessionId, { ...first, rich: true });
      yield* registry.register(secondId, phone);
      const read = { threadId: notice.threadId, at: 1_798_141_774_900 };
      yield* registry.clear(read, notice.environmentId);
      assert.deepEqual(sent, [yield* clearPayload(read, notice.environmentId, phone)]);
      revoked.add(secondId);
      yield* registry.clear(read, notice.environmentId);
      assert.lengthOf(sent, 1);
      assert.lengthOf(yield* registry.read, 1);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect(
    "sends usage resets only to phones that opted in, with the account behind previews",
    () =>
      Effect.gen(function* () {
        const { create, sent } = yield* fixture;
        const registry = yield* create;
        const rich = { ...first, rich: true } as const;
        const opted = { ...rich, preferences: { ...rich.preferences, usageReset: true } };
        const previewing = {
          ...second,
          rich: true,
          preferences: { ...opted.preferences, previews: true },
        } as const;
        yield* registry.register(sessionId, rich);
        const alert = {
          reset: {
            id: "reset",
            windowId: "weekly",
            windowLabel: "Weekly",
            previousUsedPercent: 98.3,
            scheduledResetAt: "2026-12-18T09:00:00.000Z",
            detectedAt: "2026-12-15T12:00:00.000Z",
          },
          driver: ProviderDriverKind.make("codex"),
          provider: "Codex",
          account: "dev@example.com",
        };
        const env = EnvironmentId.make("env");
        yield* registry.deliverReset(alert, env);
        assert.deepEqual(sent, []);
        yield* registry.register(sessionId, opted);
        yield* registry.register(secondId, previewing);
        yield* registry.deliverReset(alert, env);
        assert.deepEqual(sent, [
          yield* resetPayload(alert, env, opted),
          yield* resetPayload(alert, env, previewing),
        ]);
        assert.deepInclude(sent[0], { kind: "usageReset", provider: "Codex", window: "Weekly" });
        assert.notProperty(sent[0], "project");
        assert.notProperty(sent[0], "threadId");
        assert.deepInclude(sent[1], { project: "dev@example.com" });
        const other = yield* resetPayload(alert, EnvironmentId.make("other"), opted);
        assert.equal(other.eventId, sent[0]?.eventId);
      }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("uses only the watched run, verifier, build and consistent exit status", () =>
    Effect.gen(function* () {
      const revision = "a".repeat(40);
      const watch = {
        runId: RunId.make("run"),
        threadId: notice.threadId,
        revision,
        commandHash: "verify",
        armedAt: 10,
        check: "Restore audio",
      };
      const hash = (input: string) => Effect.succeed(input);
      const proof = {
        threadId: watch.threadId,
        runId: watch.runId,
        input: "/bin/zsh -lc 'verify'",
        startedAt: DateTime.makeUnsafe(11),
        status: "completed" as const,
        exitCode: 0,
        output: "ULTRA_OUTCOME " + revision + " passed Playback resumed",
      };
      const success = yield* resolveOutcome(watch, [proof], hash, "completed");
      assert.equal(success.status, "passed");
      const failedRun = resolveOutcome(watch, [proof], hash, "failed");
      assert.equal(
        (yield* failedRun.pipe(Effect.provideService(HostProcess.Environment, {}))).status,
        "passed",
      );
      const blocked = yield* failedRun.pipe(
        Effect.provideService(HostProcess.Environment, { T3CODE_COMPLETION_POLICY: "" }),
      );
      assert.equal(blocked.status, "blocked");
      assert.notInclude(blocked.detail, "Playback resumed");
      const failure = yield* resolveOutcome(
        watch,
        [
          proof,
          { ...proof, exitCode: 1, output: "ULTRA_OUTCOME " + revision + " failed Room silent" },
        ],
        hash,
        "failed",
      );
      assert.equal(failure.status, "failed");
      for (const invalid of [
        { startedAt: DateTime.makeUnsafe(9) },
        { status: "interrupted" as const },
        { status: "failed" as const },
        { input: "/bin/zsh -lc 'verify' && echo other" },
        { exitCode: 1 },
        { exitCode: undefined },
        { input: "another" },
        { runId: RunId.make("old") },
        { output: "Tests passed" },
        { outputIndicatesFailure: true },
        { output: proof.output.replace(revision, "b".repeat(40)) },
      ]) {
        assert.equal(
          (yield* resolveOutcome(watch, [{ ...proof, ...invalid }], hash, "completed")).status,
          "blocked",
        );
      }
      const data = yield* Ref.make(Option.none<Uint8Array>());
      const store = {
        get: () => Ref.get(data),
        set: (_: string, bytes: Uint8Array) => Ref.set(data, Option.some(bytes)),
      };
      const registry = yield* makeWatches(store);
      yield* registry.change(watch.threadId, watch);
      const restored = yield* makeWatches(store);
      assert.deepEqual(restored.find(watch.threadId, watch.runId), watch);
      yield* restored.change(watch.threadId);
      assert.isUndefined((yield* makeWatches(store)).find(watch.threadId, watch.runId));
      const failed = { ...notice, kind: "failed" as const, outcome: failure };
      const phone = { ...first, rich: true as const };
      const hidden = yield* payload(failed, phone, context);
      assert.deepInclude(hidden, { outcome: "failed" });
      assert.notProperty(hidden, "check");
      assert.notProperty(hidden, "detail");
      const visible = yield* payload(
        failed,
        { ...phone, preferences: { ...phone.preferences, previews: true } },
        context,
      );
      assert.deepInclude(visible, { check: "Restore audio", detail: "aaaaaaaa · Room silent" });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("isolates progress by run and group and keeps legacy registrations generic", () =>
    Effect.gen(function* () {
      const { create, sent } = yield* fixture;
      const registry = yield* create;
      const rich = {
        ...second,
        rich: true,
        preferences: { ...second.preferences, progress: true },
      } as const;
      yield* registry.register(sessionId, first);
      yield* registry.register(secondId, rich);
      const progress = {
        ...notice,
        kind: "progress",
        stage: "steps",
        progressCurrent: "2",
        progressTotal: "4",
      } as const;
      yield* registry.deliver(progress, current, noPreview);
      const tick = yield* payload(progress, rich, context);
      assert.deepEqual(sent, [tick]);
      assert.deepInclude(tick, { progressCurrent: "2", progressTotal: "4" });
      const final = yield* payload({ ...notice, kind: "completed" }, rich, context, {
        image: "private",
      });
      assert.notProperty(final, "image");
      assert.notEqual(tick.eventId, final.eventId);
      const elsewhere = yield* payload(progress, rich, {
        ...context,
        projectId: ProjectId.make("different"),
      });
      assert.isTrue("runId" in tick && "runId" in final && tick.runId === final.runId);
      assert.isTrue(
        "groupId" in tick && "groupId" in elsewhere && tick.groupId !== elsewhere.groupId,
      );
      assert.isTrue(
        "groupId" in tick &&
          typeof tick.groupId === "string" &&
          /^[a-f0-9]{64}$/.test(tick.groupId),
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.live("confines rich thumbnails to their thread and strips JPEG metadata", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const id = "thread-12345678-1234-1234-1234-123456789abc";
      const bytes = Result.getOrThrow(
        Base64.decode(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        ),
      );
      const attachment = {
        type: "image",
        id,
        name: "result.png",
        mimeType: "image/png",
        sizeBytes: bytes.length,
      } as const;
      yield* fs.writeFile(dir + "/" + id + ".png", bytes);
      assert.isUndefined(yield* thumbnail(dir, ThreadId.make("unrelated"), attachment));
      const image = yield* thumbnail(dir, notice.threadId, attachment);
      if ((yield* HostProcess.Platform) !== "darwin") {
        assert.isUndefined(image);
        return;
      }
      assert.isDefined(image);
      assert.isAtMost(image.length, 1800);
      const jpeg = Result.getOrThrow(Base64.decode(image));
      const tagged = new Uint8Array([
        255,
        216,
        255,
        225,
        0,
        6,
        69,
        120,
        105,
        102,
        ...jpeg.subarray(2),
      ]);
      assert.equal(jpegPreview(tagged), image);
      assert.isUndefined(jpegPreview(tagged.subarray(0, -2)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("only reads a private owner config with a fixed HTTPS path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = (yield* fs.makeTempDirectoryScoped()) + "/server.json";
      assert.isNull(yield* loadConfig(path));
      const text = '{"endpoint":"https://push.example/v1/push","secret":"fixture-secret-only"}';
      yield* fs.writeFileString(path, text, { mode: 0o600 });
      assert.equal((yield* loadConfig(path))?.endpoint, "https://push.example/v1/push");
      yield* fs.chmod(path, 0o644);
      assert.isNull(yield* loadConfig(path));
      yield* fs.chmod(path, 0o600);
      yield* fs.writeFileString(path, text.replace("https", "http"));
      assert.isNull(yield* loadConfig(path));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("binds writes to authenticated paired sessions and rejects injected fields", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const paired = yield* auth.issueSession({ subject: "one-time-token" });
      const cloud = yield* auth.issueSession({ subject: "cloud-connect" });
      const route = yield* HttpRouter.toHttpEffect(layerUltraPushRoutes);
      const writes: string[] = [];
      const post = (
        action: string,
        body: string,
        subject = "one-time-token",
        configured = true,
        proof?: { authorization: string; dpop: string },
      ) =>
        route.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://example.test/api/ultra/push/" + action, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  host: "example.test",
                  authorization: "Bearer " + (subject === "one-time-token" ? paired : cloud).token,
                  ...proof,
                },
                body,
              }),
            ),
          ),
          Effect.provide([
            Layer.succeed(UltraPush, {
              configured,
              questionContext: () => Effect.succeed(null),
              watch: () => Effect.succeed(false),
              recheck: () => Effect.succeed(false),
              botAction: () => Effect.succeed(false),
              notifyBot: () => Effect.succeed({ delivered: false }),
              register: (id, registration) =>
                Effect.sync(() => {
                  writes.push(id + registration.platform);
                }),
              unregister: (id) =>
                Effect.sync(() => {
                  writes.push(id);
                }),
            }),
          ]),
          Effect.map((response) => response.status),
        );
      const lookup = JSON.stringify({ threadId: "here", requestId: "question" });
      assert.equal(yield* post("question-context", lookup, "cloud-connect"), 403);
      assert.equal(yield* post("question-context", lookup), 200);
      assert.equal(
        yield* post(
          "question-context",
          JSON.stringify({ threadId: "here", requestId: "question", projectId: "foreign" }),
        ),
        400,
      );
      const retry = JSON.stringify({ threadId: notice.threadId, runId: "a".repeat(64) });
      assert.equal(yield* post("recheck", retry, "cloud-connect"), 403);
      assert.equal(yield* post("recheck", "{}"), 400);
      assert.equal(yield* post("recheck", retry), 409);
      const json = JSON.stringify(first);
      assert.equal(yield* post("register", json, "cloud-connect"), 403);
      assert.equal(yield* post("register", json, "one-time-token", false), 503);
      assert.equal(yield* post("register", JSON.stringify({ ...first, sessionId: secondId })), 400);
      assert.equal(yield* post("register", "{}"), 400);
      assert.equal(yield* post("register", json), 204);
      const registration = {
        ...first,
        rich: true,
        preferences: { ...first.preferences, progress: true, previews: false },
      };
      assert.equal(yield* post("register", JSON.stringify(registration)), 204);
      assert.equal(yield* post("register", JSON.stringify({ ...registration, rich: "1" })), 400);
      assert.equal(yield* post("unregister", json), 400);
      assert.equal(yield* post("unregister", "{}", "one-time-token", false), 204);
      assert.deepEqual(writes, [
        paired.sessionId + "ios",
        paired.sessionId + "ios",
        paired.sessionId,
      ]);
      const key = makeDpopKey();
      const pairing = yield* auth.issuePairingCredential({
        scopes: [AuthOrchestrationOperateScope],
      });
      const { access_token: token } = yield* auth.exchangeBootstrapCredentialForAccessToken(
        pairing.credential,
        undefined,
        { deviceType: "mobile", os: "Android", browser: "Ultra", ipAddress: "192.168.1.23" },
        { proofKeyThumbprint: key.thumbprint },
      );
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
      const restricted = yield* post(
        "register",
        JSON.stringify(registration),
        "one-time-token",
        true,
        {
          authorization: "DPoP " + token,
          dpop: key.sign({
            method: "POST",
            url: "https://example.test/api/ultra/push/register",
            token,
            iat,
          }),
        },
      );
      assert.equal(restricted, 403);
      for (const action of ["register", "unregister"]) {
        const proof = {
          authorization: `DPoP ${token}`,
          dpop: key.sign({
            method: "POST",
            url: "https://example.test/api/ultra/push/" + action,
            token,
            iat,
          }),
        };
        const body = action === "register" ? json : "{}";
        assert.equal(yield* post(action, body, "one-time-token", true, proof), 204);
        const replay = yield* Effect.flip(post(action, body, "one-time-token", true, proof));
        assert.equal(replay._tag, "EnvironmentAuthInvalidError");
        if (replay._tag === "EnvironmentAuthInvalidError")
          assert.equal(replay.dpopFailureReason, "replay");
      }
      assert.equal(writes.length, 5);
      assert.equal(writes[3], writes[4] + "ios");
      assert.isFalse(
        isPaired({
          method: "browser-session-cookie",
          subject: "one-time-token",
          scopes: [AuthOrchestrationOperateScope],
        }),
      );
      assert.isFalse(
        isPaired({ method: "bearer-access-token", subject: "one-time-token", scopes: [] }),
      );
    }).pipe(
      Effect.provide(
        Auth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ultra-push-test-" })),
        ),
      ),
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    ),
  );

  it.effect(
    "restores preferences per device and scopes stable, content-free event IDs to each token",
    () =>
      Effect.gen(function* () {
        const { create, sent } = yield* fixture;
        const registry = yield* create;
        yield* Effect.all(
          [registry.register(sessionId, first), registry.register(secondId, second)],
          { concurrency: 2 },
        );
        const restored = yield* create;
        yield* restored.deliver({ ...notice, kind: "completed" }, current, noPreview);
        yield* restored.deliver(notice, Effect.succeed(null), noPreview);
        assert.equal(sent.length, 0);
        yield* restored.deliver(notice, current, noPreview);
        const a = yield* payload(notice, first);
        const b = yield* payload(notice, second);
        assert.match(a.eventId, /^[a-f0-9]{64}$/);
        assert.notEqual(a.eventId, b.eventId);
        assert.deepEqual(Object.keys(a).sort(), [
          "environmentId",
          "eventId",
          "kind",
          "platform",
          "threadId",
          "token",
        ]);
        assert.deepEqual(sent.map((item) => item.eventId).sort(), [a.eventId, b.eventId].sort());
        yield* restored.unregister(sessionId);
        yield* restored.deliver({ ...notice, kind: "failed" }, current, noPreview);
        assert.equal(sent.length, 3);
        assert.equal(sent[2]?.token, second.token);
      }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("revocation stops retries and a gone token stays removed", () =>
    Effect.gen(function* () {
      const { create, sent, revoked, statuses } = yield* fixture;
      const registry = yield* create;
      yield* registry.register(sessionId, first);
      statuses.push(503, 410);
      const task = yield* Effect.forkChild(registry.deliver(notice, current, noPreview));
      yield* TestClock.adjust("100 millis");
      assert.equal(sent.length, 1);
      revoked.add(sessionId);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(task);
      revoked.clear();
      yield* registry.deliver(notice, current, noPreview);
      assert.equal(sent.length, 1);
      yield* registry.register(secondId, second);
      yield* registry.deliver(notice, current, noPreview);
      yield* registry.deliver(notice, current, noPreview);
      assert.equal(sent.length, 2);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});

describe("Ultra scheduled releases", () => {
  it("only filters routine updates from the configured automation", () => {
    const polls = {
      play: "p",
      testflight: "t",
      upstream: "u",
      baseline: { Android: 10, iOS: 13, macOS: 12 },
    };
    for (const kind of ["completed", "progress"] as const) {
      assert.equal(pollChannel(kind, "p", polls), "play");
      assert.equal(pollChannel(kind, "t", polls), "testflight");
      assert.equal(pollChannel(kind, "u", polls), "upstream");
      assert.isNull(pollChannel(kind, undefined, polls));
      assert.isNull(pollChannel(kind, "other", polls));
      assert.isNull(pollChannel(kind, "p", null));
    }
    for (const kind of ["failed", "approval", "question"] as const)
      assert.isNull(pollChannel(kind, "p", polls));
  });
  it.effect(
    "skips historical and concurrent duplicates, retries failures and remembers each platform after restart",
    () =>
      Effect.gen(function* () {
        const data = new Map<string, Uint8Array>();
        const store = {
          get: (key: string) => Effect.sync(() => Option.fromNullishOr(data.get(key))),
          set: (key: string, value: Uint8Array) =>
            Effect.sync(() => {
              data.set(key, value);
            }),
        };
        const notify = yield* makeReleaseNotifier(store);
        const release = { platform: "iOS", build: "14" } as const;
        let calls = 0;
        const send = Effect.sync(() => ++calls > 1);
        yield* notify({ ...release, build: "13" }, 13, send);
        assert.equal(calls, 0);
        yield* notify(release, 13, send);
        yield* Effect.all([notify(release, 13, send), notify(release, 13, send)], {
          concurrency: "unbounded",
        });
        const restart = yield* makeReleaseNotifier(store);
        yield* restart(release, 13, send);
        assert.equal(calls, 2);
        yield* restart({ ...release, platform: "macOS" }, 12, send);
        yield* restart({ ...release, build: "15" }, 13, send);
        assert.equal(calls, 4);
      }),
  );
  it.effect(
    "identifies releases independently of the poll and respects ordinary preview choices",
    () =>
      Effect.gen(function* () {
        const done = { ...notice, kind: "completed" } as const;
        const release = { platform: "iOS", build: "14" } as const;
        const rich = {
          ...second,
          rich: true,
          preferences: { ...second.preferences, previews: true },
        } as const;
        const preview = {
          project: "My project",
          detail: "private assistant output",
          image: "private image",
        };
        for (const device of [first, rich]) {
          const a = yield* payload({ ...done, release }, device, context, preview);
          const b = yield* payload(
            { ...done, release, sourceId: "later" },
            device,
            context,
            preview,
          );
          assert.deepEqual(a, b);
          assert.deepInclude(a, { releasePlatform: "iOS", releaseBuild: "14" });
          for (const field of ["project", "detail", "image"]) assert.notProperty(a, field);
          const mac = yield* payload(
            { ...done, release: { ...release, platform: "macOS" } },
            device,
            context,
            preview,
          );
          assert.notEqual(a.eventId, mac.eventId);
        }
        assert.deepInclude(yield* payload(done, rich, context, preview), {
          project: preview.project,
          detail: context.title,
        });
        const hidden = yield* payload(
          done,
          { ...rich, preferences: { ...rich.preferences, previews: false } },
          context,
          preview,
        );
        for (const field of ["project", "detail", "image"]) assert.notProperty(hidden, field);
      }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("filters bot notifications by policy and includes botId on rich bot alerts", () =>
    Effect.gen(function* () {
      assert.isTrue(shouldNotifyBot(undefined, "failed"));
      assert.isTrue(shouldNotifyBot(undefined, "question"));
      assert.isTrue(shouldNotifyBot(undefined, "approval"));
      assert.isFalse(shouldNotifyBot(undefined, "completed"));
      assert.isFalse(shouldNotifyBot(undefined, "progress"));
      assert.isTrue(shouldNotifyBot("all", "completed"));
      assert.isTrue(shouldNotifyBot("all", "progress"));
      assert.isFalse(shouldNotifyBot("off", "failed"));
      assert.isFalse(shouldNotifyBot("off", "question"));

      const rich = {
        ...first,
        rich: true,
        preferences: { ...first.preferences, previews: true },
      } as const;
      const failedBot = yield* payload(
        {
          ...notice,
          kind: "failed",
          botId: "bot-1",
          botName: "Ultra TestFlight",
          customDetail: "git status timed out",
        },
        rich,
        context,
        { project: "◇ Ultra TestFlight" },
      );
      assert.deepInclude(failedBot, {
        botId: "bot-1",
        project: "◇ Ultra TestFlight",
        detail: "git status timed out",
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
