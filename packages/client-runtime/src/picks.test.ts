import { describe, expect, it } from "@effect/vitest";

import {
  alignPausedClipTimes,
  clipsShareFrameLoop,
  firstUnanswered,
  INITIAL_PICK_FRAME_CADENCE,
  inStepTime,
  makePickSaveQueue,
  movedQuestion,
  nextUnanswered,
  observeClipFrameCadence,
  type PickField,
  pickDrawnMediaRect,
  pickerAnswers,
  pickerKeyAction,
  pickerProgress,
  pickFrameLengths,
  pickLeaderClipIndex,
  pickPlaybackPosition,
  pickSharedSide,
  pickSizeChip,
  pickStageBox,
  pickStageLayout,
  pickStripCells,
  pickTextStageLayout,
  pickTextStats,
  pickWordSharedMasks,
  PICK_FALLBACK_FRAME,
  resetPickFrameCadenceRun,
  savedNote,
  steppedTime,
  steppedTimes,
} from "./picks.ts";

type KeyOptions = Partial<Omit<Parameters<typeof pickerKeyAction>[0], "key">>;

const key = (pressed: string, options: KeyOptions = {}) =>
  pickerKeyAction({
    key: pressed,
    optionCount: 3,
    allowTie: true,
    noteFocused: false,
    mod: false,
    modified: false,
    shift: false,
    repeat: false,
    flip: false,
    video: false,
    ...options,
  });

describe("pickerKeyAction", () => {
  it("maps the picker's keys to what they do", () => {
    expect(
      ["1", "2", "3", "4", "0", "n", "N", "u", "U", "ArrowLeft", "ArrowRight", "?", "x", " "].map(
        (k) => key(k),
      ),
    ).toEqual([
      { type: "choose", choice: 0 },
      { type: "choose", choice: 1 },
      { type: "choose", choice: 2 },
      null,
      { type: "choose", choice: "tie" },
      { type: "focus-note" },
      { type: "focus-note" },
      { type: "next-unanswered" },
      { type: "next-unanswered" },
      { type: "move", delta: -1 },
      { type: "move", delta: 1 },
      { type: "toggle-shortcuts" },
      null,
      null,
    ]);
  });

  it("offers no tie when the batch allows none, and no keys past the options", () => {
    expect([key("0", { allowTie: false }), key("3", { optionCount: 2 })]).toEqual([null, null]);
  });

  it("lets the note take typing until Escape or Enter, and ignores shortcuts with modifiers", () => {
    expect([
      key("1", { noteFocused: true }),
      key("?", { noteFocused: true }),
      key("ArrowLeft", { noteFocused: true }),
      key("Escape", { noteFocused: true }),
      key("Enter", { noteFocused: true }),
      key("Enter", { noteFocused: true, shift: true }),
      key("1", { modified: true }),
      key("1", { mod: true }),
    ]).toEqual([
      null,
      null,
      null,
      { type: "leave-note" },
      { type: "leave-note" },
      null,
      null,
      null,
    ]);
  });

  it("sends with the send modifier and Enter, from the note too, and never on plain Enter", () => {
    expect([
      key("Enter", { mod: true }),
      key("Enter", { mod: true, noteFocused: true }),
      key("Enter"),
      key("Enter", { mod: true, modified: true }),
      key("Enter", { mod: true, shift: true }),
    ]).toEqual([{ type: "send" }, { type: "send" }, null, null, null]);
  });

  it("opens the last answered question's note with Shift+N, toggles blink/loupe with B and Z, and flips with F and Shift+F", () => {
    expect([
      key("N", { shift: true }),
      key("b", { canBlink: true }),
      key("b", { canBlink: false }),
      key("B", { canBlink: true, shift: true }),
      key("z", { canLoupe: true }),
      key("z", { canLoupe: false }),
      key("Z", { canLoupe: true, shift: true }),
      key("f", { flip: true }),
      key("F", { flip: true, shift: true }),
      key("f"),
      key("F", { shift: true }),
      key("?", { shift: true }),
    ]).toEqual([
      { type: "note-last-answered" },
      { type: "toggle-blink" },
      null,
      null,
      { type: "toggle-loupe" },
      null,
      null,
      { type: "flip", delta: 1 },
      { type: "flip", delta: -1 },
      null,
      null,
      { type: "toggle-shortcuts" },
    ]);
  });

  it("drives videos with Space, S, R, comma and period only on a video question", () => {
    const keys = [" ", "s", "r", ",", "."];
    expect(keys.map((k) => key(k, { video: true }))).toEqual([
      { type: "play-pause" },
      { type: "half-speed" },
      { type: "replay" },
      { type: "step", delta: -1 },
      { type: "step", delta: 1 },
    ]);
    expect(keys.map((k) => key(k))).toEqual([null, null, null, null, null]);
    expect([
      key(" ", { video: true, controlFocused: true }),
      key("s", { video: true, controlFocused: true }),
    ]).toEqual([null, { type: "half-speed" }]);
  });

  it("ignores keys during IME composition, including Enter and Escape in the note", () => {
    expect([
      key("Enter", { noteFocused: true, composing: true }),
      key("Escape", { noteFocused: true, composing: true }),
      key("Enter", { mod: true, composing: true }),
      key("1", { composing: true }),
    ]).toEqual([null, null, null, null]);
  });

  it("acts once on a held key, except arrows and frame steps, which repeat", () => {
    const once = ["1", "0", "n", "u", "f", "r", "s", " ", "?", "Enter"];
    expect(
      once.map((k) => key(k, { repeat: true, flip: true, video: true, mod: k === "Enter" })),
    ).toEqual(once.map(() => null));
    expect(
      ["ArrowLeft", "ArrowRight", ",", "."].map((k) => key(k, { repeat: true, video: true })),
    ).toEqual([
      { type: "move", delta: -1 },
      { type: "move", delta: 1 },
      { type: "step", delta: -1 },
      { type: "step", delta: 1 },
    ]);
  });

  it("uses Escape only to leave the note, steps radios on arrows when a radio has focus, and pans the loupe with Shift+arrows", () => {
    expect([
      key("Escape"),
      key("Escape", { noteFocused: true }),
      key("ArrowRight", { radioFocused: true }),
      key("ArrowLeft", { radioFocused: true }),
      key("ArrowDown", { radioFocused: true }),
      key("ArrowUp", { radioFocused: true }),
      key("ArrowRight", { shift: true, loupe: true, repeat: true }),
      key("ArrowUp", { shift: true, loupe: true }),
      key("ArrowRight", { shift: true, loupe: false }),
    ]).toEqual([
      null,
      { type: "leave-note" },
      { type: "step-radio", delta: 1 },
      { type: "step-radio", delta: -1 },
      { type: "step-radio", delta: 1 },
      { type: "step-radio", delta: -1 },
      { type: "pan-loupe", du: 0.05, dv: 0 },
      { type: "pan-loupe", du: 0, dv: -0.05 },
      null,
    ]);
  });
});

