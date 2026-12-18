import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
export const MAX_DEDUPE_EXPANSION_BYTES = WEBHOOK_MAX_BODY_BYTES + 64 * 1024;
const MAX_HEADER_COUNT = 64;
const MAX_HEADER_VALUE_BYTES = 4096;
const MAX_TOTAL_HEADER_BYTES = 32 * 1024;
const MAX_QUERY_PARAMS = 64;
const MAX_QUERY_VALUE_BYTES = 1024;
const MAX_TOTAL_QUERY_BYTES = 4096;
const encoder = new TextEncoder();

const HARD_BLOCKED_HEADERS = new Set([
  "api-key",
  "authorization",
  "cf-connecting-ip",
  "cookie",
  "forwarded",
  "proxy-authorization",
  "referer",
  "referrer",
  "set-cookie",
  "true-client-ip",
  "x-api-key",
  "x-auth-token",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);

const RETAINED_HEADER_ALLOWLIST = new Set([
  "accept",
  "content-encoding",
  "content-length",
  "content-type",
  "date",
  "idempotency-key",
  "linear-delivery",
  "linear-event",
  "sentry-hook-resource",
  "sentry-hook-timestamp",
  "svix-id",
  "svix-timestamp",
  "user-agent",
  "webhook-id",
  "webhook-timestamp",
  "x-attempt-number",
  "x-buildkite-event",
  "x-correlation-id",
  "x-delivery-id",
  "x-event-id",
  "x-event-key",
  "x-event-type",
  "x-forgejo-delivery",
  "x-forgejo-event",
  "x-gitea-delivery",
  "x-gitea-event",
  "x-github-delivery",
  "x-github-event",
  "x-github-hook-id",
  "x-github-hook-installation-target-id",
  "x-github-hook-installation-target-type",
  "x-gitlab-event",
  "x-gitlab-event-uuid",
  "x-gitlab-instance",
  "x-gitlab-webhook-uuid",
  "x-hook-uuid",
  "x-pagerduty-event",
  "x-request-id",
  "x-request-uuid",
  "x-slack-request-timestamp",
  "x-slack-retry-num",
  "x-slack-retry-reason",
  "x-webhook-event",
  "x-webhook-id",
  "x-webhook-timestamp",
]);

const RETAINED_QUERY_ALLOWLIST = new Set([
  "action",
  "app",
  "branch",
  "category",
  "channel",
  "dry_run",
  "env",
  "environment",
  "event",
  "format",
  "kind",
  "lang",
  "locale",
  "mode",
  "project",
  "provider",
  "ref",
  "region",
  "repo",
  "repository",
  "service",
  "source",
  "test",
  "topic",
  "type",
  "v",
  "version",
]);

// Matches native webhookTemplate.ts CREDENTIAL_NAME plus referrer/session/api-key/oauth/code/pass/sid patterns.
const SENSITIVE_NAME_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|referer|referrer|x-t3-relay-.*|apikey|api[_-]?key|x-api-key|sig|code|pass|sid|sess|sessid|otp|pin|totp|mfa|ticket|grant|nonce|state|csrf|xsrf|oauth|sso|cred|creds|hash|digest|mac|private|priv|cert|pem|ssh|pgp|gpg)$/i;
const SENSITIVE_SUBSTRING_RE =
  /token|secret|signature|key|password|passwd|pwd|passcode|passphrase|auth|credential|hmac|jwt|assertion|session|sessid|bearer|cookie|referer|referrer/i;
const SENSITIVE_SEGMENT_RE =
  /^(code|pass|sid|sess|sessid|sig|otp|pin|totp|mfa|ticket|grant|nonce|state|csrf|xsrf|oauth|sso|cred|creds|hash|digest|mac|private|priv|cert|pem|ssh|pgp|gpg)$/i;
const NATIVE_CREDENTIAL_NAME_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-t3-relay-.*)$|token|secret|signature|key|password|auth|credential|hmac|jwt|assertion/i;
const REDACTED = "[redacted]";

function isHardBlockedHeader(name) {
  return HARD_BLOCKED_HEADERS.has(name) || name.startsWith("x-t3-relay-");
}

