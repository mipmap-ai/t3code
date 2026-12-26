import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskError, type UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as BotConversation from "./BotConversation.ts";
import { avatarBrief, avatarUndoScope } from "./avatarBrief.ts";
import * as BotAvatarGenerator from "./BotAvatarGenerator.ts";
import * as BotAvatarService from "./BotAvatarService.ts";
import { nextBotAvatar, releasedAvatarAssets } from "./BotAvatars.ts";

const ART = `${import.meta.dirname}/../../../../packages/client-runtime/assets/bot-portal`;
const pending = (n: number) => `pending-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function setup(
  canDraw = true,
  renderError?: string,
  initial?: Partial<UltraBot>,
  gate?: Deferred.Deferred<void>,
) {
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
    ...initial,
  };
  const animated: string[] = [];
  const generated = { stills: [] as string[], clip: "" };
  // The real store runs the same transition under its lock and notifies list subscribers.
  const scheduledTasks = Layer.effect(
    ScheduledTaskService.ScheduledTaskService,
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      const list = () => Effect.sync(() => ({ tasks: [], bots: [bot] }));
      return {
        list,
        subscribeList: () =>
          Stream.unwrap(
            Effect.map(PubSub.subscribe(changes), (subscription) =>
              Stream.concat(
                Stream.fromEffect(list()),
                Stream.fromSubscription(subscription).pipe(Stream.mapEffect(list)),
              ),
            ),
          ),
        botCommand: (
          ...[input, options]: Parameters<
            ScheduledTaskService.ScheduledTaskService["Service"]["botCommand"]
          >
        ) =>
          Effect.suspend(() => {
            if (input.type !== "avatar") return Effect.die("unexpected command");
            const next = nextBotAvatar(
              bot,
              options?.avatarChange ?? input.change,
              options?.avatarAssets ?? new Set(),
              options?.expectedAvatarDraft,
            );
            if (typeof next === "string")
              return Effect.fail(new ScheduledTaskError({ message: next }));
            const releasedAvatarAssets_ = releasedAvatarAssets(bot, next);
            bot = next;
            return PubSub.publish(changes, undefined).pipe(
              Effect.as({ runs: [], releasedAvatarAssets: releasedAvatarAssets_ }),
            );
          }),
      } as unknown as ScheduledTaskService.ScheduledTaskService["Service"];
    }),
  );
  const generator = Layer.succeed(BotAvatarGenerator.BotAvatarGenerator, {
    canDraw,
    canAnimate: true,
    stills: () => Effect.sync(() => ({ images: generated.stills })),
    animate: (_description, still) =>
      Effect.andThen(
        Effect.sync(() => animated.push(still)),
        Effect.andThen(
          gate ? Deferred.await(gate) : Effect.void,
          renderError
            ? Effect.fail(new BotAvatarGenerator.BotAvatarGeneratorError({ message: renderError }))
            : Effect.sync(() => ({ clips: { idle: generated.clip } })),
        ),
      ),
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

/** The Bot once `ready` holds, observed through the store's change feed rather than polling. */
const until = (ready: (bot: UltraBot) => boolean) =>
  Effect.gen(function* () {
    const store = yield* ScheduledTaskService.ScheduledTaskService;
    return yield* store.subscribeList().pipe(
      Stream.map((list) => list.bots![0]!),
      Stream.filter(ready),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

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

it.effect("saves the same option as a still without retrying failed animation", () => {
  const { layer, animated } = setup(false);
  return Effect.gen(function* () {
    const { avatars, upload } = yield* harness;
    const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
    const draft = yield* avatars.change("moth", { action: "propose", description: "Moth", images });
    const options = draft.avatarDraft!.options;
    const failed = yield* Effect.exit(
      avatars.change("moth", { action: "apply", option: 2, expectedOptionId: options[1]! }),
    );
    expect(Exit.isFailure(failed)).toBe(true);
    expect(animated).toHaveLength(1);
    const choice = { action: "apply", option: 2, stillOnly: true } as const;
    const stale = yield* Effect.exit(
      avatars.change("moth", { ...choice, expectedOptionId: options[0]! }),
    );
    expect(Exit.isFailure(stale)).toBe(true);
    const saved = yield* avatars.change("moth", { ...choice, expectedOptionId: options[1]! });
    expect(saved.avatar).toMatchObject({ still: options[1], clips: {} });
    expect(animated).toHaveLength(1);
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
      const reply = yield* conversation.answerAvatarRequest(
        { kind: "avatar", bot: current() },
        { threadId, text: "Update your avatar. U are a slug" },
      );
      expect(reply).toContain("Choose");
      expect(current().avatarDraft).toMatchObject({ threadId, description: "a slug" });
      const first = current().avatarDraft?.options;
      expect(first).toHaveLength(4);
      const revision = yield* conversation.answerAvatarRequest(
        { kind: "avatar", bot: current() },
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

it.effect(
  "reuses a prepared animation and frees only draft assets after a remote-only save",
  () => {
    const { layer, animated, generated } = setup(false);
    return Effect.gen(function* () {
      const { avatars, upload, stored, fileOf } = yield* harness;
      const imported = yield* avatars.change("moth", {
        action: "import",
        name: "Moth",
        avatar: {
          description: "Original",
          still: yield* upload(7, "room.webp"),
          background: yield* upload(8, "room.webp"),
          clips: { work: yield* upload(9, "fox-work.webp") },
        },
      });
      const before = yield* stored;
      expect(before).toHaveLength(3);
      const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
      const draft = (yield* avatars.change("moth", {
        action: "propose",
        images,
        description: "New",
        background: yield* upload(5, "room.webp"),
      })).avatarDraft!;
      generated.clip = ART + "/fox-idle.webp";
      const prepare = {
        action: "prepare",
        option: 1,
        expectedOptionId: draft.options[0]!,
      } as const;
      yield* avatars.change("moth", prepare);
      yield* until((bot) => bot.avatarDraft?.prepared !== undefined);
      const ready = yield* avatars.change("moth", prepare);
      expect(animated).toHaveLength(1);
      expect(ready.avatarDraft?.prepared?.avatar.background).toBe(draft.background);
      expect(yield* stored).toContain(fileOf(draft.background!));
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            avatars.change("moth", { action: "finish", still: draft.options[1]!, apply: true }),
          ),
        ),
      ).toBe(true);
      const saved = yield* avatars.change("moth", {
        action: "finish",
        still: draft.options[0]!,
        apply: false,
      });
      expect(saved.avatar).toEqual(imported.avatar);
      expect(saved.avatarDraft).toBeUndefined();
      expect(yield* stored).toEqual(before);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("diagnoses renderer failures from host observations and keeps the selected draft", () => {
  const { layer, current } = setup(
    false,
    "WebP decoder unavailable. Video output was present during processing.",
  );
  const chat = {
    generateBotReply: ({ prompt }: { prompt: string }) =>
      Effect.sync(() => {
        expect(prompt).toContain("WebP decoder unavailable");
        expect(prompt).not.toContain("private design");
        return { answer: "Check libwebpdemux on the rendering host." };
      }),
  } as unknown as TextGeneration["Service"];
  return Effect.gen(function* () {
    const { avatars, upload } = yield* harness;
    const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
    const { avatarDraft } = yield* avatars.change("moth", {
      action: "propose",
      description: "private design",
      images,
    });
    const failure = yield* Effect.flip(
      avatars.change("moth", {
        action: "apply",
        option: 1,
        expectedOptionId: avatarDraft!.options[0]!,
      }),
    );
    expect(failure.message).toContain("Check libwebpdemux");
    expect(current().avatarDraft).toEqual(avatarDraft);
  }).pipe(Effect.provide(layer), Effect.provideService(TextGeneration, chat));
});

it.effect(
  "a direct chat undo restores the previous scene and performance once, including after an import",
  () => {
    const { layer, current } = setup();
    return Effect.gen(function* () {
      const { avatars, upload, stored } = yield* harness;
      const original = yield* avatars.change("moth", {
        action: "import",
        name: "Moth",
        avatar: {
          description: "Forest",
          still: yield* upload(1, "fox-idle-still.webp"),
          background: yield* upload(2, "room.webp"),
          clips: { idle: yield* upload(3, "fox-idle.webp") },
        },
      });
      const files = yield* stored;
      const changed = yield* avatars.change("moth", {
        action: "import",
        name: "Moth",
        avatar: {
          description: "Snow",
          still: yield* upload(4, "room.webp"),
          background: yield* upload(5, "snow.webp"),
          clips: {},
        },
      });
      expect(yield* stored).toHaveLength(5);
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            avatars.change("moth", { action: "undo", expectedStill: original.avatar!.still }),
          ),
        ),
      ).toBe(true);
      const conversation = yield* BotConversation.make;
      const message = {
        threadId: ThreadId.make("thread:bot-chat:moth"),
        text: "Undo the avatar change",
      };
      yield* conversation.answerAvatarRequest({ kind: "avatar", bot: changed }, message);
      expect(current().avatar).toEqual(original.avatar);
      expect(current().avatarDescription).toBe("Forest");
      expect(current().previousAvatar).toBeUndefined();
      expect(yield* stored).toEqual(files);
      expect(
        yield* conversation.answerAvatarRequest({ kind: "avatar", bot: current() }, message),
      ).toContain("no earlier avatar");
    }).pipe(Effect.provide(layer), Effect.provideService(TextGeneration, {} as never));
  },
);

it.effect("applying a preview through the agent reuses the reviewed clips", () => {
  const { layer, generated, animated } = setup(false);
  return Effect.gen(function* () {
    const { avatars, upload } = yield* harness;
    generated.clip = ART + "/fox-idle.webp";
    const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
    const proposal = yield* avatars.change("moth", {
      action: "propose",
      description: "A fox",
      images,
    });
    yield* avatars.change("moth", {
      action: "prepare",
      option: 2,
      expectedOptionId: proposal.avatarDraft!.options[1]!,
    });
    const prepared = yield* until((bot) => bot.avatarDraft?.prepared !== undefined);
    expect(prepared.avatar).toBeUndefined();
    const saved = yield* avatars.applyGenerated("moth", 2);
    expect(saved.avatar).toEqual(prepared.avatarDraft!.prepared!.avatar);
    expect(animated).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "a host render outlives its request, shows on the draft and is never paid for twice",
  () => {
    const gate = Deferred.makeUnsafe<void>();
    const { layer, animated, generated } = setup(false, undefined, undefined, gate);
    return Effect.gen(function* () {
      const { avatars, upload } = yield* harness;
      generated.clip = ART + "/fox-idle.webp";
      const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
      const { avatarDraft } = yield* avatars.change("moth", {
        action: "propose",
        description: "A fox",
        images,
      });
      const prepare = {
        action: "prepare",
        option: 2,
        expectedOptionId: avatarDraft!.options[1]!,
      } as const;
      // The request returns at once; a client that leaves or reloads finds the render on the draft.
      const started = yield* avatars.change("moth", prepare);
      expect(started.avatarDraft?.animation).toEqual({
        option: 2,
        stage: "rendering",
        startedAt: expect.any(Number),
      });
      expect(started.avatarDraft?.prepared).toBeUndefined();
      // A reconnecting client pressing again, another option or the agent cannot start a second render.
      expect((yield* avatars.change("moth", prepare)).avatarDraft?.animation).toEqual({
        option: 2,
        stage: "rendering",
        startedAt: expect.any(Number),
      });
      const other = yield* Effect.flip(
        avatars.change("moth", {
          action: "prepare",
          option: 3,
          expectedOptionId: avatarDraft!.options[2]!,
        }),
      );
      expect(other.message).toContain("Option 2 is still animating");
      expect((yield* Effect.flip(avatars.applyGenerated("moth", 2))).message).toContain(
        "still animating",
      );
      yield* Deferred.succeed(gate, undefined);
      const ready = yield* until((bot) => bot.avatarDraft?.prepared !== undefined);
      expect(ready.avatarDraft?.animation).toBeUndefined();
      expect(ready.avatarDraft?.prepared?.option).toBe(2);
      expect(ready.avatarDraft?.prepared?.avatar.clips.idle).toBeDefined();
      expect(ready.avatar).toBeUndefined();
      expect(animated).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "a failed host render stays on the draft until the user retries or uses the still",
  () => {
    const { layer, animated, current } = setup(false, "Avatar rendering failed: timed out");
    return Effect.gen(function* () {
      const { avatars, upload } = yield* harness;
      const images = yield* Effect.forEach([1, 2, 3, 4], (n) => upload(n, "room.webp"));
      const { avatarDraft } = yield* avatars.change("moth", {
        action: "propose",
        description: "A fox",
        images,
      });
      const prepare = { action: "prepare", option: 1, expectedOptionId: avatarDraft!.options[0]! };
      yield* avatars.change("moth", { ...prepare, action: "prepare" });
      const failed = yield* until((bot) => bot.avatarDraft?.animation?.error !== undefined);
      expect(failed.avatarDraft?.animation).toEqual({
        option: 1,
        error: "Avatar rendering failed: timed out",
      });
      expect(failed.avatarDraft?.options).toEqual(avatarDraft!.options);
      expect(animated).toHaveLength(1);
      // Only an explicit retry spends another render.
      yield* avatars.change("moth", { ...prepare, action: "prepare" });
      yield* until(
        (bot) => bot.avatarDraft?.animation?.error !== undefined && animated.length === 2,
      );
      const saved = yield* avatars.change("moth", {
        action: "apply",
        option: 1,
        stillOnly: true,
        expectedOptionId: avatarDraft!.options[0]!,
      });
      expect(saved.avatar).toMatchObject({ still: avatarDraft!.options[0], clips: {} });
      expect(current().avatarDraft).toBeUndefined();
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a render cut short by a restart is reported as interrupted, not resumed", () => {
  const options = ["bot_avatar-1", "bot_avatar-2", "bot_avatar-3", "bot_avatar-4"];
  const { layer, animated, current } = setup(true, undefined, {
    avatarDraft: { description: "A fox", options, selected: 3, animation: { option: 3 } },
  });
  return Effect.gen(function* () {
    yield* BotAvatarService.BotAvatarService;
    expect(current().avatarDraft?.animation).toEqual({
      option: 3,
      error: BotAvatarService.INTERRUPTED_ANIMATION,
    });
    expect(current().avatarDraft?.options).toEqual(options);
    expect(animated).toEqual([]);
  }).pipe(Effect.provide(layer));
});

/** This host saved the render and sent copies to three others, as the client distribution does. */
const distributed = Effect.gen(function* () {
  const { avatars, upload } = yield* harness;
  const original = yield* avatars.change("moth", {
    action: "import",
    name: "Moth",
    avatar: { description: "Forest", still: yield* upload(1, "fox-idle-still.webp"), clips: {} },
  });
  const images = yield* Effect.forEach([2, 3, 4, 5], (n) => upload(n, "room.webp"));
  const { avatarDraft } = yield* avatars.change("moth", {
    action: "propose",
    description: "Snow",
    images,
  });
  const ready = yield* avatars.change("moth", {
    action: "prepare",
    option: 1,
    stillOnly: true,
    expectedOptionId: avatarDraft!.options[0]!,
  });
  const still = ready.avatarDraft!.prepared!.avatar.still;
  const copies = ["Laptop", "Studio", "Den"].map((environment, index) => ({
    environmentId: `env-${index}`,
    environment,
    botId: `moth-${index}`,
    still: `bot_avatar-remote-${index}`,
  }));
  for (const copy of copies) yield* avatars.change("moth", { action: "deliver", still, copy });
  const changed = yield* avatars.change("moth", { action: "finish", still, apply: true });
  return { original, changed, copies };
});

const chat = (bot: UltraBot, text: string) =>
  Effect.flatMap(BotConversation.make, (conversation) =>
    conversation.answerAvatarRequest(
      { kind: "avatar", bot },
      { threadId: ThreadId.make("thread:bot-chat:moth"), text },
    ),
  );

it.effect(
  "an explicit chat undo on all machines reaches every host that change touched, once",
  () => {
    const { layer, current } = setup();
    return Effect.gen(function* () {
      const { avatars } = yield* harness;
      const { original, changed, copies } = yield* distributed;
      const reply = yield* Effect.forkChild(
        chat(changed, "Undo the avatar change on all machines"),
      );
      const requested = yield* until((bot) => bot.previousAvatar?.undo !== undefined);
      const id = requested.previousAvatar!.undo!.id;
      // An open app claims it; a second app is turned away so no host is undone twice.
      yield* avatars.change("moth", { action: "undoCopies", id, claim: "desktop" });
      expect(
        (yield* Effect.flip(avatars.change("moth", { action: "undoCopies", id, claim: "phone" })))
          .message,
      ).toContain("Another app");
      yield* avatars.change("moth", {
        action: "undoCopies",
        id,
        claim: "desktop",
        results: [
          { environmentId: "env-0", botId: "moth-0", outcome: "restored" },
          { environmentId: "env-1", botId: "moth-1", outcome: "changed" },
          { environmentId: "env-2", botId: "moth-2", outcome: "unreachable" },
        ],
      });
      const text = yield* Fiber.join(reply);
      expect(text).toContain("Restored my previous avatar on this host and Laptop.");
      expect(text).toContain("I couldn’t reach Den.");
      expect(text).toContain("I left Studio alone");
      expect(current().avatar).toEqual(original.avatar);
      // Only the host nobody reached stays undoable; asking again retries just that one.
      expect(current().previousAvatar).toEqual({ here: false, copies: [copies[2]] });

      const retry = yield* Effect.forkChild(chat(current(), "undo the avatar change everywhere"));
      yield* until((bot) => bot.previousAvatar?.undo !== undefined);
      yield* TestClock.adjust("31 seconds");
      const unanswered = yield* Fiber.join(retry);
      expect(unanswered).toBe(
        "I couldn’t reach Den. Open T3 Code connected to it and ask again to undo there.",
      );
      expect(current().previousAvatar).toEqual({ here: false, copies: [copies[2]] });
      expect(current().avatar).toEqual(original.avatar);
    }).pipe(Effect.provide(layer), Effect.provideService(TextGeneration, {} as never));
  },
);

it.effect("an ordinary chat undo stays on this host and keeps the copies undoable", () => {
  const { layer, current } = setup();
  return Effect.gen(function* () {
    const { original, changed, copies } = yield* distributed;
    const reply = yield* chat(changed, "Undo the avatar change");
    expect(reply).toBe("Restored my previous avatar on this host.");
    expect(current().avatar).toEqual(original.avatar);
    expect(current().previousAvatar).toEqual({ here: false, copies });
    expect(yield* chat(current(), "undo the avatar change")).toContain(
      "undo the avatar change on all machines",
    );
    expect(current().avatar).toEqual(original.avatar);
  }).pipe(Effect.provide(layer), Effect.provideService(TextGeneration, {} as never));
});

it.effect("a later avatar change replaces the record, so undo never reaches older copies", () => {
  const { layer, current } = setup();
  return Effect.gen(function* () {
    const { avatars, upload } = yield* harness;
    const { changed } = yield* distributed;
    const later = yield* avatars.change("moth", {
      action: "import",
      name: "Moth",
      avatar: { description: "Desert", still: yield* upload(9, "fox-idle-still.webp"), clips: {} },
    });
    const reply = yield* chat(later, "Undo the avatar change on all machines");
    expect(reply).toBe("Restored my previous avatar on this host.");
    expect(current().avatar).toEqual(changed.avatar);
    expect(current().previousAvatar).toBeUndefined();
  }).pipe(Effect.provide(layer), Effect.provideService(TextGeneration, {} as never));
});

it("only an explicit everywhere phrase reaches other hosts", () => {
  for (const text of ["Undo the avatar change", "revert your avatar", "use the previous avatar"])
    expect(avatarUndoScope(text)).toBe("here");
  for (const text of [
    "undo the avatar change on all machines",
    "Undo the avatar change everywhere.",
    "please revert your avatar across all my hosts",
    "go back to the previous avatar on every device",
  ])
    expect(avatarUndoScope(text)).toBe("everywhere");
  for (const text of ["undo the avatar change on the laptop", "undo everything", "undo"])
    expect(avatarUndoScope(text)).toBeUndefined();
});
