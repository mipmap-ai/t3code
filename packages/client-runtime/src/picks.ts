import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  PICK_TIE,
  type PickDisplay,
  type PickViewChoice,
  type PicksBatchView,
} from "@t3tools/contracts/picks";

export type PickRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "pick_request" }>;

export type PickerAnswer = {
  readonly choice: PickViewChoice;
  readonly note?: string;
};

/** What a key does in the picker, given where focus is. */
export type PickerKeyAction =
  | { readonly type: "choose"; readonly choice: PickViewChoice }
  | { readonly type: "move"; readonly delta: -1 | 1 }
  | { readonly type: "step-radio"; readonly delta: -1 | 1 }
  | { readonly type: "pan-loupe"; readonly du: number; readonly dv: number }
  | { readonly type: "next-unanswered" }
  | { readonly type: "focus-note" }
  | { readonly type: "note-last-answered" }
  | { readonly type: "leave-note" }
  | { readonly type: "flip"; readonly delta: -1 | 1 }
  | { readonly type: "send" }
  | { readonly type: "play-pause" }
  | { readonly type: "half-speed" }
  | { readonly type: "replay" }
  | { readonly type: "step"; readonly delta: -1 | 1 }
  | { readonly type: "toggle-blink" }
  | { readonly type: "toggle-loupe" }
  | { readonly type: "toggle-diff" }
  | { readonly type: "toggle-raw" }
  | { readonly type: "toggle-shortcuts" };

/** Keys that repeat while held; every other picker key acts once per press. */
const REPEATING_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", ",", "."]);

const LOUPE_KEY_STEP = 0.05;

/**
 * Maps a picker keydown to its action. `mod` is the platform's send modifier (⌘ on macOS, Ctrl
 * elsewhere): with Enter it sends, from the note too. While the note has focus, keys type text;
 * Escape and Enter leave it.
 */
export function pickerKeyAction(input: {
  readonly key: string;
  readonly optionCount: number;
  readonly allowTie: boolean;
  readonly noteFocused: boolean;
  /** Focus sits on a `role="radio"` inside the question's radiogroup. */
  readonly radioFocused?: boolean;
  /** Another interactive control (a button or link) currently holds focus. */
  readonly controlFocused?: boolean;
  /** An input method editor is composing text. */
  readonly composing?: boolean;
  /** The send modifier is held. */
  readonly mod: boolean;
  /** Another modifier than Shift and the send modifier is held. */
  readonly modified: boolean;
  readonly shift: boolean;
  readonly repeat: boolean;
  readonly flip: boolean;
  readonly canBlink?: boolean;
  readonly canLoupe?: boolean;
  readonly loupe?: boolean;
  readonly canDiff?: boolean;
  readonly canToggleRaw?: boolean;
  readonly video: boolean;
}): PickerKeyAction | null {
  if (input.composing) return null;
  if (input.repeat && !REPEATING_KEYS.has(input.key)) return null;
  if (input.key === "Enter" && input.mod && !input.modified && !input.shift) {
    return { type: "send" };
  }
  if (input.noteFocused) {
    if (input.key === "Escape") return { type: "leave-note" };
    const plainEnter = input.key === "Enter" && !input.shift && !input.mod && !input.modified;
    return plainEnter ? { type: "leave-note" } : null;
  }
  if (input.mod || input.modified) return null;
  if (input.controlFocused && input.key === " ") return null;
  if (input.key === "?") return { type: "toggle-shortcuts" };
  const key = input.key.toLowerCase();
  if (input.shift) {
    if (key === "n" && !input.repeat) return { type: "note-last-answered" };
    if (key === "f" && input.flip && !input.repeat) return { type: "flip", delta: -1 };
    if (input.loupe) {
      if (key === "arrowleft") return { type: "pan-loupe", du: -LOUPE_KEY_STEP, dv: 0 };
      if (key === "arrowright") return { type: "pan-loupe", du: LOUPE_KEY_STEP, dv: 0 };
      if (key === "arrowup") return { type: "pan-loupe", du: 0, dv: -LOUPE_KEY_STEP };
      if (key === "arrowdown") return { type: "pan-loupe", du: 0, dv: LOUPE_KEY_STEP };
    }
    return null;
  }
  if (input.radioFocused) {
    if (key === "arrowleft" || key === "arrowup") return { type: "step-radio", delta: -1 };
    if (key === "arrowright" || key === "arrowdown") return { type: "step-radio", delta: 1 };
  }
  switch (key) {
    case "arrowleft":
      return { type: "move", delta: -1 };
    case "arrowright":
      return { type: "move", delta: 1 };
    case "u":
      return { type: "next-unanswered" };
    case "n":
      return { type: "focus-note" };
    case "b":
      return input.canBlink ? { type: "toggle-blink" } : null;
    case "z":
      return input.canLoupe ? { type: "toggle-loupe" } : null;
    case "d":
      return input.canDiff ? { type: "toggle-diff" } : null;
    case "m":
      return input.canToggleRaw ? { type: "toggle-raw" } : null;
    case "f":
      return input.flip ? { type: "flip", delta: 1 } : null;
    case "0":
      return input.allowTie ? { type: "choose", choice: PICK_TIE } : null;
  }
  if (input.video) {
    if (key === " ") return { type: "play-pause" };
    if (key === "s") return { type: "half-speed" };
    if (key === "r") return { type: "replay" };
    if (key === ",") return { type: "step", delta: -1 };
    if (key === ".") return { type: "step", delta: 1 };
  }
  const place = /^[1-4]$/.test(key) ? Number(key) - 1 : -1;
  return place >= 0 && place < input.optionCount ? { type: "choose", choice: place } : null;
}

/** The first question without an answer after `index`, wrapping; null when every other one has one. */
export function nextUnanswered(
  answers: ReadonlyArray<PickerAnswer | undefined>,
  index: number,
): number | null {
  for (let step = 1; step < answers.length; step += 1) {
    const candidate = (index + step) % answers.length;
    if (answers[candidate] === undefined) return candidate;
  }
  return null;
}

/** The first question without an answer, or null when all have one. */
export function firstUnanswered(answers: ReadonlyArray<PickerAnswer | undefined>): number | null {
  const index = answers.findIndex((answer) => answer === undefined);
  return index === -1 ? null : index;
}

/** Moves `delta` questions, staying inside the batch. */
export function movedQuestion(index: number, delta: -1 | 1, total: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(total - 1, 0));
}

/** The server's answers, with the ones this window saved since it last read them. */
export function pickerAnswers(
  view: Pick<PicksBatchView, "questions">,
  saved: ReadonlyMap<number, PickerAnswer>,
): ReadonlyArray<PickerAnswer | undefined> {
  return view.questions.map((question, index) => saved.get(index) ?? question.answer);
}

export function pickerProgress(answers: ReadonlyArray<PickerAnswer | undefined>) {
  const answered = answers.filter((answer) => answer !== undefined).length;
  return { answered, total: answers.length, complete: answered === answers.length };
}

