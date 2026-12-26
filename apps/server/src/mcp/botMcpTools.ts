// Ultra: Bots a user exposes as MCP tools, served at /mcp/bots to the agents T3 runs.
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

export const BOT_MCP_PATH = "/mcp/bots";
/** The server name sessions see; reserved so a user's own server can't take it. */
export const ULTRA_BOTS_MCP_SERVER_NAME = "ultra-bots";

/**
 * Providers that reach `/mcp/bots` with the session's bearer kept inside T3's own process tree.
 * OpenCode can run as an outside server, and Muse and Pi have no tested path, so they get none.
 * Session injection and the endpoint both read this, so they can't disagree.
 */
const SUPPORTED_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "acpRegistry",
  "fx",
  "kiro",
]);

export const isBotMcpDriverSupported = (driver: ProviderDriverKind | string): boolean =>
  SUPPORTED_DRIVERS.has(driver);

/** The `/mcp/bots` entry for a session, addressed like the gateway's routed servers. */
export const botMcpServer = (credential: {
  readonly endpoint: string;
  readonly authorizationHeader: string;
}): ResolvedMcpServer => ({
  name: ULTRA_BOTS_MCP_SERVER_NAME,
  transport: {
    type: "http",
    url: `${credential.endpoint}/bots`,
    headers: [{ name: "Authorization", value: credential.authorizationHeader, sensitive: true }],
  },
});
