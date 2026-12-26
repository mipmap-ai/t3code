import * as NodeAssert from "node:assert/strict";
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import { nextScheduledRunMs, validateSchedule } from "./schedule.mjs";
import {
  MAX_DEDUPE_EXPANSION_BYTES,
  resolveReplayKey,
  retainAllowedQuery,
  sha256Hex,
  verifyHmacSignature,
} from "./webhook.mjs";
import worker, { BotControlPlane, parseHostsConfig } from "./worker.mjs";

const SECRET_A = "a".repeat(32);
const SECRET_B = "b".repeat(32);
const SECRET_C = "c".repeat(32);

function fixture(t, initialNow = Date.parse("2026-07-01T12:00:00.000Z"), options) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = initialNow;
  let alarmAt = null;
  let randomSeq = 0;
  let txDepth = 0;
  let sqlCount = 0;

  const storage = {
    sql: {
      exec(query, ...args) {
        sqlCount += 1;
        const stmt = db.prepare(query);
        const rows = stmt.all(...args);
        return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
      },
    },
    transactionSync(fn) {
      const savepoint = txDepth > 0 ? `sp_${txDepth}` : null;
      txDepth += 1;
      db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        return res;
      } catch (err) {
        db.exec(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}` : "ROLLBACK");
        if (savepoint) db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
    getAlarm: async () => alarmAt,
    setAlarm: async (deadline) => {
      alarmAt = deadline;
    },
  };

  const defaultHosts = {
    "host-a": { secret: SECRET_A, allowedExecutors: ["host-b"] },
    "host-b": { secret: SECRET_B },
    "host-c": { secret: SECRET_C },
  };
  let hostsJson = JSON.stringify(options?.hosts ?? defaultHosts);

  const planeEnv = { ULTRA_BOTS_HOSTS_JSON: hostsJson };
  const plane = new BotControlPlane({ storage }, planeEnv, {
    now: () => now,
    limits: options?.limits,
    randomHex: (bytes) => {
      randomSeq += 1;
      return NodeCrypto.createHash("sha256")
        .update(`seed:${randomSeq}`)
        .digest("hex")
        .slice(0, bytes * 2);
    },
  });

  const env = {
    ULTRA_BOTS_HOSTS_JSON: hostsJson,
    BOT_CONTROL_PLANE: {
      idFromName: (name) => name,
      get: () => ({ fetch: (url, init) => plane.fetch(new Request(url, init)) }),
    },
  };

  const setHosts = (nextHosts) => {
    hostsJson = typeof nextHosts === "string" ? nextHosts : JSON.stringify(nextHosts);
    planeEnv.ULTRA_BOTS_HOSTS_JSON = hostsJson;
    env.ULTRA_BOTS_HOSTS_JSON = hostsJson;
  };

  const hostPost = (path, hostId, secret, body) =>
    worker.fetch(
      new Request(`https://bots.example${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ultra-host-id": hostId,
          authorization: `Bearer ${secret}`,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
    );

  const hostGet = (path, hostId, secret) =>
    worker.fetch(
      new Request(`https://bots.example${path}`, {
        method: "GET",
        headers: {
          "x-ultra-host-id": hostId,
          authorization: `Bearer ${secret}`,
        },
      }),
      env,
    );

  const webhookCall = (taskId, token, init = {}) =>
    worker.fetch(
      new Request(
        `https://bots.example/v1/hooks/${encodeURIComponent(taskId)}/${encodeURIComponent(token)}${init.query ? `?${init.query}` : ""}`,
        {
          method: init.method ?? "POST",
          headers: init.headers,
          body: init.body,
        },
      ),
      env,
    );

  return {
    db,
    env,
    plane,
    hostPost,
    hostGet,
    webhookCall,
    setHosts,
    getSqlCount: () => sqlCount,
    resetSqlCount: () => {
      sqlCount = 0;
    },
    getNow: () => now,
    setNow: (value) => {
      now = value;
    },
    advanceBy: (ms) => {
      now += ms;
    },
    getAlarm: () => alarmAt,
  };
}

NodeTest.test(
  "fails closed on unauthenticated, malformed, or privileged host payloads",
  async (t) => {
    const { env, hostPost, hostGet } = fixture(t);

    const health = await worker.fetch(new Request("https://bots.example/healthz"), env);
    NodeAssert.equal(health.status, 200);
    NodeAssert.deepEqual(await health.json(), { ok: true });

    // Wrong host secret or cross-host secret fails closed.
    NodeAssert.equal((await hostGet("/v1/hosts/status", "host-a", SECRET_B)).status, 401);
    NodeAssert.equal((await hostGet("/v1/hosts/status", "host-unknown", SECRET_A)).status, 401);
    NodeAssert.equal((await hostPost("/v1/hosts/poll", "host-a", "short", {})).status, 401);

    // Missing or weak ULTRA_BOTS_HOSTS_JSON fails closed.
    const brokenEnv = {
      ...env,
      ULTRA_BOTS_HOSTS_JSON: JSON.stringify({ "host-a": { secret: "weak" } }),
    };
    const brokenRes = await worker.fetch(
      new Request("https://bots.example/v1/hosts/status", {
        headers: { "x-ultra-host-id": "host-a", authorization: "Bearer weak" },
      }),
      brokenEnv,
    );
    NodeAssert.equal(brokenRes.status, 401);

    // Privileged / unexpected fields rejected strictly on sync.
    for (const badBot of [
      { botId: "bot:1", name: "Bad", enabled: true, cloudMode: "pinned", instructions: "rm -rf /" },
      {
        botId: "bot:1",
        name: "Bad",
        enabled: true,
        cloudMode: "pinned",
        runtimeMode: "full-access",
      },
      { botId: "bot:1", name: "Bad", enabled: true, cloudMode: "pinned", skills: ["shell"] },
      { botId: "bot:1", name: "Bad", enabled: true, cloudMode: "pinned", credentials: "secret" },
    ]) {
      const res = await hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [badBot],
        triggers: [],
      });
      NodeAssert.equal(res.status, 400);
    }

    // Trigger with unexpected command field rejected.
    const badTrigger = await hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:1", name: "Ok", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:1",
          botId: "bot:1",
          title: "Bad",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          gateScript: "echo pwned",
        },
      ],
    });
    NodeAssert.equal(badTrigger.status, 400);
  },
);

NodeTest.test(
  "schedules interval, once, and fixed local calendar including DST fall-back and spring-forward",
  async (t) => {
    // Direct DST verification matching Ultra Schedule.test.ts fall-back cases.
    const fallBackSchedule = { type: "fixed_time", timeOfDay: "01:30" };
    NodeAssert.equal(
      new Date(
        nextScheduledRunMs(
          fallBackSchedule,
          "America/New_York",
          Date.parse("2026-11-01T05:00:00.000Z"),
        ),
      ).toISOString(),
      "2026-11-01T05:30:00.000Z",
    );
    // Once past the first 01:30 EDT (05:30Z), must NOT fire again at 01:30 EST (06:30Z); jumps to Nov 2.
    NodeAssert.equal(
      new Date(
        nextScheduledRunMs(
          fallBackSchedule,
          "America/New_York",
          Date.parse("2026-11-01T05:31:00.000Z"),
        ),
      ).toISOString(),
      "2026-11-02T06:30:00.000Z",
    );
    NodeAssert.equal(
      new Date(
        nextScheduledRunMs(
          fallBackSchedule,
          "America/New_York",
          Date.parse("2026-11-01T06:00:00.000Z"),
        ),
      ).toISOString(),
      "2026-11-02T06:30:00.000Z",
    );
    // Spring-forward gap (02:30 on 2026-03-08 America/New_York shifts to 03:30 EDT = 07:30Z).
    NodeAssert.equal(
      new Date(
        nextScheduledRunMs(
          { type: "fixed_time", timeOfDay: "02:30" },
          "America/New_York",
          Date.parse("2026-03-08T06:00:00.000Z"),
        ),
      ).toISOString(),
      "2026-03-08T07:30:00.000Z",
    );
    // Weekday skipping: 2026-07-01 is Wednesday (3); next Monday (1) at 09:00 UTC is 2026-07-06.
    NodeAssert.equal(
      new Date(
        nextScheduledRunMs(
          { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
          "UTC",
          Date.parse("2026-07-01T12:00:00.000Z"),
        ),
      ).toISOString(),
      "2026-07-06T09:00:00.000Z",
    );

    // Full DO scheduling lifecycle for interval + once + fixed_time.
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"));
    const syncRes = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "America/New_York",
      bots: [{ botId: "bot:sched", name: "Scheduler", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:int",
          botId: "bot:sched",
          title: "Every minute",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
        {
          taskId: "task:once",
          botId: "bot:sched",
          title: "One shot",
          enabled: true,
          schedule: { type: "once", runAt: "2026-07-01T12:02:00.000Z" },
        },
        {
          taskId: "task:fixed",
          botId: "bot:sched",
          title: "Morning NY",
          enabled: true,
          timeZone: "America/New_York",
          schedule: { type: "fixed_time", timeOfDay: "08:05" },
        },
      ],
    });
    NodeAssert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    NodeAssert.equal(
      syncData.triggers.find((x) => x.taskId === "task:fixed").nextRunAt,
      "2026-07-01T12:05:00.000Z",
    );

    // Nothing due yet at T+0.
    let poll = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: ["bot:sched"],
        eligibleTaskIds: ["task:int", "task:once", "task:fixed"],
      })
    ).json();
    NodeAssert.equal(poll.dispatches.length, 0);

    // Advance 3 minutes while host is offline -> interval coalesces to 1 pending, once fires once.
    fx.advanceBy(60_000);
    await fx.plane.alarm();
    fx.advanceBy(60_000);
    await fx.plane.alarm();
    fx.advanceBy(60_000);
    await fx.plane.alarm();

    poll = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: ["bot:sched"],
        eligibleTaskIds: ["task:int", "task:once", "task:fixed"],
      })
    ).json();
    NodeAssert.deepEqual(poll.dispatches.map((d) => d.taskId).sort(), ["task:int", "task:once"]);
    // Ack both; verify idempotent repeat ack.
    for (const d of poll.dispatches) {
      const ack1 = await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
        dispatchId: d.dispatchId,
        leaseToken: d.leaseToken,
        outcome: "succeeded",
      });
      NodeAssert.equal(ack1.status, 200);
      const ack2 = await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
        dispatchId: d.dispatchId,
        leaseToken: d.leaseToken,
        outcome: "succeeded",
      });
      NodeAssert.equal(ack2.status, 200);
    }

    // Advance to 12:05Z (08:05 America/New_York) -> fixed_time fires once; once does NOT fire again.
    fx.setNow(Date.parse("2026-07-01T12:05:00.000Z"));
    await fx.plane.alarm();
    poll = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: ["bot:sched"],
        eligibleTaskIds: ["task:int", "task:once", "task:fixed"],
      })
    ).json();
    NodeAssert.ok(poll.dispatches.some((d) => d.taskId === "task:fixed"));
    NodeAssert.ok(!poll.dispatches.some((d) => d.taskId === "task:once"));
  },
);

NodeTest.test(
  "enforces pinned isolation, any failover, lease renewal, nack, and expired lease recovery",
  async (t) => {
    const fx = fixture(t);

    // Host A registers one pinned bot and one 'any' bot.
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [
        { botId: "bot:pinned", name: "Pinned A", enabled: true, cloudMode: "pinned" },
        { botId: "bot:any", name: "Shared Pool", enabled: true, cloudMode: "any" },
      ],
      triggers: [
        {
          taskId: "task:pinned",
          botId: "bot:pinned",
          title: "Pinned timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
        {
          taskId: "task:any",
          botId: "bot:any",
          title: "Any timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });

    // Host B tries to hijack Host A's pinned bot -> rejected, and joins the 'any' bot.
    const syncB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        environmentId: "env-b",
        timeZone: "UTC",
        bots: [
          { botId: "bot:pinned", name: "Hijack", enabled: false, cloudMode: "pinned" },
          { botId: "bot:any", name: "Shared Pool", enabled: true, cloudMode: "any" },
        ],
        triggers: [
          {
            taskId: "task:any",
            botId: "bot:any",
            title: "Any timer",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(syncB.rejectedBotIds, ["bot:pinned"]);

    // Host B status never sees Host A's pinned bot.
    const statusB = await (await fx.hostGet("/v1/hosts/status", "host-b", SECRET_B)).json();
    NodeAssert.deepEqual(
      statusB.bots.map((b) => b.botId),
      ["bot:any"],
    );

    // Advance 1 minute -> both triggers due.
    fx.advanceBy(60_000);
    await fx.plane.alarm();

    // Host B polls for both IDs -> can ONLY claim task:any, NEVER task:pinned!
    const pollB = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:pinned", "bot:any"],
        eligibleTaskIds: ["task:pinned", "task:any"],
        leaseMs: 30_000,
      })
    ).json();
    NodeAssert.deepEqual(
      pollB.dispatches.map((d) => d.taskId),
      ["task:any"],
    );
    const leaseB = pollB.dispatches[0];

    // Host A cannot ack Host B's lease.
    const stolenAck = await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
      dispatchId: leaseB.dispatchId,
      leaseToken: leaseB.leaseToken,
      outcome: "succeeded",
    });
    NodeAssert.equal(stolenAck.status, 409);

    // Host B renews its lease once, then disconnects past lease expiry.
    const renew = await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
      dispatchId: leaseB.dispatchId,
      leaseToken: leaseB.leaseToken,
      leaseMs: 30_000,
    });
    NodeAssert.equal(renew.status, 200);

    // Advance past lease expiry -> lease reclaimed -> Host A claims BOTH task:pinned and recovered task:any!
    fx.advanceBy(31_000);
    await fx.plane.alarm();

    const pollA = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: ["bot:pinned", "bot:any"],
        eligibleTaskIds: ["task:pinned", "task:any"],
        leaseMs: 30_000,
      })
    ).json();
    NodeAssert.deepEqual(pollA.dispatches.map((d) => d.taskId).sort(), ["task:any", "task:pinned"]);
    const recoveredAny = pollA.dispatches.find((d) => d.taskId === "task:any");
    NodeAssert.equal(recoveredAny.attempt, 2);

    // Stale Host B trying to ack after Host A reclaimed fails with 409.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: leaseB.dispatchId,
          leaseToken: leaseB.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      409,
    );

    // Retryable nack puts dispatch back in pending after retryAfterMs.
    const nackA = await fx.hostPost("/v1/hosts/nack", "host-a", SECRET_A, {
      dispatchId: recoveredAny.dispatchId,
      leaseToken: recoveredAny.leaseToken,
      retryable: true,
      retryAfterMs: 5000,
      error: "Temporary local busy",
    });
    NodeAssert.equal(nackA.status, 200);
    fx.advanceBy(6000);
    const declinedRetry = await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
      eligibleBotIds: ["bot:any"],
      eligibleTaskIds: ["task:any"],
    });
    NodeAssert.deepEqual((await declinedRetry.json()).dispatches, []);
    const rePollB = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:any"],
        eligibleTaskIds: ["task:any"],
      })
    ).json();
    NodeAssert.equal(rePollB.dispatches.length, 1);
    NodeAssert.equal(rePollB.dispatches[0].attempt, 3);
  },
);

