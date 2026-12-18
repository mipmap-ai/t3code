import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import { isForbiddenPeerHeader, isPlainObject, normalizeServePathPrefix } from "./envelope.mjs";

const CLI_TIMEOUT_MS = 5000;
const CLI_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const FORCE_REFRESH_COOLDOWN_MS = 1000;

export const EXPECTED_TAILSCALE_HEADERS_INFO = "https://tailscale.com/s/serve-headers";

const DNS_NAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TAILSCALE_LOGIN_RE = /^[^\s,\p{Cc}\p{Cs}]{1,256}$/u;

const UNTRUSTED_PROXY_HEADERS = new Set([
  "forwarded",
  "via",
  "x-forwarded-server",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "fastly-client-ip",
  "x-cluster-client-ip",
]);

const SINGLE_REQUEST_HEADERS = new Set([
  "host",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-for",
  "tailscale-user-login",
  "tailscale-headers-info",
  "tailscale-funnel-request",
  "authorization",
  "x-ultra-host-id",
  "content-type",
  "content-length",
]);

export function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function expandIpv6Groups(rawIp) {
  if (!NodeNet.isIPv6(rawIp)) return null;
  const lower = rawIp.toLowerCase();
  if (lower.includes(".")) return null;
  const halves = lower.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0].split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 2 && missing === 0)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const normalized = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    normalized.push(group.padStart(4, "0"));
  }
  return normalized;
}

export function normalizeTailscaleIp(rawIp) {
  if (typeof rawIp !== "string") return null;
  const trimmed = rawIp.trim();
  if (trimmed.length === 0 || /[\s,]/.test(trimmed)) return null;

  if (NodeNet.isIPv4(trimmed)) {
    const octets = trimmed.split(".");
    if (octets.length !== 4) return null;
    const nums = [];
    for (const part of octets) {
      if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
      const num = Number(part);
      if (num < 0 || num > 255) return null;
      nums.push(num);
    }
    if (nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127) {
      return nums.join(".");
    }
    return null;
  }

  const ipv6Groups = expandIpv6Groups(trimmed);
  if (!ipv6Groups) return null;
  if (ipv6Groups[0] === "fd7a" && ipv6Groups[1] === "115c" && ipv6Groups[2] === "a1e0") {
    return ipv6Groups.join(":");
  }
  return null;
}

export function isTailscaleIp(rawIp) {
  return normalizeTailscaleIp(rawIp) !== null;
}

export function normalizeTailnetSuffix(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!DNS_NAME_RE.test(cleaned) || !cleaned.endsWith(".ts.net")) return null;
  return cleaned;
}

function normalizeDnsName(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!DNS_NAME_RE.test(cleaned) || !cleaned.endsWith(".ts.net")) return null;
  return cleaned;
}

function extractUserLogins(userMap) {
  const logins = new Map();
  if (!isPlainObject(userMap)) return logins;
  for (const [key, entry] of Object.entries(userMap)) {
    if (!isPlainObject(entry) || typeof entry.LoginName !== "string") continue;
    const login = entry.LoginName.trim().toLowerCase();
    if (!TAILSCALE_LOGIN_RE.test(login) || login === "tagged-devices") continue;
    logins.set(String(key), login);
    if (entry.ID !== undefined && entry.ID !== null) {
      logins.set(String(entry.ID), login);
    }
  }
  return logins;
}

