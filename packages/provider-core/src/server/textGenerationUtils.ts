import { TextGenerationError } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isTextGenerationError = Schema.is(TextGenerationError);
const decodeJsonThreadTitle = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String })),
);

export function toJsonSchemaObject(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(Schema.toType(schema), {
    onExcessProperty: "error",
  });
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return { ...document.schema, $defs: document.definitions };
  }
  return document.schema;
}

export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = value.charCodeAt(maxChars - 1);
  const truncated = value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
  return `${truncated}\n\n[truncated]`;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function sliceWholeGraphemes(value: string, maxUnits: number): string {
  let result = "";
  for (const { segment } of graphemeSegmenter.segment(value)) {
    if (result.length + segment.length > maxUnits) break;
    result += segment;
  }
  return result;
}

export function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  return sliceWholeGraphemes(withoutTrailingPeriod, 72).trimEnd() || "Update project files";
}

export function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

const MAX_THREAD_TITLE_CHARS = 120;

function trimCustomTextToLimit(text: string, limit: number): string {
  const slice = sliceWholeGraphemes(text, limit);
  const sentenceCut = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
  );
  if (sentenceCut >= Math.floor(limit * 0.5)) {
    return slice.slice(0, sentenceCut + 1).trim();
  }
  const wordSlice = sliceWholeGraphemes(text, Math.max(1, limit - 3));
  const lastSpace = wordSlice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(limit * 0.6) ? wordSlice.slice(0, lastSpace) : wordSlice;
  return `${cut.trimEnd()}...`;
}

export function sanitizeThreadTitle(raw: string, maxChars?: number): string {
  // Unwrap a JSON-formatted title before truncation can cut off the closing brace.
  const decoded = decodeJsonThreadTitle(raw);
  const title = Option.isSome(decoded) ? decoded.value.title : raw;
  const hasCustomLimit = maxChars !== undefined && Number.isFinite(maxChars);
  const limit = hasCustomLimit ? Math.max(4, Math.floor(maxChars)) : MAX_THREAD_TITLE_CHARS;
  const candidate = hasCustomLimit ? title.trim() : (title.trim().split(/\r?\n/g)[0]?.trim() ?? "");
  const normalized = candidate
    .replace(/^(['"`])((?:(?!\1).)*)\1$/s, "$2")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized || normalized.trim().length === 0) {
    return hasCustomLimit ? "" : "New thread";
  }

  if (normalized.length <= limit) {
    return normalized;
  }

  if (hasCustomLimit) {
    return trimCustomTextToLimit(normalized, limit);
  }

  return `${sliceWholeGraphemes(normalized, MAX_THREAD_TITLE_CHARS - 3).trimEnd()}...`;
}

function cliLabel(cliName: string): string {
  const capitalized = cliName.charAt(0).toUpperCase() + cliName.slice(1);
  return `${capitalized} CLI (\`${cliName}\`)`;
}

export function normalizeCliError(
  cliName: string,
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (isTextGenerationError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes(`Command not found: ${cliName}`) ||
      lower.includes(`spawn ${cliName}`) ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: `${cliLabel(cliName)} is required but not available on PATH.`,
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: fallback,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}