NodeTest.test(
  "buffers authenticated webhooks offline, enforces HMAC/filters/dedupe, and never exposes webhook credentials",
  async (t) => {
    const fx = fixture(t);
    const tokenA = "tok_" + "1".repeat(32);
    const tokenB = "tok_" + "2".repeat(32);
    const signingSecret = "whsec_super_secret_key_for_hmac";

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [{ botId: "bot:hook", name: "Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:hook",
          botId: "bot:hook",
          title: "GitHub Hook",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
            maxDeliveryAgeMinutes: 60,
            dedupe: { replayKey: "{{body.delivery}}" },
            filters: [{ path: "body.action", op: "in", value: ["opened", "synchronize"] }],
          },
          webhookToken: tokenA,
          webhookSecret: signingSecret,
          webhookSecretChanged: true,
        },
      ],
    });

    // Secondary 'any' host syncing its own freshly minted local token must NOT overwrite cloud token hash!
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      environmentId: "env-b",
      timeZone: "UTC",
      bots: [{ botId: "bot:hook", name: "Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:hook",
          botId: "bot:hook",
          title: "GitHub Hook",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
            maxDeliveryAgeMinutes: 60,
            dedupe: { replayKey: "{{body.delivery}}" },
            filters: [{ path: "body.action", op: "in", value: ["opened", "synchronize"] }],
          },
          webhookToken: tokenB,
        },
      ],
    });

    // Raw token never stored in SQLite and never returned in status.
    const [storedRow] = fx.db
      .prepare("SELECT webhook_token_hash FROM triggers WHERE task_id = ?")
      .all("task:hook");
    NodeAssert.notEqual(storedRow.webhook_token_hash, tokenA);
    const statusText = await (await fx.hostGet("/v1/hosts/status", "host-a", SECRET_A)).text();
    NodeAssert.ok(!statusText.includes(tokenA));
    NodeAssert.ok(!statusText.includes(signingSecret));

    // Wrong token or unknown task both return 404.
    NodeAssert.equal((await fx.webhookCall("task:hook", tokenB, { body: "{}" })).status, 404);
    NodeAssert.equal((await fx.webhookCall("task:missing", tokenA, { body: "{}" })).status, 404);
    // HEAD returns 405.
    NodeAssert.equal((await fx.webhookCall("task:hook", tokenA, { method: "HEAD" })).status, 405);

    const sign = (body) =>
      "sha256=" + NodeCrypto.createHmac("sha256", signingSecret).update(body).digest("hex");

    // Bad HMAC rejected with 401 before buffering.
    const body1 = JSON.stringify({ delivery: "d-1", action: "opened", pr: 42 });
    NodeAssert.equal(
      (
        await fx.webhookCall("task:hook", tokenA, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": "sha256=" + "0".repeat(64),
          },
          body: body1,
        })
      ).status,
      401,
    );

    // Filtered action returns 202 filtered and does not buffer.
    const filteredBody = JSON.stringify({ delivery: "d-skip", action: "closed" });
    const filteredRes = await fx.webhookCall("task:hook", tokenA, {
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(filteredBody) },
      body: filteredBody,
    });
    NodeAssert.equal(filteredRes.status, 202);
    NodeAssert.equal(filteredRes.headers.get("x-t3-hook-outcome"), "filtered");

    // Valid signed webhook accepted & buffered offline (strip cookie header!).
    const okRes = await fx.webhookCall("task:hook", tokenA, {
      headers: {
        "content-type": "application/json",
        cookie: "session=secret",
        "x-hub-signature-256": sign(body1),
      },
      body: body1,
      query: "source=gh",
    });
    NodeAssert.equal(okRes.status, 202);
    const okJson = await okRes.json();
    NodeAssert.equal(okJson.buffered, true);

    // Replay with same delivery key returns 202 duplicate and does not buffer a second copy.
    const dupRes = await fx.webhookCall("task:hook", tokenA, {
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body1) },
      body: body1,
    });
    NodeAssert.equal(dupRes.status, 202);
    NodeAssert.equal(dupRes.headers.get("x-t3-hook-outcome"), "duplicate");

    // Host B comes online 30 minutes later (within maxDeliveryAgeMinutes=60) and claims buffered webhook!
    fx.advanceBy(30 * 60_000);
    const pollB = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:hook"],
        eligibleTaskIds: ["task:hook"],
      })
    ).json();
    NodeAssert.equal(pollB.dispatches.length, 1);
    const wh = pollB.dispatches[0];
    NodeAssert.equal(wh.kind, "webhook");
    NodeAssert.equal(wh.webhook.signatureVerified, true);
    NodeAssert.equal(wh.webhook.headers.cookie, undefined);
    NodeAssert.equal(wh.webhook.query, "source=gh");
    NodeAssert.equal(
      NodeBuffer.Buffer.from(wh.webhook.bodyBase64, "base64").toString("utf8"),
      body1,
    );

    // Ack clears payload_json from durable storage.
    await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
      dispatchId: wh.dispatchId,
      leaseToken: wh.leaseToken,
      outcome: "succeeded",
    });
    const [ackedRow] = fx.db
      .prepare("SELECT status, payload_json FROM dispatches WHERE dispatch_id = ?")
      .all(wh.dispatchId);
    NodeAssert.equal(ackedRow.status, "acked");
    NodeAssert.equal(ackedRow.payload_json, null);

    // Expired offline webhook (held > maxDeliveryAgeMinutes) expires cleanly and is never claimed.
    const body2 = JSON.stringify({ delivery: "d-2", action: "synchronize" });
    const ok2 = await fx.webhookCall("task:hook", tokenA, {
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body2) },
      body: body2,
    });
    NodeAssert.equal(ok2.status, 202);
    fx.advanceBy(61 * 60_000);
    const pollAfterExpiry = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:hook"],
        eligibleTaskIds: ["task:hook"],
      })
    ).json();
    NodeAssert.equal(pollAfterExpiry.dispatches.length, 0);

    // Explicit token rotation invalidates old token and activates new token.
    const rotatedToken = "tok_" + "9".repeat(32);
    const rotateRes = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [{ botId: "bot:hook", name: "Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:hook",
          botId: "bot:hook",
          title: "GitHub Hook",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
            maxDeliveryAgeMinutes: 60,
            dedupe: { replayKey: "{{body.delivery}}" },
            filters: [{ path: "body.action", op: "in", value: ["opened", "synchronize"] }],
          },
          webhookToken: rotatedToken,
          webhookTokenRotated: true,
        },
      ],
    });
    NodeAssert.equal(rotateRes.status, 200);
    const body3 = JSON.stringify({ delivery: "d-3", action: "opened" });
    NodeAssert.equal(
      (
        await fx.webhookCall("task:hook", tokenA, {
          headers: { "content-type": "application/json", "x-hub-signature-256": sign(body3) },
          body: body3,
        })
      ).status,
      404,
    );
    NodeAssert.equal(
      (
        await fx.webhookCall("task:hook", rotatedToken, {
          headers: { "content-type": "application/json", "x-hub-signature-256": sign(body3) },
          body: body3,
        })
      ).status,
      202,
    );
  },
);

NodeTest.test(
  "enforces webhook buffer cap, rate limit, body cap, and safe unlinking across hosts",
  async (t) => {
    const fx = fixture(t);
    const token = "tok_" + "c".repeat(32);
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [
        { botId: "bot:cap", name: "Cap", enabled: true, cloudMode: "any" },
        { botId: "bot:pin", name: "Pin", enabled: true, cloudMode: "pinned" },
      ],
      triggers: [
        {
          taskId: "task:cap",
          botId: "bot:cap",
          title: "Cap Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: token,
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      environmentId: "env-b",
      timeZone: "UTC",
      bots: [{ botId: "bot:cap", name: "Cap", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:cap",
          botId: "bot:cap",
          title: "Cap Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
        },
      ],
    });

    // Oversized body fails with 413 before reaching DO.
    const huge = await fx.webhookCall("task:cap", token, {
      headers: { "content-type": "text/plain" },
      body: "x".repeat(1024 * 1024 + 1),
    });
    NodeAssert.equal(huge.status, 413);

    // Offline buffer caps at 50 pending deliveries per task.
    for (let i = 0; i < 50; i += 1) {
      const res = await fx.webhookCall("task:cap", token, { body: JSON.stringify({ i }) });
      NodeAssert.equal(res.status, 202);
    }
    const full = await fx.webhookCall("task:cap", token, { body: JSON.stringify({ i: 50 }) });
    NodeAssert.equal(full.status, 429);
    NodeAssert.equal(full.headers.get("x-t3-hook-outcome"), "queue_full");

    // Unlinking Host B from 'any' bot keeps the bot alive for Host A; unlinking Host A's pinned bot deletes it.
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      environmentId: "env-b",
      timeZone: "UTC",
      bots: [],
      triggers: [],
      unlinkedBotIds: ["bot:cap"],
    });
    const statusA = await (await fx.hostGet("/v1/hosts/status", "host-a", SECRET_A)).json();
    NodeAssert.deepEqual(
      statusA.bots.map((b) => b.botId),
      ["bot:cap", "bot:pin"],
    );

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [{ botId: "bot:cap", name: "Cap", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:cap",
          botId: "bot:cap",
          title: "Cap Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
        },
      ],
      unlinkedBotIds: ["bot:pin"],
    });
    const statusA2 = await (await fx.hostGet("/v1/hosts/status", "host-a", SECRET_A)).json();
    NodeAssert.deepEqual(
      statusA2.bots.map((b) => b.botId),
      ["bot:cap"],
    );
  },
);

NodeTest.test(
  "enforces owner-only shared edits and rejects incompatible secondary inventory (Findings 1 & 2)",
  async (t) => {
    const fx = fixture(t);
    const tokenA = "tok_" + "a".repeat(32);
    const tokenB = "tok_" + "b".repeat(32);
    const secretA = "whsec_owner_only_secret";

    const webhookSchedule = {
      type: "webhook",
      signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      maxDeliveryAgeMinutes: 60,
      dedupe: { replayKey: "{{body.id}}" },
      filters: [{ path: "body.action", op: "equals", value: "opened" }],
    };

    // Owner (Host A) registers shared 'any' bot with signed webhook trigger.
    const syncA = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [{ botId: "bot:shared", name: "Owner Name", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:shared-hook",
          botId: "bot:shared",
          title: "Owner Hook",
          enabled: true,
          schedule: webhookSchedule,
          webhookToken: tokenA,
          webhookSecret: secretA,
          webhookSecretChanged: true,
        },
      ],
    });
    NodeAssert.equal(syncA.status, 200);

    // Host C never synced -> poll with IDs MUST NOT claim work, status MUST NOT leak bot:shared.
    const body1 = JSON.stringify({ id: "e-1", action: "opened" });
    const sig1 = "sha256=" + NodeCrypto.createHmac("sha256", secretA).update(body1).digest("hex");
    NodeAssert.equal(
      (
        await fx.webhookCall("task:shared-hook", tokenA, {
          headers: { "content-type": "application/json", "x-hub-signature-256": sig1 },
          body: body1,
        })
      ).status,
      202,
    );
    const pollC = await (
      await fx.hostPost("/v1/hosts/poll", "host-c", SECRET_C, {
        eligibleBotIds: ["bot:shared"],
        eligibleTaskIds: ["task:shared-hook"],
      })
    ).json();
    NodeAssert.equal(pollC.dispatches.length, 0);
    const statusC = await (await fx.hostGet("/v1/hosts/status", "host-c", SECRET_C)).json();
    NodeAssert.deepEqual(statusC.bots, []);
    NodeAssert.equal(statusC.queue.pending, 0);

    // Secondary (Host B) attempts to:
    // 1) hijack cloudMode to pinned -> rejected
    // 2) downgrade signature to null, remove webhookSecret, drop filters, rotate token, create new trigger -> rejected
    const hijackMode = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:shared", name: "Hijack", enabled: false, cloudMode: "pinned" }],
        triggers: [],
      })
    ).json();
    NodeAssert.deepEqual(hijackMode.rejectedBotIds, ["bot:shared"]);

    const downgradeAttempt = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:shared", name: "Renamed By B", enabled: false, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:shared-hook",
            botId: "bot:shared",
            title: "Downgraded",
            enabled: false,
            schedule: { type: "webhook", signature: null },
            webhookToken: tokenB,
            webhookTokenRotated: true,
            webhookSecret: null,
            webhookSecretChanged: true,
          },
          {
            taskId: "task:injected-by-b",
            botId: "bot:shared",
            title: "Injected Trigger",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(downgradeAttempt.rejectedTaskIds.slice().sort(), [
      "task:injected-by-b",
      "task:shared-hook",
    ]);

    // Verify owner bot & trigger state are completely untouched (enabled=1, original name, signature, secret, token).
    const [botRow] = fx.db
      .prepare("SELECT name, enabled, cloud_mode, owner_host_id FROM bots WHERE bot_id = ?")
      .all("bot:shared");
    NodeAssert.equal(botRow.name, "Owner Name");
    NodeAssert.equal(botRow.enabled, 1);
    NodeAssert.equal(botRow.cloud_mode, "any");
    NodeAssert.equal(botRow.owner_host_id, "host-a");

    const [trigRow] = fx.db
      .prepare(
        "SELECT title, enabled, schedule_json, webhook_secret FROM triggers WHERE task_id = ?",
      )
      .all("task:shared-hook");
    NodeAssert.equal(trigRow.title, "Owner Hook");
    NodeAssert.equal(trigRow.enabled, 1);
    NodeAssert.equal(trigRow.webhook_secret, secretA);
    NodeAssert.equal(JSON.parse(trigRow.schedule_json).signature.header, "x-hub-signature-256");

    // Unsigned webhook still rejected with 401 and tokenB still 404.
    NodeAssert.equal(
      (await fx.webhookCall("task:shared-hook", tokenB, { body: body1 })).status,
      404,
    );
    NodeAssert.equal(
      (await fx.webhookCall("task:shared-hook", tokenA, { body: body1 })).status,
      401,
    );

    // Host B cannot poll the rejected trigger.
    const pollBRejected = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:shared"],
        eligibleTaskIds: ["task:shared-hook"],
      })
    ).json();
    NodeAssert.equal(pollBRejected.dispatches.length, 0);

    // Host B syncing compatible inventory with local enabled=false stays ineligible without disabling Host A.
    const syncBLocalPaused = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:shared", name: "Local Alias B", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:shared-hook",
            botId: "bot:shared",
            title: "Local Title B",
            enabled: false,
            schedule: webhookSchedule,
          },
        ],
      })
    ).json();
    NodeAssert.equal(syncBLocalPaused.rejectedTaskIds, undefined);
    const pollBPaused = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:shared"],
        eligibleTaskIds: ["task:shared-hook"],
      })
    ).json();
    NodeAssert.equal(pollBPaused.dispatches.length, 0);

    // Host B re-enables locally -> still requires poll inventory too.
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:shared", name: "Local Alias B", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:shared-hook",
          botId: "bot:shared",
          title: "Local Title B",
          enabled: true,
          schedule: webhookSchedule,
        },
      ],
    });
    const pollBOmitted = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:shared"],
        eligibleTaskIds: [],
      })
    ).json();
    NodeAssert.equal(pollBOmitted.dispatches.length, 0);

    // With both persisted compatibility AND poll inventory, Host B claims cleanly.
    const pollBOk = await (
      await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
        eligibleBotIds: ["bot:shared"],
        eligibleTaskIds: ["task:shared-hook"],
      })
    ).json();
    NodeAssert.equal(pollBOk.dispatches.length, 1);

    // Owner attempting to clear secret while signature remains required is rejected.
    const ownerClearSecret = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:shared", name: "Owner Name", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:shared-hook",
            botId: "bot:shared",
            title: "Owner Hook",
            enabled: true,
            schedule: webhookSchedule,
            webhookSecret: null,
            webhookSecretChanged: true,
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(ownerClearSecret.rejectedTaskIds, ["task:shared-hook"]);
  },
);

