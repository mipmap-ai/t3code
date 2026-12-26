import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AssetCreateUrlResult,
} from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_AVATAR_CLIPS,
  type BotCommand,
  type BotResult,
  type UltraBot,
  type UltraBotAvatar,
  type UltraBotAvatarDraft,
} from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { type BotChoice } from "./botEditor.ts";
import { avatarAsset } from "./botPortal.ts";
import { resolveAssetUrl } from "./state/assets.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./state/runtime.ts";

type Target = Pick<BotChoice, "environmentId" | "environment" | "key" | "bot"> &
  Partial<Pick<BotChoice, "avatarPrepare">>;
type Request<I, O> = (args: {
  environmentId: EnvironmentId;
  input: I;
}) => Promise<AtomCommandResult<O, unknown>>;
type Transport = {
  request: (
    url: string,
    init?: { method: string; headers: Record<string, string>; body: ArrayBuffer },
  ) => Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }>;
  command: Request<BotCommand, BotResult>;
  sign: Request<{ resource: ReturnType<typeof avatarAsset> }, AssetCreateUrlResult>;
  mint: Request<AttachmentCreateUploadUrlInput, AttachmentCreateUploadUrlResult>;
  remove: Request<{ attachmentId: string }, unknown>;
  base: (id: EnvironmentId) => string | undefined;
};

// Same-name installations are candidates for an explicit copy, never linked automatically.
export function avatarTargets(source: Target, choices: readonly Target[]) {
  const matches = choices.filter(
    (c) =>
      c.environmentId !== source.environmentId &&
      c.bot.name.trim().toLowerCase() === source.bot.name.trim().toLowerCase(),
  );
  return [
    source,
    ...matches.filter(
      (c) => matches.filter((other) => other.environmentId === c.environmentId).length === 1,
    ),
  ];
}

async function value<A>(result: Promise<AtomCommandResult<A, unknown>>) {
  const settled = await result;
  if (settled._tag !== "Success") throw squashAtomCommandFailure(settled);
  return settled.value;
}

function url(io: Transport, environmentId: EnvironmentId, relative: string) {
  const base = io.base(environmentId);
  const resolved = base && resolveAssetUrl(base, relative);
  if (!resolved) throw new Error("Environment disconnected.");
  return resolved;
}

async function download(io: Transport, environmentId: EnvironmentId, id: string) {
  const signed = await value(io.sign({ environmentId, input: { resource: avatarAsset(id) } }));
  const response = await io.request(url(io, environmentId, signed.relativeUrl));
  if (!response.ok) throw new Error("Could not read the avatar image.");
  return response.arrayBuffer();
}

async function copyAvatar(
  io: Transport,
  target: Target,
  avatar: UltraBotAvatar,
  read: (id: string) => Promise<ArrayBuffer>,
) {
  const { environmentId, bot } = target;
  const pending: string[] = [];
  async function upload(id: string) {
    const bytes = await read(id);
    const first = new Uint8Array(bytes)[0];
    const mimeType = first === 137 ? "image/png" : first === 255 ? "image/jpeg" : "image/webp";
    const slot = await value(
      io.mint({
        environmentId,
        input: { name: "avatar." + mimeType.slice(6), mimeType, sizeBytes: bytes.byteLength },
      }),
    );
    pending.push(slot.attachmentId);
    const response = await io.request(url(io, environmentId, slot.relativeUrl), {
      method: "POST",
      headers: { "Content-Type": mimeType },
      body: bytes,
    });
    if (!response.ok) throw new Error("Could not upload the avatar.");
    return slot.attachmentId;
  }
  try {
    const still = await upload(avatar.still);
    const background = avatar.background ? await upload(avatar.background) : undefined;
    const clips: Partial<Record<(typeof BOT_AVATAR_CLIPS)[number], string>> = {};
    for (const key of BOT_AVATAR_CLIPS) {
      const id = avatar.clips[key];
      if (id) clips[key] = await upload(id);
    }
    const result = await value(
      io.command({
        environmentId,
        input: {
          type: "avatar",
          id: bot.id,
          change: {
            action: "import",
            name: bot.name,
            avatar: { description: avatar.description, still, background, clips },
          },
        },
      }),
    );
    return result.savedAvatar?.still;
  } finally {
    await Promise.allSettled(
      pending.map((attachmentId) => io.remove({ environmentId, input: { attachmentId } })),
    );
  }
}

