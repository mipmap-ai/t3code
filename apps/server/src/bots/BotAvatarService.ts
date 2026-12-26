import {
  BOT_AVATAR_CLIPS,
  type BotAvatarChange,
  ScheduledTaskError,
  type UltraBot,
  type UltraBotAvatarClips,
  type UltraBotAvatarCopy,
} from "@t3tools/contracts/scheduledTask";
import { type AvatarUndoOutcome, BotAvatarService } from "./BotAvatarServiceTag.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  createAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as ServerConfig from "../config.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotAvatarGenerator from "./BotAvatarGenerator.ts";
import {
  avatarAssetIds,
  BOT_AVATAR_ATTACHMENT_SEGMENT,
  BOT_AVATAR_MAX_CLIP_BYTES,
  BOT_AVATAR_MAX_STILL_BYTES,
  checkAvatarImage,
  type AvatarImageKind,
  type ServerAvatarChange,
} from "./BotAvatars.ts";

const isTaskError = Schema.is(ScheduledTaskError);
const isGeneratorError = Schema.is(BotAvatarGenerator.BotAvatarGeneratorError);
const ORPHAN_GRACE_MS = 60 * 60 * 1000;
const AVATAR_FILE = new RegExp(
  `^(${BOT_AVATAR_ATTACHMENT_SEGMENT}-[0-9a-f-]{36})\\.(?:webp|png|jpg)$`,
  "u",
);
const error = (message: string) => new ScheduledTaskError({ message });
// Long enough for an open app to reach a few hosts; the chat turn waits this long at most.
const UNDO_WAIT = "30 seconds";
export const INTERRUPTED_ANIMATION =
  "The host restarted before the animation finished. The renderer may already have charged for it, so check Avatar Studio before retrying, or use the still.";

export { BotAvatarService } from "./BotAvatarServiceTag.ts";

