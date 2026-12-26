import type { IsoDateTime, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_TURN_BOOKMARK_TEXT_LENGTH,
  type TurnBookmarkRecord,
} from "@t3tools/contracts/turnBookmarks";

export function truncateBookmarkPreview(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= MAX_TURN_BOOKMARK_TEXT_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_TURN_BOOKMARK_TEXT_LENGTH - 1)}…`;
}

export function buildMobileTurnBookmarkRecord(input: {
  readonly messageId: MessageId;
  readonly userPrompt?: string | null | undefined;
  readonly assistantPreview?: string | null | undefined;
  readonly now: IsoDateTime;
}): TurnBookmarkRecord {
  return {
    messageId: input.messageId,
    createdAt: input.now,
    updatedAt: input.now,
    userPrompt: truncateBookmarkPreview(input.userPrompt),
    assistantPreview: truncateBookmarkPreview(input.assistantPreview),
  };
}

export function sortMobileTurnBookmarks(
  bookmarks: ReadonlyArray<TurnBookmarkRecord>,
): ReadonlyArray<TurnBookmarkRecord> {
  return [...bookmarks].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
