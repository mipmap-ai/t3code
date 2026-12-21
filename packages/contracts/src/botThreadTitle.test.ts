import { describe, expect, it } from "vite-plus/test";

import { botThreadTitle, botThreadTopic, parseBotThreadTitle } from "./botThreadTitle.ts";

describe("botThreadTopic", () => {
  const topic = (assignment: string, triggerName?: string) =>
    botThreadTopic({ botName: "Snow Patrol", assignment, triggerName });

  it("keeps the user's own question or assignment, minus greetings and politeness", () => {
    expect(topic("hi — what's the forecast feed refresh interval?")).toBe(
      "What's the forecast feed refresh interval?",
    );
    expect(topic("Could you please add a clamp helper.")).toBe("Add a clamp helper");
    expect(topic("\n\n## Storm checklist for the lift crew\nmore detail")).toBe(
      "Storm checklist for the lift crew",
    );
  });

  it("gives no topic when the text only says to run", () => {
    for (const text of ["Run now", "Can you check now?", "hi", "  ", "snow patrol", "Go!"])
      expect(topic(text)).toBeUndefined();
  });

  it("prefers a scheduled trigger's name over its long prompt", () => {
    expect(topic("Run npm audit and file advisories for anything high.", "Dependency audit")).toBe(
      "Dependency audit",
    );
  });

  it("shortens long text at a word boundary", () => {
    const long = topic(
      "Why does the snow-depth chart dip below zero after a thaw when the sensors report fine values",
    );
    expect(long).toBe("Why does the snow-depth chart dip below zero after a thaw…");
    expect(long!.length).toBeLessThanOrEqual(61);
  });
});

describe("parseBotThreadTitle", () => {
  it("reads launch titles with and without a topic", () => {
    expect(parseBotThreadTitle(botThreadTitle("Snow Patrol", "Clamp snow depth"))).toEqual({
      botName: "Snow Patrol",
      topic: "Clamp snow depth",
    });
    expect(parseBotThreadTitle(botThreadTitle("Snow Patrol"))).toEqual({
      botName: "Snow Patrol",
      topic: undefined,
    });
    expect(parseBotThreadTitle("Clamp snow depth")).toBeUndefined();
  });

  it("matches a known Bot name that itself contains the separator", () => {
    expect(parseBotThreadTitle("◇ Ops · Night · Audit", ["Ops", "Ops · Night"])).toEqual({
      botName: "Ops · Night",
      topic: "Audit",
    });
  });
});
