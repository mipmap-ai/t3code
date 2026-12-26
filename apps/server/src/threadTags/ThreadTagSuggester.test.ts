import { ThreadTagName } from "@t3tools/contracts/threadTags";
import { describe, expect, it } from "@effect/vitest";

import {
  buildJevTagSuggestionRequest,
  rankJevTagSuggestions,
  resolveTypeSafeConnectionFromValues,
} from "./ThreadTagSuggester.ts";

describe("ThreadTagSuggester", () => {
  it("requires explicit tag service credentials and a secure or local endpoint", () => {
    const env = { TYPESAFE_API_KEY: "fixture", TYPESAFE_BASE_URL: "https://tags.example.test/" };
    expect(resolveTypeSafeConnectionFromValues(env)).toEqual({
      baseUrl: "https://tags.example.test",
      apiKey: "fixture",
    });
    expect(
      resolveTypeSafeConnectionFromValues({
        TYPESAFE_BASE_URL: env.TYPESAFE_BASE_URL,
        PROXY_CLIENT_KEY: "unrelated",
      }),
    ).toBeNull();
    expect(
      resolveTypeSafeConnectionFromValues({
        ...env,
        TYPESAFE_BASE_URL: "http://tags.example.test",
      }),
    ).toBeNull();
    expect(
      resolveTypeSafeConnectionFromValues({ ...env, TYPESAFE_BASE_URL: "http://127.0.0.1:1234" }),
    ).toEqual({ baseUrl: "http://127.0.0.1:1234", apiKey: "fixture" });
  });

  it("builds a single batched Jev noul request skipping applied and duplicate tags", () => {
    const prepared = buildJevTagSuggestionRequest(
      {
        title: "Cut v0.1.17 release notes",
        projectName: "t3-code",
        branch: "release/0.1.17",
        existingTags: ["Desktop"],
        recentMessages: [
          { role: "system", text: "ignored" },
          { role: "user", text: "Prepare changelog and DMG signing" },
        ],
      },
      [
        { label: ThreadTagName.make("desktop") },
        { label: ThreadTagName.make("Release"), exampleTitles: ["Cut v0.1.16"] },
        { label: ThreadTagName.make("RELEASE") },
        { label: ThreadTagName.make("Perf") },
      ],
    );

    expect(prepared?.candidates).toEqual([
      { id: "tag_0", label: "Release" },
      { id: "tag_1", label: "Perf" },
    ]);
    expect(prepared?.body).toMatchObject({
      model: "jev-latest",
      state: {
        thread: {
          title: "Cut v0.1.17 release notes",
          project: "t3-code",
          branch: "release/0.1.17",
          existingTags: ["Desktop"],
          recentMessages: [{ role: "user", text: "Prepare changelog and DMG signing" }],
        },
        existingTagExamples: {
          Release: ["Cut v0.1.16"],
        },
      },
    });
  });

  it("ranks noul answers above threshold, sorted descending, capped at 3", () => {
    const result = rankJevTagSuggestions(
      [
        { id: "tag_0", label: "Release" },
        { id: "tag_1", label: "Desktop" },
        { id: "tag_2", label: "Perf" },
        { id: "tag_3", label: "Mobile" },
        { id: "tag_4", label: "Auth" },
      ],
      {
        answers: {
          tag_0: { type: "noul", noul: 0.91 },
          tag_1: { type: "noul", noul: 0.72 },
          tag_2: { type: "noul", noul: 0.84 },
          tag_3: { type: "noul", noul: 0.61 },
          tag_4: { type: "noul", noul: 0.21 },
        },
      },
    );

    expect(result).toEqual({
      source: "jev",
      suggestions: [
        { tag: "Release", score: 0.91 },
        { tag: "Perf", score: 0.84 },
        { tag: "Desktop", score: 0.72 },
      ],
    });
  });
});
