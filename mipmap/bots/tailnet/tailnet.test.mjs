import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import { createTailnetEntry, TailnetReplayGuard } from "../tailnet-entry.mjs";
import innerWorker, { BotControlPlane } from "../worker.mjs";
import { loadGatewayConfig, validateGatewayConfigObject } from "./config.mjs";
import {
  buildSignedEnvelope,
  computeEnvelopeSignature,
  DEFAULT_TRANSPORT_PATH,
  HEADER_GATEWAY_ID,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  HEADER_VERSION,
} from "./envelope.mjs";
import { createGatewayServer } from "./gateway.mjs";
import {
  createTailscaleVerifier,
  EXPECTED_TAILSCALE_HEADERS_INFO,
  validateTailscaleStatus,
} from "./tailscale.mjs";

const HOST_SECRET_A = "H".repeat(32) + "-host-secret-alpha";
const GATEWAY_SECRET_1 = "G".repeat(32) + "-gateway-secret-mac1";
const GATEWAY_SECRET_2 = "K".repeat(32) + "-gateway-secret-mac2";
const GATEWAY_SECRET_3 = "M".repeat(32) + "-gateway-secret-mac3";
const WEBHOOK_TOKEN = "wh_tok_secret_1234567890abcdef";
const WEBHOOK_HMAC_SECRET = "wh_hmac_secret_1234567890abcdef";
const TEST_TAILNET = "tailnet-example.ts.net";

function createSqliteStorage(t) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  t.after(() => db.close());
  let alarmAt = null;
  return {
    db,
    getAlarm: () => alarmAt,
    storage: {
      sql: {
        exec(query, ...args) {
          const stmt = db.prepare(query);
          const rows = stmt.all(...args);
          return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
        },
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (deadline) => {
        alarmAt = deadline;
      },
    },
  };
}

function createWorkerFixture(t, options) {
  let now = options?.initialNow ?? Date.parse("2026-07-01T12:00:00.000Z");
  let innerCallCount = 0;

  const botStore = createSqliteStorage(t);
  const replayGuards = new Map();

  const hostsJson = JSON.stringify({
    "host-a": { secret: HOST_SECRET_A },
  });
  const gatewaysJson = JSON.stringify(
    options?.gateways ?? {
      "gw-mac-1": { secret: GATEWAY_SECRET_1 },
      "gw-mac-2": { secret: GATEWAY_SECRET_2 },
      "gw-mac-3": { secret: GATEWAY_SECRET_3 },
    },
  );

  const plane = new BotControlPlane(
    { storage: botStore.storage },
    { ULTRA_BOTS_HOSTS_JSON: hostsJson },
    { now: () => now },
  );

  const getReplayGuard = (name) => {
    let entry = replayGuards.get(name);
    if (!entry) {
      const store = createSqliteStorage(t);
      const guard = new TailnetReplayGuard(
        { storage: store.storage },
        {},
        { now: () => now, maxNonces: options?.maxNonces },
      );
      entry = { guard, store };
      replayGuards.set(name, entry);
    }
    return entry;
  };

  const countingInner = {
    async fetch(request, env, ctx) {
      innerCallCount += 1;
      return innerWorker.fetch(request, env, ctx);
    },
  };

  const entryWorker = createTailnetEntry({
    innerWorker: countingInner,
    now: () => now,
    fetchJwks: options?.fetchJwks,
  });

  const env = {
    ULTRA_BOTS_HOSTS_JSON: hostsJson,
    ULTRA_BOTS_GATEWAYS_JSON: gatewaysJson,
    ...options?.extraEnv,
    BOT_CONTROL_PLANE: {
      idFromName: (name) => name,
      get: () => ({ fetch: (url, init) => plane.fetch(new Request(url, init)) }),
    },
    TAILNET_REPLAY_GUARD: {
      idFromName: (name) => name,
      get: (name) => ({
        fetch: (url, init) => getReplayGuard(name).guard.fetch(new Request(url, init)),
      }),
    },
  };

  return {
    entryWorker,
    env,
    plane,
    getReplayGuard,
    getInnerCallCount: () => innerCallCount,
    getNow: () => now,
    setNow: (v) => {
      now = v;
    },
    advanceBy: (ms) => {
      now += ms;
    },
  };
}

function makeTailscaleFixtures(overrides) {
  const selfDns = overrides?.selfDns ?? `mac-one.${TEST_TAILNET}.`;
  const listenPort = overrides?.listenPort ?? 3786;
  const servePort = overrides?.servePort ?? 9443;
  const servePath = overrides?.servePath ?? "/.well-known/ultra-bots/";
  const selfHostPort = `${selfDns.replace(/\.$/, "")}:${servePort}`;

  const statusJson = overrides?.statusJson ?? {
    BackendState: "Running",
    Self: {
      DNSName: selfDns,
      TailscaleIPs: ["100.64.0.10", "fd7a:115c:a1e0::10"],
      Online: true,
      UserID: 1001,
    },
    CurrentTailnet: {
      Name: TEST_TAILNET,
      MagicDNSSuffix: TEST_TAILNET,
    },
    User: {
      1001: { ID: 1001, LoginName: "operator@example.com", DisplayName: "Operator" },
      1002: { ID: 1002, LoginName: "other@example.com", DisplayName: "Other" },
    },
    Peer: {
      "peer-1": {
        DNSName: `mac-two.${TEST_TAILNET}.`,
        TailscaleIPs: ["100.64.0.20", "fd7a:115c:a1e0::20"],
        Online: true,
        UserID: 1001,
      },
      "peer-other-user": {
        DNSName: `mac-other.${TEST_TAILNET}.`,
        TailscaleIPs: ["100.64.0.21"],
        Online: true,
        UserID: 1002,
      },
      "peer-offline": {
        DNSName: `mac-offline.${TEST_TAILNET}.`,
        TailscaleIPs: ["100.64.0.22"],
        Online: false,
        UserID: 1001,
      },
    },
  };

  const serveJson = overrides?.serveJson ?? {
    TCP: {
      [String(servePort)]: { HTTPS: true },
    },
    Web: {
      [selfHostPort]: {
        Handlers: {
          "/": { Proxy: "http://127.0.0.1:3773" },
          "/.well-known/t3/management/": { Proxy: "http://127.0.0.1:3775" },
          [servePath]: { Proxy: `http://127.0.0.1:${listenPort}` },
        },
      },
    },
    AllowFunnel: {
      [selfHostPort]: false,
    },
  };

  return { statusJson, serveJson, selfHostPort };
}