export function validateTailscaleStatus(statusJson, options) {
  if (!isPlainObject(statusJson)) {
    return { ok: false, reason: "tailscale_status_invalid_json" };
  }
  const expectedTailnet = normalizeTailnetSuffix(options?.expectedTailnet);
  if (!expectedTailnet) {
    return { ok: false, reason: "tailscale_expected_tailnet_required" };
  }
  if (statusJson.BackendState !== "Running") {
    return { ok: false, reason: "tailscale_backend_not_running" };
  }
  if (!isPlainObject(statusJson.Self)) {
    return { ok: false, reason: "tailscale_self_missing" };
  }
  if (statusJson.Self.Online !== true) {
    return { ok: false, reason: "tailscale_self_offline" };
  }

  const magicDnsSuffix = normalizeTailnetSuffix(statusJson.CurrentTailnet?.MagicDNSSuffix);
  if (!magicDnsSuffix || magicDnsSuffix !== expectedTailnet) {
    return { ok: false, reason: "tailscale_tailnet_mismatch" };
  }

  const selfDnsName = normalizeDnsName(statusJson.Self.DNSName);
  if (!selfDnsName || !selfDnsName.endsWith(`.${expectedTailnet}`)) {
    return { ok: false, reason: "tailscale_self_dns_mismatch" };
  }

  const userLogins = extractUserLogins(statusJson.User);
  const selfUserId =
    statusJson.Self.UserID !== undefined && statusJson.Self.UserID !== null
      ? String(statusJson.Self.UserID)
      : null;
  const selfLoginName = selfUserId ? userLogins.get(selfUserId) : null;
  if (!selfLoginName) {
    return { ok: false, reason: "tailscale_self_login_missing" };
  }

  const onlinePeerLoginByIp = new Map();
  let selfHasTailscaleIp = false;
  if (Array.isArray(statusJson.Self.TailscaleIPs)) {
    for (const ip of statusJson.Self.TailscaleIPs) {
      const normalized = normalizeTailscaleIp(ip);
      if (normalized) {
        selfHasTailscaleIp = true;
        onlinePeerLoginByIp.set(normalized, selfLoginName);
      }
    }
  }
  if (!selfHasTailscaleIp) {
    return { ok: false, reason: "tailscale_self_ip_missing" };
  }

  if (isPlainObject(statusJson.Peer)) {
    for (const peer of Object.values(statusJson.Peer)) {
      if (!isPlainObject(peer) || peer.Online !== true || !Array.isArray(peer.TailscaleIPs)) {
        continue;
      }
      if (Array.isArray(peer.Tags) && peer.Tags.length > 0) continue;
      const peerUserId =
        peer.UserID !== undefined && peer.UserID !== null ? String(peer.UserID) : null;
      const peerLogin = peerUserId ? userLogins.get(peerUserId) : null;
      if (!peerLogin) continue;
      for (const ip of peer.TailscaleIPs) {
        const normalized = normalizeTailscaleIp(ip);
        if (!normalized) continue;
        const existing = onlinePeerLoginByIp.get(normalized);
        if (existing !== undefined && existing !== peerLogin) {
          return { ok: false, reason: "tailscale_conflicting_peer_ip" };
        }
        onlinePeerLoginByIp.set(normalized, peerLogin);
      }
    }
  }

  return {
    ok: true,
    selfDnsName,
    selfLoginName,
    onlinePeerLoginByIp,
    tailnetSuffix: magicDnsSuffix,
  };
}

function normalizeExactProxyTarget(rawProxy) {
  if (typeof rawProxy !== "string") return null;
  let parsed;
  try {
    parsed = new URL(rawProxy.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" || parsed.username || parsed.password) return null;
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) {
    return null;
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    hostname: parsed.hostname.toLowerCase(),
    port,
    canonical: `http://${parsed.hostname.toLowerCase()}:${port}`,
  };
}

function isLoopbackHostString(host) {
  const lower = host.toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower === "::1" ||
    lower === "localhost" ||
    lower === "0.0.0.0" ||
    lower === "[::]" ||
    lower === "::" ||
    lower === ""
  );
}

/**
 * Broadly detects ANY proxy target pointing at the gateway's listenPort,
 * regardless of scheme (http, https, http+insecure), path suffix, or query.
 */
function proxyTargetsGatewayPort(rawProxy, listenPort) {
  if (typeof rawProxy !== "string") return false;
  const trimmed = rawProxy.trim();
  if (trimmed.length === 0) return false;
  const candidate = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const defaultPort = parsed.protocol === "https:" ? 443 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    if (port === listenPort && isLoopbackHostString(parsed.hostname)) {
      return true;
    }
  } catch {
    // Fall through to raw host:port check below.
  }
  const portSuffixRe = new RegExp(`:${listenPort}(?:$|/|\\?|#)`);
  return portSuffixRe.test(trimmed);
}

function tcpForwardTargetsGatewayPort(rawForward, listenPort) {
  if (typeof rawForward !== "string") return false;
  const trimmed = rawForward.trim();
  if (trimmed.length === 0) return false;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon === -1) return false;
  const hostPart = trimmed.slice(0, lastColon);
  const portPart = Number(trimmed.slice(lastColon + 1));
  return portPart === listenPort && isLoopbackHostString(hostPart);
}

