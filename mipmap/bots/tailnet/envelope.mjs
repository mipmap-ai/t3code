import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

export const ENVELOPE_VERSION = 1;
export const DEFAULT_TRANSPORT_PATH = "/_tailnet/v1/envelope";
export const DEFAULT_SERVE_PATH = "/.well-known/ultra-bots/";

export const MAX_HOST_API_BYTES = 256 * 1024;
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const MAX_ENVELOPE_BYTES = 1536 * 1024;
export const MAX_PATH_BYTES = 1024;
export const MAX_QUERY_BYTES = 4096;
export const MAX_HEADER_COUNT = 64;
export const MAX_HEADER_NAME_BYTES = 128;
export const MAX_HEADER_VALUE_BYTES = 4096;
export const MAX_TOTAL_HEADER_BYTES = 32 * 1024;

export const MAX_CLOCK_SKEW_MS = 60_000;
export const NONCE_RETENTION_MS = 130_000;

export const HEADER_VERSION = "x-ultra-tailnet-version";
export const HEADER_GATEWAY_ID = "x-ultra-tailnet-gateway-id";
export const HEADER_TIMESTAMP = "x-ultra-tailnet-timestamp";
export const HEADER_NONCE = "x-ultra-tailnet-nonce";
export const HEADER_SIGNATURE = "x-ultra-tailnet-signature";

const DOMAIN_SEPARATOR = "ultra-bots-tailnet-envelope-v1";
const GATEWAY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SECRET_RE = /^[!-~]{32,512}$/;
const NONCE_RE = /^[a-f0-9]{32,64}$/;
const SIGNATURE_RE = /^v1=([a-f0-9]{64})$/;
const TIMESTAMP_RE = /^[0-9]{10,16}$/;
const SAFE_ID_RE = /^[^\s\p{Cc}\p{Cs}]{1,256}$/u;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TRANSPORT_PATH_RE = /^\/[A-Za-z0-9._~/-]{4,127}$/;

const HOST_POST_ACTIONS = new Set(["sync", "poll", "ack", "nack", "renew"]);
const WEBHOOK_METHODS = new Set(["GET", "POST", "PUT", "PATCH"]);
const ENVELOPE_TOP_KEYS = new Set(["v", "gatewayId", "timestampMs", "nonce", "request"]);
const ENVELOPE_REQUEST_KEYS = new Set(["method", "path", "query", "headers", "bodyBase64"]);

const FORBIDDEN_PEER_HEADER_PREFIXES = ["x-ultra-tailnet-", "cf-access-"];
const FORBIDDEN_INNER_HEADER_PREFIXES = ["x-ultra-tailnet-", "tailscale-", "x-forwarded-", "cf-"];
const FORBIDDEN_INNER_HEADER_NAMES = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "forwarded",
  "via",
  "cookie",
  "x-real-ip",
  "true-client-ip",
  "fastly-client-ip",
  "x-cluster-client-ip",
]);
const SINGLE_VALUE_HEADERS = new Set(["authorization", "x-ultra-host-id", "content-type"]);
const HOST_ALLOWED_HEADERS = new Set([
  "authorization",
  "x-ultra-host-id",
  "content-type",
  "accept",
  "user-agent",
]);
const HEALTHZ_ALLOWED_HEADERS = new Set(["accept", "user-agent"]);

const encoder = new TextEncoder();

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasOnlyKeys(obj, allowed) {
  return Object.keys(obj).every((key) => allowed.has(key));
}

export function sha256Hex(value) {
  const input = typeof value === "string" ? encoder.encode(value) : value;
  return NodeCrypto.createHash("sha256").update(input).digest("hex");
}

export function timingSafeHexEqual(leftHex, rightHex) {
  if (
    typeof leftHex !== "string" ||
    typeof rightHex !== "string" ||
    leftHex.length !== rightHex.length ||
    leftHex.length === 0 ||
    leftHex.length % 2 !== 0
  ) {
    return false;
  }
  const left = NodeBuffer.Buffer.from(leftHex, "hex");
  const right = NodeBuffer.Buffer.from(rightHex, "hex");
  if (left.length !== right.length) return false;
  return NodeCrypto.timingSafeEqual(left, right);
}

export function generateNonceHex(byteLength = 16) {
  return NodeCrypto.randomBytes(byteLength).toString("hex");
}

export function isValidGatewayId(value) {
  return typeof value === "string" && GATEWAY_ID_RE.test(value);
}

