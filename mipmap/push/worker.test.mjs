import * as NodeAssert from "node:assert/strict";
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import worker, { PushEvents } from "./worker.mjs";

const data = {
  eventId: "0".repeat(64),
  environmentId: "env:1%2F",
  threadId: "thread-1",
  kind: "approval",
};
const ios = { ...data, platform: "ios", token: "a".repeat(64) };
const android = { ...data, platform: "android", token: "token:".repeat(20) };
const secret = "a".repeat(32);
const ec = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsa = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (pair) => pair.privateKey.export({ format: "pem", type: "pkcs8" });
const apple = { APNS_KEY_ID: "key", APNS_TEAM_ID: "team", APNS_PRIVATE_KEY: pem(ec) };
const google = {
  FCM_SERVICE_ACCOUNT: JSON.stringify({
    project_id: "test-project",
    client_email: "test@example.org",
    private_key: pem(rsa),
    token_uri: "https://invalid.example.org/",
  }),
};
const oauth = "https://oauth2.googleapis.com/token";

function fixture(t, config, responder) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  t.after(() => db.close());
  let alarmAt = null;
  const storage = {
    sql: {
      exec(query, ...args) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
      },
    },
    getAlarm: async () => alarmAt,
    setAlarm: async (deadline) => {
      alarmAt = deadline;
    },
  };
  let receiver = new PushEvents({ storage }, config);
  function evict() {
    receiver = new PushEvents({ storage }, config);
    return receiver;
  }
  const env = {
    ULTRA_PUSH_SECRET: secret,
    PUSH_EVENTS: {
      idFromName: (id) => id,
      get: () => ({ fetch: (url, init) => receiver.fetch(new Request(url, init)) }),
    },
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, ...init });
    return responder(url, init);
  });
  function send(body, auth = secret, type = "application/json") {
    return worker.fetch(
      new Request("https://worker.example/v1/push", {
        method: "POST",
        headers: { "content-type": type, authorization: "Bearer " + auth },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
    );
  }
  return { send, calls, receiver, evict, storage, db, env };
}

function verify(token, key) {
  const [header, claims, signature] = token.split(".");
  const decode = (value) => NodeBuffer.Buffer.from(value, "base64url");
  NodeAssert.ok(
    NodeCrypto.verify(
      "sha256",
      NodeBuffer.Buffer.from(header + "." + claims),
      { key: key.publicKey, dsaEncoding: "ieee-p1363" },
      decode(signature),
    ),
  );
  return [JSON.parse(decode(header)), JSON.parse(decode(claims))];
}

NodeTest.test(
  "only health is public, and unauthenticated or malformed pushes never reach a provider",
  async (t) => {
    const { send, calls, env } = fixture(t, apple, () => new Response());
    NodeAssert.deepEqual(
      await (await worker.fetch(new Request("https://worker.example/healthz"), {})).json(),
      { ok: true },
    );
    NodeAssert.equal(
      (await worker.fetch(new Request("https://worker.example/send"), env)).status,
      404,
    );
    NodeAssert.equal((await send(ios, "b".repeat(32))).status, 401);
    NodeAssert.equal((await send(ios, secret, "text/plain")).status, 400);
    for (const event of [
      "{",
      " ".repeat(16385),
      null,
      { ...ios, title: "private" },
      { ...ios, kind: "__proto__" },
      { ...ios, kind: "unknown" },
      { ...ios, eventId: "x".repeat(64) },
      { ...ios, token: "bad" },
      { ...android, token: "a".repeat(4097) },
      { ...android, platform: "web" },
      { ...ios, threadId: "\n" },
      { ...ios, environmentId: "é".repeat(513) },
    ]) {
      NodeAssert.equal((await send(event)).status, 400);
    }
    env.ULTRA_PUSH_SECRET = "weak";
    NodeAssert.equal((await send(ios, "weak")).status, 401);
    NodeAssert.deepEqual(calls, []);
  },
);

NodeTest.test(
  "production APNs signs ES256 and delivers only generic Expo data, coalescing duplicate sends",
  async (t) => {
    const { send, calls, db, storage, receiver } = fixture(t, apple, () => new Response());
    const responses = await Promise.all([send(ios), send(ios)]);
    NodeAssert.deepEqual(
      responses.map((response) => response.status),
      [204, 204],
    );
    NodeAssert.equal((await send(ios)).status, 204);
    NodeAssert.equal(calls.length, 1);
    const [req] = calls;
    NodeAssert.equal(req.url, "https://api.push.apple.com/3/device/" + ios.token);
    NodeAssert.equal(req.redirect, "manual");
    NodeAssert.equal(req.headers["apns-topic"], "ai.mipmap.ultra");
    NodeAssert.equal(req.headers["apns-collapse-id"], data.eventId);
    NodeAssert.equal(req.headers["apns-push-type"], "alert");
    NodeAssert.equal(req.headers["apns-priority"], "10");
    const [header, claims] = verify(req.headers.authorization.slice(7), ec);
    NodeAssert.deepEqual(header, { alg: "ES256", kid: "key" });
    NodeAssert.deepEqual(claims, { iat: claims.iat, iss: "team" });
    NodeAssert.ok(Math.abs(Number(req.headers["apns-expiration"]) - claims.iat - 300) < 5);
    NodeAssert.deepEqual(JSON.parse(req.body), {
      aps: { alert: { title: "Ultra", body: "An agent needs your approval." }, sound: "default" },
      body: data,
    });
    NodeAssert.deepEqual(
      { ...db.prepare("SELECT * FROM delivered").get() },
      { id: data.eventId, expires: await storage.getAlarm() },
    );
    db.exec("UPDATE delivered SET expires = 0");
    await receiver.alarm();
    NodeAssert.equal(db.prepare("SELECT count(*) AS total FROM delivered").get().total, 0);
    NodeAssert.equal((await send(ios)).status, 204);
    NodeAssert.equal(calls.length, 2);
    NodeAssert.equal(calls[1].headers.authorization, req.headers.authorization);
    NodeAssert.equal((await send({ ...android, eventId: "1".repeat(64) })).status, 503);
  },
);

NodeTest.test(
  "FCM uses scoped signed OAuth, fixed hosts, Android channel, data map and cached access token",
  async (t) => {
    const { send, calls } = fixture(t, google, (url) =>
      url === oauth ? Response.json({ access_token: "test", expires_in: 3600 }) : new Response(),
    );
    NodeAssert.equal((await send(android)).status, 204);
    NodeAssert.equal(
      (await send({ ...android, eventId: "1".repeat(64), kind: "question" })).status,
      204,
    );
    NodeAssert.equal(calls.length, 3);
    const [auth, push] = calls;
    NodeAssert.equal(auth.url, oauth);
    NodeAssert.equal(auth.body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims] = verify(auth.body.get("assertion"), rsa);
    NodeAssert.deepEqual(header, { alg: "RS256", typ: "JWT" });
    NodeAssert.deepEqual(claims, {
      iss: "test@example.org",
      iat: claims.iat,
      exp: claims.iat + 3600,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: oauth,
    });
    NodeAssert.equal(push.url, "https://fcm.googleapis.com/v1/projects/test-project/messages:send");
    NodeAssert.equal(push.headers.authorization, "Bearer test");
    NodeAssert.deepEqual(JSON.parse(push.body), {
      message: {
        token: android.token,
        data,
        notification: { title: "Ultra", body: "An agent needs your approval." },
        android: {
          priority: "high",
          ttl: "300s",
          notification: { channel_id: "agent-alerts", sound: "default", tag: data.eventId },
        },
      },
    });
  },
);

NodeTest.test(
  "provider failures never leak or persist and only definitive device failures cause removal",
  async (t) => {
    const pending = [
      Response.json({ reason: "BadDeviceToken" }, { status: 400 }),
      Response.json({ reason: "DeviceTokenNotForTopic" }, { status: 400 }),
      new Response(null, { status: 410 }),
      new Response("private", { status: 429 }),
      new Response("private", { status: 500 }),
      Response.json(
        {
          error: {
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "UNREGISTERED",
              },
            ],
          },
        },
        { status: 404 },
      ),
      ...["message.token", "message.data"].map((field) =>
        Response.json(
          {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.BadRequest",
                  fieldViolations: [{ field }],
                },
              ],
            },
          },
          { status: 400 },
        ),
      ),
      new Response("private", { status: 404 }),
      new Response("private", { status: 401 }),
      new Response(),
    ];
    const { send, calls } = fixture(t, { ...apple, ...google }, (url) =>
      url === oauth ? Response.json({ access_token: "test", expires_in: 3600 }) : pending.shift(),
    );
    for (const [event, status] of [
      [ios, 410],
      [ios, 503],
      [ios, 410],
      [ios, 429],
      [ios, 503],
      [android, 410],
      [android, 410],
      [android, 503],
      [android, 503],
      [android, 503],
      [android, 204],
    ]) {
      const response = await send(event);
      NodeAssert.equal(response.status, status);
      NodeAssert.equal(await response.text(), "");
    }
    NodeAssert.equal(calls.filter((c) => c.url === oauth).length, 2);
  },
);