describe("moving between questions", () => {
  it("moves one question at a time and stays inside the batch", () => {
    expect([movedQuestion(0, -1, 3), movedQuestion(1, 1, 3), movedQuestion(2, 1, 3)]).toEqual([
      0, 2, 2,
    ]);
  });

  it("finds the next blank after a question, wrapping past the end, and none when all are done", () => {
    const answers = [undefined, { choice: 0 }, undefined, { choice: 1 }];
    expect([
      nextUnanswered(answers, 0),
      nextUnanswered(answers, 2),
      nextUnanswered(answers, 3),
      nextUnanswered([{ choice: 0 }, undefined], 1),
      nextUnanswered([{ choice: 0 }, { choice: 1 }], 0),
      firstUnanswered(answers),
      firstUnanswered([{ choice: 0 }]),
    ]).toEqual([2, 0, 0, null, null, 0, null]);
  });
});

describe("answers and progress", () => {
  it("prefers this window's saved answers over what the server last sent", () => {
    const answers = pickerAnswers(
      {
        questions: [
          { prompt: "a", options: [], answer: { choice: 1 } },
          { prompt: "b", options: [] },
          { prompt: "c", options: [], answer: { choice: "tie", note: "same" } },
        ],
      },
      new Map([[0, { choice: 0 }]]),
    );
    expect(answers).toEqual([{ choice: 0 }, undefined, { choice: "tie", note: "same" }]);
    expect(pickerProgress(answers)).toEqual({ answered: 2, total: 3, complete: false });
    expect(pickerProgress([{ choice: 0 }])).toEqual({ answered: 1, total: 1, complete: true });
  });

  it("saves a blank note as none", () => {
    expect([savedNote("  too dark "), savedNote("   ")]).toEqual(["too dark", undefined]);
  });
});