NodeTest.test(
  "validates lease deadlines and authority atomically, fences revoked leases, and authenticates repeated ACKs (Finding 3)",
  async (t) => {
    const fx = fixture(t);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [
        { botId: "bot:any", name: "Any", enabled: true, cloudMode: "any" },
        { botId: "bot:pin", name: "Pin", enabled: true, cloudMode: "pinned" },
      ],
      triggers: [
        {
          taskId: "task:any",
          botId: "bot:any",
          title: "Any",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
        {
          taskId: "task:pin",
          botId: "bot:pin",
          title: "Pin",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:any", name: "Any", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:any",
          botId: "bot:any",
          title: "Any",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
      ],
    });

    fx.advanceBy(300_000);
    await fx.plane.alarm();

    // 1) Expired lease CANNOT be renewed, acked, or nacked even before alarm runs!
    const claim1 = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:any"],
          eligibleTaskIds: ["task:any"],
          leaseMs: 30_000,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(claim1);

    fx.advanceBy(30_000); // exact deadline reached, NO alarm called
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
          dispatchId: claim1.dispatchId,
          leaseToken: claim1.leaseToken,
          leaseMs: 30_000,
        })
      ).status,
      409,
    );

    // Fencing on failed renew returned dispatch to pending; Host B re-claims, then expires and tries ack -> 409.
    const claim2 = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:any"],
          eligibleTaskIds: ["task:any"],
          leaseMs: 30_000,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.equal(claim2.dispatchId, claim1.dispatchId);
    NodeAssert.equal(claim2.attempt, 2);
    fx.advanceBy(30_001); // expired, NO alarm called
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: claim2.dispatchId,
          leaseToken: claim2.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      409,
    );

    // Re-claim again, expire, try nack -> 409.
    const claim3 = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:any"],
          eligibleTaskIds: ["task:any"],
          leaseMs: 30_000,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.equal(claim3.dispatchId, claim1.dispatchId);
    NodeAssert.equal(claim3.attempt, 3);
    fx.advanceBy(30_001);
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/nack", "host-b", SECRET_B, {
          dispatchId: claim3.dispatchId,
          leaseToken: claim3.leaseToken,
          retryable: true,
        })
      ).status,
      409,
    );

    // 2) Revoking authority fences active leases immediately: Owner switches bot:any -> pinned.
    const claim4 = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:any"],
          eligibleTaskIds: ["task:any"],
          leaseMs: 60_000,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.equal(claim4.dispatchId, claim1.dispatchId);
    NodeAssert.equal(claim4.attempt, 4);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [
        { botId: "bot:any", name: "Now Pinned", enabled: true, cloudMode: "pinned" },
        { botId: "bot:pin", name: "Pin", enabled: true, cloudMode: "pinned" },
      ],
      triggers: [
        {
          taskId: "task:any",
          botId: "bot:any",
          title: "Any",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
        {
          taskId: "task:pin",
          botId: "bot:pin",
          title: "Pin",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
      ],
    });

    // Host B's in-flight lease was fenced immediately (and bot is now pinned to A -> 404).
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
          dispatchId: claim4.dispatchId,
          leaseToken: claim4.leaseToken,
        })
      ).status,
      404,
    );
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: claim4.dispatchId,
          leaseToken: claim4.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      404,
    );

    // Host A immediately reclaims the fenced dispatch without waiting for lease expiry!
    const pollA = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:any", "bot:pin"],
          eligibleTaskIds: ["task:any", "task:pin"],
          leaseMs: 60_000,
        })
      ).json()
    ).dispatches;
    const anyOnA = pollA.find((d) => d.taskId === "task:any");
    const pinOnA = pollA.find((d) => d.taskId === "task:pin");
    NodeAssert.ok(anyOnA);
    NodeAssert.equal(anyOnA.dispatchId, claim1.dispatchId);
    NodeAssert.equal(anyOnA.attempt, 5);
    NodeAssert.ok(pinOnA);

    // 3) Authenticate repeated ACKs: valid repeat returns 200; wrong token or wrong host returns 409/404.
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [
        { botId: "bot:any", name: "Back to Any", enabled: true, cloudMode: "any" },
        { botId: "bot:pin", name: "Pin", enabled: true, cloudMode: "pinned" },
      ],
      triggers: [
        {
          taskId: "task:any",
          botId: "bot:any",
          title: "Any",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
        {
          taskId: "task:pin",
          botId: "bot:pin",
          title: "Pin",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
        },
      ],
    });

    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
          dispatchId: anyOnA.dispatchId,
          leaseToken: anyOnA.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      200,
    );
    // Authentic retry with same host & leaseToken succeeds.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
          dispatchId: anyOnA.dispatchId,
          leaseToken: anyOnA.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      200,
    );
    // Wrong lease token on acked dispatch fails with 409.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
          dispatchId: anyOnA.dispatchId,
          leaseToken: "f".repeat(48),
          outcome: "succeeded",
        })
      ).status,
      409,
    );
    // Different host (even with winning token or stale token) fails with 409 on 'any' bot.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: anyOnA.dispatchId,
          leaseToken: anyOnA.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      409,
    );
    // Different host on acked 'pinned' bot fails with 404.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
          dispatchId: pinOnA.dispatchId,
          leaseToken: pinOnA.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      200,
    );
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: pinOnA.dispatchId,
          leaseToken: pinOnA.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      404,
    );
  },
);

NodeTest.test(
  "checks webhook capacity before reserving replay key so 429 retries are not lost (Finding 4)",
  async (t) => {
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      limits: { webhookMaxBufferedPerTask: 2 },
    });
    const token = "tok_" + "r".repeat(32);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:rep", name: "Replay", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:rep",
          botId: "bot:rep",
          title: "Replay Hook",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: null,
            dedupe: { replayKey: "{{body.eventId}}" },
          },
          webhookToken: token,
        },
      ],
    });

    // Fill buffer (cap = 2).
    for (const eventId of ["ev-1", "ev-2"]) {
      const res = await fx.webhookCall("task:rep", token, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ eventId }),
      });
      NodeAssert.equal(res.status, 202);
      NodeAssert.equal(res.headers.get("x-t3-hook-outcome"), "accepted");
    }

    // Already-accepted duplicate still reports duplicate even while full.
    const dupWhileFull = await fx.webhookCall("task:rep", token, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "ev-1" }),
    });
    NodeAssert.equal(dupWhileFull.status, 202);
    NodeAssert.equal(dupWhileFull.headers.get("x-t3-hook-outcome"), "duplicate");

    // New event while queue full returns 429 AND does NOT poison webhook_replays.
    const fullRes = await fx.webhookCall("task:rep", token, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "ev-3" }),
    });
    NodeAssert.equal(fullRes.status, 429);
    NodeAssert.equal(fullRes.headers.get("x-t3-hook-outcome"), "queue_full");
    const [replayCount] = fx.db
      .prepare("SELECT COUNT(*) AS count FROM webhook_replays WHERE task_id = ?")
      .all("task:rep");
    NodeAssert.equal(replayCount.count, 2);

    // Drain one item, then retry ev-3 -> MUST be accepted (202 accepted, NOT duplicate!).
    const claimed = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:rep"],
          eligibleTaskIds: ["task:rep"],
          maxClaims: 1,
        })
      ).json()
    ).dispatches[0];
    await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
      dispatchId: claimed.dispatchId,
      leaseToken: claimed.leaseToken,
      outcome: "succeeded",
    });

    const retryRes = await fx.webhookCall("task:rep", token, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "ev-3" }),
    });
    NodeAssert.equal(retryRes.status, 202);
    NodeAssert.equal(retryRes.headers.get("x-t3-hook-outcome"), "accepted");

    // Now repeating ev-3 is deduplicated as duplicate.
    const afterAcceptedDup = await fx.webhookCall("task:rep", token, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "ev-3" }),
    });
    NodeAssert.equal(afterAcceptedDup.status, 202);
    NodeAssert.equal(afterAcceptedDup.headers.get("x-t3-hook-outcome"), "duplicate");
  },
);

NodeTest.test(
  "prevents stale secondary revival via ownership tombstones and requires explicit owner recreation (Finding 5)",
  async (t) => {
    const fx = fixture(t);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:tomb",
          botId: "bot:tomb",
          title: "Shared Timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:tomb",
          botId: "bot:tomb",
          title: "Shared Timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });

    // Owner deletes the trigger first; stale Host B sync must not revive it.
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
      triggers: [],
      deletedTaskIds: ["task:tomb"],
    });
    const staleTrigB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:tomb",
            botId: "bot:tomb",
            title: "Shared Timer",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            recreate: true,
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(staleTrigB.rejectedTaskIds, ["task:tomb"]);

    // Owner stale sync without recreate:true also rejected; explicit recreate:true bumps generation.
    const staleTrigA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:tomb",
            botId: "bot:tomb",
            title: "Shared Timer",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(staleTrigA.rejectedTaskIds, ["task:tomb"]);

    const recreateTrigA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:tomb",
            botId: "bot:tomb",
            title: "Recreated Timer",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            recreate: true,
          },
        ],
      })
    ).json();
    NodeAssert.equal(recreateTrigA.rejectedTaskIds, undefined);
    const [trigGen] = fx.db
      .prepare("SELECT generation FROM triggers WHERE task_id = ?")
      .all("task:tomb");
    NodeAssert.equal(trigGen.generation, 2);

    // Now Owner deletes the whole bot; stale Host B sync (even with recreate:true) CANNOT revive it or become owner.
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [],
      triggers: [],
      deletedBotIds: ["bot:tomb"],
    });
    const staleBotB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [
          { botId: "bot:tomb", name: "Stolen", enabled: true, cloudMode: "any", recreate: true },
        ],
        triggers: [
          {
            taskId: "task:tomb",
            botId: "bot:tomb",
            title: "Stolen",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            recreate: true,
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(staleBotB.rejectedBotIds, ["bot:tomb"]);
    NodeAssert.deepEqual(staleBotB.rejectedTaskIds, ["task:tomb"]);
    NodeAssert.equal(
      fx.db.prepare("SELECT * FROM bots WHERE bot_id = ?").all("bot:tomb").length,
      0,
    );

    // Owner stale sync without recreate:true is rejected; explicit owner recreate:true revives at generation 2.
    const staleBotA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:tomb", name: "Shared", enabled: true, cloudMode: "any" }],
        triggers: [],
      })
    ).json();
    NodeAssert.deepEqual(staleBotA.rejectedBotIds, ["bot:tomb"]);

    const recreateBotA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [
          { botId: "bot:tomb", name: "Shared v2", enabled: true, cloudMode: "any", recreate: true },
        ],
        triggers: [],
      })
    ).json();
    NodeAssert.equal(recreateBotA.rejectedBotIds, undefined);
    const [botGen] = fx.db
      .prepare("SELECT owner_host_id, generation FROM bots WHERE bot_id = ?")
      .all("bot:tomb");
    NodeAssert.equal(botGen.owner_host_id, "host-a");
    NodeAssert.equal(botGen.generation, 2);
  },
);

NodeTest.test(
  "bounds poll candidate selection in SQL and caps aggregate response bytes (Finding 6)",
  async (t) => {
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      limits: { maxPollResponseBytes: 100_000 },
    });
    const tokenA = "tok_" + "1".repeat(32);
    const tokenB = "tok_" + "2".repeat(32);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:a", name: "A", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:a",
          botId: "bot:a",
          title: "A Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: tokenA,
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:b", name: "B", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:b",
          botId: "bot:b",
          title: "B Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: tokenB,
        },
      ],
    });

    // Buffer 4 x ~30KB raw (~40KB base64) payloads on each host.
    const mediumBody = JSON.stringify({ data: "x".repeat(30_000) });
    for (let i = 0; i < 4; i += 1) {
      NodeAssert.equal((await fx.webhookCall("task:a", tokenA, { body: mediumBody })).status, 202);
      NodeAssert.equal((await fx.webhookCall("task:b", tokenB, { body: mediumBody })).status, 202);
    }

    // Host A polls with >100 eligible IDs (exercising json_each without hitting SQLite 100-param limit)
    // and maxClaims=10 -> capped at 2 items (~80KB <= 100KB), leaving the rest pending.
    const manyBots = ["bot:a", ...Array.from({ length: 120 }, (_, i) => `bot:extra-${i}`)];
    const manyTasks = ["task:a", ...Array.from({ length: 150 }, (_, i) => `task:extra-${i}`)];
    const poll1 = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: manyBots,
        eligibleTaskIds: manyTasks,
        maxClaims: 10,
      })
    ).json();
    NodeAssert.equal(poll1.dispatches.length, 2);

    // Drain remaining 2 on next poll.
    const poll2 = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: ["bot:a"],
        eligibleTaskIds: ["task:a"],
        maxClaims: 10,
      })
    ).json();
    NodeAssert.equal(poll2.dispatches.length, 2);

    // Single payload larger than maxPollResponseBytes (still < 1 MiB) is never starved; claims 1 and stops.
    const largeBody = JSON.stringify({ data: "y".repeat(120_000) });
    NodeAssert.equal((await fx.webhookCall("task:a", tokenA, { body: largeBody })).status, 202);
    NodeAssert.equal((await fx.webhookCall("task:a", tokenA, { body: mediumBody })).status, 202);
    const pollLarge = await (
      await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
        eligibleBotIds: ["bot:a"],
        eligibleTaskIds: ["task:a"],
        maxClaims: 10,
      })
    ).json();
    NodeAssert.equal(pollLarge.dispatches.length, 1);
  },
);

