import type { RunAttemptId, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { completionPolicyEnabled } from "../provider/completionPolicy.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { CompletionPolicy, CompletionPolicyInput } from "../provider/completionPolicy.ts";
import { outboundToolMessages } from "./outboundToolMessages.ts";

interface ActiveGate {
  readonly sessionId: string;
  readonly attemptId: RunAttemptId;
  readonly check: (text: string) => Effect.Effect<boolean>;
  readonly cancel: Effect.Effect<void>;
}

// MCP calls run independently of the provider event consumer. Only that consumer
// can register a trusted task, and its finalizer revokes the binding.
const gates = Context.Reference<Map<ThreadId, ActiveGate>>("t3/completion/active", {
  defaultValue: () => new Map(),
});

export const checkOutboundMessage = Effect.fn("CompletionGate.checkOutboundMessage")(function* (
  threadId: ThreadId,
  text: string,
  sessionId: string,
) {
  const active = (yield* gates).get(threadId);
  if (!active) return !(yield* completionPolicyEnabled);
  return active.sessionId === sessionId && (yield* active.check(text));
});

export const cancelCompletionCheck = Effect.fn("CompletionGate.cancel")(function* (
  threadId: ThreadId,
  attemptId: RunAttemptId | null,
) {
  const active = (yield* gates).get(threadId);
  if (active && active.attemptId === attemptId) yield* active.cancel;
});

export function carriesReply(event: ProviderAdapterEvent) {
  if (event.type === "message.updated") return event.message.role === "assistant";
  if (event.type === "subagent.updated") return true;
  if (event.type !== "turn_item.updated") return false;
  const item = event.turnItem;
  return (
    item.type === "assistant_message" ||
    item.type === "notification" ||
    item.type === "subagent" ||
    (item.type === "dynamic_tool" && outboundToolMessages(item) !== undefined)
  );
}

export const makeCompletionGate = Effect.fn("CompletionGate.make")(function* (input: {
  readonly threadId: ThreadId;
  readonly attemptId: RunAttemptId;
  readonly sessionId: string;
  readonly policy: CompletionPolicy;
  readonly context: Omit<CompletionPolicyInput, "task" | "text"> | undefined;
  readonly loadTask: (() => Effect.Effect<string | undefined>) | undefined;
  readonly current: Effect.Effect<boolean>;
}) {
  const registry = yield* gates;
  const cancelled = yield* Deferred.make<void>();
  const lock = yield* Semaphore.make(1);
  const approved = new Map<string, string>();
  let withheld = false;
  let sequence = 0;
  const check = Effect.fn("CompletionGate.check")(function* (text: string, key?: string) {
    if (!input.context || !input.loadTask || (yield* Deferred.isDone(cancelled))) return false;
    const task = yield* input.loadTask();
    if (task === undefined || !(yield* input.current)) return false;
    const id = key ?? String(sequence++);
    // Check the exact transcript that would be visible, including earlier
    // segments across tools. A rejected draft never becomes part of a retry.
    const proposed = new Map(approved).set(id, text);
    const decision = yield* Effect.raceFirst(
      input.policy({ ...input.context, task, text: [...proposed.values()].join("\n\n") }),
      Deferred.await(cancelled).pipe(Effect.as("withhold" as const)),
    );
    if (
      decision === "withhold" ||
      (yield* Deferred.isDone(cancelled)) ||
      !(yield* input.current) ||
      (yield* input.loadTask()) !== task
    )
      return false;
    approved.set(id, text);
    return true;
  }, lock.withPermits(1));
  const active = {
    sessionId: input.sessionId,
    attemptId: input.attemptId,
    check: (text: string) =>
      check(text).pipe(
        Effect.tap((allowed) =>
          Effect.sync(() => {
            withheld = !allowed;
          }),
        ),
      ),
    cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
  };
  const close = Effect.gen(function* () {
    if (registry.get(input.threadId) === active) registry.delete(input.threadId);
    yield* active.cancel;
  });
  const open = Effect.gen(function* () {
    const previous = registry.get(input.threadId);
    registry.set(input.threadId, active);
    if (previous) yield* previous.cancel;
  });

  // The two snapshots of one reply normally arrive back-to-back. Never reuse
  // a verdict across intervening work or for a different revision of the text.
  let mirror: { key: string; text: string; type: string; allowed: boolean } | undefined;
  const filter = Effect.fnUntraced(function* (
    event: ProviderAdapterEvent,
    failureItemOrdinal: number,
  ): Effect.fn.Return<ProviderAdapterEvent | undefined> {
    const previous = mirror;
    mirror = undefined;
    const item = event.type === "turn_item.updated" ? event.turnItem : undefined;
    const message =
      event.type === "message.updated" && event.message.role === "assistant"
        ? event.message
        : item?.type === "assistant_message"
          ? item
          : undefined;
    if (message) {
      if (message.streaming) {
        if (message.threadId === input.threadId && message.text.trim()) withheld = true;
        return undefined;
      }
      const key = `message:${message.threadId.length}:${message.threadId}:${"messageId" in message ? message.messageId : message.id}`;
      const text = message.text;
      let allowed;
      if (
        previous &&
        previous.key === key &&
        previous.text === text &&
        previous.type !== event.type
      ) {
        allowed = previous.allowed;
      } else {
        allowed = yield* check(text, key);
        mirror = { key, text, type: event.type, allowed };
      }
      if (message.threadId === input.threadId && text.trim()) withheld = !allowed;
      return allowed ? event : undefined;
    }
    if (item?.type === "notification") {
      // Stop-hook feedback and background reports can quote the original answer.
      const text = [item.title, item.summary, item.detail].filter(Boolean).join("\n\n");
      return (yield* check(text, "notification:" + item.id)) ? event : undefined;
    }
    if (event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool") {
      const tool = event.turnItem;
      const messages = outboundToolMessages(tool);
      if (!messages) return event;
      if (
        messages.length === 0 ||
        tool.status !== "completed" ||
        !(yield* Effect.forEach(messages, (text) => check(text))).every(Boolean)
      ) {
        if (tool.status === "completed") withheld = true;
        return { ...event, turnItem: { ...tool, title: null, input: null, output: null } };
      }
    }
    if (event.type === "subagent.updated") {
      const { progress, ...child } = event.subagent;
      const text = [progress, child.result].filter(Boolean).join("\n\n");
      if (text && !(yield* check(text, "child:" + child.id))) {
        return {
          ...event,
          subagent: {
            ...child,
            result: null,
            title: null,
            status: child.status === "completed" ? "failed" : child.status,
          },
        };
      }
    }
    if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
      const { progress, ...child } = event.turnItem;
      const text = [progress, child.result].filter(Boolean).join("\n\n");
      if (text && !(yield* check(text, "child:" + child.subagentId))) {
        return {
          ...event,
          turnItem: {
            ...child,
            result: null,
            title: null,
            status: child.status === "completed" ? "failed" : child.status,
          },
        };
      }
    }
    if (
      event.type === "turn.terminal" &&
      event.status === "completed" &&
      (withheld || (event.reason && !(yield* check(event.reason))))
    ) {
      const { reason: _reason, ...terminal } = event;
      return {
        ...terminal,
        status: "failed",
        failureItemOrdinal,
        failure: makeProviderFailure({
          message: "The host withheld the reply because completion could not be verified.",
          retryable: false,
        }),
      };
    }
    return event;
  });
  return { open, close, filter };
});