// Recursively fail closed on any Funnel, gateway TCPForward, or unexpected Web mount (including nested Foreground).
function scanServeConfigTree(node, ctx, isTopLevel) {
  if (!isPlainObject(node)) return { ok: true };

  if (
    Object.hasOwn(node, "AllowFunnel") &&
    node.AllowFunnel !== null &&
    node.AllowFunnel !== undefined
  ) {
    if (!isPlainObject(node.AllowFunnel)) {
      return { ok: false, reason: "tailscale_funnel_config_invalid" };
    }
    for (const enabled of Object.values(node.AllowFunnel)) {
      if (enabled) {
        return { ok: false, reason: "tailscale_funnel_enabled" };
      }
    }
  }

  if (Object.hasOwn(node, "TCP") && node.TCP !== null && node.TCP !== undefined) {
    if (!isPlainObject(node.TCP)) {
      return { ok: false, reason: "tailscale_serve_tcp_invalid" };
    }
    for (const [portKey, tcpEntry] of Object.entries(node.TCP)) {
      if (!isPlainObject(tcpEntry)) continue;
      if (tcpEntry.TCPForward) {
        if (portKey === String(ctx.servePort)) {
          return { ok: false, reason: "tailscale_tcp_forward_on_serve_port" };
        }
        if (tcpForwardTargetsGatewayPort(tcpEntry.TCPForward, ctx.listenPort)) {
          return { ok: false, reason: "tailscale_tcp_forward_targets_gateway" };
        }
      }
      if (!isTopLevel && portKey === String(ctx.servePort)) {
        return { ok: false, reason: "tailscale_nested_serve_port_conflict" };
      }
    }
  }

  if (Object.hasOwn(node, "Web") && node.Web !== null && node.Web !== undefined) {
    if (!isPlainObject(node.Web)) {
      return { ok: false, reason: "tailscale_serve_web_invalid" };
    }
    for (const [webKey, webEntry] of Object.entries(node.Web)) {
      if (!isPlainObject(webEntry?.Handlers)) continue;
      const lowerKey = webKey.toLowerCase();
      for (const [handlerPath, handler] of Object.entries(webEntry.Handlers)) {
        if (!isPlainObject(handler)) continue;
        if (!proxyTargetsGatewayPort(handler.Proxy, ctx.listenPort)) continue;
        if (!isTopLevel) {
          return { ok: false, reason: "tailscale_nested_gateway_mount" };
        }
        if (lowerKey !== ctx.expectedHostPort) {
          return { ok: false, reason: "tailscale_serve_unexpected_host_mount" };
        }
        if (handlerPath !== ctx.withSlash && handlerPath !== ctx.withoutSlash) {
          return { ok: false, reason: "tailscale_serve_unexpected_path_mount" };
        }
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === "AllowFunnel" || key === "TCP" || key === "Web") continue;
    if (isPlainObject(value)) {
      const nested = scanServeConfigTree(value, ctx, false);
      if (!nested.ok) return nested;
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (isPlainObject(item)) {
          const nested = scanServeConfigTree(item, ctx, false);
          if (!nested.ok) return nested;
        }
      }
    }
  }

  return { ok: true };
}

export function validateTailscaleServeStatus(
  serveStatusJson,
  { selfDnsName, servePort, servePath, listenHost, listenPort },
) {
  if (!isPlainObject(serveStatusJson)) {
    return { ok: false, reason: "tailscale_serve_invalid_json" };
  }
  const normalizedPrefix = normalizeServePathPrefix(servePath);
  if (!normalizedPrefix) {
    return { ok: false, reason: "invalid_serve_path" };
  }

  const expectedHostPort = `${selfDnsName.toLowerCase()}:${servePort}`;
  const expectedHostHeader = servePort === 443 ? selfDnsName.toLowerCase() : expectedHostPort;
  const expectedProxyHost = listenHost === "::1" ? "[::1]" : "127.0.0.1";
  const expectedProxyCanonical = `http://${expectedProxyHost}:${listenPort}`;
  const withSlash = `${normalizedPrefix}/`;
  const withoutSlash = normalizedPrefix;

  const scan = scanServeConfigTree(
    serveStatusJson,
    { servePort, listenPort, expectedHostPort, withSlash, withoutSlash },
    true,
  );
  if (!scan.ok) return scan;

  const tcp = isPlainObject(serveStatusJson.TCP) ? serveStatusJson.TCP[String(servePort)] : null;
  if (!isPlainObject(tcp) || tcp.HTTPS !== true || tcp.HTTP === true || Boolean(tcp.TCPForward)) {
    return { ok: false, reason: "tailscale_serve_https_not_active" };
  }

  const web = isPlainObject(serveStatusJson.Web) ? serveStatusJson.Web : {};
  let targetWeb = null;
  for (const [key, value] of Object.entries(web)) {
    if (key.toLowerCase() === expectedHostPort) {
      targetWeb = value;
      break;
    }
  }
  if (!isPlainObject(targetWeb?.Handlers)) {
    return { ok: false, reason: "tailscale_serve_host_missing" };
  }

  const handlers = targetWeb.Handlers;
  const hWithSlash = Object.hasOwn(handlers, withSlash) ? handlers[withSlash] : undefined;
  const hWithoutSlash = Object.hasOwn(handlers, withoutSlash) ? handlers[withoutSlash] : undefined;
  if (hWithSlash === undefined && hWithoutSlash === undefined) {
    return { ok: false, reason: "tailscale_serve_path_missing" };
  }
  if (
    hWithSlash !== undefined &&
    hWithoutSlash !== undefined &&
    hWithSlash?.Proxy !== hWithoutSlash?.Proxy
  ) {
    return { ok: false, reason: "tailscale_serve_path_ambiguous" };
  }

  const handler = hWithSlash ?? hWithoutSlash;
  if (
    !isPlainObject(handler) ||
    typeof handler.Proxy !== "string" ||
    handler.Path !== undefined ||
    handler.Text !== undefined
  ) {
    return { ok: false, reason: "tailscale_serve_handler_invalid" };
  }

  const parsedTarget = normalizeExactProxyTarget(handler.Proxy);
  if (!parsedTarget || parsedTarget.canonical !== expectedProxyCanonical) {
    return { ok: false, reason: "tailscale_serve_proxy_mismatch" };
  }

  return {
    ok: true,
    expectedHostPort,
    expectedHostHeader,
    expectedProxyCanonical,
  };
}

