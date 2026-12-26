import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  BOT_AVATAR_CLIPS,
  BOT_AVATAR_OPTION_COUNT,
  UltraBotAvatarClips,
} from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotAvatarService from "../../../bots/BotAvatarService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const BOT_AVATAR_TOOL_NAME = "t3_bot_avatar" as const;

const Option = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BOT_AVATAR_OPTION_COUNT }));

export const BotAvatarToolInput = Schema.Struct({
  action: Schema.Literals(["status", "propose", "select", "apply", "discard", "reset"]),
  botId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "From t3_bots_find. Omit inside the Bot's own chat or run thread.",
    }),
  ),
  description: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
      description: "propose: the character as the user described it.",
    }),
  ),
  background: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "propose: upload id of a matching square scene without the character. Supply alongside manually uploaded images.",
    }),
  ),
  images: Schema.optional(
    Schema.Array(TrimmedNonEmptyString)
      .check(
        Schema.isMinLength(BOT_AVATAR_OPTION_COUNT),
        Schema.isMaxLength(BOT_AVATAR_OPTION_COUNT),
      )
      .annotate({
        description:
          "propose: four stills in reading order (a 2x2 sheet split top-left, top-right, bottom-left, bottom-right), WebP/PNG/JPEG up to 2 MB, a backdrop is fine. Each is an attachmentId from t3_attachment_prepare_upload, or a current option's attachmentId to keep it. Omit to have the host generate them (hostGeneration).",
      }),
  ),
  option: Schema.optional(
    Option.annotate({ description: "select/apply: the chosen option, 1-4." }),
  ),
  still: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "apply: upload id of the chosen option cut out on transparency (WebP with alpha). Omit to use the option itself.",
    }),
  ),
  clips: Schema.optional(
    UltraBotAvatarClips.annotate({
      description:
        "apply: upload ids of animated WebP clips with alpha (up to 4 MB each) whose first frame is the chosen option. Omit to have the host animate it (hostAnimation); {} saves the still alone.",
    }),
  ),
});
export type BotAvatarToolInput = typeof BotAvatarToolInput.Type;

export const BotAvatarToolResult = Schema.Struct({
  botId: TrimmedNonEmptyString,
  botName: Schema.String,
  hostGeneration: Schema.Boolean,
  hostAnimation: Schema.Boolean,
  draft: Schema.optional(
    Schema.Struct({
      description: Schema.String,
      threadId: Schema.optional(ThreadId),
      selected: Schema.optional(Schema.Int),
      options: Schema.Array(Schema.Struct({ option: Schema.Int, attachmentId: Schema.String })),
    }),
  ),
  avatar: Schema.optional(
    Schema.Struct({
      description: Schema.String,
      clips: Schema.Array(Schema.Literals(BOT_AVATAR_CLIPS)),
    }),
  ),
  next: Schema.String,
});
export type BotAvatarToolResult = typeof BotAvatarToolResult.Type;

const BotAvatarTool = Tool.make(BOT_AVATAR_TOOL_NAME, {
  description:
    "Design a saved Bot's composer avatar. propose shows four stills above the composer in this thread; the user picks or edits in chat (propose again). select records the pick; animate only that still, then apply saves it with idle/work/found/reply/queue clips. discard drops the options; reset restores the default avatar. Upload files with t3_attachment_prepare_upload first.",
  parameters: BotAvatarToolInput,
  success: BotAvatarToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotAvatarService.BotAvatarService,
  ],
})
  .annotate(Tool.Title, "Design a Bot avatar")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, false);

export const BotAvatarToolkit = Toolkit.make(BotAvatarTool);
