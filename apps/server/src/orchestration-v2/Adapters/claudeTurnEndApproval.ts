// Ultra: holds a Claude turn open on its Stop hook until the user answers what the turn left
// undecided. Claude's Auto denies a call without asking anyone, so the refusal is caught here.
import type {
  ElicitationRequest,
  ElicitationResult,
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
} from "@anthropic-ai/claude-agent-sdk";
import type { MessageId, ThreadId } from "@t3tools/contracts";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpTurnEndApproval } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";

/** Claude Code ends a hook after ten minutes by default; a card's own expiry is shorter than this. */
const STOP_HOOK_TIMEOUT_SECONDS = 25 * 60 * 60;

export interface ClaudeTurnEndApprovalHooks {
  readonly Stop: Array<HookCallbackMatcher>;
  readonly PermissionDenied: Array<HookCallbackMatcher>;
}

export const claudeTurnEndApprovalHooks = <E>(input: {
  readonly approval: McpTurnEndApproval;
  readonly threadId: ThreadId;
  readonly serverName: string;
  readonly mcpSessions: McpProviderSessions["Service"];
  readonly activeMessageId: Effect.Effect<MessageId | undefined>;
  /** Shows the approval card T3's own tools use, and waits for its answer. */
  readonly ask: (
    request: ElicitationRequest,
    options: { readonly signal: AbortSignal; readonly requestId: string },
  ) => Effect.Effect<ElicitationResult, E>;
  readonly run: <A, Err>(effect: Effect.Effect<A, Err>) => Promise<A>;
}): ClaudeTurnEndApprovalHooks => {
  const onPermissionDenied: HookCallback = (hook) =>
    input.run(
      Effect.gen(function* () {
        const messageId = yield* input.activeMessageId;
        if (messageId !== undefined && hook.hook_event_name === "PermissionDenied") {
          yield* input.approval.toolDenied({
            messageId,
            toolName: hook.tool_name,
            reason: hook.reason,
          });
        }
        return {};
      }),
    );

  const onStop: HookCallback = (_hook, _toolUseId, { signal }) =>
    input.run(
      Effect.gen(function* () {
        const messageId = yield* input.activeMessageId;
        if (messageId === undefined) return {};
        const pending = yield* input.approval.pending(messageId);
        if (pending === undefined) return {};
        const answer = yield* Effect.acquireUseRelease(
          input.mcpSessions.recordApprovalRequest(input.threadId, { message: pending.prompt }),
          (id) =>
            input.ask(
              {
                serverName: input.serverName,
                message: pending.prompt,
                mode: "form",
                requestedSchema: { type: "object", properties: {} },
              },
              {
                signal: AbortSignal.any([signal, AbortSignal.timeout(pending.expiresInMs)]),
                requestId: id,
              },
            ),
          (id) => input.mcpSessions.forgetApprovalRequest(input.threadId, id),
        ).pipe(
          Effect.map(({ action }) => action),
          // A card that could not be shown, or a turn cut short, is not an answer.
          Effect.catchCause((cause) =>
            Effect.logWarning("A turn-end approval was not answered.", { cause }).pipe(
              Effect.as("cancel" as const),
            ),
          ),
          Effect.onInterrupt(() => pending.decide("cancel")),
        );
        const note = yield* pending.decide(
          answer === "accept" ? "approve" : answer === "decline" ? "deny" : "cancel",
        );
        return (
          note === undefined ? {} : { decision: "block", reason: note }
        ) satisfies HookJSONOutput;
      }),
    );

  return {
    Stop: [{ hooks: [onStop], timeout: STOP_HOOK_TIMEOUT_SECONDS }],
    PermissionDenied: [{ hooks: [onPermissionDenied] }],
  };
};