function rawHttpRequest({ port, method = "GET", path = "/healthz", headers = [], body = "" }) {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: Array.isArray(headers) ? undefined : headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    if (Array.isArray(headers)) {
      for (const [k, v] of headers) {
        const existing = req.getHeader(k);
        if (existing === undefined) {
          req.setHeader(k, v);
        } else if (Array.isArray(existing)) {
          req.setHeader(k, [...existing, v]);
        } else {
          req.setHeader(k, [String(existing), v]);
        }
      }
    }
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function validTailscaleHeaders(hostPort = `mac-one.${TEST_TAILNET}:9443`, extra = {}) {
  return {
    Host: hostPort,
    "X-Forwarded-Host": hostPort,
    "X-Forwarded-Proto": "https",
    "X-Forwarded-For": "100.64.0.20",
    "Tailscale-Headers-Info": EXPECTED_TAILSCALE_HEADERS_INFO,
    "Tailscale-User-Login": "operator@example.com",
    "Tailscale-User-Name": "Operator Example",
    "Tailscale-User-Profile-Pic": "https://example.com/avatar.png",
    ...extra,
  };
}

NodeTest.test(
  "direct Worker access and non-HTTPS requests always return generic 404 even with valid credentials",
  async (t) => {
    const { entryWorker, env, getNow, getInnerCallCount } = createWorkerFixture(t);

    const validEnv = buildSignedEnvelope({
      gatewayId: "gw-mac-1",
      gatewaySecret: GATEWAY_SECRET_1,
      timestampMs: getNow(),
      method: "GET",
      path: "/healthz",
    });

    const directRequests = [
      new Request("https://bots.example/"),
      new Request("https://bots.example/healthz"),
      new Request("https://bots.example/healthz", {
        headers: {
          "x-ultra-host-id": "host-a",
          authorization: `Bearer ${HOST_SECRET_A}`,
        },
      }),
      new Request("https://bots.example/v1/hosts/status", {
        headers: {
          "x-ultra-host-id": "host-a",
          authorization: `Bearer ${HOST_SECRET_A}`,
        },
      }),
      new Request("https://bots.example/v1/hosts/poll", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ultra-host-id": "host-a",
          authorization: `Bearer ${HOST_SECRET_A}`,
        },
        body: JSON.stringify({
          timeZone: "UTC",
          eligibleBotIds: [],
          eligibleTaskIds: [],
        }),
      }),
      new Request(`https://bots.example/v1/hooks/task-1/${WEBHOOK_TOKEN}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
      }),
      // GET on opaque transport path also returns identical generic 404 (not 405).
      new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, { method: "GET" }),
      // Query string on opaque transport path returns generic 404.
      new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}?x=1`, {
        method: "POST",
        body: "{}",
      }),
      // Non-HTTPS transport request with an otherwise valid signed envelope MUST fail closed!
      new Request(`http://bots.example${DEFAULT_TRANSPORT_PATH}`, {
        method: "POST",
        headers: validEnv.headers,
        body: validEnv.bodyBytes,
      }),
    ];

    for (const req of directRequests) {
      const res = await entryWorker.fetch(req, env);
      NodeAssert.equal(res.status, 404);
      NodeAssert.equal(await res.text(), "");
      NodeAssert.equal(res.headers.get("cache-control"), "no-store");
    }
    NodeAssert.equal(getInnerCallCount(), 0);
  },
);