/** The neutral darkroom backdrop behind the comparison viewport, in both themes. */
export const PICK_DARKROOM_COLOR = "#181b20";
/** The neutral dark-room colour behind every option, in both themes. */
export const PICK_STAGE_COLOR = "#2a2e36";
/** The studio plinth colour beneath every option stage, in both themes. */
export const PICK_PLINTH_COLOR = "#21252c";
/** A card's border (2 px each side) and its 36 px studio plinth around the stage. */
export const PICK_CARD_CHROME = { width: 4, height: 40 } as const;
export const PICK_CARD_GAP = 16;
/** Neutral surround steps around exact media boxes, stepped down when space is tight. */
const PICK_MAT_STEPS = [12, 6, 0] as const;
/** Neutral surround steps around default-size media boxes, stepped down when space is tight. */
const PICK_FIT_MAT_STEPS = [16, 12, 6, 0] as const;
/** Smallest inner media box side in `fit` mode so tiny icons still have an easy click target. */
const PICK_MIN_FIT_BOX = 96;
/** The playback transport under video questions, with its gap. */
const PICK_PLAYBACK_ROW = 48;
/** Maximum media side at default size, by option count; sizes never grow with the window. */
const PICK_DEFAULT_STAGE: Readonly<Record<number, number>> = { 2: 480, 3: 320, 4: 240 };
/** Default stage sizes the picker steps down through when the content is narrower. */
const PICK_STAGE_STEPS = [480, 384, 320, 240, 192, 160] as const;

const PICK_TEXT_MIN_COL_WIDTH = 280;
const PICK_TEXT_MAX_COL_WIDTH = 560;
const PICK_TEXT_MAX_FLIP_WIDTH = 680;
const PICK_TEXT_MIN_ROW_HEIGHT = 180;
const PICK_TEXT_MIN_GRID_HEIGHT = 160;
const PICK_TEXT_MAX_ROW_HEIGHT = 520;
const PICK_TEXT_MAX_GRID_HEIGHT = 320;

export interface PickStageLayout {
  /** `fit`: a default-size cap the media scales down into. `exact`: the agent's box. */
  readonly kind: "fit" | "exact";
  readonly arrangement: "row" | "grid" | "flip";
  readonly width: number;
  readonly height: number;
  /** Neutral `#2a2e36` mat padding on each side around the media box, so corners never clip. */
  readonly mat: number;
  readonly pixelated: boolean;
  /** One box alone is bigger than the region, which then scrolls. */
  readonly oversized: boolean;
}

const cardSize = (width: number, height: number, mat: number) => ({
  width: width + 2 * mat + PICK_CARD_CHROME.width,
  height: height + 2 * mat + PICK_CARD_CHROME.height,
});

const rowFits = (count: number, width: number, height: number, mat: number, region: PickRegion) => {
  const card = cardSize(width, height, mat);
  return (
    count * card.width + PICK_CARD_GAP * (count - 1) <= region.width && card.height <= region.height
  );
};

const gridFits = (
  count: number,
  width: number,
  height: number,
  mat: number,
  region: PickRegion,
) => {
  const card = cardSize(width, height, mat);
  return (
    count >= 3 &&
    2 * card.width + PICK_CARD_GAP <= region.width &&
    2 * card.height + PICK_CARD_GAP <= region.height
  );
};

export interface PickRegion {
  readonly width: number;
  readonly height: number;
}

const longestSide = (size: PickRegion) => Math.max(size.width, size.height);

const positiveSizes = (sizes: ReadonlyArray<PickRegion | null>): ReadonlyArray<PickRegion> =>
  sizes.filter((size): size is PickRegion => size !== null && size.width > 0 && size.height > 0);

function fitInnerBox(cap: number, sizes: ReadonlyArray<PickRegion | null> | undefined): PickRegion {
  if (sizes === undefined) return { width: cap, height: cap };
  const loaded = positiveSizes(sizes);
  if (loaded.length === 0) {
    return { width: Math.min(cap, 192), height: Math.min(cap, 144) };
  }
  const side = Math.min(cap, ...loaded.map(longestSide));
  const drawn = loaded.map((size) => {
    const long = longestSide(size);
    return {
      width: Math.round((size.width * side) / long),
      height: Math.round((size.height * side) / long),
    };
  });
  const floor = Math.min(PICK_MIN_FIT_BOX, cap);
  return {
    width: Math.max(floor, ...drawn.map((box) => box.width)),
    height: Math.max(floor, ...drawn.map((box) => box.height)),
  };
}

/**
 * How a question's options are laid out in the region between the prompt and the footer: one row
 * when they fit, a 2×2 grid for 3 or 4 options, otherwise one at a time (flip). Adds a neutral
 * `#2a2e36` mat around the media whenever that keeps the best arrangement without scrolling.
 */
export function pickStageLayout(input: {
  readonly optionCount: number;
  readonly display: PickDisplay | undefined;
  readonly region: PickRegion;
  readonly video: boolean;
  readonly sizes?: ReadonlyArray<PickRegion | null> | undefined;
  readonly forceFlip?: boolean | undefined;
}): PickStageLayout {
  const region = {
    width: input.region.width,
    height: input.region.height - (input.video ? PICK_PLAYBACK_ROW : 0),
  };
  const count = input.optionCount;
  if (input.display === undefined) {
    const largest = PICK_DEFAULT_STAGE[count] ?? 160;
    const caps = PICK_STAGE_STEPS.filter((size) => size <= largest);
    const rowCap = input.forceFlip
      ? undefined
      : caps.find((cap) => {
          const box = fitInnerBox(cap, input.sizes);
          return rowFits(count, box.width, box.height, 0, region);
        });
    const gridCap =
      input.forceFlip || rowCap !== undefined || count < 3
        ? undefined
        : caps.find((cap) => {
            const box = fitInnerBox(cap, input.sizes);
            return gridFits(count, box.width, box.height, 0, region);
          });
    const aloneCap =
      caps.find((cap) => {
        const box = fitInnerBox(cap, input.sizes);
        return rowFits(1, box.width, box.height, 0, region);
      }) ??
      caps.at(-1) ??
      largest;
    const size = rowCap ?? gridCap ?? aloneCap;
    const arrangement = rowCap !== undefined ? "row" : gridCap !== undefined ? "grid" : "flip";
    const box = fitInnerBox(size, input.sizes);
    const mat =
      PICK_FIT_MAT_STEPS.find((pad) =>
        arrangement === "row"
          ? rowFits(count, box.width, box.height, pad, region)
          : arrangement === "grid"
            ? gridFits(count, box.width, box.height, pad, region)
            : rowFits(1, box.width, box.height, pad, region),
      ) ?? 0;
    return {
      kind: "fit",
      arrangement,
      width: size,
      height: size,
      mat,
      pixelated: false,
      oversized: false,
    };
  }
  const { width, height } = input.display;
  const arrangement = input.forceFlip
    ? "flip"
    : rowFits(count, width, height, 0, region)
      ? "row"
      : gridFits(count, width, height, 0, region)
        ? "grid"
        : "flip";
  const bare = cardSize(width, height, 0);
  const oversized = bare.width > region.width || bare.height > region.height;
  const mat = oversized
    ? 0
    : (PICK_MAT_STEPS.find((pad) =>
        arrangement === "row"
          ? rowFits(count, width, height, pad, region)
          : arrangement === "grid"
            ? gridFits(count, width, height, pad, region)
            : rowFits(1, width, height, pad, region),
      ) ?? 0);
  return {
    kind: "exact",
    arrangement,
    width,
    height,
    mat,
    pixelated: input.display.pixelated === true,
    oversized,
  };
}

