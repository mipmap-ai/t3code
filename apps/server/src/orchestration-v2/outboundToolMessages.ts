import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { SEND_TO_USER_TOOL_NAME, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import { field } from "./unknownField.ts";

type DynamicTool = Pick<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "toolName" | "input" | "output"
>;

export function isThreadRead(toolName: string | null, input?: unknown): boolean {
  if (resolveT3McpToolId(toolName) === "t3_thread_read") return true;
  if (toolName !== "execute") return false;
  const code = field(input, "code");
  return typeof code === "string" && code.includes("t3_thread_read");
}

/** An empty list identifies a message call whose arguments must stay hidden. */
export function outboundToolMessages(item: DynamicTool): ReadonlyArray<string> | undefined {
  const name = resolveT3McpToolId(item.toolName);
  const sent = sentMessageFromToolItem(item);
  // Code Mode can expose the call in its script before returning the nested tool result.
  if (item.toolName === "execute") {
    if (sent !== undefined) return [sent];
    const code = field(item.input, "code");
    if (typeof code === "string" && /send_to_user|t3_bots_notify/.test(code)) return [];
    return undefined;
  }
  if (
    name !== SEND_TO_USER_TOOL_NAME &&
    name !== "t3_bots_notify" &&
    !/(?:^|[.:/_])send_message_to_user_async$/.test(item.toolName ?? "")
  )
    return undefined;

  const message = field(item.input, "message") ?? field(field(item.input, "args"), "message");
  const messages = typeof message === "string" && message.trim() !== "" ? [message] : [];
  if (sent !== undefined && sent !== message) messages.push(sent);
  return messages;
}
