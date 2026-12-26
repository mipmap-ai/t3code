import * as NodeOS from "node:os";
import {
  BOT_AVATAR_CLIPS,
  BOT_AVATAR_OPTION_COUNT,
  type BotAvatarClip,
} from "@t3tools/contracts/scheduledTask";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { makeBackup } from "./AvatarVideoBackup.ts";
import * as ProcessRunner from "../processRunner.ts";

// Only the host owner chooses the executable. All agent-provided data travels over stdin.
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const GeneratorCommand = Config.String("T3CODE_BOT_AVATAR_GENERATOR").pipe(Config.option);

export class BotAvatarGeneratorError extends Schema.TaggedError<BotAvatarGeneratorError>()(
  "BotAvatarGeneratorError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

const isGeneratorError = Schema.is(BotAvatarGeneratorError);

export interface GeneratedPerformance {
  readonly still?: string;
  readonly clips: Partial<Record<BotAvatarClip, string>>;
}

export class BotAvatarGenerator extends Context.Service<
  BotAvatarGenerator,
  {
    readonly canDraw: boolean;
    readonly canAnimate: boolean;
    /** Paths live in a scoped directory; adopt them before the scope closes. */
    readonly stills: (
      description: string,
    ) => Effect.Effect<
      { images: ReadonlyArray<string>; background?: string },
      BotAvatarGeneratorError,
      Scope.Scope
    >;
    readonly animate: (
      description: string,
      still: string,
    ) => Effect.Effect<GeneratedPerformance, BotAvatarGeneratorError, Scope.Scope>;
  }
>()("t3/bots/BotAvatarGenerator") {}

const unavailable = Effect.fail(
  new BotAvatarGeneratorError({
    message:
      "No host avatar generator is configured. Generate the images yourself and pass their upload ids.",
  }),
);

export function needsVideoBackup(
  mode: "animate" | "stills",
  custom: boolean,
  result: { code: number | null; timedOut: boolean },
) {
  return !custom && mode === "animate" && !result.timedOut && result.code === 75;
}

export const layer = Layer.effect(
  BotAvatarGenerator,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // GUI launches do not inherit the interactive shell. Installing this executable opts the host in.
    const installed = path.join(NodeOS.homedir(), ".config", "ultra-bots", "avatar-generator");
    const generator =
      Option.getOrUndefined(yield* GeneratorCommand) ??
      ((yield* fileSystem.exists(installed).pipe(Effect.orElseSucceed(() => false)))
        ? installed
        : undefined);
    const animator = path.join(NodeOS.homedir(), ".config", "ultra-bots", "avatar-animator");
    const studio = path.join(NodeOS.homedir(), ".config", "ultra-bots", "avatar-studio");
    const nativeStudio = yield* fileSystem.exists(studio).pipe(Effect.orElseSucceed(() => false));
    const command =
      generator ??
      (nativeStudio ? studio : undefined) ??
      ((yield* fileSystem.exists(animator).pipe(Effect.orElseSucceed(() => false)))
        ? animator
        : undefined);
    if (!command)
      return {
        canDraw: false,
        canAnimate: false,
        stills: () => unavailable,
        animate: () => unavailable,
      };
    const runner = yield* ProcessRunner.ProcessRunner;
    const backup = yield* makeBackup;
    const run = Effect.fn("BotAvatarGenerator.run")(function* (
      mode: "stills" | "animate",
      request: Record<string, unknown>,
    ) {
      const outputDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-avatar-" });
      const stdin = yield* encodeRequest({ ...request, outputDir });
      const invoke = (action: string) =>
        runner.run({
          command,
          args: [action],
          stdin,
          timeout: mode === "stills" ? "10 minutes" : "15 minutes",
          maxOutputBytes: 64 * 1024,
          outputMode: "truncate",
        });
      let result = yield* invoke(mode);
      // Only the installed animator reserves 75 for unavailability before a video job starts.
      if (needsVideoBackup(mode, Boolean(generator), result)) {
        yield* backup(outputDir).pipe(
          Effect.mapError(
            (cause) =>
              new BotAvatarGeneratorError({
                cause,
                message:
                  "Grok Build is unavailable and OpenRouter could not supply a video. Check the OpenRouter connection. Your previous avatar is unchanged.",
              }),
          ),
        );
        result = yield* invoke("pack");
      }
      if (result.timedOut || result.code !== 0) {
        // Only report known signals. A custom renderer can write credentials to stderr.
        const video =
          mode === "animate" &&
          ((yield* existing(path.join(outputDir, "source.mp4"))) ||
            (yield* existing(path.join(outputDir, "backup.mp4"))));
        const reason = result.timedOut
          ? "timed out"
          : /private video storage/i.test(result.stderr)
            ? "requires private video storage"
            : /visual checks/i.test(result.stderr)
              ? "failed visual checks"
              : /webp.*decod|decod.*webp|libwebpdemux/i.test(result.stderr)
                ? "WebP decoder unavailable"
                : "stopped";
        return yield* new BotAvatarGeneratorError({
          message: `The host avatar generator ${reason}. ${video ? "Video output was present during processing." : "No local video output was found."}`,
        });
      }
      return outputDir;
    });
    const existing = (file: string) =>
      fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
    const failed = (cause: unknown) =>
      isGeneratorError(cause)
        ? cause
        : new BotAvatarGeneratorError({ message: "The host avatar generator could not run." });
    return {
      canDraw: Boolean(generator) || nativeStudio,
      canAnimate: true,
      stills: Effect.fn("BotAvatarGenerator.stills")(function* (description: string) {
        if (!generator && !nativeStudio) return yield* unavailable;
        const dir = yield* run("stills", { description, count: BOT_AVATAR_OPTION_COUNT });
        const files = Array.from({ length: BOT_AVATAR_OPTION_COUNT }, (_, index) =>
          path.join(dir, `option-${index + 1}.webp`),
        );
        for (const file of files)
          if (!(yield* existing(file)))
            return yield* new BotAvatarGeneratorError({
              message: `The host avatar generator did not write ${path.basename(file)}.`,
            });
        const background = path.join(dir, "background.webp");
        return { images: files, ...((yield* existing(background)) ? { background } : {}) };
      }, Effect.mapError(failed)),
      animate: Effect.fn("BotAvatarGenerator.animate")(function* (
        description: string,
        still: string,
      ) {
        const dir = yield* run("animate", { description, still, clips: BOT_AVATAR_CLIPS });
        const clips: Partial<Record<BotAvatarClip, string>> = {};
        for (const clip of BOT_AVATAR_CLIPS) {
          const file = path.join(dir, `${clip}.webp`);
          if (yield* existing(file)) clips[clip] = file;
        }
        const cutOut = path.join(dir, "still.webp");
        return (yield* existing(cutOut)) ? { still: cutOut, clips } : { clips };
      }, Effect.mapError(failed)),
    };
  }),
);
