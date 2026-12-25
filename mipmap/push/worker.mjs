import { validWatch, watchMessage, watchState } from "./tag-watch.mjs";
import * as NodeCrypto from "node:crypto";

const messages = {
  progress: "An agent is working.",
  approval: "An agent needs your approval.",
  question: "An agent has a question.",
  completed: "An agent finished a turn.",
  failed: "An agent encountered an error.",
  usageReset: "A usage limit reset before its schedule.",
};
const encoder = new TextEncoder();
const maxBytes = 16384;
const retention = 24 * 60 * 60 * 1000;
// A phone that was offline when a thread was read still drops its alert when it reconnects.
const clearTtl = 24 * 60 * 60;
const threadKey = (data) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([data.environmentId, data.threadId]))
    .digest("hex");
// Thread titles are private, so storage keeps only the fields watchState reads.
const watchFields = ["active", "attention", "done", "rows", "threadId", "phase", "title", "tag"];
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

const validTime = (at) => /^[1-9]\d{12}$/.test(at);

const clearKeys = [
  "at",
  "environmentId",
  "eventId",
  "kind",
  "platform",
  "rich",
  "threadId",
  "token",
];
function validClear(event) {
  return (
    Object.keys(event).sort().join() === clearKeys.join() &&
    event.rich === "1" &&
    validTime(event.at) &&
    /^[a-f0-9]{64}$/.test(event.eventId) &&
    validId(event.environmentId) &&
    validId(event.threadId) &&
    (event.platform === "ios"
      ? /^[a-fA-F0-9]{64}$/.test(event.token)
      : event.platform === "android" && /^[!-~]{16,4096}$/.test(event.token))
  );
}

const richKeys = new Set([
  "at",
  "attention",
  "threadTitle",
  "eventId",
  "environmentId",
  "threadId",
  "kind",
  "platform",
  "token",
  "rich",
  "requestId",
  "replyable",
  "groupId",
  "runId",
  "project",
  "detail",
  "outcome",
  "proofMessageId",
  "check",
  "image",
  "progressCurrent",
  "progressTotal",
  "provider",
  "window",
  "botId",
]);

const usageKeys = new Set([
  "eventId",
  "environmentId",
  "kind",
  "platform",
  "token",
  "rich",
  "groupId",
  "provider",
  "window",
  "project",
]);

function validUsageReset(event) {
  return (
    event.rich === "1" &&
    /^[a-f0-9]{64}$/.test(event.groupId) &&
    Object.keys(event).every((key) => usageKeys.has(key)) &&
    [
      ["provider", 40],
      ["window", 40],
      ["project", 80],
    ].every(
      ([key, maximum]) =>
        !(key in event) ||
        (event[key] && event[key].length <= maximum && !/[\p{Cc}\p{Cs}]/u.test(event[key])),
    )
  );
}

function validRich(event) {
  const digest = /^[a-f0-9]{64}$/;
  if (
    event.rich !== "1" ||
    !digest.test(event.groupId) ||
    Object.keys(event).some((key) => !richKeys.has(key)) ||
    "provider" in event ||
    "window" in event
  )
    return false;
  if ("outcome" in event || "check" in event || "proofMessageId" in event) {
    if ("proofMessageId" in event && !validId(event.proofMessageId)) return false;
    if (
      !["passed", "failed", "blocked"].includes(event.outcome) ||
      event.kind !== (event.outcome === "passed" ? "completed" : "failed") ||
      "image" in event
    )
      return false;
  }
  const request = event.kind === "approval" || event.kind === "question";
  if (
    request
      ? !validId(event.requestId) || "runId" in event
      : !digest.test(event.runId) || "requestId" in event
  )
    return false;
  if ("replyable" in event && (event.kind !== "question" || event.replyable !== "1")) return false;
  if ("botId" in event && !validId(event.botId)) return false;
  if ("at" in event && !validTime(event.at)) return false;
  if ("attention" in event && (event.kind !== "completed" || event.attention !== "1")) return false;
  if (("attention" in event || "threadTitle" in event) && !("at" in event)) return false;
  if ("progressCurrent" in event || "progressTotal" in event) {
    if (
      event.kind !== "progress" ||
      !/^(0|[1-9]\d{0,6})$/.test(event.progressCurrent) ||
      !/^[1-9]\d{0,6}$/.test(event.progressTotal) ||
      Number(event.progressCurrent) > Number(event.progressTotal)
    )
      return false;
  }
  for (const [key, maximum] of [
    ["project", 80],
    ["threadTitle", 80],
    ["detail", 180],
    ["check", 64],
  ]) {
    if (
      key in event &&
      (!event[key] || event[key].length > maximum || /[\p{Cc}\p{Cs}]/u.test(event[key]))
    )
      return false;
  }
  return (
    !("image" in event) ||
    (event.kind === "completed" &&
      event.image.length <= 1800 &&
      event.image.length % 4 === 0 &&
      /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(event.image))
  );
}

