import { IsoDateTime, MessageId } from "@t3tools/contracts/baseSchemas";
import { MAX_TURN_BOOKMARK_TEXT_LENGTH } from "@t3tools/contracts/turnBookmarks";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMobileTurnBookmarkRecord,
  sortMobileTurnBookmarks,
  truncateBookmarkPreview,
} from "./mobileTurnBookmarks.logic";

describe("mobileTurnBookmarks.logic", () => {
  it("truncates long preview text to contract max length", () => {
    expect(truncateBookmarkPreview("  hello\n\tworld  ")).toBe("hello world");
    expect(truncateBookmarkPreview("   ")).toBeNull();
    const long = "x".repeat(MAX_TURN_BOOKMARK_TEXT_LENGTH + 50);
    const truncated = truncateBookmarkPreview(long);
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBe(MAX_TURN_BOOKMARK_TEXT_LENGTH);
    expect(truncated!.endsWith("…")).toBe(true);
  });

  it("builds and sorts bookmark records newest first", () => {
    const first = buildMobileTurnBookmarkRecord({
      messageId: MessageId.make("msg-1"),
      userPrompt: "First prompt",
      assistantPreview: "First reply",
      now: IsoDateTime.make("2026-12-12T10:00:00.000Z"),
    });
    const second = buildMobileTurnBookmarkRecord({
      messageId: MessageId.make("msg-2"),
      userPrompt: "Second prompt",
      assistantPreview: "Second reply",
      now: IsoDateTime.make("2026-12-12T11:00:00.000Z"),
    });

    expect(sortMobileTurnBookmarks([first, second]).map((b) => b.messageId)).toEqual([
      second.messageId,
      first.messageId,
    ]);
  });
});