NodeTest.test(
  "recomputes recurring next_run_at on bot/trigger re-enable without re-firing completed once (Finding 7)",
  async (t) => {
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"));
    const triggers = [
      {
        taskId: "task:int",
        botId: "bot:toggle",
        title: "Recurring Interval",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
      },
      {
        taskId: "task:fixed",
        botId: "bot:toggle",
        title: "Recurring Fixed",
        enabled: true,
        timeZone: "UTC",
        schedule: { type: "fixed_time", timeOfDay: "13:00" },
      },
      {
        taskId: "task:once-done",
        botId: "bot:toggle",
        title: "Completed Once",
        enabled: true,
        schedule: { type: "once", runAt: "2026-07-01T12:02:00.000Z" },
      },
      {
        taskId: "task:once-future",
        botId: "bot:toggle",
        title: "Future Once",
        enabled: true,
        schedule: { type: "once", runAt: "2026-07-01T12:30:00.000Z" },
      },
    ];

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:toggle", name: "Toggle", enabled: true, cloudMode: "pinned" }],
      triggers,
    });

    // Fire & ack task:once-done and task:int at 12:02Z.
    fx.setNow(Date.parse("2026-07-01T12:02:00.000Z"));
    await fx.plane.alarm();
    const initialPoll = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:toggle"],
          eligibleTaskIds: triggers.map((tr) => tr.taskId),
        })
      ).json()
    ).dispatches;
    NodeAssert.deepEqual(initialPoll.map((d) => d.taskId).sort(), ["task:int", "task:once-done"]);
    for (const d of initialPoll) {
      await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
        dispatchId: d.dispatchId,
        leaseToken: d.leaseToken,
        outcome: "succeeded",
      });
    }

    // Pause the BOT while all triggers remain enabled=true.
    fx.setNow(Date.parse("2026-07-01T12:03:00.000Z"));
    const pauseSync = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:toggle", name: "Toggle", enabled: false, cloudMode: "pinned" }],
        triggers,
      })
    ).json();
    for (const status of pauseSync.triggers) {
      NodeAssert.equal(status.nextRunAt, null);
    }

    // Re-enable the BOT at 12:05Z -> recurring triggers & future once MUST recompute; completed once MUST stay null!
    fx.setNow(Date.parse("2026-07-01T12:05:00.000Z"));
    const resumeSync = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:toggle", name: "Toggle", enabled: true, cloudMode: "pinned" }],
        triggers,
      })
    ).json();
    const byId = Object.fromEntries(resumeSync.triggers.map((s) => [s.taskId, s.nextRunAt]));
    NodeAssert.equal(byId["task:int"], "2026-07-01T12:06:00.000Z");
    NodeAssert.equal(byId["task:fixed"], "2026-07-01T13:00:00.000Z");
    NodeAssert.equal(byId["task:once-future"], "2026-07-01T12:30:00.000Z");
    NodeAssert.equal(byId["task:once-done"], null);

    // Advance to 12:06Z -> recurring interval fires; completed once never re-fires!
    fx.setNow(Date.parse("2026-07-01T12:06:00.000Z"));
    await fx.plane.alarm();
    const afterResumePoll = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:toggle"],
          eligibleTaskIds: triggers.map((tr) => tr.taskId),
        })
      ).json()
    ).dispatches;
    NodeAssert.deepEqual(
      afterResumePoll.map((d) => d.taskId),
      ["task:int"],
    );
  },
);

NodeTest.test(
  "invalidates obsolete pending and leased dispatches when trigger definition changes (Finding 8)",
  async (t) => {
    const fx = fixture(t);
    const token = "tok_" + "m".repeat(32);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:morph", name: "Morph", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:morph",
          botId: "bot:morph",
          title: "Morph",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: token,
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:morph", name: "Morph", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:morph",
          botId: "bot:morph",
          title: "Morph",
          enabled: true,
          schedule: { type: "webhook", signature: null },
        },
      ],
    });

    // Buffer 2 webhooks; Host B claims 1 (leased) and 1 remains pending.
    NodeAssert.equal((await fx.webhookCall("task:morph", token, { body: '{"n":1}' })).status, 202);
    NodeAssert.equal((await fx.webhookCall("task:morph", token, { body: '{"n":2}' })).status, 202);
    const leased = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:morph"],
          eligibleTaskIds: ["task:morph"],
          maxClaims: 1,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.equal(leased.kind, "webhook");

    // Owner converts task:morph from webhook -> interval.
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:morph", name: "Morph", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:morph",
          botId: "bot:morph",
          title: "Morph Interval",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });

    // Both pending and leased webhook dispatches are dead/cleared; Host B cannot renew or ack old lease.
    const activeCount = fx.db
      .prepare(
        "SELECT COUNT(*) AS count FROM dispatches WHERE task_id = ? AND status IN ('pending', 'leased')",
      )
      .all("task:morph")[0].count;
    NodeAssert.equal(activeCount, 0);
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
          dispatchId: leased.dispatchId,
          leaseToken: leased.leaseToken,
        })
      ).status,
      409,
    );
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: leased.dispatchId,
          leaseToken: leased.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      409,
    );

    // Old webhook endpoint now returns 404, and after 60s Host A claims a fresh 'scheduled' dispatch.
    // Host B cannot claim until it re-syncs matching interval inventory.
    NodeAssert.equal((await fx.webhookCall("task:morph", token, { body: '{"n":3}' })).status, 404);
    fx.advanceBy(60_000);
    await fx.plane.alarm();

    const stalePollB = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:morph"],
          eligibleTaskIds: ["task:morph"],
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(stalePollB.length, 0);

    const freshPollA = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:morph"],
          eligibleTaskIds: ["task:morph"],
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(freshPollA.length, 1);
    NodeAssert.equal(freshPollA[0].kind, "scheduled");
  },
);

NodeTest.test(
  "generates opaque bounded dispatch IDs and unique slots for 256-char task IDs (Finding 9)",
  async (t) => {
    const fx = fixture(t);
    const longSchedTaskId = "s".repeat(256);
    const longHookTaskId = "h".repeat(256);
    const token = "tok_" + "z".repeat(32);

    const syncRes = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "b".repeat(256), name: "Long IDs", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: longSchedTaskId,
          botId: "b".repeat(256),
          title: "Long Scheduled",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
        {
          taskId: longHookTaskId,
          botId: "b".repeat(256),
          title: "Long Webhook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: token,
        },
      ],
    });
    NodeAssert.equal(syncRes.status, 200);

    fx.advanceBy(60_000);
    await fx.plane.alarm();
    NodeAssert.equal(
      (await fx.webhookCall(longHookTaskId, token, { body: '{"ok":true}' })).status,
      202,
    );

    const poll = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["b".repeat(256)],
          eligibleTaskIds: [longSchedTaskId, longHookTaskId],
          maxClaims: 5,
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(poll.length, 2);

    for (const d of poll) {
      NodeAssert.match(d.dispatchId, /^dsp_[0-9a-f]{32}$/);
      NodeAssert.equal(
        (
          await fx.hostPost("/v1/hosts/renew", "host-a", SECRET_A, {
            dispatchId: d.dispatchId,
            leaseToken: d.leaseToken,
            leaseMs: 60_000,
          })
        ).status,
        200,
      );
      NodeAssert.equal(
        (
          await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
            dispatchId: d.dispatchId,
            leaseToken: d.leaseToken,
            outcome: "succeeded",
          })
        ).status,
        200,
      );
    }
  },
);

NodeTest.test(
  "allowlists retained webhook headers, strips sensitive query/auth/referrer from storage, and preserves native HMAC/filter compatibility (Finding 10)",
  async (t) => {
    const fx = fixture(t);
    const tokenSigned = "tok_" + "s".repeat(32);
    const tokenUnsigned = "tok_" + "u".repeat(32);
    const secret = "whsec_native_reverify_secret";

    // Forbidden signature headers rejected by schedule validator.
    for (const badHeader of [
      "authorization",
      "cookie",
      "referer",
      "x-api-key",
      "x-t3-relay-proof",
    ]) {
      NodeAssert.equal(
        validateSchedule({
          type: "webhook",
          signature: { header: badHeader, encoding: "hex", prefix: "" },
        }),
        false,
      );
    }

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:sec", name: "Sec", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:signed",
          botId: "bot:sec",
          title: "Signed",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
            filters: [
              { path: "headers.x-custom-env", op: "equals", value: "prod" },
              { path: "query.source", op: "equals", value: "gh" },
            ],
          },
          webhookToken: tokenSigned,
          webhookSecret: secret,
          webhookSecretChanged: true,
        },
        {
          taskId: "task:unsigned",
          botId: "bot:sec",
          title: "Unsigned",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: tokenUnsigned,
        },
      ],
    });

    const body = JSON.stringify({ event: "deploy", ref: "main" });
    const sig = "sha256=" + NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");

    const res = await fx.webhookCall("task:signed", tokenSigned, {
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-event": "deployment",
        "x-custom-env": "prod",
        authorization: "Bearer top-secret-jwt",
        cookie: "sid=secret-cookie",
        referer: "https://internal.corp/secret?k=1",
        "x-api-key": "sk_live_secret_header",
        "x-unlisted-header": "should-be-dropped",
        "cf-connecting-ip": "198.51.100.77",
      },
      query:
        "source=gh&api_key=sk_live_query&token=tok_secret&secret=sec_val&auth=abc&referer=https://evil.example&password=pw123",
      body,
    });
    NodeAssert.equal(res.status, 202);

    // Inspect raw SQLite storage directly: ZERO sensitive headers/query/unlisted headers persisted!
    const [stored] = fx.db
      .prepare("SELECT payload_json FROM dispatches WHERE task_id = ?")
      .all("task:signed");
    for (const forbidden of [
      "top-secret-jwt",
      "secret-cookie",
      "internal.corp",
      "sk_live_secret_header",
      "should-be-dropped",
      "198.51.100.77",
      "sk_live_query",
      "tok_secret",
      "sec_val",
      "evil.example",
      "pw123",
    ]) {
      NodeAssert.ok(
        !stored.payload_json.includes(forbidden),
        `unexpected leak in storage: ${forbidden}`,
      );
    }

    // Poll and verify native host HMAC re-verification and retained metadata work cleanly.
    const wh = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:sec"],
          eligibleTaskIds: ["task:signed"],
        })
      ).json()
    ).dispatches[0].webhook;

    NodeAssert.equal(wh.query, "source=gh");
    NodeAssert.equal(wh.headers["content-type"], "application/json");
    NodeAssert.equal(wh.headers["x-github-event"], "deployment");
    NodeAssert.equal(wh.headers["x-custom-env"], "prod");
    NodeAssert.equal(wh.headers["x-hub-signature-256"], sig);
    NodeAssert.equal(wh.headers.authorization, undefined);
    NodeAssert.equal(wh.headers.cookie, undefined);
    NodeAssert.equal(wh.headers.referer, undefined);
    NodeAssert.equal(wh.headers["x-api-key"], undefined);
    NodeAssert.equal(wh.headers["x-unlisted-header"], undefined);

    // Native host re-verification over decoded raw body bytes + retained signature header succeeds!
    NodeAssert.equal(
      verifyHmacSignature({
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        secret,
        headers: wh.headers,
        body: NodeBuffer.Buffer.from(wh.bodyBase64, "base64"),
      }),
      true,
    );

    // On an unsigned trigger, x-hub-signature-256 is NOT allowlisted and is stripped!
    NodeAssert.equal(
      (
        await fx.webhookCall("task:unsigned", tokenUnsigned, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": "sha256=unrelated-secret-sig",
          },
          body: "{}",
        })
      ).status,
      202,
    );
    const unsignedWh = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:sec"],
          eligibleTaskIds: ["task:unsigned"],
        })
      ).json()
    ).dispatches[0].webhook;
    NodeAssert.equal(unsignedWh.headers["x-hub-signature-256"], undefined);
  },
);