export function extractRawHeaderPairs(rawHeaders) {
  const pairs = [];
  if (!Array.isArray(rawHeaders)) return pairs;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    pairs.push([String(rawHeaders[i]), String(rawHeaders[i + 1])]);
  }
  return pairs;
}

export function validateIncomingTailscaleRequest({
  remoteAddress,
  rawHeaderPairs,
  tailscaleState,
  config,
}) {
  if (!isLoopbackAddress(remoteAddress)) {
    return { ok: false, status: 403, reason: "non_loopback_peer" };
  }

  const seenSingle = new Map();
  for (const [rawName, rawValue] of rawHeaderPairs) {
    const name = rawName.toLowerCase();
    if (name === "tailscale-funnel-request") {
      return { ok: false, status: 403, reason: "funnel_header_rejected" };
    }
    if (UNTRUSTED_PROXY_HEADERS.has(name)) {
      return { ok: false, status: 403, reason: "untrusted_proxy_header" };
    }
    if (isForbiddenPeerHeader(name)) {
      return { ok: false, status: 400, reason: "forbidden_peer_header" };
    }
    if (SINGLE_REQUEST_HEADERS.has(name)) {
      if (seenSingle.has(name)) {
        return { ok: false, status: 400, reason: "duplicate_sensitive_header" };
      }
      seenSingle.set(name, rawValue);
    }
  }

  const proto = seenSingle.get("x-forwarded-proto")?.trim().toLowerCase();
  if (proto !== "https") {
    return { ok: false, status: 403, reason: "invalid_forwarded_proto" };
  }

  const expectedHost = tailscaleState.expectedHostHeader;
  const forwardedHost = seenSingle.get("x-forwarded-host")?.trim().toLowerCase();
  if (!forwardedHost || forwardedHost !== expectedHost) {
    return { ok: false, status: 403, reason: "invalid_forwarded_host" };
  }

  const hostHeader = seenSingle.get("host")?.trim().toLowerCase();
  if (!hostHeader || hostHeader !== expectedHost) {
    return { ok: false, status: 403, reason: "invalid_host_header" };
  }

  const headersInfo = seenSingle.get("tailscale-headers-info")?.trim();
  if (headersInfo !== EXPECTED_TAILSCALE_HEADERS_INFO) {
    return { ok: false, status: 403, reason: "invalid_tailscale_headers_info" };
  }

  const userLoginRaw = seenSingle.get("tailscale-user-login")?.trim() ?? "";
  if (!TAILSCALE_LOGIN_RE.test(userLoginRaw)) {
    return { ok: false, status: 403, reason: "missing_tailscale_identity" };
  }
  const userLogin = userLoginRaw.toLowerCase();

  const xff = seenSingle.get("x-forwarded-for");
  if (xff === undefined) {
    return { ok: false, status: 403, reason: "missing_forwarded_for" };
  }
  const normalizedXff = normalizeTailscaleIp(xff);
  if (!normalizedXff) {
    return { ok: false, status: 403, reason: "invalid_forwarded_for" };
  }

  const expectedPeerLogin = tailscaleState.onlinePeerLoginByIp.get(normalizedXff);
  if (!expectedPeerLogin) {
    return {
      ok: false,
      status: 403,
      reason: "unknown_or_offline_tailnet_peer",
      retryWithFreshStatus: true,
    };
  }
  if (expectedPeerLogin !== userLogin) {
    return {
      ok: false,
      status: 403,
      reason: "tailscale_identity_ip_mismatch",
      retryWithFreshStatus: true,
    };
  }

  if (Array.isArray(config.allowedTailscaleLogins) && config.allowedTailscaleLogins.length > 0) {
    const matched = config.allowedTailscaleLogins.some(
      (allowed) => allowed.toLowerCase() === expectedPeerLogin,
    );
    if (!matched) {
      return { ok: false, status: 403, reason: "tailscale_login_not_allowed" };
    }
  }

  return { ok: true };
}

