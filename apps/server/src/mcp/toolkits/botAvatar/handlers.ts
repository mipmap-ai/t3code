import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  BOT_AVATAR_CLIPS,
  ScheduledTaskError,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as BotAvatarService from "../../../bots/BotAvatarService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotAvatarToolkit, type BotAvatarToolInput, type BotAvatarToolResult } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

function nextStep(
  bot: UltraBot,
  action: BotAvatarToolInput["action"],
  hostAnimation: boolean,
): string {
  const draft = bot.avatarDraft;
  if (draft?.prepared && draft.prepared.option === draft.selected)
    return "The preview is ready. Wait for the user to confirm before applying the selected option.";
  if (draft?.selected !== undefined)
    return hostAnimation
      ? `Call apply with option ${draft.selected}; the host animates only that character.`
      : `Animate only option ${draft.selected}, starting from that exact tile: transparent animated WebP clips (idle, work, found, reply) and a transparent cut-out still. Upload each with t3_attachment_prepare_upload, then call apply with option ${draft.selected}, still and clips. With no video generator, apply with clips {} and say motion is pending.`;
  if (draft)
    return "The four options are shown above the composer in the thread that proposed them. Ask which one (1-4) the user wants or what to change; propose again to refine, reusing attachmentIds to keep options.";
  if (action === "apply")
    return bot.avatar && Object.keys(bot.avatar.clips).length > 0
      ? "Saved. The composer plays these clips while the Bot works and replies; missing ones show the still."
      : "Saved as a still. Propose and apply again with clips to animate it.";
  if (action === "reset") return "Reset to the default avatar.";
  return "No options pending. Propose four stills to start.";
}

function present(
  bot: UltraBot,
  action: BotAvatarToolInput["action"],
  hostGeneration: boolean,
  hostAnimation: boolean,
): BotAvatarToolResult {
  const draft = bot.avatarDraft;
  return {
    botId: bot.id,
    botName: bot.name,
    hostGeneration,
    hostAnimation,
    ...(draft
      ? {
          draft: {
            description: draft.description,
            ...(draft.threadId ? { threadId: draft.threadId } : {}),
            ...(draft.selected ? { selected: draft.selected } : {}),
            options: draft.options.map((attachmentId, index) => ({
              option: index + 1,
              attachmentId,
            })),
          },
        }
      : {}),
    ...(bot.avatar
      ? {
          avatar: {
            description: bot.avatar.description,
            clips: BOT_AVATAR_CLIPS.filter((clip) => bot.avatar?.clips[clip] !== undefined),
          },
        }
      : {}),
    next: nextStep(bot, action, hostAnimation),
  };
}

const isTaskError = Schema.is(ScheduledTaskError);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const handle = Effect.fn("BotAvatar.handle")(
  function* (input: BotAvatarToolInput) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const avatars = yield* BotAvatarService.BotAvatarService;
    const threadId = scope.thread?.threadId;
    const botId =
      input.botId ?? (threadId === undefined ? undefined : yield* avatars.ownerOf(threadId));
    if (botId === undefined)
      return yield* invalid("Pass botId from t3_bots_find; this thread does not belong to a Bot.");
    const chosen = input.option;
    const needsOption = () => invalid(`${input.action} needs option (1-4).`);
    let bot: UltraBot;
    switch (input.action) {
      case "status":
        bot = yield* avatars.load(botId);
        break;
      case "propose":
        if (input.description === undefined)
          return yield* invalid("propose needs the description.");
        if (input.images)
          bot = yield* avatars.change(botId, {
            action: "propose",
            description: input.description,
            images: input.images,
            background: input.background,
            ...(threadId ? { threadId } : {}),
          });
        else if (avatars.hostGeneration)
          bot = yield* avatars.proposeGenerated(botId, input.description, threadId);
        else
          return yield* invalid(
            "This host has no avatar generator. Generate a 2x2 sheet, split it into four images, upload each with t3_attachment_prepare_upload, and pass their attachmentIds as images.",
          );
        break;
      case "select":
        if (chosen === undefined) return yield* needsOption();
        bot = yield* avatars.change(botId, { action: "select", option: chosen });
        break;
      case "apply":
        if (chosen === undefined) return yield* needsOption();
        bot =
          input.clips === undefined && input.still === undefined && avatars.hostAnimation
            ? yield* avatars.applyGenerated(botId, chosen)
            : yield* avatars.change(botId, {
                action: "apply",
                option: chosen,
                ...(input.still ? { still: input.still } : {}),
                ...(input.clips ? { clips: input.clips } : {}),
              });
        break;
      case "discard":
      case "reset":
        bot = yield* avatars.change(botId, { action: input.action });
        break;
    }
    return present(bot, input.action, avatars.hostGeneration, avatars.hostAnimation);
  },
  Effect.mapError((cause) =>
    isTaskError(cause)
      ? invalid(cause.message)
      : isMcpFailure(cause)
        ? cause
        : invalid("Could not update the avatar."),
  ),
);

export const layer = McpToolAccess.toLayer(BotAvatarToolkit, {
  t3_bot_avatar: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads(handle),
    McpToolAccess.writes(handle),
  ),
} satisfies McpToolAccess.Handlers<typeof BotAvatarToolkit.tools>);
