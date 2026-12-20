import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ThreadId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskError,
  type UltraBot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as BotConversation from "./BotConversation.ts";
import { avatarBrief } from "./avatarBrief.ts";
import * as BotAvatarGenerator from "./BotAvatarGenerator.ts";
import * as BotAvatarService from "./BotAvatarService.ts";
import { nextBotAvatar, releasedAvatarAssets } from "./BotAvatars.ts";

const ART = `${import.meta.dirname}/../../../../packages/client-runtime/assets/bot-portal`;
const pending = (n: number) => `pending-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function setup(canDraw = true) {
  let bot: UltraBot = {
    id: "moth",
    name: "Moth",
    description: "",
    instructions: "Keep watch",
    enabled: true,
    projectId: ProjectId.make("project"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
  };
  const animated: string[] = [];
  const generated = { stills: [] as string[], clip: "" };
  // The real store runs the same transition under its lock; this keeps the test about files.
  const scheduledTasks = Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
    list: () => Effect.sync(() => ({ tasks: [], bots: [bot] })),
    botCommand: (
      ...[input, options]: Parameters<
        ScheduledTaskService.ScheduledTaskService["Service"]["botCommand"]
      >
    ) =>
      Effect.suspend(() => {
        if (input.type !== "avatar") return Effect.die("unexpected command");
        const next = nextBotAvatar(
          bot,
          input.change,
          options?.avatarAssets ?? new Set(),
          options?.expectedAvatarDraft,
        );
        if (typeof next === "string") return Effect.fail(new ScheduledTaskError({ message: next }));
        const releasedAvatarAssets_ = releasedAvatarAssets(bot, next);
        bot = next;
        return Effect.succeed({ runs: [], releasedAvatarAssets: releasedAvatarAssets_ });
      }),
  } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]);
  const generator = Layer.succeed(BotAvatarGenerator.BotAvatarGenerator, {
    canDraw,
    canAnimate: true,
    stills: () => Effect.sync(() => generated.stills),
    animate: (_description, still) =>
      Effect.sync(() => {
        animated.push(still);
        return { clips: { idle: generated.clip } };
      }),
  });
  const layer = BotAvatarService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(scheduledTasks, generator, Sqlite.layerMemory)),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-avatars-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
  return { layer, animated, generated, current: () => bot };
}

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const avatars = yield* BotAvatarService.BotAvatarService;
  const upload = (n: number, art: string) =>
    fs
      .copyFile(`${ART}/${art}`, path.join(attachmentsDir, `${pending(n)}.webp`))
      .pipe(Effect.as(pending(n)));
  const stored = fs
    .readDirectory(attachmentsDir)
    .pipe(
      Effect.map((entries) => entries.filter((entry) => entry.startsWith("bot_avatar-")).sort()),
    );
  const fileOf = (id: string) => `${id}.webp`;
  return { fs, path, attachmentsDir, avatars, upload, stored, fileOf };
});

it.effect("adopts uploads, saves only the chosen option and frees everything it replaced", () => {
  const { layer, current } = setup();
  return Effect.gen(function* () {
    const { avatars, upload, stored, fileOf } = yield* harness;
    // Backdrop previews are fine as options.
    const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
    const drafted = yield* avatars.change("moth", {
      action: "propose",
      description: "A moth",
      images,
    });
    const options = drafted.avatarDraft?.options ?? [];
    expect(yield* stored).toEqual(options.map(fileOf).sort());

    const saved = yield* avatars.change("moth", {
      action: "apply",
      option: 2,
      still: yield* upload(5, "fox-idle-still.webp"),
      clips: { work: yield* upload(6, "fox-work.webp") },
    });
    const avatar = saved.avatar!;
    expect(avatar.description).toBe("A moth");
    expect(yield* stored).toEqual([avatar.still, avatar.clips.work!].map(fileOf).sort());

    yield* avatars.change("moth", { action: "reset" });
    expect(current().avatar).toBeUndefined();
    expect(yield* stored).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("rejects a bad clip and removes the copies it already made", () => {
  const { layer, current } = setup();
  return Effect.gen(function* () {
    const { avatars, upload, stored } = yield* harness;
    const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
    yield* avatars.change("moth", { action: "propose", description: "A moth", images });
    const before = yield* stored;
    const exit = yield* Effect.exit(
      avatars.change("moth", {
        action: "apply",
        option: 1,
        clips: { work: yield* upload(5, "fox-work.webp"), reply: yield* upload(6, "room.webp") },
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toMatch(/must be animated WebP/u);
    expect(yield* stored).toEqual(before);
    expect(current().avatar).toBeUndefined();
  }).pipe(Effect.provide(layer));
});

it.effect("host generation animates only the selected option", () => {
  const { layer, animated, generated } = setup();
  return Effect.gen(function* () {
    const { avatars, path, attachmentsDir, fs } = yield* harness;
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-avatar-host-" });
    generated.stills = yield* Effect.forEach([1, 2, 3, 4], (n) => {
      const file = path.join(scratch, `option-${n}.webp`);
      return fs.copyFile(`${ART}/room.webp`, file).pipe(Effect.as(file));
    });
    generated.clip = path.join(scratch, "idle.webp");
    yield* fs.copyFile(`${ART}/fox-idle.webp`, generated.clip);

    const drafted = yield* avatars.proposeGenerated("moth", "A moth", undefined);
    const third = drafted.avatarDraft!.options[2]!;
    const stale = yield* Effect.exit(
      avatars.change("moth", {
        action: "apply",
        option: 3,
        expectedOptionId: drafted.avatarDraft!.options[0]!,
      }),
    );
    expect(Exit.isFailure(stale)).toBe(true);
    expect(animated).toEqual([]);
    const saved = yield* avatars.change("moth", {
      action: "apply",
      option: 3,
      expectedOptionId: third,
    });
    expect(animated).toEqual([path.join(attachmentsDir, `${third}.webp`)]);
    expect(saved.avatar?.still).toBe(third);
    expect(Object.keys(saved.avatar?.clips ?? {})).toEqual(["idle"]);
  }).pipe(Effect.provide(layer));
});

it.effect("a video-only host animates the chosen uploaded tile without drawing a new sheet", () => {
  const { layer, animated, generated } = setup(false);
  return Effect.gen(function* () {
    const { avatars, upload, path, attachmentsDir, fs } = yield* harness;
    expect(avatars.hostGeneration).toBe(false);
    expect(avatars.hostAnimation).toBe(true);
    const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
    const draft = yield* avatars.change("moth", {
      action: "propose",
      description: "A moth",
      images,
    });
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-avatar-video-" });
    generated.clip = path.join(scratch, "idle.webp");
    yield* fs.copyFile(`${ART}/fox-idle.webp`, generated.clip);
    const pick = draft.avatarDraft!.options[1]!;
    const saved = yield* avatars.change("moth", {
      action: "apply",
      option: 2,
      expectedOptionId: pick,
    });
    expect(animated).toEqual([path.join(attachmentsDir, pick + ".webp")]);
    expect(saved.avatar?.clips.idle).toBeDefined();
  }).pipe(Effect.provide(layer));
});

it("only treats explicit requests and scoped visual revisions as avatar designs", () => {
  expect(avatarBrief("Update your avatar: a tiny firefly")).toBe("a tiny firefly");
  expect(avatarBrief("I want your avatar to be a skiing crab")).toBe("a skiing crab");
  expect(avatarBrief("update your avatar")).toBe("");
  expect(avatarBrief("make him blue")).toBeUndefined();
  expect(avatarBrief("no, make him blue", "a slug")).toContain("a slug");
  const crab = "a crab who loves skiing";
  expect(
    avatarBrief("hmm. not feelin g it give me new ones diesnt really look. like a crab", crab),
  ).toBe(crab + "\nRevision: diesnt really look. like a crab");
  for (const retry of [
    "give me new ones",
    "show me four different options",
    "reroll!",
    "another set please",
  ]) {
    expect(avatarBrief(retry)).toBeUndefined();
    expect(avatarBrief(retry, crab)).toBe(crab);
  }
  expect(avatarBrief("give me new ones, brighter shells", crab)).toBe(
    crab + "\nRevision: brighter shells",
  );
  expect(
    avatarBrief(
      "hmm. not feelin g it give me new ones diesnt really look. like a crab",
      "i want a crab who loves skiing",
    ),
  ).toContain("i want a crab who loves skiing");
  expect(avatarBrief("try again", "a slug")).toBe("a slug\nRevision: try again");
  expect(avatarBrief("can you make it more cartoonish?", "a slug")).toContain("a slug");
  for (const text of [
    "run now",
    "don't give me new ones",
    "can you explain how to get new ones?",
    "show me new files",
    "try again with cleanup",
    "regenerate the disk report",
    "No, how much space is free?",
    "How do I update your avatar?",
    "what does your avatar look like?",
    "thanks",
  ]) {
    expect(avatarBrief(text, "a slug")).toBeUndefined();
  }
});

it.effect(
  "the slug chat request saves four options on its own thread without running a job or animation",
  () => {
    const { layer, current, generated, animated } = setup();
    return Effect.gen(function* () {
      const { fs, path } = yield* harness;
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "avatar-chat-" });
      generated.stills = yield* Effect.forEach([1, 2, 3, 4], (n) => {
        const file = path.join(scratch, `option-${n}.webp`);
        return fs.copyFile(`${ART}/room.webp`, file).pipe(Effect.as(file));
      });
      const threadId = ThreadId.make("thread:bot-chat:slug");
      const conversation = yield* BotConversation.make;
      const reply = yield* conversation.answerBotQuestion(
        { kind: "chat", bot: current(), source: null },
        { threadId, text: "Update your avatar. U are a slug" },
      );
      expect(reply).toContain("Choose");
      expect(current().avatarDraft).toMatchObject({ threadId, description: "a slug" });
      const first = current().avatarDraft?.options;
      expect(first).toHaveLength(4);
      const revision = yield* conversation.answerBotQuestion(
        { kind: "chat", bot: current(), source: null },
        { threadId, text: "hmm. not feelin g it give me new ones diesnt really look. like a slug" },
      );
      expect(revision).toContain("Choose");
      expect(current().avatarDraft?.description).toBe(
        "a slug\nRevision: diesnt really look. like a slug",
      );
      expect(current().avatarDraft?.options).toHaveLength(4);
      expect(current().avatarDraft?.options).not.toEqual(first);
      expect(current().avatar).toBeUndefined();
      expect(animated).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.provideService(TextGeneration, {} as never));
  },
);
