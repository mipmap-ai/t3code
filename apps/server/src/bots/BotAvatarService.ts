import {
  BOT_AVATAR_CLIPS,
  type BotAvatarChange,
  ScheduledTaskError,
  type ThreadId,
  type UltraBot,
  type UltraBotAvatarClips,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  createAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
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
} from "./BotAvatars.ts";

const isTaskError = Schema.is(ScheduledTaskError);
const isGeneratorError = Schema.is(BotAvatarGenerator.BotAvatarGeneratorError);
const ORPHAN_GRACE_MS = 60 * 60 * 1000;
const AVATAR_FILE = new RegExp(
  `^(${BOT_AVATAR_ATTACHMENT_SEGMENT}-[0-9a-f-]{36})\\.(?:webp|png|jpg)$`,
  "u",
);
const error = (message: string) => new ScheduledTaskError({ message });

export class BotAvatarService extends Context.Service<
  BotAvatarService,
  {
    /** Image and clip ids may be pending uploads; they are checked and copied before saving. */
    readonly change: (
      botId: string,
      change: BotAvatarChange,
    ) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** Host generation of four stills, shown in `threadId`. */
    readonly proposeGenerated: (
      botId: string,
      description: string,
      threadId: ThreadId | undefined,
    ) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** Host animation of only the chosen still, then saves it. */
    readonly applyGenerated: (
      botId: string,
      option: number,
      expectedOptionId?: string,
    ) => Effect.Effect<UltraBot, ScheduledTaskError>;
    readonly load: (botId: string) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** The Bot whose chat or run thread this is. */
    readonly ownerOf: (threadId: ThreadId) => Effect.Effect<string | undefined, ScheduledTaskError>;
    readonly hostGeneration: boolean;
    readonly hostAnimation: boolean;
  }
>()("t3/bots/BotAvatarService") {}

const make = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const generator = yield* BotAvatarGenerator.BotAvatarGenerator;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const attachmentsDir = config.attachmentsDir;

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
        if (input.action === "propose") {
          const images: string[] = [];
          for (const image of input.images) {
            const { id, fresh: isFresh } = yield* adoptUpload(image, "option", created);
            if (isFresh) fresh.add(id);
            images.push(id);
          }
          return yield* commit(botId, { ...input, images }, fresh);
        }
        if (input.action === "apply") {
          if (input.expectedOptionId) {
            if (generator.canAnimate)
              return yield* applyGenerated(botId, input.option, input.expectedOptionId);
            const draft = (yield* load(botId)).avatarDraft;
            if (draft?.options[input.option - 1] !== input.expectedOptionId)
              return yield* error("Avatar options changed. Choose again.");
            return yield* commit(botId, { action: "apply", option: input.option }, fresh, draft);
          }
          const files = yield* adoptApply(input, created, fresh, false);
          return yield* commit(botId, { action: "apply", option: input.option, ...files }, fresh);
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
          const paths = yield* generator.stills(description);
          const images = yield* Effect.forEach(paths, (path) => adopt(path, "option", created));
          return yield* commit(
            botId,
            { action: "propose", description, images, ...(threadId ? { threadId } : {}) },
            new Set(images),
          );
        }),
      ),
    );

  const applyGenerated: BotAvatarService["Service"]["applyGenerated"] = (
    botId,
    option,
    expectedOptionId,
  ) =>
    withAdoption<UltraBot, unknown>((created) =>
      Effect.scoped(
        Effect.gen(function* () {
          const draft = (yield* load(botId)).avatarDraft;
          const stillId = draft?.options[option - 1];
          if (expectedOptionId && stillId !== expectedOptionId)
            return yield* error("Avatar options changed. Choose again.");
          const still =
            stillId && resolveAttachmentPathById({ attachmentsDir, attachmentId: stillId });
          if (!draft || !still)
            return yield* error("There are no avatar options to choose from. Propose four first.");
          const fresh = new Set<string>();
          const files = yield* adoptApply(
            yield* generator.animate(draft.description, still),
            created,
            fresh,
            true,
          );
          return yield* commit(botId, { action: "apply", option, ...files }, fresh, draft);
        }),
      ),
    );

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

  return {
    change,
    proposeGenerated,
    applyGenerated,
    load,
    ownerOf,
    hostGeneration: generator.canDraw,
    hostAnimation: generator.canAnimate,
  } satisfies BotAvatarService["Service"];
});

export const layer = Layer.effect(BotAvatarService, make);