NodeTest.test(
  "connection failure is retryable and credential configuration errors are opaque",
  async (t) => {
    const { send, calls } = fixture(t, apple, () => {
      throw new Error("sensitive provider details");
    });
    for (const event of [ios, ios, android]) {
      const response = await send(event);
      NodeAssert.equal(response.status, 503);
      NodeAssert.equal(await response.text(), "");
    }
    NodeAssert.equal(calls.length, 2);
  },
);

const rich = { rich: "1", groupId: "b".repeat(64) };
const runId = "c".repeat(64);
NodeTest.test(
  "rich Apple alerts group and collapse per run, only eligible questions accept replies",
  async (t) => {
    const { send, calls } = fixture(t, apple, () => new Response());
    const sendRich = async (fields) => {
      const event = { ...ios, ...rich, eventId: String(calls.length).repeat(64), ...fields };
      NodeAssert.equal((await send(event)).status, 204);
      const req = calls.at(-1);
      NodeAssert.equal(req.headers["apns-collapse-id"], fields.runId ?? event.eventId);
      NodeAssert.ok(NodeBuffer.Buffer.byteLength(req.body) <= 4096);
      const body = JSON.parse(req.body);
      NodeAssert.equal(body.aps["thread-id"], rich.groupId);
      NodeAssert.equal(body.body.threadId, ios.threadId);
      NodeAssert.equal("token" in body.body, false);
      return body;
    };
    NodeAssert.equal((await sendRich({ requestId: "a" })).aps.category, "ULTRA_APPROVAL");
    NodeAssert.equal(
      (await sendRich({ kind: "question", requestId: "b" })).aps.category,
      "ULTRA_OPEN",
    );
    const question = await sendRich({
      kind: "question",
      requestId: "c",
      replyable: "1",
      detail: "Which theme?",
    });
    NodeAssert.equal(question.aps.category, "ULTRA_QUESTION");
    NodeAssert.equal(question.body.requestId, "c");
    NodeAssert.equal(question.aps.alert.body, "Which theme?");
    const progress = await sendRich({
      kind: "progress",
      runId,
      progressCurrent: "0",
      progressTotal: "3",
    });
    NodeAssert.equal(progress.aps.alert.body, "0 of 3 steps complete");
    NodeAssert.equal(progress.aps.sound, undefined);
    const image = "/9j/" + "A".repeat(1796);
    const done = await sendRich({ kind: "completed", runId, image });
    NodeAssert.equal(done.aps["mutable-content"], 1);
    NodeAssert.equal(done.body.image, image);
    const large = await sendRich({
      kind: "completed",
      runId,
      image,
      threadId: ios.threadId,
      environmentId: "e".repeat(1024),
      detail: "好".repeat(180),
      project: "好".repeat(80),
    });
    NodeAssert.equal(large.body.image, undefined);
    NodeAssert.equal(large.aps["mutable-content"], undefined);
    const fail = await sendRich({ kind: "failed", runId, detail: "Test failed" });
    NodeAssert.equal(fail.aps.alert.body, "Test failed");
    NodeAssert.equal(fail.aps.category, "ULTRA_FAILED");
    const botFail = await sendRich({
      kind: "failed",
      runId,
      botId: "bot-testflight",
      detail: "git status timed out",
    });
    NodeAssert.equal(botFail.aps.category, "ULTRA_BOT_FAILED");
    NodeAssert.equal(botFail.body.botId, "bot-testflight");
    NodeAssert.equal(
      (await send({ ...ios, ...rich, kind: "failed", runId, botId: "bad id" })).status,
      400,
    );
    const result = await sendRich({
      kind: "failed",
      runId,
      outcome: "failed",
      check: "Restore audio",
      proofMessageId: "report-1",
      detail: "Room stayed silent",
    });
    NodeAssert.equal(result.aps.category, "ULTRA_OUTCOME");
    NodeAssert.equal(result.aps.alert.title, "Check failed · Restore audio");
    NodeAssert.equal(result.aps.alert.body, "Room stayed silent");
    NodeAssert.equal(result.body.check, undefined);
    NodeAssert.equal(result.body.runId, runId);
    NodeAssert.equal(result.body.proofMessageId, "report-1");
    NodeAssert.equal(
      (await send({ ...ios, ...rich, kind: "completed", runId, outcome: "failed" })).status,
      400,
    );
  },
);
NodeTest.test(
  "rich FCM is data-only and malformed action fields fail before delivery",
  async (t) => {
    const { send, calls } = fixture(t, google, (url) =>
      url === oauth ? Response.json({ access_token: "test", expires_in: 3600 }) : new Response(),
    );
    const event = { ...android, ...rich, kind: "question", requestId: "q", replyable: "1" };
    for (const patch of [
      { kind: "approval" },
      { kind: "progress" },
      { image: "bad" },
      { project: "bad\n" },
      { debug: "extra" },
      { requestId: "" },
      { runId },
      { progressCurrent: "1" },
      { replyable: "0" },
      { groupId: "invalid" },
    ]) {
      NodeAssert.equal((await send({ ...event, ...patch })).status, 400);
    }
    NodeAssert.equal(calls.length, 0);
    NodeAssert.equal((await send(event)).status, 204);
    const { message } = JSON.parse(calls.at(-1).body);
    NodeAssert.deepEqual(message.data, {
      ...data,
      ...rich,
      kind: "question",
      requestId: "q",
      replyable: "1",
    });
    NodeAssert.equal(message.notification, undefined);
    NodeAssert.equal(message.android.notification, undefined);
  },
);

