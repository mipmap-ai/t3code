import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applyThreadTagChange,
  defaultThreadTagColor,
  THREAD_TAG_COLORS,
  ThreadTagColors,
  ThreadTagName,
} from "./threadTags.ts";
import { ServerSettings } from "./settings.ts";

const decodeThreadTagColors = Schema.decodeUnknownSync(ThreadTagColors);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeTagName = Schema.decodeUnknownExit(ThreadTagName);

describe("ThreadTagName", () => {
  it("trims and caps names at 40 characters on one line", () => {
    const ok = (value: string) => decodeTagName(value)._tag === "Success";
    expect([ok("Release"), ok("x".repeat(40)), ok("x".repeat(41)), ok(""), ok("a\nb")]).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("applyThreadTagChange", () => {
  it("adds and removes by name ignoring case, keeping the spelling already there", () => {
    const steps: Array<[string, boolean]> = [
      ["Release", true],
      ["release", true],
      ["UI", true],
      ["RELEASE", false],
      ["missing", false],
      ["ui", false],
    ];
    const history: Array<ReadonlyArray<string>> = [];
    let tags: ReadonlyArray<string> = [];
    for (const [tag, tagged] of steps) {
      tags = applyThreadTagChange(tags, tag, tagged);
      history.push(tags);
    }
    expect(history).toEqual([["Release"], ["Release"], ["Release", "UI"], ["UI"], ["UI"], []]);
  });

  it("returns the same array when nothing changes", () => {
    const tags = ["Release"];
    expect([
      applyThreadTagChange(tags, "release", true) === tags,
      applyThreadTagChange(tags, "other", false) === tags,
    ]).toEqual([true, true]);
  });
});

describe("thread tag colors", () => {
  it("hashes the same color for every spelling of a name", () => {
    expect(["release", "Release", " RELEASE "].map((name) => defaultThreadTagColor(name))).toEqual(
      Array.from({ length: 3 }, () => defaultThreadTagColor("release")),
    );
    expect(THREAD_TAG_COLORS.includes(defaultThreadTagColor("anything"))).toEqual(true);
  });

  it("drops registry entries that are not a palette color or a lowercased key", () => {
    expect(
      decodeThreadTagColors({
        release: "pink",
        Sidebar: "mint",
        perf: "magenta",
        ui: 4,
      }),
    ).toEqual({ release: "pink" });
  });

  it("defaults to no colors in server settings", () => {
    expect(decodeServerSettings({}).threadTagColors).toEqual({});
  });
});
