import type { RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import {
  completionPolicyEnabled,
  type CompletionPolicy,
  type CompletionPolicyInput,
} from "../provider/completionPolicy.ts";
import { observedEdit, type CompletionActivityTracker } from "./completionContext.ts";
import { carriesArtifact, filterArtifact } from "./completionArtifacts.ts";
import { isThreadRead, outboundToolMessages } from "./outboundToolMessages.ts";

interface ActiveGate {
  readonly sessionId: string;
  readonly attemptId: RunAttemptId;
  readonly markMutation?: (() => void) | undefined;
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
  return sessionId.length > 0 && active.sessionId === sessionId && (yield* active.check(text));
});

export const recordCompletionMutation = Effect.fn("CompletionGate.recordMutation")(function* (
  threadId: ThreadId,
  sessionId: string,
) {
  const active = (yield* gates).get(threadId);
  if (sessionId && active?.sessionId === sessionId) active.markMutation?.();
});

export const cancelCompletionCheck = Effect.fn("CompletionGate.cancel")(function* (
  threadId: ThreadId,
  attemptId: RunAttemptId | null,
) {
  const active = (yield* gates).get(threadId);
  if (active && active.attemptId === attemptId) yield* active.cancel;
});

export function carriesReply(event: ProviderAdapterEvent) {
  if (carriesArtifact(event)) return true;
  if (event.type === "message.updated") return event.message.role === "assistant";
  if (event.type === "subagent.updated") return true;
  if (event.type !== "turn_item.updated") return false;
  const item = event.turnItem;
  return (
    item.type === "assistant_message" ||
    item.type === "notification" ||
    item.type === "subagent" ||
    (item.type === "dynamic_tool" &&
      (isThreadRead(item.toolName, item.input) || outboundToolMessages(item) !== undefined))
  );
}

// A late session update can settle a child without a run available to check its prose.
export function withoutReply(event: ProviderAdapterEvent): ProviderAdapterEvent | undefined {
  if (event.type === "subagent.updated") {
    const { progress: _progress, ...child } = event.subagent;
    return { ...event, subagent: { ...child, title: null, result: null } };
  }
  if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
    const { progress: _progress, ...child } = event.turnItem;
    return { ...event, turnItem: { ...child, title: null, result: null } };
  }
  if (event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool") {
    return { ...event, turnItem: { ...event.turnItem, title: null, input: null, output: null } };
  }
  return undefined;
}