export function isValidSecret(value) {
  return typeof value === "string" && SECRET_RE.test(value);
}

export function resolveTransportPath(rawValue) {
  if (rawValue === undefined || rawValue === null) return DEFAULT_TRANSPORT_PATH;
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (
    !TRANSPORT_PATH_RE.test(trimmed) ||
    trimmed.endsWith("/") ||
    trimmed.includes("//") ||
    trimmed.includes("..") ||
    trimmed === "/healthz" ||
    trimmed.startsWith("/v1/")
  ) {
    return null;
  }
  return trimmed;
}

export function normalizeServePathPrefix(rawServePath) {
  if (rawServePath === undefined || rawServePath === null) {
    return DEFAULT_SERVE_PATH.slice(0, -1);
  }
  if (typeof rawServePath !== "string") return null;
  const trimmed = rawServePath.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > 128 ||
    !trimmed.startsWith("/") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("\\") ||
    /[\s\p{Cc}\p{Cs}?#]/u.test(trimmed)
  ) {
    return null;
  }
  const withoutTrailing = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  if (withoutTrailing.length === 0 || withoutTrailing === "/") return null;
  return withoutTrailing;
}

// JSON.parse silently discards duplicate fields. On valid JSON, each colon
// outside a string represents one field, even with escaped names or nested grants.
function jsonFieldCount(json) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    if (quoted && json[i] === "\\") i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ":") count++;
  }
  return count;
}

export function parseSecretMap(rawJson) {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
    if (jsonFieldCount(rawJson) !== jsonFieldCount(JSON.stringify(parsed))) return null;
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const entries = new Map();
  const seenSecretHashes = new Set();
  for (const [id, entry] of Object.entries(parsed)) {
    if (!isValidGatewayId(id)) return null;
    const secret =
      typeof entry === "string"
        ? entry
        : isPlainObject(entry) && typeof entry.secret === "string"
          ? entry.secret
          : null;
    if (!isValidSecret(secret)) return null;
    const secretHash = sha256Hex(secret);
    if (seenSecretHashes.has(secretHash)) return null;
    seenSecretHashes.add(secretHash);
    entries.set(id, secret);
  }
  return entries.size > 0 ? entries : null;
}

/**
 * Requires BOTH ULTRA_BOTS_GATEWAYS_JSON and ULTRA_BOTS_HOSTS_JSON to be valid,
 * non-empty secret maps with distinct per-entry secrets and zero secret reuse
 * between gateways and hosts.
 */
export function parseGatewaysConfig(rawGatewaysJson, rawHostsJson) {
  const gateways = parseSecretMap(rawGatewaysJson);
  if (!gateways) return null;
  const hosts = parseSecretMap(rawHostsJson);
  if (!hosts) return null;
  const hostSecretHashes = new Set();
  for (const secret of hosts.values()) {
    hostSecretHashes.add(sha256Hex(secret));
  }
  for (const gatewaySecret of gateways.values()) {
    if (hostSecretHashes.has(sha256Hex(gatewaySecret))) {
      return null;
    }
  }
  return gateways;
}

