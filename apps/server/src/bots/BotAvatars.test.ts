import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { BotAvatarChange, UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  checkAvatarImage,
  nextBotAvatar,
  preserveAvatarFields,
  releasedAvatarAssets,
  type ServerAvatarChange,
} from "./BotAvatars.ts";

const art = (name: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFile(
      `${import.meta.dirname}/../../../../packages/client-runtime/assets/bot-portal/${name}`,
    ),
  ).pipe(Effect.provide(NodeFileSystem.layer));

const bot: UltraBot = {
  id: "quill",
  name: "Quill",
  description: "",
  instructions: "Watch the harbor",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  avatarDescription: "A fox",
};
const apply = (
  current: UltraBot,
  change: BotAvatarChange | ServerAvatarChange,
  fresh: ReadonlySet<string>,
) => {
  const next = nextBotAvatar(current, change, fresh);
  if (typeof next === "string") throw new Error(next);
  return next;
};

it.effect("accepts backdrop previews but only transparent WebP for what the portal plays", () =>
  Effect.gen(function* () {
    const still = yield* art("fox-idle-still.webp");
    const clip = yield* art("fox-work.webp");
    const opaque = yield* art("room.webp");
    const png = yield* art("rays.png");
    expect(checkAvatarImage(opaque, "option")).toEqual({ ok: true, extension: "webp" });
    expect(checkAvatarImage(png, "option")).toEqual({ ok: true, extension: "png" });
    expect(checkAvatarImage(still, "still")).toEqual({ ok: true, extension: "webp" });
    expect(checkAvatarImage(clip, "clip")).toEqual({ ok: true, extension: "webp" });
    expect(checkAvatarImage(opaque, "still")).toEqual({ ok: false, reason: "opaque" });
    expect(checkAvatarImage(png, "still")).toEqual({ ok: false, reason: "unsupported" });
    expect(checkAvatarImage(still, "clip")).toEqual({ ok: false, reason: "not_animated" });
    expect(checkAvatarImage(clip, "still")).toEqual({ ok: false, reason: "unsupported" });
  }),
);

it("proposes, refines, selects and saves only the chosen character, freeing the rest", () => {
  const thread = ThreadId.make("thread:bot-chat:quill");
  const first = ["bot_avatar-a", "bot_avatar-b", "bot_avatar-c", "bot_avatar-d"];
  const proposed = apply(
    bot,
    { action: "propose", description: "A worried lighthouse", images: first, threadId: thread },
    new Set(first),
  );
  expect(proposed.avatarDraft).toEqual({
    description: "A worried lighthouse",
    options: first,
    threadId: thread,
  });

  // Refining keeps option 2 and replaces the others.
  const second = ["bot_avatar-b", "bot_avatar-e", "bot_avatar-f", "bot_avatar-g"];
  const refined = apply(
    proposed,
    { action: "propose", description: "A worried lighthouse, taller", images: second },
    new Set(second.slice(1)),
  );
  expect(releasedAvatarAssets(proposed, refined).sort()).toEqual([
    "bot_avatar-a",
    "bot_avatar-c",
    "bot_avatar-d",
  ]);

  const selected = apply(refined, { action: "select", option: 1 }, new Set());
  expect(selected.avatarDraft?.selected).toBe(1);

  const saved = apply(
    selected,
    { action: "apply", option: 1, still: "bot_avatar-cut", clips: { work: "bot_avatar-work" } },
    new Set(["bot_avatar-cut", "bot_avatar-work"]),
  );
  expect(saved.avatar).toEqual({
    description: "A worried lighthouse, taller",
    still: "bot_avatar-cut",
    clips: { work: "bot_avatar-work" },
  });
  expect(saved.avatarDescription).toBe("A worried lighthouse, taller");
  expect(saved.avatarDraft).toBeUndefined();
  expect(releasedAvatarAssets(selected, saved).sort()).toEqual(second);

  const reset = apply(saved, { action: "reset" }, new Set());
  expect(reset.avatar).toBeUndefined();
  expect(reset.avatarDescription).toBeUndefined();
  expect(releasedAvatarAssets(saved, reset).sort()).toEqual(["bot_avatar-cut", "bot_avatar-work"]);
});

it("refuses files the change did not adopt, so a later reset cannot delete them", () => {
  const images = ["bot_avatar-a", "bot_avatar-b", "bot_avatar-c", "bot_avatar-d"];
  expect(
    nextBotAvatar(
      bot,
      { action: "propose", description: "Moth", images },
      new Set(images.slice(1)),
    ),
  ).toMatch(/new uploads/u);
  const drafted = apply(bot, { action: "propose", description: "Moth", images }, new Set(images));
  expect(
    nextBotAvatar(
      drafted,
      { action: "apply", option: 2, clips: { idle: "elsewhere-1" } },
      new Set(),
    ),
  ).toMatch(/clips/u);
  expect(nextBotAvatar(bot, { action: "select", option: 1 }, new Set())).toMatch(/Propose/u);
  // Without a cut-out or clips the chosen option itself becomes a still-only avatar.
  expect(apply(drafted, { action: "apply", option: 2 }, new Set()).avatar).toEqual({
    description: "Moth",
    still: "bot_avatar-b",
    clips: {},
  });
});