describe("pickStageLayout", () => {
  const region = { width: 1052, height: 568 };
  const defaultLayout = (optionCount: number, size = region, video = false) =>
    pickStageLayout({ optionCount, display: undefined, region: size, video });
  const exactLayout = (optionCount: number, width: number, height: number, pixelated = false) =>
    pickStageLayout({
      optionCount,
      display: { width, height, pixelated },
      region,
      video: false,
    });

  it("gives default-size options a fixed max cap by count, in one row, with a stepped neutral mat", () => {
    const row = (size: number, mat: number) => ({
      kind: "fit",
      arrangement: "row",
      width: size,
      height: size,
      mat,
      pixelated: false,
      oversized: false,
    });
    expect([
      defaultLayout(2),
      defaultLayout(3),
      defaultLayout(4),
      defaultLayout(2, { width: 1552, height: 788 }),
      pickStageLayout({
        optionCount: 2,
        display: undefined,
        region,
        video: false,
        sizes: [
          { width: 1024, height: 1024 },
          { width: 1024, height: 1024 },
        ],
      }).mat >= 16,
    ]).toEqual([row(480, 16), row(320, 6), row(240, 0), row(480, 16), true]);
  });

  it("steps down to a narrower row, uses a 2×2 grid for 3 or 4 default-size options before flipping, and honors forceFlip", () => {
    expect([
      defaultLayout(2, { width: 800, height: 568 }).width,
      defaultLayout(4, { width: 800, height: 568 }).width,
      defaultLayout(4, { width: 600, height: 568 }),
      defaultLayout(4, { width: 340, height: 568 }),
      pickStageLayout({
        optionCount: 4,
        display: undefined,
        region,
        video: false,
        forceFlip: true,
      }),
      pickStageLayout({
        optionCount: 3,
        display: undefined,
        region: { width: 476, height: 568 },
        video: false,
        sizes: [
          { width: 64, height: 64 },
          { width: 64, height: 64 },
          { width: 64, height: 64 },
        ],
      }).arrangement,
    ]).toEqual([
      384,
      160,
      {
        kind: "fit",
        arrangement: "grid",
        width: 192,
        height: 192,
        mat: 16,
        pixelated: false,
        oversized: false,
      },
      {
        kind: "fit",
        arrangement: "flip",
        width: 240,
        height: 240,
        mat: 16,
        pixelated: false,
        oversized: false,
      },
      {
        kind: "fit",
        arrangement: "flip",
        width: 240,
        height: 240,
        mat: 16,
        pixelated: false,
        oversized: false,
      },
      "row",
    ]);
  });

  it("puts exact boxes in a row, then a 2×2 grid for 3 or 4, then one at a time, stepping mat down when tight", () => {
    expect([
      exactLayout(2, 160, 160, true),
      exactLayout(4, 300, 220),
      exactLayout(4, 400, 300).arrangement,
      exactLayout(2, 640, 480),
      exactLayout(2, 1100, 300),
    ]).toEqual([
      {
        kind: "exact",
        arrangement: "row",
        width: 160,
        height: 160,
        mat: 12,
        pixelated: true,
        oversized: false,
      },
      {
        kind: "exact",
        arrangement: "grid",
        width: 300,
        height: 220,
        mat: 6,
        pixelated: false,
        oversized: false,
      },
      "flip",
      {
        kind: "exact",
        arrangement: "flip",
        width: 640,
        height: 480,
        mat: 12,
        pixelated: false,
        oversized: false,
      },
      {
        kind: "exact",
        arrangement: "flip",
        width: 1100,
        height: 300,
        mat: 0,
        pixelated: false,
        oversized: true,
      },
    ]);
  });

  it("leaves room for the playback row on a video question", () => {
    expect([
      pickStageLayout({
        optionCount: 2,
        display: { width: 300, height: 520 },
        region,
        video: false,
      }).arrangement,
      pickStageLayout({
        optionCount: 2,
        display: { width: 300, height: 520 },
        region,
        video: true,
      }).arrangement,
    ]).toEqual(["row", "flip"]);
  });
});

const defaultLayout = pickStageLayout({
  optionCount: 2,
  display: undefined,
  region: { width: 1052, height: 568 },
  video: false,
});
const square = (size: number) => ({ width: size, height: size });

describe("pickSharedSide and pickStageBox", () => {
  it("draws every default-size option at the shortest longest side, never above the stage", () => {
    expect([
      pickSharedSide(defaultLayout, [square(96), square(1024)]),
      pickSharedSide(defaultLayout, [square(384), square(1024)]),
      pickSharedSide(defaultLayout, [square(1024), square(1024)]),
      pickSharedSide(defaultLayout, [
        { width: 320, height: 160 },
        { width: 160, height: 320 },
      ]),
      pickSharedSide(defaultLayout, [square(96), null]),
      pickSharedSide(defaultLayout, [null, null]),
      pickSharedSide(
        pickStageLayout({
          optionCount: 2,
          display: { width: 160, height: 160 },
          region: { width: 1052, height: 568 },
          video: false,
        }),
        [square(96), square(1024)],
      ),
      pickSharedSide(defaultLayout, undefined),
    ]).toEqual([96, 384, 480, 320, 96, null, null, null]);
  });

  it("tightens default-size inner media boxes around smaller media while matching card dimensions", () => {
    expect([
      pickStageBox(defaultLayout, undefined),
      pickStageBox(defaultLayout, [square(160), square(160)]),
      pickStageBox(defaultLayout, [square(64), square(64)]),
      pickStageBox(defaultLayout, [
        { width: 1024, height: 512 },
        { width: 1024, height: 512 },
      ]),
      pickStageBox(defaultLayout, [
        { width: 320, height: 160 },
        { width: 160, height: 320 },
      ]),
      pickStageBox(defaultLayout, [null, null]),
      pickStageBox(defaultLayout, [{ width: 0, height: 0 }, null]),
    ]).toEqual([
      { width: 480, height: 480 },
      { width: 160, height: 160 },
      { width: 96, height: 96 },
      { width: 480, height: 240 },
      { width: 320, height: 320 },
      { width: 192, height: 144 },
      { width: 192, height: 144 },
    ]);
  });
});

