import {
  BOT_AVATAR_CLIPS,
  type BotAvatarChange,
  type UltraBot,
  type UltraBotAvatarClips,
} from "@t3tools/contracts";

import { checkWebpContainer } from "./avatarWebp.ts";

/** Attachment id namespace for avatar files. Only ids in it are ever deleted by avatar changes. */
export const BOT_AVATAR_ATTACHMENT_SEGMENT = "bot_avatar";
export const BOT_AVATAR_MAX_STILL_BYTES = 2 * 1024 * 1024;
export const BOT_AVATAR_MAX_CLIP_BYTES = 4 * 1024 * 1024;

export type AvatarImageKind = "option" | "still" | "clip";
export type AvatarImageCheck =
  | { readonly ok: true; readonly extension: "webp" | "png" | "jpg" }
  | { readonly ok: false; readonly reason: "unsupported" | "opaque" | "not_animated" };

/**
 * Options are previews and may sit on a backdrop. The saved still and clips are drawn over the
 * portal's scenery, so they must be WebP with alpha: a single frame for the still (reduced motion
 * shows it), an animation for each clip.
 */
export function checkAvatarImage(bytes: Uint8Array, kind: AvatarImageKind): AvatarImageCheck {
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (kind === "option") {
    if (bytes.length >= 12 && tag(0) === "RIFF" && tag(8) === "WEBP")
      return { ok: true, extension: "webp" };
    if (bytes[0] === 0x89 && tag(1).startsWith("PNG")) return { ok: true, extension: "png" };
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
      return { ok: true, extension: "jpg" };
    return { ok: false, reason: "unsupported" };
  }
  const result = checkWebpContainer(bytes, kind === "clip");
  return result === "ok"
    ? { ok: true, extension: "webp" }
    : { ok: false, reason: result === "not_webp" ? "unsupported" : result };
}

export function avatarAssetIds(bot: Pick<UltraBot, "avatar" | "avatarDraft">): string[] {
  const ids = new Set<string>(bot.avatarDraft?.options ?? []);
  if (bot.avatar) {
    ids.add(bot.avatar.still);
    for (const clip of BOT_AVATAR_CLIPS) {
      const id = bot.avatar.clips[clip];
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

export function releasedAvatarAssets(before: UltraBot, after: UltraBot): string[] {
  const kept = new Set(avatarAssetIds(after));
  return avatarAssetIds(before).filter((id) => !kept.has(id));
}

export function withoutAvatarFields(bot: UltraBot): UltraBot {
  const { avatar: _avatar, avatarDraft: _draft, ...rest } = bot;
  return rest;
}

/**
 * The next Bot for an avatar change. `fresh` holds ids adopted for this change; any other image
 * must already be in the draft, so a change can never claim (and later delete) a foreign file.
 */
export function nextBotAvatar(
  bot: UltraBot,
  change: BotAvatarChange,
  fresh: ReadonlySet<string>,
  expectedDraft?: UltraBot["avatarDraft"],
): UltraBot | string {
  const draft = bot.avatarDraft;
  if (
    expectedDraft &&
    (!draft ||
      draft.selected !== expectedDraft.selected ||
      draft.description !== expectedDraft.description ||
      expectedDraft.options.some((id, index) => draft.options[index] !== id))
  )
    return "The avatar options changed while rendering. Choose again from the latest set.";
  const base = withoutAvatarFields(bot);
  const keep = (next: Partial<Pick<UltraBot, "avatar" | "avatarDraft">>): UltraBot => ({
    ...base,
    ...(next.avatar ? { avatar: next.avatar } : {}),
    ...(next.avatarDraft ? { avatarDraft: next.avatarDraft } : {}),
  });
  switch (change.action) {
    case "propose": {
      const current = new Set(draft?.options ?? []);
      if (new Set(change.images).size !== change.images.length)
        return "Each avatar option must be a different image.";
      if (change.images.some((id) => !fresh.has(id) && !current.has(id)))
        return "Avatar options must be new uploads or options already in the draft.";
      return keep({
        ...(bot.avatar ? { avatar: bot.avatar } : {}),
        avatarDraft: {
          description: change.description,
          options: change.images,
          ...(change.threadId ? { threadId: change.threadId } : {}),
        },
      });
    }
    case "select":
    case "apply": {
      const still = draft?.options[change.option - 1];
      if (!draft || !still)
        return "There are no avatar options to choose from. Propose four first.";
      if (change.action === "select")
        return keep({
          ...(bot.avatar ? { avatar: bot.avatar } : {}),
          avatarDraft: { ...draft, selected: change.option },
        });
      const clips: UltraBotAvatarClips = change.clips ?? {};
      if (BOT_AVATAR_CLIPS.some((clip) => clips[clip] !== undefined && !fresh.has(clips[clip]!)))
        return "Avatar clips must be new uploads made from the selected option.";
      if (change.still !== undefined && !fresh.has(change.still))
        return "The avatar still must be a new upload cut from the selected option.";
      return {
        ...keep({
          avatar: { description: draft.description, still: change.still ?? still, clips },
        }),
        avatarDescription: draft.description,
      };
    }
    case "discard":
      return keep(bot.avatar ? { avatar: bot.avatar } : {});
    case "reset": {
      const { avatarDescription: _description, ...rest } = base;
      return rest;
    }
  }
}

/** Saves from Settings and older clients never carry avatar files; keep the live ones. */
export function preserveAvatarFields(live: UltraBot, incoming: UltraBot): UltraBot {
  return {
    ...withoutAvatarFields(incoming),
    ...(live.avatar ? { avatar: live.avatar } : {}),
    ...(live.avatarDraft ? { avatarDraft: live.avatarDraft } : {}),
  };
}