function isSensitiveName(name) {
  if (SENSITIVE_NAME_RE.test(name) || SENSITIVE_SUBSTRING_RE.test(name)) return true;
  const segments = name
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return segments.some((segment) => SENSITIVE_SEGMENT_RE.test(segment));
}

export function sha256Hex(value) {
  const input = typeof value === "string" ? encoder.encode(value) : value;
  return NodeCrypto.createHash("sha256").update(input).digest("hex");
}

export function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = NodeCrypto.createHash("sha256").update(a).digest();
  const right = NodeCrypto.createHash("sha256").update(b).digest();
  return NodeCrypto.timingSafeEqual(left, right);
}

/**
 * Edge ingress header filter: drops hard-blocked auth/cookie/referrer/proxy headers
 * and enforces strict count and byte limits before forwarding to the Durable Object.
 */
export function sanitizeIncomingHeaders(rawHeaders) {
  const out = {};
  let count = 0;
  let totalBytes = 0;
  for (const [rawName, rawValue] of rawHeaders.entries()) {
    const name = rawName.toLowerCase();
    if (isHardBlockedHeader(name)) continue;
    if (count >= MAX_HEADER_COUNT) break;
    const valueBytes = encoder.encode(rawValue).length;
    if (valueBytes > MAX_HEADER_VALUE_BYTES) continue;
    if (totalBytes + name.length + valueBytes > MAX_TOTAL_HEADER_BYTES) break;
    out[name] = rawValue;
    count += 1;
    totalBytes += name.length + valueBytes;
  }
  return out;
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

function extractDeclaredSafeHeaders(schedule) {
  const declared = new Set();
  if (!schedule || typeof schedule !== "object") return declared;
  const considerExpression = (expr) => {
    const trimmed = expr.trim();
    if (!trimmed.startsWith("headers.")) return;
    const headerName = trimmed.slice("headers.".length).trim().toLowerCase();
    if (
      headerName.length > 0 &&
      headerName.length <= 128 &&
      !isHardBlockedHeader(headerName) &&
      !isSensitiveName(headerName)
    ) {
      declared.add(headerName);
    }
  };
  if (Array.isArray(schedule.filters)) {
    for (const filter of schedule.filters) {
      if (typeof filter?.path === "string") considerExpression(filter.path);
    }
  }
  if (schedule.dedupe && typeof schedule.dedupe === "object") {
    for (const tpl of [schedule.dedupe.replayKey, schedule.dedupe.coalesceKey]) {
      if (typeof tpl !== "string") continue;
      for (const match of tpl.matchAll(PLACEHOLDER)) {
        considerExpression(match[1] ?? "");
      }
    }
  }
  return declared;
}

/**
 * Strict storage/dispatch header allowlist: retains only safe webhook metadata headers,
 * non-sensitive headers explicitly referenced by the trigger's filters/dedupe, and the
 * trigger's configured HMAC signature header (for native host re-verification).
 */
export function retainAllowedHeaders(headers, schedule) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  const signatureHeader =
    typeof schedule?.signature?.header === "string"
      ? schedule.signature.header.trim().toLowerCase()
      : null;
  const declaredSafe = extractDeclaredSafeHeaders(schedule);

  let count = 0;
  let totalBytes = 0;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (typeof rawValue !== "string") continue;
    const name = rawName.toLowerCase();
    if (isHardBlockedHeader(name)) continue;
    const allowedByStatic = RETAINED_HEADER_ALLOWLIST.has(name);
    const allowedBySignature = signatureHeader !== null && name === signatureHeader;
    const allowedByRule = declaredSafe.has(name);
    if (!allowedByStatic && !allowedBySignature && !allowedByRule) continue;
    if (count >= MAX_HEADER_COUNT) break;
    const valueBytes = encoder.encode(rawValue).length;
    if (valueBytes > MAX_HEADER_VALUE_BYTES) continue;
    if (totalBytes + name.length + valueBytes > MAX_TOTAL_HEADER_BYTES) break;
    out[name] = rawValue;
    count += 1;
    totalBytes += name.length + valueBytes;
  }
  return out;
}

