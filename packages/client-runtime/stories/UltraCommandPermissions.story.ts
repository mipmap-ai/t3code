import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Commands } = Story;

describe("Spec: Ultra Command Permissions", () => {
  it.effect("changing Bots, Picks and feedback cards takes operating threads on that host", () => {
    const target = Commands.host("target", { label: "Target Host" });
    const other = Commands.host("other", { label: "Other Host" });
    const methods = [
      WS_METHODS.botsPatchConfig,
      WS_METHODS.botsMutate,
      WS_METHODS.agentFeedbackAnswerRequest,
      WS_METHODS.picksAnswer,
      WS_METHODS.picksComplete,
      WS_METHODS.picksDelete,
    ] as const;

    return Story.make({ name: "ultra-permissions-operate-scope", hosts: [target, other] })(
      Commands.connect(target),
      Commands.connect(other),
      Commands.grant(other, []),
      ...methods.flatMap((method) => [
        Commands.grant(target, [AuthOrchestrationReadScope]),
        Commands.expectDenied(target, method, {
          requiredPermission: AuthOrchestrationOperateScope,
        }),
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectAllowed(target, method, { memoized: true }),
        Commands.expectDenied(other, method),
      ]),
      // The host enforces the Fleet read itself; the client never withholds it.
      Commands.expectAllowed(other, WS_METHODS.botsFleet),
    );
  });
});
