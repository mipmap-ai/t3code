import * as Effect from "effect/Effect";

import * as BotManagementService from "../../../bots/BotManagementService.ts";
import { BOT_MANAGE_READ_ACTIONS } from "../../../bots/BotSchemas.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotsToolkit } from "./tools.ts";

const isReadAction = (action: string): action is (typeof BOT_MANAGE_READ_ACTIONS)[number] =>
  (BOT_MANAGE_READ_ACTIONS as ReadonlyArray<string>).includes(action);

const handlers = {
  t3_bots_find: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* BotManagementService.BotManagementService;
      return yield* service.find(scope, input);
    }),
  ),
  t3_bots_manage: McpToolAccess.either(
    (input) => isReadAction(input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* BotManagementService.BotManagementService;
        return yield* service.manage(scope, input);
      }),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* BotManagementService.BotManagementService;
        return yield* service.manage(scope, input);
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof BotsToolkit.tools>;

export const layer = McpToolAccess.toLayer(BotsToolkit, handlers);
