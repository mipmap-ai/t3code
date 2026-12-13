import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const MAX_TURN_BOOKMARKS_PER_THREAD = 500;
export const MAX_TURN_BOOKMARK_TEXT_LENGTH = 500;

const TurnBookmarkPreviewText = Schema.NullOr(
  Schema.String.check(Schema.isMaxLength(MAX_TURN_BOOKMARK_TEXT_LENGTH)),
);

export const TurnBookmarkRecord = Schema.Struct({
  messageId: MessageId,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  userPrompt: TurnBookmarkPreviewText,
  assistantPreview: TurnBookmarkPreviewText,
});
export type TurnBookmarkRecord = typeof TurnBookmarkRecord.Type;

export const TurnBookmarksSubscribeInput = Schema.Struct({
  threadId: ThreadId,
});
export type TurnBookmarksSubscribeInput = typeof TurnBookmarksSubscribeInput.Type;

export const TurnBookmarksSnapshot = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
  bookmarks: Schema.Array(TurnBookmarkRecord),
});
export type TurnBookmarksSnapshot = typeof TurnBookmarksSnapshot.Type;

export const TurnBookmarksUpsertInput = Schema.Struct({
  threadId: ThreadId,
  bookmarks: Schema.Array(TurnBookmarkRecord).check(
    Schema.isMaxLength(MAX_TURN_BOOKMARKS_PER_THREAD),
  ),
  preserveExisting: Schema.optionalKey(Schema.Boolean),
});
export type TurnBookmarksUpsertInput = typeof TurnBookmarksUpsertInput.Type;

export const TurnBookmarksRemoveInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export type TurnBookmarksRemoveInput = typeof TurnBookmarksRemoveInput.Type;

export const TurnBookmarksClearThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type TurnBookmarksClearThreadInput = typeof TurnBookmarksClearThreadInput.Type;

export class TurnBookmarksError extends Schema.TaggedError<
  TurnBookmarksError,
  { readonly brand: unique symbol }
>()("TurnBookmarksError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
