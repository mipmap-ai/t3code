import { describe, expect, it } from "@effect/vitest";

import { pickRequestDeletedWake, pickRequestWake } from "./pickWake.ts";

const batch = {
  batchId: "turn-item:pick-request:b",
  title: "Round",
  questions: [
    { id: "q1", prompt: "Which?", options: [] },
    { id: "q2", prompt: "Which?", options: [] },
  ],
  answers: { q1: { choice: "a" }, q2: { choice: "tie", note: "same" } },
};
const json = (indent?: number) =>
  JSON.stringify(
    {
      batchId: batch.batchId,
      title: "Round",
      answers: [
        { questionId: "q1", choice: "a" },
        { questionId: "q2", choice: "tie", note: "same" },
      ],
    },
    null,
    indent,
  );
const full = [
  'The user answered the picks "Round": 2 of 2 questions.',
  "",
  "- q1 → a",
  "- q2 → tie (can't tell). Note: same",
  "",
  "```json",
  json(2),
  "```",
].join("\n");
const compact = [
  'The user answered the picks "Round": 2 of 2 questions.',
  "",
  "```json",
  json(),
  "```",
].join("\n");
const notification = {
  source: { kind: "background_task" },
  outcome: "completed",
  summary: "Answers to picks: Round",
};

describe("pickRequestWake", () => {
  it("lists every answer and the same as JSON, then JSON alone past the limit, then nothing", () => {
    expect([
      pickRequestWake(batch, full.length),
      pickRequestWake(batch, full.length - 1),
      pickRequestWake(batch, compact.length - 1),
    ]).toEqual([{ text: full, notification }, { text: compact, notification }, undefined]);
  });
});

describe("pickRequestDeletedWake", () => {
  it("has the agent continue without optional picks, and ask what next about required ones", () => {
    const wake = (required: boolean) =>
      pickRequestDeletedWake({ batchId: batch.batchId, title: "Round", required });
    const text = (required: boolean, next: string) =>
      [
        `The user deleted the picks "Round" without sending any answers. ${next}`,
        "",
        "```json",
        JSON.stringify(
          { batchId: batch.batchId, title: "Round", status: "deleted", required },
          null,
          2,
        ),
        "```",
      ].join("\n");
    const deleted = {
      source: { kind: "background_task" },
      outcome: "cancelled",
      summary: "Picks deleted: Round",
    };
    expect([wake(false), wake(true)]).toEqual([
      { text: text(false, "They were optional: continue without them."), notification: deleted },
      {
        text: text(
          true,
          "You marked these picks required, so don't carry on as if they were answered: ask the user what they want to do next.",
        ),
        notification: deleted,
      },
    ]);
  });
});