export const makeCompletionGate = Effect.fn("CompletionGate.make")(function* (input: {
  readonly threadId: ThreadId;
  readonly attemptId: RunAttemptId;
  readonly sessionId: string;
  readonly policy: CompletionPolicy;
  readonly isSavedBotRun?: Effect.Effect<boolean> | undefined;
  readonly context: Omit<CompletionPolicyInput, "task" | "text"> | undefined;
  readonly completionActivity?: CompletionActivityTracker | undefined;
  readonly loadTask: (() => Effect.Effect<string | undefined>) | undefined;
  readonly current: Effect.Effect<boolean>;
}) {
  const registry = yield* gates;
  const cancelled = yield* Deferred.make<void>();
  const lock = yield* Semaphore.make(1);
  const approved = new Map<string, string>();
  let withheld = false;
  let sequence = 0;
  const tracker = input.completionActivity;
  let mirror: { key: string; text: string; type: string; allowed: boolean } | undefined;
  const markMutation =
    tracker &&
    (() => {
      tracker.markMutation();
      mirror = undefined;
    });
  const check = Effect.fn("CompletionGate.check")(function* (text: string, key?: string) {
    if (yield* Deferred.isDone(cancelled)) return false;
    // Keep session binding and cancellation for Bot sends, but never submit
    // their reports to the coding policy.
    if (input.isSavedBotRun && (yield* input.isSavedBotRun)) {
      return (yield* input.current) && !(yield* Deferred.isDone(cancelled));
    }
    if (!input.context || !input.loadTask) return false;
    let task = yield* input.loadTask();
    let activity = tracker && (yield* tracker.read);
    const id = key ?? String(sequence++);
    // Check the exact transcript that would be visible, including earlier
    // segments across tools. A rejected draft never becomes part of a retry.
    const proposed = new Map(approved).set(id, text);
    const transcript = [...proposed.values()].join("\n\n");
    // A steer or mutation can arrive while the policy runs. Recheck once,
    // then fail closed if the context is still changing.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (task === undefined || !(yield* input.current)) return false;
      const decision = yield* Effect.raceFirst(
        input.policy({ ...input.context, task, text: transcript, ...(activity && { activity }) }),
        Deferred.await(cancelled).pipe(Effect.as("withhold" as const)),
      );
      if ((yield* Deferred.isDone(cancelled)) || !(yield* input.current)) return false;
      const latest = yield* input.loadTask();
      const nextActivity = tracker && (yield* tracker.read);
      if (task === latest && activity === nextActivity) {
        if (decision === "withhold") return false;
        approved.set(id, text);
        return true;
      }
      task = latest;
      activity = nextActivity;
    }
    return false;
  }, lock.withPermits(1));
  const active = {
    sessionId: input.sessionId,
    markMutation,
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
  const unbind = Effect.sync(() => {
    if (registry.get(input.threadId) === active) registry.delete(input.threadId);
  });
  const close = Effect.gen(function* () {
    yield* unbind;
    yield* active.cancel;
  });
  const open = Effect.gen(function* () {
    const previous = registry.get(input.threadId);
    registry.set(input.threadId, active);
    if (previous) yield* previous.cancel;
  });

  // The two snapshots of one reply normally arrive back-to-back. Never reuse
  // a verdict across intervening work or for a different revision of the text.
  const checkPair = Effect.fnUntraced(function* (key: string, text: string, type: string) {
    const previous = mirror;
    mirror = undefined;
    if (previous && previous.key === key && previous.text === text && previous.type !== type) {
      return previous.allowed;
    }
    const allowed = yield* check(text, key);
    mirror = { key, text, type, allowed };
    return allowed;
  });

  const filter = Effect.fnUntraced(function* (
    event: ProviderAdapterEvent,
    failureItemOrdinal: number,
  ): Effect.fn.Return<ProviderAdapterEvent | undefined> {
    const item = event.type === "turn_item.updated" ? event.turnItem : undefined;
    if (markMutation && item && observedEdit(item)) markMutation();
    const message =
      event.type === "message.updated" && event.message.role === "assistant"
        ? event.message
        : item?.type === "assistant_message"
          ? item
          : undefined;
    if (message) {
      if (message.streaming) {
        mirror = undefined;
        if (message.threadId === input.threadId && message.text.trim()) withheld = true;
        return undefined;
      }
      const key = `message:${message.threadId.length}:${message.threadId}:${"messageId" in message ? message.messageId : message.id}`;
      const text = message.text;
      const allowed = yield* checkPair(key, text, event.type);
      if (message.threadId === input.threadId && text.trim()) withheld = !allowed;
      return allowed ? event : undefined;
    }
    const child =
      event.type === "subagent.updated"
        ? event.subagent
        : item?.type === "subagent"
          ? item
          : undefined;
    if (child) {
      const text = [child.title, child.progress, child.result].filter(Boolean).join("\n\n");
      const key = "child:" + ("subagentId" in child ? child.subagentId : child.id);
      if (!text) mirror = undefined;
      if (text && !(yield* checkPair(key, text, event.type))) return withoutReply(event);
      return event;
    }
    if (carriesArtifact(event)) {
      const checked = yield* filterArtifact(event, (text, key) => checkPair(key, text, event.type));
      if (
        (event.type === "plan.updated" && event.plan.kind === "proposed_plan") ||
        (item?.type === "proposed_plan" && !item.streaming)
      )
        withheld = !checked;
      return checked;
    }
    mirror = undefined;
    if (item?.type === "notification") {
      // Stop-hook feedback and background reports can quote the original answer.
      const text = [item.title, item.summary, item.detail].filter(Boolean).join("\n\n");
      return (yield* check(text, "notification:" + item.id)) ? event : undefined;
    }
    if (event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool") {
      const tool = event.turnItem;
      // The caller may read another host's history, but that host may have no policy.
      if (isThreadRead(tool.toolName, tool.input)) return withoutReply(event);
      const messages = outboundToolMessages(tool);
      if (!messages) return event;
      if (tool.status !== "completed") return withoutReply(event);
      const allowed =
        messages.length > 0 &&
        (yield* Effect.forEach(messages, (text) => check(text))).every(Boolean);
      if (messages.length > 0) withheld = !allowed;
      if (tool.toolName !== "execute") return allowed ? event : withoutReply(event);

      // Code Mode can return a page alongside a message. Keep only checked
      // fields, since the script and remaining output may echo a denied send.
      const page = htmlRenderFromToolItem(tool);
      const showPage = page && (yield* check(page.title));
      if (!allowed && !showPage) return withoutReply(event);
      return {
        ...event,
        turnItem: {
          ...tool,
          title: null,
          input: null,
          output: {
            ...(allowed && { sentMessage: messages[0] }),
            ...(showPage && { htmlRender: page }),
          },
        },
      };
    }
    if (event.type === "turn.terminal") yield* unbind;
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
        childTurnsContinue: true,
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