describe("pickSizeChip", () => {
  it("names only sizes options are drawn at, and the exact box", () => {
    expect([
      pickSizeChip(defaultLayout, [square(96), square(96)]),
      pickSizeChip(defaultLayout, [
        { width: 1024, height: 512 },
        { width: 1024, height: 512 },
      ]),
      pickSizeChip(defaultLayout, [square(384), square(1024)]),
      pickSizeChip(defaultLayout, [square(96), square(1024)]),
      pickSizeChip(defaultLayout, [
        { width: 320, height: 160 },
        { width: 160, height: 320 },
      ]),
      pickSizeChip(defaultLayout, [
        { width: 640, height: 320 },
        { width: 160, height: 320 },
      ]),
      pickSizeChip(defaultLayout, [square(96), null]),
      pickSizeChip(defaultLayout, [null, null]),
      pickSizeChip(defaultLayout, undefined),
      pickSizeChip(
        pickStageLayout({
          optionCount: 2,
          display: { width: 160, height: 160, pixelated: true },
          region: { width: 1052, height: 568 },
          video: false,
        }),
        undefined,
      ),
    ]).toEqual([
      { _tag: "Actual", width: 96, height: 96 },
      { _tag: "Scaled", width: 480, height: 240 },
      { _tag: "Matched", width: 384, height: 384 },
      { _tag: "Matched", width: 96, height: 96 },
      { _tag: "Mixed", side: 320, scaled: false },
      { _tag: "Mixed", side: 320, scaled: true },
      { _tag: "Actual", width: 96, height: 96 },
      null,
      null,
      { _tag: "Exact", width: 160, height: 160, pixelated: true, oversized: false },
    ]);
  });
});

describe("pickStripCells", () => {
  it("sizes one cell per question to fit a row: 4 to 24 px, 2 px gaps from 8 px", () => {
    expect([
      pickStripCells(200, 1052),
      pickStripCells(3, 1052),
      pickStripCells(100, 1052),
      pickStripCells(150, 1052),
    ]).toEqual([
      { cell: 4, gap: 1 },
      { cell: 24, gap: 2 },
      { cell: 8, gap: 2 },
      { cell: 6, gap: 1 },
    ]);
  });
});

