import {
  PICK_DARKROOM_COLOR,
  PICK_PLINTH_COLOR,
  PICK_STAGE_COLOR,
} from "@t3tools/client-runtime/picks";
import type { PickDisplay } from "@t3tools/contracts/picks";

import type { NativeLayoutMetrics } from "../../lib/reserved-regions";

/**
 * Calibrated achromatic darkroom tokens + Material 3 dark surface accents.
 * Option plinths ALWAYS stay `#21252c` (even when selected) so chromatic fill never shifts
 * perceived colour or contrast of adjacent media.
 */
export const PICKS_COLORS = {
  darkroom: PICK_DARKROOM_COLOR,
  chrome: "#1d2026",
  plinth: PICK_PLINTH_COLOR,
  stage: PICK_STAGE_COLOR,
  primary: "#a8c7fa",
  onPrimary: "#062e6f",
  primaryContainer: "#0842a0",
  onPrimaryContainer: "#d3e3fd",
  secondaryContainer: "#394457",
  onSecondaryContainer: "#d3e3fd",
  surfaceContainerHigh: "#282c34",
  outline: "#8e918f",
  outlineVariant: "#444746",
  onSurface: "#e3e3e3",
  onSurfaceVariant: "#c4c7c5",
  error: "#f2b8b5",
  onError: "#601410",
  errorContainer: "#8c1d18",
  onErrorContainer: "#f9dedc",
  warningSurface: "#3d2f18",
  warningText: "#f6c87a",
  scrim: "rgba(0, 0, 0, 0.56)",
} as const;

export const PICKS_EXPANDED_MIN_WIDTH = 840;
export const PICKS_MIN_HINGE_GAP = 24;
export const PICKS_EDGE_PADDING = 16;
export const PICKS_PLINTH_FOOTER_HEIGHT = 40;
export const PICKS_EXACT_MAT = 12;
export const PICKS_BORDER_TOTAL = 4;

export interface PicksViewportLayout {
  readonly isExpanded: boolean;
  readonly hasHingeSplit: boolean;
  readonly width: number;
  readonly height: number;
  readonly leftWidth: number;
  readonly rightWidth: number;
  readonly hingeWidth: number;
  readonly hingeLeft: number;
  readonly hingeRight: number;
}

export function derivePicksViewport(
  windowWidth: number,
  windowHeight: number,
  metrics: NativeLayoutMetrics | null,
): PicksViewportLayout {
  const width = Math.max(windowWidth, 320);
  const height = Math.max(windowHeight, 480);
  const division = metrics?.reservedRegions.find(
    (region) => region.kind === "division" && region.height >= height / 2,
  );
  const isExpanded =
    width >= PICKS_EXPANDED_MIN_WIDTH ||
    (metrics?.horizontalSizeClass === "regular" && width >= 700) ||
    division !== undefined;

  if (!isExpanded) {
    const inner = Math.max(width - PICKS_EDGE_PADDING * 2, 240);
    return {
      isExpanded: false,
      hasHingeSplit: false,
      width,
      height,
      leftWidth: inner,
      rightWidth: 0,
      hingeWidth: 0,
      hingeLeft: width,
      hingeRight: width,
    };
  }

  let hingeLeft: number;
  let hingeRight: number;
  if (division !== undefined) {
    const divCenter = division.x + division.width / 2;
    const halfGap = Math.max(division.width, PICKS_MIN_HINGE_GAP) / 2;
    hingeLeft = Math.round(divCenter - halfGap);
    hingeRight = Math.round(divCenter + halfGap);
  } else {
    const center = width / 2;
    const halfGap = PICKS_MIN_HINGE_GAP / 2;
    hingeLeft = Math.round(center - halfGap);
    hingeRight = Math.round(center + halfGap);
  }

  const hingeWidth = Math.max(hingeRight - hingeLeft, PICKS_MIN_HINGE_GAP);
  const leftWidth = Math.max(hingeLeft - PICKS_EDGE_PADDING, 160);
  const rightWidth = Math.max(width - hingeRight - PICKS_EDGE_PADDING, 160);

  return {
    isExpanded: true,
    hasHingeSplit: true,
    width,
    height,
    leftWidth,
    rightWidth,
    hingeWidth,
    hingeLeft,
    hingeRight,
  };
}