NodeTest.test(
  "redeploy with missing, malformed, or duplicate gateway/host secrets fails closed with generic 404",
  async (t) => {
    const { entryWorker, env, getNow, getInnerCallCount } = createWorkerFixture(t);

    const makeValidRequest = (
      secret = GATEWAY_SECRET_1,
      transportPath = DEFAULT_TRANSPORT_PATH,
    ) => {
      const envl = buildSignedEnvelope({
        transportPath,
        gatewayId: "gw-mac-1",
        gatewaySecret: secret,
        timestampMs: getNow(),
        method: "GET",
        path: "/healthz",
      });
      return new Request(`https://bots.example${transportPath}`, {
        method: "POST",
        headers: envl.headers,
        body: envl.bodyBytes,
      });
    };

    const brokenEnvs = [
      { ...env, ULTRA_BOTS_GATEWAYS_JSON: undefined },
      { ...env, ULTRA_BOTS_GATEWAYS_JSON: "" },
      { ...env, ULTRA_BOTS_GATEWAYS_JSON: "{}" },
      { ...env, ULTRA_BOTS_GATEWAYS_JSON: "not-json" },
      { ...env, ULTRA_BOTS_GATEWAYS_JSON: JSON.stringify({ "gw-mac-1": { secret: "too-short" } }) },
      {
        ...env,
        ULTRA_BOTS_GATEWAYS_JSON: JSON.stringify({ "bad id": { secret: GATEWAY_SECRET_1 } }),
      },
      // Duplicate gateway secret across two gateway IDs must fail closed!
      {
        ...env,
        ULTRA_BOTS_GATEWAYS_JSON: JSON.stringify({
          "gw-mac-1": { secret: GATEWAY_SECRET_1 },
          "gw-mac-2": { secret: GATEWAY_SECRET_1 },
        }),
      },
      // Missing or invalid ULTRA_BOTS_HOSTS_JSON must fail closed even on /healthz!
      { ...env, ULTRA_BOTS_HOSTS_JSON: undefined },
      { ...env, ULTRA_BOTS_HOSTS_JSON: "" },
      { ...env, ULTRA_BOTS_HOSTS_JSON: "{}" },
      { ...env, ULTRA_BOTS_HOSTS_JSON: "not-json" },
      {
        ...env,
        ULTRA_BOTS_HOSTS_JSON: `{"host-a":"invalid","host-a":"${HOST_SECRET_A}"}`,
      },
      {
        ...env,
        ULTRA_BOTS_GATEWAYS_JSON: `{"gw-mac-1":{"secret":"${HOST_SECRET_A}","secre\\u0074":"${GATEWAY_SECRET_1}"}}`,
      },
      { ...env, ULTRA_BOTS_HOSTS_JSON: JSON.stringify({ "host-a": { secret: "weak" } }) },
      // Duplicate host secret across two hosts must fail closed!
      {
        ...env,
        ULTRA_BOTS_HOSTS_JSON: JSON.stringify({
          "host-a": { secret: HOST_SECRET_A },
          "host-b": { secret: HOST_SECRET_A },
        }),
      },
      // Reusing host secret as gateway secret must fail closed!
      {
        ...env,
        ULTRA_BOTS_GATEWAYS_JSON: JSON.stringify({ "gw-mac-1": { secret: HOST_SECRET_A } }),
      },
      // Missing DO bindings must fail closed!
      { ...env, TAILNET_REPLAY_GUARD: undefined },
      { ...env, BOT_CONTROL_PLANE: undefined },
      // Invalid custom transport path must fail closed!
      { ...env, ULTRA_BOTS_TRANSPORT_PATH: "/healthz" },
      { ...env, ULTRA_BOTS_TRANSPORT_PATH: "/v1/hosts/poll" },
      // Partial Cloudflare Access config must fail closed!
      { ...env, ULTRA_BOTS_CF_ACCESS_AUD: "aud_1234567890abcdef" },
      { ...env, ULTRA_BOTS_CF_ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com" },
    ];

    for (const brokenEnv of brokenEnvs) {
      const res = await entryWorker.fetch(makeValidRequest(), brokenEnv);
      NodeAssert.equal(res.status, 404);
      NodeAssert.equal(await res.text(), "");
    }
    const reusedRes = await entryWorker.fetch(makeValidRequest(HOST_SECRET_A), {
      ...env,
      ULTRA_BOTS_GATEWAYS_JSON: JSON.stringify({ "gw-mac-1": { secret: HOST_SECRET_A } }),
    });
    NodeAssert.equal(reusedRes.status, 404);
    NodeAssert.equal(getInnerCallCount(), 0);
  },
);

NodeTest.test(
  "Worker rejects tampered envelopes, GET webhook bodies, expired/future timestamps, replayed nonces, and forbidden inner headers",
  async (t) => {
    const { entryWorker, env, getNow, advanceBy, getReplayGuard, getInnerCallCount } =
      createWorkerFixture(t, { maxNonces: 3 });

    const baseEnvelope = buildSignedEnvelope({
      gatewayId: "gw-mac-1",
      gatewaySecret: GATEWAY_SECRET_1,
      timestampMs: getNow(),
      method: "POST",
      path: "/v1/hosts/poll",
      headers: [
        ["authorization", `Bearer ${HOST_SECRET_A}`],
        ["content-type", "application/json"],
        ["x-ultra-host-id", "host-a"],
      ],
      bodyBytes: Buffer.from(
        JSON.stringify({ timeZone: "UTC", eligibleBotIds: [], eligibleTaskIds: [] }),
      ),
    });

    // 1. Tamper signature
    {
      const headers = { ...baseEnvelope.headers, [HEADER_SIGNATURE]: `v1=${"0".repeat(64)}` };
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers,
          body: baseEnvelope.bodyBytes,
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    // 2. Tamper body whitespace (valid JSON, different raw bytes)
    {
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: baseEnvelope.headers,
          body: `${baseEnvelope.bodyText} `,
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    // 3. Tamper inner path
    {
      const parsed = JSON.parse(baseEnvelope.bodyText);
      parsed.request.path = "/healthz";
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: baseEnvelope.headers,
          body: JSON.stringify(parsed),
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    // 4. Tamper inner headers
    {
      const parsed = JSON.parse(baseEnvelope.bodyText);
      parsed.request.headers[2] = ["x-ultra-host-id", "host-b"];
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: baseEnvelope.headers,
          body: JSON.stringify(parsed),
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    // 5. Expired timestamp (-61s) and far-future timestamp (+61s)
    for (const offsetMs of [-61_000, 61_000]) {
      const stale = buildSignedEnvelope({
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        timestampMs: getNow() + offsetMs,
        method: "GET",
        path: "/healthz",
      });
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: stale.headers,
          body: stale.bodyBytes,
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    // 6. GET webhook with non-empty body rejected by Worker even if validly signed!
    {
      const nonce = NodeCrypto.randomBytes(16).toString("hex");
      const ts = getNow();
      const innerBytes = Buffer.from("unexpected-get-body");
      const bodyObj = {
        v: 1,
        gatewayId: "gw-mac-1",
        timestampMs: ts,
        nonce,
        request: {
          method: "GET",
          path: `/v1/hooks/task-1/${WEBHOOK_TOKEN}`,
          query: "",
          headers: [],
          bodyBase64: innerBytes.toString("base64"),
        },
      };
      const rawOuter = new TextEncoder().encode(JSON.stringify(bodyObj));
      const sig = computeEnvelopeSignature({
        transportPath: DEFAULT_TRANSPORT_PATH,
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        timestampMs: ts,
        nonce,
        method: "GET",
        path: `/v1/hooks/task-1/${WEBHOOK_TOKEN}`,
        query: "",
        headers: [],
        innerBodyBytes: innerBytes,
        rawOuterBodyBytes: rawOuter,
      });
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADER_VERSION]: "1",
            [HEADER_GATEWAY_ID]: "gw-mac-1",
            [HEADER_TIMESTAMP]: String(ts),
            [HEADER_NONCE]: nonce,
            [HEADER_SIGNATURE]: sig,
          },
          body: rawOuter,
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    // 7. Signed envelope attempting to smuggle forbidden inner headers
    for (const forbidden of [
      ["x-ultra-tailnet-signature", "v1=" + "a".repeat(64)],
      ["tailscale-user-login", "spoof@example.com"],
      ["tailscale-headers-info", EXPECTED_TAILSCALE_HEADERS_INFO],
      ["x-forwarded-for", "100.64.0.1"],
      ["cf-connecting-ip", "1.2.3.4"],
    ]) {
      const nonce = NodeCrypto.randomBytes(16).toString("hex");
      const ts = getNow();
      const innerHeaders = [forbidden];
      const bodyObj = {
        v: 1,
        gatewayId: "gw-mac-1",
        timestampMs: ts,
        nonce,
        request: {
          method: "POST",
          path: `/v1/hooks/task-1/${WEBHOOK_TOKEN}`,
          query: "",
          headers: innerHeaders,
          bodyBase64: "",
        },
      };
      const rawOuter = new TextEncoder().encode(JSON.stringify(bodyObj));
      const sig = computeEnvelopeSignature({
        transportPath: DEFAULT_TRANSPORT_PATH,
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        timestampMs: ts,
        nonce,
        method: "POST",
        path: `/v1/hooks/task-1/${WEBHOOK_TOKEN}`,
        query: "",
        headers: innerHeaders,
        innerBodyBytes: new Uint8Array(0),
        rawOuterBodyBytes: rawOuter,
      });
      const res = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADER_VERSION]: "1",
            [HEADER_GATEWAY_ID]: "gw-mac-1",
            [HEADER_TIMESTAMP]: String(ts),
            [HEADER_NONCE]: nonce,
            [HEADER_SIGNATURE]: sig,
          },
          body: rawOuter,
        }),
        env,
      );
      NodeAssert.equal(res.status, 404);
    }

    NodeAssert.equal(getInnerCallCount(), 0);

    // 8. Valid envelope succeeds once, and exact replay is rejected atomically by SQLite DO!
    const firstRes = await entryWorker.fetch(
      new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
        method: "POST",
        headers: baseEnvelope.headers,
        body: baseEnvelope.bodyBytes,
      }),
      env,
    );
    NodeAssert.equal(firstRes.status, 200);
    NodeAssert.equal(getInnerCallCount(), 1);

    const replayRes = await entryWorker.fetch(
      new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
        method: "POST",
        headers: baseEnvelope.headers,
        body: baseEnvelope.bodyBytes,
      }),
      env,
    );
    NodeAssert.equal(replayRes.status, 404);
    NodeAssert.equal(getInnerCallCount(), 1);

    // 9. Capacity cap (maxNonces=3) fails closed on 4th unexpired nonce, then prunes after expiry!
    for (let i = 0; i < 2; i += 1) {
      const okEnv = buildSignedEnvelope({
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        timestampMs: getNow(),
        method: "GET",
        path: "/healthz",
      });
      const r = await entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: okEnv.headers,
          body: okEnv.bodyBytes,
        }),
        env,
      );
      NodeAssert.equal(r.status, 200);
    }
    const fourth = buildSignedEnvelope({
      gatewayId: "gw-mac-1",
      gatewaySecret: GATEWAY_SECRET_1,
      timestampMs: getNow(),
      method: "GET",
      path: "/healthz",
    });
    const capRes = await entryWorker.fetch(
      new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
        method: "POST",
        headers: fourth.headers,
        body: fourth.bodyBytes,
      }),
      env,
    );
    NodeAssert.equal(capRes.status, 404);

    advanceBy(140_000);
    await getReplayGuard("gw:gw-mac-1").guard.alarm();
    const afterPrune = buildSignedEnvelope({
      gatewayId: "gw-mac-1",
      gatewaySecret: GATEWAY_SECRET_1,
      timestampMs: getNow(),
      method: "GET",
      path: "/healthz",
    });
    const afterRes = await entryWorker.fetch(
      new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
        method: "POST",
        headers: afterPrune.headers,
        body: afterPrune.bodyBytes,
      }),
      env,
    );
    NodeAssert.equal(afterRes.status, 200);
  },
);