const make = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const generator = yield* BotAvatarGenerator.BotAvatarGenerator;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const attachmentsDir = config.attachmentsDir;
  // Renders outlive the request that started them: clients navigate away, reload and reconnect.
  const renders = yield* Effect.scope;
  const activeAnimations = new Map<string, Fiber.Fiber<void, never>>();
  const cancelAnimation = Effect.fn("BotAvatarService.cancelAnimation")(function* (botId: string) {
    const running = activeAnimations.get(botId);
    if (!running) return;
    activeAnimations.delete(botId);
    yield* Fiber.interrupt(running);
  });

  const bots = scheduledTasks.list().pipe(Effect.map((result) => result.bots ?? []));
  const load = Effect.fn("BotAvatarService.load")(function* (botId: string) {
    const bot = (yield* bots).find((candidate) => candidate.id === botId);
    return bot ?? (yield* error("Bot no longer exists."));
  });

  const adopt = Effect.fn("BotAvatarService.adopt")(function* (
    source: string,
    kind: AvatarImageKind,
    created: string[],
  ) {
    const limit = kind === "clip" ? BOT_AVATAR_MAX_CLIP_BYTES : BOT_AVATAR_MAX_STILL_BYTES;
    const info = yield* fileSystem.stat(source);
    if (Number(info.size) > limit)
      return yield* error(`Avatar ${kind}s must be at most ${limit / 1024 / 1024} MB.`);
    const bytes = yield* fileSystem.readFile(source);
    const checked = checkAvatarImage(bytes, kind);
    if (!checked.ok)
      return yield* error(
        checked.reason === "unsupported"
          ? kind === "option"
            ? "Avatar options must be WebP, PNG or JPEG images."
            : kind === "still"
              ? "The avatar still must be a single-frame WebP image."
              : "Avatar clips must be complete animated WebP files."
          : checked.reason === "opaque"
            ? `Avatar ${kind}s need a transparent background (WebP with alpha).`
            : "Avatar clips must be animated WebP.",
      );
    const id = createAttachmentId(BOT_AVATAR_ATTACHMENT_SEGMENT);
    const target =
      id &&
      resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${id}.${checked.extension}` });
    if (!id || !target) return yield* error("Could not store the avatar image.");
    yield* fileSystem.writeFile(target, bytes);
    created.push(target);
    return id;
  });

  // An id that is not a pending upload passes through; the store accepts it only from the draft.
  const adoptUpload = (id: string, kind: AvatarImageKind, created: string[]) => {
    if (parseThreadSegmentFromAttachmentId(id) !== PENDING_ATTACHMENT_THREAD_SEGMENT)
      return Effect.succeed({ id, fresh: false });
    const source = resolveAttachmentPathById({ attachmentsDir, attachmentId: id });
    return source
      ? adopt(source, kind, created).pipe(Effect.map((adopted) => ({ id: adopted, fresh: true })))
      : Effect.fail(error(`Upload ${id} was not found or expired. Upload it again.`));
  };

  const release = (ids: ReadonlyArray<string>) =>
    Effect.forEach(
      ids,
      (id) => {
        if (parseThreadSegmentFromAttachmentId(id) !== BOT_AVATAR_ATTACHMENT_SEGMENT)
          return Effect.void;
        const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: id });
        return path ? fileSystem.remove(path).pipe(Effect.ignore) : Effect.void;
      },
      { discard: true },
    );

  const commit = Effect.fn("BotAvatarService.commit")(function* (
    botId: string,
    change: BotAvatarChange,
    fresh: ReadonlySet<string>,
    expectedAvatarDraft?: UltraBot["avatarDraft"],
  ) {
    const result = yield* scheduledTasks.botCommand(
      { type: "avatar", id: botId, change },
      { avatarAssets: fresh, expectedAvatarDraft },
    );
    yield* release(result.releasedAvatarAssets ?? []);
    return yield* load(botId);
  });

  // `input.change` is a placeholder that always fails if the store ignores `avatarChange`.
  const serverCommit = (
    botId: string,
    change: ServerAvatarChange,
    expectedAvatarDraft?: UltraBot["avatarDraft"],
  ) =>
    scheduledTasks.botCommand(
      {
        type: "avatar",
        id: botId,
        change: { action: "undo", expectedStill: "server-only-change" },
      },
      { avatarChange: change, expectedAvatarDraft },
    );

  // Adopted copies are removed again if anything after them fails.
  const withAdoption = <A, E>(
    work: (created: string[]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, ScheduledTaskError> => {
    const created: string[] = [];
    return work(created).pipe(
      Effect.onError(() =>
        Effect.forEach(created, (path) => fileSystem.remove(path).pipe(Effect.ignore), {
          discard: true,
        }),
      ),
      Effect.mapError((cause: unknown) =>
        isTaskError(cause)
          ? cause
          : isGeneratorError(cause)
            ? error(cause.message)
            : error("Could not update the avatar."),
      ),
    );
  };

  /** Adopts uploads (ids) or generator output (paths) for an `apply`. */
  const adoptApply = Effect.fn("BotAvatarService.adoptApply")(function* (
    files: {
      readonly still?: string | undefined;
      readonly clips?: UltraBotAvatarClips | undefined;
    },
    created: string[],
    fresh: Set<string>,
    fromPaths: boolean,
  ) {
    const take = Effect.fn("BotAvatarService.take")(function* (
      source: string,
      kind: AvatarImageKind,
    ) {
      const adopted = fromPaths
        ? { id: yield* adopt(source, kind, created), fresh: true }
        : yield* adoptUpload(source, kind, created);
      if (adopted.fresh) fresh.add(adopted.id);
      return adopted;
    });
    const clips: { -readonly [K in keyof UltraBotAvatarClips]: string } = {};
    for (const clip of BOT_AVATAR_CLIPS) {
      const source = files.clips?.[clip];
      if (source !== undefined) clips[clip] = (yield* take(source, "clip")).id;
    }
    const still = files.still === undefined ? undefined : (yield* take(files.still, "still")).id;
    return { clips, ...(still === undefined ? {} : { still }) };
  });

  const change: BotAvatarService["Service"]["change"] = (botId, input) =>
    withAdoption<UltraBot, unknown>((created) =>
      Effect.gen(function* () {
        const fresh = new Set<string>();
        const takeImage = Effect.fn("BotAvatarService.takeImage")(function* (source: string) {
          const file = yield* adoptUpload(source, "option", created);
          if (file.fresh) fresh.add(file.id);
          return file.id;
        });
        if (input.action === "import") {
          const still = yield* takeImage(input.avatar.still);
          const background = input.avatar.background
            ? yield* takeImage(input.avatar.background)
            : undefined;
          const { clips } = yield* adoptApply({ clips: input.avatar.clips }, created, fresh, false);
          return yield* commit(
            botId,
            {
              ...input,
              avatar: {
                description: input.avatar.description,
                still,
                clips,
                ...(background ? { background } : {}),
              },
            },
            fresh,
          );
        }
        if (input.action === "propose") {
          yield* cancelAnimation(botId);
          const images: string[] = [];
          for (const image of input.images) {
            const { id, fresh: isFresh } = yield* adoptUpload(image, "option", created);
            if (isFresh) fresh.add(id);
            images.push(id);
          }
          const background = input.background ? yield* takeImage(input.background) : undefined;
          return yield* commit(botId, { ...input, images, background }, fresh);
        }
        if (input.action === "prepare") {
          const current = yield* load(botId);
          const draft = current.avatarDraft;
          if (!draft || draft.options[input.option - 1] !== input.expectedOptionId)
            return yield* error("Avatar options changed. Choose again.");
          if (
            draft.prepared?.option === input.option &&
            Boolean(Object.keys(draft.prepared.avatar.clips).length) ===
              Boolean(generator.canAnimate && !input.stillOnly)
          )
            return current;
          if (generator.canAnimate && !input.stillOnly)
            return draft.animation?.option === input.option && draft.animation.error === undefined
              ? current
              : yield* startAnimation(botId, input.option, input.expectedOptionId);
          return yield* commit(
            botId,
            { action: "prepare", option: input.option, expectedOptionId: input.expectedOptionId },
            fresh,
            draft,
          );
        }
        if (input.action === "apply") {
          if (input.expectedOptionId) {
            if (generator.canAnimate && !input.stillOnly)
              return yield* applyGenerated(botId, input.option, input.expectedOptionId);
            const draft = (yield* load(botId)).avatarDraft;
            if (draft?.options[input.option - 1] !== input.expectedOptionId)
              return yield* error("Avatar options changed. Choose again.");
            return yield* commit(botId, { action: "apply", option: input.option }, fresh, draft);
          }
          const files = yield* adoptApply(input, created, fresh, false);
          return yield* commit(botId, { action: "apply", option: input.option, ...files }, fresh);
        }
        if (input.action === "discard" || input.action === "reset") {
          yield* cancelAnimation(botId);
        }
        return yield* commit(botId, input, fresh);
      }),
    );

  const proposeGenerated: BotAvatarService["Service"]["proposeGenerated"] = (
    botId,
    description,
    threadId,
  ) =>
    withAdoption<UltraBot, unknown>((created) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* load(botId);
          yield* cancelAnimation(botId);
          const paths = yield* generator.stills(description);
          const images = yield* Effect.forEach(paths.images, (path) =>
            adopt(path, "option", created),
          );
          const background = paths.background
            ? yield* adopt(paths.background, "option", created)
            : undefined;
          return yield* commit(
            botId,
            {
              action: "propose",
              description,
              images,
              background,
              ...(threadId ? { threadId } : {}),
            },
            new Set(background ? [...images, background] : images),
          );
        }),
      ),
    );

  const chat = yield* Effect.serviceOption(TextGeneration);
  const diagnose = Effect.fn("BotAvatarService.diagnose")(function* (
    bot: UltraBot,
    failure: BotAvatarGenerator.BotAvatarGeneratorError,
  ) {
    const reply = chat._tag === "Some" && chat.value.generateBotReply;
    if (!reply) return failure;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ultra-avatar-diagnosis-" });
    const { answer } = yield* reply({
      cwd,
      projectId: bot.projectId,
      modelSelection: bot.modelSelection,
      prompt: [
        "Diagnose this avatar animation failure using only these host observations. No tools. In under 180 characters explain the likely cause and one specific next step. State uncertainty. Do not claim a fix or recommend another paid render. Temporary files expire.",
        failure.message,
      ].join("\n"),
    });
    const advice = answer.trim();
    return advice && advice.length <= 300 ? error("Avatar diagnosis: " + advice) : failure;
  }, Effect.timeout("15 seconds"));

  const animateOption = Effect.fn("BotAvatarService.animateOption")(function* (
    bot: UltraBot,
    stillId: string | undefined,
    created: string[],
    fresh: Set<string>,
  ) {
    const draft = bot.avatarDraft;
    const still = stillId && resolveAttachmentPathById({ attachmentsDir, attachmentId: stillId });
    if (!draft || !still)
      return yield* error("There are no avatar options to choose from. Propose four first.");
    return yield* adoptApply(
      yield* generator.animate(draft.description, still).pipe(
        Effect.catch((failure) =>
          diagnose(bot, failure).pipe(
            Effect.orElseSucceed(() => failure),
            Effect.flatMap((reason) => Effect.fail(reason)),
          ),
        ),
      ),
      created,
      fresh,
      true,
    );
  });

  /** Records the render on the draft first, so a second press or another client never pays again. */
  const startAnimation = Effect.fn("BotAvatarService.startAnimation")(function* (
    botId: string,
    option: number,
    expectedOptionId: string,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* serverCommit(botId, {
      action: "animate",
      option,
      expectedOptionId,
      startedAt,
      stage: "rendering",
    });
    const started = yield* load(botId);
    const draft = started.avatarDraft;
    const render = withAdoption<UltraBot, unknown>((created) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fresh = new Set<string>();
          const files = yield* animateOption(started, expectedOptionId, created, fresh);
          yield* serverCommit(
            botId,
            { action: "animationStage", option, stage: "saving" },
            draft,
          ).pipe(Effect.ignore);
          return yield* commit(
            botId,
            { action: "prepare", option, expectedOptionId, ...files },
            fresh,
            draft,
          );
        }),
      ),
    ).pipe(
      Effect.catch((failure) =>
        serverCommit(botId, { action: "animationFailed", option, error: failure.message }),
      ),
      Effect.ignore,
    );
    let fiber: Fiber.Fiber<void, never> | undefined;
    fiber = yield* Effect.forkIn(
      render.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeAnimations.get(botId) === fiber) activeAnimations.delete(botId);
          }),
        ),
      ),
      renders,
    );
    activeAnimations.set(botId, fiber);
    return started;
  });

  const applyGenerated = (botId: string, option: number, expectedOptionId?: string) =>
    withAdoption<UltraBot, unknown>((created) =>
      Effect.scoped(
        Effect.gen(function* () {
          const bot = yield* load(botId);
          const draft = bot.avatarDraft;
          const stillId = draft?.options[option - 1];
          if (expectedOptionId && stillId !== expectedOptionId)
            return yield* error("Avatar options changed. Choose again.");
          if (draft?.prepared?.option === option)
            return yield* commit(
              botId,
              { action: "finish", still: draft.prepared.avatar.still, apply: true },
              new Set(),
              draft,
            );
          if (draft?.animation && draft.animation.error === undefined)
            return yield* error("A design is still animating. Wait for it to finish.");
          const fresh = new Set<string>();
          const files = yield* animateOption(bot, stillId, created, fresh);
          return yield* commit(botId, { action: "apply", option, ...files }, fresh, draft);
        }),
      ),
    );

  const undo: BotAvatarService["Service"]["undo"] = Effect.fn("BotAvatarService.undo")(function* (
    botId: string,
    everywhere: boolean,
  ) {
    const bot = yield* load(botId);
    const previous = bot.previousAvatar;
    const outcome: {
      here: AvatarUndoOutcome["here"];
      restored: string[];
      changed: string[];
      unreachable: string[];
    } = { here: "missing", restored: [], changed: [], unreachable: [] };
    if (!previous) return outcome;
    const copies = previous.copies ?? [];
    if (everywhere && copies.length) {
      const id = SecureRandom.uuidV4Unsafe();
      yield* serverCommit(botId, { action: "requestUndo", id });
      // An open app holding connections to those hosts claims the request and reports back.
      const results = yield* scheduledTasks.subscribeList().pipe(
        Stream.map(
          (list) => list.bots?.find((candidate) => candidate.id === botId)?.previousAvatar,
        ),
        Stream.filter((record) => record?.undo?.id !== id || record.undo.results !== undefined),
        Stream.runHead,
        Effect.timeoutOption(UNDO_WAIT),
        Effect.map((found) => Option.flatten(found)),
        Effect.map((record) =>
          Option.isSome(record) && record.value?.undo?.id === id
            ? (record.value.undo.results ?? [])
            : [],
        ),
        Effect.orElseSucceed(() => []),
      );
      const remaining: UltraBotAvatarCopy[] = [];
      for (const copy of copies) {
        const result = results.find(
          (r) => r.environmentId === copy.environmentId && r.botId === copy.botId,
        )?.outcome;
        if (result === "restored") outcome.restored.push(copy.environment);
        else if (result === "changed") outcome.changed.push(copy.environment);
        else {
          outcome.unreachable.push(copy.environment);
          if (copy.still) remaining.push(copy);
        }
      }
      yield* serverCommit(botId, { action: "settleUndo", id, remaining }).pipe(Effect.ignore);
    }
    if (previous.here === false) {
      outcome.here = "unchanged";
      return outcome;
    }
    if (!bot.avatar) return outcome;
    outcome.here = yield* change(botId, { action: "undo", expectedStill: bot.avatar.still }).pipe(
      Effect.as("restored" as const),
      Effect.orElseSucceed(() => "failed" as const),
    );
    return outcome;
  });

  const ownerOf: BotAvatarService["Service"]["ownerOf"] = (threadId) =>
    sql<{ bot_id: string }>`SELECT bot_id FROM ultra_bot_chats WHERE thread_id=${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.bot_id),
      Effect.mapError(() => error("Could not look up this thread's Bot.")),
    );

  // Bots deleted or changes cut short by a restart leave files nobody references.
  const sweepOrphans = Effect.gen(function* () {
    const referenced = new Set((yield* bots).flatMap(avatarAssetIds));
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const entry of yield* fileSystem.readDirectory(attachmentsDir)) {
      const id = AVATAR_FILE.exec(entry)?.[1];
      if (!id || referenced.has(id)) continue;
      const path = resolveAttachmentRelativePath({ attachmentsDir, relativePath: entry });
      if (!path) continue;
      const modified = (yield* fileSystem.stat(path)).mtime;
      const age = modified._tag === "Some" ? now - modified.value.getTime() : 0;
      if (age > ORPHAN_GRACE_MS) yield* fileSystem.remove(path).pipe(Effect.ignore);
    }
  }).pipe(Effect.ignore);
  yield* Effect.forkScoped(sweepOrphans);

  // A render runs only in this process; one still marked running was cut short by a restart.
  yield* Effect.forEach(
    yield* bots.pipe(Effect.orElseSucceed(() => [])),
    (bot) => {
      const animation = bot.avatarDraft?.animation;
      return animation && animation.error === undefined
        ? serverCommit(bot.id, {
            action: "animationFailed",
            option: animation.option,
            error: INTERRUPTED_ANIMATION,
          }).pipe(Effect.ignore)
        : Effect.void;
    },
    { discard: true },
  );

  return {
    change,
    proposeGenerated,
    applyGenerated,
    undo,
    load,
    ownerOf,
    hostGeneration: generator.canDraw,
    hostAnimation: generator.canAnimate,
  } satisfies BotAvatarService["Service"];
});

export const layer = Layer.effect(BotAvatarService, make);
