import type { PreviewMiniPlayerPosition, PreviewMiniPlayerSize } from "~/previewMiniPlayerStore";

import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_EDGE_GAP,
  PREVIEW_MINI_PLAYER_GRIP_HEIGHT,
  type PreviewMiniPlayerFrame,
} from "./previewMiniPlayerLayout";

const EXPANDED_CONTENT_INSET = 8;
export const PREVIEW_MINI_PLAYER_NUDGE_PX = 20;
const NUDGE_STEPS: Partial<Record<string, PreviewMiniPlayerPosition>> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

/**
 * An expanded player covers the conversation above the composer. The source keeps its shape, so a
 * phone or a fixed browser viewport sits centered under the toggle strip instead of stretching.
 */
export function resolveExpandedPreviewMiniPlayer(input: {
  readonly container: PreviewMiniPlayerSize;
  readonly composerHeight: number;
  readonly source: PreviewMiniPlayerSize;
}): { readonly area: PreviewMiniPlayerFrame; readonly frame: PreviewMiniPlayerFrame } {
  const { container, composerHeight, source } = input;
  const gap = PREVIEW_MINI_PLAYER_EDGE_GAP;
  const area = {
    x: gap,
    y: gap,
    width: Math.max(1, container.width - gap * 2),
    height: Math.max(1, container.height - Math.max(0, composerHeight) - gap * 2),
  };
  const room = {
    width: Math.max(1, area.width - EXPANDED_CONTENT_INSET * 2),
    height: Math.max(1, area.height - PREVIEW_MINI_PLAYER_GRIP_HEIGHT - EXPANDED_CONTENT_INSET),
  };
  const scale = Math.min(room.width / source.width, room.height / source.height);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  return {
    area,
    frame: {
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y + PREVIEW_MINI_PLAYER_GRIP_HEIGHT + (room.height - height) / 2),
      width,
      height,
    },
  };
}

/** Where an arrow key on the move grip sends a floating player; null for other keys. */
export function nudgePreviewMiniPlayer(
  key: string,
  frame: PreviewMiniPlayerFrame,
  container: PreviewMiniPlayerSize,
): PreviewMiniPlayerPosition | null {
  const step = Object.hasOwn(NUDGE_STEPS, key) ? NUDGE_STEPS[key] : undefined;
  if (!step) return null;
  return clampPreviewMiniPlayerPosition(
    {
      x: frame.x + step.x * PREVIEW_MINI_PLAYER_NUDGE_PX,
      y: frame.y + step.y * PREVIEW_MINI_PLAYER_NUDGE_PX,
    },
    container,
    frame,
  );
}