NodeTest.test(
  "end-to-end loopback gateway -> Worker -> BotControlPlane supports Self & Peer, stripped & unstripped Serve paths, dual auth, webhooks, multi-Mac independence, and category-only zero-leak logs",
  async (t) => {
    const workerFx = createWorkerFixture(t);
    const logs = [];
    const capturedOutbounds = [];

    const mockFetch = async (url, init) => {
      const bodyText = Buffer.from(init.body).toString("utf8");
      capturedOutbounds.push({ url, headers: { ...init.headers }, bodyText });
      return workerFx.entryWorker.fetch(
        new Request(url, { method: init.method, headers: init.headers, body: init.body }),
        workerFx.env,
      );
    };

    const config = validateGatewayConfigObject(
      {
        workerOrigin: "https://bots.example",
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        expectedTailnet: TEST_TAILNET,
        listenHost: "127.0.0.1",
        listenPort: 0,
        servePort: 9443,
        servePath: "/.well-known/ultra-bots/",
        allowedTailscaleLogins: ["operator@example.com"],
        statusCacheMs: 0,
      },
      { skipCliAccessCheck: true, allowEphemeralPortForTest: true },
    );

    const verifier = createTailscaleVerifier({
      cliPath: "/mock/tailscale",
      servePort: 9443,
      servePath: "/.well-known/ultra-bots/",
      listenHost: "127.0.0.1",
      listenPort: 3786,
      expectedTailnet: TEST_TAILNET,
      cacheMs: 0,
      now: () => workerFx.getNow(),
      execFileFn: async (_cmd, args) => {
        const fx = makeTailscaleFixtures({ listenPort: 3786 });
        if (args[0] === "status") return { status: 0, stdout: JSON.stringify(fx.statusJson) };
        if (args[0] === "serve") return { status: 0, stdout: JSON.stringify(fx.serveJson) };
        return { status: 1, stdout: "" };
      },
    });

    const gw = createGatewayServer({
      config,
      verifier,
      fetchImpl: mockFetch,
      now: () => workerFx.getNow(),
      logger: (entry) => logs.push(entry),
    });
    const { port: boundPort } = await gw.listen();
    t.after(() => gw.close());

    // 1. Self calling itself via Tailscale Serve (100.64.0.10 + operator@example.com)
    const selfRes = await rawHttpRequest({
      port: boundPort,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(undefined, { "X-Forwarded-For": "100.64.0.10" }),
    });
    NodeAssert.equal(selfRes.status, 200);
    NodeAssert.deepEqual(JSON.parse(selfRes.bodyText), { ok: true });

    // 2. Unstripped Tailscale Serve path from online remote peer
    const h2 = await rawHttpRequest({
      port: boundPort,
      method: "GET",
      path: "/.well-known/ultra-bots/healthz",
      headers: validTailscaleHeaders(),
    });
    NodeAssert.equal(h2.status, 200);
    NodeAssert.deepEqual(JSON.parse(h2.bodyText), { ok: true });

    // 3. Verify NO Tailscale identity headers or X-Forwarded-* headers ever reached Cloudflare!
    for (const out of capturedOutbounds) {
      const rawCombined = `${JSON.stringify(out.headers)}\n${out.bodyText}`.toLowerCase();
      NodeAssert.equal(rawCombined.includes("tailscale-user-login"), false);
      NodeAssert.equal(rawCombined.includes("tailscale-headers-info"), false);
      NodeAssert.equal(rawCombined.includes("operator@example.com"), false);
      NodeAssert.equal(rawCombined.includes("operator example"), false);
      NodeAssert.equal(rawCombined.includes("x-forwarded-for"), false);
      NodeAssert.equal(rawCombined.includes("x-forwarded-host"), false);
      NodeAssert.equal(rawCombined.includes("x-forwarded-proto"), false);
    }

    // 4. Dual-layer host auth: wrong host secret -> 401 from inner app
    const badHost = await rawHttpRequest({
      port: boundPort,
      method: "GET",
      path: "/v1/hosts/status",
      headers: validTailscaleHeaders(undefined, {
        "X-Ultra-Host-Id": "host-a",
        Authorization: `Bearer ${"X".repeat(32)}`,
      }),
    });
    NodeAssert.equal(badHost.status, 401);

    // 5. Sync a webhook trigger through the gateway, then fire a signed webhook over Tailscale!
    const syncRes = await rawHttpRequest({
      port: boundPort,
      method: "POST",
      path: "/v1/hosts/sync",
      headers: validTailscaleHeaders(undefined, {
        "Content-Type": "application/json",
        "X-Ultra-Host-Id": "host-a",
        Authorization: `Bearer ${HOST_SECRET_A}`,
      }),
      body: JSON.stringify({
        environmentId: "env-a",
        timeZone: "UTC",
        bots: [{ botId: "bot:1", name: "Relay Bot", enabled: true, cloudMode: "pinned" }],
        triggers: [
          {
            taskId: "task:1",
            botId: "bot:1",
            title: "Signed Hook",
            enabled: true,
            timeZone: "UTC",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                prefix: "sha256=",
                encoding: "hex",
              },
            },
            webhookToken: WEBHOOK_TOKEN,
            webhookSecret: WEBHOOK_HMAC_SECRET,
            webhookSecretChanged: true,
          },
        ],
      }),
    });
    NodeAssert.equal(syncRes.status, 200);

    const hookBody = JSON.stringify({ event: "deploy", ref: "main" });
    const hookSig =
      "sha256=" +
      NodeCrypto.createHmac("sha256", WEBHOOK_HMAC_SECRET).update(hookBody).digest("hex");
    const hookRes = await rawHttpRequest({
      port: boundPort,
      method: "POST",
      path: `/.well-known/ultra-bots/v1/hooks/${encodeURIComponent("task:1")}/${WEBHOOK_TOKEN}?ref=main&token_secret=topsecretqueryvalue`,
      headers: validTailscaleHeaders(undefined, {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": hookSig,
      }),
      body: hookBody,
    });
    NodeAssert.equal(hookRes.status, 202);

    // Poll through gateway and verify webhook delivery arrived intact with verified signature!
    const pollRes = await rawHttpRequest({
      port: boundPort,
      method: "POST",
      path: "/v1/hosts/poll",
      headers: validTailscaleHeaders(undefined, {
        "Content-Type": "application/json",
        "X-Ultra-Host-Id": "host-a",
        Authorization: `Bearer ${HOST_SECRET_A}`,
      }),
      body: JSON.stringify({
        environmentId: "env-a",
        timeZone: "UTC",
        eligibleBotIds: ["bot:1"],
        eligibleTaskIds: ["task:1"],
      }),
    });
    NodeAssert.equal(pollRes.status, 200);
    const pollJson = JSON.parse(pollRes.bodyText);
    NodeAssert.equal(pollJson.dispatches.length, 1);
    NodeAssert.equal(pollJson.dispatches[0].webhook.signatureVerified, true);
    NodeAssert.ok(pollJson.dispatches[0].webhook.query.includes("ref=main"));

    // Send a malformed path containing a fake secret to verify category-only logs never leak it!
    const malformedSecretPath = "/v1/hook-typo/task-1/MALFORMED_PATH_SECRET_TOKEN_XYZ";
    const malformedRes = await rawHttpRequest({
      port: boundPort,
      method: "POST",
      path: malformedSecretPath,
      headers: validTailscaleHeaders(),
    });
    NodeAssert.equal(malformedRes.status, 404);

    // 6. Verify independent gateways: gw-mac-2 and gw-mac-3 work independently; revoking gw-mac-2 doesn't impact gw-mac-1/3.
    for (const [gwId, gwSecret] of [
      ["gw-mac-2", GATEWAY_SECRET_2],
      ["gw-mac-3", GATEWAY_SECRET_3],
    ]) {
      const envl = buildSignedEnvelope({
        gatewayId: gwId,
        gatewaySecret: gwSecret,
        timestampMs: workerFx.getNow(),
        method: "GET",
        path: "/healthz",
      });
      const r = await workerFx.entryWorker.fetch(
        new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
          method: "POST",
          headers: envl.headers,
          body: envl.bodyBytes,
        }),
        workerFx.env,
      );
      NodeAssert.equal(r.status, 200);
    }
    const revokedEnv = {
      ...workerFx.env,
      ULTRA_BOTS_GATEWAYS_JSON: JSON.stringify({
        "gw-mac-1": { secret: GATEWAY_SECRET_1 },
        "gw-mac-3": { secret: GATEWAY_SECRET_3 },
      }),
    };
    const revokedMac2 = buildSignedEnvelope({
      gatewayId: "gw-mac-2",
      gatewaySecret: GATEWAY_SECRET_2,
      timestampMs: workerFx.getNow(),
      method: "GET",
      path: "/healthz",
    });
    NodeAssert.equal(
      (
        await workerFx.entryWorker.fetch(
          new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
            method: "POST",
            headers: revokedMac2.headers,
            body: revokedMac2.bodyBytes,
          }),
          revokedEnv,
        )
      ).status,
      404,
    );
    const activeMac3 = buildSignedEnvelope({
      gatewayId: "gw-mac-3",
      gatewaySecret: GATEWAY_SECRET_3,
      timestampMs: workerFx.getNow(),
      method: "GET",
      path: "/healthz",
    });
    NodeAssert.equal(
      (
        await workerFx.entryWorker.fetch(
          new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
            method: "POST",
            headers: activeMac3.headers,
            body: activeMac3.bodyBytes,
          }),
          revokedEnv,
        )
      ).status,
      200,
    );

    // 7. Category-only logs check: NO `path` field in any log entry and ZERO secrets/tokens/queries!
    const allowedCategories = new Set([
      "healthz",
      "host_status",
      "host_sync",
      "host_poll",
      "host_ack",
      "host_nack",
      "host_renew",
      "webhook",
      "unknown",
    ]);
    for (const entry of logs) {
      NodeAssert.equal(Object.hasOwn(entry, "path"), false, "Log entry must not contain raw path");
      if (entry.category !== undefined) {
        NodeAssert.ok(
          allowedCategories.has(entry.category),
          `Unexpected category: ${entry.category}`,
        );
      }
    }
    const allLogs = JSON.stringify(logs);
    for (const forbidden of [
      GATEWAY_SECRET_1,
      HOST_SECRET_A,
      WEBHOOK_TOKEN,
      WEBHOOK_HMAC_SECRET,
      "topsecretqueryvalue",
      "MALFORMED_PATH_SECRET_TOKEN_XYZ",
      "hook-typo",
      "operator@example.com",
    ]) {
      NodeAssert.equal(
        allLogs.includes(forbidden),
        false,
        `Found leaked sensitive value in logs: ${forbidden}`,
      );
    }
  },
);

