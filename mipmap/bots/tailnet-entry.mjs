import * as NodeBuffer from "node:buffer";
import {
  MAX_CLOCK_SKEW_MS,
  MAX_ENVELOPE_BYTES,
  parseGatewaysConfig,
  resolveTransportPath,
  sha256Hex,
  verifySignedEnvelope,
} from "./tailnet/envelope.mjs";
import innerWorker, { BotControlPlane, handleWebhookRequest } from "./worker.mjs";

export { BotControlPlane };

const MAX_NONCES_PER_GATEWAY = 50_000;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const CF_ACCESS_DOMAIN_RE = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const CF_ACCESS_AUD_RE = /^[A-Za-z0-9._-]{16,256}$/;

function genericNotFound() {
  return new Response(null, {
    status: 404,
    headers: { "cache-control": "no-store" },
  });
}

async function readBoundedBytes(request, maxBytes) {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared <= 0 || declared > maxBytes) {
      return { ok: false };
    }
  }
  if (!request.body) return { ok: false };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false };
  }
  if (total === 0) return { ok: false };
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

function base64UrlToBytes(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const standard = padded.replace(/-/g, "+").replace(/_/g, "/");
  return NodeBuffer.Buffer.from(standard, "base64");
}

function parseCfAccessConfig(env) {
  const rawAud = env?.ULTRA_BOTS_CF_ACCESS_AUD;
  const rawDomain = env?.ULTRA_BOTS_CF_ACCESS_TEAM_DOMAIN;
  const hasAud = typeof rawAud === "string" && rawAud.trim().length > 0;
  const hasDomain = typeof rawDomain === "string" && rawDomain.trim().length > 0;
  if (!hasAud && !hasDomain) return { enabled: false };
  if (!hasAud || !hasDomain) return { enabled: true, valid: false };
  const aud = rawAud.trim();
  const teamDomain = rawDomain.trim().replace(/\/+$/, "").toLowerCase();
  if (!CF_ACCESS_AUD_RE.test(aud) || !CF_ACCESS_DOMAIN_RE.test(teamDomain)) {
    return { enabled: true, valid: false };
  }
  return { enabled: true, valid: true, aud, teamDomain };
}

function createCfAccessVerifier({ fetchJwks, now }) {
  const cache = new Map();

  async function loadKeys(teamDomain, forceRefresh = false) {
    const currentMs = now();
    const cached = cache.get(teamDomain);
    if (!forceRefresh && cached && currentMs < cached.expiresAtMs) {
      return cached.keys;
    }
    const response = await fetchJwks(`${teamDomain}/cdn-cgi/access/certs`, {
      method: "GET",
      redirect: "manual",
    });
    if (!response || response.status !== 200) return null;
    const payload = await response.json();
    if (!payload || !Array.isArray(payload.keys)) return null;
    cache.set(teamDomain, { keys: payload.keys, expiresAtMs: currentMs + JWKS_CACHE_TTL_MS });
    return payload.keys;
  }

  return async function verifyCfAccess(request, env) {
    const cfg = parseCfAccessConfig(env);
    if (!cfg.enabled) return true;
    if (!cfg.valid) return false;
    const assertion = request.headers.get("cf-access-jwt-assertion");
    if (typeof assertion !== "string" || assertion.length < 32 || assertion.length > 8192) {
      return false;
    }
    const parts = assertion.split(".");
    if (parts.length !== 3) return false;
    const headerBytes = base64UrlToBytes(parts[0]);
    const payloadBytes = base64UrlToBytes(parts[1]);
    const sigBytes = base64UrlToBytes(parts[2]);
    if (!headerBytes || !payloadBytes || !sigBytes) return false;

    let header;
    let claims;
    try {
      header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(headerBytes));
      claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
    } catch {
      return false;
    }
    if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
      return false;
    }
    if (!claims || typeof claims !== "object") return false;
    const audList = Array.isArray(claims.aud)
      ? claims.aud
      : typeof claims.aud === "string"
        ? [claims.aud]
        : [];
    if (!audList.includes(cfg.aud)) return false;
    if (
      typeof claims.iss !== "string" ||
      claims.iss.replace(/\/+$/, "").toLowerCase() !== cfg.teamDomain
    ) {
      return false;
    }
    const nowSec = Math.floor(now() / 1000);
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || nowSec >= claims.exp) {
      return false;
    }
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || nowSec < claims.nbf - 30)) {
      return false;
    }

    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    for (const forceRefresh of [false, true]) {
      let keys;
      try {
        keys = await loadKeys(cfg.teamDomain, forceRefresh);
      } catch {
        return false;
      }
      if (!keys) return false;
      const jwk = keys.find(
        (k) => k && k.kid === header.kid && k.kty === "RSA" && (!k.alg || k.alg === "RS256"),
      );
      if (!jwk) {
        if (!forceRefresh) continue;
        return false;
      }
      try {
        const cryptoKey = await globalThis.crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        const valid = await globalThis.crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          cryptoKey,
          sigBytes,
          signedData,
        );
        if (valid) return true;
      } catch {
        return false;
      }
      if (forceRefresh) return false;
    }
    return false;
  };
}