NodeTest.test(
  "release notices use fixed store copy and preserve legacy and rich routing",
  async (t) => {
    const { send, calls } = fixture(t, { ...apple, ...google }, (url) =>
      url === oauth ? Response.json({ access_token: "test", expires_in: 3600 }) : new Response(),
    );
    let index = 0;
    for (const [releasePlatform, store] of [
      ["Android", "in Google Play internal testing"],
      ["macOS", "on TestFlight"],
      ["iOS", "on TestFlight"],
    ]) {
      for (const target of [ios, android]) {
        for (const format of [{}, { ...rich, runId }]) {
          const routing = {
            ...data,
            ...format,
            eventId: (++index).toString(16).repeat(64),
            kind: "completed",
          };
          const event = { ...target, ...routing, releasePlatform, releaseBuild: "1234567890" };
          NodeAssert.equal((await send(event)).status, 204);
          const payload = JSON.parse(calls.at(-1).body);
          const alert = {
            title: "Ultra Code update",
            body: releasePlatform + " build 1234567890 is available " + store + ".",
          };
          if (target === ios) {
            NodeAssert.deepEqual(payload.aps.alert, alert);
            NodeAssert.deepEqual(payload.body, routing);
            if (format.rich) {
              NodeAssert.equal(payload.aps.category, "ULTRA_COMPLETED");
              NodeAssert.equal(payload.aps["thread-id"], rich.groupId);
            }
          } else if (format.rich) {
            NodeAssert.equal(payload.message.notification, undefined);
            NodeAssert.deepEqual(payload.message.data, { ...routing, detail: alert.body });
          } else {
            NodeAssert.deepEqual(payload.message.notification, alert);
            NodeAssert.deepEqual(payload.message.data, routing);
          }
        }
      }
    }
  },
);