function extractDeclaredSafeQueryParams(schedule) {
  const declared = new Set();
  if (!schedule || typeof schedule !== "object") return declared;
  const considerExpression = (expr) => {
    const trimmed = expr.trim();
    if (!trimmed.startsWith("query.")) return;
    const paramName = trimmed.slice("query.".length).trim();
    if (paramName.length > 0 && paramName.length <= 128 && !isSensitiveName(paramName)) {
      declared.add(paramName);
    }
  };
  if (Array.isArray(schedule.filters)) {
    for (const filter of schedule.filters) {
      if (typeof filter?.path === "string") considerExpression(filter.path);
    }
  }
  if (schedule.dedupe && typeof schedule.dedupe === "object") {
    for (const tpl of [schedule.dedupe.replayKey, schedule.dedupe.coalesceKey]) {
      if (typeof tpl !== "string") continue;
      for (const match of tpl.matchAll(PLACEHOLDER)) {
        considerExpression(match[1] ?? "");
      }
    }
  }
  return declared;
}

/**
 * Edge ingress query filter: strips sensitive credential/code/pass/session parameters and
 * enforces strict count/byte bounds before forwarding to the Durable Object.
 */
export function sanitizeIncomingQuery(rawQuery) {
  if (typeof rawQuery !== "string" || rawQuery.length === 0) return "";
  const cleaned = rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery;
  if (cleaned.length === 0) return "";
  const params = new URLSearchParams(`?${cleaned}`);
  const out = new URLSearchParams();
  let count = 0;
  let totalBytes = 0;
  for (const [name, value] of params) {
    if (count >= MAX_QUERY_PARAMS) break;
    if (name.length === 0 || name.length > 128) continue;
    if (isSensitiveName(name)) continue;
    const valueBytes = encoder.encode(value).length;
    if (valueBytes > MAX_QUERY_VALUE_BYTES) continue;
    const pairBytes = encoder.encode(name).length + valueBytes + 2;
    if (totalBytes + pairBytes > MAX_TOTAL_QUERY_BYTES) break;
    out.append(name, value);
    count += 1;
    totalBytes += pairBytes;
  }
  return out.toString();
}

/**
 * Strict storage/dispatch query allowlist: retains ONLY non-secret static webhook routing
 * query parameters and non-sensitive query parameters explicitly referenced by the trigger's
 * filters or dedupe templates. Drops sensitive parameters (code, pass, sid, token, etc.) and
 * arbitrary unlisted query parameters by default.
 */
export function retainAllowedQuery(rawQuery, schedule) {
  if (typeof rawQuery !== "string" || rawQuery.length === 0) return "";
  const cleaned = rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery;
  if (cleaned.length === 0) return "";
  const declaredSafe = extractDeclaredSafeQueryParams(schedule);
  const params = new URLSearchParams(`?${cleaned}`);
  const out = new URLSearchParams();
  let count = 0;
  let totalBytes = 0;
  for (const [name, value] of params) {
    if (count >= MAX_QUERY_PARAMS) break;
    if (name.length === 0 || name.length > 128) continue;
    if (isSensitiveName(name)) continue;
    const allowedByStatic = RETAINED_QUERY_ALLOWLIST.has(name.toLowerCase());
    const allowedByRule = declaredSafe.has(name);
    if (!allowedByStatic && !allowedByRule) continue;
    const valueBytes = encoder.encode(value).length;
    if (valueBytes > MAX_QUERY_VALUE_BYTES) continue;
    const pairBytes = encoder.encode(name).length + valueBytes + 2;
    if (totalBytes + pairBytes > MAX_TOTAL_QUERY_BYTES) break;
    out.append(name, value);
    count += 1;
    totalBytes += pairBytes;
  }
  return out.toString();
}