describe("video playback", () => {
  const frame = 1 / 24;

  it("counts frames when clips share a rate and a frame count, else reads the longest clip's seconds", () => {
    expect([
      pickPlaybackPosition(
        [
          { currentTime: 0.26, duration: 1 },
          { currentTime: 0.27, duration: 1.01 },
        ],
        [frame, frame],
      ),
      pickPlaybackPosition(
        [
          { currentTime: 0.2, duration: 1 },
          { currentTime: 0.42, duration: 2 },
        ],
        [frame, frame],
      ),
      pickPlaybackPosition(
        [
          { currentTime: 0.42, duration: 1 },
          { currentTime: 0.43, duration: 1 },
        ],
        [frame, 1 / 60],
      ),
      pickPlaybackPosition([], []),
    ]).toEqual([
      { _tag: "Frame", current: 7, total: 24 },
      { _tag: "Seconds", current: 0.42, total: 2, mixedRates: false },
      { _tag: "Seconds", current: 0.42, total: 1, mixedRates: true },
      null,
    ]);
  });

  it("gives a clip with no learned frame length the shortest learned one, or the fallback", () => {
    expect([
      pickFrameLengths([undefined, frame]),
      pickFrameLengths([undefined, undefined]),
    ]).toEqual([
      [frame, frame],
      [PICK_FALLBACK_FRAME, PICK_FALLBACK_FRAME],
    ]);
  });

  it("steps clips at one rate one frame each, as steppedTime does", () => {
    const clips = [
      { currentTime: 0.26, duration: 1 },
      { currentTime: 0, duration: 1 },
      { currentTime: 23.5 * frame, duration: 1 },
    ];
    expect([
      steppedTimes(clips, [frame, frame, frame], 1).times,
      steppedTimes(clips, [frame, frame, frame], -1).times,
      steppedTimes(clips, [frame, frame, frame], 1, 0.26).times,
      steppedTimes(
        [
          { currentTime: 0.2, duration: 1 },
          { currentTime: 1.2, duration: 2 },
        ],
        [frame, frame],
        1,
        1.2,
      ),
    ]).toEqual([
      clips.map((clip) => steppedTime(clip, frame, 1)),
      clips.map((clip) => steppedTime(clip, frame, -1)),
      [7.5 * frame, 7.5 * frame, 7.5 * frame],
      { times: [5.5 * frame, 29.5 * frame], playhead: 29.5 * frame },
    ]);
  });

  it("computes exact letterboxed media bounds inside both fit and exact stages", () => {
    const exactStage = pickStageLayout({
      optionCount: 2,
      display: { width: 200, height: 200 },
      region: { width: 1052, height: 568 },
      video: false,
    });
    expect([
      pickDrawnMediaRect({
        natural: { width: 400, height: 200 },
        innerBox: { width: 200, height: 200 },
        layout: exactStage,
        longSide: null,
      }),
      pickDrawnMediaRect({
        natural: { width: 320, height: 160 },
        innerBox: { width: 320, height: 320 },
        layout: defaultLayout,
        longSide: 320,
      }),
    ]).toEqual([
      { left: 12, top: 62, width: 200, height: 100 },
      { left: 16, top: 96, width: 320, height: 160 },
    ]);
  });

  it("at different rates steps the finer clip a frame and shows the coarser one's frame at that moment", () => {
    const coarse = 1 / 24;
    const fine = 1 / 60;
    const frames = [coarse, fine];
    const start: {
      readonly clips: ReadonlyArray<{ readonly currentTime: number; readonly duration: number }>;
      readonly playhead: number | undefined;
    } = {
      clips: [
        { currentTime: 0.5 * coarse, duration: 1 },
        { currentTime: 0.5 * fine, duration: 1 },
      ],
      playhead: undefined,
    };
    const step = (state: typeof start, delta: -1 | 1) => {
      const stepped = steppedTimes(state.clips, frames, delta, state.playhead);
      return {
        clips: stepped.times.map((currentTime, place) => ({
          currentTime,
          duration: state.clips[place]?.duration ?? 0,
        })),
        playhead: stepped.playhead,
      };
    };
    const times = (state: typeof start) => state.clips.map((clip) => clip.currentTime);
    const once = step(start, 1);
    const thrice = step(step(once, 1), 1);
    expect([times(once), times(thrice), times(step(start, -1))]).toEqual([
      [0.5 * coarse, 1.5 * fine],
      [1.5 * coarse, 3.5 * fine],
      [23.5 * coarse, 59.5 * fine],
    ]);
  });

  it("at different rates with unequal durations advances the longer clip past the shorter clip's loop", () => {
    const fine = 1 / 60;
    const coarse = 1 / 24;
    const frames = [fine, coarse];
    const clips = [
      { currentTime: 59.5 * fine, duration: 1 },
      { currentTime: 23.5 * coarse, duration: 2 },
    ];
    const pastShort = steppedTimes(clips, frames, 1, 59.5 * fine);
    expect(pastShort).toEqual({
      times: [0.5 * fine, 24.5 * coarse],
      playhead: 60.5 * fine,
    });
    let state = pastShort;
    for (let i = 0; i < 59; i += 1) {
      state = steppedTimes(
        clips.map((clip, place) => ({
          currentTime: state.times[place] ?? clip.currentTime,
          duration: clip.duration,
        })),
        frames,
        1,
        state.playhead,
      );
    }
    expect(state.playhead).toBe(119.5 * fine);
    const wrappedForward = steppedTimes(
      clips.map((clip, place) => ({
        currentTime: state.times[place] ?? clip.currentTime,
        duration: clip.duration,
      })),
      frames,
      1,
      state.playhead,
    );
    expect(wrappedForward).toEqual({
      times: [0.5 * fine, 0.5 * coarse],
      playhead: 0.5 * fine,
    });
    const wrappedBack = steppedTimes(
      clips.map((clip, place) => ({
        currentTime: wrappedForward.times[place] ?? clip.currentTime,
        duration: clip.duration,
      })),
      frames,
      -1,
      wrappedForward.playhead,
    );
    expect(wrappedBack).toEqual({
      times: [59.5 * fine, 47.5 * coarse],
      playhead: 119.5 * fine,
    });
  });

  it("steps one frame back or forward to the middle of that frame, wrapping at both ends", () => {
    const clip = (currentTime: number) => ({ currentTime, duration: 1 });
    expect([
      steppedTime(clip(0.26), frame, 1),
      steppedTime(clip(0.26), frame, -1),
      steppedTime(clip(0), frame, -1),
      steppedTime(clip(23.5 * frame), frame, 1),
    ]).toEqual([7.5 * frame, 5.5 * frame, 23.5 * frame, 0.5 * frame]);
  });

  it("keeps clips of the same length in step with the first, and lets other lengths loop", () => {
    expect([
      inStepTime({ currentTime: 0.02, duration: 1 }, { currentTime: 0.5, duration: 1.02 }),
      inStepTime({ currentTime: 0.02, duration: 1 }, { currentTime: 0.04, duration: 1 }),
      inStepTime({ currentTime: 0.02, duration: 1 }, { currentTime: 0.5, duration: 2 }),
      inStepTime(
        { currentTime: 0.02, duration: 1 },
        { currentTime: 0.5, duration: 25 / 24 },
        frame,
        frame,
      ),
      inStepTime(
        { currentTime: 0.02, duration: 1 },
        { currentTime: 0.5, duration: 1.01 },
        frame,
        frame,
      ),
      inStepTime(
        { currentTime: 0.01, duration: 1 },
        { currentTime: 0.995, duration: 1 },
        frame,
        frame,
      ),
      inStepTime(
        { currentTime: 0.02, duration: 1 },
        { currentTime: 0.5, duration: 1 },
        1 / 30,
        frame,
      ),
      inStepTime({ currentTime: 0.01, duration: 1 }, { currentTime: 0.99, duration: 1 }),
      inStepTime({ currentTime: 0.02, duration: 1 }, { currentTime: 0.5, duration: 1 }, frame),
    ]).toEqual([0.02, null, null, null, 0.02, null, null, null, null]);
  });

  it("estimates exact cadence across 1 ms WebM jitter and dropped source frames, and steps cleanly from rounded-down timestamps", () => {
    const duration = 5;
    const webmPts = Array.from({ length: 120 }, (_, idx) => Math.round((idx * 1000) / 24) / 1000);
    let cadence = INITIAL_PICK_FRAME_CADENCE;
    for (let idx = 0; idx < 40; idx += 1) {
      cadence = observeClipFrameCadence(cadence, {
        mediaTime: webmPts[idx] ?? 0,
        presentedFrames: idx + 1,
        duration,
        rateMatches: true,
      });
    }
    cadence = resetPickFrameCadenceRun(cadence);
    for (let idx = 80; idx < 120; idx += 1) {
      cadence = observeClipFrameCadence(cadence, {
        mediaTime: webmPts[idx] ?? 0,
        presentedFrames: idx + 10,
        duration,
        rateMatches: true,
      });
    }
    const learned = cadence.frameDuration ?? PICK_FALLBACK_FRAME;
    const pos = pickPlaybackPosition([{ currentTime: 0, duration }], [learned]);
    // Stepping forward directly from rounded-down 0.083 s (frame index 2) advances to frame index 3 instead of repeating index 2.
    const firstStepFromQuantized = steppedTime({ currentTime: 0.083, duration }, learned, 1);
    const decodedFrameAt = (time: number) => {
      let idx = 0;
      for (let i = 0; i < webmPts.length; i += 1) {
        if ((webmPts[i] ?? 0) <= time + 1e-6) idx = i;
      }
      return idx;
    };
    let currentTime = webmPts[0] ?? 0;
    const visited: Array<number> = [];
    for (let stepIdx = 0; stepIdx < 120; stepIdx += 1) {
      currentTime = steppedTime({ currentTime, duration }, learned, 1);
      visited.push(decodedFrameAt(currentTime));
    }
    // 5-second 30 fps clip with source frame #50 dropped before composition (149 source intervals over 148 presented intervals).
    const pts30 = Array.from({ length: 150 }, (_, idx) => Math.round((idx * 1000) / 30) / 1000);
    let cadence30 = INITIAL_PICK_FRAME_CADENCE;
    let presented = 0;
    for (let idx = 0; idx < 150; idx += 1) {
      if (idx === 50) continue;
      presented += 1;
      cadence30 = observeClipFrameCadence(cadence30, {
        mediaTime: pts30[idx] ?? 0,
        presentedFrames: presented,
        duration,
        rateMatches: true,
      });
    }
    const pos30 = pickPlaybackPosition(
      [{ currentTime: 0, duration }],
      [cadence30.frameDuration ?? PICK_FALLBACK_FRAME],
    );
    expect([
      pos,
      decodedFrameAt(firstStepFromQuantized),
      new Set(visited).size,
      visited[0],
      visited[118],
      visited[119],
      pos30,
    ]).toEqual([
      { _tag: "Frame", current: 1, total: 120 },
      3,
      120,
      1,
      119,
      0,
      { _tag: "Frame", current: 1, total: 150 },
    ]);
  });

  it("elects the longest video leader independent of option order and distinguishes 1-frame duration differences", () => {
    expect([
      pickLeaderClipIndex([], []),
      pickLeaderClipIndex(
        [
          { currentTime: 0, duration: 1 },
          { currentTime: 0, duration: 25 / 24 },
        ],
        [frame, frame],
      ),
      clipsShareFrameLoop(
        { currentTime: 0, duration: 1 },
        frame,
        { currentTime: 0, duration: 25 / 24 },
        frame,
      ),
      clipsShareFrameLoop(
        { currentTime: 0, duration: 1 },
        frame,
        { currentTime: 0, duration: 1.01 },
        frame,
      ),
      steppedTimes(
        [
          { currentTime: 23.5 * frame, duration: 1 },
          { currentTime: 23.5 * frame, duration: 25 * frame },
        ],
        [frame, frame],
        1,
        23.5 * frame,
      ),
      clipsShareFrameLoop(
        { currentTime: 0, duration: 1 },
        1 / 50,
        { currentTime: 0, duration: 1 },
        1 / 48,
      ),
      clipsShareFrameLoop(
        { currentTime: 19.99, duration: 20 },
        1 / 60,
        { currentTime: 19.99, duration: 1200 * (1001 / 60_000) },
        1001 / 60_000,
      ),
      pickPlaybackPosition(
        [
          { currentTime: 0.4, duration: 1 },
          { currentTime: 0.4, duration: 1 },
        ],
        [1 / 50, 1 / 48],
      ),
      alignPausedClipTimes({ currentTime: 0.086, duration: 1 }, frame, 0.086, [
        { clip: { currentTime: 0.086, duration: 1 }, frame, presentedTime: 0.086 },
        { clip: { currentTime: 0.076, duration: 1 }, frame, presentedTime: 0.076 },
      ]),
    ]).toEqual([
      null,
      1,
      false,
      true,
      { times: [0.5 * frame, 24.5 * frame], playhead: 24.5 * frame },
      false,
      false,
      { _tag: "Seconds", current: 0.4, total: 1, mixedRates: true },
      { times: [null, 2.5 * frame], playhead: 2.5 * frame },
    ]);
  });
});

