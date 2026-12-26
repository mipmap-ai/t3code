import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedReflowOffset,
  resolveThreadFeedSubmissionAnchor,
} from "./thread-feed-scroll-position";

describe("resolveThreadFeedSubmissionAnchor", () => {
  it("anchors the first user message in a thread", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "first-message",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBe("first-message");
  });

  // regression: #7897 stop pushing follow-up messages to the top
  it("does not anchor a thread that has already started a turn", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "second-message",
        hasStartedTurn: true,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBeNull();
  });
});

describe("resolveThreadFeedReflowAnchor", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const positions = [0, 100, 2100];
  const sizes = [100, 2000, 50];
  const state = {
    start: 0,
    end: 2,
    positionAtIndex: (index: number) => positions[index]!,
    sizeAtIndex: (index: number) => sizes[index]!,
  };

  // regression: #45206 width changes anchor the passage under the reading line, not a row's top
  it("anchors the reading line's place inside a long row whose top is off screen", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 1600)).toEqual({
      key: "b",
      ratio: 0.75,
      size: 2000,
    });
  });

  it("finds no anchor when the reading line is past the visible rows", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 2150)).toBeUndefined();
  });
});

describe("resolveThreadFeedReflowOffset", () => {
  it("keeps the anchored passage on the reading line across width and height reflows", () => {
    expect(
      resolveThreadFeedReflowOffset({
        position: 2400,
        size: 3200,
        anchor: { key: "b", ratio: 0.75, size: 2000 },
        rowTopOffset: 1100,
        previousScrollLength: 800,
        scrollLength: 800,
        contentLength: 6000,
      }),
    ).toBe(4400);

    // Viewport height change shifts the center reading line by half the height delta.
    expect(
      resolveThreadFeedReflowOffset({
        position: 2400,
        size: 3200,
        anchor: { key: "b", ratio: 0.75, size: 2000 },
        rowTopOffset: 1100,
        previousScrollLength: 800,
        scrollLength: 1000,
        contentLength: 6000,
      }),
    ).toBe(4300);

    // Clamps to valid scroll bounds when content shrinks.
    expect(
      resolveThreadFeedReflowOffset({
        position: 2400,
        size: 3200,
        anchor: { key: "b", ratio: 0.75, size: 2000 },
        rowTopOffset: 1100,
        previousScrollLength: 800,
        scrollLength: 800,
        contentLength: 4800,
      }),
    ).toBe(4000);

    // Preserves negative top-inset offsets on platforms with automatic content insets.
    expect(
      resolveThreadFeedReflowOffset({
        position: 0,
        size: 100,
        anchor: { key: "a", ratio: 0.5, size: 100 },
        rowTopOffset: -50,
        previousScrollLength: 800,
        scrollLength: 800,
        contentLength: 2000,
        minOffset: -120,
      }),
    ).toBe(-50);
  });
});