export function isForbiddenPeerHeader(rawName) {
  const name = rawName.toLowerCase();
  return FORBIDDEN_PEER_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isForbiddenInnerHeader(rawName) {
  const name = rawName.toLowerCase();
  if (FORBIDDEN_INNER_HEADER_NAMES.has(name)) return true;
  return FORBIDDEN_INNER_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function routeCategoryForPath(route) {
  if (!route || !route.ok) return "unknown";
  if (route.path === "/healthz") return "healthz";
  if (route.path === "/v1/hosts/status") return "host_status";
  if (route.path.startsWith("/v1/hosts/")) {
    return `host_${route.path.slice("/v1/hosts/".length)}`;
  }
  if (route.path.startsWith("/v1/hooks/")) return "webhook";
  return "unknown";
}

export function normalizeAndValidateInnerRoute({
  rawPath,
  rawQuery = "",
  method,
  servePath = null,
}) {
  if (typeof method !== "string" || typeof rawPath !== "string" || typeof rawQuery !== "string") {
    return { ok: false, status: 400, reason: "invalid_route_input" };
  }
  if (
    rawPath.length === 0 ||
    encoder.encode(rawPath).length > MAX_PATH_BYTES ||
    !rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.includes("//") ||
    rawPath.includes("#") ||
    rawPath.includes("?") ||
    /[\s\p{Cc}\p{Cs}]/u.test(rawPath) ||
    /%2f|%5c|%00/i.test(rawPath)
  ) {
    return { ok: false, status: 404, reason: "invalid_path" };
  }
  if (encoder.encode(rawQuery).length > MAX_QUERY_BYTES || /[\r\n\0\p{Cc}\p{Cs}]/u.test(rawQuery)) {
    return { ok: false, status: 400, reason: "invalid_query" };
  }

  let pathname = rawPath;
  if (servePath !== null) {
    const prefix = normalizeServePathPrefix(servePath);
    if (!prefix) {
      return { ok: false, status: 500, reason: "invalid_serve_path" };
    }
    if (pathname === prefix || pathname === `${prefix}/`) {
      return { ok: false, status: 404, reason: "route_not_allowed" };
    }
    if (pathname.startsWith(`${prefix}/`)) {
      pathname = pathname.slice(prefix.length);
    }
  }

  const segments = pathname.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return { ok: false, status: 404, reason: "invalid_path_segment" };
    }
    if (/^%2e(%2e)?$/i.test(segment)) {
      return { ok: false, status: 404, reason: "encoded_dot_segment" };
    }
  }

  const upperMethod = method.toUpperCase();

  if (pathname === "/healthz") {
    if (rawQuery.length > 0) {
      return { ok: false, status: 400, reason: "unexpected_query" };
    }
    if (upperMethod !== "GET") {
      return { ok: false, status: 405, allow: "GET", reason: "method_not_allowed" };
    }
    return {
      ok: true,
      method: "GET",
      path: "/healthz",
      query: "",
      maxBodyBytes: 0,
      routeKind: "healthz",
    };
  }

  if (pathname === "/v1/hosts/status") {
    if (rawQuery.length > 0) {
      return { ok: false, status: 400, reason: "unexpected_query" };
    }
    if (upperMethod !== "GET") {
      return { ok: false, status: 405, allow: "GET", reason: "method_not_allowed" };
    }
    return {
      ok: true,
      method: "GET",
      path: "/v1/hosts/status",
      query: "",
      maxBodyBytes: 0,
      routeKind: "hosts",
    };
  }

  if (pathname.startsWith("/v1/hosts/")) {
    const action = pathname.slice("/v1/hosts/".length);
    if (!HOST_POST_ACTIONS.has(action)) {
      return { ok: false, status: 404, reason: "route_not_allowed" };
    }
    if (rawQuery.length > 0) {
      return { ok: false, status: 400, reason: "unexpected_query" };
    }
    if (upperMethod !== "POST") {
      return { ok: false, status: 405, allow: "POST", reason: "method_not_allowed" };
    }
    return {
      ok: true,
      method: "POST",
      path: pathname,
      query: "",
      maxBodyBytes: MAX_HOST_API_BYTES,
      routeKind: "hosts",
    };
  }

  if (pathname.startsWith("/v1/hooks/")) {
    const rest = pathname.slice("/v1/hooks/".length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || slash === rest.length - 1 || rest.indexOf("/", slash + 1) !== -1) {
      return { ok: false, status: 404, reason: "invalid_hook_route" };
    }
    let taskId;
    let token;
    try {
      taskId = decodeURIComponent(rest.slice(0, slash));
      token = decodeURIComponent(rest.slice(slash + 1));
    } catch {
      return { ok: false, status: 404, reason: "invalid_hook_encoding" };
    }
    if (
      !SAFE_ID_RE.test(taskId) ||
      taskId === "." ||
      taskId === ".." ||
      token.length < 16 ||
      token.length > 512 ||
      /[\s\p{Cc}\p{Cs}]/u.test(token)
    ) {
      return { ok: false, status: 404, reason: "invalid_hook_params" };
    }
    if (!WEBHOOK_METHODS.has(upperMethod)) {
      return {
        ok: false,
        status: 405,
        allow: "GET, POST, PUT, PATCH",
        reason: "method_not_allowed",
      };
    }
    return {
      ok: true,
      method: upperMethod,
      path: pathname,
      query: rawQuery,
      maxBodyBytes: upperMethod === "GET" ? 0 : MAX_WEBHOOK_BODY_BYTES,
      routeKind: "hooks",
    };
  }

  return { ok: false, status: 404, reason: "route_not_allowed" };
}

