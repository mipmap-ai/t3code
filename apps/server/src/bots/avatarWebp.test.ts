import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { checkWebpContainer } from "./avatarWebp.ts";

const asset = (name: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFile(
      import.meta.dirname +
        "/../../../../packages/client-runtime/assets/bot-portal/capybara-" +
        name +
        ".webp",
    ),
  ).pipe(Effect.provide(NodeFileSystem.layer));

it.effect("keeps a moving clip out of the reduced-motion slot", () =>
  Effect.gen(function* () {
    const clip = yield* asset("work");
    const still = yield* asset("idle-still");
    expect(checkWebpContainer(clip, true)).toBe("ok");
    expect(checkWebpContainer(still, false)).toBe("ok");
    expect(checkWebpContainer(clip, false)).toBe("not_webp");
    expect(checkWebpContainer(still, true)).toBe("not_animated");
  }),
);

it.effect("rejects an empty animation and a truncated frame even with matching RIFF lengths", () =>
  Effect.gen(function* () {
    const clip = yield* asset("found");
    for (const end of [30, 44, clip.length - 1]) {
      const damaged = Buffer.from(clip.subarray(0, end));
      damaged.writeUInt32LE(end - 8, 4);
      expect(checkWebpContainer(damaged, true)).toBe("not_webp");
    }
  }),
);
