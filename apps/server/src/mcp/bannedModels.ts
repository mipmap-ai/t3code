import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ModelRoutingService } from "../modelRouting/service.ts";

/**
 * Refuses a model the user banned. Every MCP path that picks a model for new work calls this. A person
 * using the app never does, nor does a message to a thread that exists: a person may have picked its model.
 * A server without model routing refuses nothing.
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