NodeTest.test(
  "release events reject partial or untrusted content before provider calls",
  async (t) => {
    const { send, calls } = fixture(t, apple, () => new Response());
    for (const format of [{}, { ...rich, runId }]) {
      const event = {
        ...ios,
        ...format,
        kind: "completed",
        releasePlatform: "iOS",
        releaseBuild: "1",
      };
      for (const patch of [
        { releaseBuild: undefined },
        { releasePlatform: undefined },
        { releasePlatform: "ios" },
        { releaseBuild: 1 },
        { releaseBuild: "0" },
        { releaseBuild: "01" },
        { releaseBuild: "12345678901" },
        { releaseBuild: "1.2" },
        { releaseBuild: "1\n" },
        { kind: "failed" },
        { kind: "question", requestId: "q", runId: undefined },
        { kind: "progress", progressTotal: "2", progressCurrent: "1" },
        { detail: "private" },
        { project: "private" },
        { image: "/9j/AAAA" },
        { debug: "extra" },
        { requestId: "q" },
      ]) {
        NodeAssert.equal((await send({ ...event, ...patch })).status, 400);
      }
    }
    NodeAssert.deepEqual(calls, []);
  },
);

NodeTest.test("usage resets need no thread and keep the account behind previews", async (t) => {
  const { send, calls } = fixture(t, { ...apple, ...google }, (url) =>
    url === oauth ? Response.json({ access_token: "test", expires_in: 3600 }) : new Response(),
  );
  const reset = {
    eventId: "e".repeat(64),
    environmentId: "mini",
    kind: "usageReset",
    ...rich,
    provider: "Codex",
    window: "Weekly",
  };
  for (const patch of [
    { rich: undefined },
    { threadId: "thread-1" },
    { runId },
    { detail: "extra" },
    { provider: "x".repeat(41) },
    { window: "bad\n" },
  ]) {
    const event = { ...reset, platform: "ios", token: ios.token, ...patch };
    NodeAssert.equal((await send(event)).status, 400);
  }
  NodeAssert.equal(calls.length, 0);
  const iosEvent = { ...reset, platform: "ios", token: ios.token };
  NodeAssert.equal((await send(iosEvent)).status, 204);
  const apns = JSON.parse(calls.at(-1).body);
  NodeAssert.equal(apns.aps.alert.title, "Usage limit reset early");
  NodeAssert.equal(apns.aps.alert.body, "Codex · Weekly is available again.");
  NodeAssert.equal(apns.aps.alert.subtitle, undefined);
  NodeAssert.equal(apns.aps.category, undefined);
  NodeAssert.equal(apns.body.provider, undefined);
  const previewed = { ...iosEvent, eventId: "f".repeat(64), project: "dev@example.com" };
  NodeAssert.equal((await send(previewed)).status, 204);
  NodeAssert.equal(JSON.parse(calls.at(-1).body).aps.alert.subtitle, "dev@example.com");
  NodeAssert.equal((await send(previewed)).status, 204);
  NodeAssert.equal(calls.filter((call) => call.url.includes("push.apple.com")).length, 2);
  const androidEvent = {
    ...reset,
    eventId: "1".repeat(64),
    platform: "android",
    token: android.token,
  };
  NodeAssert.equal((await send(androidEvent)).status, 204);
  const { message } = JSON.parse(calls.at(-1).body);
  NodeAssert.equal(message.notification, undefined);
  NodeAssert.deepEqual(message.data, {
    eventId: androidEvent.eventId,
    environmentId: "mini",
    kind: "usageReset",
    ...rich,
    provider: "Codex",
    window: "Weekly",
  });
});

