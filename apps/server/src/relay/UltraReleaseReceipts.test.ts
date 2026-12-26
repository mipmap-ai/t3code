import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { readReleaseBuilds } from "./UltraReleaseReceipts.ts";

const revision = "a".repeat(40);

describe("Ultra release receipts", () => {
  it.effect("only reports a published Play version with a valid revision and version code", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      assert.deepEqual(yield* readReleaseBuilds(home, "play"), []);
      const directory = path.join(home, ".ultra-play");
      yield* fs.makeDirectory(directory);
      const file = path.join(directory, "state.json");
      const valid = { status: "published", versionCode: 42, revision };
      for (const change of [
        { status: "committing" },
        { status: "reserved" },
        { revision: "bad" },
        { versionCode: 0 },
        { versionCode: 1.5 },
        { versionCode: "42" },
        { versionCode: 2_100_000_001 },
      ]) {
        yield* fs.writeFileString(file, JSON.stringify({ ...valid, ...change }));
        assert.deepEqual(yield* readReleaseBuilds(home, "play"), []);
      }
      yield* fs.writeFileString(file, JSON.stringify(valid));
      assert.deepEqual(yield* readReleaseBuilds(home, "play"), [
        { platform: "Android", build: "42" },
      ]);
      assert.deepEqual(yield* readReleaseBuilds(home, "testflight"), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "selects the highest matching assignment per platform despite incomplete or mismatched markers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const directory = path.join(home, ".ultra-apple", "state");
        yield* fs.makeDirectory(directory, { recursive: true });
        const marker = (platform: string, build: string) =>
          path.join(directory, `assigned-${revision}-${platform}-${build}.json`);
        const assignment = (platform: string, build: string) => ({
          platform,
          build,
          revision,
          assignedAt: "2026-12-14T05:19:06Z",
        });
        yield* fs.writeFileString(marker("IOS", "18"), "{");
        yield* fs.writeFileString(
          marker("IOS", "17"),
          JSON.stringify({ ...assignment("IOS", "17"), revision: "b".repeat(40) }),
        );
        yield* fs.writeFileString(marker("IOS", "16"), JSON.stringify(assignment("MAC_OS", "16")));
        yield* fs.writeFileString(marker("IOS", "15"), JSON.stringify(assignment("IOS", "14")));
        yield* fs.writeFileString(
          marker("IOS", "14"),
          JSON.stringify({ ...assignment("IOS", "14"), assignedAt: "invalid" }),
        );
        yield* fs.writeFileString(
          marker("IOS", "19") + ".new",
          JSON.stringify(assignment("IOS", "19")),
        );
        yield* fs.writeFileString(
          marker("IOS", "20"),
          JSON.stringify(assignment("IOS", "20")) + " ".repeat(4096),
        );
        assert.deepEqual(yield* readReleaseBuilds(home, "testflight"), []);
        for (const receipt of [
          assignment("IOS", "9"),
          assignment("IOS", "13"),
          assignment("MAC_OS", "12"),
        ]) {
          yield* fs.writeFileString(
            marker(receipt.platform, receipt.build),
            JSON.stringify(receipt),
          );
        }
        assert.deepEqual(yield* readReleaseBuilds(home, "testflight"), [
          { platform: "iOS", build: "13" },
          { platform: "macOS", build: "12" },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