/**
 * Fluid reading-plate layout for text options: 2 options side by side (`row`), 3–4 options in a
 * `2×2` `grid` when wide and tall enough, and single-plate `flip` (`Blink`) when narrow or forced.
 */
export function pickTextStageLayout(input: {
  readonly optionCount: number;
  readonly display: PickDisplay | undefined;
  readonly region: PickRegion;
  readonly forceFlip?: boolean | undefined;
}): PickStageLayout {
  if (input.display !== undefined) {
    return pickStageLayout({
      optionCount: input.optionCount,
      display: input.display,
      region: input.region,
      video: false,
      forceFlip: input.forceFlip,
    });
  }
  const { region, optionCount } = input;
  const canTwoColRow =
    !input.forceFlip &&
    optionCount === 2 &&
    rowFits(2, PICK_TEXT_MIN_COL_WIDTH, PICK_TEXT_MIN_ROW_HEIGHT, 0, region);
  if (canTwoColRow) {
    const width = Math.min(
      PICK_TEXT_MAX_COL_WIDTH,
      Math.floor((region.width - PICK_CARD_GAP) / 2) - PICK_CARD_CHROME.width,
    );
    const height = Math.min(
      PICK_TEXT_MAX_ROW_HEIGHT,
      Math.max(PICK_TEXT_MIN_ROW_HEIGHT, region.height - PICK_CARD_CHROME.height),
    );
    return {
      kind: "exact",
      arrangement: "row",
      width,
      height,
      mat: 0,
      pixelated: false,
      oversized: false,
    };
  }
  const canGrid =
    !input.forceFlip &&
    optionCount >= 3 &&
    gridFits(optionCount, PICK_TEXT_MIN_COL_WIDTH, PICK_TEXT_MIN_GRID_HEIGHT, 0, region);
  if (canGrid) {
    const width = Math.min(
      PICK_TEXT_MAX_COL_WIDTH,
      Math.floor((region.width - PICK_CARD_GAP) / 2) - PICK_CARD_CHROME.width,
    );
    const height = Math.min(
      PICK_TEXT_MAX_GRID_HEIGHT,
      Math.max(
        PICK_TEXT_MIN_GRID_HEIGHT,
        Math.floor((region.height - PICK_CARD_GAP) / 2) - PICK_CARD_CHROME.height,
      ),
    );
    return {
      kind: "exact",
      arrangement: "grid",
      width,
      height,
      mat: 0,
      pixelated: false,
      oversized: false,
    };
  }
  const flipWidth = Math.min(
    PICK_TEXT_MAX_FLIP_WIDTH,
    Math.max(160, region.width - PICK_CARD_CHROME.width),
  );
  const flipHeight = Math.min(
    PICK_TEXT_MAX_ROW_HEIGHT,
    Math.max(140, region.height - PICK_CARD_CHROME.height),
  );
  return {
    kind: "exact",
    arrangement: "flip",
    width: flipWidth,
    height: flipHeight,
    mat: 0,
    pixelated: false,
    oversized: false,
  };
}

export function pickTextStats(text: string): { readonly words: number; readonly lines: number } {
  const words = text.trim().length === 0 ? 0 : (text.trim().match(/\S+/g) ?? []).length;
  const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
  return { words, lines };
}

const LCS_DIRECT_CELL_LIMIT = 65_536;
const LCS_BIT_STRIP = 30;

