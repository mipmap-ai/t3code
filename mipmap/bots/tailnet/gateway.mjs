#!/usr/bin/env node
import * as NodeBuffer from "node:buffer";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { CONFIG_PATH_ENV_VAR, DEFAULT_CONFIG_PATH, loadGatewayConfig } from "./config.mjs";
import {
  buildSignedEnvelope,
  generateNonceHex,
  normalizeAndValidateInnerRoute,
  routeCategoryForPath,
  sanitizeHeadersForEnvelope,
} from "./envelope.mjs";
import {
  createTailscaleVerifier,
  extractRawHeaderPairs,
  isLoopbackAddress,
  validateIncomingTailscaleRequest,
} from "./tailscale.mjs";

const MAX_RAW_URL_BYTES = 5120;
const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;
const RESPONSE_STRIPPED_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "set-cookie",
  "location",
  "content-encoding",
  "content-length",
  "etag",
  "last-modified",
  "content-md5",
  "accept-ranges",
]);

function defaultLogger(entry) {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(NodeBuffer.Buffer.byteLength(body)),
    ...extraHeaders,
  });
  res.end(body);
}

function splitRawRequestUrl(rawUrl) {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    NodeBuffer.Buffer.byteLength(rawUrl) > MAX_RAW_URL_BYTES ||
    !rawUrl.startsWith("/") ||
    rawUrl.startsWith("//") ||
    /[\r\n\0]/.test(rawUrl)
  ) {
    return null;
  }
  const hashIdx = rawUrl.indexOf("#");
  if (hashIdx !== -1) return null;
  const queryIdx = rawUrl.indexOf("?");
  if (queryIdx === -1) {
    return { rawPath: rawUrl, rawQuery: "" };
  }
  return {
    rawPath: rawUrl.slice(0, queryIdx),
    rawQuery: rawUrl.slice(queryIdx + 1),
  };
}

function readBoundedNodeBody(req, maxBytes) {
  return new Promise((resolve) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
        req.resume();
        resolve({ ok: false, status: declared > maxBytes ? 413 : 400 });
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = NodeBuffer.Buffer.isBuffer(chunk) ? chunk : NodeBuffer.Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        finish({ ok: false, status: 413 });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      finish({
        ok: true,
        bytes:
          chunks.length > 0 ? NodeBuffer.Buffer.concat(chunks, total) : NodeBuffer.Buffer.alloc(0),
      });
    });

    req.on("error", () => {
      finish({ ok: false, status: 400 });
    });

    req.on("aborted", () => {
      finish({ ok: false, status: 400 });
    });
  });
}

async function readBoundedResponseBytes(response, maxBytes) {
  if (!response.body) return { ok: true, bytes: NodeBuffer.Buffer.alloc(0) };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "upstream_response_too_large" };
      }
      chunks.push(NodeBuffer.Buffer.from(value));
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: "upstream_stream_error" };
  }
  return {
    ok: true,
    bytes: chunks.length > 0 ? NodeBuffer.Buffer.concat(chunks, total) : NodeBuffer.Buffer.alloc(0),
  };
}

