// Ultra: the review Bot's own MCP server. T3's main server is pre-approved, so Auto would never
// see a call to it; this one is not, which is what makes Auto review the send.
import type { ResolvedMcpServer } from "@t3tools/contracts";

export const FORWARDED_SEND_MCP_PATH = "/mcp/forwarded";
export const FORWARDED_SEND_MCP_SERVER_NAME = "ultra-forwarded";
export const FORWARDED_SEND_TOOL = "send_to_thread";
/** Only Claude has an Auto that reviews the call and an adapter that asks before a turn ends. */
export const FORWARDED_SEND_DRIVER = "claudeAgent";

export const forwardedSendMcpServer = (credential: {
  readonly endpoint: string;
  readonly authorizationHeader: string;
}): ResolvedMcpServer => ({
  name: FORWARDED_SEND_MCP_SERVER_NAME,
  transport: {
    type: "http",
    url: `${credential.endpoint}/forwarded`,
    headers: [{ name: "Authorization", value: credential.authorizationHeader, sensitive: true }],
  },
});