/**
 * Task IDs an outside service may call directly, from the comma-separated
 * ULTRA_BOTS_PUBLIC_HOOK_TASK_IDS secret. Unset means no public hooks.
 */
function isPublicHookRequest(request, url, env) {
  const allowed = env?.ULTRA_BOTS_PUBLIC_HOOK_TASK_IDS;
  if (typeof allowed !== "string" || !allowed.trim()) return false;
  if (url.protocol !== "https:" || url.search.length > 0) return false;
  const parts = url.pathname.split("/");
  if (parts.length !== 5 || parts[1] !== "v1" || parts[2] !== "hooks") return false;
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return false;
  let taskId;
  try {
    taskId = decodeURIComponent(parts[3]);
  } catch {
    return false;
  }
  return (
    taskId.length > 0 &&
    allowed
      .split(",")
      .map((id) => id.trim())
      .includes(taskId)
  );
}

export class TailnetReplayGuard {
  constructor(ctx, env, options) {
    this.env = env;
    this.storage = ctx.storage;
    this.nowFn = options?.now ?? (() => Date.now());
    this.maxNonces = options?.maxNonces ?? MAX_NONCES_PER_GATEWAY;
    this.initSchema();
  }

  now() {
    return this.nowFn();
  }

  initSchema() {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS used_nonces (
        nonce_hash TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      )
    `);
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS used_nonces_expires_idx ON used_nonces(expires_at_ms)",
    );
  }

  async alarm() {
    const now = this.now();
    this.storage.sql.exec("DELETE FROM used_nonces WHERE expires_at_ms <= ?", now);
    await this.scheduleNextCleanup(now);
  }

  async scheduleNextCleanup(now) {
    const [nextRow] = this.storage.sql
      .exec("SELECT MIN(expires_at_ms) AS ts FROM used_nonces")
      .toArray();
    if (nextRow?.ts != null && typeof this.storage.setAlarm === "function") {
      await this.storage.setAlarm(Math.max(now + 1000, Number(nextRow.ts)));
    }
  }

  async fetch(request) {
    try {
      const { pathname } = new URL(request.url);
      if (pathname !== "/consume" || request.method !== "POST") {
        return new Response(JSON.stringify({ accepted: false, reason: "not_found" }), {
          status: 404,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      const body = await request.json();
      if (
        !body ||
        typeof body.gatewayId !== "string" ||
        typeof body.nonce !== "string" ||
        !Number.isSafeInteger(body.expiresAtMs)
      ) {
        return new Response(JSON.stringify({ accepted: false, reason: "invalid_request" }), {
          status: 400,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }

      const now = this.now();
      const expiresAtMs = Math.max(now + 1000, body.expiresAtMs);
      const nonceHash = sha256Hex(`${body.gatewayId}\n${body.nonce}`);

      // Prune expired entries first, then enforce hard row cap before atomic insert.
      this.storage.sql.exec("DELETE FROM used_nonces WHERE expires_at_ms <= ?", now);
      const [countRow] = this.storage.sql.exec("SELECT COUNT(*) AS cnt FROM used_nonces").toArray();
      if (Number(countRow?.cnt ?? 0) >= this.maxNonces) {
        return new Response(JSON.stringify({ accepted: false, reason: "capacity_exceeded" }), {
          status: 429,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }

      const inserted = this.storage.sql
        .exec(
          `INSERT INTO used_nonces (nonce_hash, expires_at_ms, created_at_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(nonce_hash) DO NOTHING
           RETURNING nonce_hash`,
          nonceHash,
          expiresAtMs,
          now,
        )
        .toArray();

      await this.scheduleNextCleanup(now);

      if (inserted.length !== 1) {
        return new Response(JSON.stringify({ accepted: false, reason: "replayed" }), {
          status: 409,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }

      return new Response(JSON.stringify({ accepted: true }), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    } catch {
      return new Response(JSON.stringify({ accepted: false, reason: "internal_error" }), {
        status: 503,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
  }
}

export function createTailnetEntry(options) {
  const targetWorker = options?.innerWorker ?? innerWorker;
  const now = options?.now ?? (() => Date.now());
  const maxSkewMs = options?.maxSkewMs ?? MAX_CLOCK_SKEW_MS;
  const fetchJwks = options?.fetchJwks ?? ((url, init) => globalThis.fetch(url, init));
  const verifyCfAccess = createCfAccessVerifier({ fetchJwks, now });

  return {
    async fetch(request, env, ctx) {
      // Every direct request, non-HTTPS request, misconfigured deployment, or failed
      // auth check fails closed with an identical generic 404.
      if (request.method !== "POST") return genericNotFound();

      const transportPath = resolveTransportPath(env?.ULTRA_BOTS_TRANSPORT_PATH);
      if (!transportPath) return genericNotFound();

      let url;
      try {
        url = new URL(request.url);
      } catch {
        return genericNotFound();
      }
      if (env?.BOT_CONTROL_PLANE && isPublicHookRequest(request, url, env)) {
        const response = await handleWebhookRequest(request, env, { requireSignature: true });
        return response.status === 404 ? genericNotFound() : response;
      }
      if (url.protocol !== "https:" || url.pathname !== transportPath || url.search.length > 0) {
        return genericNotFound();
      }

      if (!env?.TAILNET_REPLAY_GUARD || !env?.BOT_CONTROL_PLANE) {
        return genericNotFound();
      }
      const gateways = parseGatewaysConfig(
        env?.ULTRA_BOTS_GATEWAYS_JSON,
        env?.ULTRA_BOTS_HOSTS_JSON,
      );
      if (!gateways) return genericNotFound();

      const cfAccessOk = await verifyCfAccess(request, env);
      if (!cfAccessOk) return genericNotFound();

      const contentType = request.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (contentType !== "application/json") return genericNotFound();

      const bodyRead = await readBoundedBytes(request, MAX_ENVELOPE_BYTES);
      if (!bodyRead.ok) return genericNotFound();

      const verified = verifySignedEnvelope({
        rawOuterBodyBytes: bodyRead.bytes,
        outerHeaders: request.headers,
        transportPath,
        gateways,
        nowMs: now(),
        maxSkewMs,
      });
      if (!verified.ok) return genericNotFound();

      let replayAccepted = false;
      try {
        const stub = env.TAILNET_REPLAY_GUARD.get(
          env.TAILNET_REPLAY_GUARD.idFromName(`gw:${verified.gatewayId}`),
        );
        const replayRes = await stub.fetch("https://internal/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            gatewayId: verified.gatewayId,
            nonce: verified.nonce,
            expiresAtMs: verified.expiresAtMs,
          }),
        });
        if (replayRes.status === 200) {
          const replayJson = await replayRes.json();
          replayAccepted = replayJson?.accepted === true;
        }
      } catch {
        return genericNotFound();
      }
      if (!replayAccepted) return genericNotFound();

      const innerHeaders = new Headers();
      for (const [name, value] of verified.request.headers) {
        innerHeaders.append(name, value);
      }
      const innerUrl = `https://internal.tailnet${verified.request.path}${
        verified.request.query ? `?${verified.request.query}` : ""
      }`;
      const innerInit = {
        method: verified.request.method,
        headers: innerHeaders,
      };
      if (verified.request.method !== "GET" && verified.request.method !== "HEAD") {
        innerInit.body = verified.request.bodyBytes;
      }

      const innerResponse = await targetWorker.fetch(new Request(innerUrl, innerInit), env, ctx);
      const responseHeaders = new Headers(innerResponse.headers);
      if (!responseHeaders.has("cache-control")) {
        responseHeaders.set("cache-control", "no-store");
      }
      return new Response(innerResponse.body, {
        status: innerResponse.status,
        headers: responseHeaders,
      });
    },
  };
}

export default createTailnetEntry();