function compareWordLists(left: ReadonlyArray<string>, right: ReadonlyArray<string>): number {
  const limit = Math.min(left.length, right.length);
  for (let idx = 0; idx < limit; idx += 1) {
    const a = left[idx] ?? "";
    const b = right[idx] ?? "";
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return left.length - right.length;
}

function compareLengthThenLex(left: ReadonlyArray<string>, right: ReadonlyArray<string>): number {
  if (left.length !== right.length) return left.length - right.length;
  return compareWordLists(left, right);
}

function exactBitLcsIdsInto(
  leftIds: Int32Array,
  lStart: number,
  lEnd: number,
  rightIds: Int32Array,
  rStart: number,
  rEnd: number,
  out: Array<readonly [number, number]>,
): void {
  const n = lEnd - lStart;
  const m = rEnd - rStart;
  if (n <= 0 || m <= 0) return;
  const goDownBits = new Uint32Array(Math.ceil((n * m) / 32));
  let nextRow = new Int32Array(m + 1);
  let currRow = new Int32Array(m + 1);
  for (let i = n - 1; i >= 0; i -= 1) {
    const leftId = leftIds[lStart + i] ?? -1;
    const rowBitBase = i * m;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (leftId === (rightIds[rStart + j] ?? -2)) {
        currRow[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        const down = nextRow[j] ?? 0;
        const across = currRow[j + 1] ?? 0;
        if (down >= across) {
          currRow[j] = down;
          const bitIndex = rowBitBase + j;
          const wordIdx = bitIndex >>> 5;
          goDownBits[wordIdx] = (goDownBits[wordIdx] ?? 0) | (1 << (bitIndex & 31));
        } else {
          currRow[j] = across;
        }
      }
    }
    const swap = nextRow;
    nextRow = currRow;
    currRow = swap;
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if ((leftIds[lStart + i] ?? -1) === (rightIds[rStart + j] ?? -2)) {
      out.push([lStart + i, rStart + j]);
      i += 1;
      j += 1;
    } else {
      const bitIndex = i * m + j;
      const goDown = (((goDownBits[bitIndex >>> 5] ?? 0) >>> (bitIndex & 31)) & 1) === 1;
      if (goDown) i += 1;
      else j += 1;
    }
  }
}

/**
 * Exact Allison–Dix 30-row bit-parallel LCS score row in O(n * ceil(m / 30)) time and O(m) space.
 * When `reverse` is false, `out[k]` is LCS(left[ls..le), right[rs..rs + k)).
 * When `reverse` is true, `out[k]` is LCS(rev(left[ls..le)), rev(right[re - k..re))).
 */
function scoreRowBitParallel(
  leftIds: Int32Array,
  ls: number,
  le: number,
  rightIds: Int32Array,
  rs: number,
  re: number,
  reverse: boolean,
  pm: Int32Array,
): Int32Array {
  const n = le - ls;
  const m = re - rs;
  const h = new Uint8Array(m);
  for (let stripStart = 0; stripStart < n; stripStart += LCS_BIT_STRIP) {
    const w = Math.min(LCS_BIT_STRIP, n - stripStart);
    const mask = (1 << w) - 1;
    for (let k = 0; k < w; k += 1) {
      const idx = reverse ? le - 1 - (stripStart + k) : ls + stripStart + k;
      const id = leftIds[idx] ?? -1;
      if (id >= 0) pm[id] = (pm[id] ?? 0) | (1 << k);
    }
    let v = 0;
    for (let j = 0; j < m; j += 1) {
      const rIdx = reverse ? re - 1 - j : rs + j;
      const rId = rightIds[rIdx] ?? -1;
      const matchMask = rId >= 0 ? (pm[rId] ?? 0) : 0;
      const a = ~v & mask;
      const b = a & matchMask;
      const sum = a + b + (h[j] ?? 0);
      const carries = sum ^ a ^ b;
      v ^= (carries ^ (carries >>> 1)) & mask;
      h[j] = (carries >>> w) & 1;
    }
    for (let k = 0; k < w; k += 1) {
      const idx = reverse ? le - 1 - (stripStart + k) : ls + stripStart + k;
      const id = leftIds[idx] ?? -1;
      if (id >= 0) pm[id] = 0;
    }
  }
  const out = new Int32Array(m + 1);
  let acc = 0;
  for (let j = 0; j < m; j += 1) {
    acc += h[j] ?? 0;
    out[j + 1] = acc;
  }
  return out;
}

/**
 * Exact linear-space Hirschberg divide-and-conquer LCS over encoded word IDs.
 * Uses O(m + vocab) memory (~256 KB max at 64 KB input) with zero window or band approximations.
 */
function hirschbergExactInto(
  leftIds: Int32Array,
  lStart: number,
  lEnd: number,
  rightIds: Int32Array,
  rStart: number,
  rEnd: number,
  pm: Int32Array,
  out: Array<readonly [number, number]>,
): void {
  let ls = lStart;
  let le = lEnd;
  let rs = rStart;
  let re = rEnd;
  while (ls < le && rs < re && leftIds[ls] === rightIds[rs]) {
    out.push([ls, rs]);
    ls += 1;
    rs += 1;
  }
  const suffix: Array<readonly [number, number]> = [];
  while (ls < le && rs < re && leftIds[le - 1] === rightIds[re - 1]) {
    le -= 1;
    re -= 1;
    suffix.push([le, re]);
  }
  const n = le - ls;
  const m = re - rs;
  if (n > 0 && m > 0) {
    if (n === 1) {
      const target = leftIds[ls] ?? -1;
      for (let j = rs; j < re; j += 1) {
        if (rightIds[j] === target) {
          out.push([ls, j]);
          break;
        }
      }
    } else if (n * m <= LCS_DIRECT_CELL_LIMIT) {
      exactBitLcsIdsInto(leftIds, ls, le, rightIds, rs, re, out);
    } else {
      const mid = ls + (n >>> 1);
      const top = scoreRowBitParallel(leftIds, ls, mid, rightIds, rs, re, false, pm);
      const bot = scoreRowBitParallel(leftIds, mid, le, rightIds, rs, re, true, pm);
      let bestK = 0;
      let bestScore = -1;
      for (let k = 0; k <= m; k += 1) {
        const score = (top[k] ?? 0) + (bot[m - k] ?? 0);
        if (score > bestScore) {
          bestScore = score;
          bestK = k;
        }
      }
      if (bestScore > 0) {
        hirschbergExactInto(leftIds, ls, mid, rightIds, rs, rs + bestK, pm, out);
        hirschbergExactInto(leftIds, mid, le, rightIds, rs + bestK, re, pm, out);
      }
    }
  }
  for (let idx = suffix.length - 1; idx >= 0; idx -= 1) {
    const pair = suffix[idx];
    if (pair !== undefined) out.push(pair);
  }
}

function canonicalPairIndices(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): ReadonlyArray<readonly [number, number]> {
  const cmp = compareLengthThenLex(left, right);
  if (cmp === 0) {
    return left.map((_, idx) => [idx, idx] as const);
  }
  if (cmp > 0) {
    return canonicalPairIndices(right, left).map(([rIdx, lIdx]) => [lIdx, rIdx] as const);
  }
  const vocab = new Map<string, number>();
  const leftIds = new Int32Array(left.length);
  for (let i = 0; i < left.length; i += 1) {
    const word = left[i] ?? "";
    let id = vocab.get(word);
    if (id === undefined) {
      id = vocab.size;
      vocab.set(word, id);
    }
    leftIds[i] = id;
  }
  const rightIds = new Int32Array(right.length);
  for (let j = 0; j < right.length; j += 1) {
    rightIds[j] = vocab.get(right[j] ?? "") ?? -1;
  }
  const pm = new Int32Array(vocab.size);
  const out: Array<readonly [number, number]> = [];
  hirschbergExactInto(leftIds, 0, left.length, rightIds, 0, right.length, pm, out);
  return out;
}

interface CommonSpine {
  readonly words: ReadonlyArray<string>;
  readonly positions: ReadonlyArray<Int32Array>;
}

function compareSpines(a: CommonSpine, b: CommonSpine): number {
  if (a.words.length !== b.words.length) return b.words.length - a.words.length;
  const wordCmp = compareWordLists(a.words, b.words);
  if (wordCmp !== 0) return wordCmp;
  for (let u = 0; u < a.positions.length; u += 1) {
    const posA = a.positions[u];
    const posB = b.positions[u];
    if (posA === undefined || posB === undefined) continue;
    for (let k = 0; k < posA.length; k += 1) {
      const diff = (posA[k] ?? 0) - (posB[k] ?? 0);
      if (diff !== 0) return diff;
    }
  }
  return 0;
}

function foldDistinctWordLists(
  distinct: ReadonlyArray<ReadonlyArray<string>>,
  order: ReadonlyArray<number>,
): CommonSpine {
  const firstIdx = order[0] ?? 0;
  const firstWords = distinct[firstIdx] ?? [];
  let words: ReadonlyArray<string> = firstWords;
  const posMap = new Map<number, Int32Array>();
  posMap.set(
    firstIdx,
    Int32Array.from({ length: firstWords.length }, (_, idx) => idx),
  );
  for (let step = 1; step < order.length; step += 1) {
    const uIdx = order[step] ?? 0;
    const target = distinct[uIdx] ?? [];
    const pairs = canonicalPairIndices(words, target);
    const nextWords = pairs.map(([sIdx]) => words[sIdx] ?? "");
    for (const [knownIdx, knownPos] of posMap) {
      const narrowed = new Int32Array(pairs.length);
      for (let k = 0; k < pairs.length; k += 1) {
        narrowed[k] = knownPos[pairs[k]?.[0] ?? 0] ?? 0;
      }
      posMap.set(knownIdx, narrowed);
    }
    const targetPos = new Int32Array(pairs.length);
    for (let k = 0; k < pairs.length; k += 1) {
      targetPos[k] = pairs[k]?.[1] ?? 0;
    }
    posMap.set(uIdx, targetPos);
    words = nextWords;
    if (words.length === 0) break;
  }
  return {
    words,
    positions: distinct.map((_, uIdx) => posMap.get(uIdx) ?? new Int32Array(0)),
  };
}

/**
 * Computes per-word kept (`false` = changed, `true` = shared) masks across `wordLists` (2–4 options).
 * Derives a single canonical common subsequence across all options and maps the exact same shared
 * words back to every plate, invariant to shuffled display order.
 */
export function pickWordSharedMasks(
  wordLists: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<boolean>> {
  if (wordLists.length <= 1) {
    return wordLists.map((words) => words.map(() => true));
  }
  if (wordLists.some((words) => words.length === 0)) {
    return wordLists.map((words) => words.map(() => false));
  }

  let commonVocab = new Set(wordLists[0]);
  for (let p = 1; p < wordLists.length; p += 1) {
    const next = new Set<string>();
    for (const word of wordLists[p] ?? []) {
      if (commonVocab.has(word)) next.add(word);
    }
    commonVocab = next;
    if (commonVocab.size === 0) {
      return wordLists.map((words) => words.map(() => false));
    }
  }

  const filtered = wordLists.map((words) => {
    const keptWords: Array<string> = [];
    const origIndices: Array<number> = [];
    for (let idx = 0; idx < words.length; idx += 1) {
      const word = words[idx] ?? "";
      if (commonVocab.has(word)) {
        keptWords.push(word);
        origIndices.push(idx);
      }
    }
    return { words: keptWords, origIndices: Int32Array.from(origIndices) };
  });

  const sortedUnique: Array<ReadonlyArray<string>> = [];
  for (const item of filtered) {
    if (!sortedUnique.some((existing) => compareLengthThenLex(existing, item.words) === 0)) {
      sortedUnique.push(item.words);
    }
  }
  sortedUnique.sort(compareLengthThenLex);

  const plateToUnique = filtered.map((item) =>
    sortedUnique.findIndex((unique) => compareLengthThenLex(unique, item.words) === 0),
  );

  if (sortedUnique.length === 1) {
    return wordLists.map((words, plate) => {
      const mask = Array.from({ length: words.length }, () => false);
      const orig = filtered[plate]?.origIndices;
      if (orig !== undefined) {
        for (const origIdx of orig) mask[origIdx] = true;
      }
      return mask;
    });
  }

  const orders: Array<ReadonlyArray<number>> = [];
  for (let a = 0; a < sortedUnique.length; a += 1) {
    for (let b = a + 1; b < sortedUnique.length; b += 1) {
      const rest: Array<number> = [];
      for (let c = 0; c < sortedUnique.length; c += 1) {
        if (c !== a && c !== b) rest.push(c);
      }
      orders.push([a, b, ...rest]);
    }
  }

  let bestSpine: CommonSpine | null = null;
  for (const order of orders) {
    const candidate = foldDistinctWordLists(sortedUnique, order);
    if (bestSpine === null || compareSpines(candidate, bestSpine) < 0) {
      bestSpine = candidate;
    }
  }

  return wordLists.map((words, plate) => {
    const mask = Array.from({ length: words.length }, () => false);
    const uIdx = plateToUnique[plate] ?? -1;
    const matchedPositions = uIdx >= 0 ? bestSpine?.positions[uIdx] : undefined;
    const orig = filtered[plate]?.origIndices;
    if (matchedPositions !== undefined && orig !== undefined) {
      for (const pos of matchedPositions) {
        const origIdx = orig[pos];
        if (origIdx !== undefined) mask[origIdx] = true;
      }
    }
    return mask;
  });
}

/** Where a candidate's rendered media sits inside its `stageWidth × stageHeight` stage box. */
export function pickDrawnMediaRect(input: {
  readonly natural: PickRegion | null | undefined;
  readonly innerBox: PickRegion;
  readonly layout: PickStageLayout;
  readonly longSide: number | null;
}): {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
} {
  const { natural, innerBox, layout, longSide } = input;
  if (natural === null || natural === undefined || natural.width <= 0 || natural.height <= 0) {
    return {
      left: layout.mat,
      top: layout.mat,
      width: innerBox.width,
      height: innerBox.height,
    };
  }
  const scale =
    layout.kind === "exact"
      ? Math.min(innerBox.width / natural.width, innerBox.height / natural.height)
      : Math.min(
          1,
          (longSide === null ? innerBox.width : Math.min(innerBox.width, longSide)) / natural.width,
          (longSide === null ? innerBox.height : Math.min(innerBox.height, longSide)) /
            natural.height,
        );
  const width = natural.width * scale;
  const height = natural.height * scale;
  return {
    left: layout.mat + (innerBox.width - width) / 2,
    top: layout.mat + (innerBox.height - height) / 2,
    width,
    height,
  };
}

/** What the size chip says: the agent's box, or how default-size media was drawn. */
export type PickSizeChip =
  | {
      readonly _tag: "Exact";
      readonly width: number;
      readonly height: number;
      readonly pixelated: boolean;
      readonly oversized: boolean;
    }
  /** Every option has this natural size and is drawn at it. */
  | { readonly _tag: "Actual"; readonly width: number; readonly height: number }
  /** Every option has one natural size, scaled down to this drawn size. */
  | { readonly _tag: "Scaled"; readonly width: number; readonly height: number }
  /** Options differ in natural size and are all drawn at this one size. */
  | { readonly _tag: "Matched"; readonly width: number; readonly height: number }
  /** Options differ in shape: they share only their longest side. */
  | { readonly _tag: "Mixed"; readonly side: number; readonly scaled: boolean };

/**
 * At default size, every option is drawn with this longest side: the stage's, or the smallest
 * option's own if that is shorter, so options match and none is scaled up. Null for an exact
 * box, or until some option's size is known.
 */
export function pickSharedSide(
  layout: PickStageLayout,
  sizes: ReadonlyArray<PickRegion | null> | undefined,
): number | null {
  if (layout.kind === "exact" || sizes === undefined) return null;
  const loaded = positiveSizes(sizes);
  if (loaded.length === 0) return null;
  return Math.min(layout.width, ...loaded.map(longestSide));
}

/**
 * The inner media box shared by every option card of the question (before adding `layout.mat`).
 * Exact boxes keep their requested size; default-size options tighten around the largest drawn
 * option so small images sit close together for side-by-side comparison instead of floating in a
 * 480 px void, while keeping every card of the question the same size.
 */
export function pickStageBox(
  layout: PickStageLayout,
  sizes: ReadonlyArray<PickRegion | null> | undefined,
): PickRegion {
  if (layout.kind === "exact") {
    return { width: layout.width, height: layout.height };
  }
  return fitInnerBox(layout.width, sizes);
}

/**
 * The size chip, from the sizes options are drawn at (see `pickSharedSide`). `sizes` holds each
 * option's natural size, null for one that failed; undefined until all are known. Never names a
 * size no option is drawn at.
 */
export function pickSizeChip(
  layout: PickStageLayout,
  sizes: ReadonlyArray<PickRegion | null> | undefined,
): PickSizeChip | null {
  if (layout.kind === "exact") {
    return {
      _tag: "Exact",
      width: layout.width,
      height: layout.height,
      pixelated: layout.pixelated,
      oversized: layout.oversized,
    };
  }
  const side = pickSharedSide(layout, sizes);
  if (side === null || sizes === undefined) return null;
  const loaded = positiveSizes(sizes);
  const drawn = loaded.map((size) => {
    const long = longestSide(size);
    return {
      width: Math.round((size.width * side) / long),
      height: Math.round((size.height * side) / long),
      scaled: side < long,
    };
  });
  const same = (list: ReadonlyArray<PickRegion>) =>
    list.every((size) => size.width === list[0]?.width && size.height === list[0]?.height);
  const scaled = drawn.some((size) => size.scaled);
  const [shown] = drawn;
  if (shown === undefined) return null;
  const box = { width: shown.width, height: shown.height };
  if (same(loaded)) return scaled ? { _tag: "Scaled", ...box } : { _tag: "Actual", ...box };
  if (same(drawn)) return { _tag: "Matched", ...box };
  return { _tag: "Mixed", side, scaled };
}

/** One progress cell per question in a row `width` wide: 4 to 24 px, 2 px apart from 8 px up. */
export function pickStripCells(count: number, width: number) {
  const fitted = (gap: number) => Math.floor((width - gap * Math.max(count - 1, 0)) / count);
  const wide = fitted(2);
  if (wide >= 8) return { cell: Math.min(wide, 24), gap: 2 };
  return { cell: Math.min(Math.max(fitted(1), 4), 24), gap: 1 };
}

/** The frame length used when a clip has shown fewer than two frames. */
export const PICK_FALLBACK_FRAME = 1 / 30;
/** Clips this close in length, or this far apart in time, count as the same. */
const PICK_CLIP_TOLERANCE = 0.05;

export interface PickClip {
  readonly currentTime: number;
  readonly duration: number;
}

const PICK_TIMESTAMP_QUANTIZATION_SEC = 0.0011;
const frameIndex = (time: number, frame: number) =>
  Math.floor((time + PICK_TIMESTAMP_QUANTIZATION_SEC) / frame);
const frameCount = (clip: PickClip, frame: number) =>
  Math.max(Math.round(clip.duration / frame), 1);

/** Clips whose learned frame intervals differ by at most 0.05% play at the same rate (separating 59.94/60, 48/50, 29.97/30, and 23.976/24/25 fps). */
const PICK_RELATIVE_RATE_TOLERANCE = 0.0005;

/** Each clip's frame length: one not learned yet takes the shortest learned one, or the fallback. */
export function pickFrameLengths(
  learned: ReadonlyArray<number | undefined>,
): ReadonlyArray<number> {
  const known = learned.filter((frame) => frame !== undefined);
  const fill = known.length === 0 ? PICK_FALLBACK_FRAME : Math.min(...known);
  return learned.map((frame) => frame ?? fill);
}

const sameRate = (frames: ReadonlyArray<number>) => {
  if (frames.length <= 1) return true;
  const shortest = Math.min(...frames);
  const longest = Math.max(...frames);
  return shortest > 0 && (longest - shortest) / shortest <= PICK_RELATIVE_RATE_TOLERANCE;
};

/**
 * Where clips are, given each clip's frame length: a frame count when they share a rate and a
 * frame count, else the longest clip's seconds, saying whether their rates differ.
 */
export function pickPlaybackPosition(
  clips: ReadonlyArray<PickClip>,
  frames: ReadonlyArray<number>,
):
  | { readonly _tag: "Frame"; readonly current: number; readonly total: number }
  | {
      readonly _tag: "Seconds";
      readonly current: number;
      readonly total: number;
      readonly mixedRates: boolean;
    }
  | null {
  const [first] = clips;
  if (first === undefined || !Number.isFinite(first.duration)) return null;
  const mixedRates = !sameRate(frames);
  const frame = frames.length === 0 ? PICK_FALLBACK_FRAME : Math.min(...frames);
  const leaderIndex = pickLeaderClipIndex(clips, frames) ?? 0;
  const leader = clips[leaderIndex] ?? first;
  const leaderFrame = frames[leaderIndex] ?? frame;
  const total = frameCount(leader, leaderFrame);
  if (
    !mixedRates &&
    clips.every(
      (clip, idx) =>
        frameCount(clip, frames[idx] ?? leaderFrame) === total && frameCount(clip, frame) === total,
    )
  ) {
    return {
      _tag: "Frame",
      current: Math.min(frameIndex(leader.currentTime, leaderFrame), total - 1) + 1,
      total,
    };
  }
  const longest = clips.reduce((best, clip) => (clip.duration > best.duration ? clip : best));
  return { _tag: "Seconds", current: longest.currentTime, total: longest.duration, mixedRates };
}

/** The time one frame back or forward, wrapping, at the middle of that frame so it shows. */
export function steppedTime(clip: PickClip, frame: number, delta: -1 | 1): number {
  const total = frameCount(clip, frame);
  const target = (((frameIndex(clip.currentTime, frame) + delta) % total) + total) % total;
  return Math.min((target + 0.5) * frame, Math.max(clip.duration - 0.001, 0));
}

/** The middle of the clip's own frame that holds `time`, wrapped into the clip's length. */
function frameTimeAt(clip: PickClip, frame: number, time: number): number {
  const wrapped = clip.duration > 0 ? ((time % clip.duration) + clip.duration) % clip.duration : 0;
  return Math.min((frameIndex(wrapped, frame) + 0.5) * frame, Math.max(clip.duration - 0.001, 0));
}

/**
 * Elects the drift/readout leader among a question's loaded video clips, independent of shuffled
 * option order: longest clip first, then finest frame interval, then earliest index.
 */
export function pickLeaderClipIndex(
  clips: ReadonlyArray<PickClip>,
  frames: ReadonlyArray<number>,
): number | null {
  if (clips.length === 0) return null;
  const frameOf = (place: number) => frames[place] ?? PICK_FALLBACK_FRAME;
  return clips.reduce((best, clip, place) => {
    const bestClip = clips[best];
    if (bestClip === undefined) return place;
    if (clip.duration > bestClip.duration) return place;
    if (clip.duration === bestClip.duration && frameOf(place) < frameOf(best)) return place;
    return best;
  }, 0);
}

/**
 * Whether two clips share the same frame rate and total frame count so they should stay phase-locked
 * across playback and loop boundaries. Clips differing by even one frame (e.g. 24 vs 25 frames at
 * 24 fps) return false so the shorter clip never truncates the longer clip's final frame.
 */
export function clipsShareFrameLoop(
  leader: PickClip,
  leaderFrame: number | undefined,
  follower: PickClip,
  followerFrame: number | undefined,
): boolean {
  if (
    !Number.isFinite(leader.duration) ||
    !Number.isFinite(follower.duration) ||
    leader.duration <= 0 ||
    follower.duration <= 0
  ) {
    return false;
  }
  if (leaderFrame !== undefined && followerFrame !== undefined) {
    if (!sameRate([leaderFrame, followerFrame])) return false;
    const sharedFrame = Math.min(leaderFrame, followerFrame);
    return (
      frameCount(leader, leaderFrame) === frameCount(follower, followerFrame) &&
      frameCount(leader, sharedFrame) === frameCount(follower, sharedFrame)
    );
  }
  return Math.abs(follower.duration - leader.duration) <= 0.01;
}

/**
 * On pause, aligns compatible clips to the leader's last presented source frame so sub-deadband
 * phase offsets straddling a frame boundary never freeze candidates on adjacent frames.
 */
export function alignPausedClipTimes(
  leader: PickClip,
  leaderFrame: number,
  leaderPresentedTime: number,
  participants: ReadonlyArray<{
    readonly clip: PickClip;
    readonly frame: number | undefined;
    readonly presentedTime: number;
  }>,
): { readonly times: ReadonlyArray<number | null>; readonly playhead: number } {
  const total = frameCount(leader, leaderFrame);
  const targetIdx = Math.min(Math.max(frameIndex(leaderPresentedTime, leaderFrame), 0), total - 1);
  const playhead = Math.min((targetIdx + 0.5) * leaderFrame, Math.max(leader.duration - 0.001, 0));
  const times = participants.map(({ clip, frame, presentedTime }) => {
    if (frame === undefined || !clipsShareFrameLoop(leader, leaderFrame, clip, frame)) {
      return null;
    }
    const target = Math.min((targetIdx + 0.5) * frame, Math.max(clip.duration - 0.001, 0));
    return frameIndex(clip.currentTime, frame) === targetIdx &&
      frameIndex(presentedTime, frame) === targetIdx
      ? null
      : target;
  });
  return { times, playhead };
}

/**
 * Every clip's time after one frame back or forward, plus the shared playhead. At different
 * rates the playhead steps through the longest clip at the finest frame interval.
 */
export function steppedTimes(
  clips: ReadonlyArray<PickClip>,
  frames: ReadonlyArray<number>,
  delta: -1 | 1,
  playhead?: number,
): { readonly times: ReadonlyArray<number>; readonly playhead: number } {
  const longestIndex = pickLeaderClipIndex(clips, frames);
  if (longestIndex === null) return { times: [], playhead: 0 };
  const frameOf = (place: number) => frames[place] ?? PICK_FALLBACK_FRAME;
  if (sameRate(frames)) {
    const frame = frames.length === 0 ? PICK_FALLBACK_FRAME : Math.min(...frames);
    const longest = clips[longestIndex];
    if (playhead !== undefined && longest !== undefined) {
      const nextLead = steppedTime(
        { currentTime: playhead, duration: longest.duration },
        frame,
        delta,
      );
      const longestFrames = frameCount(longest, frame);
      const times = clips.map((clip) =>
        frameCount(clip, frame) === longestFrames
          ? Math.min(nextLead, Math.max(clip.duration - 0.001, 0))
          : frameTimeAt(clip, frame, nextLead),
      );
      return { times, playhead: nextLead };
    }
    const times = clips.map((clip) => steppedTime(clip, frame, delta));
    return { times, playhead: times[longestIndex] ?? 0 };
  }
  const finestFrame = Math.min(...clips.map((_, place) => frameOf(place)));
  const longest = clips[longestIndex];
  if (longest === undefined) return { times: [], playhead: 0 };
  const current = playhead ?? longest.currentTime;
  const moment = steppedTime(
    { currentTime: current, duration: longest.duration },
    finestFrame,
    delta,
  );
  const times = clips.map((clip, place) => frameTimeAt(clip, frameOf(place), moment));
  return { times, playhead: moment };
}

const NOMINAL_VIDEO_RATES = [
  60,
  60_000 / 1001,
  50,
  48,
  30,
  30_000 / 1001,
  25,
  24,
  24_000 / 1001,
  20,
  15,
  12,
  10,
  8,
] as const;

export interface PickFrameCadenceState {
  readonly runStartTime: number | null;
  readonly runStartPresented: number | null;
  readonly runSourceSteps: number;
  readonly lastTime: number | null;
  readonly lastPresented: number | null;
  readonly minUnitGap: number | undefined;
  readonly bestSteps: number;
  readonly frameDuration: number | undefined;
}

export const INITIAL_PICK_FRAME_CADENCE: PickFrameCadenceState = {
  runStartTime: null,
  runStartPresented: null,
  runSourceSteps: 0,
  lastTime: null,
  lastPresented: null,
  minUnitGap: undefined,
  bestSteps: 0,
  frameDuration: undefined,
};

export function resetPickFrameCadenceRun(state: PickFrameCadenceState): PickFrameCadenceState {
  return {
    ...state,
    runStartTime: null,
    runStartPresented: null,
    runSourceSteps: 0,
    lastTime: null,
    lastPresented: null,
  };
}

/**
 * Updates a clip's learned frame duration over a continuous forward playback run, discarding
 * samples across seeks, loop wraps, stalls, and rate-nudged frames, accounting for dropped source
 * frames before composition, and snapping 1 ms WebM timestamp quantization (e.g. alternating
 * 41/42 ms at 24 fps) to the clip's true frame rate.
 */
export function observeClipFrameCadence(
  state: PickFrameCadenceState,
  sample: {
    readonly mediaTime: number;
    readonly presentedFrames: number;
    readonly duration: number;
    readonly rateMatches: boolean;
  },
): PickFrameCadenceState {
  if (!sample.rateMatches) {
    return resetPickFrameCadenceRun(state);
  }
  if (state.lastTime === null || state.lastPresented === null) {
    return {
      ...state,
      runStartTime: sample.mediaTime,
      runStartPresented: sample.presentedFrames,
      runSourceSteps: 0,
      lastTime: sample.mediaTime,
      lastPresented: sample.presentedFrames,
    };
  }
  const stepGap = sample.mediaTime - state.lastTime;
  const stepFrames = sample.presentedFrames - state.lastPresented;
  if (stepGap <= 0.001 || stepFrames <= 0 || stepGap / stepFrames > 0.5) {
    return {
      ...state,
      runStartTime: sample.mediaTime,
      runStartPresented: sample.presentedFrames,
      runSourceSteps: 0,
      lastTime: sample.mediaTime,
      lastPresented: sample.presentedFrames,
    };
  }
  const unitGap = stepGap / stepFrames;
  const earlierDropPolluted = state.minUnitGap !== undefined && unitGap < state.minUnitGap * 0.75;
  const nextMinUnitGap = earlierDropPolluted
    ? unitGap
    : state.minUnitGap === undefined
      ? unitGap
      : Math.min(state.minUnitGap, unitGap);
  const startTime = earlierDropPolluted ? state.lastTime : (state.runStartTime ?? state.lastTime);
  const startPresented = earlierDropPolluted
    ? state.lastPresented
    : (state.runStartPresented ?? state.lastPresented);
  const refFrame = earlierDropPolluted ? unitGap : (state.frameDuration ?? nextMinUnitGap);
  const stepSourceFrames = Math.max(stepFrames, Math.round(stepGap / refFrame));
  const totalSteps = earlierDropPolluted ? stepFrames : state.runSourceSteps + stepSourceFrames;
  const effectiveBestSteps = earlierDropPolluted ? 0 : state.bestSteps;
  const totalGap = sample.mediaTime - startTime;
  if (totalSteps <= 0 || totalGap <= 0.001 || totalSteps < effectiveBestSteps) {
    return {
      ...state,
      runStartTime: startTime,
      runStartPresented: startPresented,
      runSourceSteps: totalSteps,
      lastTime: sample.mediaTime,
      lastPresented: sample.presentedFrames,
      minUnitGap: nextMinUnitGap,
    };
  }
  const rawEstimate = totalGap / totalSteps;
  // Container timestamps in WebM quantize to 1 ms: snap within ±1.05 ms / totalSteps to the
  // standard nominal rate whose total clip frame count is closest to an integer.
  const quantizationBound = 0.00105 / totalSteps;
  const matchingNominal = NOMINAL_VIDEO_RATES.filter(
    (rate) => Math.abs(1 / rate - rawEstimate) <= quantizationBound,
  );
  const snappedRate =
    matchingNominal.length === 0
      ? null
      : Number.isFinite(sample.duration) && sample.duration > 0
        ? matchingNominal.reduce((best, rate) => {
            const bestErr = Math.abs(sample.duration * best - Math.round(sample.duration * best));
            const rateErr = Math.abs(sample.duration * rate - Math.round(sample.duration * rate));
            return rateErr < bestErr - 1e-6 ? rate : best;
          })
        : matchingNominal.length === 1
          ? (matchingNominal[0] ?? null)
          : null;
  const estimate = snappedRate === null ? rawEstimate : 1 / snappedRate;
  return {
    runStartTime: startTime,
    runStartPresented: startPresented,
    runSourceSteps: totalSteps,
    lastTime: sample.mediaTime,
    lastPresented: sample.presentedFrames,
    minUnitGap: nextMinUnitGap,
    bestSteps: totalSteps,
    frameDuration: estimate,
  };
}

/** Signed circular phase difference `followerTime - leaderTime` wrapped into `[-duration/2, duration/2]`. */
export function circularClipPhaseDiff(
  leaderTime: number,
  followerTime: number,
  duration: number,
): number {
  let diff = followerTime - leaderTime;
  if (Number.isFinite(duration) && duration > 0) {
    const halfSpan = duration / 2;
    if (diff > halfSpan) diff -= duration;
    else if (diff < -halfSpan) diff += duration;
  }
  return diff;
}

/**
 * When the leader clip wraps: the time to move another clip to so the two stay in step, or null
 * when it already is within the smooth rate-lock band, or when the clips differ in frame rate or
 * frame count and so loop on their own.
 */
export function inStepTime(
  leader: PickClip,
  clip: PickClip,
  leaderFrame?: number,
  followerFrame?: number,
): number | null {
  if (leaderFrame !== undefined && followerFrame !== undefined) {
    if (!clipsShareFrameLoop(leader, leaderFrame, clip, followerFrame)) {
      return null;
    }
    const hardThreshold = Math.max(leaderFrame * 2.5, 0.085);
    return Math.abs(circularClipPhaseDiff(leader.currentTime, clip.currentTime, leader.duration)) >
      hardThreshold
      ? leader.currentTime
      : null;
  }
  if (leaderFrame !== undefined || followerFrame !== undefined) return null;
  if (Math.abs(leader.duration - clip.duration) > PICK_CLIP_TOLERANCE) return null;
  return Math.abs(circularClipPhaseDiff(leader.currentTime, clip.currentTime, leader.duration)) >
    PICK_CLIP_TOLERANCE
    ? leader.currentTime
    : null;
}

/** A note as saved: trimmed, and none when blank. */
export function savedNote(note: string): string | undefined {
  const trimmed = note.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** What a save carries: the choice, the note, or both. */
export type PickField = "choice" | "note";

export interface PickDraftNote {
  readonly revision: number;
  readonly text: string;
  readonly attempted: boolean;
}

/**
 * One batch's saves, one after another, shared by every picker open on it: a save a closed
 * picker queued still lands before a later one, and Done waits for all of them.
 */
export interface PickSaveQueue {
  /**
   * Runs `save` after every save before it; resolves to its error, or null. Its outcome
   * counts only for the fields it carries.
   */
  readonly enqueue: (
    target: { readonly questionIndex: number; readonly fields: ReadonlyArray<PickField> },
    save: () => Promise<string | null>,
  ) => Promise<string | null>;
  /**
   * Done, in line with the saves: after every save before it, `complete` runs unless some
   * field's latest save failed; saves queued after it run after it.
   */
  readonly finish: <A>(complete: () => Promise<A>) => Promise<PickFinishOutcome<A>>;
  /** Waits for every queued save and Done; the questions with a field whose latest save failed. */
  readonly settled: () => Promise<ReadonlySet<number>>;
  /** Unacknowledged note edits (both unanswered drafts and failed edits/clears on answered questions). */
  readonly getDraftNotes: () => ReadonlyMap<number, PickDraftNote>;
  readonly setDraftNote: (questionIndex: number, note: string | undefined) => number | undefined;
  readonly markDraftNoteAttempted: (questionIndex: number, revision: number) => void;
  readonly acknowledgeDraftNote: (
    questionIndex: number,
    revision: number,
    savedText?: string,
  ) => void;
  readonly clearDraftNotes: () => void;
}

/** A question whose latest save failed for these fields. */
export interface PickUnsaved {
  readonly questionIndex: number;
  readonly fields: ReadonlySet<PickField>;
}

export type PickFinishOutcome<A> =
  | { readonly _tag: "Unsaved"; readonly unsaved: ReadonlyArray<PickUnsaved> }
  | { readonly _tag: "Completed"; readonly result: A };

export function makePickSaveQueue(): PickSaveQueue {
  let tail: Promise<unknown> = Promise.resolve();
  // By question, the fields whose latest save failed: a choice saved later doesn't clear a note.
  const failed = new Map<number, Set<PickField>>();
  const drafts = new Map<number, PickDraftNote>();
  let nextDraftRevision = 0;
  const unsaved = (): ReadonlyArray<PickUnsaved> =>
    [...failed.entries()]
      .filter(([, fields]) => fields.size > 0)
      .map(([questionIndex, fields]) => ({ questionIndex, fields: new Set(fields) }))
      .sort((left, right) => left.questionIndex - right.questionIndex);
  return {
    enqueue: ({ questionIndex, fields }, save) => {
      const run = tail.then(save).then((failure) => {
        const current = failed.get(questionIndex) ?? new Set<PickField>();
        for (const field of fields) {
          if (failure === null) current.delete(field);
          else current.add(field);
        }
        failed.set(questionIndex, current);
        return failure;
      });
      // A save that throws fails on its own; the ones after it still run.
      tail = run.catch(() => undefined);
      return run;
    },
    finish: <A>(complete: () => Promise<A>) => {
      const run = tail.then(async (): Promise<PickFinishOutcome<A>> => {
        const pending = unsaved();
        return pending.length > 0
          ? { _tag: "Unsaved", unsaved: pending }
          : { _tag: "Completed", result: await complete() };
      });
      tail = run.catch(() => undefined);
      return run;
    },
    settled: () => tail.then(() => new Set(unsaved().map(({ questionIndex }) => questionIndex))),
    getDraftNotes: () => new Map(drafts),
    setDraftNote: (questionIndex, note) => {
      if (note === undefined) {
        drafts.delete(questionIndex);
        return undefined;
      }
      nextDraftRevision += 1;
      const revision = nextDraftRevision;
      drafts.set(questionIndex, { revision, text: note, attempted: false });
      return revision;
    },
    markDraftNoteAttempted: (questionIndex, revision) => {
      const current = drafts.get(questionIndex);
      if (current !== undefined && current.revision <= revision && !current.attempted) {
        drafts.set(questionIndex, { ...current, attempted: true });
      }
    },
    acknowledgeDraftNote: (questionIndex, revision, savedText) => {
      const current = drafts.get(questionIndex);
      if (current === undefined) return;
      if (
        current.revision <= revision ||
        (savedText !== undefined && (savedNote(current.text) ?? "") === savedText)
      ) {
        drafts.delete(questionIndex);
      }
    },
    clearDraftNotes: () => {
      drafts.clear();
    },
  };
}

const saveQueues = new Map<string, PickSaveQueue>();

/** The save queue for a batch on an environment, made on first use. */
export function pickSaveQueue(batch: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly batchId: string;
}): PickSaveQueue {
  const key = JSON.stringify([batch.environmentId, batch.threadId, batch.batchId]);
  const existing = saveQueues.get(key);
  if (existing !== undefined) return existing;
  const queue = makePickSaveQueue();
  saveQueues.set(key, queue);
  return queue;
}