const titles = {
  approval: "Approval requested",
  question: "An agent has a question",
  progress: "Task in progress",
  completed: "Task completed",
  failed: "Task failed",
  usageReset: "Usage limit reset early",
};

// Phones that send "at" show one alert per thread, titled by what the thread needs.
const states = {
  approval: "Needs approval",
  question: "Needs you",
  progress: "Working",
  completed: "Done",
  failed: "Failed",
};

/** A finished turn that asks for nothing and has no requested verdict can wait silently. */
const quiet = (data) =>
  data.at !== undefined && data.kind === "completed" && !data.attention && !data.outcome;

function threadHeadline(data) {
  if (data.attention && !data.threadTitle) return "An agent needs your reply";
  if (!data.threadTitle) return titles[data.kind];
  return (data.attention ? states.question : states[data.kind]) + " · " + data.threadTitle;
}

function applePayload(data, releaseAlert) {
  const { kind, groupId, project, detail, image, replyable, progressCurrent, progressTotal } = data;
  const verdict = {
    passed: "Check passed",
    failed: "Check failed",
    blocked: "Verification blocked",
  }[data.outcome];
  const category = verdict
    ? "ULTRA_OUTCOME"
    : kind === "failed" && data.botId
      ? "ULTRA_BOT_FAILED"
      : kind === "question" && !replyable
        ? "ULTRA_OPEN"
        : "ULTRA_" + kind.toUpperCase();
  const steps = progressTotal ? progressCurrent + " of " + progressTotal + " steps complete" : "";
  const limit = [data.provider, data.window].filter(Boolean).join(" · ");
  const body =
    kind === "usageReset"
      ? limit
        ? limit + " is available again."
        : messages[kind]
      : [steps, detail].filter(Boolean).join(" · ") || messages[kind];
  const {
    project: _project,
    detail: _detail,
    check: _check,
    threadTitle: _threadTitle,
    provider: _provider,
    window: _window,
    ...routing
  } = data;
  return {
    aps: {
      alert: releaseAlert ?? {
        title: verdict ? [verdict, data.check].filter(Boolean).join(" · ") : threadHeadline(data),
        ...(project ? { subtitle: project } : {}),
        body: verdict && !detail ? "Open Ultra to review the check." : body,
      },
      ...(kind === "usageReset" ? {} : { category }),
      "thread-id": groupId,
      ...(kind === "progress" || quiet(data)
        ? { "interruption-level": "passive" }
        : { sound: "default" }),
      ...(image ? { "mutable-content": 1 } : {}),
    },
    body: routing,
  };
}

