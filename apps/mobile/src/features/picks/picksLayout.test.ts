import { describe, expect, it } from "vite-plus/test";

import {
  canPickInBlink,
  computeLoupeGeometry,
  derivePicksViewport,
  firstUnseenOptionNumber,
  fitsSplitStage,
  PICKS_COLORS,
} from "./picksLayout";

describe("picksLayout", () => {
  it("keeps darkroom surfaces strictly achromatic and plinth colour neutral", () => {
    expect({
      darkroom: PICKS_COLORS.darkroom,
      plinth: PICKS_COLORS.plinth,
      stage: PICKS_COLORS.stage,
    }).toEqual({
      darkroom: "#181b20",
      plinth: "#21252c",
      stage: "#2a2e36",
    });
  });

  it("derives compact vs. unfolded hinge-safe viewports", () => {
    const pixel = derivePicksViewport(410, 914, null);
    expect(pixel).toEqual({
      isExpanded: false,
      hasHingeSplit: false,
      width: 410,
      height: 914,
      leftWidth: 378,
      rightWidth: 0,
      hingeWidth: 0,
      hingeLeft: 410,
      hingeRight: 410,
    });

    const foldUnfolded = derivePicksViewport(884, 796, null);
    expect(foldUnfolded).toEqual({
      isExpanded: true,
      hasHingeSplit: true,
      width: 884,
      height: 796,
      leftWidth: 414,
      rightWidth: 414,
      hingeWidth: 24,
      hingeLeft: 430,
      hingeRight: 454,
    });
  });

  it("auto-blinks exact display boxes when they exceed split stage dimensions", () => {
    const pixel = derivePicksViewport(410, 914, null);
    const fold = derivePicksViewport(884, 796, null);

    expect(
      fitsSplitStage({
        optionCount: 2,
        display: { width: 240, height: 240, pixelated: true },
        viewport: pixel,
        stageHeight: 520,
      }),
    ).toBe(false);

    expect(
      fitsSplitStage({
        optionCount: 2,
        display: { width: 240, height: 240, pixelated: true },
        viewport: fold,
        stageHeight: 520,
      }),
    ).toBe(true);
  });

  it("computes true on-screen loupe magnification and exact reticle bounds", () => {
    const geo = computeLoupeGeometry({
      zoom: 4,
      loupeX: 0.5,
      loupeY: 0.5,
      displayedWidth: 240,
      displayedHeight: 240,
      cellWidth: 160,
      cellHeight: 160,
    });
    expect(geo).toEqual({
      contentWidth: 960,
      contentHeight: 960,
      translateX: -400,
      translateY: -400,
      reticleWidth: 40,
      reticleHeight: 40,
    });
  });

  it("blocks first Blink verdict until every option has been viewed", () => {
    expect(canPickInBlink({ flipping: true, hasAnswer: false, seenCount: 1, optionCount: 2 })).toBe(
      false,
    );
    expect(canPickInBlink({ flipping: true, hasAnswer: false, seenCount: 2, optionCount: 2 })).toBe(
      true,
    );
    expect(canPickInBlink({ flipping: true, hasAnswer: true, seenCount: 1, optionCount: 2 })).toBe(
      true,
    );
    expect(firstUnseenOptionNumber(new Set([0]), 3)).toBe(2);
    expect(firstUnseenOptionNumber(new Set([0, 1, 2]), 3)).toBeNull();
  });
});