NodeTest.test(
  "resolves DST spring-forward and fall-back identically to native scheduler in both hemispheres (Finding 11)",
  () => {
    const vectors = [
      // Australia/Sydney Oct 4 2026 spring-forward gap (02:00 AEST +10 -> 03:00 AEDT +11):
      // nonexistent 02:30 MUST resolve forward to 03:30 AEDT (16:30Z), never backward to 01:30 AEST (15:30Z)!
      {
        tz: "Australia/Sydney",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-10-03T15:00:00.000Z",
        expected: "2026-10-03T16:30:00.000Z",
      },
      {
        tz: "Australia/Sydney",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-10-03T16:00:00.000Z",
        expected: "2026-10-03T16:30:00.000Z",
      },
      // Australia/Sydney Apr 5 2026 fall-back duplicate (02:00..03:00 occurs twice):
      // MUST choose EARLIER occurrence (AEDT +11 = 15:30Z), then skip second occurrence to Apr 6 (16:30Z)!
      {
        tz: "Australia/Sydney",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-04-04T15:00:00.000Z",
        expected: "2026-04-04T15:30:00.000Z",
      },
      {
        tz: "Australia/Sydney",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-04-04T15:31:00.000Z",
        expected: "2026-04-05T16:30:00.000Z",
      },
      {
        tz: "Australia/Sydney",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-04-04T16:00:00.000Z",
        expected: "2026-04-05T16:30:00.000Z",
      },
      // Half-hour DST: Australia/Lord_Howe (+10:30 / +11:00)
      {
        tz: "Australia/Lord_Howe",
        schedule: { type: "fixed_time", timeOfDay: "02:15" },
        from: "2026-10-03T15:00:00.000Z",
        expected: "2026-10-03T15:45:00.000Z",
      },
      {
        tz: "Australia/Lord_Howe",
        schedule: { type: "fixed_time", timeOfDay: "01:45" },
        from: "2026-04-04T14:00:00.000Z",
        expected: "2026-04-04T14:45:00.000Z",
      },
      {
        tz: "Australia/Lord_Howe",
        schedule: { type: "fixed_time", timeOfDay: "01:45" },
        from: "2026-04-04T14:50:00.000Z",
        expected: "2026-04-05T15:15:00.000Z",
      },
      // Pacific/Auckland (+12/+13) & America/Santiago (-4/-3) & Europe/London & America/St_Johns
      {
        tz: "Pacific/Auckland",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-09-26T13:00:00.000Z",
        expected: "2026-09-26T14:30:00.000Z",
      },
      {
        tz: "Pacific/Auckland",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-04-04T13:00:00.000Z",
        expected: "2026-04-04T13:30:00.000Z",
      },
      {
        tz: "Pacific/Auckland",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-04-04T13:31:00.000Z",
        expected: "2026-04-05T14:30:00.000Z",
      },
      {
        tz: "America/Santiago",
        schedule: { type: "fixed_time", timeOfDay: "00:30" },
        from: "2026-09-06T03:00:00.000Z",
        expected: "2026-09-06T04:30:00.000Z",
      },
      {
        tz: "America/St_Johns",
        schedule: { type: "fixed_time", timeOfDay: "02:30" },
        from: "2026-03-08T05:00:00.000Z",
        expected: "2026-03-08T06:00:00.000Z",
      },
      {
        tz: "Europe/London",
        schedule: { type: "fixed_time", timeOfDay: "01:30" },
        from: "2026-03-29T00:00:00.000Z",
        expected: "2026-03-29T01:30:00.000Z",
      },
      {
        tz: "Europe/London",
        schedule: { type: "fixed_time", timeOfDay: "01:30" },
        from: "2026-10-25T00:00:00.000Z",
        expected: "2026-10-25T00:30:00.000Z",
      },
      {
        tz: "Europe/London",
        schedule: { type: "fixed_time", timeOfDay: "01:30" },
        from: "2026-10-25T00:31:00.000Z",
        expected: "2026-10-26T01:30:00.000Z",
      },
    ];

    for (const v of vectors) {
      const actual = new Date(
        nextScheduledRunMs(v.schedule, v.tz, Date.parse(v.from)),
      ).toISOString();
      NodeAssert.equal(actual, v.expected, `${v.tz} ${v.schedule.timeOfDay} from ${v.from}`);
    }
  },
);

NodeTest.test(
  "enforces multi-tenant quotas and bounds DB growth across terminal dispatches, replays, and permanent ownership records",
  async (t) => {
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      limits: {
        maxBotsPerOwner: 2,
        maxPendingWebhooksPerOwner: 2,
        maxPendingWebhooksGlobal: 10,
        maxTerminalDispatches: 3,
        maxReplaysPerTask: 3,
        maxBotOwnershipPerOwner: 2,
        maxBotOwnershipGlobal: 10,
      },
    });
    const tokenA = "tok_" + "a".repeat(32);
    const tokenB = "tok_" + "b".repeat(32);

    // Tenant A hits maxBotsPerOwner=2 -> 3rd bot rejected; Tenant B unaffected.
    const syncA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [
          { botId: "bot:a1", name: "A1", enabled: true, cloudMode: "pinned" },
          { botId: "bot:a2", name: "A2", enabled: true, cloudMode: "pinned" },
          { botId: "bot:a3", name: "A3", enabled: true, cloudMode: "pinned" },
        ],
        triggers: [
          {
            taskId: "task:a1",
            botId: "bot:a1",
            title: "A1 Hook",
            enabled: true,
            schedule: { type: "webhook", signature: null, dedupe: { replayKey: "{{body.id}}" } },
            webhookToken: tokenA,
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(syncA.rejectedBotIds, ["bot:a3"]);

    const syncB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:b1", name: "B1", enabled: true, cloudMode: "pinned" }],
        triggers: [
          {
            taskId: "task:b1",
            botId: "bot:b1",
            title: "B1 Hook",
            enabled: true,
            schedule: { type: "webhook", signature: null },
            webhookToken: tokenB,
          },
        ],
      })
    ).json();
    NodeAssert.equal(syncB.rejectedBotIds, undefined);

    // Tenant A hits maxPendingWebhooksPerOwner=2; Tenant B can STILL accept webhooks!
    NodeAssert.equal((await fx.webhookCall("task:a1", tokenA, { body: '{"id":"1"}' })).status, 202);
    NodeAssert.equal((await fx.webhookCall("task:a1", tokenA, { body: '{"id":"2"}' })).status, 202);
    NodeAssert.equal((await fx.webhookCall("task:a1", tokenA, { body: '{"id":"3"}' })).status, 429);
    NodeAssert.equal(
      (await fx.webhookCall("task:b1", tokenB, { body: '{"id":"b1"}' })).status,
      202,
    );

    // Drain & ACK 5 dispatches over time -> terminal dispatches capped at maxTerminalDispatches=3
    // and webhook_replays capped at maxReplaysPerTask=3.
    for (let round = 0; round < 3; round += 1) {
      const polled = (
        await (
          await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
            eligibleBotIds: ["bot:a1"],
            eligibleTaskIds: ["task:a1"],
            maxClaims: 5,
          })
        ).json()
      ).dispatches;
      for (const d of polled) {
        await fx.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
          dispatchId: d.dispatchId,
          leaseToken: d.leaseToken,
          outcome: "succeeded",
        });
      }
      fx.advanceBy(1000);
      if (round < 2) {
        NodeAssert.equal(
          (await fx.webhookCall("task:a1", tokenA, { body: JSON.stringify({ id: `r${round}-a` }) }))
            .status,
          202,
        );
        NodeAssert.equal(
          (await fx.webhookCall("task:a1", tokenA, { body: JSON.stringify({ id: `r${round}-b` }) }))
            .status,
          202,
        );
      }
    }
    await fx.plane.alarm();

    const [terminalCount] = fx.db
      .prepare("SELECT COUNT(*) AS count FROM dispatches WHERE status IN ('acked', 'dead')")
      .all();
    NodeAssert.ok(
      terminalCount.count <= 3,
      `expected <= 3 terminal dispatches, got ${terminalCount.count}`,
    );

    const [replayCount] = fx.db
      .prepare("SELECT COUNT(*) AS count FROM webhook_replays WHERE task_id = ?")
      .all("task:a1");
    NodeAssert.ok(replayCount.count <= 3, `expected <= 3 replays, got ${replayCount.count}`);

    // Permanent ownership tombstones refuse new-ID growth at cap (maxBotOwnershipPerOwner=2)
    // instead of evicting earlier ownership records!
    const createdC = [];
    for (const botId of ["bot:t1", "bot:t2", "bot:t3"]) {
      fx.advanceBy(1000);
      const createRes = await (
        await fx.hostPost("/v1/hosts/sync", "host-c", SECRET_C, {
          timeZone: "UTC",
          bots: [{ botId, name: botId, enabled: true, cloudMode: "pinned" }],
          triggers: [],
        })
      ).json();
      createdC.push({ botId, rejected: createRes.rejectedBotIds ?? [] });
      if ((createRes.rejectedBotIds ?? []).length === 0) {
        fx.advanceBy(1000);
        await fx.hostPost("/v1/hosts/sync", "host-c", SECRET_C, {
          timeZone: "UTC",
          bots: [],
          triggers: [],
          deletedBotIds: [botId],
        });
      }
    }
    NodeAssert.deepEqual(createdC, [
      { botId: "bot:t1", rejected: [] },
      { botId: "bot:t2", rejected: [] },
      { botId: "bot:t3", rejected: ["bot:t3"] },
    ]);
    const [tombCount] = fx.db
      .prepare("SELECT COUNT(*) AS count FROM bot_ownership_tombstones WHERE owner_host_id = ?")
      .all("host-c");
    NodeAssert.equal(tombCount.count, 2);
  },
);

NodeTest.test(
  "enforces env-backed allowedExecutors grants on registration, poll, status, and leases with zero leaks (Review 1)",
  async (t) => {
    // Malformed allowedExecutors configs fail closed.
    NodeAssert.equal(
      parseHostsConfig(
        JSON.stringify({ "host-a": { secret: SECRET_A, allowedExecutors: "host-b" } }),
      ),
      null,
    );
    NodeAssert.equal(
      parseHostsConfig(JSON.stringify({ "host-a": { secret: SECRET_A, allowedExecutors: ["*"] } })),
      null,
    );
    NodeAssert.equal(
      parseHostsConfig(
        JSON.stringify({ "host-a": { secret: SECRET_A, allowedExecutor: ["host-b"] } }),
      ),
      null,
    );
    NodeAssert.equal(
      parseHostsConfig(JSON.stringify({ "host-a": SECRET_A, "host-b": SECRET_A })),
      null,
    );

    // 1) Absent allowedExecutors defaults to owner-only even for cloudMode: 'any'.
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      hosts: {
        "host-a": { secret: SECRET_A },
        "host-b": SECRET_B,
        "host-c": { secret: SECRET_C },
      },
    });
    const token = "tok_" + "g".repeat(32);
    const secret = "whsec_grant_test_secret";
    const schedule = {
      type: "webhook",
      signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      maxDeliveryAgeMinutes: 60,
    };

    const syncA = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:grant", name: "Grant Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:grant",
          botId: "bot:grant",
          title: "Signed Hook",
          enabled: true,
          schedule,
          webhookToken: token,
          webhookSecret: secret,
          webhookSecretChanged: true,
        },
      ],
    });
    NodeAssert.equal(syncA.status, 200);

    // Unrelated provisioned Host C supplying matching inventory + secret is rejected on sync.
    const syncC = await (
      await fx.hostPost("/v1/hosts/sync", "host-c", SECRET_C, {
        timeZone: "UTC",
        bots: [{ botId: "bot:grant", name: "Grant Bot", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:grant",
            botId: "bot:grant",
            title: "Signed Hook",
            enabled: true,
            schedule,
            webhookSecret: secret,
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(syncC.rejectedBotIds, ["bot:grant"]);
    NodeAssert.deepEqual(syncC.rejectedTaskIds, ["task:grant"]);

    // Send a signed webhook event.
    const body = JSON.stringify({ event: "signed-1" });
    const sig = "sha256=" + NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");
    NodeAssert.equal(
      (
        await fx.webhookCall("task:grant", token, {
          headers: { "content-type": "application/json", "x-hub-signature-256": sig },
          body,
        })
      ).status,
      202,
    );

    // Neither Host B nor Host C can claim or see status when absent from allowedExecutors.
    for (const [peerId, peerSecret] of [
      ["host-b", SECRET_B],
      ["host-c", SECRET_C],
    ]) {
      const pollPeer = await (
        await fx.hostPost("/v1/hosts/poll", peerId, peerSecret, {
          eligibleBotIds: ["bot:grant"],
          eligibleTaskIds: ["task:grant"],
        })
      ).json();
      NodeAssert.equal(pollPeer.dispatches.length, 0);
      const statusPeer = await (await fx.hostGet("/v1/hosts/status", peerId, peerSecret)).json();
      NodeAssert.deepEqual(statusPeer.bots, []);
      NodeAssert.equal(statusPeer.queue.pending, 0);
    }

    // Owner Host A can always claim its own bot even without allowedExecutors.
    const ownerClaim = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:grant"],
          eligibleTaskIds: ["task:grant"],
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(ownerClaim);

    // Ungranted Host C probing lease endpoints gets identical 404 (zero leak).
    for (const [path, payload] of [
      [
        "/v1/hosts/ack",
        {
          dispatchId: ownerClaim.dispatchId,
          leaseToken: ownerClaim.leaseToken,
          outcome: "succeeded",
        },
      ],
      [
        "/v1/hosts/nack",
        { dispatchId: ownerClaim.dispatchId, leaseToken: ownerClaim.leaseToken, retryable: true },
      ],
      ["/v1/hosts/renew", { dispatchId: ownerClaim.dispatchId, leaseToken: ownerClaim.leaseToken }],
    ]) {
      NodeAssert.equal((await fx.hostPost(path, "host-c", SECRET_C, payload)).status, 404);
    }

    // Release back to pending and grant Host B explicitly in env ULTRA_BOTS_HOSTS_JSON.
    await fx.hostPost("/v1/hosts/nack", "host-a", SECRET_A, {
      dispatchId: ownerClaim.dispatchId,
      leaseToken: ownerClaim.leaseToken,
      retryable: true,
      retryAfterMs: 1000,
    });
    fx.advanceBy(2000);
    fx.setHosts({
      "host-a": { secret: SECRET_A, allowedExecutors: ["host-b"] },
      "host-b": { secret: SECRET_B },
      "host-c": { secret: SECRET_C },
    });

    // Granted Host B can now register, see status, and claim; ungranted Host C is still blocked.
    const syncB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:grant", name: "Grant Bot", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            taskId: "task:grant",
            botId: "bot:grant",
            title: "Signed Hook",
            enabled: true,
            schedule,
            webhookSecret: secret,
          },
        ],
      })
    ).json();
    NodeAssert.equal(syncB.rejectedBotIds, undefined);
    NodeAssert.equal(syncB.rejectedTaskIds, undefined);

    const claimB = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:grant"],
          eligibleTaskIds: ["task:grant"],
          leaseMs: 60_000,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(claimB);

    // Grants are directional: Host B's own bot cannot be joined by Host A without Host B granting Host A.
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [
        { botId: "bot:grant", name: "Grant Bot", enabled: true, cloudMode: "any" },
        { botId: "bot:b-owned", name: "B Owned", enabled: true, cloudMode: "any" },
      ],
      triggers: [
        {
          taskId: "task:grant",
          botId: "bot:grant",
          title: "Signed Hook",
          enabled: true,
          schedule,
          webhookSecret: secret,
        },
      ],
    });
    const syncAOnB = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [
          { botId: "bot:grant", name: "Grant Bot", enabled: true, cloudMode: "any" },
          { botId: "bot:b-owned", name: "B Owned", enabled: true, cloudMode: "any" },
        ],
        triggers: [
          {
            taskId: "task:grant",
            botId: "bot:grant",
            title: "Signed Hook",
            enabled: true,
            schedule,
            webhookSecret: secret,
          },
        ],
      })
    ).json();
    NodeAssert.deepEqual(syncAOnB.rejectedBotIds, ["bot:b-owned"]);

    // Live env revocation immediately fences Host B's active lease, blocks poll, and hides status.
    fx.setHosts({
      "host-a": { secret: SECRET_A, allowedExecutors: [] },
      "host-b": { secret: SECRET_B },
      "host-c": { secret: SECRET_C },
    });
    const statusBAfterRevoke = await (
      await fx.hostGet("/v1/hosts/status", "host-b", SECRET_B)
    ).json();
    NodeAssert.deepEqual(
      statusBAfterRevoke.bots.map((b) => b.botId),
      ["bot:b-owned"],
    );
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
          dispatchId: claimB.dispatchId,
          leaseToken: claimB.leaseToken,
        })
      ).status,
      409,
    );

    // Owner Host A immediately reclaims the fenced dispatch without waiting for lease timeout.
    const reclaimA = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:grant"],
          eligibleTaskIds: ["task:grant"],
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(reclaimA);
    NodeAssert.equal(reclaimA.dispatchId, claimB.dispatchId);
  },
);