export function createGatewayServer({
  config,
  verifier,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  nonceFn = () => generateNonceHex(16),
  logger = defaultLogger,
}) {
  if (config.listenHost !== "127.0.0.1" && config.listenHost !== "::1") {
    throw new Error("Gateway must bind only to a loopback address.");
  }

  let activeListenPort = config.listenPort;
  const activeVerifier =
    verifier ??
    createTailscaleVerifier({
      cliPath: config.tailscaleCli,
      servePort: config.servePort,
      servePath: config.servePath,
      listenHost: config.listenHost,
      listenPort: config.listenPort,
      expectedTailnet: config.expectedTailnet,
      cacheMs: config.statusCacheMs,
      now,
    });

  function logEvent(event, details = {}) {
    try {
      logger({
        ts: new Date(now()).toISOString(),
        event,
        gatewayId: config.gatewayId,
        ...details,
      });
    } catch {
      // Never allow logging failures to break request handling.
    }
  }

  async function handleRequest(req, res) {
    const method = (req.method ?? "GET").toUpperCase();
    const remoteAddress = req.socket?.remoteAddress ?? "";
    let category = "unknown";

    if (!isLoopbackAddress(remoteAddress)) {
      logEvent("rejected", { method, category, status: 403, reason: "non_loopback_peer" });
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    const parsedUrl = splitRawRequestUrl(req.url ?? "");
    if (!parsedUrl) {
      logEvent("rejected", { method, category, status: 400, reason: "invalid_url" });
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    let tailscaleState = await activeVerifier.verify();
    if (!tailscaleState.ok) {
      logEvent("rejected", {
        method,
        category,
        status: 503,
        reason: tailscaleState.reason,
      });
      sendJson(res, 503, { error: "tailscale_unavailable" });
      return;
    }

    const rawHeaderPairs = extractRawHeaderPairs(req.rawHeaders);
    let identityCheck = validateIncomingTailscaleRequest({
      remoteAddress,
      rawHeaderPairs,
      tailscaleState,
      config,
    });
    if (!identityCheck.ok && identityCheck.retryWithFreshStatus) {
      tailscaleState = await activeVerifier.verify({ forceRefresh: true });
      if (!tailscaleState.ok) {
        logEvent("rejected", {
          method,
          category,
          status: 503,
          reason: tailscaleState.reason,
        });
        sendJson(res, 503, { error: "tailscale_unavailable" });
        return;
      }
      identityCheck = validateIncomingTailscaleRequest({
        remoteAddress,
        rawHeaderPairs,
        tailscaleState,
        config,
      });
    }

    if (!identityCheck.ok) {
      logEvent("rejected", {
        method,
        category,
        status: identityCheck.status,
        reason: identityCheck.reason,
      });
      sendJson(res, identityCheck.status, {
        error: identityCheck.status === 400 ? "bad_request" : "forbidden",
      });
      return;
    }

    const route = normalizeAndValidateInnerRoute({
      rawPath: parsedUrl.rawPath,
      rawQuery: parsedUrl.rawQuery,
      method,
      servePath: config.servePath,
    });
    category = routeCategoryForPath(route);
    if (!route.ok) {
      const extraHeaders = route.allow ? { allow: route.allow } : undefined;
      logEvent("rejected", {
        method,
        category,
        status: route.status,
        reason: route.reason,
      });
      sendJson(
        res,
        route.status,
        {
          error:
            route.status === 405
              ? "method_not_allowed"
              : route.status === 400
                ? "bad_request"
                : "not_found",
        },
        extraHeaders,
      );
      return;
    }

    const sanitizedHeaders = sanitizeHeadersForEnvelope(rawHeaderPairs, route.routeKind);
    if (!sanitizedHeaders.ok) {
      logEvent("rejected", {
        method,
        category,
        status: 400,
        reason: sanitizedHeaders.reason,
      });
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    const bodyRead = await readBoundedNodeBody(req, route.maxBodyBytes);
    if (!bodyRead.ok) {
      logEvent("rejected", {
        method,
        category,
        status: bodyRead.status,
        reason: bodyRead.status === 413 ? "body_too_large" : "body_read_failed",
      });
      sendJson(res, bodyRead.status, {
        error: bodyRead.status === 413 ? "body_too_large" : "bad_request",
      });
      return;
    }

    let envelope;
    try {
      envelope = buildSignedEnvelope({
        transportPath: config.transportPath,
        gatewayId: config.gatewayId,
        gatewaySecret: config.gatewaySecret,
        timestampMs: now(),
        nonce: nonceFn(),
        method: route.method,
        path: route.path,
        query: route.query,
        headers: sanitizedHeaders.headers,
        bodyBytes: bodyRead.bytes,
      });
    } catch {
      logEvent("rejected", {
        method,
        category,
        status: 400,
        reason: "envelope_build_failed",
      });
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    const outboundHeaders = { ...envelope.headers };
    if (config.cfAccessClientId && config.cfAccessClientSecret) {
      outboundHeaders["CF-Access-Client-Id"] = config.cfAccessClientId;
      outboundHeaders["CF-Access-Client-Secret"] = config.cfAccessClientSecret;
    }

    let upstreamResponse;
    try {
      upstreamResponse = await fetchImpl(`${config.workerOrigin}${config.transportPath}`, {
        method: "POST",
        headers: outboundHeaders,
        body: envelope.bodyBytes,
        redirect: "manual",
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch {
      logEvent("upstream_error", {
        method,
        category,
        status: 502,
        reason: "upstream_fetch_failed",
      });
      sendJson(res, 502, { error: "bad_gateway" });
      return;
    }

    if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
      logEvent("upstream_error", {
        method,
        category,
        status: 502,
        reason: "upstream_redirect_rejected",
      });
      sendJson(res, 502, { error: "bad_gateway" });
      return;
    }

    const responseBody = await readBoundedResponseBytes(
      upstreamResponse,
      MAX_UPSTREAM_RESPONSE_BYTES,
    );
    if (!responseBody.ok) {
      logEvent("upstream_error", {
        method,
        category,
        status: 502,
        reason: responseBody.reason,
      });
      sendJson(res, 502, { error: "bad_gateway" });
      return;
    }

    const outHeaders = {
      "cache-control": "no-store",
      "content-length": String(responseBody.bytes.byteLength),
    };
    for (const [name, value] of upstreamResponse.headers.entries()) {
      const lower = name.toLowerCase();
      if (
        RESPONSE_STRIPPED_HEADERS.has(lower) ||
        lower === "cache-control" ||
        lower.startsWith("x-ultra-tailnet-")
      ) {
        continue;
      }
      outHeaders[lower] = value;
    }

    logEvent("forwarded", {
      method,
      category,
      status: upstreamResponse.status,
    });
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(upstreamResponse.status, outHeaders);
      res.end(responseBody.bytes);
    }
  }

  const server = NodeHttp.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      logEvent("internal_error", {
        method: (req.method ?? "GET").toUpperCase(),
        category: "unknown",
        status: 502,
        reason: "unhandled_request_error",
      });
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 502, { error: "bad_gateway" });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;

  return {
    server,
    verifier: activeVerifier,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.listenPort, config.listenHost, () => {
          server.off("error", reject);
          const addr = server.address();
          activeListenPort = typeof addr === "object" && addr ? addr.port : config.listenPort;
          logEvent("listening", {
            listenHost: config.listenHost,
            listenPort: activeListenPort,
            servePort: config.servePort,
          });
          resolve({ host: config.listenHost, port: activeListenPort });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function parseCliArgs(argv) {
  let configPath = process.env[CONFIG_PATH_ENV_VAR] || DEFAULT_CONFIG_PATH;
  let checkOnly = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--config") {
      const next = argv[i + 1];
      if (!next) throw new Error("--config requires a file path.");
      configPath = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { configPath, checkOnly, help };
}

async function runCli() {
  const { configPath, checkOnly, help } = parseCliArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(
      [
        "Ultra Bots Tailnet Gateway (loopback-only)",
        "",
        "Usage:",
        "  node mipmap/bots/tailnet/gateway.mjs [--config <mode-0600-json>] [--check]",
        "",
        "Environment:",
        `  ${CONFIG_PATH_ENV_VAR}  Path to mode-0600 gateway config (default: ${DEFAULT_CONFIG_PATH})`,
        "  ULTRA_BOTS_TAILSCALE_BIN          Override absolute path to Tailscale CLI binary",
        "",
      ].join("\n"),
    );
    return;
  }

  let config;
  try {
    config = loadGatewayConfig(configPath);
  } catch (error) {
    defaultLogger({
      ts: new Date().toISOString(),
      event: "config_error",
      reason: error instanceof Error ? error.message : "invalid_config",
    });
    process.exitCode = 1;
    return;
  }

  const verifier = createTailscaleVerifier({
    cliPath: config.tailscaleCli,
    servePort: config.servePort,
    servePath: config.servePath,
    listenHost: config.listenHost,
    listenPort: config.listenPort,
    expectedTailnet: config.expectedTailnet,
    cacheMs: config.statusCacheMs,
  });

  if (checkOnly) {
    const status = await verifier.verify({ forceRefresh: true });
    if (!status.ok) {
      defaultLogger({
        ts: new Date().toISOString(),
        event: "check_failed",
        gatewayId: config.gatewayId,
        reason: status.reason,
      });
      process.exitCode = 1;
      return;
    }
    defaultLogger({
      ts: new Date().toISOString(),
      event: "check_ok",
      gatewayId: config.gatewayId,
      servePort: config.servePort,
      listenHost: config.listenHost,
      listenPort: config.listenPort,
    });
    return;
  }

  const initial = await verifier.verify({ forceRefresh: true });
  if (!initial.ok) {
    defaultLogger({
      ts: new Date().toISOString(),
      event: "startup_tailscale_not_ready",
      gatewayId: config.gatewayId,
      reason: initial.reason,
    });
  }

  const gateway = createGatewayServer({ config, verifier });
  await gateway.listen();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    defaultLogger({
      ts: new Date().toISOString(),
      event: "shutdown",
      gatewayId: config.gatewayId,
      signal,
    });
    await gateway.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

const isDirectExecution =
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli().catch(() => {
    defaultLogger({
      ts: new Date().toISOString(),
      event: "fatal_error",
      reason: "unhandled_gateway_error",
    });
    process.exitCode = 1;
  });
}