describe("makePickSaveQueue", () => {
  it("runs saves in order, keeps going past a thrown one, and reports the latest failures", async () => {
    const queue = makePickSaveQueue();
    const order: Array<string> = [];
    const results = await Promise.allSettled([
      queue.enqueue(choice(0), async () => (order.push("a"), "no")),
      queue.enqueue(choice(1), async () => {
        order.push("b");
        throw new Error("lost");
      }),
      queue.enqueue(choice(2), async () => (order.push("c"), null)),
      queue.enqueue(choice(0), async () => (order.push("d"), null)),
    ]);
    expect(order).toEqual(["a", "b", "c", "d"]);
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect([...(await queue.settled())]).toEqual([]);
  });
});

describe("PickSaveQueue.finish", () => {
  it("runs after the saves before it and before the saves after it", async () => {
    const queue = makePickSaveQueue();
    const order: Array<string> = [];
    const saved = queue.enqueue(choice(0), async () => (order.push("save 0"), null));
    const finished = queue.finish(async () => (order.push("complete"), "done"));
    const after = queue.enqueue(choice(1), async () => (order.push("save 1"), null));
    expect(await Promise.all([saved, finished, after])).toEqual([
      null,
      { _tag: "Completed", result: "done" },
      null,
    ]);
    expect(order).toEqual(["save 0", "complete", "save 1"]);
  });

  it("skips complete and reports the questions whose latest save failed", async () => {
    const queue = makePickSaveQueue();
    const order: Array<string> = [];
    void queue.enqueue(choice(0), async () => "lost");
    void queue.enqueue(choice(2), async () => "lost");
    void queue.enqueue(choice(2), async () => null);
    expect(await queue.finish(async () => order.push("complete"))).toEqual({
      _tag: "Unsaved",
      unsaved: [{ questionIndex: 0, fields: new Set(["choice"]) }],
    });
    expect(order).toEqual([]);
  });

  it("keeps a failed note unsaved when a later save carried only the choice", async () => {
    const queue = makePickSaveQueue();
    void queue.enqueue({ questionIndex: 0, fields: ["note"] }, async () => "lost");
    void queue.enqueue(choice(0), async () => null);
    expect(await queue.finish(async () => "done")).toEqual({
      _tag: "Unsaved",
      unsaved: [{ questionIndex: 0, fields: new Set(["note"]) }],
    });
    void queue.enqueue({ questionIndex: 0, fields: ["choice", "note"] }, async () => null);
    expect(await queue.finish(async () => "done")).toEqual({ _tag: "Completed", result: "done" });
  });
});

