import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DEFAULT_SERVE_PATH,
  DEFAULT_TRANSPORT_PATH,
  hasOnlyKeys,
  isPlainObject,
  isValidGatewayId,
  isValidSecret,
  normalizeServePathPrefix,
  resolveTransportPath,
} from "./envelope.mjs";
import { normalizeTailnetSuffix } from "./tailscale.mjs";

export const DEFAULT_CONFIG_PATH = NodePath.join(
  NodeOS.homedir(),
  ".config",
  "ultra-bots",
  "tailnet-gateway.json",
);
export const CONFIG_PATH_ENV_VAR = "ULTRA_BOTS_TAILNET_GATEWAY_CONFIG";
export const TAILSCALE_BIN_ENV_VAR = "ULTRA_BOTS_TAILSCALE_BIN";

export const DEFAULT_LISTEN_HOST = "127.0.0.1";
export const DEFAULT_LISTEN_PORT = 3786;
export const DEFAULT_SERVE_PORT = 9443;
export const DEFAULT_STATUS_CACHE_MS = 5000;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;

const MAX_CONFIG_BYTES = 16 * 1024;
const ALLOWED_LISTEN_HOSTS = new Set(["127.0.0.1", "::1"]);
const CF_ACCESS_VALUE_RE = /^[!-~]{8,512}$/;
const LOGIN_RE = /^[^\s,\p{Cc}\p{Cs}]{1,256}$/u;
const DEFAULT_TAILSCALE_CLI_CANDIDATES = [
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/usr/bin/tailscale",
];

const CONFIG_KEYS = new Set([
  "workerOrigin",
  "transportPath",
  "gatewayId",
  "gatewaySecret",
  "listenHost",
  "listenPort",
  "servePort",
  "servePath",
  "tailscaleCli",
  "allowedTailscaleLogins",
  "expectedTailnet",
  "statusCacheMs",
  "upstreamTimeoutMs",
  "cfAccessClientId",
  "cfAccessClientSecret",
]);