export function sanitizeHeadersForEnvelope(headerEntries, routeKind) {
  const out = [];
  const seenSingle = new Set();
  let totalBytes = 0;

  for (const [rawName, rawValue] of headerEntries) {
    if (typeof rawName !== "string" || typeof rawValue !== "string") {
      return { ok: false, reason: "invalid_header_entry" };
    }
    const name = rawName.toLowerCase();
    if (isForbiddenPeerHeader(name)) {
      return { ok: false, reason: "forbidden_peer_header" };
    }
    if (isForbiddenInnerHeader(name)) {
      continue;
    }
    if (routeKind === "healthz" && !HEALTHZ_ALLOWED_HEADERS.has(name)) {
      continue;
    }
    if (routeKind === "hosts" && !HOST_ALLOWED_HEADERS.has(name)) {
      continue;
    }
    if (!HEADER_NAME_RE.test(name) || name.length > MAX_HEADER_NAME_BYTES) {
      return { ok: false, reason: "invalid_header_name" };
    }
    if (/[\r\n\0]/.test(rawValue)) {
      return { ok: false, reason: "invalid_header_value" };
    }
    if (SINGLE_VALUE_HEADERS.has(name)) {
      if (seenSingle.has(name)) {
        return { ok: false, reason: "duplicate_sensitive_header" };
      }
      seenSingle.add(name);
    }
    const valueBytes = encoder.encode(rawValue).length;
    if (valueBytes > MAX_HEADER_VALUE_BYTES) {
      return { ok: false, reason: "header_value_too_large" };
    }
    if (out.length >= MAX_HEADER_COUNT) {
      return { ok: false, reason: "too_many_headers" };
    }
    totalBytes += name.length + valueBytes;
    if (totalBytes > MAX_TOTAL_HEADER_BYTES) {
      return { ok: false, reason: "headers_too_large" };
    }
    out.push([name, rawValue]);
  }

  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return { ok: true, headers: out };
}

function validateCanonicalInnerHeaders(headers, routeKind) {
  if (!Array.isArray(headers) || headers.length > MAX_HEADER_COUNT) {
    return { ok: false, reason: "invalid_headers_array" };
  }
  const seenSingle = new Set();
  let totalBytes = 0;
  let prev = null;
  for (const pair of headers) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      return { ok: false, reason: "invalid_header_tuple" };
    }
    const [name, value] = pair;
    if (typeof name !== "string" || typeof value !== "string") {
      return { ok: false, reason: "invalid_header_types" };
    }
    if (
      name !== name.toLowerCase() ||
      !HEADER_NAME_RE.test(name) ||
      name.length > MAX_HEADER_NAME_BYTES ||
      isForbiddenInnerHeader(name) ||
      isForbiddenPeerHeader(name)
    ) {
      return { ok: false, reason: "forbidden_inner_header" };
    }
    if (routeKind === "healthz" && !HEALTHZ_ALLOWED_HEADERS.has(name)) {
      return { ok: false, reason: "disallowed_healthz_header" };
    }
    if (routeKind === "hosts" && !HOST_ALLOWED_HEADERS.has(name)) {
      return { ok: false, reason: "disallowed_host_header" };
    }
    if (/[\r\n\0]/.test(value)) {
      return { ok: false, reason: "invalid_header_value" };
    }
    if (SINGLE_VALUE_HEADERS.has(name)) {
      if (seenSingle.has(name)) return { ok: false, reason: "duplicate_sensitive_header" };
      seenSingle.add(name);
    }
    const valueBytes = encoder.encode(value).length;
    if (valueBytes > MAX_HEADER_VALUE_BYTES) {
      return { ok: false, reason: "header_value_too_large" };
    }
    totalBytes += name.length + valueBytes;
    if (totalBytes > MAX_TOTAL_HEADER_BYTES) {
      return { ok: false, reason: "headers_too_large" };
    }
    if (prev !== null) {
      const cmp =
        prev[0] < name ? -1 : prev[0] > name ? 1 : prev[1] < value ? -1 : prev[1] > value ? 1 : 0;
      if (cmp > 0) {
        return { ok: false, reason: "headers_not_canonical" };
      }
    }
    prev = pair;
  }
  return { ok: true };
}

