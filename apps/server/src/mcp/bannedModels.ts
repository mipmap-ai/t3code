import { type ModelSelection, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ModelRoutingService } from "../modelRouting/service.ts";

/**
 * Refuses a model the user banned. Every MCP path that picks a model or puts one to work calls this;
 * a person using the app never does. A server without model routing refuses nothing.
 */
export const bannedModelRefusal = Effect.map(
  Effect.serviceOption(ModelRoutingService),
  (routing) =>
    (selection: ModelSelection): Effect.Effect<void, OrchestratorMcpFailure> =>
      Option.isNone(routing)
        ? Effect.void
        : routing.value
            .banRefusal(selection)
            .pipe(
              Effect.flatMap((message) =>
                message === null
                  ? Effect.void
                  : Effect.fail(new OrchestratorMcpFailure({ code: "model_unavailable", message })),
              ),
            ),
);
