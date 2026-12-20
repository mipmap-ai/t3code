import { describe, expect, it } from "vite-plus/test";

import {
  nudgePreviewMiniPlayer,
  PREVIEW_MINI_PLAYER_NUDGE_PX,
  resolveExpandedPreviewMiniPlayer,
} from "./previewMiniPlayerExpansion";
import {
  PREVIEW_MINI_PLAYER_EDGE_GAP,
  PREVIEW_MINI_PLAYER_GRIP_HEIGHT,
  PREVIEW_MINI_PLAYER_TOP_GAP,
} from "./previewMiniPlayerLayout";

const container = { width: 1_000, height: 700 };
const gap = PREVIEW_MINI_PLAYER_EDGE_GAP;

describe("resolveExpandedPreviewMiniPlayer", () => {
  it("covers the conversation above the composer and keeps a phone's shape", () => {
    const { area, frame } = resolveExpandedPreviewMiniPlayer({
      container,
      composerHeight: 150,
      source: { width: 390, height: 844 },
    });
    expect(area).toEqual({ x: gap, y: gap, width: 1_000 - gap * 2, height: 550 - gap * 2 });
    expect(frame.y).toBeGreaterThanOrEqual(area.y + PREVIEW_MINI_PLAYER_GRIP_HEIGHT);
    expect(frame.y + frame.height).toBeLessThanOrEqual(area.y + area.height);
    expect(frame.width / frame.height).toBeCloseTo(390 / 844, 2);
    expect(Math.abs(frame.x + frame.width / 2 - container.width / 2)).toBeLessThanOrEqual(1);
  });

  it("lets a wide browser source fill the width under the toggle strip", () => {
    const { area, frame } = resolveExpandedPreviewMiniPlayer({
      container,
      composerHeight: 0,
      source: { width: 1_600, height: 400 },
    });
    expect(frame.x).toBeGreaterThan(area.x);
    expect(frame.x + frame.width).toBeLessThan(area.x + area.width);
    expect(frame.width / frame.height).toBeCloseTo(4, 1);
  });
});

describe("nudgePreviewMiniPlayer", () => {
  const frame = { x: 300, y: 200, width: 200, height: 150 };

  it("moves by a fixed step for arrow keys and ignores other keys", () => {
    expect(nudgePreviewMiniPlayer("ArrowLeft", frame, container)).toEqual({
      x: 300 - PREVIEW_MINI_PLAYER_NUDGE_PX,
      y: 200,
    });
    expect(nudgePreviewMiniPlayer("ArrowDown", frame, container)).toEqual({
      x: 300,
      y: 200 + PREVIEW_MINI_PLAYER_NUDGE_PX,
    });
    expect(nudgePreviewMiniPlayer("Enter", frame, container)).toBeNull();
  });

  it("keeps the grip strip inside the canvas", () => {
    expect(
      nudgePreviewMiniPlayer("ArrowUp", { ...frame, y: PREVIEW_MINI_PLAYER_TOP_GAP }, container),
    ).toEqual({ x: 300, y: PREVIEW_MINI_PLAYER_TOP_GAP });
  });
});