NodeTest.test("ordinary completed turns keep generic copy without previews", async (t) => {
  const { send, calls } = fixture(t, apple, () => new Response());
  for (const format of [{}, { ...rich, runId, eventId: "1".repeat(64) }]) {
    NodeAssert.equal((await send({ ...ios, ...format, kind: "completed" })).status, 204);
    NodeAssert.equal(JSON.parse(calls.at(-1).body).aps.alert.body, "An agent finished a turn.");
  }
});

function watchFixture(t, platform) {
  const time = 1800000000000;
  t.mock.method(Date, "now", () => time);
  return {
    eventId: "b".repeat(64),
    deviceId: "d".repeat(64),
    kind: "tagWatch",
    environmentId: "mini",
    time: String(time),
    mode: "update",
    platform,
    token: platform === "ios" ? ios.token : android.token,
    body: JSON.stringify({
      active: 1,
      attention: 1,
      done: 0,
      rows: [{ threadId: "t1", phase: "waiting_for_input" }],
    }),
  };
}
NodeTest.test(
  "tag watch combines hosts, drops ended work and never creates an Android question alert",
  async (t) => {
    const { send, calls, evict } = fixture(t, google, (url) =>
      url === oauth ? Response.json({ access_token: "test", expires_in: 3600 }) : new Response(),
    );
    const event = watchFixture(t, "android");
    NodeAssert.equal((await send({ ...event, body: "{}" })).status, 400);
    NodeAssert.equal((await send(event)).status, 204);
    const next = {
      ...event,
      environmentId: "other",
      eventId: "c".repeat(64),
      body: JSON.stringify({
        active: 1,
        attention: 0,
        done: 0,
        rows: [{ threadId: "t2", phase: "running", tag: "release", title: "Build" }],
      }),
    };
    NodeAssert.equal((await send(next)).status, 204);
    const { message } = JSON.parse(calls.at(-1).body);
    NodeAssert.equal(message.notification, undefined);
    NodeAssert.equal(message.android.notification, undefined);
    NodeAssert.equal(message.data.activity_active_count, "2");
    NodeAssert.equal(message.data.activity_attention_count, "1");
    NodeAssert.equal(message.data.activity_path, "/threads/mini/t1");
    NodeAssert.equal(message.data.activity_line_1, "Working\tBuild\t#release");
    evict();
    NodeAssert.equal(
      (
        await send({
          ...event,
          eventId: "a".repeat(64),
          body: JSON.stringify({ active: 0, attention: 0, done: 0, rows: [] }),
        })
      ).status,
      204,
    );
    const remaining = JSON.parse(calls.at(-1).body).message.data;
    NodeAssert.equal(remaining.activity_active_count, "1");
    NodeAssert.equal(remaining.activity_line_0, "Working\tBuild\t#release");
  },
);
NodeTest.test("ActivityKit starts once, updates silently and ends without an alert", async (t) => {
  const { send, calls } = fixture(t, apple, () => new Response());
  const event = watchFixture(t, "ios");
  for (const [i, mode] of ["start", "start", "update", "end"].entries()) {
    const end = mode === "end";
    NodeAssert.equal(
      (
        await send({
          ...event,
          eventId: String(i).repeat(64),
          mode: end ? "update" : mode,
          body: end ? JSON.stringify({ active: 0, attention: 0, done: 1, rows: [] }) : event.body,
        })
      ).status,
      204,
    );
  }
  NodeAssert.deepEqual(
    calls.map((c) => JSON.parse(c.body).aps.event),
    ["start", "update", "end"],
  );
  for (const call of calls) {
    NodeAssert.equal(call.headers["apns-push-type"], "liveactivity");
    const { aps } = JSON.parse(call.body);
    if (aps.event === "start") {
      NodeAssert.deepEqual(aps.alert, { title: "Ultra", body: "Watching tagged threads" });
      NodeAssert.equal(aps["interruption-level"], "passive");
    } else NodeAssert.equal(aps.alert, undefined);
    NodeAssert.equal(aps.sound, undefined);
    NodeAssert.equal(aps["content-state"].name, "AgentActivity");
  }
});