it("keeps the live avatar when Settings saves a Bot without one", () => {
  const live = { ...bot, avatar: { description: "Moth", still: "bot_avatar-a", clips: {} } };
  const incoming = { ...bot, name: "Renamed", avatar: { description: "x", still: "y", clips: {} } };
  expect(preserveAvatarFields(live, incoming)).toEqual({ ...incoming, avatar: live.avatar });
  expect(preserveAvatarFields(bot, incoming).avatar).toBeUndefined();
});

it("a partial multi-host save keeps the render, the hosts that took it and one undo record", () => {
  const old = { description: "Old", still: "bot_avatar-old", clips: {} };
  const render = { description: "New", still: "bot_avatar-new", clips: { idle: "bot_avatar-c" } };
  const ready: UltraBot = {
    ...bot,
    avatar: old,
    avatarDraft: {
      description: "New",
      options: ["bot_avatar-1", "bot_avatar-2", "bot_avatar-3", "bot_avatar-4"],
      selected: 1,
      prepared: { option: 1, avatar: render },
    },
  };
  const laptop = { environmentId: "env-laptop", environment: "Laptop", botId: "q1", still: "s1" };
  const studio = { environmentId: "env-studio", environment: "Studio", botId: "q2", still: "s2" };
  const delivered = apply(
    ready,
    { action: "deliver", still: render.still, copy: laptop },
    new Set(),
  );
  // Studio failed: this host is saved, the draft stays so a retry reuses the same render.
  const partial = apply(
    delivered,
    { action: "finish", still: render.still, apply: true, done: false },
    new Set(),
  );
  expect(partial.avatar).toEqual(render);
  expect(partial.avatarDraft?.prepared).toMatchObject({ applied: true, copies: [laptop] });
  expect(partial.previousAvatar).toEqual({ avatar: old, description: "A fox", copies: [laptop] });
  expect(releasedAvatarAssets(ready, partial)).toEqual([]);

  const retried = apply(
    apply(partial, { action: "deliver", still: render.still, copy: studio }, new Set()),
    { action: "finish", still: render.still, apply: true, done: true },
    new Set(),
  );
  expect(retried.avatarDraft).toBeUndefined();
  // The retry must not record the new avatar as "previous", or undo would restore nothing.
  expect(retried.previousAvatar).toEqual({
    avatar: old,
    description: "A fox",
    copies: [laptop, studio],
  });
  expect(
    nextBotAvatar(retried, { action: "deliver", still: render.still, copy: studio }, new Set()),
  ).toBeTypeOf("string");

  // A change that skipped this host replaces the record without touching the local avatar.
  const remoteOnly = apply(
    apply(ready, { action: "deliver", still: render.still, copy: studio }, new Set()),
    { action: "finish", still: render.still, apply: false },
    new Set(),
  );
  expect(remoteOnly.avatar).toEqual(old);
  expect(remoteOnly.previousAvatar).toEqual({ here: false, copies: [studio] });
  expect(
    nextBotAvatar(remoteOnly, { action: "undo", expectedStill: old.still }, new Set()),
  ).toBeTypeOf("string");
});

it("one app claims a cross-host undo and only that app reports it", () => {
  const copy = { environmentId: "env-laptop", environment: "Laptop", botId: "q1", still: "s1" };
  const changed: UltraBot = {
    ...bot,
    avatar: { description: "New", still: "bot_avatar-new", clips: {} },
    previousAvatar: { copies: [copy] },
  };
  expect(nextBotAvatar({ ...bot }, { action: "requestUndo", id: "u1" }, new Set())).toBeTypeOf(
    "string",
  );
  const requested = apply(changed, { action: "requestUndo", id: "u1" }, new Set());
  const claimed = apply(requested, { action: "undoCopies", id: "u1", claim: "phone" }, new Set());
  for (const change of [
    { action: "undoCopies", id: "u1", claim: "desktop" },
    { action: "undoCopies", id: "u1", claim: "desktop", results: [] },
    { action: "undoCopies", id: "stale", claim: "phone" },
  ] as const)
    expect(nextBotAvatar(claimed, change, new Set())).toBeTypeOf("string");
  const reported = apply(
    claimed,
    {
      action: "undoCopies",
      id: "u1",
      claim: "phone",
      results: [{ environmentId: "env-laptop", botId: "q1", outcome: "restored" }],
    },
    new Set(),
  );
  expect(reported.previousAvatar?.undo?.results).toHaveLength(1);
  expect(
    nextBotAvatar(reported, { action: "undoCopies", id: "u1", claim: "phone" }, new Set()),
  ).toBeTypeOf("string");
});