export function verifyHmacSignature({ signature, secret, headers, body }) {
  if (!signature || typeof secret !== "string" || secret.length === 0) return false;
  const headerName = signature.header.trim().toLowerCase();
  if (isHardBlockedHeader(headerName)) return false;
  const received = Object.hasOwn(headers, headerName) ? headers[headerName] : undefined;
  if (typeof received !== "string") return false;
  const value = received.trim();
  const prefix = signature.prefix ?? "";
  if (prefix !== "" && !value.toLowerCase().startsWith(prefix.toLowerCase())) return false;
  const candidate = value.slice(prefix.length);
  let tag;
  if (signature.encoding === "hex") {
    if (!/^[a-fA-F0-9]+$/.test(candidate) || candidate.length % 2 !== 0) return false;
    tag = NodeBuffer.Buffer.from(candidate, "hex");
  } else if (signature.encoding === "base64") {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(candidate)) return false;
    tag = NodeBuffer.Buffer.from(candidate, "base64");
  } else {
    return false;
  }
  const expected = NodeCrypto.createHmac("sha256", secret).update(body).digest();
  return tag.length === expected.length && NodeCrypto.timingSafeEqual(tag, expected);
}

const WILDCARD = /^(.*)\[\]$/;

function parseParamsMap(text) {
  const params = new URLSearchParams(`?${text}`);
  const first = Object.create(null);
  for (const [name, value] of params) {
    if (!Object.hasOwn(first, name)) first[name] = value;
  }
  return first;
}

function isFormBody(headers) {
  const ct = (headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
  return ct === "application/x-www-form-urlencoded";
}

const hasRawJson = typeof JSON.rawJSON === "function" && typeof JSON.isRawJSON === "function";

function keepUnsafeInteger(_key, value, context) {
  if (
    hasRawJson &&
    typeof value === "number" &&
    !Number.isSafeInteger(value) &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source)
  ) {
    return JSON.rawJSON(context.source);
  }
  return value;
}

function isRawNumber(value) {
  return hasRawJson && JSON.isRawJSON(value);
}

function parseBody(headers, bodyText) {
  if (isFormBody(headers)) return parseParamsMap(bodyText);
  try {
    return JSON.parse(bodyText, keepUnsafeInteger);
  } catch {
    return undefined;
  }
}

function redactHeadersForTemplate(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = NATIVE_CREDENTIAL_NAME_RE.test(name) ? REDACTED : value;
  }
  return out;
}

function formatWebhookRequest(request) {
  const headerLines = Object.entries(redactHeadersForTemplate(request.headers)).map(
    ([name, value]) => `${name}: ${value}`,
  );
  const query = sanitizeIncomingQuery(request.query);
  return [
    `${request.method} ${request.path}${query ? `?${query}` : ""}`,
    ...headerLines,
    "",
    request.bodyText,
  ].join("\n");
}

function lookup(root, segments) {
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (current === null || typeof current !== "object" || isRawNumber(current)) return undefined;
    const wildcard = WILDCARD.exec(segment);
    const key = wildcard ? wildcard[1] : segment;
    if (!Object.hasOwn(current, key)) return undefined;
    current = current[key];
    if (!wildcard) continue;
    if (current === null) return [];
    if (!Array.isArray(current)) return undefined;
    const rest = segments.slice(i + 1);
    if (rest.length === 0) return current;
    const collected = [];
    for (const item of current) {
      const resolved = lookup(item, rest);
      if (resolved === undefined) continue;
      if (Array.isArray(resolved) && rest.some((s) => WILDCARD.test(s))) {
        collected.push(...resolved);
      } else {
        collected.push(resolved);
      }
    }
    return collected;
  }
  return current;
}