NodeTest.test(
  "gateway fails closed on ANY Funnel/TCPForward/nested/alternate-path Serve config, peer IP/login mismatch, offline peer, stream errors, stale response headers, and GET webhook bodies",
  async (t) => {
    const workerFx = createWorkerFixture(t);
    let tsStatusMode = "ok";
    let upstreamMode = "ok";

    const mockFetch = async (url, init) => {
      if (upstreamMode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        });
      }
      if (upstreamMode === "stream_error") {
        const brokenStream = new ReadableStream({
          pull(controller) {
            controller.error(new Error("simulated upstream socket reset"));
          },
        });
        return new Response(brokenStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (upstreamMode === "stale_headers") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": "99999",
            etag: '"stale-etag"',
            "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT",
            "content-md5": "stale-md5",
            "accept-ranges": "bytes",
            "set-cookie": "session=nope",
          },
        });
      }
      return workerFx.entryWorker.fetch(
        new Request(url, { method: init.method, headers: init.headers, body: init.body }),
        workerFx.env,
      );
    };

    const config = validateGatewayConfigObject(
      {
        workerOrigin: "https://bots.example",
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        expectedTailnet: TEST_TAILNET,
        listenHost: "127.0.0.1",
        listenPort: 0,
        servePort: 9443,
        servePath: "/.well-known/ultra-bots/",
        allowedTailscaleLogins: ["operator@example.com", "other@example.com"],
        statusCacheMs: 0,
      },
      { skipCliAccessCheck: true, allowEphemeralPortForTest: true },
    );

    const verifier = createTailscaleVerifier({
      cliPath: "/mock/tailscale",
      servePort: 9443,
      servePath: "/.well-known/ultra-bots/",
      listenHost: "127.0.0.1",
      listenPort: 3786,
      expectedTailnet: TEST_TAILNET,
      cacheMs: 0,
      now: () => workerFx.getNow(),
      execFileFn: async (_cmd, args) => {
        const fx = makeTailscaleFixtures({ listenPort: 3786 });
        if (tsStatusMode === "cli_fail") return { status: 1, stdout: "" };
        if (args[0] === "status") {
          if (tsStatusMode === "stopped") fx.statusJson.BackendState = "Stopped";
          if (tsStatusMode === "offline") fx.statusJson.Self.Online = false;
          if (tsStatusMode === "online_undefined") delete fx.statusJson.Self.Online;
          if (tsStatusMode === "wrong_tailnet") {
            fx.statusJson.CurrentTailnet.MagicDNSSuffix = "other-tailnet.ts.net";
          }
          if (tsStatusMode === "new_peer") {
            fx.statusJson.Peer["peer-2"] = {
              DNSName: `mac-three.${TEST_TAILNET}.`,
              TailscaleIPs: ["100.64.0.30"],
              Online: true,
              UserID: 1001,
            };
          }
          return { status: 0, stdout: JSON.stringify(fx.statusJson) };
        }
        if (args[0] === "serve") {
          if (tsStatusMode === "funnel_9443") fx.serveJson.AllowFunnel[fx.selfHostPort] = true;
          if (tsStatusMode === "funnel_unrelated_port") {
            fx.serveJson.AllowFunnel[`mac-one.${TEST_TAILNET}:8443`] = true;
          }
          if (tsStatusMode === "funnel_nested_foreground") {
            fx.serveJson.Foreground = {
              "session-1": {
                AllowFunnel: { [`mac-one.${TEST_TAILNET}:443`]: true },
              },
            };
          }
          if (tsStatusMode === "tcp_forward_3786") {
            fx.serveJson.TCP["5555"] = { TCPForward: "127.0.0.1:3786" };
          }
          if (tsStatusMode.startsWith("tcp_forward_nested")) {
            const host = tsStatusMode.split("/")[1] ?? "localhost";
            fx.serveJson.Foreground = {
              "session-1": {
                TCP: { 5555: { TCPForward: `${host}:3786` } },
              },
            };
          }
          if (tsStatusMode === "path_suffix_target") {
            fx.serveJson.Web[fx.selfHostPort].Handlers["/.well-known/ultra-bots/"] = {
              Proxy: "http://127.0.0.1:3786/extra",
            };
          }
          if (tsStatusMode === "alternate_path_3786") {
            fx.serveJson.Web[fx.selfHostPort].Handlers["/alt/"] = {
              Proxy: "http://127.0.0.1:3786/sub",
            };
          }
          if (tsStatusMode === "nested_web_3786") {
            fx.serveJson.Foreground = {
              "session-1": {
                Web: {
                  [`mac-one.${TEST_TAILNET}:8443`]: {
                    Handlers: { "/": { Proxy: "http://127.0.0.1:3786" } },
                  },
                },
              },
            };
          }
          if (tsStatusMode === "http_only") fx.serveJson.TCP["9443"] = { HTTP: true };
          if (tsStatusMode === "missing_path") {
            delete fx.serveJson.Web[fx.selfHostPort].Handlers["/.well-known/ultra-bots/"];
          }
          if (tsStatusMode === "wrong_target") {
            fx.serveJson.Web[fx.selfHostPort].Handlers["/.well-known/ultra-bots/"] = {
              Proxy: "http://127.0.0.1:9999",
            };
          }
          return { status: 0, stdout: JSON.stringify(fx.serveJson) };
        }
        return { status: 1, stdout: "" };
      },
    });

    const gw = createGatewayServer({
      config,
      verifier,
      fetchImpl: mockFetch,
      now: () => workerFx.getNow(),
      logger: () => {},
    });
    const { port } = await gw.listen();
    t.after(() => gw.close());

    // 1. Reject Funnel header, untrusted proxies, peer A IP + peer B login mismatch, offline peer, missing/bad Tailscale-Headers-Info
    const badHeaderCases = [
      [
        "Funnel header",
        validTailscaleHeaders(undefined, { "Tailscale-Funnel-Request": "?1" }),
        403,
      ],
      ["Via proxy", validTailscaleHeaders(undefined, { Via: "1.1 proxy" }), 403],
      ["Forwarded proxy", validTailscaleHeaders(undefined, { Forwarded: "for=100.64.0.20" }), 403],
      ["X-Real-IP proxy", validTailscaleHeaders(undefined, { "X-Real-IP": "100.64.0.20" }), 403],
      [
        "Multi-hop XFF",
        validTailscaleHeaders(undefined, { "X-Forwarded-For": "1.2.3.4, 100.64.0.20" }),
        403,
      ],
      [
        "Non-tailscale XFF",
        validTailscaleHeaders(undefined, { "X-Forwarded-For": "192.168.1.5" }),
        403,
      ],
      [
        "Unknown tailnet peer IP",
        validTailscaleHeaders(undefined, { "X-Forwarded-For": "100.64.0.99" }),
        403,
      ],
      // Offline peer rejected even though its login is allowed!
      [
        "Offline tailnet peer IP",
        validTailscaleHeaders(undefined, { "X-Forwarded-For": "100.64.0.22" }),
        403,
      ],
      // Peer A IP (operator@example.com) paired with Peer B login (other@example.com) -> REJECTED!
      [
        "Peer A IP + Peer B login mismatch",
        validTailscaleHeaders(undefined, {
          "X-Forwarded-For": "100.64.0.20",
          "Tailscale-User-Login": "other@example.com",
        }),
        403,
      ],
      // Peer B IP (other@example.com) paired with Peer A login (operator@example.com) -> REJECTED!
      [
        "Peer B IP + Peer A login mismatch",
        validTailscaleHeaders(undefined, {
          "X-Forwarded-For": "100.64.0.21",
          "Tailscale-User-Login": "operator@example.com",
        }),
        403,
      ],
      // Missing or wrong Tailscale-Headers-Info -> REJECTED!
      [
        "Missing Tailscale-Headers-Info",
        (() => {
          const h = validTailscaleHeaders();
          delete h["Tailscale-Headers-Info"];
          return h;
        })(),
        403,
      ],
      [
        "Wrong Tailscale-Headers-Info",
        validTailscaleHeaders(undefined, { "Tailscale-Headers-Info": "https://evil.example" }),
        403,
      ],
      ["HTTP proto", validTailscaleHeaders(undefined, { "X-Forwarded-Proto": "http" }), 403],
      [
        "Wrong X-Forwarded-Host",
        validTailscaleHeaders(undefined, { "X-Forwarded-Host": "other.ts.net:9443" }),
        403,
      ],
      [
        "Wrong Host (loopback)",
        validTailscaleHeaders(undefined, { Host: `127.0.0.1:${port}` }),
        403,
      ],
      [
        "Missing Tailscale login",
        (() => {
          const h = validTailscaleHeaders();
          delete h["Tailscale-User-Login"];
          return h;
        })(),
        403,
      ],
      [
        "Peer-supplied gateway signature",
        validTailscaleHeaders(undefined, { [HEADER_SIGNATURE]: "v1=" + "a".repeat(64) }),
        400,
      ],
      [
        "Peer-supplied CF Access header",
        validTailscaleHeaders(undefined, { "CF-Access-Client-Secret": "forged" }),
        400,
      ],
    ];

    for (const [label, headers, expectedStatus] of badHeaderCases) {
      const res = await rawHttpRequest({ port, method: "GET", path: "/healthz", headers });
      NodeAssert.equal(res.status, expectedStatus, `Failed case: ${label}`);
    }

    // IPv6 Tailscale ULA peer with matching login works!
    const ipv6Res = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(undefined, { "X-Forwarded-For": "fd7a:115c:a1e0::20" }),
    });
    NodeAssert.equal(ipv6Res.status, 200);

    // 2. Fail closed (503) on EVERY unsafe Tailscale backend or Serve configuration
    for (const badState of [
      "cli_fail",
      "stopped",
      "offline",
      "online_undefined",
      "wrong_tailnet",
      "funnel_9443",
      "funnel_unrelated_port",
      "funnel_nested_foreground",
      "tcp_forward_3786",
      "tcp_forward_nested",
      "tcp_forward_nested/[::ffff:127.0.0.1]",
      "tcp_forward_nested/[::ffff:7f00:1]",
      "path_suffix_target",
      "alternate_path_3786",
      "nested_web_3786",
      "http_only",
      "missing_path",
      "wrong_target",
    ]) {
      tsStatusMode = badState;
      const res = await rawHttpRequest({
        port,
        method: "GET",
        path: "/healthz",
        headers: validTailscaleHeaders(),
      });
      NodeAssert.equal(res.status, 503, `Expected 503 for Tailscale state: ${badState}`);
    }
    tsStatusMode = "ok";

    // 3. Reject non-allowlisted routes, traversal, wrong methods, queries on host routes, GET webhook bodies, oversized body
    const routeCases = [
      ["GET", "/", 404],
      ["GET", "/admin", 404],
      ["GET", "/.well-known/ultra-bots/", 404],
      ["GET", "/.well-known/ultra-bots/.well-known/ultra-bots/healthz", 404],
      ["GET", "/%2e%2e/healthz", 404],
      ["GET", "/v1/hosts/unknown", 404],
      ["POST", "/v1/hooks/onlyone", 404],
      ["POST", "/healthz", 405],
      ["GET", "/v1/hosts/poll", 405],
      ["DELETE", `/v1/hooks/task-1/${WEBHOOK_TOKEN}`, 405],
      ["GET", "/healthz?foo=bar", 400],
      ["POST", "/v1/hosts/poll?foo=bar", 400],
    ];
    for (const [method, path, expectedStatus] of routeCases) {
      const res = await rawHttpRequest({
        port,
        method,
        path,
        headers: validTailscaleHeaders(),
      });
      NodeAssert.equal(res.status, expectedStatus, `Route case ${method} ${path}`);
    }

    // Body on GET /healthz rejected (413)
    const bodyOnHealthz = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(undefined, { "Content-Length": "4" }),
      body: "abcd",
    });
    NodeAssert.equal(bodyOnHealthz.status, 413);

    // Body on GET webhook rejected (413)
    const bodyOnGetHook = await rawHttpRequest({
      port,
      method: "GET",
      path: `/v1/hooks/task-1/${WEBHOOK_TOKEN}`,
      headers: validTailscaleHeaders(undefined, { "Content-Length": "4" }),
      body: "abcd",
    });
    NodeAssert.equal(bodyOnGetHook.status, 413);

    // Oversized host API body (>256 KiB) rejected (413) before hitting Worker
    const oversized = await rawHttpRequest({
      port,
      method: "POST",
      path: "/v1/hosts/poll",
      headers: validTailscaleHeaders(undefined, { "Content-Type": "application/json" }),
      body: "x".repeat(256 * 1024 + 16),
    });
    NodeAssert.equal(oversized.status, 413);

    // Upstream redirect is NEVER followed or passed through (502, no Location header)
    upstreamMode = "redirect";
    const redirectRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(),
    });
    NodeAssert.equal(redirectRes.status, 502);
    NodeAssert.equal(redirectRes.headers.location, undefined);

    // Upstream response stream failure is caught cleanly (502, gateway remains healthy!)
    upstreamMode = "stream_error";
    const streamErrRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(),
    });
    NodeAssert.equal(streamErrRes.status, 502);

    // Stale upstream Content-Encoding, Content-Length, ETag, Last-Modified, Content-MD5, Accept-Ranges, Set-Cookie dropped!
    upstreamMode = "stale_headers";
    const staleRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(),
    });
    NodeAssert.equal(staleRes.status, 200);
    NodeAssert.equal(staleRes.headers["content-encoding"], undefined);
    NodeAssert.equal(staleRes.headers.etag, undefined);
    NodeAssert.equal(staleRes.headers["last-modified"], undefined);
    NodeAssert.equal(staleRes.headers["content-md5"], undefined);
    NodeAssert.equal(staleRes.headers["accept-ranges"], undefined);
    NodeAssert.equal(staleRes.headers["set-cookie"], undefined);
    NodeAssert.equal(
      staleRes.headers["content-length"],
      String(Buffer.byteLength(staleRes.bodyText)),
    );
    upstreamMode = "ok";

    // Duplicate sensitive header (raw header smuggling) rejected with 400.
    const dupRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: [
        ["Host", `mac-one.${TEST_TAILNET}:9443`],
        ["X-Forwarded-Host", `mac-one.${TEST_TAILNET}:9443`],
        ["X-Forwarded-Proto", "https"],
        ["X-Forwarded-For", "100.64.0.20"],
        ["X-Forwarded-For", "100.64.0.10"],
        ["Tailscale-Headers-Info", EXPECTED_TAILSCALE_HEADERS_INFO],
        ["Tailscale-User-Login", "operator@example.com"],
      ],
    });
    NodeAssert.equal(dupRes.status, 400);

    // Newly added online peer triggers forced refresh and succeeds.
    tsStatusMode = "new_peer";
    const newPeerRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(undefined, { "X-Forwarded-For": "100.64.0.30" }),
    });
    NodeAssert.equal(newPeerRes.status, 200);
  },
);

