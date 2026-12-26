import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { UltraPush } from "../../../relay/UltraPush.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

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
      const push = yield* UltraPush;
      return yield* push.notifyBot(scope.thread.threadId, input);
    }),
  ),
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
