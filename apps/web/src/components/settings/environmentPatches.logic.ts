import type { ExecutionEnvironmentPatch } from "@t3tools/contracts/environment";

export interface SplitPatchDescription {
  readonly headline: string;
  readonly included: ReadonlyArray<string>;
}

const SENTENCE_BOUNDARY = /(?<=[.!?])\s+(?=[A-Z0-9"'`(])/;

export function splitPatchDescription(
  patch: Pick<ExecutionEnvironmentPatch, "summary" | "features">,
): SplitPatchDescription {
  const trimmed = patch.summary.trim();
  const explicit = [
    ...new Set((patch.features ?? []).map((item) => item.trim()).filter((item) => item !== "")),
  ];
  if (explicit.length > 0) {
    return { headline: trimmed, included: explicit };
  }
  if (trimmed === "") {
    return { headline: "", included: [] };
  }
  const sentences = trimmed
    .split(SENTENCE_BOUNDARY)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");
  if (sentences.length <= 1) {
    return { headline: trimmed, included: [] };
  }
  return {
    headline: sentences[0]!,
    included: [...new Set(sentences.slice(1))],
  };
}