// Copies to other hosts run from this client. Host renders live on the draft instead.
const renders = new Map<
  string,
  {
    environmentId: EnvironmentId;
    avatar: UltraBotAvatar | undefined;
    saving: boolean;
  }
>();
const completed = new Map<string, ReturnType<typeof setTimeout>>();
const AVATAR_COMPLETED_MS = 6_000;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
export function subscribeAvatarRenders(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const renderKey = (environmentId: EnvironmentId | null, id: string) =>
  JSON.stringify([environmentId, id]);
export function avatarRender(environmentId: EnvironmentId | null, id: string) {
  return renders.get(renderKey(environmentId, id));
}
export function avatarCompleted(environmentId: EnvironmentId | null, id: string) {
  return completed.has(renderKey(environmentId, id));
}
function markAvatarCompleted(keys: Iterable<string>) {
  for (const key of keys) {
    const existing = completed.get(key);
    if (existing) clearTimeout(existing);
    completed.set(
      key,
      // oxlint-disable-next-line effecttsgo/global-timers -- plain UI store outside Effect runtime.
      setTimeout(() => {
        completed.delete(key);
        notify();
      }, AVATAR_COMPLETED_MS),
    );
  }
}
export function formatAvatarElapsed(startedAt: number | undefined, now: number): string {
  const seconds = Math.max(0, Math.floor((now - (startedAt ?? now)) / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

/** The chosen still, shown in the portal while its host animates it. */
export function animationPreview(bot: Pick<UltraBot, "avatarDraft">) {
  const draft = bot.avatarDraft;
  const animation = draft?.animation;
  const still = animation && draft.options[animation.option - 1];
  if (!still || animation.error !== undefined) return undefined;
  return {
    description: draft.description,
    still,
    clips: {},
    ...(draft.background ? { background: draft.background } : {}),
  } satisfies UltraBotAvatar;
}

const list = (names: readonly string[]) => names.join(", ");

/** The source host can't preview a render, so choosing there would spend on an unseen animation. */
export class AvatarHostOutdatedError extends Schema.TaggedError<AvatarHostOutdatedError>()(
  "AvatarHostOutdatedError",
  { host: Schema.String },
) {
  override get message() {
    return `${this.host} needs an update before it can preview avatars.`;
  }
}

/** The host never confirmed it started a preview. Nothing was applied either way. */
export class AvatarPrepareError extends Schema.TaggedError<AvatarPrepareError>()(
  "AvatarPrepareError",
  { host: Schema.String, cause: Schema.Unknown },
) {
  override get message() {
    return `Could not start the avatar preview on ${this.host}.`;
  }
}

const isHostOutdated = Schema.is(AvatarHostOutdatedError);
const isPrepareError = Schema.is(AvatarPrepareError);

/** Whether choosing on this host is known safe (`true`), known unsafe, or not yet known. */
export function avatarPrepareSupport(source: Target): "supported" | "outdated" | "unknown" {
  return source.avatarPrepare === true
    ? "supported"
    : source.avatarPrepare === false
      ? "outdated"
      : "unknown";
}

export async function applyAvatar(
  io: Transport,
  source: Target,
  targets: readonly Target[],
  draft: UltraBotAvatarDraft,
  option: number,
  stillOnly: boolean,
) {
  const expectedOptionId = draft.options[option - 1];
  if (!expectedOptionId || targets.length === 0)
    throw new Error("Choose a design and an environment.");
  const { environmentId, bot } = source;
  // An older host reads `prepare` as unknown and `apply` as "render and publish now", so send it
  // nothing at all rather than risk an unseen paid render.
  if (avatarPrepareSupport(source) !== "supported")
    throw new AvatarHostOutdatedError({ host: source.environment });
  const send = (change: Extract<BotCommand, { type: "avatar" }>["change"]) =>
    value(io.command({ environmentId, input: { type: "avatar", id: bot.id, change } }));
  const prepared = draft.prepared?.option === option ? draft.prepared : undefined;
  // The host renders in the background and records progress on the draft, so leaving is safe.
  // Only an explicit second press can publish the preview.
  if (!prepared && !stillOnly) {
    await send({ action: "prepare", option, expectedOptionId }).catch((cause: unknown) => {
      throw new AvatarPrepareError({ host: source.environment, cause });
    });
    return;
  }
  const local = targets.some((c) => c.key === source.key);
  const delivered = prepared?.copies ?? [];
  // A retry sends the same render only to hosts that don't have it yet.
  const remote = targets.filter(
    (c) =>
      c.key !== source.key &&
      !delivered.some((d) => d.environmentId === c.environmentId && d.botId === c.bot.id),
  );
  const sourceId = renderKey(environmentId, bot.id);
  const keys = new Set([sourceId, ...remote.map((t) => renderKey(t.environmentId, t.bot.id))]);
  if ([...keys].some((key) => renders.has(key)))
    throw new Error("Avatar update already in progress.");
  const avatar = prepared?.avatar ?? {
    still: expectedOptionId,
    description: draft.description,
    background: draft.background,
    clips: {},
  };
  for (const key of keys)
    renders.set(key, {
      environmentId,
      avatar: key === sourceId && !local ? undefined : avatar,
      saving: true,
    });
  try {
    for (const listener of listeners) listener();
    if (stillOnly && !remote.length && !delivered.length && !prepared) {
      await send({ action: "apply", option, stillOnly, expectedOptionId });
      markAvatarCompleted(keys);
      return;
    }
    const preparedAvatar =
      prepared?.avatar ??
      (await send({ action: "prepare", option, expectedOptionId, stillOnly: true })).preparedAvatar;
    if (!preparedAvatar) throw new Error("This host needs an Ultra update to share avatars.");
    const files = new Map<string, Promise<ArrayBuffer>>();
    const read = (id: string) => {
      const file = files.get(id) ?? download(io, environmentId, id);
      files.set(id, file);
      return file;
    };
    const saved: string[] = [];
    const failed: string[] = [];
    for (const target of remote) {
      let still: string | undefined;
      try {
        still = await copyAvatar(io, target, preparedAvatar, read);
      } catch {
        failed.push(target.environment);
        continue;
      }
      saved.push(target.environment);
      await send({
        action: "deliver",
        still: preparedAvatar.still,
        copy: {
          environmentId: target.environmentId,
          environment: target.environment,
          botId: target.bot.id,
          ...(still ? { still } : {}),
        },
      });
    }
    await send({
      action: "finish",
      still: preparedAvatar.still,
      apply: local,
      done: failed.length === 0,
    });
    if (failed.length)
      throw new Error(
        `${saved.length || local ? "Saved on " + list([...(local ? [source.environment] : []), ...saved]) + ". " : ""}Could not update ${list(failed)}. Retry sends the same animation only there.`,
      );
    markAvatarCompleted(keys);
  } finally {
    for (const key of keys) renders.delete(key);
    notify();
  }
}

// Names this app when it claims a chat undo, so two open apps never undo the same host twice.
let undoClaim: string | undefined;
const undoing = new Set<string>();

/**
 * Hosts can't write to each other's Bots, so the chat that asks to undo a change everywhere waits
 * for an open app connected to those hosts. This app claims the request, undoes each copy only if
 * it still shows the avatar it was given, and reports every outcome back to the asking host.
 */
export async function runAvatarUndo(
  io: Pick<Transport, "command">,
  source: { environmentId: EnvironmentId; bot: Pick<UltraBot, "id" | "previousAvatar"> },
  choices: readonly Pick<Target, "environmentId" | "bot">[],
) {
  const record = source.bot.previousAvatar;
  const request = record?.undo;
  if (!record || !request || request.results || undoing.has(request.id)) return;
  undoClaim ??= SecureRandom.uuidV4Unsafe();
  if (request.claim !== undefined && request.claim !== undoClaim) return;
  undoing.add(request.id);
  const send = (
    environmentId: EnvironmentId,
    id: string,
    change: Extract<BotCommand, { type: "avatar" }>["change"],
  ) => value(io.command({ environmentId, input: { type: "avatar", id, change } }));
  const asking = { action: "undoCopies", id: request.id, claim: undoClaim } as const;
  try {
    await send(source.environmentId, source.bot.id, asking);
  } catch {
    return;
  }
  const results = [];
  for (const copy of record.copies ?? []) {
    const target = choices.find(
      (c) => c.environmentId === copy.environmentId && c.bot.id === copy.botId,
    );
    let outcome: "restored" | "changed" | "unreachable" = "unreachable";
    if (target && copy.still) {
      try {
        await send(target.environmentId, copy.botId, {
          action: "undo",
          expectedStill: copy.still,
        });
        outcome = "restored";
      } catch (error) {
        if (/avatar changed/i.test(error instanceof Error ? error.message : String(error)))
          outcome = "changed";
      }
    }
    results.push({ environmentId: copy.environmentId, botId: copy.botId, outcome });
  }
  // If this report is lost, the asking host names these copies as unreachable after its wait.
  await send(source.environmentId, source.bot.id, { ...asking, results }).catch(() => undefined);
}

// Renderer stderr can contain private paths and provider configuration.
export function avatarFailure(error: unknown, resolve: M = mSource) {
  if (isHostOutdated(error)) {
    const host = error.host;
    return {
      message: resolve(
        msg`${{ host }} needs an Ultra update before it can preview avatars. Your designs are kept here until then.`,
      ),
      canUseStill: false,
    };
  }
  if (isPrepareError(error)) {
    const host = error.host;
    const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
    return {
      message: /options changed/i.test(cause)
        ? resolve(msg("The designs changed. Choose again."))
        : resolve(
            msg`Couldn’t start the preview on ${{ host }}. Nothing was applied and your designs are kept. Check the connection and retry.`,
          ),
      canUseStill: false,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const diagnosis = message.match(/^Avatar diagnosis: (.+)/s)?.[1];
  if (diagnosis) return { message: diagnosis, canUseStill: true };
  if (message.startsWith("Saved on ") || message.startsWith("Could not update ")) {
    return {
      message,
      canUseStill: false,
    };
  }
  const hint = /restarted before the animation finished/i.test(message)
    ? resolve(
        msg(
          "The host restarted mid-animation. It may already be paid for, so check Avatar Studio before retrying, or use the still.",
        ),
      )
    : /private video storage/i.test(message)
      ? resolve(msg("Enable private video storage on the rendering host, then retry."))
      : /visual checks/i.test(message)
        ? resolve(
            msg("The motion didn’t pass the loop checks. Try a different design or use the still."),
          )
        : /timed out/i.test(message)
          ? resolve(
              msg("The renderer timed out. Check whether the video finished before retrying."),
            )
          : /webp.*decod|decod.*webp/i.test(message)
            ? resolve(
                msg("The host couldn’t decode the animation. Update Avatar Studio and retry."),
              )
            : /avatar generator|avatar rendering|animat.*failed|grok build unavailable/i.test(
                  message,
                )
              ? resolve(
                  msg(
                    "The renderer stopped. Check Avatar Studio on the source host, or use the still.",
                  ),
                )
              : undefined;
  return hint
    ? { message: hint, canUseStill: true }
    : {
        message: /options changed/i.test(message)
          ? resolve(msg("The designs changed. Choose again."))
          : resolve(msg("Couldn’t save the avatar. Check the connection and retry.")),
        canUseStill: false,
      };
}