NodeTest.test("concurrent hosts start only one Live Activity per phone", async (t) => {
  const { send, calls } = fixture(t, apple, () => new Response());
  const event = { ...watchFixture(t, "ios"), mode: "start" };
  const responses = await Promise.all([
    send(event),
    send({ ...event, environmentId: "other", eventId: "f".repeat(64) }),
  ]);
  NodeAssert.deepEqual(
    responses.map((response) => response.status),
    [204, 204],
  );
  NodeAssert.equal(calls.length, 1);
});

NodeTest.test(
  "thread alerts share one slot, stay silent unless needed and clear in the background",
  async (t) => {
    const at = "1798141774843";
    const run = { rich: "1", groupId: "c".repeat(64), runId: "d".repeat(64), at };
    const alert = (base, extra) => ({ ...base, ...run, kind: "completed", ...extra });
    const phone = fixture(t, apple, () => new Response());
    const id = (n) => ({ eventId: String(n).repeat(64) });
    for (const event of [
      alert(ios, { ...id(1), threadTitle: "Model Routing", detail: "Merged." }),
      alert(ios, {
        ...id(2),
        threadTitle: "Garden plan",
        detail: "Please sign in.",
        attention: "1",
      }),
      alert(ios, { ...id(3), runId: "e".repeat(64) }),
      alert(ios, { ...id(4), threadId: "thread-2" }),
    ])
      NodeAssert.equal((await phone.send(event)).status, 204);
    const bodies = phone.calls.map((call) => JSON.parse(call.body));
    NodeAssert.deepEqual(bodies[0].aps.alert, { title: "Done · Model Routing", body: "Merged." });
    NodeAssert.equal(bodies[0].aps["interruption-level"], "passive");
    NodeAssert.equal(bodies[0].aps.sound, undefined);
    NodeAssert.equal(bodies[0].body.threadTitle, undefined);
    NodeAssert.equal(bodies[0].body.at, at);
    NodeAssert.deepEqual(bodies[1].aps.alert, {
      title: "Needs you · Garden plan",
      body: "Please sign in.",
    });
    NodeAssert.equal(bodies[1].aps.sound, "default");
    NodeAssert.equal(bodies[2].aps.alert.title, "Task completed");
    const slots = phone.calls.map((call) => call.headers["apns-collapse-id"]);
    const slot = (threadId) =>
      NodeCrypto.createHash("sha256")
        .update(JSON.stringify([ios.environmentId, threadId]))
        .digest("hex");
    const first = slot(ios.threadId);
    NodeAssert.deepEqual(slots, [first, first, first, slot("thread-2")]);

    const clear = {
      ...id(5),
      environmentId: "env",
      threadId: "thread",
      kind: "clear",
      rich: "1",
      at,
    };
    const read = { ...clear, platform: "ios", token: ios.token };
    NodeAssert.equal((await phone.send(read)).status, 204);
    const silent = phone.calls.at(-1);
    NodeAssert.equal(silent.headers["apns-push-type"], "background");
    NodeAssert.equal(silent.headers["apns-priority"], "5");
    NodeAssert.deepEqual(JSON.parse(silent.body), {
      aps: { "content-available": 1 },
      body: { kind: "clear", environmentId: "env", threadId: "thread", at },
    });
    for (const bad of [
      { ...read, detail: "x" },
      { ...read, at: "soon" },
      alert(ios, { ...id(6), attention: "1", kind: "failed" }),
      alert(ios, { ...id(6), at: undefined, attention: "1" }),
    ])
      NodeAssert.equal((await phone.send(bad)).status, 400);
  },
);

