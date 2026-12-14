import * as NodeCrypto from "node:crypto";

const messages = {
  approval: "An agent needs your approval.",
  question: "An agent has a question.",
  completed: "An agent finished a task.",
  failed: "An agent encountered an error.",
};
const encoder = new TextEncoder();
const maxBytes = 16384;
const retention = 24 * 60 * 60 * 1000;
const oauthUrl = "https://oauth2.googleapis.com/token";

function result(status) {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

function authenticated(request, secret) {
  if (typeof secret !== "string" || !/^[!-~]{32,}$/.test(secret)) return false;
  const expected = encoder.encode("Bearer " + secret);
  const actual = encoder.encode(request.headers.get("authorization") ?? "");
  return expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual);
}

function validId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    !/[\s\p{Cc}\p{Cs}]/u.test(id) &&
    encoder.encode(id).length <= 1024
  );
}

async function parseEvent(request) {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !request.body
  )
    return null;
  if (Number(request.headers.get("content-length")) > maxBytes) return null;
  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > maxBytes) {
      await reader.cancel();
      return null;
    }
    buffer.set(value, offset);
    offset += value.length;
  }
  const event = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)),
  );
  if (
    !event ||
    Object.keys(event).length !== 6 ||
    !Object.values(event).every((value) => typeof value === "string")
  )
    return null;
  const { eventId, environmentId, threadId, kind, platform, token } = event;
  if (
    !Object.hasOwn(messages, kind) ||
    !eventId ||
    !/^[a-f0-9]{64}$/.test(eventId) ||
    !validId(environmentId) ||
    !validId(threadId) ||
    !token
  )
    return null;
  if (
    platform === "ios"
      ? !/^[a-fA-F0-9]{64}$/.test(token)
      : platform !== "android" || !/^[!-~]{16,4096}$/.test(token)
  )
    return null;
  return event;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz" && request.method === "GET") return Response.json({ ok: true });
    if (pathname !== "/v1/push" || request.method !== "POST") return result(404);
    if (!authenticated(request, env.ULTRA_PUSH_SECRET)) return result(401);
    const event = await parseEvent(request).catch(() => null);
    if (!event) return result(400);
    try {
      const stub = env.PUSH_EVENTS.get(env.PUSH_EVENTS.idFromName("ultra"));
      return await stub.fetch("https://internal/send", {
        method: "POST",
        body: JSON.stringify(event),
      });
    } catch {
      return result(503);
    }
  },
};

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function jwt(pem, header, claims) {
  const keyData = Uint8Array.from(
    atob(
      pem
        .replace("-----BEGIN PRIVATE KEY-----", "")
        .replace("-----END PRIVATE KEY-----", "")
        .replace(/\s/g, ""),
    ),
    (ch) => ch.charCodeAt(0),
  );
  const apple = header.alg === "ES256";
  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyData,
    apple ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const content = [header, claims]
    .map((value) => base64url(encoder.encode(JSON.stringify(value))))
    .join(".");
  const signature = await crypto.subtle.sign(
    apple ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(content),
  );
  return content + "." + base64url(new Uint8Array(signature));
}