function defaultExecFile(cmd, args) {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve({ status: typeof error.code === "number" ? error.code : 1, stdout: "" });
          return;
        }
        resolve({ status: 0, stdout: stdout ?? "" });
      },
    );
  });
}

export function createTailscaleVerifier({
  cliPath,
  servePort,
  servePath,
  listenHost,
  listenPort,
  expectedTailnet,
  cacheMs = 5000,
  now = () => Date.now(),
  execFileFn = defaultExecFile,
}) {
  let cachedResult = null;
  let cachedAtMs = -Infinity;
  let lastForceRefreshMs = -Infinity;
  let inflight = null;

  async function runCheck() {
    if (typeof cliPath !== "string" || cliPath.length === 0) {
      return { ok: false, reason: "tailscale_cli_missing" };
    }

    const [statusOut, serveOut] = await Promise.all([
      execFileFn(cliPath, ["status", "--json"]),
      execFileFn(cliPath, ["serve", "status", "--json"]),
    ]);

    if (!statusOut || statusOut.status !== 0) {
      return { ok: false, reason: "tailscale_status_command_failed" };
    }
    if (!serveOut || serveOut.status !== 0) {
      return { ok: false, reason: "tailscale_serve_command_failed" };
    }

    let statusJson;
    let serveJson;
    try {
      statusJson = JSON.parse(statusOut.stdout);
    } catch {
      return { ok: false, reason: "tailscale_status_invalid_json" };
    }
    try {
      serveJson = JSON.parse(serveOut.stdout);
    } catch {
      return { ok: false, reason: "tailscale_serve_invalid_json" };
    }

    const statusCheck = validateTailscaleStatus(statusJson, { expectedTailnet });
    if (!statusCheck.ok) return statusCheck;

    const serveCheck = validateTailscaleServeStatus(serveJson, {
      selfDnsName: statusCheck.selfDnsName,
      servePort,
      servePath,
      listenHost,
      listenPort,
    });
    if (!serveCheck.ok) return serveCheck;

    return {
      ok: true,
      selfDnsName: statusCheck.selfDnsName,
      selfLoginName: statusCheck.selfLoginName,
      onlinePeerLoginByIp: statusCheck.onlinePeerLoginByIp,
      tailnetSuffix: statusCheck.tailnetSuffix,
      expectedHostPort: serveCheck.expectedHostPort,
      expectedHostHeader: serveCheck.expectedHostHeader,
      expectedProxyCanonical: serveCheck.expectedProxyCanonical,
    };
  }

  return {
    async verify(options) {
      const forceRefresh = options?.forceRefresh === true;
      const currentMs = now();
      const cacheFresh = cachedResult !== null && cacheMs > 0 && currentMs - cachedAtMs < cacheMs;

      if (cacheFresh && !forceRefresh) {
        return cachedResult;
      }
      if (
        forceRefresh &&
        cachedResult !== null &&
        currentMs - lastForceRefreshMs < FORCE_REFRESH_COOLDOWN_MS
      ) {
        return cachedResult;
      }
      if (forceRefresh) {
        lastForceRefreshMs = currentMs;
      }

      if (!inflight) {
        inflight = runCheck()
          .then((result) => {
            cachedResult = result;
            cachedAtMs = now();
            return result;
          })
          .catch(() => ({ ok: false, reason: "tailscale_check_error" }))
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
    clearCache() {
      cachedResult = null;
      cachedAtMs = -Infinity;
      lastForceRefreshMs = -Infinity;
    },
  };
}
