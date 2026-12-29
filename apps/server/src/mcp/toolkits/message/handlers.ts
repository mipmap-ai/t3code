import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { makeBotTelemetry } from "../../../bots/BotTelemetry.ts";
import { checkOutboundMessage } from "../../../orchestration-v2/completionGate.ts";
import { UltraPush } from "../../../relay/UltraPush.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const requireAllowedMessage = Effect.fn("MessageToolkit.requireAllowedMessage")(function* (
  caller: McpInvocationContext.McpThreadCaller,
  message: string,
) {
  if (!(yield* checkOutboundMessage(caller.threadId, message, caller.providerSessionId))) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The host withheld this message because it could not verify completion.",
    });
  }
});

const handlers = {
  watch_outcome: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "watch_outcome",
      );
      const push = yield* UltraPush;
      if (scope.thread.subagent || !(yield* push.watch(scope.thread.threadId, input.watch))) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Outcome watches need a running top-level thread and a configured Ultra push host.",
        });
      }
      return { watching: input.watch !== null };
    }),
  ),
  t3_bots_notify: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "t3_bots_notify",
      );
      if (scope.thread.subagent) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Bot notifications can only be sent from a top-level thread.",
        });
      }
      yield* requireAllowedMessage(scope.thread, input.message);
      const push = yield* UltraPush;
      return yield* push.notifyBot(scope.thread.threadId, input);
    }),
  ),
  t3_bots_report_outcome: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "t3_bots_report_outcome",
      );
      const telemetry = yield* makeBotTelemetry;
      const recorded =
        !scope.thread.subagent &&
        (yield* telemetry.reportOutcome(scope.thread.threadId, input.reason).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not record a Bot's reported outcome", { cause }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Could not record the outcome. Carry on without it.",
              }),
          ),
        ));
      if (!recorded) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Only a Bot's own top-level thread has an outcome to report. Carry on.",
        });
      }
      return { recorded };
    }),
  ),
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "send_to_user",
      );
      yield* requireAllowedMessage(scope.thread, input.message);
      return { sentMessage: input.message, message: "Shown to the user. Don't repeat it." };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