function richPayload(data, apple, releaseAlert) {
  const fields = !apple && releaseAlert ? { ...data, detail: releaseAlert.body } : { ...data };
  for (const drop of [
    "image",
    "detail",
    "project",
    "check",
    "threadTitle",
    "proofMessageId",
    null,
  ]) {
    const payload = apple ? applePayload(fields, releaseAlert) : fields;
    if (encoder.encode(JSON.stringify(payload)).length <= (apple ? 4096 : 3900)) return payload;
    if (releaseAlert) return null;
    if (drop) delete fields[drop];
  }
  return null;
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
    typeof event !== "object" ||
    !Object.values(event).every((value) => typeof value === "string")
  )
    return null;
  if (event.kind === "tagWatch") return validWatch(event, validId) ? event : null;
  if (event.kind === "clear") return validClear(event) ? event : null;
  if (event.kind === "usageReset") {
    const { eventId, environmentId, platform, token } = event;
    if (
      !validUsageReset(event) ||
      !/^[a-f0-9]{64}$/.test(eventId ?? "") ||
      !validId(environmentId) ||
      (platform === "ios"
        ? !/^[a-fA-F0-9]{64}$/.test(token ?? "")
        : platform !== "android" || !/^[!-~]{16,4096}$/.test(token ?? ""))
    )
      return null;
    return event;
  }
  const { releasePlatform, releaseBuild, ...fields } = event;
  if (releasePlatform !== undefined || releaseBuild !== undefined) {
    if (
      fields.kind !== "completed" ||
      !["Android", "macOS", "iOS"].includes(releasePlatform) ||
      !/^[1-9]\d{0,9}$/.test(releaseBuild) ||
      Object.keys(fields).length !== (fields.rich === undefined ? 6 : 9)
    )
      return null;
  }
  if (
    fields.rich === undefined
      ? Object.keys(fields).length !== 6 || fields.kind === "progress"
      : !validRich(fields)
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
    this.watchQueues = new Map();
    this.inflight = new Map();
    this.auth = new Map();
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS delivered (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
    );
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS expiry ON delivered(expires)");
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS watches (device TEXT, host TEXT, time INTEGER NOT NULL, state TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY (device, host)) WITHOUT ROWID",
    );
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS activities (device TEXT PRIMARY KEY, host TEXT NOT NULL, token TEXT NOT NULL) WITHOUT ROWID",
    );
  }

  async fetch(request) {
    try {
      const event = await request.json();
      const key = event.eventId;
      let pending = this.inflight.get(key);
      if (!pending) {
        // Two paired hosts may start the same phone's activity before APNs acknowledges either.
        const device = event.kind === "tagWatch" ? event.deviceId : null;
        const previous = device && this.watchQueues.get(device);
        const send = () => this.deliver(event);
        pending = (previous ? previous.then(send, send) : send()).finally(() => {
          this.inflight.delete(key);
          if (device && this.watchQueues.get(device) === pending) this.watchQueues.delete(device);
        });
        if (device) this.watchQueues.set(device, pending);
        this.inflight.set(key, pending);
      }
      return result(await pending);
    } catch {
      return result(503);
    }
  }

  async alarm() {
    const now = Date.now();
    this.storage.sql.exec("DELETE FROM delivered WHERE expires <= ?", now);
    this.storage.sql.exec("DELETE FROM watches WHERE time + 300000 <= ?", now);
    this.storage.sql.exec(
      "DELETE FROM activities WHERE device NOT IN (SELECT device FROM watches)",
    );
    await this.schedule(null);
  }

  recorded(id) {
    return (
      this.storage.sql
        .exec("SELECT id FROM delivered WHERE id = ? AND expires > ?", id, Date.now())
        .toArray().length > 0
    );
  }

  record(id, lifetime) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO delivered(id,expires) VALUES (?,?)",
      id,
      Date.now() + lifetime,
    );
  }

  // Takes the pending alarm so nothing awaits between finding the earliest expiry and setting it.
  async schedule(alarm) {
    const [next] = this.storage.sql.exec(
      "SELECT expires FROM delivered UNION ALL SELECT time + 300000 FROM watches ORDER BY expires LIMIT 1",
    );
    if (next && (alarm === null || alarm > next.expires)) await this.storage.setAlarm(next.expires);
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

  async deliver({ platform, token, releasePlatform, releaseBuild, ...data }) {
    const { eventId, kind } = data;
    const holdsToken = data.mode === "update";
    if (this.recorded(eventId)) return 204;
    const { bearer, project } = await this.credentials(platform);

    const watch = kind === "tagWatch";
    const clear = kind === "clear";
    let message;
    if (clear) {
      const { environmentId, threadId, at } = data;
      message =
        platform === "ios"
          ? { aps: { "content-available": 1 }, body: { kind, environmentId, threadId, at } }
          : data;
    }
    if (watch) {
      const now = Date.now();
      const time = Number(data.time);
      const hosts = new Map(
        this.storage.sql
          .exec("SELECT host, time, state, token FROM watches WHERE device = ?", data.deviceId)
          .toArray()
          .map((row) => [
            row.host,
            { time: row.time, state: JSON.parse(row.state), token: row.token },
          ]),
      );
      const last = hosts.get(data.environmentId);
      if (last?.time > time) return 204;
      const reported = JSON.stringify(JSON.parse(data.body), watchFields);
      hosts.set(data.environmentId, { time, state: JSON.parse(reported) });
      this.storage.sql.exec(
        "INSERT OR REPLACE INTO watches(device,host,time,state,token) VALUES (?,?,?,?,?)",
        data.deviceId,
        data.environmentId,
        time,
        reported,
        holdsToken ? token : "",
      );
      // Before the send, so a failed delivery cannot leave titles stored past their expiry.
      await this.schedule(await this.storage.getAlarm());
      const state = watchState(hosts, now);
      if (!holdsToken) {
        // This host had the card's token and now has none: the phone told it the card is gone.
        this.storage.sql.exec(
          "DELETE FROM activities WHERE device = ? AND (host = ? OR token = ?)",
          data.deviceId,
          data.environmentId,
          last?.token ?? "",
        );
        const [activity] = this.storage.sql.exec(
          "SELECT token FROM activities WHERE device = ?",
          data.deviceId,
        );
        if (activity) {
          token = activity.token;
          data.mode = "update";
        } else if (
          data.mode === "report" ||
          !state.activeCount ||
          this.recorded("start:" + data.deviceId)
        )
          return 204;
      }
      do {
        message = watchMessage(state, platform, data.mode, now);
        if (encoder.encode(JSON.stringify(message)).length < 3800) break;
        state.activities.pop();
      } while (state.activities.length);
      if (encoder.encode(JSON.stringify(message)).length >= 3800) return 400;
    }
    const releaseAlert = releasePlatform
      ? {
          title: "Ultra Code update",
          body:
            releasePlatform +
            " build " +
            releaseBuild +
            " is available " +
            (releasePlatform === "Android" ? "in Google Play internal testing." : "on TestFlight."),
        }
      : null;
    const alert = releaseAlert ?? { title: "Ultra", body: messages[kind] };
    const apple = platform === "ios";
    const rich = data.rich === "1" && !clear ? richPayload(data, apple, releaseAlert) : null;
    if (data.rich && !rich && !clear) return 400;
    const response = apple
      ? await post(
          "https://api.push.apple.com/3/device/" + token,
          JSON.stringify(message ?? rich ?? { aps: { alert, sound: "default" }, body: data }),
          {
            authorization: "bearer " + bearer,
            "content-type": "application/json",
            "apns-topic": watch ? "ai.mipmap.ultra.push-type.liveactivity" : "ai.mipmap.ultra",
            "apns-push-type": watch ? "liveactivity" : clear ? "background" : "alert",
            // Apple rejects background pushes sent at high priority.
            "apns-priority": clear || (watch && data.mode === "update") ? "5" : "10",
            "apns-expiration": String(Math.floor(Date.now() / 1000) + (clear ? clearTtl : 300)),
            ...(clear
              ? {}
              : {
                  "apns-collapse-id": watch
                    ? "ultra-tag-watch"
                    : data.at
                      ? threadKey(data)
                      : (data.runId ?? eventId),
                }),
          },
        )
      : await post(
          "https://fcm.googleapis.com/v1/projects/" + project + "/messages:send",
          JSON.stringify({
            message: {
              token,
              ...(rich || message ? {} : { notification: alert }),
              data: message ?? rich ?? data,
              android: {
                priority: message ? "normal" : "high",
                ...(watch ? { collapse_key: "ultra-tag-watch" } : {}),
                ttl: (clear ? clearTtl : 300) + "s",
                ...(rich || message
                  ? {}
                  : {
                      notification: { channel_id: "agent-alerts", sound: "default", tag: eventId },
                    }),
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
      ) {
        if (watch)
          this.storage.sql.exec(
            "DELETE FROM activities WHERE device = ? AND token = ?",
            data.deviceId,
            token,
          );
        return 410;
      }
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
    const event = watch && message.aps?.event;
    if (event === "start") this.record("start:" + data.deviceId, 300000);
    if (event === "end") {
      this.storage.sql.exec("DELETE FROM delivered WHERE id = ?", "start:" + data.deviceId);
      this.storage.sql.exec(
        "DELETE FROM activities WHERE device = ? AND token = ?",
        data.deviceId,
        token,
      );
      this.record("end:" + token, retention);
    }
    // APNs may still accept an ended card's token, which would then swallow the next start.
    if (event === "update" && holdsToken && !this.recorded("end:" + token))
      this.storage.sql.exec(
        "INSERT INTO activities(device,host,token) VALUES (?,?,?) ON CONFLICT(device) DO UPDATE SET host = excluded.host, token = excluded.token WHERE host <> excluded.host OR token <> excluded.token",
        data.deviceId,
        data.environmentId,
        token,
      );
    this.record(eventId, retention);
    await this.schedule(await this.storage.getAlarm());
    return 204;
  }
}