NodeTest.test(
  "gateway CLI --check verifies config and Tailscale Serve state and fails closed on Funnel",
  async (t) => {
    const { execFileSync } = await import("node:child_process");
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ultra-bots-tailnet-cli-"));
    NodeFS.chmodSync(dir, 0o700);
    t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

    const fx = makeTailscaleFixtures({ listenPort: 3786 });
    const mockCliPath = NodePath.join(dir, "mock-tailscale.sh");
    const modeFile = NodePath.join(dir, "mode.txt");
    NodeFS.writeFileSync(modeFile, "ok", { mode: 0o600 });
    NodeFS.writeFileSync(
      mockCliPath,
      `#!/bin/sh
MODE=$(cat "${modeFile}")
if [ "$1" = "status" ]; then
  cat <<'EOF'
${JSON.stringify(fx.statusJson)}
EOF
  exit 0
fi
if [ "$1" = "serve" ]; then
  if [ "$MODE" = "funnel" ]; then
    cat <<'EOF'
${JSON.stringify({ ...fx.serveJson, AllowFunnel: { [fx.selfHostPort]: true } })}
EOF
    exit 0
  fi
  cat <<'EOF'
${JSON.stringify(fx.serveJson)}
EOF
  exit 0
fi
exit 1
`,
      { mode: 0o700 },
    );

    const cfgPath = NodePath.join(dir, "gateway.json");
    NodeFS.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerOrigin: "https://bots.example",
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        expectedTailnet: TEST_TAILNET,
        listenHost: "127.0.0.1",
        listenPort: 3786,
        servePort: 9443,
        servePath: "/.well-known/ultra-bots/",
        tailscaleCli: mockCliPath,
      }),
      { mode: 0o600 },
    );

    const gatewayScript = NodePath.resolve(import.meta.dirname, "gateway.mjs");
    const okOut = execFileSync(process.execPath, [gatewayScript, "--config", cfgPath, "--check"], {
      encoding: "utf8",
    });
    NodeAssert.ok(okOut.includes('"event":"check_ok"'));
    NodeAssert.equal(okOut.includes(GATEWAY_SECRET_1), false);

    NodeFS.writeFileSync(modeFile, "funnel", { mode: 0o600 });
    let failed = false;
    try {
      execFileSync(process.execPath, [gatewayScript, "--config", cfgPath, "--check"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (err) {
      failed = true;
      NodeAssert.equal(err.status, 1);
      NodeAssert.ok(String(err.stdout).includes("tailscale_funnel_enabled"));
    }
    NodeAssert.equal(failed, true);
  },
);

NodeTest.test(
  "mode-0600 config loader requires expectedTailnet, rejects symlinks, loose permissions, non-loopback bind, HTTP origin, and disabling peer verification",
  (t) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ultra-bots-tailnet-cfg-"));
    NodeFS.chmodSync(dir, 0o700);
    t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

    const validObj = {
      workerOrigin: "https://bots.example",
      gatewayId: "gw-mac-1",
      gatewaySecret: GATEWAY_SECRET_1,
      expectedTailnet: TEST_TAILNET,
      listenHost: "127.0.0.1",
      listenPort: 3786,
      servePort: 9443,
      servePath: "/.well-known/ultra-bots/",
      tailscaleCli: process.execPath,
    };

    const validFile = NodePath.join(dir, "valid.json");
    NodeFS.writeFileSync(validFile, JSON.stringify(validObj), { mode: 0o600 });
    const loaded = loadGatewayConfig(validFile);
    NodeAssert.equal(loaded.gatewayId, "gw-mac-1");
    NodeAssert.equal(loaded.expectedTailnet, TEST_TAILNET);
    NodeAssert.equal(loaded.listenPort, 3786);

    // Reject symlink pointing to valid mode-0600 file!
    const linkFile = NodePath.join(dir, "link.json");
    NodeFS.symlinkSync(validFile, linkFile);
    NodeAssert.throws(() => loadGatewayConfig(linkFile), /symlink|regular file/i);

    // Reject group/world-readable modes!
    for (const badMode of [0o644, 0o640, 0o604, 0o660]) {
      const looseFile = NodePath.join(dir, `loose-${badMode.toString(8)}.json`);
      NodeFS.writeFileSync(looseFile, JSON.stringify(validObj), { mode: 0o600 });
      NodeFS.chmodSync(looseFile, badMode);
      NodeAssert.throws(() => loadGatewayConfig(looseFile), /mode-0600/i);
    }

    // Reject missing expectedTailnet, non-.ts.net suffix, verifyTailnetPeerIp opt-out, and invalid schema fields
    const withoutTailnet = { ...validObj };
    delete withoutTailnet.expectedTailnet;
    const badObjects = [
      withoutTailnet,
      { ...validObj, expectedTailnet: "not-a-ts-net.example.com" },
      { ...validObj, verifyTailnetPeerIp: false },
      { ...validObj, workerOrigin: "http://bots.example" },
      { ...validObj, workerOrigin: "https://bots.example/path" },
      { ...validObj, listenHost: "0.0.0.0" },
      { ...validObj, gatewaySecret: "short" },
      { ...validObj, unexpectedKey: true },
      { ...validObj, cfAccessClientId: "only-client-id-no-secret" },
    ];
    for (const bad of badObjects) {
      NodeAssert.throws(() => validateGatewayConfigObject(bad, { skipCliAccessCheck: true }));
    }

    // validateTailscaleStatus itself also fails closed without expectedTailnet!
    const fx = makeTailscaleFixtures();
    NodeAssert.equal(validateTailscaleStatus(fx.statusJson, {}).ok, false);
  },
);