NodeTest.test("Android clears are data only", async (t) => {
  const { send, calls } = fixture(t, google, (url) =>
    url === oauth ? Response.json({ access_token: "access", expires_in: 3600 }) : new Response(),
  );
  const clear = {
    ...data,
    kind: "clear",
    rich: "1",
    at: "1798141774843",
    platform: "android",
    token: android.token,
  };
  NodeAssert.equal((await send(clear)).status, 204);
  const { message } = JSON.parse(calls.at(-1).body);
  NodeAssert.equal(message.notification, undefined);
  NodeAssert.deepEqual(message.android, { priority: "normal", ttl: "86400s" });
  NodeAssert.deepEqual(message.data, { ...data, kind: "clear", rich: "1", at: "1798141774843" });
});

NodeTest.test("a Live Activity outlives eviction and ends once every host is idle", async (t) => {
  let provider;
  const { send, calls, evict } = fixture(t, apple, () => new Response(null, { status: provider }));
  const event = watchFixture(t, "ios");
  const other = { environmentId: "other" };
  const idle = { body: JSON.stringify({ active: 0, attention: 0, done: 0, rows: [] }) };
  const late = { time: String(Number(event.time) - 1) };
  for (const [i, [patch, answer, status]] of [
    [{}, 200, 204],
    [{ ...other, ...idle }, 200, 204],
    [{ ...other, ...late }, 200, 204],
    [idle, 500, 503],
    [idle, 200, 204],
  ].entries()) {
    provider = answer;
    evict();
    const response = await send({ ...event, ...patch, eventId: String(i).repeat(64) });
    NodeAssert.equal(response.status, status);
  }
  NodeAssert.deepEqual(
    calls.map((call) => JSON.parse(call.body).aps.event),
    ["update", "update", "end", "end"],
  );
});

