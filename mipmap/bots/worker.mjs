import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import {
  FIXED_TIME_GRACE_MS,
  canonicalScheduleFingerprint,
  effectiveIntervalMs,
  isValidTimeZone,
  nextScheduledRunMs,
  validateSchedule,
} from "./schedule.mjs";
import {
  WEBHOOK_MAX_BODY_BYTES,
  findFailedWebhookFilter,
  resolveReplayKey,
  retainAllowedHeaders,
  retainAllowedQuery,
  sanitizeIncomingHeaders,
  sanitizeIncomingQuery,
  sha256Hex,
  timingSafeStringEqual,
  verifyHmacSignature,
} from "./webhook.mjs";

const MAX_HOST_API_BYTES = 256 * 1024;
const MAX_BOTS_PER_SYNC = 200;
const MAX_TRIGGERS_PER_SYNC = 500;
const MAX_BOTS_PER_OWNER = 200;
const MAX_TOTAL_BOTS = 2000;
const MAX_TRIGGERS_PER_OWNER = 500;
const MAX_TOTAL_TRIGGERS = 5000;
const MAX_CLAIMS_PER_POLL = 10;
const MAX_POLL_RESPONSE_BYTES = 2 * 1024 * 1024;
// Give a healthy peer one default poll interval plus jitter before falling back.
const PEER_GRACE_MS = 15_000;
const DEFAULT_LEASE_MS = 120_000;
const MIN_LEASE_MS = 30_000;
const MAX_LEASE_MS = 600_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const ONCE_RETENTION_MS = 24 * 60 * 60 * 1000;
const DISPATCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TERMINAL_DISPATCHES = 5000;
const REPLAY_RETENTION_MS = 48 * 60 * 60 * 1000;
const MAX_REPLAYS_PER_TASK = 5000;
const MAX_REPLAYS_GLOBAL = 25_000;
const MAX_BOT_OWNERSHIP_PER_OWNER = 1000;
const MAX_BOT_OWNERSHIP_GLOBAL = 5000;
const MAX_TRIGGER_OWNERSHIP_PER_OWNER = 2500;
const MAX_TRIGGER_OWNERSHIP_GLOBAL = 10_000;
const MAX_DUE_TRIGGERS_PER_TICK = 100;
const CONTINUATION_ALARM_DELAY_MS = 100;
const MAX_ALLOWED_EXECUTORS_PER_HOST = 128;
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const WEBHOOK_MAX_BUFFERED_PER_TASK = 50;
const WEBHOOK_MAX_BUFFERED_BYTES_PER_TASK = 10 * 1024 * 1024;
const MAX_PENDING_WEBHOOKS_PER_OWNER = 200;
const MAX_PENDING_WEBHOOK_BYTES_PER_OWNER = 20 * 1024 * 1024;
const MAX_PENDING_WEBHOOKS_GLOBAL = 500;
const MAX_PENDING_WEBHOOK_BYTES_GLOBAL = 64 * 1024 * 1024;
const WEBHOOK_OUTCOME_HEADER = "x-t3-hook-outcome";

const HOST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SECRET_RE = /^[!-~]{32,512}$/;
const SAFE_ID_RE = /^[^\s\p{Cc}\p{Cs}]{1,256}$/u;
const CLOUD_MODES = new Set(["pinned", "any"]);
const ACK_OUTCOMES = new Set([
  "succeeded",
  "failed",
  "skipped",
  "expired",
  "disabled",
  "filtered",
  "duplicate",
]);

const SYNC_TOP_KEYS = new Set([
  "partialInventory",
  "environmentId",
  "timeZone",
  "bots",
  "triggers",
  "deletedBotIds",
  "deletedTaskIds",
  "unlinkedBotIds",
]);
const SYNC_BOT_KEYS = new Set(["botId", "name", "enabled", "cloudMode", "recreate"]);
const SYNC_TRIGGER_KEYS = new Set([
  "taskId",
  "botId",
  "title",
  "enabled",
  "timeZone",
  "schedule",
  "webhookToken",
  "webhookTokenRotated",
  "webhookSecret",
  "webhookSecretChanged",
  "recreate",
]);
// Only native event facts can cross hosts. Never forward a reporting peer's prompt.
function normalizeEventReport(schedule, report, hostId) {
  const data = report.event;
  if (schedule.event !== data.type) return null;
  if (data.type === "git.remote_ref.updated") {
    const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
    if (!sha(data.previousSha) || !sha(data.sha) || data.ref !== (schedule.ref ?? "HEAD"))
      return null;
    return {
      key: data.sha.toLowerCase(),
      details: { type: data.type, ref: data.ref, previousSha: data.previousSha, sha: data.sha },
    };
  }
  const bytes = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
  if (
    data.type === "host.disk.low" &&
    Number.isSafeInteger(data.startedAt) &&
    data.startedAt >= 0 &&
    ["elevated", "severe"].includes(data.level) &&
    bytes(data.freeBytes) &&
    bytes(data.recoveryBytes)
  ) {
    return {
      targetHost: hostId,
      key: [hostId, data.startedAt],
      details: {
        type: data.type,
        startedAt: data.startedAt,
        level: data.level,
        freeBytes: data.freeBytes,
        recoveryBytes: data.recoveryBytes,
      },
    };
  }
  return null;
}

const POLL_TOP_KEYS = new Set([
  "eventReports",
  "underPressure",
  "environmentId",
  "timeZone",
  "eligibleBotIds",
  "eligibleTaskIds",
  "maxClaims",
  "leaseMs",
]);
const ACK_TOP_KEYS = new Set(["dispatchId", "leaseToken", "outcome", "error"]);
const NACK_TOP_KEYS = new Set(["dispatchId", "leaseToken", "retryable", "retryAfterMs", "error"]);
const RENEW_TOP_KEYS = new Set(["commit", "dispatchId", "leaseToken", "leaseMs"]);

function jsonResponse(body, status = 200, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function emptyResponse(status) {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(obj, allowed) {
  return Object.keys(obj).every((k) => allowed.has(k));
}

function isSafeId(value) {
  return typeof value === "string" && SAFE_ID_RE.test(value);
}

function isBoundedText(value, maxLen) {
  return typeof value === "string" && value.length <= maxLen && !/[\p{Cc}\p{Cs}]/u.test(value);
}

const HOST_CONFIG_KEYS = new Set(["secret", "allowedExecutors"]);

export function parseHostsConfig(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const hosts = new Map();
  const seenSecretHashes = new Set();
  for (const [hostId, entry] of Object.entries(parsed)) {
    if (!HOST_ID_RE.test(hostId)) return null;
    let secret = null;
    let rawAllowedExecutors;
    if (typeof entry === "string") {
      secret = entry;
    } else if (isPlainObject(entry) && hasOnlyKeys(entry, HOST_CONFIG_KEYS)) {
      if (typeof entry.secret === "string") secret = entry.secret;
      rawAllowedExecutors = entry.allowedExecutors;
    } else {
      return null;
    }
    if (!secret || !SECRET_RE.test(secret)) return null;
    const secretHash = sha256Hex(secret);
    if (seenSecretHashes.has(secretHash)) return null;
    seenSecretHashes.add(secretHash);

    const allowedExecutors = new Set([hostId]);
    if (rawAllowedExecutors !== undefined) {
      if (
        !Array.isArray(rawAllowedExecutors) ||
        rawAllowedExecutors.length > MAX_ALLOWED_EXECUTORS_PER_HOST
      ) {
        return null;
      }
      for (const peerId of rawAllowedExecutors) {
        if (typeof peerId !== "string" || !HOST_ID_RE.test(peerId)) return null;
        allowedExecutors.add(peerId);
      }
    }
    hosts.set(hostId, { secret, allowedExecutors });
  }
  return hosts.size > 0 ? hosts : null;
}

function authenticateHost(request, env) {
  const hosts = parseHostsConfig(env?.ULTRA_BOTS_HOSTS_JSON);
  if (!hosts) return null;
  const hostId = request.headers.get("x-ultra-host-id") ?? "";
  if (!HOST_ID_RE.test(hostId)) return null;
  const hostRecord = hosts.get(hostId);
  if (!hostRecord) return null;
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const provided = auth.slice("Bearer ".length);
  if (!SECRET_RE.test(provided)) return null;
  return timingSafeStringEqual(provided, hostRecord.secret) ? hostId : null;
}

async function readBoundedBytes(request, maxBytes) {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false, reason: "too_large" };
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

async function readJsonBody(request, maxBytes) {
  const ct = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (ct !== "application/json") return { ok: false, status: 400 };
  const read = await readBoundedBytes(request, maxBytes);
  if (!read.ok) return { ok: false, status: 413 };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400 };
  }
}