function isExecutableFile(filePath) {
  try {
    const st = NodeFS.statSync(filePath);
    if (!st.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function discoverTailscaleCli() {
  for (const candidate of DEFAULT_TAILSCALE_CLI_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function validateWorkerOrigin(rawOrigin, allowHttpOriginForTest) {
  if (typeof rawOrigin !== "string") return null;
  const trimmed = rawOrigin.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocolOk =
    parsed.protocol === "https:" ||
    (allowHttpOriginForTest === true && parsed.protocol === "http:");
  if (
    !protocolOk ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    return null;
  }
  return parsed.origin;
}

function assertSafeConfigParents(configPath) {
  const parentDir = NodePath.dirname(configPath);
  const parentStat = NodeFS.lstatSync(parentDir);
  if (!parentStat.isDirectory()) {
    throw new Error("Config parent is not a directory.");
  }
  const parentWritableByOthers = (parentStat.mode & 0o022) !== 0;
  const parentSticky = (parentStat.mode & 0o1000) !== 0;
  if (parentWritableByOthers && !parentSticky) {
    throw new Error("Config parent directory has unsafe group/other write permissions.");
  }
}

export function readMode0600JsonFile(configPath) {
  if (typeof configPath !== "string" || configPath.trim().length === 0) {
    throw new Error("Config path is required.");
  }
  const resolved = NodePath.resolve(configPath);
  assertSafeConfigParents(resolved);

  let before;
  try {
    before = NodeFS.lstatSync(resolved);
  } catch (err) {
    throw new Error("Config file could not be inspected.", { cause: err });
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error("Config path must be a regular file (symlinks are rejected).");
  }

  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = NodeFS.openSync(resolved, openFlags);
  } catch (err) {
    throw new Error("Config file could not be opened safely (symlink or permission error).", {
      cause: err,
    });
  }

  try {
    const info = NodeFS.fstatSync(fd);
    const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      (currentUid !== null && info.uid !== currentUid) ||
      (info.mode & 0o077) !== 0 ||
      info.size <= 0 ||
      info.size > MAX_CONFIG_BYTES
    ) {
      throw new Error("Config file failed ownership, mode-0600, size, or TOCTOU verification.");
    }

    const buffer = Buffer.allocUnsafe(info.size);
    let bytesReadTotal = 0;
    while (bytesReadTotal < info.size) {
      const read = NodeFS.readSync(
        fd,
        buffer,
        bytesReadTotal,
        info.size - bytesReadTotal,
        bytesReadTotal,
      );
      if (read <= 0) break;
      bytesReadTotal += read;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, bytesReadTotal),
    );
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Config file failed")) throw err;
    throw new Error("Config file is not valid UTF-8 JSON.", { cause: err });
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function validateGatewayConfigObject(parsed, options) {
  if (!isPlainObject(parsed) || !hasOnlyKeys(parsed, CONFIG_KEYS)) {
    throw new Error("Gateway config must be a JSON object with only recognized keys.");
  }

  const workerOrigin = validateWorkerOrigin(
    parsed.workerOrigin,
    options?.allowHttpOriginForTest === true,
  );
  if (!workerOrigin) {
    throw new Error("Gateway config workerOrigin must be a valid HTTPS origin without a path.");
  }

  const transportPath = resolveTransportPath(parsed.transportPath ?? DEFAULT_TRANSPORT_PATH);
  if (!transportPath) {
    throw new Error("Gateway config transportPath is invalid.");
  }

  if (!isValidGatewayId(parsed.gatewayId)) {
    throw new Error("Gateway config gatewayId is invalid.");
  }

  if (!isValidSecret(parsed.gatewaySecret)) {
    throw new Error("Gateway config gatewaySecret must be 32..512 printable ASCII characters.");
  }

  const expectedTailnet = normalizeTailnetSuffix(parsed.expectedTailnet);
  if (!expectedTailnet) {
    throw new Error(
      "Gateway config expectedTailnet is required and must be a valid .ts.net DNS suffix.",
    );
  }

  const listenHost = parsed.listenHost ?? DEFAULT_LISTEN_HOST;
  if (typeof listenHost !== "string" || !ALLOWED_LISTEN_HOSTS.has(listenHost)) {
    throw new Error("Gateway config listenHost must be loopback (127.0.0.1 or ::1).");
  }

  const listenPort = parsed.listenPort ?? DEFAULT_LISTEN_PORT;
  const minPort = options?.allowEphemeralPortForTest === true ? 0 : 1024;
  if (!Number.isInteger(listenPort) || listenPort < minPort || listenPort > 65535) {
    throw new Error(`Gateway config listenPort must be an integer in ${minPort}..65535.`);
  }

  const servePort = parsed.servePort ?? DEFAULT_SERVE_PORT;
  if (!Number.isInteger(servePort) || servePort < 1 || servePort > 65535) {
    throw new Error("Gateway config servePort must be an integer in 1..65535.");
  }

  const servePathPrefix = normalizeServePathPrefix(parsed.servePath ?? DEFAULT_SERVE_PATH);
  if (!servePathPrefix) {
    throw new Error("Gateway config servePath is invalid.");
  }
  const servePath = `${servePathPrefix}/`;

  const envCli = options?.env?.[TAILSCALE_BIN_ENV_VAR] ?? process.env[TAILSCALE_BIN_ENV_VAR];
  const rawTailscaleCli =
    parsed.tailscaleCli ?? (typeof envCli === "string" && envCli.trim() ? envCli.trim() : null);
  let tailscaleCli;
  if (rawTailscaleCli !== null) {
    if (
      typeof rawTailscaleCli !== "string" ||
      !NodePath.isAbsolute(rawTailscaleCli) ||
      /[\0\r\n]/.test(rawTailscaleCli)
    ) {
      throw new Error("Gateway config tailscaleCli must be an absolute path.");
    }
    if (options?.skipCliAccessCheck !== true && !isExecutableFile(rawTailscaleCli)) {
      throw new Error("Gateway config tailscaleCli does not point to an executable file.");
    }
    tailscaleCli = rawTailscaleCli;
  } else {
    tailscaleCli =
      options?.skipCliAccessCheck === true ? "/usr/local/bin/tailscale" : discoverTailscaleCli();
    if (!tailscaleCli) {
      throw new Error(
        "Tailscale CLI not found; set tailscaleCli in config or ULTRA_BOTS_TAILSCALE_BIN.",
      );
    }
  }

  let allowedTailscaleLogins = null;
  if (parsed.allowedTailscaleLogins !== undefined) {
    if (
      !Array.isArray(parsed.allowedTailscaleLogins) ||
      parsed.allowedTailscaleLogins.length === 0 ||
      parsed.allowedTailscaleLogins.length > 64 ||
      !parsed.allowedTailscaleLogins.every(
        (item) => typeof item === "string" && LOGIN_RE.test(item),
      )
    ) {
      throw new Error(
        "Gateway config allowedTailscaleLogins must be a non-empty list of valid logins.",
      );
    }
    allowedTailscaleLogins = parsed.allowedTailscaleLogins.map((item) => item.trim());
  }

  const statusCacheMs = parsed.statusCacheMs ?? DEFAULT_STATUS_CACHE_MS;
  if (!Number.isInteger(statusCacheMs) || statusCacheMs < 0 || statusCacheMs > 30_000) {
    throw new Error("Gateway config statusCacheMs must be an integer in 0..30000.");
  }

  const upstreamTimeoutMs = parsed.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  if (
    !Number.isInteger(upstreamTimeoutMs) ||
    upstreamTimeoutMs < 1000 ||
    upstreamTimeoutMs > 60_000
  ) {
    throw new Error("Gateway config upstreamTimeoutMs must be an integer in 1000..60000.");
  }

  const hasCfId = parsed.cfAccessClientId !== undefined;
  const hasCfSecret = parsed.cfAccessClientSecret !== undefined;
  let cfAccessClientId = null;
  let cfAccessClientSecret = null;
  if (hasCfId || hasCfSecret) {
    if (
      !hasCfId ||
      !hasCfSecret ||
      typeof parsed.cfAccessClientId !== "string" ||
      typeof parsed.cfAccessClientSecret !== "string" ||
      !CF_ACCESS_VALUE_RE.test(parsed.cfAccessClientId) ||
      !CF_ACCESS_VALUE_RE.test(parsed.cfAccessClientSecret)
    ) {
      throw new Error(
        "Gateway config cfAccessClientId and cfAccessClientSecret must both be valid printable ASCII strings.",
      );
    }
    cfAccessClientId = parsed.cfAccessClientId;
    cfAccessClientSecret = parsed.cfAccessClientSecret;
  }

  return Object.freeze({
    workerOrigin,
    transportPath,
    gatewayId: parsed.gatewayId,
    gatewaySecret: parsed.gatewaySecret,
    listenHost,
    listenPort,
    servePort,
    servePath,
    tailscaleCli,
    allowedTailscaleLogins,
    expectedTailnet,
    statusCacheMs,
    upstreamTimeoutMs,
    cfAccessClientId,
    cfAccessClientSecret,
  });
}

export function loadGatewayConfig(configPath, options) {
  const parsed = readMode0600JsonFile(configPath);
  return validateGatewayConfigObject(parsed, options);
}
