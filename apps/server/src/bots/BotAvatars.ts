import {
  BOT_AVATAR_CLIPS,
  type BotAvatarChange,
  type UltraBot,
  type UltraBotAvatarClips,
  type UltraBotAvatarCopy,
} from "@t3tools/contracts/scheduledTask";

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

export function avatarAssetIds(
  bot: Pick<UltraBot, "avatar" | "avatarDraft" | "previousAvatar">,
): string[] {
  const ids = new Set<string>(bot.avatarDraft?.options ?? []);
  if (bot.avatarDraft?.background) ids.add(bot.avatarDraft.background);
  for (const avatar of [
    bot.avatar,
    bot.previousAvatar?.avatar,
    bot.avatarDraft?.prepared?.avatar,
  ]) {
    if (!avatar) continue;
    if (avatar.background) ids.add(avatar.background);
    ids.add(avatar.still);
    for (const clip of BOT_AVATAR_CLIPS) {
      const id = avatar.clips[clip];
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
  const { avatar: _avatar, avatarDraft: _draft, previousAvatar: _previous, ...rest } = bot;
  return rest;
}

/** Changes only this host makes: render progress and chat undo requests. Never on the wire. */
export type ServerAvatarChange =
  | {
      readonly action: "animate";
      readonly option: number;
      readonly expectedOptionId: string;
      readonly startedAt?: number | undefined;
      readonly stage?: "rendering" | "saving" | undefined;
    }
  | {
      readonly action: "animationStage";
      readonly option: number;
      readonly stage: "rendering" | "saving";
    }
  | { readonly action: "animationFailed"; readonly option: number; readonly error: string }
  | { readonly action: "requestUndo"; readonly id: string }
  /** Ends a request; `remaining` are copies nobody could reach, kept so asking again retries them. */
  | {
      readonly action: "settleUndo";
      readonly id: string;
      readonly remaining: ReadonlyArray<UltraBotAvatarCopy>;
    };

const sameCopy = (a: UltraBotAvatarCopy, b: Pick<UltraBotAvatarCopy, "environmentId" | "botId">) =>
  a.environmentId === b.environmentId && a.botId === b.botId;

/**
 * The next Bot for an avatar change. `fresh` holds ids adopted for this change; any other image
 * must already be in the draft, so a change can never claim (and later delete) a foreign file.
 */
export function nextBotAvatar(
  bot: UltraBot,
  change: BotAvatarChange | ServerAvatarChange,
  fresh: ReadonlySet<string>,
  expectedDraft?: UltraBot["avatarDraft"],
): UltraBot | string {
  const draft = bot.avatarDraft;
  if (
    expectedDraft &&
    (!draft ||
      draft.selected !== expectedDraft.selected ||
      draft.animation?.option !== expectedDraft.animation?.option ||
      draft.background !== expectedDraft.background ||
      draft.prepared?.avatar.still !== expectedDraft.prepared?.avatar.still ||
      draft.description !== expectedDraft.description ||
      expectedDraft.options.some((id, index) => draft.options[index] !== id))
  )
    return "The avatar options changed while rendering. Choose again from the latest set.";
  const base = withoutAvatarFields(bot);
  const keep = (next: Partial<Pick<UltraBot, "avatar" | "avatarDraft">>): UltraBot => ({
    ...base,
    ...(bot.previousAvatar ? { previousAvatar: bot.previousAvatar } : {}),
    ...(next.avatar ? { avatar: next.avatar } : {}),
    ...(next.avatarDraft ? { avatarDraft: next.avatarDraft } : {}),
  });
  const replace = (avatar: NonNullable<UltraBot["avatar"]>, preserveDraft = false): UltraBot => ({
    ...base,
    ...(preserveDraft && draft ? { avatarDraft: draft } : {}),
    previousAvatar: { avatar: bot.avatar, description: bot.avatarDescription },
    avatar,
    avatarDescription: avatar.description,
  });
  switch (change.action) {
    case "undo": {
      const previous = bot.previousAvatar;
      if (!previous || previous.here === false || bot.avatar?.still !== change.expectedStill)
        return "The avatar changed. Check the current avatar before undoing.";
      const { avatarDescription: _description, ...rest } = base;
      // Copies on other hosts stay undoable until a request for all of them reaches them.
      const copies = previous.copies ?? [];
      return {
        ...rest,
        ...(draft ? { avatarDraft: draft } : {}),
        ...(copies.length ? { previousAvatar: { here: false, copies } } : {}),
        ...(previous.avatar ? { avatar: previous.avatar } : {}),
        ...(previous.description !== undefined ? { avatarDescription: previous.description } : {}),
      };
    }
    case "requestUndo": {
      const previous = bot.previousAvatar;
      if (!previous?.copies?.length) return "No other host received the last avatar change.";
      if (previous.undo && !previous.undo.results) return "An undo is already in progress.";
      return { ...bot, previousAvatar: { ...previous, undo: { id: change.id } } };
    }
    case "undoCopies": {
      const previous = bot.previousAvatar;
      const undo = previous?.undo;
      if (!previous || undo?.id !== change.id || undo.results)
        return "This undo request has ended.";
      if (undo.claim !== undefined && undo.claim !== change.claim)
        return "Another app is already undoing this change.";
      if (change.results && undo.claim !== change.claim) return "Claim the undo before reporting.";
      return {
        ...bot,
        previousAvatar: {
          ...previous,
          undo: {
            id: undo.id,
            claim: change.claim,
            ...(change.results ? { results: change.results } : {}),
          },
        },
      };
    }
    case "settleUndo": {
      const previous = bot.previousAvatar;
      if (!previous || previous.undo?.id !== change.id) return "This undo request has ended.";
      const { undo: _undo, copies: _copies, ...rest } = previous;
      const remaining = change.remaining.filter((copy) =>
        (previous.copies ?? []).some((kept) => sameCopy(kept, copy)),
      );
      if (!remaining.length && previous.here === false) {
        const { previousAvatar: _previous, ...without } = bot;
        return without;
      }
      return {
        ...bot,
        previousAvatar: { ...rest, ...(remaining.length ? { copies: remaining } : {}) },
      };
    }
    case "animate": {
      if (!draft || draft.options[change.option - 1] !== change.expectedOptionId)
        return "Avatar options changed. Choose again.";
      if (draft.animation && draft.animation.error === undefined)
        return draft.animation.option === change.option
          ? "This design is already animating."
          : `Option ${draft.animation.option} is still animating. Wait for it to finish.`;
      return {
        ...bot,
        avatarDraft: {
          ...draft,
          selected: change.option,
          animation: {
            option: change.option,
            ...(change.startedAt !== undefined ? { startedAt: change.startedAt } : {}),
            ...(change.stage !== undefined ? { stage: change.stage } : {}),
          },
        },
      };
    }
    case "animationStage": {
      if (draft?.animation?.option !== change.option || draft.animation.error !== undefined)
        return "No animation is running for that design.";
      return {
        ...bot,
        avatarDraft: {
          ...draft,
          animation: {
            ...draft.animation,
            stage: change.stage,
          },
        },
      };
    }
    case "animationFailed": {
      if (draft?.animation?.option !== change.option || draft.animation.error !== undefined)
        return "No animation is running for that design.";
      return {
        ...bot,
        avatarDraft: {
          ...draft,
          animation: { option: change.option, error: change.error.slice(0, 600) },
        },
      };
    }
    case "deliver": {
      const prepared = draft?.prepared;
      if (!draft || !prepared || prepared.avatar.still !== change.still)
        return "Avatar options changed. Choose again.";
      const copies = [
        ...(prepared.copies ?? []).filter((copy) => !sameCopy(copy, change.copy)),
        change.copy,
      ];
      if (copies.length > 32) return "An avatar can be copied to at most 32 hosts at once.";
      return { ...bot, avatarDraft: { ...draft, prepared: { ...prepared, copies } } };
    }
    case "import": {
      if (bot.name !== change.name) return "The destination Bot was renamed. Check your selection.";
      if (avatarAssetIds({ avatar: change.avatar }).some((id) => !fresh.has(id)))
        return "Only newly uploaded avatar assets can be copied.";
      return replace(change.avatar, true);
    }
    case "finish": {
      const prepared = draft?.prepared;
      if (!draft || !prepared || prepared.avatar.still !== change.still)
        return "Avatar options changed. Choose again.";
      const done = change.done ?? true;
      const copies = prepared.copies ?? [];
      const applyHere = change.apply && !prepared.applied;
      const applied = applyHere || prepared.applied === true;
      const remaining = done
        ? {}
        : { avatarDraft: { ...draft, prepared: { ...prepared, applied } } };
      // One undo record per change: what this host had before it, and every host that took a copy.
      const previousAvatar = applyHere
        ? { avatar: bot.avatar, description: bot.avatarDescription }
        : applied
          ? bot.previousAvatar
          : copies.length
            ? { here: false }
            : bot.previousAvatar;
      const { previousAvatar: _previous, ...rest } = applyHere
        ? { ...base, avatar: prepared.avatar, avatarDescription: prepared.avatar.description }
        : bot;
      const { avatarDraft: _draft, ...withoutDraft } = rest;
      return {
        ...withoutDraft,
        ...remaining,
        ...(previousAvatar || copies.length
          ? {
              previousAvatar: {
                ...previousAvatar,
                ...(copies.length ? { copies } : {}),
              },
            }
          : {}),
      };
    }
    case "propose": {
      if (change.background && !fresh.has(change.background))
        return "Upload a new background for these options.";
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
          ...(change.background ? { background: change.background } : {}),
          ...(change.threadId ? { threadId: change.threadId } : {}),
        },
      });
    }
    case "select":
    case "prepare":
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
      const avatar = {
        description: draft.description,
        still: change.still ?? still,
        clips,
        ...(draft.background ? { background: draft.background } : {}),
      };
      if (change.action === "prepare") {
        const { animation: _animation, ...settled } = draft;
        return keep({
          ...(bot.avatar ? { avatar: bot.avatar } : {}),
          avatarDraft: {
            ...settled,
            selected: change.option,
            prepared: { option: change.option, avatar },
          },
        });
      }
      return replace(avatar);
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
    ...(live.previousAvatar ? { previousAvatar: live.previousAvatar } : {}),
    ...(live.avatar ? { avatar: live.avatar } : {}),
    ...(live.avatarDraft ? { avatarDraft: live.avatarDraft } : {}),
  };
}
