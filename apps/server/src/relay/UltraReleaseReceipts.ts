import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export type ReleaseBuild = {
  readonly platform: "Android" | "iOS" | "macOS";
  readonly build: string;
};

const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const decodePlay = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("published"),
      revision: Revision,
      versionCode: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_100_000_000 })),
    }),
  ),
);
const decodeAssignment = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      revision: Revision,
      platform: Schema.Literals(["IOS", "MAC_OS"]),
      build: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,9}$/)),
      assignedAt: Schema.DateTimeUtcFromString,
    }),
  ),
);
const assignmentName = /^assigned-([a-f0-9]{40})-(IOS|MAC_OS)-([1-9][0-9]{0,9})\.json$/;

const readReceipt = Effect.fn("UltraReleaseReceipts.readReceipt")(
  function* <A, E>(file: string, decode: (source: string) => Effect.Effect<A, E>) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.lstat(file);
    if (info.type !== "File" || Number(info.size) > 4096) return null;
    return yield* decode(yield* fs.readFileString(file));
  },
  Effect.orElseSucceed(() => null),
);

export const readReleaseBuilds = Effect.fn("UltraReleaseReceipts.readReleaseBuilds")(
  function* (home: string, channel: "play" | "testflight") {
    const path = yield* Path.Path;
    if (channel === "play") {
      const receipt = yield* readReceipt(path.join(home, ".ultra-play", "state.json"), decodePlay);
      return receipt
        ? [{ platform: "Android", build: String(receipt.versionCode) } satisfies ReleaseBuild]
        : [];
    }
    const fs = yield* FileSystem.FileSystem;
    const directory = path.join(home, ".ultra-apple", "state");
    const names = yield* fs.readDirectory(directory);
    const builds: ReleaseBuild[] = [];
    for (const platform of ["IOS", "MAC_OS"] as const) {
      const candidates = names
        .flatMap((name) => {
          const match = assignmentName.exec(name);
          return match && match[2] === platform && match[3]
            ? [{ name, revision: match[1], build: match[3] }]
            : [];
        })
        .sort((a, b) => b.build.length - a.build.length || b.build.localeCompare(a.build));
      for (const candidate of candidates) {
        const receipt = yield* readReceipt(path.join(directory, candidate.name), decodeAssignment);
        if (
          receipt &&
          receipt.platform === platform &&
          receipt.revision === candidate.revision &&
          receipt.build === candidate.build
        ) {
          builds.push({ platform: platform === "IOS" ? "iOS" : "macOS", build: receipt.build });
          break;
        }
      }
    }
    return builds;
  },
  Effect.orElseSucceed((): ReleaseBuild[] => []),
);
