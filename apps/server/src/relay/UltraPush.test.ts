import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { DateTime, Effect, Fiber, FileSystem, Layer, Option, Ref } from "effect";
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
import { candidate, isPaired, loadConfig, makeRegistry, payload, UltraPush } from "./UltraPush.ts";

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
const fixture = Effect.gen(function* () {
  const data = yield* Ref.make(Option.none<Uint8Array>());
  const sent: Array<Effect.Success<ReturnType<typeof payload>>> = [];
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
  it("emits only pending questions, approvals and finished or failed runs", () => {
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
        status === "completed" || status === "failed" ? status : undefined,
      );
      assert.isNull(candidate({ ...event, cleanup: true }, environmentId));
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
  it.effect("retries transient responses with identical IDs and retires a rotated token", () =>
    Effect.gen(function* () {
      const { create, sent, statuses } = yield* fixture;
      const registry = yield* create;
      yield* registry.register(sessionId, first);
      statuses.push(429, 503, 204);
      const task = yield* Effect.forkChild(registry.deliver(notice, Effect.succeed(true)));
      yield* TestClock.adjust("6 seconds");
      yield* Fiber.join(task);
      const expected = yield* payload(notice, first);
      assert.deepEqual(sent, [expected, expected, expected]);
      yield* registry.register(sessionId, second);
      yield* registry.register(secondId, second);
      yield* registry.unregister(sessionId);
      yield* registry.deliver(notice, Effect.succeed(true));
      assert.deepEqual(sent.slice(3), [yield* payload(notice, second)]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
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
      const json = JSON.stringify(first);
      assert.equal(yield* post("register", json, "cloud-connect"), 403);
      assert.equal(yield* post("register", json, "one-time-token", false), 503);
      assert.equal(yield* post("register", JSON.stringify({ ...first, sessionId: secondId })), 400);
      assert.equal(yield* post("register", "{}"), 400);
      assert.equal(yield* post("register", json), 204);
      assert.equal(yield* post("unregister", json), 400);
      assert.equal(yield* post("unregister", "{}", "one-time-token", false), 204);
      assert.deepEqual(writes, [paired.sessionId + "ios", paired.sessionId]);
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
      assert.equal(writes.length, 4);
      assert.equal(writes[2], writes[3] + "ios");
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
        yield* restored.deliver({ ...notice, kind: "completed" }, Effect.succeed(true));
        yield* restored.deliver(notice, Effect.succeed(false));
        assert.equal(sent.length, 0);
        yield* restored.deliver(notice, Effect.succeed(true));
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
        yield* restored.deliver({ ...notice, kind: "failed" }, Effect.succeed(true));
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
      const task = yield* Effect.forkChild(registry.deliver(notice, Effect.succeed(true)));
      yield* TestClock.adjust("100 millis");
      assert.equal(sent.length, 1);
      revoked.add(sessionId);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(task);
      revoked.clear();
      yield* registry.deliver(notice, Effect.succeed(true));
      assert.equal(sent.length, 1);
      yield* registry.register(secondId, second);
      yield* registry.deliver(notice, Effect.succeed(true));
      yield* registry.deliver(notice, Effect.succeed(true));
      assert.equal(sent.length, 2);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