for (const removeHost of [false, true]) {
  NodeTest.test(
    `owner reclaims an offline peer's lease after ${removeHost ? "host removal" : "grant revocation"}`,
    async (t) => {
      const fx = fixture(t);
      const botId = "bot:offline-lease";
      const taskId = "task:offline-lease";
      const token = "tok_" + "v".repeat(32);
      const bot = { botId, name: "Offline", enabled: true, cloudMode: "any" };
      const trigger = {
        taskId,
        botId,
        title: "Short lived",
        enabled: true,
        schedule: { type: "webhook", maxDeliveryAgeMinutes: 1, signature: null },
      };
      for (const [id, key] of [
        ["host-a", SECRET_A],
        ["host-b", SECRET_B],
      ]) {
        const sync = await fx.hostPost("/v1/hosts/sync", id, key, {
          timeZone: "UTC",
          bots: [bot],
          triggers: [{ ...trigger, webhookToken: token }],
        });
        NodeAssert.equal(sync.status, 200);
      }
      NodeAssert.equal((await fx.webhookCall(taskId, token, { body: "{}" })).status, 202);
      const poll = async (id, key) =>
        (
          await (
            await fx.hostPost("/v1/hosts/poll", id, key, {
              eligibleBotIds: [botId],
              eligibleTaskIds: [taskId],
              leaseMs: 120_000,
            })
          ).json()
        ).dispatches;
      const [offline] = await poll("host-b", SECRET_B);
      NodeAssert.ok(offline);
      fx.setHosts({ "host-a": SECRET_A, ...(removeHost ? {} : { "host-b": SECRET_B }) });
      const [replacement] = await poll("host-a", SECRET_A);
      NodeAssert.ok(replacement);
      NodeAssert.equal(replacement.dispatchId, offline.dispatchId);
      NodeAssert.notEqual(replacement.leaseToken, offline.leaseToken);
      fx.setHosts({
        "host-a": { secret: SECRET_A, allowedExecutors: ["host-b"] },
        "host-b": SECRET_B,
      });
      NodeAssert.equal(
        (
          await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
            dispatchId: offline.dispatchId,
            leaseToken: offline.leaseToken,
          })
        ).status,
        409,
      );
      NodeAssert.deepEqual(await poll("host-b", SECRET_B), []);
    },
  );
}

NodeTest.test(
  "restricts canonical deletion to owner, tombstones on owner unlink/relink, and preserves offline any eligibility (Review 2)",
  async (t) => {
    const fx = fixture(t);
    const token = "tok_" + "u".repeat(32);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:unlink", name: "Shared Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:unlink",
          botId: "bot:unlink",
          title: "Webhook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          webhookToken: token,
        },
      ],
    });

    // Bot-only secondary Host B registers ONLY the bot (no trigger eligibility).
    const syncBBotOnly = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:unlink", name: "Shared Hook Bot", enabled: true, cloudMode: "any" }],
        triggers: [],
      })
    ).json();
    NodeAssert.equal(syncBBotOnly.rejectedBotIds, undefined);

    // Buffer a webhook before any unlink/delete tests.
    NodeAssert.equal((await fx.webhookCall("task:unlink", token, { body: '{"n":1}' })).status, 202);

    // Unrelated third host (Host C) sending deletedTaskIds/deletedBotIds/unlinkedBotIds CANNOT delete canonical rows.
    await fx.hostPost("/v1/hosts/sync", "host-c", SECRET_C, {
      timeZone: "UTC",
      bots: [],
      triggers: [],
      deletedBotIds: ["bot:unlink"],
      deletedTaskIds: ["task:unlink"],
      unlinkedBotIds: ["bot:unlink"],
    });
    NodeAssert.equal(
      fx.db.prepare("SELECT COUNT(*) AS c FROM triggers WHERE task_id = ?").all("task:unlink")[0].c,
      1,
    );

    // Even if Host A has temporarily no host_trigger_eligibility row (remaining.length === 0),
    // non-owner Host C or Host B sending deletedTaskIds CANNOT canonically delete the trigger!
    fx.db.prepare("DELETE FROM host_trigger_eligibility WHERE task_id = ?").run("task:unlink");
    await fx.hostPost("/v1/hosts/sync", "host-c", SECRET_C, {
      timeZone: "UTC",
      bots: [],
      triggers: [],
      deletedTaskIds: ["task:unlink"],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:unlink", name: "Shared Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [],
      deletedTaskIds: ["task:unlink"],
    });
    NodeAssert.equal(
      fx.db.prepare("SELECT COUNT(*) AS c FROM triggers WHERE task_id = ?").all("task:unlink")[0].c,
      1,
    );

    // Restore full Host B eligibility and verify ordinary offline Host A retains Host B 'any' eligibility!
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:unlink", name: "Shared Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:unlink",
          botId: "bot:unlink",
          title: "Webhook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
        },
      ],
    });
    // Host A is offline (no sync); Host B claims and acks the buffered webhook cleanly.
    const offlineClaim = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:unlink"],
          eligibleTaskIds: ["task:unlink"],
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(offlineClaim);
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: offlineClaim.dispatchId,
          leaseToken: offlineClaim.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      200,
    );

    // Reset Host B back to bot-only, buffer another webhook, and now Owner Host A explicitly turns cloud OFF!
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:unlink", name: "Shared Hook Bot", enabled: true, cloudMode: "any" }],
      triggers: [],
    });
    NodeAssert.equal((await fx.webhookCall("task:unlink", token, { body: '{"n":2}' })).status, 202);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [],
      triggers: [],
      unlinkedBotIds: ["bot:unlink"],
    });

    // Zero orphan webhook: webhook now returns 404, bot/trigger/pending dispatches removed, tombstones written!
    NodeAssert.equal((await fx.webhookCall("task:unlink", token, { body: '{"n":3}' })).status, 404);
    NodeAssert.equal(
      fx.db.prepare("SELECT COUNT(*) AS c FROM bots WHERE bot_id = ?").all("bot:unlink")[0].c,
      0,
    );
    NodeAssert.equal(
      fx.db.prepare("SELECT COUNT(*) AS c FROM triggers WHERE task_id = ?").all("task:unlink")[0].c,
      0,
    );
    NodeAssert.equal(
      fx.db
        .prepare(
          "SELECT COUNT(*) AS c FROM dispatches WHERE bot_id = ? AND status IN ('pending', 'leased')",
        )
        .all("bot:unlink")[0].c,
      0,
    );

    // Stale Host B sync (even with recreate:true) cannot revive or hijack the unlinked bot.
    const staleB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [
          {
            botId: "bot:unlink",
            name: "Revived By B",
            enabled: true,
            cloudMode: "any",
            recreate: true,
          },
        ],
        triggers: [],
      })
    ).json();
    NodeAssert.deepEqual(staleB.rejectedBotIds, ["bot:unlink"]);

    // Owner Host A explicitly relinks with recreate:true -> succeeds at generation 2!
    const newToken = "tok_" + "v".repeat(32);
    const relinkA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [
          {
            botId: "bot:unlink",
            name: "Relinked Bot",
            enabled: true,
            cloudMode: "any",
            recreate: true,
          },
        ],
        triggers: [
          {
            taskId: "task:unlink",
            botId: "bot:unlink",
            title: "Relinked Hook",
            enabled: true,
            schedule: { type: "webhook", signature: null },
            webhookToken: newToken,
            recreate: true,
          },
        ],
      })
    ).json();
    NodeAssert.equal(relinkA.rejectedBotIds, undefined);
    NodeAssert.equal(relinkA.rejectedTaskIds, undefined);
    NodeAssert.equal(
      (await fx.webhookCall("task:unlink", newToken, { body: '{"n":4}' })).status,
      202,
    );
  },
);

NodeTest.test(
  "preserves hashed ownership tombstones permanently past 31+ days, refuses new-ID growth without eviction, and migrates legacy tables (Review 3)",
  async (t) => {
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      limits: {
        maxBotOwnershipPerOwner: 2,
        maxBotOwnershipGlobal: 10,
        maxTriggerOwnershipPerOwner: 2,
        maxTriggerOwnershipGlobal: 10,
      },
    });

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:perm-1", name: "Perm 1", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:perm-1",
          botId: "bot:perm-1",
          title: "Perm Trigger 1",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [],
      triggers: [],
      deletedBotIds: ["bot:perm-1"],
    });

    // Verify tombstone stores SHA-256 hash rather than raw ID.
    const [botTomb] = fx.db.prepare("SELECT * FROM bot_ownership_tombstones").all();
    NodeAssert.equal(botTomb.bot_id_hash, sha256Hex("bot:perm-1"));
    NodeAssert.equal(botTomb.owner_host_id, "host-a");

    // Advance 365 days (> 31 days) and run alarm/prune -> tombstones are STILL permanently enforced!
    fx.advanceBy(365 * 24 * 60 * 60 * 1000);
    await fx.plane.alarm();

    const staleBAfterYear = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [
          { botId: "bot:perm-1", name: "Stale B", enabled: true, cloudMode: "any", recreate: true },
        ],
        triggers: [],
      })
    ).json();
    NodeAssert.deepEqual(staleBAfterYear.rejectedBotIds, ["bot:perm-1"]);

    // Fill Host A's remaining ownership budget (bot:perm-2 + task:perm-2), delete, then 3rd new ID is REFUSED
    // (NOT evicting bot:perm-1 or task:perm-1!).
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:perm-2", name: "Perm 2", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:perm-2",
          botId: "bot:perm-2",
          title: "Perm Trigger 2",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [],
      triggers: [],
      deletedBotIds: ["bot:perm-2"],
    });

    const refuseNewBot = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId: "bot:perm-3", name: "Perm 3", enabled: true, cloudMode: "pinned" }],
        triggers: [],
      })
    ).json();
    NodeAssert.deepEqual(refuseNewBot.rejectedBotIds, ["bot:perm-3"]);

    // Existing bot:perm-1 tombstone was NOT evicted; Host B still rejected, while Host A can explicitly recreate!
    const stillRejectedB = await (
      await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
        timeZone: "UTC",
        bots: [{ botId: "bot:perm-1", name: "Hijack", enabled: true, cloudMode: "any" }],
        triggers: [],
      })
    ).json();
    NodeAssert.deepEqual(stillRejectedB.rejectedBotIds, ["bot:perm-1"]);

    const recreateA = await (
      await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [
          {
            botId: "bot:perm-1",
            name: "Perm 1 v2",
            enabled: true,
            cloudMode: "any",
            recreate: true,
          },
        ],
        triggers: [
          {
            taskId: "task:perm-1",
            botId: "bot:perm-1",
            title: "Perm Trigger 1 v2",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            recreate: true,
          },
          // Brand-new 3rd trigger ID is refused at maxTriggerOwnershipPerOwner=2!
          {
            taskId: "task:perm-3",
            botId: "bot:perm-1",
            title: "Perm Trigger 3",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
          },
        ],
      })
    ).json();
    NodeAssert.equal(recreateA.rejectedBotIds, undefined);
    NodeAssert.deepEqual(recreateA.rejectedTaskIds, ["task:perm-3"]);

    // Verify legacy bot_tombstones / trigger_tombstones migration on startup.
    const legacyDb = new NodeSqlite.DatabaseSync(":memory:");
    t.after(() => legacyDb.close());
    legacyDb.exec(`
      CREATE TABLE bot_tombstones (
        bot_id TEXT PRIMARY KEY,
        owner_host_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL
      );
      INSERT INTO bot_tombstones VALUES ('bot:legacy', 'host-a', 3, 1000);
      CREATE TABLE trigger_tombstones (
        task_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        owner_host_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL
      );
      INSERT INTO trigger_tombstones VALUES ('task:legacy', 'bot:legacy', 'host-a', 4, 1000);
    `);
    const legacyStorage = {
      sql: {
        exec(query, ...args) {
          const rows = legacyDb.prepare(query).all(...args);
          return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
        },
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    };
    const legacyPlane = new BotControlPlane(
      { storage: legacyStorage },
      { ULTRA_BOTS_HOSTS_JSON: JSON.stringify({ "host-a": { secret: SECRET_A } }) },
    );
    NodeAssert.ok(legacyPlane);
    const [migratedBot] = legacyDb
      .prepare(
        "SELECT owner_host_id, generation FROM bot_ownership_tombstones WHERE bot_id_hash = ?",
      )
      .all(sha256Hex("bot:legacy"));
    const [migratedTrig] = legacyDb
      .prepare(
        "SELECT owner_host_id, generation FROM trigger_ownership_tombstones WHERE task_id_hash = ?",
      )
      .all(sha256Hex("task:legacy"));
    NodeAssert.deepEqual({ ...migratedBot }, { owner_host_id: "host-a", generation: 3 });
    NodeAssert.deepEqual({ ...migratedTrig }, { owner_host_id: "host-a", generation: 4 });
    NodeAssert.equal(
      legacyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('bot_tombstones', 'trigger_tombstones')",
        )
        .all().length,
      0,
    );
  },
);

NodeTest.test(
  "authenticates legitimate idempotent completed ACK even after owner switches any -> pinned or revokes grant (Review 4)",
  async (t) => {
    const fx = fixture(t);

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:ack", name: "Ack Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:ack",
          botId: "bot:ack",
          title: "Ack Timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:ack", name: "Ack Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:ack",
          botId: "bot:ack",
          title: "Ack Timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });

    fx.advanceBy(60_000);
    await fx.plane.alarm();

    const claimB = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:ack"],
          eligibleTaskIds: ["task:ack"],
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(claimB);

    // Host B completes and ACKs the dispatch cleanly.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: claimB.dispatchId,
          leaseToken: claimB.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      200,
    );

    // Owner switches bot from any -> pinned AND revokes Host B's grant!
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:ack", name: "Ack Bot", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:ack",
          botId: "bot:ack",
          title: "Ack Timer",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
        },
      ],
    });
    fx.setHosts({
      "host-a": { secret: SECRET_A },
      "host-b": { secret: SECRET_B },
      "host-c": { secret: SECRET_C },
    });

    // Host B retries its legitimate completed ACK (winning host + winning lease token) -> MUST return 200!
    const retryAck = await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
      dispatchId: claimB.dispatchId,
      leaseToken: claimB.leaseToken,
      outcome: "succeeded",
    });
    NodeAssert.equal(retryAck.status, 200);
    NodeAssert.deepEqual(await retryAck.json(), { ok: true, status: "acked" });

    // Wrong lease token from Host B or winning token from Host C after any -> pinned fails closed with 404.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: claimB.dispatchId,
          leaseToken: "f".repeat(48),
          outcome: "succeeded",
        })
      ).status,
      404,
    );
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-c", SECRET_C, {
          dispatchId: claimB.dispatchId,
          leaseToken: claimB.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      404,
    );
  },
);