function post(url, body, headers) {
  return fetch(url, {
    method: "POST",
    body,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
}

export class PushEvents {
  constructor(ctx, env) {
    this.env = env;
    this.storage = ctx.storage;
    this.inflight = new Map();
    this.auth = new Map();
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS delivered (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
    );
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS expiry ON delivered(expires)");
  }

  async fetch(request) {
    try {
      const event = await request.json();
      const key = event.eventId;
      let pending = this.inflight.get(key);
      if (!pending) {
        pending = this.deliver(event).finally(() => this.inflight.delete(key));
        this.inflight.set(key, pending);
      }
      return result(await pending);
    } catch {
      return result(503);
    }
  }

  async alarm() {
    this.storage.sql.exec("DELETE FROM delivered WHERE expires <= ?", Date.now());
    const [next] = this.storage.sql.exec("SELECT expires FROM delivered ORDER BY expires LIMIT 1");
    if (next) await this.storage.setAlarm(next.expires);
  }

  async credentials(platform) {
    const now = Math.floor(Date.now() / 1000);
    const cached = this.auth.get(platform);
    if (cached && cached.expires > now) return cached.promise;
    const pending = { expires: now + 2700, promise: this.issue(platform, now) };
    this.auth.set(platform, pending);
    try {
      const value = await pending.promise;
      if (value.expiry) pending.expires = Math.min(pending.expires, value.expiry - 60);
      return value;
    } catch (error) {
      this.auth.delete(platform);
      throw error;
    }
  }

  async issue(platform, now) {
    if (platform === "ios") {
      const { APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY } = this.env;
      if (!APNS_KEY_ID || !APNS_TEAM_ID) throw new Error("Missing configuration");
      return {
        bearer: await jwt(
          APNS_PRIVATE_KEY,
          { alg: "ES256", kid: APNS_KEY_ID },
          { iss: APNS_TEAM_ID, iat: now },
        ),
      };
    }
    const account = JSON.parse(this.env.FCM_SERVICE_ACCOUNT);
    if (!account.client_email || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(account.project_id))
      throw new Error("Missing configuration");
    const assertion = await jwt(
      account.private_key,
      { alg: "RS256", typ: "JWT" },
      {
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: oauthUrl,
        iat: now,
        exp: now + 3600,
      },
    );
    const response = await post(
      oauthUrl,
      new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    );
    if (!response.ok) throw new Error("Authorization failed");
    const token = await response.json();
    if (typeof token.access_token !== "string" || !token.access_token || !(token.expires_in > 60))
      throw new Error("Authorization failed");
    return {
      bearer: token.access_token,
      project: account.project_id,
      expiry: now + Number(token.expires_in),
    };
  }

  async deliver({ eventId, environmentId, threadId, kind, platform, token }) {
    if (
      this.storage.sql
        .exec("SELECT id FROM delivered WHERE id = ? AND expires > ?", eventId, Date.now())
        .toArray().length
    )
      return 204;
    const { bearer, project } = await this.credentials(platform);
    const data = { eventId, environmentId, threadId, kind };
    const alert = { title: "Ultra", body: messages[kind] };
    const apple = platform === "ios";
    const response = apple
      ? await post(
          "https://api.push.apple.com/3/device/" + token,
          JSON.stringify({ aps: { alert, sound: "default" }, body: data }),
          {
            authorization: "bearer " + bearer,
            "content-type": "application/json",
            "apns-topic": "ai.mipmap.ultra",
            "apns-push-type": "alert",
            "apns-priority": "10",
            "apns-expiration": String(Math.floor(Date.now() / 1000) + 300),
            "apns-collapse-id": eventId,
          },
        )
      : await post(
          "https://fcm.googleapis.com/v1/projects/" + project + "/messages:send",
          JSON.stringify({
            message: {
              token,
              notification: alert,
              data,
              android: {
                priority: "high",
                ttl: "300s",
                notification: { channel_id: "agent-alerts", sound: "default", tag: eventId },
              },
            },
          }),
          { authorization: "Bearer " + bearer, "content-type": "application/json" },
        );
    if (!response.ok) {
      if (response.status === 429) return 429;
      const failure = await response.json().catch(() => null);
      if (
        apple &&
        (response.status === 410 ||
          (response.status === 400 && failure?.reason === "BadDeviceToken"))
      )
        return 410;
      if (
        !apple &&
        response.status === 404 &&
        failure?.error?.details?.some(
          (detail) =>
            detail["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
            detail.errorCode === "UNREGISTERED",
        )
      )
        return 410;
      if (
        !apple &&
        response.status === 400 &&
        failure?.error?.details?.some(
          (detail) =>
            detail["@type"] === "type.googleapis.com/google.rpc.BadRequest" &&
            detail.fieldViolations?.some((violation) => violation.field === "message.token"),
        )
      )
        return 410;
      if (response.status === 401 || (apple && failure?.reason === "ExpiredProviderToken"))
        this.auth.delete(platform);
      return 503;
    }
    const expires = Date.now() + retention;
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO delivered(id,expires) VALUES (?,?)",
      eventId,
      expires,
    );
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(expires);
    return 204;
  }
}