function createResolver(request) {
  let parsedBody;
  let bodyParsed = false;
  let parsedQuery;
  const getBody = () => {
    if (!bodyParsed) {
      bodyParsed = true;
      parsedBody = parseBody(request.headers, request.bodyText);
    }
    return parsedBody;
  };
  const getQuery = () => {
    if (!parsedQuery) parsedQuery = parseParamsMap(request.query);
    return parsedQuery;
  };
  return (expression) => {
    const trimmed = expression.trim();
    const [root, ...segments] = trimmed.split(".");
    switch (root) {
      case "request":
        return segments.length === 0 ? formatWebhookRequest(request) : undefined;
      case "body":
        if (segments.length === 0) return request.bodyText;
        if (isFormBody(request.headers)) {
          const form = getBody();
          const key = segments.join(".");
          return form && Object.hasOwn(form, key) ? form[key] : undefined;
        }
        return lookup(getBody(), segments);
      case "headers": {
        if (segments.length === 0) return redactHeadersForTemplate(request.headers);
        const name = segments.join(".").trim().toLowerCase();
        return Object.hasOwn(request.headers, name) ? request.headers[name] : undefined;
      }
      case "query": {
        const q = getQuery();
        if (segments.length === 0) return { ...q };
        const name = segments.join(".").trim();
        return Object.hasOwn(q, name) ? q[name] : undefined;
      }
      default:
        return undefined;
    }
  };
}

function scalarText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (isRawNumber(value)) return value.rawJSON;
  return undefined;
}

function matchesScalar(filter, text) {
  switch (filter.op) {
    case "equals":
      return text === filter.value;
    case "notEquals":
      return text !== filter.value;
    case "in":
      return filter.value.includes(text);
    case "startsWith":
      return text.startsWith(filter.value);
    case "exists":
      return true;
    default:
      return false;
  }
}

export function findFailedWebhookFilter(filters, request) {
  if (!Array.isArray(filters) || filters.length === 0) return null;
  const resolve = createResolver(request);
  for (let index = 0; index < filters.length; index += 1) {
    const filter = filters[index];
    const value = resolve(filter.path);
    const hasWildcard = filter.path.split(".").some((segment) => WILDCARD.test(segment));
    let matched;
    if (Array.isArray(value) && hasWildcard) {
      if (filter.op === "exists") {
        matched = value.some((el) => el !== null && el !== undefined);
      } else {
        const texts = value.map(scalarText).filter((t) => t !== undefined);
        matched =
          filter.op === "notEquals"
            ? texts.every((t) => t !== filter.value)
            : texts.some((t) => matchesScalar(filter, t));
      }
    } else if (filter.op === "exists") {
      matched = value !== undefined && value !== null;
    } else {
      const text = scalarText(value);
      matched = text !== undefined && matchesScalar(filter, text);
    }
    if (!matched) return { index, path: filter.path };
  }
  return null;
}

export function resolveReplayKey(template, request, options) {
  if (typeof template !== "string" || template.length === 0) return null;
  const maxBytes = options?.maxBytes ?? MAX_DEDUPE_EXPANSION_BYTES;
  const resolve = createResolver(request);
  const resolvedCache = new Map();
  const hash = NodeCrypto.createHash("sha256");
  let totalBytes = 0;
  let hasNonWhitespace = false;
  let lastIndex = 0;

  const feed = (chunk) => {
    if (chunk.length === 0) return true;
    const chunkBytes = NodeBuffer.Buffer.byteLength(chunk, "utf8");
    if (totalBytes + chunkBytes > maxBytes) return false;
    totalBytes += chunkBytes;
    if (!hasNonWhitespace && chunk.trim().length > 0) hasNonWhitespace = true;
    hash.update(chunk, "utf8");
    return true;
  };

  for (const match of template.matchAll(PLACEHOLDER)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > lastIndex) {
      if (!feed(template.slice(lastIndex, matchIndex))) return null;
    }
    const expr = (match[1] ?? "").trim();
    let text;
    if (resolvedCache.has(expr)) {
      text = resolvedCache.get(expr);
    } else {
      const value = resolve(expr);
      if (value === undefined || value === null) {
        resolvedCache.set(expr, null);
        return null;
      }
      if (typeof value === "string") {
        text = value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        text = String(value);
      } else if (isRawNumber(value)) {
        text = value.rawJSON;
      } else {
        text = JSON.stringify(value);
      }
      resolvedCache.set(expr, text);
    }
    if (text === null || !feed(text)) return null;
    lastIndex = matchIndex + match[0].length;
  }

  if (lastIndex < template.length) {
    if (!feed(template.slice(lastIndex))) return null;
  }
  if (!hasNonWhitespace) return null;
  return hash.digest("hex");
}
