import { OrchestratorMcpFailure } from "@t3tools/contracts";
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
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