export function computeEnvelopeSignature({
  transportPath,
  gatewayId,
  gatewaySecret,
  timestampMs,
  nonce,
  method,
  path,
  query,
  headers,
  innerBodyBytes,
  rawOuterBodyBytes,
}) {
  const signingInput = [
    DOMAIN_SEPARATOR,
    transportPath,
    gatewayId,
    String(timestampMs),
    nonce,
    method,
    path,
    query,
    sha256Hex(JSON.stringify(headers)),
    sha256Hex(innerBodyBytes),
    sha256Hex(rawOuterBodyBytes),
  ].join("\n");
  const digest = NodeCrypto.createHmac("sha256", gatewaySecret).update(signingInput).digest("hex");
  return `v1=${digest}`;
}

export function buildSignedEnvelope({
  transportPath = DEFAULT_TRANSPORT_PATH,
  gatewayId,
  gatewaySecret,
  timestampMs = Date.now(),
  nonce = generateNonceHex(16),
  method,
  path,
  query = "",
  headers = [],
  bodyBytes = new Uint8Array(0),
}) {
  if (!resolveTransportPath(transportPath)) {
    throw new Error("Invalid transportPath");
  }
  if (!isValidGatewayId(gatewayId) || !isValidSecret(gatewaySecret)) {
    throw new Error("Invalid gateway credentials");
  }
  if (!Number.isSafeInteger(timestampMs) || timestampMs <= 0) {
    throw new Error("Invalid timestampMs");
  }
  if (!NONCE_RE.test(nonce)) {
    throw new Error("Invalid nonce");
  }
  const route = normalizeAndValidateInnerRoute({
    rawPath: path,
    rawQuery: query,
    method,
    servePath: null,
  });
  if (!route.ok) {
    throw new Error(`Invalid inner route: ${route.reason}`);
  }
  const bodyBuf = NodeBuffer.Buffer.isBuffer(bodyBytes)
    ? bodyBytes
    : NodeBuffer.Buffer.from(bodyBytes);
  if (bodyBuf.byteLength > route.maxBodyBytes) {
    throw new Error("Inner body exceeds route limit");
  }
  const sanitized = sanitizeHeadersForEnvelope(headers, route.routeKind);
  if (!sanitized.ok) {
    throw new Error(`Invalid inner headers: ${sanitized.reason}`);
  }

  const bodyBase64 = bodyBuf.byteLength > 0 ? bodyBuf.toString("base64") : "";
  const envelopeObj = {
    v: ENVELOPE_VERSION,
    gatewayId,
    timestampMs,
    nonce,
    request: {
      method: route.method,
      path: route.path,
      query: route.query,
      headers: sanitized.headers,
      bodyBase64,
    },
  };
  const bodyText = JSON.stringify(envelopeObj);
  const rawOuterBodyBytes = encoder.encode(bodyText);
  if (rawOuterBodyBytes.byteLength > MAX_ENVELOPE_BYTES) {
    throw new Error("Envelope exceeds maximum size");
  }

  const signature = computeEnvelopeSignature({
    transportPath,
    gatewayId,
    gatewaySecret,
    timestampMs,
    nonce,
    method: route.method,
    path: route.path,
    query: route.query,
    headers: sanitized.headers,
    innerBodyBytes: bodyBuf,
    rawOuterBodyBytes,
  });

  return {
    transportPath,
    timestampMs,
    nonce,
    signature,
    bodyText,
    bodyBytes: rawOuterBodyBytes,
    headers: {
      "content-type": "application/json; charset=utf-8",
      [HEADER_VERSION]: String(ENVELOPE_VERSION),
      [HEADER_GATEWAY_ID]: gatewayId,
      [HEADER_TIMESTAMP]: String(timestampMs),
      [HEADER_NONCE]: nonce,
      [HEADER_SIGNATURE]: signature,
    },
  };
}

