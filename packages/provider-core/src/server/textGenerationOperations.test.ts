import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("generateThreadTitle maxTitleChars", () => {
  const longProfile =
    "Diagnoses CI build failures, test regressions, and release pipelines. Also inspects home WLED porch lights and smart-home patio lighting for malfunctions and outages.";

  it("truncates standard thread titles at 120 chars when maxTitleChars is omitted", async () => {
    const textGeneration = fromRunner("test", (request) =>
      decodeJsonReply(
        request,
        "test",
        JSON.stringify({ title: longProfile, needsRefinement: false }),
      ),
    );
    const result = await textGeneration
      .generateThreadTitle({
        cwd: "/",
        message: "Fix build failure",
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      })
      .pipe(Effect.runPromise);
    expect(result.title.length).toBeLessThanOrEqual(120);
    expect(result.title.endsWith("...")).toBe(true);
  });

  it("preserves full Bot search profiles up to maxTitleChars (240) without 120-char truncation", async () => {
    const textGeneration = fromRunner("test", (request) =>
      decodeJsonReply(
        request,
        "test",
        JSON.stringify({ title: longProfile, needsRefinement: false }),
      ),
    );
    const result = await textGeneration
      .generateThreadTitle({
        cwd: "/",
        message: "Prism Bot evidence",
        maxTitleChars: 240,
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      })
      .pipe(Effect.runPromise);
    expect(result.title).toBe(longProfile);
  });
});