NodeTest.test("a host without the card's token updates and ends the card silently", async (t) => {
  let provider;
  const { send, calls, evict } = fixture(t, apple, () => new Response(null, { status: provider }));
  const event = watchFixture(t, "ios");
  const idle = JSON.stringify({ active: 0, attention: 0, done: 0, rows: [] });
  const steps = [
    ["mini", "update", 1, "working", 200, "204 update 1"],
    ["mini", "start", 0, "working", 200, "204 start 0"],
    ["mini", "update", 2, "working", 200, "204 update 2"],
    ["other", "start", 0, "working", 200, "204 update 2"],
    ["mini", "update", 2, "idle", 200, "204 update 2"],
    ["other", "report", 0, "working", 200, "204 update 2"],
    ["other", "report", 0, "idle", 200, "204 end 2"],
    ["mini", "update", 2, "working", 200, "204 update 2"],
    ["other", "report", 0, "working", 200, "204"],
    ["other", "start", 0, "working", 200, "204 start 0"],
    ["mini", "update", 3, "working", 200, "204 update 3"],
    ["other", "report", 0, "working", 410, "410 update 3"],
    ["other", "report", 0, "working", 200, "204"],
    ["other", "update", 4, "working", 200, "204 update 4"],
    ["mini", "update", 4, "idle", 200, "204 update 4"],
    ["other", "report", 0, "working", 200, "204"],
  ];
  const seen = [];
  for (const [i, [environmentId, mode, token, state, answer]] of steps.entries()) {
    provider = answer;
    calls.length = 0;
    evict();
    const { status } = await send({
      ...event,
      environmentId,
      mode,
      token: String(token).repeat(64),
      eventId: i.toString(16).repeat(64),
      body: state === "idle" ? idle : event.body,
    });
    const pushes = calls.map((call) => [JSON.parse(call.body).aps.event, call.url.at(-1)]);
    seen.push([status, ...pushes.flat()].join(" "));
  }
  NodeAssert.deepEqual(
    seen,
    steps.map((step) => step.at(-1)),
  );
});

NodeTest.test("watched titles leave storage five minutes after a host's last post", async (t) => {
  let provider;
  const { send, evict, storage, db } = fixture(
    t,
    apple,
    () => new Response(null, { status: provider }),
  );
  const event = watchFixture(t, "ios");
  const start = Number(event.time);
  for (const [i, [time, answer, status]] of [
    [start, 410, 410],
    [start + 120000, 200, 204],
  ].entries()) {
    provider = answer;
    Date.now.mock.mockImplementation(() => time);
    const post = { ...event, time: String(time), eventId: String(i).repeat(64) };
    NodeAssert.equal((await send(post)).status, status);
  }
  for (const [deadline, remaining] of [
    [start + 300000, 1],
    [start + 420000, 0],
  ]) {
    NodeAssert.equal(await storage.getAlarm(), deadline);
    Date.now.mock.mockImplementation(() => deadline);
    await evict().alarm();
    for (const table of ["watches", "activities"])
      NodeAssert.equal(db.prepare("SELECT count(*) AS total FROM " + table).get().total, remaining);
  }
});
