/** A circle around the head, as fractions of the square art: its center and diameter. */
export interface Headshot {
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

/** Decoded pixels in reading order; `opaque` says whether the pixel at an index is solid. */
export interface Silhouette {
  readonly width: number;
  readonly height: number;
  readonly opaque: (index: number) => boolean;
}

const GRID = 64;
/** For a still without readable transparency. */
const FALLBACK: Headshot = { x: 0.5, y: 0.34, size: 0.6 };

/**
 * Generated characters stand anywhere in their tile, so no fixed crop finds every face. The head is
 * the highest part thicker than a horn, hat brim or wisp of smoke, and its size follows from how
 * much of the tile the character fills.
 */
export function silhouetteHeadshot({ width, height, opaque }: Silhouette): Headshot {
  const side = Math.max(width, height);
  const solid = Array.from({ length: GRID * GRID }, (_, cell) => {
    const x = Math.floor((((cell % GRID) + 0.5) * side) / GRID - (side - width) / 2);
    const y = Math.floor(((Math.floor(cell / GRID) + 0.5) * side) / GRID - (side - height) / 2);
    return x >= 0 && x < width && y >= 0 && y < height && opaque(y * width + x);
  });
  const scale = Math.sqrt(solid.filter(Boolean).length);
  const radius = Math.max(2, Math.round(scale * 0.16));
  const size = Math.min(GRID * 0.7, Math.max(GRID * 0.4, scale * 0.95));
  const fits = (x: number, y: number) => {
    if (x < radius || x >= GRID - radius || y >= GRID - radius) return false;
    for (let dy = -radius; dy <= radius; dy++)
      for (let dx = -radius; dx <= radius; dx++)
        if (dx * dx + dy * dy <= radius * radius && !solid[(y + dy) * GRID + x + dx]) return false;
    return true;
  };
  const columns = Array.from({ length: GRID }, (_, x) => x);
  for (let y = radius; y < GRID - radius; y++) {
    const peak = columns.find((x) => fits(x, y));
    if (peak === undefined) continue;
    // Two ears start at about the same height; the face is between them.
    const crown = columns.filter(
      (x) => Math.abs(x - peak) < size * 0.7 && (fits(x, y) || fits(x, y + 1) || fits(x, y + 2)),
    );
    return {
      x: ((crown[0] ?? peak) + (crown.at(-1) ?? peak) + 1) / 2 / GRID,
      y: (y - radius + size * 0.38) / GRID,
      size: size / GRID,
    };
  }
  return FALLBACK;
}

// A still never changes under its attachment id, so each is measured once per session.
const measured = new Map<string, Headshot | "pending">();
const listeners = new Set<() => void>();
export function subscribeHeadshots(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
/** Undefined until `measureHeadshot` has read this still. */
export function measuredHeadshot(still: string | undefined): Headshot | undefined {
  const found = still === undefined ? undefined : measured.get(still);
  return found === "pending" ? undefined : found;
}
/** `read` decodes the still with whatever the platform offers. */
export async function measureHeadshot(still: string, read: () => Promise<Silhouette>) {
  if (measured.has(still)) return;
  measured.set(still, "pending");
  measured.set(still, await read().then(silhouetteHeadshot, () => FALLBACK));
  for (const listener of listeners) listener();
}

const percent = (fraction: number) => `${fraction * 100}%` as const;
/** Places the square art so the headshot's circle exactly fills the round lens around it. */
export function headshotLayout({ x, y, size }: Headshot) {
  return {
    width: percent(1 / size),
    height: percent(1 / size),
    left: percent(0.5 - x / size),
    top: percent(0.5 - y / size),
  };
}
