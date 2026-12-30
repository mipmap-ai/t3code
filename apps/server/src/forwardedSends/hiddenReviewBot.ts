// Ultra: keeps the review Bot and its thread out of every T3 tool other agents and clients call.
// The Bot's thread holds refused messages and why they were refused, and is the user's to read.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import type { ForwardedSendStore } from "./ForwardedSendStore.ts";

const removed: unique symbol = Symbol("removed");

/** `value` without the list entries about a hidden id. `removed` when what is left is about one. */
const prune = (value: unknown, hidden: ReadonlySet<string>): unknown => {
  if (typeof value === "string") return hidden.has(value) ? removed : value;
  if (Array.isArray(value)) {
    return value.map((item) => prune(item, hidden)).filter((item) => item !== removed);
  }
  if (typeof value !== "object" || value === null) return value;
  const kept: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    const next = hidden.has(key) ? removed : prune(field, hidden);
    if (next === removed) return removed;
    kept[key] = next;
  }
  return kept;
};

/** Thread ids are long enough to find inside other text, such as a link. A Bot's id may not be. */
const mentions = (value: unknown, hidden: ReadonlySet<string>): boolean => {
  const text = JSON.stringify(value) ?? "";
  return [...hidden].some((id) => text.includes(id) || text.includes(encodeURIComponent(id)));
};

/** Tools trim the ids they are given, so a padded one still names the Bot. */
const names = (value: unknown, id: string): boolean =>
  (typeof value === "string" && value.trim() === id) ||
  (typeof value === "object" &&
    value !== null &&
    Object.values(value).some((field) => names(field, id)));

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isCallToolResult = Schema.is(McpSchema.CallToolResult);

const refusal = (code: string, message: string) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code, message }) }],
  });
const notFound = () => refusal("thread_not_found", "The requested thread or Bot was not found.");

/**
 * Prose that merely mentions the id stays: it is some other thread's own text. Only entries and
 * results that are about the hidden Bot go.
 */
const withoutHidden = <A>(
  result: A,
  hidden: ReadonlySet<string>,
  threadIds: ReadonlySet<string>,
): A | McpSchema.CallToolResult => {
  if (!isCallToolResult(result) || !mentions([result.content, result.structuredContent], hidden)) {
    return result;
  }
  const structuredContent = prune(result.structuredContent, hidden);
  if (structuredContent === removed) return notFound();
  const content: Array<(typeof result.content)[number]> = [];
  for (const block of result.content) {
    if (block.type !== "text" || !mentions(block.text, hidden)) {
      content.push(block);
      continue;
    }
    const parsed = decodeJson(block.text);
    if (Option.isNone(parsed)) {
      if (mentions(block.text, threadIds)) return notFound();
      content.push(block);
      continue;
    }
    const kept = prune(parsed.value, hidden);
    if (kept === removed) return notFound();
    content.push({ ...block, text: JSON.stringify(kept) });
  }
  return new McpSchema.CallToolResult({
    ...result,
    content,
    ...(result.structuredContent === undefined ? {} : { structuredContent }),
  });
};

/** Runs a tool call for its caller, who learns nothing of the Bot unless the caller is the Bot. */
export const hidingReviewBot = Effect.fn("hiddenReviewBot.hidingReviewBot")(function* <A, E, R>(
  store: ForwardedSendStore["Service"],
  payload: unknown,
  call: Effect.Effect<A, E, R>,
) {
  const read = yield* Effect.result(store.hidden);
  if (read._tag === "Failure") {
    return refusal("orchestration_error", "The request could not be checked. Try again.");
  }
  const { botId, threadIds } = read.success;
  const scope = Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext));
  if (scope?.thread !== undefined && threadIds.has(scope.thread.threadId)) return yield* call;
  if (mentions(payload, threadIds) || (botId !== undefined && names(payload, botId))) {
    return notFound();
  }
  const result = yield* call;
  // A review may have started its thread while the call ran.
  const after = yield* Effect.result(store.hidden);
  if (after._tag === "Failure") {
    return refusal(
      "orchestration_error",
      "The call ran, but its result could not be checked. Look at its effect before trying again.",
    );
  }
  const now = after.success;
  const hidden = new Set(now.botId === undefined ? now.threadIds : [now.botId, ...now.threadIds]);
  return withoutHidden(result, hidden, now.threadIds);
});