NodeTest.test(
  "optional Cloudflare Access RS256 JWT verification layer works on Worker and gateway sends service token headers without logging them",
  async (t) => {
    const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const pubJwk = publicKey.export({ format: "jwk" });
    const kid = "test-cf-access-kid-1";
    const aud = "cf-access-aud-1234567890abcdef";
    const teamDomain = "https://team.cloudflareaccess.com";

    const signJwt = (claims, key = privateKey, jwtKid = kid) => {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwtKid })).toString(
        "base64url",
      );
      const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const sig = NodeCrypto.createSign("RSA-SHA256")
        .update(`${h}.${p}`)
        .sign(key)
        .toString("base64url");
      return `${h}.${p}.${sig}`;
    };

    const workerFx = createWorkerFixture(t, {
      extraEnv: {
        ULTRA_BOTS_CF_ACCESS_AUD: aud,
        ULTRA_BOTS_CF_ACCESS_TEAM_DOMAIN: teamDomain,
      },
      fetchJwks: async (url) => {
        NodeAssert.equal(url, `${teamDomain}/cdn-cgi/access/certs`);
        return new Response(JSON.stringify({ keys: [{ ...pubJwk, kid, alg: "RS256" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const makeReq = (jwt) => {
      const envl = buildSignedEnvelope({
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        timestampMs: workerFx.getNow(),
        method: "GET",
        path: "/healthz",
      });
      const headers = { ...envl.headers };
      if (jwt) headers["cf-access-jwt-assertion"] = jwt;
      return new Request(`https://bots.example${DEFAULT_TRANSPORT_PATH}`, {
        method: "POST",
        headers,
        body: envl.bodyBytes,
      });
    };

    const nowSec = Math.floor(workerFx.getNow() / 1000);

    NodeAssert.equal((await workerFx.entryWorker.fetch(makeReq(null), workerFx.env)).status, 404);
    NodeAssert.equal(
      (
        await workerFx.entryWorker.fetch(
          makeReq(signJwt({ aud: ["wrong-aud"], iss: teamDomain, exp: nowSec + 300 })),
          workerFx.env,
        )
      ).status,
      404,
    );
    NodeAssert.equal(
      (
        await workerFx.entryWorker.fetch(
          makeReq(signJwt({ aud: [aud], iss: teamDomain, exp: nowSec - 10 })),
          workerFx.env,
        )
      ).status,
      404,
    );
    const okRes = await workerFx.entryWorker.fetch(
      makeReq(signJwt({ aud: [aud], iss: teamDomain, exp: nowSec + 300 })),
      workerFx.env,
    );
    NodeAssert.equal(okRes.status, 200);
    NodeAssert.deepEqual(await okRes.json(), { ok: true });

    const cfSecret = "cf-access-super-secret-token-value-12345";
    const gwLogs = [];
    let sawCfHeaders = null;
    const gwCfg = validateGatewayConfigObject(
      {
        workerOrigin: "https://bots.example",
        gatewayId: "gw-mac-1",
        gatewaySecret: GATEWAY_SECRET_1,
        expectedTailnet: TEST_TAILNET,
        listenHost: "127.0.0.1",
        listenPort: 0,
        cfAccessClientId: "cf-client-id-12345",
        cfAccessClientSecret: cfSecret,
        statusCacheMs: 0,
      },
      { skipCliAccessCheck: true, allowEphemeralPortForTest: true },
    );
    const verifier = createTailscaleVerifier({
      cliPath: "/mock/tailscale",
      servePort: 9443,
      servePath: "/.well-known/ultra-bots/",
      listenHost: "127.0.0.1",
      listenPort: 3786,
      expectedTailnet: TEST_TAILNET,
      cacheMs: 0,
      execFileFn: async (_cmd, args) => {
        const fx = makeTailscaleFixtures({ listenPort: 3786 });
        return {
          status: 0,
          stdout: JSON.stringify(args[0] === "status" ? fx.statusJson : fx.serveJson),
        };
      },
    });
    const gw = createGatewayServer({
      config: gwCfg,
      verifier,
      logger: (entry) => gwLogs.push(entry),
      fetchImpl: async (_url, init) => {
        sawCfHeaders = {
          id: init.headers["CF-Access-Client-Id"],
          secret: init.headers["CF-Access-Client-Secret"],
        };
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const { port } = await gw.listen();
    t.after(() => gw.close());

    const res = await rawHttpRequest({
      port,
      method: "GET",
      path: "/healthz",
      headers: validTailscaleHeaders(),
    });
    NodeAssert.equal(res.status, 200);
    NodeAssert.deepEqual(sawCfHeaders, { id: "cf-client-id-12345", secret: cfSecret });
    NodeAssert.equal(JSON.stringify(gwLogs).includes(cfSecret), false);
  },
);

NodeTest.test(
  "only an allow-listed, signed webhook is accepted directly and queued for any Mac",
  async (t) => {
    const taskId = "scheduled-task:public:1";
    const hashOfPath = (path) => NodeCrypto.createHash("sha256").update(path).digest("hex");
    const hashOf = (id) => hashOfPath(`/v1/hooks/${encodeURIComponent(id)}/${WEBHOOK_TOKEN}`);
    const { entryWorker, env, plane } = createWorkerFixture(t, {
      extraEnv: {
        ULTRA_BOTS_PUBLIC_HOOK_PATH_HASHES: `${hashOfPath("/healthz")}, ${hashOf("unsigned-task")}, ${hashOf(taskId)}`,
      },
    });
    let planeCalls = 0;
    const planeStub = env.BOT_CONTROL_PLANE.get();
    env.BOT_CONTROL_PLANE.get = () => ({
      fetch: (...args) => {
        planeCalls += 1;
        return planeStub.fetch(...args);
      },
    });
    const signature = { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" };
    const trigger = (id, schedule, secret) => ({
      taskId: id,
      botId: "bot-public",
      title: id,
      enabled: true,
      schedule: { type: "webhook", ...schedule },
      webhookToken: WEBHOOK_TOKEN,
      ...(secret ? { webhookSecret: WEBHOOK_HMAC_SECRET, webhookSecretChanged: true } : {}),
    });
    const sync = await plane.handleSync("host-a", {
      timeZone: "UTC",
      bots: [{ botId: "bot-public", name: "Public", enabled: true, cloudMode: "any" }],
      triggers: [
        trigger(taskId, { signature }, true),
        trigger("private-task", { signature }, true),
        trigger("unsigned-task", {}, false),
      ],
    });
    NodeAssert.equal(sync.status, 200, await sync.clone().text());

    const body = JSON.stringify({ run: 1 });
    const sign = (value) =>
      `sha256=${NodeCrypto.createHmac("sha256", WEBHOOK_HMAC_SECRET).update(value).digest("hex")}`;
    const send = (id, overrides = {}) =>
      entryWorker.fetch(
        new Request(
          `${overrides.origin ?? "https://bots.example"}/v1/hooks/${encodeURIComponent(id)}/${overrides.token ?? WEBHOOK_TOKEN}${overrides.query ?? ""}`,
          {
            method: overrides.method ?? "POST",
            headers: {
              "content-type": overrides.contentType ?? "application/json",
              "x-hub-signature-256": overrides.signature ?? sign(body),
            },
            ...(overrides.method === "GET" ? {} : { body }),
          },
        ),
        overrides.env ?? env,
      );

    const assertGenericNotFound = async (response) => {
      NodeAssert.equal(response.status, 404);
      NodeAssert.equal(await response.text(), "");
      NodeAssert.equal(response.headers.get("cache-control"), "no-store");
      NodeAssert.equal(response.headers.get("x-t3-hook-outcome"), null);
    };
    for (const response of [
      await send("private-task"),
      await send("unknown-task"),
      await send(taskId, { token: "x".repeat(32) }),
      await send(taskId, { query: "?a=1" }),
      await send(taskId, { method: "GET" }),
      await send(taskId, { origin: "http://bots.example" }),
      await send(taskId, { contentType: "text/plain" }),
      await send(taskId, { env: { ...env, ULTRA_BOTS_PUBLIC_HOOK_PATH_HASHES: undefined } }),
      await send(taskId, { env: { ...env, BOT_CONTROL_PLANE: undefined } }),
      await entryWorker.fetch(
        new Request("https://bots.example/healthz", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      ),
    ]) {
      await assertGenericNotFound(response);
    }
    const oversized = new Request(
      `https://bots.example/v1/hooks/${encodeURIComponent(taskId)}/${"x".repeat(32)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(1024 * 1024 + 1),
      },
    );
    await assertGenericNotFound(await entryWorker.fetch(oversized, env));
    NodeAssert.equal(oversized.bodyUsed, false);
    NodeAssert.equal(planeCalls, 0);

    await assertGenericNotFound(await send("unsigned-task"));
    NodeAssert.equal((await send(taskId, { signature: sign("other") })).status, 401);
    NodeAssert.equal(
      (await send(taskId, { contentType: "APPLICATION/JSON ; charset=utf-8" })).status,
      202,
    );

    const [queued] = plane.storage.sql
      .exec(`SELECT d.task_id, d.status, b.cloud_mode FROM dispatches d JOIN bots b USING(bot_id)`)
      .toArray();
    NodeAssert.deepEqual({ ...queued }, { task_id: taskId, status: "pending", cloud_mode: "any" });
  },
);