function parseWebhookRoute(pathname) {
  if (!pathname.startsWith("/v1/hooks/")) return null;
  const rest = pathname.slice("/v1/hooks/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1 || rest.indexOf("/", slash + 1) !== -1) return null;
  let taskId;
  let token;
  try {
    taskId = decodeURIComponent(rest.slice(0, slash));
    token = decodeURIComponent(rest.slice(slash + 1));
  } catch {
    return null;
  }
  if (
    !isSafeId(taskId) ||
    token.length < 16 ||
    token.length > 512 ||
    /[\s\p{Cc}\p{Cs}]/u.test(token)
  )
    return null;
  return { taskId, token };
}

export async function handleWebhookRequest(request, env, options) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (request.method === "HEAD") {
    return jsonResponse({ error: "method_not_allowed" }, 405, {
      allow: "GET, POST, PUT, PATCH",
      [WEBHOOK_OUTCOME_HEADER]: "method_not_allowed",
    });
  }
  if (!["GET", "POST", "PUT", "PATCH"].includes(request.method)) {
    return jsonResponse({ error: "method_not_allowed" }, 405, {
      allow: "GET, POST, PUT, PATCH",
      [WEBHOOK_OUTCOME_HEADER]: "method_not_allowed",
    });
  }
  const route = parseWebhookRoute(pathname);
  if (!route) {
    return jsonResponse({ error: "hook_not_found" }, 404, {
      [WEBHOOK_OUTCOME_HEADER]: "not_found",
    });
  }
  const read = await readBoundedBytes(request, WEBHOOK_MAX_BODY_BYTES);
  if (!read.ok) {
    return jsonResponse({ error: "body_too_large" }, 413, {
      [WEBHOOK_OUTCOME_HEADER]: "body_too_large",
    });
  }
  const headers = sanitizeIncomingHeaders(request.headers);
  const query = sanitizeIncomingQuery(url.search);
  try {
    const stub = env.BOT_CONTROL_PLANE.get(env.BOT_CONTROL_PLANE.idFromName("ultra-bots"));
    return await stub.fetch("https://internal/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: route.taskId,
        requireSignature: options?.requireSignature === true,
        token: route.token,
        method: request.method,
        path: `/v1/hooks/${encodeURIComponent(route.taskId)}`,
        query,
        headers,
        bodyBase64: NodeBuffer.Buffer.from(read.bytes).toString("base64"),
      }),
    });
  } catch {
    return jsonResponse({ error: "internal_error" }, 503, {
      [WEBHOOK_OUTCOME_HEADER]: "error",
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/healthz" && request.method === "GET") {
      return jsonResponse({ ok: true });
    }

    if (pathname.startsWith("/v1/hooks/")) {
      return handleWebhookRequest(request, env);
    }

    if (pathname.startsWith("/v1/hosts/")) {
      const hostId = authenticateHost(request, env);
      if (!hostId) return emptyResponse(401);
      const action = pathname.slice("/v1/hosts/".length);
      if (action === "status" && request.method === "GET") {
        try {
          const stub = env.BOT_CONTROL_PLANE.get(env.BOT_CONTROL_PLANE.idFromName("ultra-bots"));
          return await stub.fetch("https://internal/hosts/status", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ hostId }),
          });
        } catch {
          return emptyResponse(503);
        }
      }
      if (request.method !== "POST" || !["sync", "poll", "ack", "nack", "renew"].includes(action)) {
        return emptyResponse(404);
      }
      const parsed = await readJsonBody(request, MAX_HOST_API_BYTES);
      if (!parsed.ok) return emptyResponse(parsed.status);
      try {
        const stub = env.BOT_CONTROL_PLANE.get(env.BOT_CONTROL_PLANE.idFromName("ultra-bots"));
        return await stub.fetch(`https://internal/hosts/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hostId, payload: parsed.value }),
        });
      } catch {
        return emptyResponse(503);
      }
    }

    return emptyResponse(404);
  },
};

export class BotControlPlane {
  constructor(ctx, env, options) {
    this.env = env;
    this.storage = ctx.storage;
    this.nowFn = options?.now ?? (() => Date.now());
    this.randomHex =
      options?.randomHex ?? ((bytes) => NodeCrypto.randomBytes(bytes).toString("hex"));
    this.limits = {
      maxBotsPerOwner: options?.limits?.maxBotsPerOwner ?? MAX_BOTS_PER_OWNER,
      maxTotalBots: options?.limits?.maxTotalBots ?? MAX_TOTAL_BOTS,
      maxTriggersPerOwner: options?.limits?.maxTriggersPerOwner ?? MAX_TRIGGERS_PER_OWNER,
      maxTotalTriggers: options?.limits?.maxTotalTriggers ?? MAX_TOTAL_TRIGGERS,
      maxPollResponseBytes: options?.limits?.maxPollResponseBytes ?? MAX_POLL_RESPONSE_BYTES,
      maxTerminalDispatches: options?.limits?.maxTerminalDispatches ?? MAX_TERMINAL_DISPATCHES,
      maxReplaysPerTask: options?.limits?.maxReplaysPerTask ?? MAX_REPLAYS_PER_TASK,
      maxReplaysGlobal: options?.limits?.maxReplaysGlobal ?? MAX_REPLAYS_GLOBAL,
      maxBotOwnershipPerOwner:
        options?.limits?.maxBotOwnershipPerOwner ?? MAX_BOT_OWNERSHIP_PER_OWNER,
      maxBotOwnershipGlobal:
        options?.limits?.maxBotOwnershipGlobal ??
        options?.limits?.maxBotTombstones ??
        MAX_BOT_OWNERSHIP_GLOBAL,
      maxTriggerOwnershipPerOwner:
        options?.limits?.maxTriggerOwnershipPerOwner ?? MAX_TRIGGER_OWNERSHIP_PER_OWNER,
      maxTriggerOwnershipGlobal:
        options?.limits?.maxTriggerOwnershipGlobal ??
        options?.limits?.maxTriggerTombstones ??
        MAX_TRIGGER_OWNERSHIP_GLOBAL,
      maxDueTriggersPerTick: options?.limits?.maxDueTriggersPerTick ?? MAX_DUE_TRIGGERS_PER_TICK,
      webhookMaxBufferedPerTask:
        options?.limits?.webhookMaxBufferedPerTask ?? WEBHOOK_MAX_BUFFERED_PER_TASK,
      webhookMaxBufferedBytesPerTask:
        options?.limits?.webhookMaxBufferedBytesPerTask ?? WEBHOOK_MAX_BUFFERED_BYTES_PER_TASK,
      maxPendingWebhooksPerOwner:
        options?.limits?.maxPendingWebhooksPerOwner ?? MAX_PENDING_WEBHOOKS_PER_OWNER,
      maxPendingWebhookBytesPerOwner:
        options?.limits?.maxPendingWebhookBytesPerOwner ?? MAX_PENDING_WEBHOOK_BYTES_PER_OWNER,
      maxPendingWebhooksGlobal:
        options?.limits?.maxPendingWebhooksGlobal ?? MAX_PENDING_WEBHOOKS_GLOBAL,
      maxPendingWebhookBytesGlobal:
        options?.limits?.maxPendingWebhookBytesGlobal ?? MAX_PENDING_WEBHOOK_BYTES_GLOBAL,
    };
    this.webhookRateWindows = new Map();
    this.initSchema();
  }

  now() {
    return this.nowFn();
  }

  getHostsConfig() {
    return parseHostsConfig(this.env?.ULTRA_BOTS_HOSTS_JSON);
  }

  isHostAllowedExecutor(hostsConfig, ownerHostId, executorHostId) {
    if (
      !hostsConfig ||
      typeof ownerHostId !== "string" ||
      typeof executorHostId !== "string" ||
      !hostsConfig.has(executorHostId)
    ) {
      return false;
    }
    const ownerRecord = hostsConfig.get(ownerHostId);
    if (!ownerRecord) return false;
    return ownerHostId === executorHostId || ownerRecord.allowedExecutors.has(executorHostId);
  }

  getAllowedOwnerHostIds(hostsConfig, executorHostId) {
    if (!hostsConfig || !hostsConfig.has(executorHostId)) return [];
    const owners = [];
    for (const [ownerHostId, record] of hostsConfig.entries()) {
      if (ownerHostId === executorHostId || record.allowedExecutors.has(executorHostId)) {
        owners.push(ownerHostId);
      }
    }
    return owners;
  }

  runAtomic(fn) {
    if (typeof this.storage.transactionSync === "function") {
      return this.storage.transactionSync(fn);
    }
    return fn();
  }

  ensureColumn(table, column, definition) {
    const columns = this.storage.sql
      .exec(`SELECT name FROM pragma_table_info('${table}')`)
      .toArray()
      .map((row) => row.name);
    if (!columns.includes(column)) {
      this.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  initSchema() {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS hosts (
        host_id TEXT PRIMARY KEY,
        environment_id TEXT,
        time_zone TEXT,
        last_seen_at INTEGER NOT NULL
      )
    `);
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS bots (
        bot_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        cloud_mode TEXT NOT NULL,
        pinned_host_id TEXT,
        owner_host_id TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      )
    `);
    this.ensureColumn("bots", "generation", "INTEGER NOT NULL DEFAULT 1");

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS bot_ownership_tombstones (
        bot_id_hash TEXT PRIMARY KEY,
        owner_host_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL
      )
    `);
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS bot_ownership_tombstones_owner_idx ON bot_ownership_tombstones(owner_host_id)",
    );

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS host_bot_eligibility (
        host_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id)
      )
    `);
    this.ensureColumn("host_bot_eligibility", "enabled", "INTEGER NOT NULL DEFAULT 1");

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS triggers (
        task_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        title TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        schedule_type TEXT NOT NULL,
        schedule_json TEXT NOT NULL,
        schedule_fingerprint TEXT NOT NULL DEFAULT '',
        time_zone TEXT NOT NULL,
        webhook_token_hash TEXT,
        webhook_secret TEXT,
        next_run_at INTEGER,
        last_enqueued_slot INTEGER,
        generation INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      )
    `);
    this.ensureColumn("triggers", "schedule_fingerprint", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("triggers", "generation", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("triggers", "revision", "INTEGER NOT NULL DEFAULT 1");

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS trigger_ownership_tombstones (
        task_id_hash TEXT PRIMARY KEY,
        owner_host_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL
      )
    `);
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS trigger_ownership_tombstones_owner_idx ON trigger_ownership_tombstones(owner_host_id)",
    );

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS host_trigger_eligibility (
        host_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        schedule_fingerprint TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, task_id)
      )
    `);
    this.ensureColumn("host_trigger_eligibility", "last_event_slot", "INTEGER");
    this.ensureColumn("host_trigger_eligibility", "enabled", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn(
      "host_trigger_eligibility",
      "schedule_fingerprint",
      "TEXT NOT NULL DEFAULT ''",
    );

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS dispatches (
        dispatch_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        scheduled_for INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        payload_json TEXT,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        claimed_by_host_id TEXT,
        lease_token TEXT,
        lease_expires_at INTEGER,
        acked_at INTEGER,
        ack_outcome TEXT,
        ack_error TEXT,
        acked_lease_token_hash TEXT,
        next_eligible_at INTEGER NOT NULL DEFAULT 0,
        trigger_revision INTEGER NOT NULL DEFAULT 1,
        slot_key TEXT
      )
    `);
    this.ensureColumn("dispatches", "payload_bytes", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("dispatches", "acked_lease_token_hash", "TEXT");
    this.ensureColumn("dispatches", "trigger_revision", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("dispatches", "slot_key", "TEXT");
    this.ensureColumn("dispatches", "committed_host_id", "TEXT");
    this.ensureColumn("dispatches", "declined_host_id", "TEXT");

    // Migrate any legacy unhashed tombstone tables into permanent hashed ownership tables.
    const legacyTables = new Set(
      this.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bot_tombstones', 'trigger_tombstones')",
        )
        .toArray()
        .map((row) => row.name),
    );
    if (legacyTables.has("bot_tombstones")) {
      const legacyBots = this.storage.sql
        .exec("SELECT bot_id, owner_host_id, generation, deleted_at FROM bot_tombstones")
        .toArray();
      for (const row of legacyBots) {
        this.storage.sql.exec(
          `INSERT INTO bot_ownership_tombstones(bot_id_hash, owner_host_id, generation, deleted_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(bot_id_hash) DO UPDATE SET
             owner_host_id = excluded.owner_host_id,
             generation = MAX(bot_ownership_tombstones.generation, excluded.generation),
             deleted_at = MAX(bot_ownership_tombstones.deleted_at, excluded.deleted_at)`,
          sha256Hex(row.bot_id),
          row.owner_host_id,
          Number(row.generation ?? 1),
          Number(row.deleted_at ?? 0),
        );
      }
      this.storage.sql.exec("DROP TABLE bot_tombstones");
    }
    if (legacyTables.has("trigger_tombstones")) {
      const legacyTriggers = this.storage.sql
        .exec("SELECT task_id, owner_host_id, generation, deleted_at FROM trigger_tombstones")
        .toArray();
      for (const row of legacyTriggers) {
        this.storage.sql.exec(
          `INSERT INTO trigger_ownership_tombstones(task_id_hash, owner_host_id, generation, deleted_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(task_id_hash) DO UPDATE SET
             owner_host_id = excluded.owner_host_id,
             generation = MAX(trigger_ownership_tombstones.generation, excluded.generation),
             deleted_at = MAX(trigger_ownership_tombstones.deleted_at, excluded.deleted_at)`,
          sha256Hex(row.task_id),
          row.owner_host_id,
          Number(row.generation ?? 1),
          Number(row.deleted_at ?? 0),
        );
      }
      this.storage.sql.exec("DROP TABLE trigger_tombstones");
    }

    // Backfill v1 rows after additive schema upgrades.
    const unbackfilledTriggers = this.storage.sql
      .exec(
        "SELECT task_id, schedule_json, time_zone FROM triggers WHERE schedule_fingerprint = ''",
      )
      .toArray();
    for (const row of unbackfilledTriggers) {
      try {
        const fp = canonicalScheduleFingerprint(JSON.parse(row.schedule_json), row.time_zone) ?? "";
        if (fp) {
          this.storage.sql.exec(
            "UPDATE triggers SET schedule_fingerprint = ? WHERE task_id = ?",
            fp,
            row.task_id,
          );
          this.storage.sql.exec(
            "UPDATE host_trigger_eligibility SET schedule_fingerprint = ? WHERE task_id = ? AND schedule_fingerprint = ''",
            fp,
            row.task_id,
          );
        }
      } catch {
        // Leave invalid legacy schedule rows unmatchable (fail closed).
      }
    }
    this.storage.sql.exec(
      "UPDATE dispatches SET payload_bytes = LENGTH(CAST(payload_json AS BLOB)) WHERE payload_json IS NOT NULL AND payload_bytes = 0",
    );
    const nullExpiryWebhooks = this.storage.sql
      .exec(
        `SELECT d.dispatch_id, d.created_at, t.schedule_json
         FROM dispatches d
         LEFT JOIN triggers t ON t.task_id = d.task_id
         WHERE d.kind = 'webhook' AND d.status IN ('pending', 'leased') AND d.expires_at IS NULL`,
      )
      .toArray();
    for (const row of nullExpiryWebhooks) {
      let maxAgeMinutes = 24 * 60;
      try {
        const parsed = row.schedule_json ? JSON.parse(row.schedule_json) : null;
        if (
          Number.isSafeInteger(parsed?.maxDeliveryAgeMinutes) &&
          parsed.maxDeliveryAgeMinutes > 0
        ) {
          maxAgeMinutes = parsed.maxDeliveryAgeMinutes;
        }
      } catch {
        // Keep default 24h cap for malformed legacy schedule rows.
      }
      this.storage.sql.exec(
        "UPDATE dispatches SET expires_at = ? WHERE dispatch_id = ?",
        Number(row.created_at) + maxAgeMinutes * 60_000,
        row.dispatch_id,
      );
    }

    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS triggers_due_idx ON triggers(next_run_at, task_id) WHERE next_run_at IS NOT NULL",
    );
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dispatches_pending_idx ON dispatches(status, next_eligible_at, scheduled_for)",
    );
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dispatches_pending_expires_idx ON dispatches(status, expires_at) WHERE expires_at IS NOT NULL",
    );
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dispatches_leased_expires_idx ON dispatches(status, lease_expires_at) WHERE lease_expires_at IS NOT NULL",
    );
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dispatches_task_status_idx ON dispatches(task_id, status)",
    );
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dispatches_bot_status_idx ON dispatches(bot_id, status)",
    );
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dispatches_terminal_idx ON dispatches(status, acked_at, created_at)",
    );
    this.storage.sql.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS dispatches_slot_key_idx ON dispatches(slot_key) WHERE slot_key IS NOT NULL",
    );

    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS webhook_replays (
        task_id TEXT NOT NULL,
        replay_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, replay_hash)
      )
    `);
    this.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS webhook_replays_expires_idx ON webhook_replays(expires_at)",
    );
  }

  async fetch(request) {
    try {
      const { pathname } = new URL(request.url);
      const body = await request.json();
      if (pathname === "/webhook") return await this.handleWebhook(body);
      if (pathname === "/hosts/sync") return await this.handleSync(body.hostId, body.payload);
      if (pathname === "/hosts/poll") return await this.handlePoll(body.hostId, body.payload);
      if (pathname === "/hosts/ack") return await this.handleAck(body.hostId, body.payload);
      if (pathname === "/hosts/nack") return await this.handleNack(body.hostId, body.payload);
      if (pathname === "/hosts/renew") return await this.handleRenew(body.hostId, body.payload);
      if (pathname === "/hosts/status") return await this.handleStatus(body.hostId);
      return emptyResponse(404);
    } catch {
      return emptyResponse(503);
    }
  }

  async alarm() {
    await this.advanceClock(this.now());
  }

  touchHost(hostId, environmentId, timeZone, now) {
    this.storage.sql.exec(
      `INSERT INTO hosts(host_id, environment_id, time_zone, last_seen_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(host_id) DO UPDATE SET
         environment_id = COALESCE(excluded.environment_id, hosts.environment_id),
         time_zone = COALESCE(excluded.time_zone, hosts.time_zone),
         last_seen_at = excluded.last_seen_at`,
      hostId,
      environmentId ?? null,
      timeZone ?? null,
      now,
    );
  }

  fenceLeasedDispatches(whereClause, params, now, reason) {
    this.storage.sql.exec(
      `UPDATE dispatches
       SET status = 'dead',
           ack_outcome = CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 'expired' ELSE 'failed' END,
           ack_error = ?,
           acked_at = ?,
           claimed_by_host_id = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           payload_json = NULL,
           payload_bytes = 0
       WHERE status = 'leased'
         AND (${whereClause})
         AND (attempt_count >= max_attempts OR (expires_at IS NOT NULL AND expires_at <= ?))`,
      now,
      reason,
      now,
      ...params,
      now,
    );
    this.storage.sql.exec(
      `UPDATE dispatches
       SET status = 'pending',
           claimed_by_host_id = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           next_eligible_at = ?
       WHERE status = 'leased'
         AND (${whereClause})
         AND attempt_count < max_attempts
         AND (expires_at IS NULL OR expires_at > ?)`,
      now,
      ...params,
      now,
    );
  }

  invalidateDispatches(whereClause, params, now, outcome, reason) {
    this.storage.sql.exec(
      `UPDATE dispatches
       SET status = 'dead',
           ack_outcome = ?,
           ack_error = ?,
           acked_at = ?,
           claimed_by_host_id = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           payload_json = NULL,
           payload_bytes = 0
       WHERE status IN ('pending', 'leased') AND (${whereClause})`,
      outcome,
      reason,
      now,
      ...params,
    );
  }

  pruneRateWindows(now) {
    for (const [taskId, window] of this.webhookRateWindows.entries()) {
      const fresh = window.filter((ts) => now - ts < 60_000);
      if (fresh.length === 0) {
        this.webhookRateWindows.delete(taskId);
      } else if (fresh.length !== window.length) {
        this.webhookRateWindows.set(taskId, fresh);
      }
    }
  }

  pruneStorageSync(now) {
    this.storage.sql.exec("DELETE FROM webhook_replays WHERE expires_at <= ?", now);
    this.storage.sql.exec(
      "DELETE FROM dispatches WHERE status IN ('acked', 'dead') AND COALESCE(acked_at, created_at) <= ?",
      now - DISPATCH_RETENTION_MS,
    );

    const [terminalCount] = this.storage.sql
      .exec("SELECT COUNT(*) AS count FROM dispatches WHERE status IN ('acked', 'dead')")
      .toArray();
    const terminalExcess = Number(terminalCount?.count ?? 0) - this.limits.maxTerminalDispatches;
    if (terminalExcess > 0) {
      this.storage.sql.exec(
        `DELETE FROM dispatches
         WHERE dispatch_id IN (
           SELECT dispatch_id FROM dispatches
           WHERE status IN ('acked', 'dead')
           ORDER BY COALESCE(acked_at, created_at) ASC, dispatch_id ASC
           LIMIT ?
         )`,
        terminalExcess,
      );
    }

    const [globalReplayCount] = this.storage.sql
      .exec("SELECT COUNT(*) AS count FROM webhook_replays")
      .toArray();
    const replayExcess = Number(globalReplayCount?.count ?? 0) - this.limits.maxReplaysGlobal;
    if (replayExcess > 0) {
      this.storage.sql.exec(
        `DELETE FROM webhook_replays
         WHERE rowid IN (
           SELECT rowid FROM webhook_replays
           ORDER BY expires_at ASC
           LIMIT ?
         )`,
        replayExcess,
      );
    }

    // Permanent ownership tombstones are NEVER evicted by age or quota; growth is refused on new creation instead.
    this.pruneRateWindows(now);
  }

  expireAndReclaimDispatchesSync(now) {
    // 1. Expire pending dispatches past their deadline.
    this.storage.sql.exec(
      `UPDATE dispatches
       SET status = 'dead',
           ack_outcome = 'expired',
           ack_error = 'Dispatch expired before a host claimed it.',
           acked_at = ?,
           payload_json = NULL,
           payload_bytes = 0,
           lease_token = NULL
       WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      now,
      now,
    );

    // 2. Reclaim expired leases or dead-letter exhausted/expired leased dispatches.
    this.fenceLeasedDispatches(
      "lease_expires_at IS NOT NULL AND lease_expires_at <= ?",
      [now],
      now,
      "Lease retries exhausted.",
    );
  }

  advanceClockSync(now) {
    this.expireAndReclaimDispatchesSync(now);

    // 3. Enqueue a bounded batch of due scheduled triggers owned by cloud; remaining due triggers
    // are drained by immediate continuation alarms so no request/alarm runs unbounded SQL.
    const batchLimit = Math.max(1, this.limits.maxDueTriggersPerTick);
    const dueRows = this.storage.sql
      .exec(
        `SELECT t.task_id, t.bot_id, t.schedule_type, t.schedule_json, t.time_zone,
                t.next_run_at, t.revision
         FROM triggers t
         JOIN bots b ON b.bot_id = t.bot_id
         WHERE b.enabled = 1
           AND t.enabled = 1
           AND t.schedule_type <> 'webhook'
           AND t.next_run_at IS NOT NULL
           AND t.next_run_at <= ?
         ORDER BY t.next_run_at ASC, t.task_id ASC
         LIMIT ?`,
        now,
        batchLimit + 1,
      )
      .toArray();
    const hasMoreDue = dueRows.length > batchLimit;
    const dueTriggers = hasMoreDue ? dueRows.slice(0, batchLimit) : dueRows;

    for (const row of dueTriggers) {
      let schedule;
      try {
        schedule = JSON.parse(row.schedule_json);
      } catch {
        this.storage.sql.exec(
          "UPDATE triggers SET next_run_at = NULL WHERE task_id = ?",
          row.task_id,
        );
        continue;
      }
      const slot = Number(row.next_run_at);
      const revision = Number(row.revision ?? 1);
      let nextRun = null;
      let expiresAt = null;
      if (schedule.type === "once") {
        nextRun = null;
        expiresAt = slot + ONCE_RETENTION_MS;
      } else if (schedule.type === "interval") {
        const everyMs = effectiveIntervalMs(schedule.everyMs);
        nextRun = now + everyMs;
        expiresAt = now + Math.min(everyMs, ONCE_RETENTION_MS);
      } else if (schedule.type === "fixed_time") {
        nextRun = nextScheduledRunMs(schedule, row.time_zone, now);
        expiresAt = slot + FIXED_TIME_GRACE_MS;
      }

      const isMissedFixedTime = schedule.type === "fixed_time" && now - slot > FIXED_TIME_GRACE_MS;
      const alreadyUnacked =
        schedule.type !== "once" &&
        this.storage.sql
          .exec(
            `SELECT 1 FROM dispatches
             WHERE task_id = ? AND kind = 'scheduled' AND status IN ('pending', 'leased')
             LIMIT 1`,
            row.task_id,
          )
          .toArray().length > 0;

      if (!isMissedFixedTime && !alreadyUnacked) {
        const dispatchId = `dsp_${this.randomHex(16)}`;
        const slotKey = sha256Hex(`sched:${row.task_id}:rev:${revision}:slot:${slot}`);
        this.storage.sql.exec(
          `INSERT OR IGNORE INTO dispatches(
             dispatch_id, task_id, bot_id, kind, scheduled_for, created_at, expires_at,
             payload_json, status, attempt_count, max_attempts, next_eligible_at,
             trigger_revision, slot_key
           ) VALUES (?, ?, ?, 'scheduled', ?, ?, ?, NULL, 'pending', 0, ?, ?, ?, ?)`,
          dispatchId,
          row.task_id,
          row.bot_id,
          slot,
          now,
          expiresAt,
          DEFAULT_MAX_ATTEMPTS,
          now,
          revision,
          slotKey,
        );
      }
      this.storage.sql.exec(
        "UPDATE triggers SET next_run_at = ?, last_enqueued_slot = ? WHERE task_id = ?",
        nextRun,
        slot,
        row.task_id,
      );
    }

    // 4. Prune expired replay entries and aged/excess terminal dispatches.
    this.pruneStorageSync(now);
    return { hasMoreDue };
  }

  async advanceClock(now) {
    const { hasMoreDue } = this.runAtomic(() => this.advanceClockSync(now));
    await this.scheduleNextAlarm(now, { hasMoreDue });
  }

  async scheduleNextAlarm(now, options) {
    if (options?.hasMoreDue) {
      await this.storage.setAlarm(now + CONTINUATION_ALARM_DELAY_MS);
      return;
    }
    const candidates = [];
    const [nextTrigger] = this.storage.sql
      .exec(
        `SELECT MIN(t.next_run_at) AS ts
         FROM triggers t
         JOIN bots b ON b.bot_id = t.bot_id
         WHERE b.enabled = 1 AND t.enabled = 1 AND t.next_run_at IS NOT NULL`,
      )
      .toArray();
    if (nextTrigger?.ts != null) candidates.push(Number(nextTrigger.ts));

    const [nextLease] = this.storage.sql
      .exec("SELECT MIN(lease_expires_at) AS ts FROM dispatches WHERE status = 'leased'")
      .toArray();
    if (nextLease?.ts != null) candidates.push(Number(nextLease.ts));

    const [nextExpiry] = this.storage.sql
      .exec(
        "SELECT MIN(expires_at) AS ts FROM dispatches WHERE status = 'pending' AND expires_at IS NOT NULL",
      )
      .toArray();
    if (nextExpiry?.ts != null) candidates.push(Number(nextExpiry.ts));

    const [nextBackoff] = this.storage.sql
      .exec(
        "SELECT MIN(next_eligible_at) AS ts FROM dispatches WHERE status = 'pending' AND next_eligible_at > ?",
        now,
      )
      .toArray();
    if (nextBackoff?.ts != null) candidates.push(Number(nextBackoff.ts));

    if (candidates.length > 0) {
      const earliest = Math.max(now + 1000, Math.min(...candidates));
      await this.storage.setAlarm(earliest);
    }
  }

  deleteBotCascade(botId, now, reason = "Bot deleted.") {
    const [bot] = this.storage.sql
      .exec("SELECT bot_id, owner_host_id, generation FROM bots WHERE bot_id = ?", botId)
      .toArray();
    const tasks = this.storage.sql
      .exec("SELECT task_id, generation FROM triggers WHERE bot_id = ?", botId)
      .toArray();
    for (const row of tasks) {
      if (bot) {
        this.storage.sql.exec(
          `INSERT INTO trigger_ownership_tombstones(task_id_hash, owner_host_id, generation, deleted_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(task_id_hash) DO UPDATE SET
             owner_host_id = excluded.owner_host_id,
             generation = MAX(trigger_ownership_tombstones.generation, excluded.generation),
             deleted_at = excluded.deleted_at`,
          sha256Hex(row.task_id),
          bot.owner_host_id,
          Number(row.generation ?? 1),
          now,
        );
      }
      this.storage.sql.exec("DELETE FROM webhook_replays WHERE task_id = ?", row.task_id);
      this.storage.sql.exec("DELETE FROM host_trigger_eligibility WHERE task_id = ?", row.task_id);
      this.webhookRateWindows.delete(row.task_id);
    }
    if (bot) {
      this.storage.sql.exec(
        `INSERT INTO bot_ownership_tombstones(bot_id_hash, owner_host_id, generation, deleted_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id_hash) DO UPDATE SET
           owner_host_id = excluded.owner_host_id,
           generation = MAX(bot_ownership_tombstones.generation, excluded.generation),
           deleted_at = excluded.deleted_at`,
        sha256Hex(botId),
        bot.owner_host_id,
        Number(bot.generation ?? 1),
        now,
      );
    }
    this.invalidateDispatches("bot_id = ?", [botId], now, "disabled", reason);
    this.storage.sql.exec("DELETE FROM triggers WHERE bot_id = ?", botId);
    this.storage.sql.exec("DELETE FROM host_bot_eligibility WHERE bot_id = ?", botId);
    this.storage.sql.exec("DELETE FROM bots WHERE bot_id = ?", botId);
  }

  deleteTriggerCascade(taskId, now, reason = "Trigger deleted.") {
    const [row] = this.storage.sql
      .exec(
        `SELECT t.task_id, t.bot_id, t.generation, b.owner_host_id
         FROM triggers t
         JOIN bots b ON b.bot_id = t.bot_id
         WHERE t.task_id = ?`,
        taskId,
      )
      .toArray();
    if (row) {
      this.storage.sql.exec(
        `INSERT INTO trigger_ownership_tombstones(task_id_hash, owner_host_id, generation, deleted_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(task_id_hash) DO UPDATE SET
           owner_host_id = excluded.owner_host_id,
           generation = MAX(trigger_ownership_tombstones.generation, excluded.generation),
           deleted_at = excluded.deleted_at`,
        sha256Hex(row.task_id),
        row.owner_host_id,
        Number(row.generation ?? 1),
        now,
      );
    }
    this.storage.sql.exec("DELETE FROM webhook_replays WHERE task_id = ?", taskId);
    this.storage.sql.exec("DELETE FROM host_trigger_eligibility WHERE task_id = ?", taskId);
    this.webhookRateWindows.delete(taskId);
    this.invalidateDispatches("task_id = ?", [taskId], now, "disabled", reason);
    this.storage.sql.exec("DELETE FROM triggers WHERE task_id = ?", taskId);
  }

  async handleSync(hostId, payload) {
    const hostsConfig = this.getHostsConfig();
    if (!hostsConfig || !hostsConfig.has(hostId)) return emptyResponse(401);
    if (
      !isPlainObject(payload) ||
      !hasOnlyKeys(payload, SYNC_TOP_KEYS) ||
      (payload.partialInventory !== undefined && typeof payload.partialInventory !== "boolean")
    )
      return emptyResponse(400);
    const environmentId = payload.environmentId === undefined ? null : payload.environmentId;
    if (environmentId !== null && !isSafeId(environmentId)) return emptyResponse(400);
    const hostTimeZone = payload.timeZone ?? "UTC";
    if (!isValidTimeZone(hostTimeZone)) return emptyResponse(400);
    if (!Array.isArray(payload.bots) || payload.bots.length > MAX_BOTS_PER_SYNC)
      return emptyResponse(400);
    if (!Array.isArray(payload.triggers) || payload.triggers.length > MAX_TRIGGERS_PER_SYNC)
      return emptyResponse(400);

    const deletedBotIds = payload.deletedBotIds ?? [];
    const deletedTaskIds = payload.deletedTaskIds ?? [];
    const unlinkedBotIds = payload.unlinkedBotIds ?? [];
    if (
      !Array.isArray(deletedBotIds) ||
      !Array.isArray(deletedTaskIds) ||
      !Array.isArray(unlinkedBotIds) ||
      deletedBotIds.length > MAX_BOTS_PER_SYNC ||
      deletedTaskIds.length > MAX_TRIGGERS_PER_SYNC ||
      unlinkedBotIds.length > MAX_BOTS_PER_SYNC ||
      !deletedBotIds.every(isSafeId) ||
      !deletedTaskIds.every(isSafeId) ||
      !unlinkedBotIds.every(isSafeId)
    )
      return emptyResponse(400);

    const seenBotIds = new Set();
    for (const bot of payload.bots) {
      if (
        !isPlainObject(bot) ||
        !hasOnlyKeys(bot, SYNC_BOT_KEYS) ||
        !isSafeId(bot.botId) ||
        seenBotIds.has(bot.botId) ||
        !isBoundedText(bot.name, 160) ||
        bot.name.trim().length === 0 ||
        typeof bot.enabled !== "boolean" ||
        !CLOUD_MODES.has(bot.cloudMode) ||
        (bot.recreate !== undefined && typeof bot.recreate !== "boolean")
      )
        return emptyResponse(400);
      seenBotIds.add(bot.botId);
    }

    const seenTaskIds = new Set();
    for (const trigger of payload.triggers) {
      if (
        !isPlainObject(trigger) ||
        !hasOnlyKeys(trigger, SYNC_TRIGGER_KEYS) ||
        !isSafeId(trigger.taskId) ||
        seenTaskIds.has(trigger.taskId) ||
        !isSafeId(trigger.botId) ||
        !isBoundedText(trigger.title, 200) ||
        trigger.title.trim().length === 0 ||
        typeof trigger.enabled !== "boolean" ||
        !isValidTimeZone(trigger.timeZone ?? hostTimeZone) ||
        !validateSchedule(trigger.schedule) ||
        (trigger.webhookTokenRotated !== undefined &&
          typeof trigger.webhookTokenRotated !== "boolean") ||
        (trigger.webhookSecretChanged !== undefined &&
          typeof trigger.webhookSecretChanged !== "boolean") ||
        (trigger.recreate !== undefined && typeof trigger.recreate !== "boolean")
      )
        return emptyResponse(400);
      if (
        trigger.webhookToken !== undefined &&
        trigger.webhookToken !== null &&
        (typeof trigger.webhookToken !== "string" ||
          trigger.webhookToken.length < 16 ||
          trigger.webhookToken.length > 512 ||
          /[\s\p{Cc}\p{Cs}]/u.test(trigger.webhookToken))
      )
        return emptyResponse(400);
      if (
        trigger.webhookSecret !== undefined &&
        trigger.webhookSecret !== null &&
        (typeof trigger.webhookSecret !== "string" || trigger.webhookSecret.length > 4096)
      )
        return emptyResponse(400);
      seenTaskIds.add(trigger.taskId);
    }

    const now = this.now();

    const syncResult = this.runAtomic(() => {
      this.touchHost(hostId, environmentId, hostTimeZone, now);

      // 1. Handle explicit unlinks (bot switched back to local on this host).
      // Canonical deletion + owner tombstone happens strictly when the owner explicitly turns cloud off.
      for (const botId of unlinkedBotIds) {
        this.storage.sql.exec(
          "DELETE FROM host_bot_eligibility WHERE host_id = ? AND bot_id = ?",
          hostId,
          botId,
        );
        this.storage.sql.exec(
          "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND bot_id = ?",
          hostId,
          botId,
        );
        this.fenceLeasedDispatches(
          "bot_id = ? AND claimed_by_host_id = ?",
          [botId, hostId],
          now,
          "Host unlinked bot.",
        );
        const [existing] = this.storage.sql
          .exec("SELECT owner_host_id FROM bots WHERE bot_id = ?", botId)
          .toArray();
        if (existing && existing.owner_host_id === hostId) {
          this.deleteBotCascade(botId, now, "Owner unlinked bot from cloud.");
        }
      }

      // 2. Handle explicit bot deletes (canonical deletion strictly restricted to owner).
      for (const botId of deletedBotIds) {
        this.storage.sql.exec(
          "DELETE FROM host_bot_eligibility WHERE host_id = ? AND bot_id = ?",
          hostId,
          botId,
        );
        this.storage.sql.exec(
          "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND bot_id = ?",
          hostId,
          botId,
        );
        this.fenceLeasedDispatches(
          "bot_id = ? AND claimed_by_host_id = ?",
          [botId, hostId],
          now,
          "Host deleted bot.",
        );
        const [existing] = this.storage.sql
          .exec("SELECT owner_host_id FROM bots WHERE bot_id = ?", botId)
          .toArray();
        if (existing && existing.owner_host_id === hostId) {
          this.deleteBotCascade(botId, now, "Bot deleted.");
        }
      }

      // 3. Handle explicit trigger deletes (canonical deletion strictly restricted to owner).
      for (const taskId of deletedTaskIds) {
        this.storage.sql.exec(
          "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND task_id = ?",
          hostId,
          taskId,
        );
        this.fenceLeasedDispatches(
          "task_id = ? AND claimed_by_host_id = ?",
          [taskId, hostId],
          now,
          "Host deleted trigger.",
        );
        const [existing] = this.storage.sql
          .exec(
            `SELECT t.task_id, b.owner_host_id
             FROM triggers t JOIN bots b ON b.bot_id = t.bot_id
             WHERE t.task_id = ?`,
            taskId,
          )
          .toArray();
        if (existing && existing.owner_host_id === hostId) {
          this.deleteTriggerCascade(taskId, now, "Trigger deleted.");
        }
      }

      // 4. Reconcile bots reported by this host.
      const reportedBotIds = new Set();
      const acceptedBotIds = new Set();
      const rejectedBotIds = [];

      const rejectHostBot = (botId) => {
        rejectedBotIds.push(botId);
        this.storage.sql.exec(
          "DELETE FROM host_bot_eligibility WHERE host_id = ? AND bot_id = ?",
          hostId,
          botId,
        );
        this.storage.sql.exec(
          "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND bot_id = ?",
          hostId,
          botId,
        );
        this.fenceLeasedDispatches(
          "bot_id = ? AND claimed_by_host_id = ?",
          [botId, hostId],
          now,
          "Host bot inventory rejected.",
        );
      };

      for (const bot of payload.bots) {
        reportedBotIds.add(bot.botId);
        const [existing] = this.storage.sql
          .exec(
            "SELECT bot_id, enabled, cloud_mode, pinned_host_id, owner_host_id, generation FROM bots WHERE bot_id = ?",
            bot.botId,
          )
          .toArray();

        if (!existing) {
          // Check permanent hashed ownership tombstone before creating: stale secondary inventory
          // can NEVER revive a deleted/unlinked bot, and owner recreation must be explicit (`recreate: true`).
          const botIdHash = sha256Hex(bot.botId);
          const [tombstone] = this.storage.sql
            .exec(
              "SELECT owner_host_id, generation FROM bot_ownership_tombstones WHERE bot_id_hash = ?",
              botIdHash,
            )
            .toArray();
          if (tombstone) {
            if (tombstone.owner_host_id !== hostId || bot.recreate !== true) {
              rejectHostBot(bot.botId);
              continue;
            }
          }

          // Multi-tenant live bot quotas + permanent ownership growth bounds (refuse growth instead of evicting tombstones).
          const [ownerBotCountRow] = this.storage.sql
            .exec("SELECT COUNT(*) AS count FROM bots WHERE owner_host_id = ?", hostId)
            .toArray();
          const [totalBotCountRow] = this.storage.sql
            .exec("SELECT COUNT(*) AS count FROM bots")
            .toArray();
          const ownerBotCount = Number(ownerBotCountRow?.count ?? 0);
          const totalBotCount = Number(totalBotCountRow?.count ?? 0);
          if (
            ownerBotCount >= this.limits.maxBotsPerOwner ||
            totalBotCount >= this.limits.maxTotalBots
          ) {
            rejectHostBot(bot.botId);
            continue;
          }
          if (!tombstone) {
            const [ownerTombRow] = this.storage.sql
              .exec(
                "SELECT COUNT(*) AS count FROM bot_ownership_tombstones WHERE owner_host_id = ?",
                hostId,
              )
              .toArray();
            const [totalTombRow] = this.storage.sql
              .exec("SELECT COUNT(*) AS count FROM bot_ownership_tombstones")
              .toArray();
            if (
              ownerBotCount + Number(ownerTombRow?.count ?? 0) >=
                this.limits.maxBotOwnershipPerOwner ||
              totalBotCount + Number(totalTombRow?.count ?? 0) >= this.limits.maxBotOwnershipGlobal
            ) {
              rejectHostBot(bot.botId);
              continue;
            }
          }

          const generation = tombstone ? Number(tombstone.generation) + 1 : 1;
          const pinnedHostId = bot.cloudMode === "pinned" ? hostId : null;
          if (tombstone) {
            this.storage.sql.exec(
              "DELETE FROM bot_ownership_tombstones WHERE bot_id_hash = ?",
              botIdHash,
            );
          }
          this.storage.sql.exec(
            `INSERT INTO bots(bot_id, name, enabled, cloud_mode, pinned_host_id, owner_host_id, generation, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            bot.botId,
            bot.name,
            bot.enabled ? 1 : 0,
            bot.cloudMode,
            pinnedHostId,
            hostId,
            generation,
            now,
          );
          acceptedBotIds.add(bot.botId);
          this.storage.sql.exec(
            `INSERT INTO host_bot_eligibility(host_id, bot_id, enabled, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(host_id, bot_id) DO UPDATE SET
               enabled = excluded.enabled,
               updated_at = excluded.updated_at`,
            hostId,
            bot.botId,
            bot.enabled ? 1 : 0,
            now,
          );
          continue;
        }

        const isOwner = existing.owner_host_id === hostId;
        if (!isOwner) {
          // Non-owner can ONLY register compatible local eligibility for an existing 'any' bot
          // when explicitly granted in the owner's ULTRA_BOTS_HOSTS_JSON allowedExecutors list.
          if (
            existing.cloud_mode !== "any" ||
            bot.cloudMode !== "any" ||
            !this.isHostAllowedExecutor(hostsConfig, existing.owner_host_id, hostId)
          ) {
            rejectHostBot(bot.botId);
            continue;
          }
          acceptedBotIds.add(bot.botId);
          this.storage.sql.exec(
            `INSERT INTO host_bot_eligibility(host_id, bot_id, enabled, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(host_id, bot_id) DO UPDATE SET
               enabled = excluded.enabled,
               updated_at = excluded.updated_at`,
            hostId,
            bot.botId,
            bot.enabled ? 1 : 0,
            now,
          );
          if (!bot.enabled) {
            this.fenceLeasedDispatches(
              "bot_id = ? AND claimed_by_host_id = ?",
              [bot.botId, hostId],
              now,
              "Host locally disabled bot.",
            );
          }
          continue;
        }

        // Owner updates shared bot definition.
        const pinnedHostId = bot.cloudMode === "pinned" ? hostId : null;
        this.storage.sql.exec(
          `UPDATE bots
           SET name = ?, enabled = ?, cloud_mode = ?, pinned_host_id = ?, updated_at = ?
           WHERE bot_id = ?`,
          bot.name,
          bot.enabled ? 1 : 0,
          bot.cloudMode,
          pinnedHostId,
          now,
          bot.botId,
        );

        // If owner switched 'any' -> 'pinned', revoke all other hosts' eligibility and fence their leases.
        if (existing.cloud_mode === "any" && bot.cloudMode === "pinned") {
          this.storage.sql.exec(
            "DELETE FROM host_bot_eligibility WHERE bot_id = ? AND host_id <> ?",
            bot.botId,
            hostId,
          );
          this.storage.sql.exec(
            "DELETE FROM host_trigger_eligibility WHERE bot_id = ? AND host_id <> ?",
            bot.botId,
            hostId,
          );
          this.fenceLeasedDispatches(
            "bot_id = ? AND claimed_by_host_id <> ?",
            [bot.botId, hostId],
            now,
            "Bot switched to pinned mode.",
          );
        }

        // If owner disabled the bot globally, clear schedule next_run_at and fence active leases.
        if (!bot.enabled) {
          this.storage.sql.exec(
            "UPDATE triggers SET next_run_at = NULL WHERE bot_id = ?",
            bot.botId,
          );
          this.invalidateDispatches(
            "bot_id = ? AND kind = 'event'",
            [bot.botId],
            now,
            "disabled",
            "Bot disabled.",
          );
          this.fenceLeasedDispatches("bot_id = ?", [bot.botId], now, "Bot disabled.");
        }

        acceptedBotIds.add(bot.botId);
        this.storage.sql.exec(
          `INSERT INTO host_bot_eligibility(host_id, bot_id, enabled, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(host_id, bot_id) DO UPDATE SET
             enabled = excluded.enabled,
             updated_at = excluded.updated_at`,
          hostId,
          bot.botId,
          bot.enabled ? 1 : 0,
          now,
        );
      }

      // Remove stale eligibility entries for this host only (never touches other hosts' bots).
      const prevHostBots = this.storage.sql
        .exec("SELECT bot_id FROM host_bot_eligibility WHERE host_id = ?", hostId)
        .toArray();
      for (const row of prevHostBots) {
        if (!reportedBotIds.has(row.bot_id)) {
          this.storage.sql.exec(
            "DELETE FROM host_bot_eligibility WHERE host_id = ? AND bot_id = ?",
            hostId,
            row.bot_id,
          );
          this.storage.sql.exec(
            "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND bot_id = ?",
            hostId,
            row.bot_id,
          );
          this.fenceLeasedDispatches(
            "bot_id = ? AND claimed_by_host_id = ?",
            [row.bot_id, hostId],
            now,
            "Bot removed from host inventory.",
          );
          const [botRow] = this.storage.sql
            .exec(
              "SELECT cloud_mode, pinned_host_id, owner_host_id FROM bots WHERE bot_id = ?",
              row.bot_id,
            )
            .toArray();
          if (
            !payload.partialInventory &&
            botRow?.cloud_mode === "pinned" &&
            botRow.pinned_host_id === hostId &&
            botRow.owner_host_id === hostId
          ) {
            this.deleteBotCascade(row.bot_id, now);
          }
        }
      }

      // 5. Reconcile triggers reported by this host.
      const reportedTaskIds = new Set();
      const triggerStatuses = [];
      const rejectedTaskIds = [];

      const rejectHostTrigger = (taskId) => {
        rejectedTaskIds.push(taskId);
        this.storage.sql.exec(
          "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND task_id = ?",
          hostId,
          taskId,
        );
        this.fenceLeasedDispatches(
          "task_id = ? AND claimed_by_host_id = ?",
          [taskId, hostId],
          now,
          "Host trigger inventory rejected.",
        );
      };

      for (const trigger of payload.triggers) {
        if (!acceptedBotIds.has(trigger.botId)) {
          rejectHostTrigger(trigger.taskId);
          continue;
        }
        reportedTaskIds.add(trigger.taskId);
        const tz = trigger.timeZone ?? hostTimeZone;
        const scheduleJson = JSON.stringify(trigger.schedule);
        const fingerprint = canonicalScheduleFingerprint(trigger.schedule, tz);
        if (!fingerprint) {
          rejectHostTrigger(trigger.taskId);
          continue;
        }

        const [existing] = this.storage.sql
          .exec(
            `SELECT task_id, bot_id, enabled, schedule_type, schedule_json, schedule_fingerprint,
                    time_zone, webhook_token_hash, webhook_secret, next_run_at, last_enqueued_slot,
                    generation, revision
             FROM triggers WHERE task_id = ?`,
            trigger.taskId,
          )
          .toArray();

        if (existing && existing.bot_id !== trigger.botId) {
          rejectHostTrigger(trigger.taskId);
          continue;
        }

        const [botRow] = this.storage.sql
          .exec(
            "SELECT enabled, cloud_mode, owner_host_id FROM bots WHERE bot_id = ?",
            trigger.botId,
          )
          .toArray();
        if (!botRow) {
          rejectHostTrigger(trigger.taskId);
          continue;
        }

        const botEnabled = botRow.enabled === 1;
        const isOwner = botRow.owner_host_id === hostId;

        if (!isOwner) {
          // Non-owner can NEVER create or modify a shared trigger; only register compatible local
          // eligibility when explicitly granted in the owner's env-backed allowedExecutors list.
          if (
            !existing ||
            botRow.cloud_mode !== "any" ||
            !this.isHostAllowedExecutor(hostsConfig, botRow.owner_host_id, hostId)
          ) {
            rejectHostTrigger(trigger.taskId);
            continue;
          }
          const existingFingerprint =
            existing.schedule_fingerprint ||
            (() => {
              try {
                return canonicalScheduleFingerprint(
                  JSON.parse(existing.schedule_json),
                  existing.time_zone,
                );
              } catch {
                return null;
              }
            })();

          // Reject incompatible schedule, signature, filters, dedupe, timeZone, or owner-only mutations.
          const scheduleCompatible =
            existingFingerprint !== null && existingFingerprint === fingerprint;
          const attemptedTokenRotation = trigger.webhookTokenRotated === true;
          const secretMismatch =
            trigger.webhookSecret !== undefined &&
            trigger.webhookSecret !== null &&
            (existing.webhook_secret === null ||
              !timingSafeStringEqual(trigger.webhookSecret, existing.webhook_secret));
          const attemptedSecretRemoval =
            trigger.webhookSecretChanged === true &&
            (trigger.webhookSecret === undefined ||
              trigger.webhookSecret === null ||
              existing.webhook_secret === null ||
              !timingSafeStringEqual(trigger.webhookSecret, existing.webhook_secret));

          if (
            !scheduleCompatible ||
            attemptedTokenRotation ||
            secretMismatch ||
            attemptedSecretRemoval
          ) {
            rejectHostTrigger(trigger.taskId);
            continue;
          }

          this.storage.sql.exec(
            `INSERT INTO host_trigger_eligibility(host_id, task_id, bot_id, enabled, schedule_fingerprint, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(host_id, task_id) DO UPDATE SET
               bot_id = excluded.bot_id,
               enabled = excluded.enabled,
               last_event_slot = CASE WHEN schedule_fingerprint = excluded.schedule_fingerprint THEN last_event_slot END,
             schedule_fingerprint = excluded.schedule_fingerprint,
               updated_at = excluded.updated_at`,
            hostId,
            trigger.taskId,
            trigger.botId,
            trigger.enabled ? 1 : 0,
            existingFingerprint,
            now,
          );
          if (!trigger.enabled) {
            this.fenceLeasedDispatches(
              "task_id = ? AND claimed_by_host_id = ?",
              [trigger.taskId, hostId],
              now,
              "Host locally disabled trigger.",
            );
          }
          triggerStatuses.push({
            taskId: trigger.taskId,
            nextRunAt:
              existing.next_run_at === null
                ? null
                : new Date(Number(existing.next_run_at)).toISOString(),
          });
          continue;
        }

        // Owner path: creating or editing a trigger.
        let tombstone = null;
        const taskIdHash = sha256Hex(trigger.taskId);
        if (!existing) {
          const [tomb] = this.storage.sql
            .exec(
              "SELECT owner_host_id, generation FROM trigger_ownership_tombstones WHERE task_id_hash = ?",
              taskIdHash,
            )
            .toArray();
          if (tomb) {
            if (tomb.owner_host_id !== hostId || trigger.recreate !== true) {
              rejectHostTrigger(trigger.taskId);
              continue;
            }
            tombstone = tomb;
          }

          // Multi-tenant live trigger quotas + permanent ownership growth bounds (refuse growth instead of eviction).
          const [ownerTrigCountRow] = this.storage.sql
            .exec(
              `SELECT COUNT(*) AS count
               FROM triggers t JOIN bots b ON b.bot_id = t.bot_id
               WHERE b.owner_host_id = ?`,
              hostId,
            )
            .toArray();
          const [totalTrigCountRow] = this.storage.sql
            .exec("SELECT COUNT(*) AS count FROM triggers")
            .toArray();
          const ownerTrigCount = Number(ownerTrigCountRow?.count ?? 0);
          const totalTrigCount = Number(totalTrigCountRow?.count ?? 0);
          if (
            ownerTrigCount >= this.limits.maxTriggersPerOwner ||
            totalTrigCount >= this.limits.maxTotalTriggers
          ) {
            rejectHostTrigger(trigger.taskId);
            continue;
          }
          if (!tombstone) {
            const [ownerTrigTombRow] = this.storage.sql
              .exec(
                "SELECT COUNT(*) AS count FROM trigger_ownership_tombstones WHERE owner_host_id = ?",
                hostId,
              )
              .toArray();
            const [totalTrigTombRow] = this.storage.sql
              .exec("SELECT COUNT(*) AS count FROM trigger_ownership_tombstones")
              .toArray();
            if (
              ownerTrigCount + Number(ownerTrigTombRow?.count ?? 0) >=
                this.limits.maxTriggerOwnershipPerOwner ||
              totalTrigCount + Number(totalTrigTombRow?.count ?? 0) >=
                this.limits.maxTriggerOwnershipGlobal
            ) {
              rejectHostTrigger(trigger.taskId);
              continue;
            }
          }
        }

        const existingFingerprint = existing
          ? existing.schedule_fingerprint ||
            (() => {
              try {
                return canonicalScheduleFingerprint(
                  JSON.parse(existing.schedule_json),
                  existing.time_zone,
                );
              } catch {
                return null;
              }
            })()
          : null;
        const sameSchedule = existing !== undefined && existingFingerprint === fingerprint;

        let nextRunAt = null;
        let tokenHash = null;
        let webhookSecret = null;
        let webhookSecretActuallyChanged = false;

        if (trigger.schedule.type === "webhook") {
          const incomingTokenHash = trigger.webhookToken ? sha256Hex(trigger.webhookToken) : null;
          if (!existing || existing.schedule_type !== "webhook") {
            tokenHash = incomingTokenHash;
            webhookSecret = trigger.webhookSecret ?? null;
            webhookSecretActuallyChanged = existing !== undefined;
          } else {
            const allowTokenUpdate =
              botRow.cloud_mode === "pinned" ||
              trigger.webhookTokenRotated === true ||
              existing.webhook_token_hash === null;
            tokenHash =
              allowTokenUpdate && incomingTokenHash !== null
                ? incomingTokenHash
                : existing.webhook_token_hash;
            if (trigger.webhookSecretChanged === true) {
              const nextSecret = trigger.webhookSecret ?? null;
              // Never allow removing a required HMAC signing secret while signature verification stays enabled.
              if (trigger.schedule.signature != null && (!nextSecret || nextSecret.length === 0)) {
                rejectHostTrigger(trigger.taskId);
                continue;
              }
              webhookSecret = nextSecret;
              webhookSecretActuallyChanged =
                (existing.webhook_secret ?? null) !== (webhookSecret ?? null);
            } else {
              webhookSecret = existing.webhook_secret;
            }
          }
          // Fail closed: signature-requiring webhook must have a non-empty secret.
          if (
            trigger.schedule.signature != null &&
            (typeof webhookSecret !== "string" || webhookSecret.length === 0)
          ) {
            rejectHostTrigger(trigger.taskId);
            continue;
          }
        } else if (trigger.enabled && botEnabled) {
          if (trigger.schedule.type === "once") {
            const targetSlot = Date.parse(trigger.schedule.runAt);
            const alreadyFiredSlot =
              sameSchedule &&
              existing.last_enqueued_slot !== null &&
              Number(existing.last_enqueued_slot) === targetSlot;
            if (alreadyFiredSlot) {
              nextRunAt = null;
            } else if (sameSchedule && existing.enabled === 1 && existing.next_run_at !== null) {
              nextRunAt = Number(existing.next_run_at);
            } else {
              nextRunAt = nextScheduledRunMs(trigger.schedule, tz, now);
            }
          } else {
            // Recurring (interval / fixed_time): recompute whenever next_run_at was lost (e.g. bot/trigger re-enable).
            if (sameSchedule && existing.enabled === 1 && existing.next_run_at !== null) {
              nextRunAt = Number(existing.next_run_at);
            } else {
              nextRunAt = nextScheduledRunMs(trigger.schedule, tz, now);
            }
          }
        }

        if (!existing) {
          const generation = tombstone ? Number(tombstone.generation) + 1 : 1;
          if (tombstone) {
            this.storage.sql.exec(
              "DELETE FROM trigger_ownership_tombstones WHERE task_id_hash = ?",
              taskIdHash,
            );
          }
          this.storage.sql.exec(
            `INSERT INTO triggers(
               task_id, bot_id, title, enabled, schedule_type, schedule_json, schedule_fingerprint,
               time_zone, webhook_token_hash, webhook_secret, next_run_at, last_enqueued_slot,
               generation, revision, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?)`,
            trigger.taskId,
            trigger.botId,
            trigger.title,
            trigger.enabled ? 1 : 0,
            trigger.schedule.type,
            scheduleJson,
            fingerprint,
            tz,
            tokenHash,
            webhookSecret,
            nextRunAt,
            generation,
            now,
          );
        } else {
          const webhookTokenActuallyChanged =
            existing.webhook_token_hash !== null && tokenHash !== existing.webhook_token_hash;
          const scheduleOrSecretChanged = !sameSchedule || webhookSecretActuallyChanged;
          const shouldInvalidateWork = scheduleOrSecretChanged || webhookTokenActuallyChanged;
          const nextRevision = shouldInvalidateWork
            ? Number(existing.revision ?? 1) + 1
            : Number(existing.revision ?? 1);
          const nextLastEnqueuedSlot = sameSchedule ? existing.last_enqueued_slot : null;

          this.storage.sql.exec(
            `UPDATE triggers
             SET title = ?, enabled = ?, schedule_type = ?, schedule_json = ?,
                 schedule_fingerprint = ?, time_zone = ?, webhook_token_hash = ?,
                 webhook_secret = ?, next_run_at = ?, last_enqueued_slot = ?,
                 revision = ?, updated_at = ?
             WHERE task_id = ?`,
            trigger.title,
            trigger.enabled ? 1 : 0,
            trigger.schedule.type,
            scheduleJson,
            fingerprint,
            tz,
            tokenHash,
            webhookSecret,
            nextRunAt,
            nextLastEnqueuedSlot,
            nextRevision,
            now,
            trigger.taskId,
          );

          if (shouldInvalidateWork) {
            // Invalidate obsolete pending and leased work on trigger definition changes OR webhook token rotation.
            this.invalidateDispatches(
              "task_id = ?",
              [trigger.taskId],
              now,
              "skipped",
              webhookTokenActuallyChanged && !scheduleOrSecretChanged
                ? "Webhook token rotated."
                : "Trigger configuration changed.",
            );
            if (existing.schedule_type === "webhook" || trigger.schedule.type === "webhook") {
              this.storage.sql.exec(
                "DELETE FROM webhook_replays WHERE task_id = ?",
                trigger.taskId,
              );
            }
            if (scheduleOrSecretChanged) {
              // Non-owner hosts must re-sync compatible inventory before claiming under the new definition.
              this.storage.sql.exec(
                "DELETE FROM host_trigger_eligibility WHERE task_id = ? AND host_id <> ?",
                trigger.taskId,
                hostId,
              );
            }
          } else if (!trigger.enabled) {
            this.invalidateDispatches(
              "task_id = ? AND kind = 'event'",
              [trigger.taskId],
              now,
              "disabled",
              "Trigger disabled.",
            );
            this.fenceLeasedDispatches("task_id = ?", [trigger.taskId], now, "Trigger disabled.");
          }
        }

        this.storage.sql.exec(
          `INSERT INTO host_trigger_eligibility(host_id, task_id, bot_id, enabled, schedule_fingerprint, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(host_id, task_id) DO UPDATE SET
             bot_id = excluded.bot_id,
             enabled = excluded.enabled,
             last_event_slot = CASE WHEN schedule_fingerprint = excluded.schedule_fingerprint THEN last_event_slot END,
             schedule_fingerprint = excluded.schedule_fingerprint,
             updated_at = excluded.updated_at`,
          hostId,
          trigger.taskId,
          trigger.botId,
          trigger.enabled ? 1 : 0,
          fingerprint,
          now,
        );

        triggerStatuses.push({
          taskId: trigger.taskId,
          nextRunAt: nextRunAt === null ? null : new Date(nextRunAt).toISOString(),
        });
      }

      // 6. Prune triggers removed on this host.
      const prevHostTriggers = this.storage.sql
        .exec("SELECT task_id, bot_id FROM host_trigger_eligibility WHERE host_id = ?", hostId)
        .toArray();
      for (const row of prevHostTriggers) {
        if (!reportedTaskIds.has(row.task_id)) {
          this.storage.sql.exec(
            "DELETE FROM host_trigger_eligibility WHERE host_id = ? AND task_id = ?",
            hostId,
            row.task_id,
          );
          this.fenceLeasedDispatches(
            "task_id = ? AND claimed_by_host_id = ?",
            [row.task_id, hostId],
            now,
            "Trigger removed from host inventory.",
          );
          const [botRow] = this.storage.sql
            .exec(
              "SELECT cloud_mode, pinned_host_id, owner_host_id FROM bots WHERE bot_id = ?",
              row.bot_id,
            )
            .toArray();
          if (
            !payload.partialInventory &&
            botRow?.cloud_mode === "pinned" &&
            botRow.pinned_host_id === hostId &&
            botRow.owner_host_id === hostId
          ) {
            this.deleteTriggerCascade(row.task_id, now);
          }
        }
      }

      const clock = this.advanceClockSync(now);

      return {
        clock,
        body: {
          ok: true,
          serverTimeMs: now,
          triggers: triggerStatuses,
          ...(rejectedBotIds.length > 0 ? { rejectedBotIds } : {}),
          ...(rejectedTaskIds.length > 0 ? { rejectedTaskIds } : {}),
        },
      };
    });

    await this.scheduleNextAlarm(now, { hasMoreDue: syncResult.clock.hasMoreDue });
    return jsonResponse(syncResult.body);
  }

  enqueueEvent(hostId, allowedOwnersJson, report, now) {
    const [row] = this.storage.sql
      .exec(
        `SELECT t.task_id, t.bot_id, t.generation, t.revision, t.schedule_json, t.last_enqueued_slot, ht.last_event_slot
       FROM triggers t JOIN bots b ON b.bot_id = t.bot_id
       JOIN host_bot_eligibility hb ON hb.bot_id = b.bot_id AND hb.host_id = ? AND hb.enabled = 1
       JOIN host_trigger_eligibility ht ON ht.task_id = t.task_id AND ht.bot_id = b.bot_id
         AND ht.host_id = hb.host_id AND ht.enabled = 1 AND ht.schedule_fingerprint = t.schedule_fingerprint
       WHERE t.task_id = ? AND t.bot_id = ? AND t.schedule_type = 'event' AND t.enabled = 1 AND b.enabled = 1
         AND b.owner_host_id IN (SELECT value FROM json_each(?))
         AND (b.cloud_mode = 'any' OR (b.cloud_mode = 'pinned' AND b.pinned_host_id = ?))`,
        hostId,
        report.taskId,
        report.botId,
        allowedOwnersJson,
        hostId,
      )
      .toArray();
    if (!row) return false;
    let schedule;
    try {
      schedule = JSON.parse(row.schedule_json);
    } catch {
      return false;
    }
    if (!validateSchedule(schedule)) return false;
    const event = normalizeEventReport(schedule, report, hostId);
    if (!event) return true;
    // A machine-local episode must run on its source. Independent machines have independent cooldowns.
    const target = event.targetHost ?? null;
    const lastSlot = target === null ? row.last_enqueued_slot : row.last_event_slot;
    if (lastSlot !== null && now < Number(lastSlot) + (schedule.cooldownSeconds ?? 1800) * 1000)
      return true;
    const slot = now + (schedule.delaySeconds ?? 0) * 1000;
    const key = sha256Hex(
      JSON.stringify(["event", row.task_id, row.generation, row.revision, event.key]),
    );
    const payload = JSON.stringify(event.details);
    const inserted = this.storage.sql
      .exec(
        `INSERT OR IGNORE INTO dispatches(dispatch_id, task_id, bot_id, kind, scheduled_for, created_at,
        expires_at, payload_json, payload_bytes, status, attempt_count, max_attempts, next_eligible_at,
        trigger_revision, slot_key, committed_host_id)
       SELECT ?, ?, ?, 'event', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM dispatches WHERE task_id = ? AND status IN ('pending','leased')
         AND (? IS NULL OR committed_host_id = ?))
       RETURNING dispatch_id`,
        "dsp_" + this.randomHex(16),
        row.task_id,
        row.bot_id,
        slot,
        now,
        slot + ONCE_RETENTION_MS,
        payload,
        NodeBuffer.Buffer.byteLength(payload),
        DEFAULT_MAX_ATTEMPTS,
        slot,
        row.revision,
        key,
        target,
        row.task_id,
        target,
        target,
      )
      .toArray();
    if (!inserted.length) {
      // Replays are complete. A distinct update blocked by outstanding work must stay on the reporter.
      return (
        this.storage.sql.exec("SELECT 1 FROM dispatches WHERE slot_key = ?", key).toArray().length >
        0
      );
    }
    if (target !== null) {
      this.storage.sql.exec(
        "UPDATE host_trigger_eligibility SET last_event_slot = ? WHERE task_id = ? AND host_id = ?",
        slot,
        row.task_id,
        target,
      );
    } else {
      this.storage.sql.exec(
        "UPDATE triggers SET last_enqueued_slot = ? WHERE task_id = ?",
        slot,
        row.task_id,
      );
    }
    return true;
  }

  async handlePoll(hostId, payload) {
    const hostsConfig = this.getHostsConfig();
    if (!hostsConfig || !hostsConfig.has(hostId)) return emptyResponse(401);
    if (!isPlainObject(payload) || !hasOnlyKeys(payload, POLL_TOP_KEYS)) return emptyResponse(400);
    const environmentId = payload.environmentId === undefined ? null : payload.environmentId;
    if (environmentId !== null && !isSafeId(environmentId)) return emptyResponse(400);
    const timeZone = payload.timeZone === undefined ? null : payload.timeZone;
    if (timeZone !== null && !isValidTimeZone(timeZone)) return emptyResponse(400);
    const eligibleBotIds = payload.eligibleBotIds ?? [];
    const eligibleTaskIds = payload.eligibleTaskIds ?? [];
    if (
      !Array.isArray(eligibleBotIds) ||
      !Array.isArray(eligibleTaskIds) ||
      eligibleBotIds.length > MAX_BOTS_PER_SYNC ||
      eligibleTaskIds.length > MAX_TRIGGERS_PER_SYNC ||
      !eligibleBotIds.every(isSafeId) ||
      !eligibleTaskIds.every(isSafeId)
    )
      return emptyResponse(400);

    const maxClaims =
      payload.maxClaims === undefined
        ? 5
        : Number.isSafeInteger(payload.maxClaims) && payload.maxClaims >= 1
          ? Math.min(payload.maxClaims, MAX_CLAIMS_PER_POLL)
          : null;
    if (maxClaims === null) return emptyResponse(400);

    const leaseMs =
      payload.leaseMs === undefined
        ? DEFAULT_LEASE_MS
        : Number.isSafeInteger(payload.leaseMs)
          ? Math.min(Math.max(payload.leaseMs, MIN_LEASE_MS), MAX_LEASE_MS)
          : null;
    if (leaseMs === null) return emptyResponse(400);

    const now = this.now();
    const uniqueBotIds = [...new Set(eligibleBotIds)];
    const uniqueTaskIds = [...new Set(eligibleTaskIds)];
    if (payload.underPressure !== undefined && typeof payload.underPressure !== "boolean")
      return emptyResponse(400);
    const reports = payload.eventReports ?? [];
    if (
      !Array.isArray(reports) ||
      reports.length > 32 ||
      !reports.every(
        (r) =>
          isPlainObject(r) &&
          uniqueTaskIds.includes(r.taskId) &&
          uniqueBotIds.includes(r.botId) &&
          isPlainObject(r.event),
      )
    ) {
      return emptyResponse(400);
    }
    const allowedOwnerIds = this.getAllowedOwnerHostIds(hostsConfig, hostId);
    const allowedOwnersJson = JSON.stringify(allowedOwnerIds);

    const pollResult = this.runAtomic(() => {
      this.touchHost(hostId, environmentId, timeZone, now);
      const clock = this.advanceClockSync(now);

      // A removed peer cannot poll again. Reconcile every outstanding lease before a
      // healthy host claims work, even when the old lease outlasts the delivery window.
      const grants = Object.fromEntries(
        [...hostsConfig].map(([owner, record]) => [
          owner,
          [...record.allowedExecutors].filter((executor) => hostsConfig.has(executor)),
        ]),
      );
      this.fenceLeasedDispatches(
        `NOT EXISTS (
           SELECT 1 FROM bots b
           JOIN json_each(?) owners ON owners.key = b.owner_host_id
           JOIN json_each(owners.value) executor ON executor.value = dispatches.claimed_by_host_id
           WHERE b.bot_id = dispatches.bot_id
         )`,
        [JSON.stringify(grants)],
        now,
        "Host executor grant revoked.",
      );

      // A committed job can only replay against its original host's receipt. Losing that
      // host's authority must not leave an unclaimable job blocking the next occurrence.
      this.invalidateDispatches(
        `committed_host_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM bots b
           JOIN host_bot_eligibility hb ON hb.bot_id = b.bot_id AND hb.host_id = dispatches.committed_host_id AND hb.enabled = 1
           JOIN host_trigger_eligibility ht ON ht.host_id = hb.host_id AND ht.task_id = dispatches.task_id AND ht.enabled = 1
           JOIN json_each(?) owners ON owners.key = b.owner_host_id
           JOIN json_each(owners.value) executor ON executor.value = hb.host_id
           WHERE b.bot_id = dispatches.bot_id AND (b.cloud_mode = 'any' OR b.pinned_host_id = hb.host_id)
         )`,
        [JSON.stringify(grants)],
        now,
        "failed",
        "Committed executor no longer eligible.",
      );

      const items = [];
      if (uniqueBotIds.length === 0 || uniqueTaskIds.length === 0 || allowedOwnerIds.length === 0) {
        return { clock, items };
      }

      const deferredReports = [];
      for (const [index, report] of reports.entries()) {
        if (!this.enqueueEvent(hostId, allowedOwnersJson, report, now)) deferredReports.push(index);
      }
      const receipt = deferredReports.length ? { deferredReports } : {};

      // Bound eligible IDs and env-backed owner grants in SQL using json_each (single bind
      // parameter each, staying well below Durable Object SQLite's 100-parameter limit) and
      // NEVER load payload_json in the candidate scan.
      const candidates = this.storage.sql
        .exec(
          `SELECT d.dispatch_id, d.task_id, d.bot_id, d.kind, d.scheduled_for, d.attempt_count,
                  d.payload_bytes
           FROM dispatches d
           JOIN bots b ON b.bot_id = d.bot_id
           JOIN triggers t
             ON t.task_id = d.task_id
            AND t.bot_id = d.bot_id
            AND t.revision = d.trigger_revision
           JOIN host_bot_eligibility hbe
             ON hbe.host_id = ?
            AND hbe.bot_id = d.bot_id
            AND hbe.enabled = 1
           JOIN host_trigger_eligibility hte
             ON hte.host_id = ?
            AND hte.task_id = d.task_id
            AND hte.bot_id = d.bot_id
            AND hte.enabled = 1
            AND hte.schedule_fingerprint = t.schedule_fingerprint
           WHERE d.status = 'pending'
             AND (d.kind <> 'event' OR ? = 1)
             AND (d.committed_host_id IS NULL OR d.committed_host_id = ?)
             AND (b.cloud_mode = 'pinned' OR d.committed_host_id IS NOT NULL OR d.expires_at <= ?
                  OR ((? = 0 OR MAX(d.scheduled_for, d.next_eligible_at) <= ?) AND
                      (d.declined_host_id IS NOT ? OR d.next_eligible_at <= ?)))
             AND d.next_eligible_at <= ?
             AND (d.expires_at IS NULL OR d.expires_at > ?)
             AND b.enabled = 1
             AND t.enabled = 1
             AND b.owner_host_id IN (SELECT value FROM json_each(?))
             AND (b.cloud_mode = 'any' OR (b.cloud_mode = 'pinned' AND b.pinned_host_id = ?))
             AND d.bot_id IN (SELECT value FROM json_each(?))
             AND d.task_id IN (SELECT value FROM json_each(?))
           ORDER BY d.scheduled_for ASC, d.created_at ASC, d.dispatch_id ASC
           LIMIT ?`,
          hostId,
          hostId,
          payload.eventReports === undefined ? 0 : 1,
          hostId,
          now + PEER_GRACE_MS,
          payload.underPressure ? 1 : 0,
          now - PEER_GRACE_MS,
          hostId,
          now - PEER_GRACE_MS,
          now,
          now,
          allowedOwnersJson,
          hostId,
          JSON.stringify(uniqueBotIds),
          JSON.stringify(uniqueTaskIds),
          maxClaims,
        )
        .toArray();

      // Enforce actual UTF-8 response byte budget (including multi-byte Unicode IDs and JSON escaping)
      // BEFORE leasing each dispatch so overflowing items remain pending and untouched.
      let responseBytes = NodeBuffer.Buffer.byteLength(
        JSON.stringify({ serverTimeMs: now, dispatches: [], ...receipt }),
        "utf8",
      );

      for (const row of candidates) {
        if (items.length >= maxClaims) break;
        const sepBytes = items.length > 0 ? 1 : 0;
        if (
          items.length > 0 &&
          responseBytes + sepBytes + Number(row.payload_bytes) > this.limits.maxPollResponseBytes
        ) {
          break;
        }

        let webhookPayload = null;
        if (row.kind === "webhook" || row.kind === "event") {
          const [payloadRow] = this.storage.sql
            .exec(
              "SELECT payload_json FROM dispatches WHERE dispatch_id = ? AND status = 'pending'",
              row.dispatch_id,
            )
            .toArray();
          if (!payloadRow) continue;
          webhookPayload = payloadRow.payload_json ? JSON.parse(payloadRow.payload_json) : null;
        }

        const leaseToken = this.randomHex(24);
        const leaseExpiresAt = now + leaseMs;
        const attempt = Number(row.attempt_count) + 1;
        const item = {
          dispatchId: row.dispatch_id,
          taskId: row.task_id,
          botId: row.bot_id,
          kind: row.kind,
          scheduledFor: new Date(Number(row.scheduled_for)).toISOString(),
          attempt,
          leaseToken,
          leaseExpiresAt: new Date(leaseExpiresAt).toISOString(),
        };
        if (webhookPayload !== null) {
          if (row.kind === "event") item.event = webhookPayload;
          else item.webhook = webhookPayload;
        }
        const itemBytes = NodeBuffer.Buffer.byteLength(JSON.stringify(item), "utf8");
        if (
          items.length > 0 &&
          responseBytes + sepBytes + itemBytes > this.limits.maxPollResponseBytes
        ) {
          break;
        }

        const [claimedRow] = this.storage.sql
          .exec(
            `UPDATE dispatches
             SET status = 'leased',
                 declined_host_id = NULL,
                 attempt_count = ?,
                 claimed_by_host_id = ?,
                 lease_token = ?,
                 lease_expires_at = ?
             WHERE dispatch_id = ?
               AND status = 'pending'
               AND next_eligible_at <= ?
               AND (expires_at IS NULL OR expires_at > ?)
             RETURNING dispatch_id`,
            attempt,
            hostId,
            leaseToken,
            leaseExpiresAt,
            row.dispatch_id,
            now,
            now,
          )
          .toArray();
        if (!claimedRow) continue;

        items.push(item);
        responseBytes += sepBytes + itemBytes;
      }
      return { clock, items, receipt };
    });

    await this.scheduleNextAlarm(now, { hasMoreDue: pollResult.clock.hasMoreDue });
    return jsonResponse({ serverTimeMs: now, dispatches: pollResult.items, ...pollResult.receipt });
  }

  loadLeaseContext(hostId, dispatchId) {
    const [row] = this.storage.sql
      .exec(
        `SELECT d.dispatch_id, d.task_id, d.bot_id, d.status, d.attempt_count, d.max_attempts,
                d.claimed_by_host_id, d.lease_token, d.lease_expires_at, d.acked_lease_token_hash,
                d.trigger_revision, d.expires_at,
                b.enabled AS bot_enabled, b.cloud_mode, b.pinned_host_id, b.owner_host_id,
                t.enabled AS trigger_enabled, t.bot_id AS trigger_bot_id,
                t.revision AS current_trigger_revision, t.schedule_fingerprint AS trigger_fingerprint,
                hbe.enabled AS host_bot_enabled,
                hte.enabled AS host_trigger_enabled,
                hte.schedule_fingerprint AS host_trigger_fingerprint
         FROM dispatches d
         LEFT JOIN bots b ON b.bot_id = d.bot_id
         LEFT JOIN triggers t ON t.task_id = d.task_id
         LEFT JOIN host_bot_eligibility hbe ON hbe.host_id = ? AND hbe.bot_id = d.bot_id
         LEFT JOIN host_trigger_eligibility hte
           ON hte.host_id = ? AND hte.task_id = d.task_id AND hte.bot_id = d.bot_id
         WHERE d.dispatch_id = ?`,
        hostId,
        hostId,
        dispatchId,
      )
      .toArray();
    return row ?? null;
  }

  hasLiveLeaseAuthority(row, hostId, hostsConfig) {
    return (
      row.bot_enabled === 1 &&
      row.trigger_enabled === 1 &&
      row.trigger_bot_id === row.bot_id &&
      Number(row.trigger_revision) === Number(row.current_trigger_revision) &&
      this.isHostAllowedExecutor(hostsConfig, row.owner_host_id, hostId) &&
      (row.cloud_mode === "any" ||
        (row.cloud_mode === "pinned" && row.pinned_host_id === hostId)) &&
      row.host_bot_enabled === 1 &&
      row.host_trigger_enabled === 1 &&
      row.host_trigger_fingerprint === row.trigger_fingerprint
    );
  }

  fenceSingleLease(row, now, reason) {
    const definitionObsolete =
      row.trigger_bot_id !== row.bot_id ||
      row.bot_enabled === null ||
      row.trigger_enabled === null ||
      Number(row.trigger_revision) !== Number(row.current_trigger_revision);
    if (definitionObsolete) {
      this.invalidateDispatches("dispatch_id = ?", [row.dispatch_id], now, "skipped", reason);
      return;
    }
    this.fenceLeasedDispatches("dispatch_id = ?", [row.dispatch_id], now, reason);
  }

  async handleAck(hostId, payload) {
    const hostsConfig = this.getHostsConfig();
    if (!hostsConfig || !hostsConfig.has(hostId)) return emptyResponse(401);
    if (!isPlainObject(payload) || !hasOnlyKeys(payload, ACK_TOP_KEYS)) return emptyResponse(400);
    if (
      !isSafeId(payload.dispatchId) ||
      typeof payload.leaseToken !== "string" ||
      payload.leaseToken.length < 16 ||
      payload.leaseToken.length > 256 ||
      !ACK_OUTCOMES.has(payload.outcome) ||
      (payload.error !== undefined && payload.error !== null && !isBoundedText(payload.error, 256))
    )
      return emptyResponse(400);

    const now = this.now();
    const result = this.runAtomic(() => {
      const row = this.loadLeaseContext(hostId, payload.dispatchId);
      if (!row) return { status: 404, body: { error: "not_found" } };

      // Authenticate legitimate idempotent retries of an already-completed ACK BEFORE checking
      // current pin or peer grant state (e.g. after owner switched any -> pinned).
      if (row.status === "acked") {
        const sameHost = row.claimed_by_host_id === hostId;
        const sameLease =
          typeof row.acked_lease_token_hash === "string" &&
          timingSafeStringEqual(sha256Hex(payload.leaseToken), row.acked_lease_token_hash);
        if (sameHost && sameLease) {
          return { status: 200, body: { ok: true, status: "acked" } };
        }
      }

      const allowedExecutor =
        row.owner_host_id !== null &&
        this.isHostAllowedExecutor(hostsConfig, row.owner_host_id, hostId);
      const pinnedElsewhere = row.cloud_mode === "pinned" && row.pinned_host_id !== hostId;

      const tokenMatches =
        row.status === "leased" &&
        row.claimed_by_host_id === hostId &&
        typeof row.lease_token === "string" &&
        timingSafeStringEqual(row.lease_token, payload.leaseToken);

      if (!tokenMatches && (pinnedElsewhere || !allowedExecutor)) {
        return { status: 404, body: { error: "not_found" } };
      }
      if (row.status === "acked" || !tokenMatches) {
        return { status: 409, body: { error: "lease_lost" } };
      }

      const deadlineOk = row.lease_expires_at !== null && Number(row.lease_expires_at) > now;
      const authorityOk = this.hasLiveLeaseAuthority(row, hostId, hostsConfig);
      if (!deadlineOk || !authorityOk) {
        this.fenceSingleLease(
          row,
          now,
          !deadlineOk ? "Lease expired before ack." : "Lease authority revoked before ack.",
        );
        return { status: 409, body: { error: "lease_lost" }, schedule: true };
      }

      const updated = this.storage.sql
        .exec(
          `UPDATE dispatches
           SET status = 'acked',
               acked_at = ?,
               ack_outcome = ?,
               ack_error = ?,
               acked_lease_token_hash = ?,
               lease_token = NULL,
               lease_expires_at = NULL,
               payload_json = NULL,
               payload_bytes = 0
           WHERE dispatch_id = ?
             AND status = 'leased'
             AND claimed_by_host_id = ?
             AND lease_token = ?
             AND lease_expires_at > ?
           RETURNING dispatch_id`,
          now,
          payload.outcome,
          payload.error ?? null,
          sha256Hex(payload.leaseToken),
          payload.dispatchId,
          hostId,
          row.lease_token,
          now,
        )
        .toArray();
      if (updated.length === 0) return { status: 409, body: { error: "lease_lost" } };
      return { status: 200, body: { ok: true, status: "acked" }, schedule: true };
    });

    if (result.schedule) await this.scheduleNextAlarm(now);
    return jsonResponse(result.body, result.status);
  }

  async handleNack(hostId, payload) {
    const hostsConfig = this.getHostsConfig();
    if (!hostsConfig || !hostsConfig.has(hostId)) return emptyResponse(401);
    if (!isPlainObject(payload) || !hasOnlyKeys(payload, NACK_TOP_KEYS)) return emptyResponse(400);
    if (
      !isSafeId(payload.dispatchId) ||
      typeof payload.leaseToken !== "string" ||
      payload.leaseToken.length < 16 ||
      payload.leaseToken.length > 256 ||
      typeof payload.retryable !== "boolean" ||
      (payload.retryAfterMs !== undefined &&
        (!Number.isSafeInteger(payload.retryAfterMs) || payload.retryAfterMs < 0)) ||
      (payload.error !== undefined && payload.error !== null && !isBoundedText(payload.error, 256))
    )
      return emptyResponse(400);

    const now = this.now();
    const result = this.runAtomic(() => {
      const row = this.loadLeaseContext(hostId, payload.dispatchId);
      if (!row) return { status: 404, body: { error: "not_found" } };

      const allowedExecutor =
        row.owner_host_id !== null &&
        this.isHostAllowedExecutor(hostsConfig, row.owner_host_id, hostId);
      const pinnedElsewhere = row.cloud_mode === "pinned" && row.pinned_host_id !== hostId;

      const tokenMatches =
        row.status === "leased" &&
        row.claimed_by_host_id === hostId &&
        typeof row.lease_token === "string" &&
        timingSafeStringEqual(row.lease_token, payload.leaseToken);
      if (!tokenMatches && (pinnedElsewhere || !allowedExecutor)) {
        return { status: 404, body: { error: "not_found" } };
      }
      if (!tokenMatches) return { status: 409, body: { error: "lease_lost" } };

      const deadlineOk = row.lease_expires_at !== null && Number(row.lease_expires_at) > now;
      const authorityOk = this.hasLiveLeaseAuthority(row, hostId, hostsConfig);
      if (!deadlineOk || !authorityOk) {
        this.fenceSingleLease(
          row,
          now,
          !deadlineOk ? "Lease expired before nack." : "Lease authority revoked before nack.",
        );
        return { status: 409, body: { error: "lease_lost" }, schedule: true };
      }

      const delay = Math.min(Math.max(payload.retryAfterMs ?? 5000, 1000), 300_000);
      const nextEligibleAt = now + delay;
      const canRetry =
        payload.retryable &&
        Number(row.attempt_count) < Number(row.max_attempts) &&
        (row.expires_at === null || nextEligibleAt < Number(row.expires_at));

      if (canRetry) {
        const updated = this.storage.sql
          .exec(
            `UPDATE dispatches
             SET status = 'pending',
                 declined_host_id = claimed_by_host_id,
                 claimed_by_host_id = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 ack_error = ?,
                 next_eligible_at = ?
             WHERE dispatch_id = ?
               AND status = 'leased'
               AND claimed_by_host_id = ?
               AND lease_token = ?
               AND lease_expires_at > ?
             RETURNING dispatch_id`,
            payload.error ?? null,
            nextEligibleAt,
            payload.dispatchId,
            hostId,
            row.lease_token,
            now,
          )
          .toArray();
        if (updated.length === 0) return { status: 409, body: { error: "lease_lost" } };
        return { status: 200, body: { ok: true, status: "pending" }, schedule: true };
      }

      const expiredOutcome =
        payload.retryable && row.expires_at !== null && nextEligibleAt >= Number(row.expires_at)
          ? "expired"
          : "failed";
      const updated = this.storage.sql
        .exec(
          `UPDATE dispatches
           SET status = 'dead',
               acked_at = ?,
               ack_outcome = ?,
               ack_error = ?,
               claimed_by_host_id = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               payload_json = NULL,
               payload_bytes = 0
           WHERE dispatch_id = ?
             AND status = 'leased'
             AND claimed_by_host_id = ?
             AND lease_token = ?
             AND lease_expires_at > ?
           RETURNING dispatch_id`,
          now,
          expiredOutcome,
          payload.error ?? "Non-retryable host failure.",
          payload.dispatchId,
          hostId,
          row.lease_token,
          now,
        )
        .toArray();
      if (updated.length === 0) return { status: 409, body: { error: "lease_lost" } };
      return { status: 200, body: { ok: true, status: "dead" }, schedule: true };
    });

    if (result.schedule) await this.scheduleNextAlarm(now);
    return jsonResponse(result.body, result.status);
  }

  async handleRenew(hostId, payload) {
    const hostsConfig = this.getHostsConfig();
    if (!hostsConfig || !hostsConfig.has(hostId)) return emptyResponse(401);
    if (!isPlainObject(payload) || !hasOnlyKeys(payload, RENEW_TOP_KEYS)) return emptyResponse(400);
    if (
      !isSafeId(payload.dispatchId) ||
      typeof payload.leaseToken !== "string" ||
      payload.leaseToken.length < 16 ||
      payload.leaseToken.length > 256 ||
      (payload.commit !== undefined && typeof payload.commit !== "boolean") ||
      (payload.leaseMs !== undefined && !Number.isSafeInteger(payload.leaseMs))
    )
      return emptyResponse(400);

    const now = this.now();
    const result = this.runAtomic(() => {
      const row = this.loadLeaseContext(hostId, payload.dispatchId);
      if (!row) return { status: 404, body: { error: "not_found" } };

      const allowedExecutor =
        row.owner_host_id !== null &&
        this.isHostAllowedExecutor(hostsConfig, row.owner_host_id, hostId);
      const pinnedElsewhere = row.cloud_mode === "pinned" && row.pinned_host_id !== hostId;

      const tokenMatches =
        row.status === "leased" &&
        row.claimed_by_host_id === hostId &&
        typeof row.lease_token === "string" &&
        timingSafeStringEqual(row.lease_token, payload.leaseToken);
      if (!tokenMatches && (pinnedElsewhere || !allowedExecutor)) {
        return { status: 404, body: { error: "not_found" } };
      }
      if (!tokenMatches) return { status: 409, body: { error: "lease_lost" } };

      const deadlineOk = row.lease_expires_at !== null && Number(row.lease_expires_at) > now;
      const authorityOk = this.hasLiveLeaseAuthority(row, hostId, hostsConfig);
      if (!deadlineOk || !authorityOk) {
        this.fenceSingleLease(
          row,
          now,
          !deadlineOk ? "Lease expired before renew." : "Lease authority revoked before renew.",
        );
        return { status: 409, body: { error: "lease_lost" }, schedule: true };
      }

      const leaseMs = Math.min(
        Math.max(payload.leaseMs ?? DEFAULT_LEASE_MS, MIN_LEASE_MS),
        MAX_LEASE_MS,
      );
      const leaseExpiresAt = now + leaseMs;
      const updated = this.storage.sql
        .exec(
          `UPDATE dispatches
           SET lease_expires_at = ?,
               committed_host_id = CASE WHEN ? = 1 THEN claimed_by_host_id ELSE committed_host_id END
           WHERE dispatch_id = ?
             AND status = 'leased'
             AND claimed_by_host_id = ?
             AND lease_token = ?
             AND lease_expires_at > ?
           RETURNING lease_expires_at`,
          leaseExpiresAt,
          payload.commit ? 1 : 0,
          payload.dispatchId,
          hostId,
          row.lease_token,
          now,
        )
        .toArray();
      if (updated.length === 0) return { status: 409, body: { error: "lease_lost" } };
      return {
        status: 200,
        body: { ok: true, leaseExpiresAt: new Date(leaseExpiresAt).toISOString() },
        schedule: true,
      };
    });

    if (result.schedule) await this.scheduleNextAlarm(now);
    return jsonResponse(result.body, result.status);
  }

  async handleStatus(hostId) {
    const hostsConfig = this.getHostsConfig();
    if (!hostsConfig || !hostsConfig.has(hostId)) return emptyResponse(401);
    const now = this.now();
    await this.advanceClock(now);
    const allowedOwnersJson = JSON.stringify(this.getAllowedOwnerHostIds(hostsConfig, hostId));
    const [host] = this.storage.sql
      .exec(
        "SELECT host_id, environment_id, time_zone, last_seen_at FROM hosts WHERE host_id = ?",
        hostId,
      )
      .toArray();
    // Scope visibility strictly to bots owned by this host or granted via env allowedExecutors + registered.
    const bots = this.storage.sql
      .exec(
        `SELECT b.bot_id, b.name, b.enabled, b.cloud_mode, b.pinned_host_id, b.updated_at
         FROM bots b
         WHERE b.owner_host_id = ?
            OR (b.cloud_mode = 'any'
                AND b.owner_host_id IN (SELECT value FROM json_each(?))
                AND EXISTS (
                  SELECT 1 FROM host_bot_eligibility hbe
                  WHERE hbe.bot_id = b.bot_id AND hbe.host_id = ?
                ))
         ORDER BY b.bot_id ASC`,
        hostId,
        allowedOwnersJson,
        hostId,
      )
      .toArray()
      .map((row) => ({
        botId: row.bot_id,
        name: row.name,
        enabled: row.enabled === 1,
        cloudMode: row.cloud_mode,
        pinnedToThisHost: row.pinned_host_id === hostId,
      }));
    const [counts] = this.storage.sql
      .exec(
        `SELECT
           SUM(CASE WHEN d.status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN d.status = 'leased' THEN 1 ELSE 0 END) AS leased,
           SUM(CASE WHEN d.status = 'acked' THEN 1 ELSE 0 END) AS acked,
           SUM(CASE WHEN d.status = 'dead' THEN 1 ELSE 0 END) AS dead
         FROM dispatches d
         JOIN bots b ON b.bot_id = d.bot_id
         WHERE b.owner_host_id = ?
            OR (b.cloud_mode = 'any'
                AND b.owner_host_id IN (SELECT value FROM json_each(?))
                AND EXISTS (
                  SELECT 1 FROM host_bot_eligibility hbe
                  WHERE hbe.bot_id = b.bot_id AND hbe.host_id = ?
                ))`,
        hostId,
        allowedOwnersJson,
        hostId,
      )
      .toArray();
    return jsonResponse({
      ok: true,
      serverTimeMs: now,
      host: host
        ? {
            hostId: host.host_id,
            environmentId: host.environment_id,
            timeZone: host.time_zone,
            lastSeenAt: new Date(Number(host.last_seen_at)).toISOString(),
          }
        : null,
      bots,
      queue: {
        pending: Number(counts?.pending ?? 0),
        leased: Number(counts?.leased ?? 0),
        acked: Number(counts?.acked ?? 0),
        dead: Number(counts?.dead ?? 0),
      },
    });
  }

  takeWebhookRateSlot(taskId, now) {
    const window = (this.webhookRateWindows.get(taskId) ?? []).filter((ts) => now - ts < 60_000);
    if (window.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
      this.webhookRateWindows.set(taskId, window);
      return false;
    }
    window.push(now);
    this.webhookRateWindows.set(taskId, window);
    return true;
  }

  async handleWebhook(input) {
    const now = this.now();

    // Authenticate hook & URL token FIRST (single indexed lookup) BEFORE any clock or queue work
    // so unknown/unauthenticated hooks cannot trigger scheduled-trigger SQL amplification.
    const [row] = this.storage.sql
      .exec(
        `SELECT t.task_id, t.bot_id, t.enabled AS trigger_enabled, t.schedule_type, t.schedule_json,
                t.webhook_token_hash, t.webhook_secret, t.revision,
                b.enabled AS bot_enabled, b.owner_host_id
         FROM triggers t
         JOIN bots b ON b.bot_id = t.bot_id
         WHERE t.task_id = ?`,
        input.taskId,
      )
      .toArray();

    // Unknown taskId and wrong token return identical 404 to prevent hook enumeration.
    if (
      !row ||
      row.schedule_type !== "webhook" ||
      !row.webhook_token_hash ||
      !timingSafeStringEqual(sha256Hex(input.token), row.webhook_token_hash)
    ) {
      return jsonResponse({ error: "hook_not_found" }, 404, {
        [WEBHOOK_OUTCOME_HEADER]: "not_found",
      });
    }

    if (!this.takeWebhookRateSlot(row.task_id, now)) {
      return jsonResponse({ error: "rate_limited" }, 429, {
        "retry-after": "60",
        [WEBHOOK_OUTCOME_HEADER]: "rate_limited",
      });
    }

    if (row.trigger_enabled !== 1 || row.bot_enabled !== 1) {
      return jsonResponse({ error: "hook_disabled" }, 409, {
        [WEBHOOK_OUTCOME_HEADER]: "disabled",
      });
    }

    let schedule;
    try {
      schedule = JSON.parse(row.schedule_json);
    } catch {
      return jsonResponse({ error: "internal_error" }, 500, { [WEBHOOK_OUTCOME_HEADER]: "error" });
    }

    const bodyBytes = NodeBuffer.Buffer.from(input.bodyBase64 ?? "", "base64");
    const incomingHeaders = isPlainObject(input.headers) ? input.headers : {};

    // The public entry never accepts a hook that only its URL token protects.
    if (input.requireSignature === true && !schedule.signature) {
      return jsonResponse({ error: "hook_not_found" }, 404, {
        [WEBHOOK_OUTCOME_HEADER]: "not_found",
      });
    }

    if (schedule.signature) {
      const verified = verifyHmacSignature({
        signature: schedule.signature,
        secret: row.webhook_secret,
        headers: incomingHeaders,
        body: bodyBytes,
      });
      if (!verified) {
        return jsonResponse({ error: "invalid_signature" }, 401, {
          [WEBHOOK_OUTCOME_HEADER]: "rejected_signature",
        });
      }
    }

    const retainedHeaders = retainAllowedHeaders(incomingHeaders, schedule);
    const retainedQuery = retainAllowedQuery(input.query ?? "", schedule);

    const requestView = {
      method: input.method,
      path: input.path,
      query: retainedQuery,
      headers: retainedHeaders,
      bodyText: new TextDecoder().decode(bodyBytes),
    };

    if (Array.isArray(schedule.filters) && schedule.filters.length > 0) {
      const failed = findFailedWebhookFilter(schedule.filters, requestView);
      if (failed) {
        return jsonResponse({ outcome: "filtered" }, 202, {
          [WEBHOOK_OUTCOME_HEADER]: "filtered",
        });
      }
    }

    const replayHash = schedule.dedupe?.replayKey
      ? resolveReplayKey(schedule.dedupe.replayKey, requestView)
      : null;

    const deliveryId = `cloud-hook:${this.randomHex(16)}`;
    const dispatchId = `dsp_${this.randomHex(16)}`;
    const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? 24 * 60;
    const expiresAt = now + maxAgeMinutes * 60_000;
    const receivedAt = new Date(now).toISOString();
    const payloadJson = JSON.stringify({
      deliveryId,
      method: input.method,
      path: input.path,
      query: retainedQuery,
      headers: retainedHeaders,
      bodyBase64: input.bodyBase64 ?? "",
      receivedAt,
      signatureVerified: Boolean(schedule.signature),
    });
    const payloadBytes = NodeBuffer.Buffer.byteLength(payloadJson, "utf8");

    // Atomically expire stale dispatches (O(1) statements, no scheduled-trigger loop), check
    // replay duplicate, verify per-task / per-owner / global capacity, and ONLY THEN reserve
    // replay key + enqueue dispatch in the same transaction.
    const outcome = this.runAtomic(() => {
      this.expireAndReclaimDispatchesSync(now);

      if (replayHash) {
        const existingReplay = this.storage.sql
          .exec(
            "SELECT 1 FROM webhook_replays WHERE task_id = ? AND replay_hash = ? AND expires_at > ?",
            row.task_id,
            replayHash,
            now,
          )
          .toArray();
        if (existingReplay.length > 0) return { kind: "duplicate" };
      }

      const [taskUsage] = this.storage.sql
        .exec(
          `SELECT COUNT(*) AS count, COALESCE(SUM(payload_bytes), 0) AS bytes
           FROM dispatches
           WHERE task_id = ? AND status IN ('pending', 'leased')`,
          row.task_id,
        )
        .toArray();
      if (
        Number(taskUsage?.count ?? 0) >= this.limits.webhookMaxBufferedPerTask ||
        Number(taskUsage?.bytes ?? 0) + payloadBytes > this.limits.webhookMaxBufferedBytesPerTask
      ) {
        return { kind: "queue_full" };
      }

      const [ownerUsage] = this.storage.sql
        .exec(
          `SELECT COUNT(*) AS count, COALESCE(SUM(d.payload_bytes), 0) AS bytes
           FROM dispatches d
           JOIN bots b ON b.bot_id = d.bot_id
           WHERE b.owner_host_id = ? AND d.kind = 'webhook' AND d.status IN ('pending', 'leased')`,
          row.owner_host_id,
        )
        .toArray();
      if (
        Number(ownerUsage?.count ?? 0) >= this.limits.maxPendingWebhooksPerOwner ||
        Number(ownerUsage?.bytes ?? 0) + payloadBytes > this.limits.maxPendingWebhookBytesPerOwner
      ) {
        return { kind: "queue_full" };
      }

      const [globalUsage] = this.storage.sql
        .exec(
          `SELECT COUNT(*) AS count, COALESCE(SUM(payload_bytes), 0) AS bytes
           FROM dispatches
           WHERE kind = 'webhook' AND status IN ('pending', 'leased')`,
        )
        .toArray();
      if (
        Number(globalUsage?.count ?? 0) >= this.limits.maxPendingWebhooksGlobal ||
        Number(globalUsage?.bytes ?? 0) + payloadBytes > this.limits.maxPendingWebhookBytesGlobal
      ) {
        return { kind: "queue_full" };
      }

      if (replayHash) {
        this.storage.sql.exec(
          "DELETE FROM webhook_replays WHERE task_id = ? AND expires_at <= ?",
          row.task_id,
          now,
        );
        const [taskReplays] = this.storage.sql
          .exec("SELECT COUNT(*) AS count FROM webhook_replays WHERE task_id = ?", row.task_id)
          .toArray();
        const taskReplayExcess =
          Number(taskReplays?.count ?? 0) - (this.limits.maxReplaysPerTask - 1);
        if (taskReplayExcess > 0) {
          this.storage.sql.exec(
            `DELETE FROM webhook_replays
             WHERE rowid IN (
               SELECT rowid FROM webhook_replays
               WHERE task_id = ?
               ORDER BY expires_at ASC
               LIMIT ?
             )`,
            row.task_id,
            taskReplayExcess,
          );
        }
        this.storage.sql.exec(
          `INSERT INTO webhook_replays(task_id, replay_hash, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(task_id, replay_hash) DO UPDATE SET expires_at = excluded.expires_at`,
          row.task_id,
          replayHash,
          now + REPLAY_RETENTION_MS,
        );
      }

      this.storage.sql.exec(
        `INSERT INTO dispatches(
           dispatch_id, task_id, bot_id, kind, scheduled_for, created_at, expires_at,
           payload_json, payload_bytes, status, attempt_count, max_attempts, next_eligible_at,
           trigger_revision, slot_key
         ) VALUES (?, ?, ?, 'webhook', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, NULL)`,
        dispatchId,
        row.task_id,
        row.bot_id,
        now,
        now,
        expiresAt,
        payloadJson,
        payloadBytes,
        DEFAULT_MAX_ATTEMPTS,
        now,
        Number(row.revision ?? 1),
      );
      return { kind: "accepted", deliveryId };
    });

    if (outcome.kind === "duplicate") {
      return jsonResponse({ outcome: "duplicate" }, 202, {
        [WEBHOOK_OUTCOME_HEADER]: "duplicate",
      });
    }
    if (outcome.kind === "queue_full") {
      return jsonResponse({ error: "queue_full" }, 429, {
        "retry-after": "60",
        [WEBHOOK_OUTCOME_HEADER]: "queue_full",
      });
    }

    await this.scheduleNextAlarm(now);
    return jsonResponse({ deliveryId: outcome.deliveryId, buffered: true }, 202, {
      [WEBHOOK_OUTCOME_HEADER]: "accepted",
    });
  }
}