export function fitsSplitStage(input: {
  readonly optionCount: number;
  readonly display: PickDisplay | undefined;
  readonly viewport: PicksViewportLayout;
  readonly stageHeight: number;
}): boolean {
  if (input.display === undefined) return true;
  const cardW = input.display.width + PICKS_EXACT_MAT * 2 + PICKS_BORDER_TOTAL;
  const cardH =
    input.display.height + PICKS_EXACT_MAT * 2 + PICKS_PLINTH_FOOTER_HEIGHT + PICKS_BORDER_TOTAL;
  const gap = 12;

  if (input.viewport.hasHingeSplit) {
    const paneW = Math.min(input.viewport.leftWidth, input.viewport.rightWidth);
    if (input.optionCount <= 2) {
      return cardW <= paneW && cardH <= input.stageHeight;
    }
    const twoInPaneRow = cardW * 2 + gap <= paneW && cardH <= input.stageHeight;
    const twoStackedPerPane = cardW <= paneW && cardH * 2 + gap <= input.stageHeight;
    return twoInPaneRow || twoStackedPerPane;
  }

  const innerW = input.viewport.leftWidth;
  if (input.optionCount <= 2) {
    const stacked = cardW <= innerW && cardH * 2 + gap <= input.stageHeight;
    const sideBySide = cardW * 2 + gap <= innerW && cardH <= input.stageHeight;
    return stacked || sideBySide;
  }
  return cardW * 2 + gap <= innerW && cardH * 2 + gap <= input.stageHeight;
}

export interface LoupeGeometry {
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly translateX: number;
  readonly translateY: number;
  readonly reticleWidth: number;
  readonly reticleHeight: number;
}

export function computeLoupeGeometry(input: {
  readonly zoom: 2.5 | 4;
  readonly loupeX: number;
  readonly loupeY: number;
  readonly displayedWidth: number;
  readonly displayedHeight: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
}): LoupeGeometry {
  const dispW = Math.max(input.displayedWidth, 1);
  const dispH = Math.max(input.displayedHeight, 1);
  const cellW = Math.max(input.cellWidth, 1);
  const cellH = Math.max(input.cellHeight, 1);
  const u = Math.min(Math.max(input.loupeX, 0), 1);
  const v = Math.min(Math.max(input.loupeY, 0), 1);

  const contentWidth = dispW * input.zoom;
  const contentHeight = dispH * input.zoom;

  const rawX = cellW / 2 - u * contentWidth;
  const rawY = cellH / 2 - v * contentHeight;

  const minX = Math.min(0, cellW - contentWidth);
  const minY = Math.min(0, cellH - contentHeight);

  const translateX =
    contentWidth <= cellW ? (cellW - contentWidth) / 2 : Math.min(0, Math.max(minX, rawX));
  const translateY =
    contentHeight <= cellH ? (cellH - contentHeight) / 2 : Math.min(0, Math.max(minY, rawY));

  const reticleWidth = Math.min(dispW, cellW / input.zoom);
  const reticleHeight = Math.min(dispH, cellH / input.zoom);

  return {
    contentWidth,
    contentHeight,
    translateX,
    translateY,
    reticleWidth,
    reticleHeight,
  };
}

export function canPickInBlink(input: {
  readonly flipping: boolean;
  readonly hasAnswer: boolean;
  readonly seenCount: number;
  readonly optionCount: number;
}): boolean {
  if (!input.flipping || input.hasAnswer) return true;
  return input.seenCount >= input.optionCount;
}

export function firstUnseenOptionNumber(
  seen: ReadonlySet<number>,
  optionCount: number,
): number | null {
  for (let i = 0; i < optionCount; i += 1) {
    if (!seen.has(i)) return i + 1;
  }
  return null;
}