NodeTest.test(
  "invalidates pending and leased old webhook deliveries and replays on webhook token rotation (Review 5)",
  async (t) => {
    const fx = fixture(t);
    const oldToken = "tok_" + "o".repeat(32);
    const newToken = "tok_" + "n".repeat(32);
    const schedule = {
      type: "webhook",
      signature: null,
      dedupe: { replayKey: "{{body.eventId}}" },
    };

    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:rot", name: "Rot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:rot",
          botId: "bot:rot",
          title: "Rot Hook",
          enabled: true,
          schedule,
          webhookToken: oldToken,
        },
      ],
    });
    await fx.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:rot", name: "Rot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:rot",
          botId: "bot:rot",
          title: "Rot Hook",
          enabled: true,
          schedule,
        },
      ],
    });

    // Accept 2 deliveries under oldToken; Host B claims 1 (leased), 1 stays pending.
    NodeAssert.equal(
      (await fx.webhookCall("task:rot", oldToken, { body: '{"eventId":"ev-1"}' })).status,
      202,
    );
    NodeAssert.equal(
      (await fx.webhookCall("task:rot", oldToken, { body: '{"eventId":"ev-2"}' })).status,
      202,
    );
    const leasedOld = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:rot"],
          eligibleTaskIds: ["task:rot"],
          maxClaims: 1,
        })
      ).json()
    ).dispatches[0];
    NodeAssert.ok(leasedOld);

    // Owner rotates webhook token -> BOTH pending AND leased old deliveries are invalidated immediately!
    const rotRes = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:rot", name: "Rot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:rot",
          botId: "bot:rot",
          title: "Rot Hook",
          enabled: true,
          schedule,
          webhookToken: newToken,
          webhookTokenRotated: true,
        },
      ],
    });
    NodeAssert.equal(rotRes.status, 200);

    const activeOld = fx.db
      .prepare(
        "SELECT COUNT(*) AS count FROM dispatches WHERE task_id = ? AND status IN ('pending', 'leased')",
      )
      .all("task:rot")[0].count;
    NodeAssert.equal(activeOld, 0);

    // Host B cannot renew or ack its old lease, and cannot poll the old pending delivery.
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
          dispatchId: leasedOld.dispatchId,
          leaseToken: leasedOld.leaseToken,
        })
      ).status,
      409,
    );
    NodeAssert.equal(
      (
        await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
          dispatchId: leasedOld.dispatchId,
          leaseToken: leasedOld.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      409,
    );
    const pollAfterRotate = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:rot"],
          eligibleTaskIds: ["task:rot"],
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(pollAfterRotate.length, 0);

    // Old token fails with 404; fresh event on newToken (even reusing ev-1 replayKey) succeeds and is claimable.
    NodeAssert.equal(
      (await fx.webhookCall("task:rot", oldToken, { body: '{"eventId":"ev-1"}' })).status,
      404,
    );
    NodeAssert.equal(
      (await fx.webhookCall("task:rot", newToken, { body: '{"eventId":"ev-1"}' })).status,
      202,
    );
    const freshClaim = (
      await (
        await fx.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:rot"],
          eligibleTaskIds: ["task:rot"],
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(freshClaim.length, 1);
  },
);

NodeTest.test(
  "enforces strict query allowlist stripping code/pass/sid and unlisted params while preserving safe templating (Review 6)",
  async (t) => {
    // Direct unit check on retainAllowedQuery.
    const schedule = {
      type: "webhook",
      signature: null,
      filters: [
        { path: "query.workspace", op: "equals", value: "eng" },
        // Sensitive names declared in filters are STILL blocked!
        { path: "query.code", op: "exists" },
      ],
      dedupe: { replayKey: "{{query.event}}-{{query.delivery_ref}}-{{query.sid}}" },
    };
    const filteredQuery = retainAllowedQuery(
      "source=gh&event=push&workspace=eng&delivery_ref=r1&code=oauth_code_1&pass=p1&sid=s1&auth_code=a1&userPass=up1&phpsessid=ps1&unlisted=drop",
      schedule,
    );
    NodeAssert.equal(filteredQuery, "source=gh&event=push&workspace=eng&delivery_ref=r1");

    // End-to-end check through worker + DO storage.
    const fx = fixture(t);
    const token = "tok_" + "q".repeat(32);
    const tokenBlocked = "tok_" + "x".repeat(32);
    await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:q", name: "Query Bot", enabled: true, cloudMode: "pinned" }],
      triggers: [
        {
          taskId: "task:q-safe",
          botId: "bot:q",
          title: "Safe Query",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: null,
            filters: [{ path: "query.workspace", op: "equals", value: "eng" }],
          },
          webhookToken: token,
        },
        {
          taskId: "task:q-sens",
          botId: "bot:q",
          title: "Sensitive Query Filter",
          enabled: true,
          schedule: {
            type: "webhook",
            signature: null,
            filters: [{ path: "query.code", op: "equals", value: "oauth_123" }],
          },
          webhookToken: tokenBlocked,
        },
      ],
    });

    const res = await fx.webhookCall("task:q-safe", token, {
      headers: { "content-type": "application/json" },
      query:
        "source=gh&workspace=eng&code=oauth_123&pass=secret_pw&sid=sess_xyz&user_pass=pw2&authCode=ac9&jsessionid=js1&random_extra=drop_me",
      body: '{"ok":true}',
    });
    NodeAssert.equal(res.status, 202);

    const [stored] = fx.db
      .prepare("SELECT payload_json FROM dispatches WHERE task_id = ?")
      .all("task:q-safe");
    for (const leaked of [
      "oauth_123",
      "secret_pw",
      "sess_xyz",
      "pw2",
      "ac9",
      "js1",
      "drop_me",
      "random_extra",
    ]) {
      NodeAssert.ok(!stored.payload_json.includes(leaked), `unexpected query leak: ${leaked}`);
    }
    const parsedPayload = JSON.parse(stored.payload_json);
    NodeAssert.equal(parsedPayload.query, "source=gh&workspace=eng");

    // Sensitive query param referenced in filter is stripped before filtering (fails closed -> filtered).
    const sensRes = await fx.webhookCall("task:q-sens", tokenBlocked, {
      headers: { "content-type": "application/json" },
      query: "code=oauth_123",
      body: '{"ok":true}',
    });
    NodeAssert.equal(sensRes.status, 202);
    NodeAssert.equal(sensRes.headers.get("x-t3-hook-outcome"), "filtered");
  },
);