describe("text picks layout, shortcuts, stats, and word diff", () => {
  it("maps D and M shortcuts only when diff and raw toggles are available outside the note", () => {
    const base = {
      optionCount: 2,
      allowTie: true,
      noteFocused: false,
      mod: false,
      modified: false,
      shift: false,
      repeat: false,
      flip: false,
      video: false,
    };
    expect([
      pickerKeyAction({ ...base, key: "d", canDiff: true }),
      pickerKeyAction({ ...base, key: "D", canDiff: true }),
      pickerKeyAction({ ...base, key: "d", canDiff: false }),
      pickerKeyAction({ ...base, key: "m", canToggleRaw: true }),
      pickerKeyAction({ ...base, key: "M", canToggleRaw: true }),
      pickerKeyAction({ ...base, key: "m", canToggleRaw: false }),
      pickerKeyAction({ ...base, key: "d", canDiff: true, noteFocused: true }),
    ]).toEqual([
      { type: "toggle-diff" },
      { type: "toggle-diff" },
      null,
      { type: "toggle-raw" },
      { type: "toggle-raw" },
      null,
      null,
    ]);
  });

  it("lays out 2 text options side by side, 3-4 in a 2x2 grid, and flips when narrow or forced", () => {
    const wide = { width: 1052, height: 568 };
    const narrow = { width: 520, height: 568 };
    expect([
      pickTextStageLayout({ optionCount: 2, display: undefined, region: wide }).arrangement,
      pickTextStageLayout({ optionCount: 3, display: undefined, region: wide }).arrangement,
      pickTextStageLayout({ optionCount: 4, display: undefined, region: wide }).arrangement,
      pickTextStageLayout({ optionCount: 2, display: undefined, region: narrow }).arrangement,
      pickTextStageLayout({ optionCount: 2, display: undefined, region: wide, forceFlip: true })
        .arrangement,
      pickTextStageLayout({
        optionCount: 2,
        display: { width: 320, height: 240 },
        region: wide,
      }),
    ]).toEqual([
      "row",
      "grid",
      "grid",
      "flip",
      "flip",
      {
        kind: "exact",
        arrangement: "row",
        width: 320,
        height: 240,
        mat: 12,
        pixelated: false,
        oversized: false,
      },
    ]);
  });

  it("counts words and lines accurately across empty, LF, and CRLF strings", () => {
    expect([
      pickTextStats(""),
      pickTextStats("   "),
      pickTextStats("# Heading\n\nTwo clear sentences."),
      pickTextStats("one\r\ntwo\r\nthree"),
    ]).toEqual([
      { words: 0, lines: 0 },
      { words: 0, lines: 1 },
      { words: 5, lines: 3 },
      { words: 3, lines: 3 },
    ]);
  });

  it("computes permutation-invariant, order-preserving word masks even above the direct DP window", () => {
    const [leftMask, rightMask] = pickWordSharedMasks([
      ["ship", "very", "fast", "builds", "today"],
      ["ship", "today", "very", "fast", "builds"],
    ]);
    expect([leftMask, rightMask]).toEqual([
      [true, true, true, true, false],
      [true, false, true, true, true],
    ]);

    // Display-order swap preserves the exact per-candidate highlights (S4).
    const [abLeft, abRight] = pickWordSharedMasks([
      ["alpha", "beta"],
      ["beta", "alpha"],
    ]);
    const [baLeft, baRight] = pickWordSharedMasks([
      ["beta", "alpha"],
      ["alpha", "beta"],
    ]);
    expect([abLeft, abRight]).toEqual([baRight, baLeft]);
    expect(abLeft?.filter((kept) => !kept).length).toBe(1);
    expect(abRight?.filter((kept) => !kept).length).toBe(1);

    // Reversing 601 and 2,000 distinct words marks N - 1 words changed (S3).
    for (const count of [601, 2_000]) {
      const forward = Array.from({ length: count }, (_, idx) => `w${idx}`);
      const reversed = [...forward].reverse();
      const [fwdMask, revMask] = pickWordSharedMasks([forward, reversed]);
      expect(fwdMask?.filter((kept) => !kept).length).toBe(count - 1);
      expect(revMask?.filter((kept) => !kept).length).toBe(count - 1);
    }

    // Swapping large repeated blocks across window boundaries aligns the shared half (S3).
    const blockA = Array.from({ length: 1_600 }, () => "a");
    const blockB = Array.from({ length: 1_600 }, () => "b");
    const [swapLeft, swapRight] = pickWordSharedMasks([
      [...blockA, ...blockB],
      [...blockB, ...blockA],
    ]);
    expect(swapLeft?.filter(Boolean).length).toBe(1_600);
    expect(swapRight?.filter(Boolean).length).toBe(1_600);

    // Shifted alternating token blocks above the exact DP window still align across halves (S3).
    const altAb = Array.from({ length: 4_000 }, (_, idx) => (idx % 2 === 0 ? "a" : "b"));
    const altCd = Array.from({ length: 4_000 }, (_, idx) => (idx % 2 === 0 ? "c" : "d"));
    const prefixShift = Array.from({ length: 37 }, () => "x");
    const [altLeft, altRight] = pickWordSharedMasks([
      [...prefixShift, ...altAb, ...altCd],
      [...altCd, ...altAb],
    ]);
    expect(altLeft?.filter(Boolean).length).toBe(4_000);
    expect(altRight?.filter(Boolean).length).toBe(4_000);

    // Unequal-length skewed blocks align the globally longer 1,024-word c subsequence over 512 b words (S3).
    const c1024 = Array.from({ length: 1_024 }, () => "c");
    const b512 = Array.from({ length: 512 }, () => "b");
    const b2560 = Array.from({ length: 2_560 }, () => "b");
    const [unequalLeft, unequalRight] = pickWordSharedMasks([
      [...c1024, ...b512],
      [...b2560, ...c1024],
    ]);
    expect(unequalLeft?.filter(Boolean).length).toBe(1_024);
    expect(unequalRight?.filter(Boolean).length).toBe(1_024);
    expect(unequalLeft?.slice(0, 1_024).every(Boolean)).toBe(true);
    expect(unequalRight?.slice(2_560).every(Boolean)).toBe(true);

    // Multi-way masks map one common subsequence back to every plate, invariant to permutation (S12, S18).
    expect(pickWordSharedMasks([["a", "b"], ["b", "a"], ["a"]])).toEqual([
      [true, false],
      [false, true],
      [true],
    ]);
    expect(pickWordSharedMasks([["b", "a"], ["a"], ["a", "b"]])).toEqual([
      [false, true],
      [true],
      [true, false],
    ]);

    const threeWay = pickWordSharedMasks([
      ["alpha", "beta", "gamma"],
      ["alpha", "delta", "gamma"],
      ["alpha", "gamma", "beta"],
    ]);
    expect(threeWay).toEqual([
      [true, false, true],
      [true, false, true],
      [true, true, false],
    ]);

    // Four distinct orderings over the same 4-word vocabulary exercise multi-way spine folding (S18).
    const fourWayInput = [
      ["a", "b", "c", "d"],
      ["b", "c", "d", "a"],
      ["c", "d", "a", "b"],
      ["c", "a", "d", "b"],
    ] as const;
    const fourWay = pickWordSharedMasks(fourWayInput);
    const sharedSequences = fourWayInput.map((words, plate) =>
      words.filter((_, idx) => fourWay[plate]?.[idx] ?? false),
    );
    expect(sharedSequences).toEqual([
      ["c", "d"],
      ["c", "d"],
      ["c", "d"],
      ["c", "d"],
    ]);
    const permutedFourWay = pickWordSharedMasks([
      fourWayInput[3],
      fourWayInput[1],
      fourWayInput[0],
      fourWayInput[2],
    ]);
    expect(permutedFourWay).toEqual([fourWay[3], fourWay[1], fourWay[0], fourWay[2]]);
  });
});

const choice = (
  questionIndex: number,
): {
  readonly questionIndex: number;
  readonly fields: ReadonlyArray<PickField>;
} => ({ questionIndex, fields: ["choice"] });