export function verifySignedEnvelope({
  rawOuterBodyBytes,
  outerHeaders,
  transportPath,
  gateways,
  nowMs = Date.now(),
  maxSkewMs = MAX_CLOCK_SKEW_MS,
}) {
  if (!(rawOuterBodyBytes instanceof Uint8Array) || rawOuterBodyBytes.byteLength === 0) {
    return { ok: false, reason: "empty_body" };
  }
  if (rawOuterBodyBytes.byteLength > MAX_ENVELOPE_BYTES) {
    return { ok: false, reason: "envelope_too_large" };
  }
  const getHeader = (name) => {
    if (typeof outerHeaders?.get === "function") return outerHeaders.get(name);
    return outerHeaders?.[name] ?? null;
  };

  const versionHeader = getHeader(HEADER_VERSION);
  const gatewayIdHeader = getHeader(HEADER_GATEWAY_ID);
  const timestampHeader = getHeader(HEADER_TIMESTAMP);
  const nonceHeader = getHeader(HEADER_NONCE);
  const signatureHeader = getHeader(HEADER_SIGNATURE);

  if (
    versionHeader !== String(ENVELOPE_VERSION) ||
    !isValidGatewayId(gatewayIdHeader) ||
    typeof timestampHeader !== "string" ||
    !TIMESTAMP_RE.test(timestampHeader) ||
    typeof nonceHeader !== "string" ||
    !NONCE_RE.test(nonceHeader) ||
    typeof signatureHeader !== "string"
  ) {
    return { ok: false, reason: "invalid_outer_headers" };
  }

  const sigMatch = SIGNATURE_RE.exec(signatureHeader);
  if (!sigMatch) {
    return { ok: false, reason: "invalid_signature_format" };
  }

  const headerTimestampMs = Number(timestampHeader);
  if (!Number.isSafeInteger(headerTimestampMs) || Math.abs(nowMs - headerTimestampMs) > maxSkewMs) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  const gatewaySecret = gateways?.get(gatewayIdHeader);
  if (!gatewaySecret) {
    return { ok: false, reason: "unknown_gateway" };
  }

  let parsed;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawOuterBodyBytes);
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  if (!isPlainObject(parsed) || !hasOnlyKeys(parsed, ENVELOPE_TOP_KEYS)) {
    return { ok: false, reason: "invalid_envelope_shape" };
  }
  if (
    parsed.v !== ENVELOPE_VERSION ||
    parsed.gatewayId !== gatewayIdHeader ||
    parsed.timestampMs !== headerTimestampMs ||
    parsed.nonce !== nonceHeader ||
    !isPlainObject(parsed.request) ||
    !hasOnlyKeys(parsed.request, ENVELOPE_REQUEST_KEYS)
  ) {
    return { ok: false, reason: "envelope_header_mismatch" };
  }

  const inner = parsed.request;
  const route = normalizeAndValidateInnerRoute({
    rawPath: inner.path,
    rawQuery: inner.query,
    method: inner.method,
    servePath: null,
  });
  if (!route.ok) {
    return { ok: false, reason: `invalid_inner_route:${route.reason}` };
  }

  const headersCheck = validateCanonicalInnerHeaders(inner.headers, route.routeKind);
  if (!headersCheck.ok) {
    return { ok: false, reason: headersCheck.reason };
  }

  if (typeof inner.bodyBase64 !== "string" || !BASE64_RE.test(inner.bodyBase64)) {
    return { ok: false, reason: "invalid_body_base64" };
  }
  const innerBodyBytes =
    inner.bodyBase64.length > 0
      ? NodeBuffer.Buffer.from(inner.bodyBase64, "base64")
      : NodeBuffer.Buffer.alloc(0);
  if (
    (innerBodyBytes.byteLength > 0 ? innerBodyBytes.toString("base64") : "") !== inner.bodyBase64
  ) {
    return { ok: false, reason: "non_canonical_base64" };
  }
  if (innerBodyBytes.byteLength > route.maxBodyBytes) {
    return { ok: false, reason: "inner_body_too_large" };
  }

  const expectedSignature = computeEnvelopeSignature({
    transportPath,
    gatewayId: gatewayIdHeader,
    gatewaySecret,
    timestampMs: headerTimestampMs,
    nonce: nonceHeader,
    method: route.method,
    path: route.path,
    query: route.query,
    headers: inner.headers,
    innerBodyBytes,
    rawOuterBodyBytes,
  });
  const expectedMatch = SIGNATURE_RE.exec(expectedSignature);
  if (!expectedMatch || !timingSafeHexEqual(sigMatch[1], expectedMatch[1])) {
    return { ok: false, reason: "invalid_signature" };
  }

  return {
    ok: true,
    gatewayId: gatewayIdHeader,
    timestampMs: headerTimestampMs,
    nonce: nonceHeader,
    expiresAtMs: nowMs + Math.max(NONCE_RETENTION_MS, maxSkewMs * 2 + 10_000),
    request: {
      method: route.method,
      path: route.path,
      query: route.query,
      headers: inner.headers,
      bodyBytes: innerBodyBytes,
      routeKind: route.routeKind,
    },
  };
}