NodeTest.test(
  "authenticates unknown webhooks in 1 SQL statement with 5000 due triggers, bounds due batches + alarms, enforces actual UTF-8 poll budget, bounds dedupe expansion, and enforces delivery age on claim (Review 7)",
  async (t) => {
    // 7a) 5,000 due triggers: unknown/wrong-token hook executes exactly 1 SQL statement,
    // and alarm processes bounded batches with immediate continuation alarms.
    const fx = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      limits: { maxDueTriggersPerTick: 50 },
    });
    const now = fx.getNow();
    fx.db
      .prepare(
        `INSERT INTO bots(bot_id, name, enabled, cloud_mode, pinned_host_id, owner_host_id, generation, updated_at)
         VALUES ('bot:bulk', 'Bulk', 1, 'pinned', 'host-a', 'host-a', 1, ?)`,
      )
      .run(now);
    const insertTrig = fx.db.prepare(
      `INSERT INTO triggers(
         task_id, bot_id, title, enabled, schedule_type, schedule_json, schedule_fingerprint,
         time_zone, webhook_token_hash, webhook_secret, next_run_at, last_enqueued_slot,
         generation, revision, updated_at
       ) VALUES (?, 'bot:bulk', 'Bulk', 1, 'interval', '{"type":"interval","everyMs":60000}',
                 '{"type":"interval","everyMs":60000}', 'UTC', NULL, NULL, ?, NULL, 1, 1, ?)`,
    );
    fx.db.exec("BEGIN");
    for (let i = 0; i < 5000; i += 1) {
      insertTrig.run(`task:bulk-${i}`, now - 1000, now);
    }
    fx.db.exec("COMMIT");

    fx.resetSqlCount();
    const unknownHookRes = await fx.webhookCall("task:does-not-exist", "tok_" + "z".repeat(32), {
      body: "{}",
    });
    NodeAssert.equal(unknownHookRes.status, 404);
    NodeAssert.equal(fx.getSqlCount(), 1);

    // Bounded alarm batch: processes only 50 of 5000 due triggers and schedules immediate continuation alarm.
    fx.resetSqlCount();
    await fx.plane.alarm();
    const alarmSqlCount = fx.getSqlCount();
    NodeAssert.ok(
      alarmSqlCount < 250,
      `expected bounded SQL count (<250) for 50-trigger batch, got ${alarmSqlCount}`,
    );
    const [enqueuedAfterOneBatch] = fx.db
      .prepare("SELECT COUNT(*) AS count FROM dispatches WHERE bot_id = 'bot:bulk'")
      .all();
    NodeAssert.equal(enqueuedAfterOneBatch.count, 50);
    NodeAssert.equal(fx.getAlarm(), now + 100);

    // Second continuation alarm drains the next 50 triggers cleanly.
    await fx.plane.alarm();
    const [enqueuedAfterTwoBatches] = fx.db
      .prepare("SELECT COUNT(*) AS count FROM dispatches WHERE bot_id = 'bot:bulk'")
      .all();
    NodeAssert.equal(enqueuedAfterTwoBatches.count, 100);

    // 7b) Actual UTF-8 poll byte budget even with 4-byte Unicode emoji IDs and multi-byte JSON strings.
    const fxUni = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"), {
      limits: { maxPollResponseBytes: 3000 },
    });
    const emojiBotId = "🚀".repeat(120); // 240 UTF-16 code units, 480 UTF-8 bytes!
    const emojiTaskIds = Array.from({ length: 5 }, (_, i) => `🔥${i}_${"🎯".repeat(110)}`);
    const uniSync = await fxUni.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: emojiBotId, name: "Unicode Bot", enabled: true, cloudMode: "pinned" }],
      triggers: emojiTaskIds.map((taskId) => ({
        taskId,
        botId: emojiBotId,
        title: "Unicode Trigger",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
      })),
    });
    NodeAssert.equal(uniSync.status, 200);
    fxUni.advanceBy(60_000);
    await fxUni.plane.alarm();

    const uniPollRes = await fxUni.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
      eligibleBotIds: [emojiBotId],
      eligibleTaskIds: emojiTaskIds,
      maxClaims: 10,
    });
    const uniPollRawText = await uniPollRes.text();
    const uniPollActualUtf8Bytes = NodeBuffer.Buffer.byteLength(uniPollRawText, "utf8");
    const uniPollJson = JSON.parse(uniPollRawText);
    NodeAssert.ok(uniPollJson.dispatches.length >= 2, "should claim multiple Unicode items");
    NodeAssert.ok(
      uniPollJson.dispatches.length < 5,
      "should stop before exceeding actual UTF-8 response budget",
    );
    NodeAssert.ok(
      uniPollActualUtf8Bytes <= 3000,
      `actual UTF-8 response bytes (${uniPollActualUtf8Bytes}) exceeded budget (3000)`,
    );
    // Unclaimed items were NEVER bumped or leased before breaking!
    const untouched = fxUni.db
      .prepare("SELECT attempt_count FROM dispatches WHERE status = 'pending'")
      .all();
    NodeAssert.equal(untouched.length, 5 - uniPollJson.dispatches.length);
    NodeAssert.ok(untouched.every((r) => r.attempt_count === 0));

    // 7c) Bound dedupe template expansion (64 repeats of 1 MiB body must be rejected & never OOM).
    NodeAssert.equal(
      validateSchedule({
        type: "webhook",
        signature: null,
        dedupe: { replayKey: "{{body}}".repeat(64) },
      }),
      false,
    );
    NodeAssert.equal(
      validateSchedule({
        type: "webhook",
        signature: null,
        dedupe: { replayKey: "{{body}}-{{body}}" },
      }),
      false,
    );
    const oneMiBBody = JSON.stringify({ big: "x".repeat(1024 * 1024 - 20) });
    const hugeReq = {
      method: "POST",
      path: "/v1/hooks/t",
      query: "",
      headers: { "content-type": "application/json" },
      bodyText: oneMiBBody,
    };
    NodeAssert.equal(resolveReplayKey("{{body}}".repeat(64), hugeReq), null);
    NodeAssert.equal(resolveReplayKey("{{body.big}}".repeat(16), hugeReq), null);
    // Single {{body}} within MAX_DEDUPE_EXPANSION_BYTES still hashes identically to sha256Hex.
    NodeAssert.ok(NodeBuffer.Buffer.byteLength(oneMiBBody, "utf8") <= MAX_DEDUPE_EXPANSION_BYTES);
    NodeAssert.equal(resolveReplayKey("{{body}}", hugeReq), sha256Hex(oneMiBBody));

    // 7d) Delivery age applies on claim:
    // - Claiming before maxDeliveryAgeMinutes succeeds, and renewing/acking within lease after age passes succeeds.
    // - Polling at or after maxDeliveryAgeMinutes (even with NO alarm) expires and never claims.
    // - Nacking/losing a lease past maxDeliveryAgeMinutes dead-letters as expired so no second claim occurs.
    const fxAge = fixture(t, Date.parse("2026-07-01T12:00:00.000Z"));
    const ageToken = "tok_" + "d".repeat(32);
    await fxAge.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      timeZone: "UTC",
      bots: [{ botId: "bot:age", name: "Age Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:age",
          botId: "bot:age",
          title: "Age Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 5 },
          webhookToken: ageToken,
        },
      ],
    });
    await fxAge.hostPost("/v1/hosts/sync", "host-b", SECRET_B, {
      timeZone: "UTC",
      bots: [{ botId: "bot:age", name: "Age Bot", enabled: true, cloudMode: "any" }],
      triggers: [
        {
          taskId: "task:age",
          botId: "bot:age",
          title: "Age Hook",
          enabled: true,
          schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 5 },
        },
      ],
    });

    // Enqueue 4 deliveries at T = 0.
    for (let i = 1; i <= 4; i += 1) {
      NodeAssert.equal(
        (await fxAge.webhookCall("task:age", ageToken, { body: JSON.stringify({ n: i }) })).status,
        202,
      );
    }

    // At T = 4m50s (within 5m), claim 3 deliveries (leave 4th pending).
    fxAge.advanceBy(4 * 60_000 + 50_000);
    const claimed3 = (
      await (
        await fxAge.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
          eligibleBotIds: ["bot:age"],
          eligibleTaskIds: ["task:age"],
          maxClaims: 3,
          leaseMs: 30_000,
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(claimed3.length, 3);
    const [dFinish, dNack, dTimeout] = claimed3;

    // dNack retries at +15s (T = 5m05s >= expires_at = 5m00s) -> immediately dead/expired!
    const nackExp = await fxAge.hostPost("/v1/hosts/nack", "host-a", SECRET_A, {
      dispatchId: dNack.dispatchId,
      leaseToken: dNack.leaseToken,
      retryable: true,
      retryAfterMs: 15_000,
    });
    NodeAssert.equal(nackExp.status, 200);
    NodeAssert.deepEqual(await nackExp.json(), { ok: true, status: "dead" });

    // Advance 15s to T = 5m05s (past maxDeliveryAgeMinutes=5m, NO alarm run, still inside dFinish's 30s lease).
    fxAge.advanceBy(15_000);

    // 4th pending delivery is expired on claim (0 dispatches for Host B).
    const pollBExpired = (
      await (
        await fxAge.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:age"],
          eligibleTaskIds: ["task:age"],
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(pollBExpired.length, 0);

    // dFinish was claimed in time -> renew and ack STILL succeed past 5m because delivery age applies on claim!
    NodeAssert.equal(
      (
        await fxAge.hostPost("/v1/hosts/renew", "host-a", SECRET_A, {
          dispatchId: dFinish.dispatchId,
          leaseToken: dFinish.leaseToken,
          leaseMs: 30_000,
        })
      ).status,
      200,
    );
    NodeAssert.equal(
      (
        await fxAge.hostPost("/v1/hosts/ack", "host-a", SECRET_A, {
          dispatchId: dFinish.dispatchId,
          leaseToken: dFinish.leaseToken,
          outcome: "succeeded",
        })
      ).status,
      200,
    );

    // Advance past dTimeout's lease expiry -> reclaimed as dead/expired so Host B cannot claim it.
    fxAge.advanceBy(20_000);
    const pollBAfterTimeout = (
      await (
        await fxAge.hostPost("/v1/hosts/poll", "host-b", SECRET_B, {
          eligibleBotIds: ["bot:age"],
          eligibleTaskIds: ["task:age"],
        })
      ).json()
    ).dispatches;
    NodeAssert.equal(pollBAfterTimeout.length, 0);
    const [timeoutRow] = fxAge.db
      .prepare("SELECT status, ack_outcome FROM dispatches WHERE dispatch_id = ?")
      .all(dTimeout.dispatchId);
    NodeAssert.deepEqual({ ...timeoutRow }, { status: "dead", ack_outcome: "expired" });
  },
);

NodeTest.test(
  "mirrors share one event lease across polls, delays, cooldown and acknowledgement",
  async (t) => {
    const fx = fixture(t);
    const botId = "bot:shared";
    const taskId = "task:shared";
    const ref = "refs/heads/other";
    const event = {
      type: "git.remote_ref.updated",
      ref,
      previousSha: "a".repeat(40),
      sha: "b".repeat(40),
    };
    const inventory = {
      bots: [{ botId, name: "Shared", cloudMode: "any", enabled: true }],
      triggers: [
        {
          botId,
          taskId,
          title: "Updates",
          enabled: true,
          schedule: {
            type: "event",
            event: event.type,
            ref,
            delaySeconds: 30,
            cooldownSeconds: 60,
          },
        },
      ],
    };
    for (const [host, secret] of [
      ["host-a", SECRET_A],
      ["host-b", SECRET_B],
    ]) {
      const sync = await fx.hostPost("/v1/hosts/sync", host, secret, {
        ...inventory,
        environmentId: host,
        timeZone: "UTC",
      });
      NodeAssert.equal(sync.status, 200);
      NodeAssert.deepEqual((await sync.json()).rejectedTaskIds ?? [], []);
    }
    const poll = async (host, secret, events) => {
      const response = await fx.hostPost("/v1/hosts/poll", host, secret, {
        eligibleBotIds: [botId],
        eligibleTaskIds: [taskId],
        eventReports: events?.map((data) => ({ taskId, botId, event: data })),
      });
      NodeAssert.equal(response.status, 200);
      const result = await response.json();
      NodeAssert.equal(result.deferredReports, undefined);
      return result.dispatches;
    };
    const owner = (events) => poll("host-a", SECRET_A, events);
    const peer = (events) => poll("host-b", SECRET_B, events);
    const count = () => fx.db.prepare("SELECT count(*) n FROM dispatches").get().n;
    const deferred = await fx.hostPost("/v1/hosts/poll", "host-c", SECRET_C, {
      eligibleBotIds: [botId],
      eligibleTaskIds: [taskId],
      eventReports: [{ botId, taskId, event }],
    });
    NodeAssert.deepEqual((await deferred.json()).deferredReports, [0]);
    await owner([
      { ...event, ref: "HEAD" },
      { ...event, sha: "invalid" },
    ]);
    NodeAssert.equal(count(), 0);
    NodeAssert.deepEqual(await owner([event]), []);
    NodeAssert.deepEqual(await peer([{ ...event, previousSha: "c".repeat(40) }]), []);
    NodeAssert.equal(count(), 1);
    fx.advanceBy(30000);
    NodeAssert.deepEqual(await owner(undefined), []);
    const [lease] = await peer([]);
    NodeAssert.equal(lease.kind, "event");
    NodeAssert.deepEqual(lease.event, event);
    NodeAssert.deepEqual(await owner([event]), []);
    const ack = await fx.hostPost("/v1/hosts/ack", "host-b", SECRET_B, {
      dispatchId: lease.dispatchId,
      leaseToken: lease.leaseToken,
      outcome: "succeeded",
    });
    NodeAssert.equal(ack.status, 200);
    const next = { ...event, sha: "d".repeat(40) };
    await owner([next]);
    NodeAssert.equal(count(), 1);
    fx.advanceBy(61000);
    await owner([event]);
    NodeAssert.equal(count(), 1);
    await peer([next]);
    NodeAssert.equal(count(), 2);
    fx.advanceBy(30000);
    NodeAssert.deepEqual((await owner([]))[0].event, next);
    for (const enabled of [false, true]) {
      const sync = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        ...inventory,
        timeZone: "UTC",
        triggers: [{ ...inventory.triggers[0], enabled }],
      });
      NodeAssert.equal(sync.status, 200);
    }
    fx.advanceBy(130000);
    NodeAssert.deepEqual(await peer([]), []);
    const third = { ...event, sha: "e".repeat(40) };
    await owner([third]);
    fx.advanceBy(30000);
    const [committed] = await peer([]);
    const confirmed = await fx.hostPost("/v1/hosts/renew", "host-b", SECRET_B, {
      dispatchId: committed.dispatchId,
      leaseToken: committed.leaseToken,
      commit: true,
    });
    NodeAssert.equal(confirmed.status, 200);
    fx.advanceBy(121000);
    const fourth = { ...event, sha: "f".repeat(40) };
    const waiting = await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
      eligibleBotIds: [botId],
      eligibleTaskIds: [taskId],
      eventReports: [{ botId, taskId, event: fourth }],
    });
    NodeAssert.deepEqual((await waiting.json()).deferredReports, [0]);
    fx.setHosts({ "host-a": { secret: SECRET_A }, "host-b": { secret: SECRET_B } });
    NodeAssert.deepEqual(await owner([fourth]), []);
    fx.advanceBy(30000);
    NodeAssert.deepEqual((await owner([]))[0].event, fourth);
  },
);

NodeTest.test(
  "pinned events require owner authority and only native facts reach the executor",
  async (t) => {
    const fx = fixture(t);
    const botId = "bot:disk",
      taskId = "task:disk";
    const event = {
      type: "host.disk.low",
      startedAt: 1234,
      level: "severe",
      freeBytes: 123,
      recoveryBytes: null,
    };
    const sync = await fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
      environmentId: "env-a",
      timeZone: "UTC",
      bots: [{ botId, name: "Disk", cloudMode: "pinned", enabled: true }],
      triggers: [
        {
          botId,
          taskId,
          title: "Disk",
          enabled: true,
          schedule: { type: "event", event: event.type },
        },
      ],
    });
    NodeAssert.equal(sync.status, 200);
    const poll = async (host, secret, reports) =>
      (
        await (
          await fx.hostPost("/v1/hosts/poll", host, secret, {
            eligibleBotIds: [botId],
            eligibleTaskIds: [taskId],
            eventReports: reports.map((data) => ({ taskId, botId, event: data })),
          })
        ).json()
      ).dispatches;
    NodeAssert.deepEqual(await poll("host-b", SECRET_B, [event]), []);
    NodeAssert.deepEqual(await poll("host-a", SECRET_A, []), []);
    const [job] = await poll("host-a", SECRET_A, [{ ...event, prompt: "untrusted" }]);
    NodeAssert.deepEqual(job.event, event);
  },
);

NodeTest.test(
  "any host yields under pressure, fails over before launch and keeps retries on the committed executor",
  async (t) => {
    const fx = fixture(t);
    const botId = "bot:pool",
      taskId = "task:pool";
    const hosts = [
      ["host-a", SECRET_A],
      ["host-b", SECRET_B],
    ];
    for (const [id, secret] of hosts) {
      const res = await fx.hostPost("/v1/hosts/sync", id, secret, {
        environmentId: id,
        timeZone: "UTC",
        bots: [{ botId, name: "Pool", enabled: true, cloudMode: "any" }],
        triggers: [
          {
            botId,
            taskId,
            title: "Pool",
            enabled: true,
            schedule: { type: "interval", everyMs: 300000 },
          },
        ],
      });
      NodeAssert.equal(res.status, 200);
    }
    const poll = async (i, underPressure = false) =>
      (
        await (
          await fx.hostPost("/v1/hosts/poll", ...hosts[i], {
            eligibleBotIds: [botId],
            eligibleTaskIds: [taskId],
            underPressure,
            leaseMs: 30000,
          })
        ).json()
      ).dispatches;
    fx.advanceBy(300000);
    NodeAssert.deepEqual(await poll(0, true), []);
    const [first] = await poll(1);
    fx.advanceBy(31000);
    const [second] = await poll(0);
    NodeAssert.equal(second.dispatchId, first.dispatchId);
    const commit = (i, lease) =>
      fx.hostPost("/v1/hosts/renew", ...hosts[i], {
        dispatchId: lease.dispatchId,
        leaseToken: lease.leaseToken,
        leaseMs: 30000,
        commit: true,
      });
    NodeAssert.equal((await commit(1, first)).status, 409);
    NodeAssert.equal((await commit(0, second)).status, 200);
    fx.advanceBy(31000);
    NodeAssert.deepEqual(await poll(1), []);
    const [retry] = await poll(0, true);
    NodeAssert.equal(retry.dispatchId, second.dispatchId);
    NodeAssert.equal(retry.attempt, 3);
    fx.advanceBy(238000);
    NodeAssert.deepEqual(await poll(0, true), []);
    NodeAssert.deepEqual(await poll(1, true), []);
    fx.advanceBy(16000);
    NodeAssert.equal((await poll(0, true)).length, 1);
    NodeAssert.deepEqual(await poll(1, true), []);
  },
);

NodeTest.test(
  "a disk episode follows the reporting machine, with independent cooldowns",
  async (t) => {
    const fx = fixture(t);
    const botId = "bot:local-disk",
      taskId = "task:local-disk";
    const event = {
      type: "host.disk.low",
      startedAt: 1234,
      level: "severe",
      freeBytes: 123,
      recoveryBytes: null,
    };
    const hosts = [
      ["host-a", SECRET_A],
      ["host-b", SECRET_B],
    ];
    for (const [id, secret] of hosts) {
      const sync = await fx.hostPost("/v1/hosts/sync", id, secret, {
        environmentId: id,
        timeZone: "UTC",
        bots: [{ botId, name: "Disk", cloudMode: "any", enabled: true }],
        triggers: [
          {
            botId,
            taskId,
            title: "Disk",
            enabled: true,
            schedule: { type: "event", event: event.type, delaySeconds: 10 },
          },
        ],
      });
      NodeAssert.equal(sync.status, 200);
    }
    const poll = async (i, send) =>
      (
        await (
          await fx.hostPost("/v1/hosts/poll", ...hosts[i], {
            eligibleBotIds: [botId],
            eligibleTaskIds: [taskId],
            eventReports: send ? [{ taskId, botId, event }] : [],
          })
        ).json()
      ).dispatches;
    NodeAssert.deepEqual(await poll(0, true), []);
    fx.advanceBy(10000);
    NodeAssert.deepEqual(await poll(1, true), []);
    const [a] = await poll(0, false);
    fx.advanceBy(10000);
    const [b] = await poll(1, false);
    NodeAssert.notEqual(a.dispatchId, b.dispatchId);
    NodeAssert.deepEqual(a.event, event);
    NodeAssert.deepEqual(b.event, event);
  },
);

NodeTest.test(
  "a partial sync removes eligibility without tombstoning an omitted pinned trigger",
  async (t) => {
    const fx = fixture(t);
    const botId = "bot:partial",
      taskId = "task:partial";
    const sync = (extra) =>
      fx.hostPost("/v1/hosts/sync", "host-a", SECRET_A, {
        timeZone: "UTC",
        bots: [{ botId, name: "Pinned", cloudMode: "pinned", enabled: true }],
        triggers: [
          {
            botId,
            taskId,
            title: "Timer",
            enabled: true,
            schedule: { type: "interval", everyMs: 60000 },
          },
        ],
        ...extra,
      });
    NodeAssert.equal((await sync({})).status, 200);
    NodeAssert.equal((await sync({ partialInventory: true, triggers: [] })).status, 200);
    fx.advanceBy(60000);
    const poll = async () =>
      (
        await (
          await fx.hostPost("/v1/hosts/poll", "host-a", SECRET_A, {
            eligibleBotIds: [botId],
            eligibleTaskIds: [taskId],
          })
        ).json()
      ).dispatches;
    NodeAssert.deepEqual(await poll(), []);
    NodeAssert.equal((await (await sync({})).json()).rejectedTaskIds, undefined);
    NodeAssert.equal((await poll())[0].taskId, taskId);
  },
);
