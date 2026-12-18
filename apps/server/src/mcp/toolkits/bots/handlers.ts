import * as Effect from "effect/Effect";

import * as BotManagementService from "../../../bots/BotManagementService.ts";
import { BOT_MANAGE_READ_ACTIONS } from "../../../bots/BotSchemas.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotsToolkit } from "./tools.ts";

const isReadAction = (action: string): action is (typeof BOT_MANAGE_READ_ACTIONS)[number] =>
  (BOT_MANAGE_READ_ACTIONS as ReadonlyArray<string>).includes(action);

const preflight = (
  service: BotManagementService.BotManagementService["Service"],
  kind: "find" | "manage",
) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => service.preflightRemote(scope, kind)),
  );

export const layer = McpToolAccess.toLayer(
  BotsToolkit,
  Effect.gen(function* () {
    const service = yield* BotManagementService.BotManagementService;
    return {
      t3_bots_find: McpToolAccess.beforeForwarding(
        McpToolAccess.reads((input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            return yield* service.find(scope, input);
          }),
        ),
        () => preflight(service, "find"),
      ),
      t3_bots_manage: McpToolAccess.beforeForwarding(
        McpToolAccess.either(
          (input) => isReadAction(input.action),
          McpToolAccess.reads((input) =>
            Effect.gen(function* () {
              const scope = yield* McpInvocationContext.McpInvocationContext;
              return yield* service.manage(scope, input);
            }),
          ),
          McpToolAccess.writes((input) =>
            Effect.gen(function* () {
              const scope = yield* McpInvocationContext.McpInvocationContext;
              return yield* service.manage(scope, input);
            }),
          ),
        ),
        () => preflight(service, "manage"),
      ),
    } satisfies McpToolAccess.Handlers<typeof BotsToolkit.tools>;
  }),
);
