import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Tags match by exact spelling and case after trimming. */
export const ThreadTag = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A thread tag must be a single line of text." : true,
  ),
);
export type ThreadTag = typeof ThreadTag.Type;

export const THREAD_TAG_NAME_MAX_LENGTH = 40;

/** A tag name a client may add: trimmed, one line, at most 40 characters. Names match ignoring case. */
export const ThreadTagName = ThreadTag.check(Schema.isMaxLength(THREAD_TAG_NAME_MAX_LENGTH)).pipe(
  Schema.brand("ThreadTagName"),
);
export type ThreadTagName = typeof ThreadTagName.Type;

/** Tags read back from storage or a peer. Lenient so a later tag rule never fails a whole thread. */
export const StoredThreadTags = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

/** The identity of a tag name: two names are the same tag when their keys are equal. */
export function threadTagKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Adds or removes a tag, matching names by key. Adding keeps the spelling already on the thread;
 * removing drops every spelling of it. Returns the same array when nothing changes.
 */
export function applyThreadTagChange(
  tags: ReadonlyArray<string>,
  tag: string,
  tagged: boolean,
): ReadonlyArray<string> {
  const key = threadTagKey(tag);
  const has = tags.some((existing) => threadTagKey(existing) === key);
  if (tagged) return has ? tags : [...tags, tag];
  return has ? tags.filter((existing) => threadTagKey(existing) !== key) : tags;
}

export const THREAD_TAG_COLORS = ["blue", "violet", "orange", "mint", "pink", "yellow"] as const;
export const ThreadTagColor = Schema.Literals(THREAD_TAG_COLORS);
export type ThreadTagColor = typeof ThreadTagColor.Type;
const isThreadTagColor = Schema.is(ThreadTagColor);

/** The color a tag shows until someone picks one: an FNV-1a hash of its key over the palette. */
export function defaultThreadTagColor(name: string): ThreadTagColor {
  let hash = 0x811c9dc5;
  for (const char of threadTagKey(name)) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return THREAD_TAG_COLORS[hash % THREAD_TAG_COLORS.length] ?? "blue";
}

/** Tag colors by tag key. Entries that aren't a palette color drop alone, so a hand edit can't reset the rest. */
export const ThreadTagColors = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, ThreadTagColor),
    SchemaTransformation.transform<
      Readonly<Record<string, ThreadTagColor>>,
      Readonly<Record<string, unknown>>
    >({
      decode: (entries) =>
        Object.fromEntries(
          Object.entries(entries).flatMap(([key, color]) =>
            isThreadTagColor(color) && key === threadTagKey(key) ? [[key, color] as const] : [],
          ),
        ),
      encode: (entries) => entries,
    }),
  ),
);
export type ThreadTagColors = typeof ThreadTagColors.Type;

export const ThreadTagSuggestionCandidate = Schema.Struct({
  label: ThreadTagName,
  exampleTitles: Schema.optional(Schema.Array(Schema.String)),
});
export type ThreadTagSuggestionCandidate = typeof ThreadTagSuggestionCandidate.Type;

export const ThreadTagSuggestInput = Schema.Struct({
  threadId: ThreadId,
  availableTags: Schema.Array(ThreadTagSuggestionCandidate),
});
export type ThreadTagSuggestInput = typeof ThreadTagSuggestInput.Type;

export const ThreadTagSuggestion = Schema.Struct({
  tag: Schema.String,
  score: Schema.Number,
});
export type ThreadTagSuggestion = typeof ThreadTagSuggestion.Type;

export const ThreadTagSuggestResult = Schema.Struct({
  suggestions: Schema.Array(ThreadTagSuggestion),
  source: Schema.Literals(["jev", "unavailable"]),
});
export type ThreadTagSuggestResult = typeof ThreadTagSuggestResult.Type;
