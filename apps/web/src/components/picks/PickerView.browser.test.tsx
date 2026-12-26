import { makePickSaveQueue } from "@t3tools/client-runtime/picks";
import type { PicksBatchView } from "@t3tools/contracts/picks";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useStableCallback } from "~/hooks/useStableCallback";
import { render, type Screen } from "../../../test/render";
import { PickAnswersList } from "../chat/PickRequestCard";
import { Sidebar, SidebarProvider, SidebarTrigger } from "../ui/sidebar";
import { PickBatchGate } from "./PickBatchGate";
import { type PickMediaReady } from "./PickMedia";
import { PicksBatchFrame } from "./PicksBatchFrame";
import { PicksListRow } from "./PicksPage";
import { PickerView, type PickMediaProps } from "./PickerView";
import {
  answered,
  clips,
  counter,
  environmentId,
  heldSaves,
  image,
  pickAndMove,
  pickerProps,
  press,
  RealMedia,
  rect,
  renderPicker,
  sendChord,
  stageReady,
  status,
  tab,
  video,
  twoHundred,
  view,
} from "./testing/pickerViewHarness";

// 1
it("opening a batch hides the sidebar without changing its stored value; leaving restores it", async () => {
  await page.viewport(1100, 780);
  const storageKey = "picks_sidebar_test";
  localStorage.setItem(storageKey, "true");
  const harness = (batch: boolean) => (
    <SidebarProvider storageKey={storageKey}>
      <Sidebar collapsible="offcanvas">
        <p>Threads</p>
      </Sidebar>
      <SidebarTrigger />
      {batch ? (
        <PicksBatchFrame>
          <p>Batch</p>
        </PicksBatchFrame>
      ) : null}
    </SidebarProvider>
  );
  await using screen = await render(harness(false), { router: false /* no routes involved */ });
  const sidebar = () => screen.container.querySelector('[data-slot="sidebar"]');
  expect(sidebar()?.getAttribute("data-state")).toBe("expanded");
  await screen.rerender(harness(true));
  await vi.waitFor(() => expect(sidebar()?.getAttribute("data-state")).toBe("collapsed"));
  expect(localStorage.getItem(storageKey)).toBe("true");
  await screen.rerender(harness(false));
  await vi.waitFor(() => expect(sidebar()?.getAttribute("data-state")).toBe("expanded"));
  expect(localStorage.getItem(storageKey)).toBe("true");

  // The toggle still works in a batch, and the owner's choice stays after leaving.
  await screen.rerender(harness(true));
  await vi.waitFor(() => expect(sidebar()?.getAttribute("data-state")).toBe("collapsed"));
  await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
  await vi.waitFor(() => expect(sidebar()?.getAttribute("data-state")).toBe("expanded"));
  await screen.rerender(harness(false));
  expect(sidebar()?.getAttribute("data-state")).toBe("expanded");
  localStorage.removeItem(storageKey);
});

// 2
it("shows Picks / title, the thread link, shortcuts popover, and the counter over a stable 80 px prompt block", async () => {
  const long = "Which of these looks more like a real person ".repeat(12);
  await using screen = await renderPicker({
    view: {
      ...view,
      questions: [
        view.questions[0] ?? { prompt: "", options: [] },
        { prompt: long, guidance: long, options: [image("l1"), image("l2")] },
      ],
    },
  });
  await expect.element(screen.getByRole("link", { name: "Picks" })).toBeInTheDocument();
  await expect
    .element(screen.getByRole("heading", { name: "Real person, round 3" }))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("link", { name: "from Art eval" })).toBeInTheDocument();
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 2");
  expect(rect(screen, "picker-top").height).toBe(80);
  await userEvent.keyboard("?");
  await expect.element(page.getByTestId("picker-shortcuts-popup")).toBeVisible();
  await userEvent.keyboard("?");
  await expect.element(page.getByTestId("picker-shortcuts-popup")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 2");
  expect(rect(screen, "picker-top").height).toBe(80);
});

const sizesView: PicksBatchView = {
  ...view,
  questions: [
    { prompt: "Two", options: [image("large"), image("large2")] },
    { prompt: "Three", options: [image("large"), image("large2"), image("large3")] },
    {
      prompt: "Four",
      options: [image("large"), image("large2"), image("large3"), image("large4")],
    },
  ],
};

/** Each stage's size and top, for the question on screen. */
const stages = (screen: Screen, count: number) =>
  Array.from({ length: count }, (_, place) => rect(screen, `picker-stage-${place + 1}`)).map(
    (box) => [box.width, box.height, box.top],
  );

// 3
it("caps default media at 480, 320 and 240 for 2, 3 and 4 large options in one row, at any window size, and tightens around small media", async () => {
  await using screen = await renderPicker({ Media: RealMedia, view: sizesView });
  const measure = async () => {
    const sizes = [];
    for (const { question, count } of [
      { question: 1, count: 2 },
      { question: 2, count: 3 },
      { question: 3, count: 4 },
    ]) {
      await expect.element(counter(screen)).toHaveTextContent(`Question ${question} of 3`);
      await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
      const row = stages(screen, count);
      const img = screen.getByRole("img", { name: "Option 1" }).element().getBoundingClientRect();
      sizes.push([img.width, row[0]?.[0], row.every((box) => box[2] === row[0]?.[2])]);
      await userEvent.keyboard("{ArrowRight}");
    }
    await press(screen, "{ArrowLeft}{ArrowLeft}", 1, 3);
    return sizes;
  };
  expect(await measure()).toEqual([
    [480, 504, true],
    [320, 332, true],
    [240, 240, true],
  ]);
  await page.viewport(1600, 1000);
  await vi.waitFor(() => expect(stages(screen, 2)[0]?.[0]).toBe(512));
  expect(await measure()).toEqual([
    [480, 512, true],
    [320, 352, true],
    [240, 272, true],
  ]);
  await screen.unmount();

  await using compact = await renderPicker({
    Media: RealMedia,
    view: {
      ...view,
      questions: [
        { prompt: "Compact", options: [image("small"), image("small2")] },
        { prompt: "Landscape", options: [image("half1"), image("half2")] },
      ],
    },
  });
  expect(stages(compact, 2).map(([width, height]) => [width, height])).toEqual([
    [128, 128],
    [128, 128],
  ]);
  await press(compact, "{ArrowRight}", 2, 2);
  expect(stages(compact, 2).map(([width, height]) => [width, height])).toEqual([
    [504, 264],
    [504, 264],
  ]);
});

// 4
it("shows a small image at its own size and a large one scaled down, and says which", async () => {
  await using screen = await renderPicker({
    Media: RealMedia,
    view: {
      ...view,
      questions: [
        { prompt: "Small", options: [image("small"), image("small2")] },
        { prompt: "Large", options: [image("large"), image("large2")] },
        { prompt: "Half", options: [image("half1"), image("half2")] },
      ],
    },
  });
  const drawn = () => {
    const box = screen.getByRole("img", { name: "Option 1" }).element().getBoundingClientRect();
    return [box.width, box.height];
  };
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Actual size · 96 × 96 px");
  expect(drawn()).toEqual([96, 96]);
  await press(screen, "{ArrowRight}", 2, 3);
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Scaled to fit · 480 × 480 px");
  expect(drawn()).toEqual([480, 480]);
  await press(screen, "{ArrowRight}", 3, 3);
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Scaled to fit · 480 × 240 px");
  expect(drawn()).toEqual([480, 240]);
});

// 4a
it("draws default-size options of different natural sizes at one size, and says so", async () => {
  await using screen = await renderPicker({
    Media: RealMedia,
    view: {
      ...view,
      questions: [
        { prompt: "Sizes", options: [image("small"), image("large")] },
        { prompt: "Shapes", options: [image("wide"), image("tall")] },
      ],
    },
  });
  const drawn = () =>
    [1, 2].map((number) => {
      const box = screen
        .getByRole("img", { name: `Option ${number}` })
        .element()
        .getBoundingClientRect();
      return [box.width, box.height];
    });
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Scaled to match · 96 × 96 px · options differ in size");
  expect(drawn()).toEqual([
    [96, 96],
    [96, 96],
  ]);
  await press(screen, "{ArrowRight}", 2, 2);
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Actual size · longest side 320 px · options differ in shape");
  expect(drawn()).toEqual([
    [320, 160],
    [160, 320],
  ]);
});

// 5
it("paints every stage #2a2e36 in light and dark, and a chosen card changes only its border", async () => {
  await using screen = await renderPicker({
    view: { ...view, questions: [{ prompt: "One", options: [image("o1"), image("o2")] }] },
  });
  const backgrounds = () =>
    [1, 2].map(
      (place) =>
        getComputedStyle(screen.getByTestId(`picker-stage-${place}`).element()).backgroundColor,
    );
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  expect(backgrounds()).toEqual(["rgb(42, 46, 54)", "rgb(42, 46, 54)"]);
  document.documentElement.classList.add("dark");
  try {
    expect(backgrounds()).toEqual(["rgb(42, 46, 54)", "rgb(42, 46, 54)"]);
  } finally {
    document.documentElement.classList.remove("dark");
  }
  const card = screen.getByTestId("picker-option-1").element();
  const look = () => {
    const style = getComputedStyle(card);
    return { background: style.backgroundColor, border: style.borderTopColor };
  };
  const idle = look();
  await userEvent.keyboard("1");
  await expect
    .element(screen.getByTestId("picker-option-1"))
    .toHaveAttribute("aria-checked", "true");
  await vi.waitFor(() => expect(look().border).not.toBe(idle.border));
  expect(look().background).toBe(idle.background);
});

// 6
it("lays exact 160×160 boxes in one row, and four that don't fit a row 2×2", async () => {
  await using screen = await renderPicker({
    view: {
      ...view,
      questions: [
        {
          prompt: "Pair",
          display: { width: 160, height: 160 },
          options: [image("p1"), image("p2")],
        },
        {
          prompt: "Four",
          display: { width: 300, height: 220 },
          options: [image("q1"), image("q2"), image("q3"), image("q4")],
        },
      ],
    },
  });
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  const pair = stages(screen, 2);
  expect(pair.map(([width, height]) => [width, height])).toEqual([
    [184, 184],
    [184, 184],
  ]);
  expect(pair[0]?.[2]).toBe(pair[1]?.[2]);
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByTestId("picker-stage-4")).toBeVisible();
  const four = stages(screen, 4);
  const tops = four.map(([, , top]) => top);
  expect([tops[0] === tops[1], tops[2] === tops[3], tops[0] === tops[2]]).toEqual([
    true,
    true,
    false,
  ]);
});

// 7
it("shows an exact 640×480 pair one at a time: F flips in place, and 1 waits until both were seen", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({
    onAnswer,
    view: {
      ...view,
      questions: [
        {
          prompt: "Frame",
          display: { width: 640, height: 480 },
          options: [image("g1"), image("g2")],
        },
        { prompt: "Next", options: [image("n1"), image("n2")] },
      ],
    },
  });
  await expect.element(screen.getByTestId("picker-option-1")).toBeVisible();
  await expect.element(screen.getByTestId("picker-option-2")).not.toBeVisible();
  const first = rect(screen, "picker-option-1");
  expect([first.width, first.height]).toEqual([664, 504]);
  const flipStatus = screen.getByTestId("picker-flip-status");
  expect([
    tab(screen, 1).getAttribute("data-shown"),
    tab(screen, 2).getAttribute("data-shown"),
    getComputedStyle(tab(screen, 1)).backgroundColor,
    flipStatus.element().textContent,
    screen.getByTestId("picker-flip-hint").element().textContent,
  ]).toEqual([
    "true",
    "false",
    getComputedStyle(flipStatus.element()).color,
    "Option 1 of 2",
    "F flips",
  ]);
  await userEvent.keyboard("1");
  await expect.element(screen.getByText("Press F to see option 2 first")).toBeInTheDocument();
  expect(onAnswer).not.toHaveBeenCalled();
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-option-2")).toBeVisible();
  await expect.element(screen.getByTestId("picker-option-1")).not.toBeVisible();
  expect(rect(screen, "picker-option-2")).toEqual(first);
  await expect.element(flipStatus).toHaveTextContent("Option 2 of 2");
  expect([
    tab(screen, 1).getAttribute("data-shown"),
    tab(screen, 2).getAttribute("data-shown"),
  ]).toEqual(["false", "true"]);
  await userEvent.keyboard("1");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  expect(onAnswer).toHaveBeenCalledWith({ questionIndex: 0, choice: 0 });
});

const flipQuestion = (answer?: PicksBatchView["questions"][number]["answer"]) => ({
  ...view,
  questions: [
    {
      prompt: "Frame",
      display: { width: 640, height: 480 },
      options: [image("g1"), image("g2")],
      ...(answer === undefined ? {} : { answer }),
    },
  ],
});

// 7a
it("flip mode keeps the pick visible when another option is on screen", async () => {
  {
    await using screen = await renderPicker({ view: flipQuestion() });
    const flipBorder = () =>
      getComputedStyle(screen.getByTestId("picker-flip").element()).borderTopColor;
    const unchosenBorder = flipBorder();
    await userEvent.keyboard("f");
    await expect.element(screen.getByTestId("picker-option-2")).toBeVisible();
    await userEvent.keyboard("1");
    await expect.element(screen.getByTestId("picker-flip-pick")).toBeInTheDocument();
    const check = tab(screen, 1).querySelector("svg");
    expect([
      tab(screen, 1).getAttribute("data-chosen"),
      check === null,
      tab(screen, 1).getAttribute("aria-label"),
      tab(screen, 2).getAttribute("data-shown"),
      tab(screen, 2).getAttribute("data-chosen"),
      screen.getByTestId("picker-flip-pick").element().textContent,
      screen.getByTestId("picker-flip-status").element().textContent,
      flipBorder() === unchosenBorder,
    ]).toEqual([
      "true",
      false,
      "Show option 1, your pick",
      "true",
      "false",
      "Your pick: option 1",
      "Option 2 of 2",
      true,
    ]);
    await userEvent.keyboard("{Shift>}F{/Shift}");
    await expect
      .element(screen.getByTestId("picker-flip-status"))
      .toHaveTextContent("Option 1 of 2");
    expect(flipBorder() === unchosenBorder).toBe(false);
  }
  await using answeredScreen = await renderPicker({ view: flipQuestion({ choice: 1 }) });
  expect([
    tab(answeredScreen, 1).getAttribute("data-shown"),
    tab(answeredScreen, 2).getAttribute("data-chosen"),
    tab(answeredScreen, 2).querySelector("svg") === null,
    answeredScreen.getByTestId("picker-flip-pick").element().textContent,
  ]).toEqual(["true", "true", false, "Your pick: option 2"]);
});

const videoView = (display = { width: 160, height: 160, pixelated: true }): PicksBatchView => ({
  ...view,
  allowTie: false,
  questions: [
    { prompt: "Which walk?", display, options: [video("v1"), video("v2")] },
    { prompt: "Which run?", display, options: [video("w1"), video("w2")] },
  ],
});

// 8
it("draws videos without controls, and a click on the picture picks it", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, Media: RealMedia, view: videoView() });
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  expect(clips(screen).map((clip) => [clip.controls, clip.hasAttribute("controls")])).toEqual([
    [false, false],
    [false, false],
  ]);
  await userEvent.click(screen.getByTestId("picker-stage-2"));
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  expect(onAnswer).toHaveBeenCalledWith({ questionIndex: 0, choice: 1 });
});

// 9
it("starts clips together, and Space, S, R and . drive both", async () => {
  await using screen = await renderPicker({ Media: RealMedia, view: videoView() });
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  await vi.waitFor(() => expect(clips(screen).map((clip) => clip.paused)).toEqual([false, false]));
  const [a, b] = clips(screen);
  if (a === undefined || b === undefined) throw new Error("two clips");
  expect(Math.abs(a.currentTime - b.currentTime)).toBeLessThan(1 / 24);
  // Frame length is learned from presented frames. Under load the browser drops frames and the
  // first estimate runs long, so wait until playback has settled on the clips' 24 fps.
  await vi.waitFor(
    () =>
      expect(screen.getByTestId("picker-playback-status").element().textContent).toMatch(
        /^Playing · 1× · frame \d+ of 24\b/,
      ),
    { timeout: 8_000 },
  );

  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect([a.paused, b.paused]).toEqual([true, true]), { timeout: 5_000 });
  await userEvent.keyboard("s");
  expect([a.playbackRate, b.playbackRate]).toEqual([0.5, 0.5]);
  // Back to 0 and playing again: both seek to within a frame of the start. Read each seek's
  // target as it starts, since Replay plays on at once and a later check could run frames behind.
  const restarted = Promise.all(
    [a, b].map(
      (clip) =>
        new Promise<number>((resolve) =>
          clip.addEventListener("seeking", () => resolve(clip.currentTime), { once: true }),
        ),
    ),
  );
  await userEvent.keyboard("r");
  expect((await restarted).map((time) => time < 1 / 24)).toEqual([true, true]);
  await vi.waitFor(() => expect([a.paused, b.paused]).toEqual([false, false]), { timeout: 5_000 });
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect([a.paused, b.paused]).toEqual([true, true]), { timeout: 5_000 });
  const readout = screen.getByTestId("picker-playback-status");
  const frameNow = await vi.waitFor(() => {
    const text = readout.element().textContent ?? "";
    const frame = Number(text.split(" · frame ")[1]?.split(" of ")[0]);
    expect(text).toBe(`Paused · ½× · frame ${frame} of 24`);
    return frame;
  });
  await userEvent.keyboard(".");
  await expect
    .element(readout)
    .toHaveTextContent(`Paused · ½× · frame ${(frameNow % 24) + 1} of 24`);
  expect(a.currentTime).toBe(b.currentTime);
});

// 10
it("opens every question playing at 1×, whatever the last one was left at", async () => {
  await using screen = await renderPicker({ Media: RealMedia, view: videoView() });
  await vi.waitFor(() => expect(clips(screen).map((clip) => clip.paused)).toEqual([false, false]));
  await userEvent.keyboard("s ");
  await vi.waitFor(() =>
    expect(clips(screen).map((clip) => [clip.paused, clip.playbackRate])).toEqual([
      [true, 0.5],
      [true, 0.5],
    ]),
  );
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 2");
  await vi.waitFor(() =>
    expect(
      clips(screen).map((clip) => [
        clip.getAttribute("aria-label"),
        clip.paused,
        clip.playbackRate,
      ]),
    ).toEqual([
      ["Option 1", false, 1],
      ["Option 2", false, 1],
    ]),
  );
});

// 11
it("selecting a radio checks it in place without auto-advancing, and Can't tell shares the radio group", async () => {
  await using screen = await renderPicker({ view: answered(undefined, { choice: 0 }) });
  await press(screen, "{ArrowRight}{ArrowRight}", 3);
  await userEvent.keyboard("1");
  await expect
    .element(screen.getByTestId("picker-option-1"))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(screen.getByTestId("picker-option-2"))
    .toHaveAttribute("aria-checked", "false");
  await expect.element(screen.getByTestId("picker-tie")).toHaveAttribute("aria-checked", "false");
  await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
  await userEvent.click(screen.getByTestId("picker-tie"));
  await expect.element(screen.getByTestId("picker-tie")).toHaveAttribute("aria-checked", "true");
  await expect
    .element(screen.getByTestId("picker-option-1"))
    .toHaveAttribute("aria-checked", "false");
  await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
});

// 12
it("a second number key changes the same question's radio choice and answers no other", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer });
  await userEvent.keyboard("1");
  await userEvent.keyboard("2");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  await expect
    .element(screen.getByTestId("picker-option-2"))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(status(screen)).toHaveTextContent("2 left · saved as you go");
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 0, choice: 1 }],
  ]);
});

// 13
it("a held 1 saves once on the current question, and a held arrow keeps moving", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer });
  const picker = screen.getByTestId("picker").element();
  const held = (key: string) =>
    picker.dispatchEvent(new KeyboardEvent("keydown", { key, repeat: true, bubbles: true }));
  await userEvent.keyboard("1");
  held("1");
  held("1");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  expect(onAnswer.mock.calls).toEqual([[{ questionIndex: 0, choice: 0 }]]);
  held("ArrowRight");
  held("ArrowRight");
  await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
  held("ArrowLeft");
  held("ArrowLeft");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
});

// 14
it("changing an already-answered question updates its radio state in place", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, view: answered({ choice: 0 }) });
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 3");
  await press(screen, "{ArrowLeft}", 1);
  await userEvent.keyboard("2");
  await expect
    .element(screen.getByTestId("picker-option-2"))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  expect(onAnswer.mock.calls).toEqual([[{ questionIndex: 0, choice: 1 }]]);
});

// 15
it("takes no pick while an option is still loading, and shows the stages together", async () => {
  const onAnswer = vi.fn(async () => null);
  const release: Array<() => void> = [];
  function SlowMedia({ option, onReady }: PickMediaProps) {
    const [loaded] = useState(() => (ready: PickMediaReady) => onReady(ready));
    const hold = useStableCallback((node: HTMLDivElement | null) => {
      if (node === null) return;
      const ready: PickMediaReady = { _tag: "Loaded", width: 64, height: 48, video: null };
      if (option.attachmentId === "a2") release.push(() => loaded(ready));
      else loaded(ready);
    });
    return <div ref={hold}>{option.attachmentId}</div>;
  }
  await using screen = await renderPicker({ onAnswer, Media: SlowMedia }, { ready: false });
  await expect.element(screen.getByTestId("picker-stage-1")).not.toBeVisible();
  await userEvent.keyboard("1");
  await userEvent.click(screen.getByTestId("picker-option-1"), { force: true });
  expect(onAnswer).not.toHaveBeenCalled();
  release[0]?.();
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  await expect.element(screen.getByTestId("picker-stage-2")).toBeVisible();
  await userEvent.keyboard("1");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
});

// 16
it("N takes a note on the question on screen, and Shift+N goes back to the one just picked", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer });
  await userEvent.keyboard("n");
  const firstNote = screen.getByRole("textbox", { name: "Note on question 1" });
  await expect.element(firstNote).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await pickAndMove(screen, "1", 2);
  const note = screen.getByRole("textbox", { name: "Note on question 2" });
  await expect
    .element(note)
    .toHaveAttribute("placeholder", "Note on question 2 (N) · ⇧N for question 1");
  await userEvent.keyboard("{Shift>}N{/Shift}");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  await expect.element(screen.getByRole("textbox", { name: "Note on question 1" })).toHaveFocus();
  await expect
    .element(screen.getByTestId("picker-option-1"))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("too stiff");
  await userEvent.keyboard("{Escape}");
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 3");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 0, note: "too stiff" }],
  ]);
});

// 17
it("focusing the note doesn't move the stage", async () => {
  await using screen = await renderPicker();
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  const before = [rect(screen, "picker-stage-1"), rect(screen, "picker-stage-2")];
  await userEvent.keyboard("n");
  await userEvent.keyboard("one{Shift>}{Enter}{/Shift}two{Shift>}{Enter}{/Shift}three");
  await expect.element(screen.getByRole("textbox", { name: "Note on question 1" })).toHaveFocus();
  expect([rect(screen, "picker-stage-1"), rect(screen, "picker-stage-2")]).toEqual(before);
});

// 17a
it("a blurred note shows its first line with an ellipsis, and the stage stays put", async () => {
  await using screen = await renderPicker();
  const before = rect(screen, "picker-stage-1");
  const long = "a long note about the walk ".repeat(8).slice(0, 200);
  const textbox = screen.getByRole("textbox", { name: "Note on question 1" });
  const preview = screen.getByTestId("picker-note-preview");
  await userEvent.keyboard("n");
  await userEvent.fill(textbox, long);
  await userEvent.keyboard("{Escape}");
  await expect.element(preview).toBeInTheDocument();
  const shown = preview.element();
  expect([
    getComputedStyle(shown).textOverflow,
    shown.scrollWidth > shown.clientWidth,
    shown.textContent,
    rect(screen, "picker-stage-1"),
  ]).toEqual(["ellipsis", true, long, before]);
  await userEvent.keyboard("n");
  await expect.element(textbox).toHaveFocus();
  await expect.element(preview).not.toBeInTheDocument();
  await expect.element(textbox).toHaveValue(long);
  expect(rect(screen, "picker-stage-1")).toEqual(before);
  await userEvent.fill(textbox, "ab\ncd");
  await userEvent.keyboard("{Escape}");
  await expect.element(preview).toBeInTheDocument();
  expect([preview.element().textContent, rect(screen, "picker-stage-1")]).toEqual(["ab …", before]);
});

// 18
it("shows one strip cell per question with its state, jumps on a click, and fits 200 in a row", async () => {
  const onAnswer = vi.fn(async ({ questionIndex }: { readonly questionIndex: number }) =>
    questionIndex === 2 ? "Saving failed." : null,
  );
  await using screen = await renderPicker({
    onAnswer,
    view: {
      ...view,
      questions: [
        ...view.questions.slice(0, 2),
        view.questions[2] ?? { prompt: "", options: [] },
        { prompt: "Fourth", options: [image("d1"), image("d2")] },
      ].map((question, index) =>
        index === 0
          ? { ...question, answer: { choice: 0, note: "sharp" } }
          : index === 1
            ? { ...question, answer: { choice: "tie" } }
            : question,
      ),
    },
  });
  await userEvent.keyboard("2");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Saving failed.");
  const cells = [1, 2, 3, 4].map((number) => screen.getByTestId(`picker-cell-${number}`).element());
  expect(cells.map((cell) => [cell.dataset.state, cell.getAttribute("aria-label")])).toEqual([
    ["answered", "Question 1 · picked 1 · note"],
    ["tie", "Question 2 · can't tell"],
    ["failed", "Question 3 · unanswered"],
    ["unanswered", "Question 4 · unanswered"],
  ]);
  // Can't tell is answered with a distinct shorter muted bar (6 px against 8 px primary).
  const bars = cells.slice(0, 2).map((cell) => {
    const bar = cell.firstElementChild;
    return bar === null
      ? null
      : {
          height: bar.getBoundingClientRect().height,
          color: getComputedStyle(bar).backgroundColor,
        };
  });
  expect([bars[0]?.height, bars[1]?.height, bars[0]?.color !== bars[1]?.color]).toEqual([
    8,
    6,
    true,
  ]);
  await screen.unmount();

  await using big = await renderPicker({ view: twoHundred });
  const strip = big.getByTestId("picker-strip").element();
  const all = [...strip.querySelectorAll("button")];
  const tops = new Set(all.map((cell) => cell.getBoundingClientRect().top));
  expect([
    all.length,
    tops.size,
    all.every((cell) => cell.getBoundingClientRect().width === 4),
  ]).toEqual([200, 1, true]);
  expect(all.at(-1)?.getBoundingClientRect().right ?? 0).toBeLessThanOrEqual(
    strip.getBoundingClientRect().right,
  );
  await userEvent.click(big.getByTestId("picker-cell-17"));
  await expect.element(counter(big)).toHaveTextContent("Question 17 of 200");
  await expect.element(big.getByTestId("picker")).toHaveFocus();
});

// 19
it("U wraps through unanswered questions while Send picks stays disabled until all are answered", async () => {
  await using screen = await renderPicker({ view: answered(undefined, { choice: 0 }) });
  await expect.element(status(screen)).toHaveTextContent("2 left · saved as you go");
  await expect.element(screen.getByRole("button", { name: /Send picks/ })).toBeDisabled();
  await userEvent.keyboard("u");
  await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
  await userEvent.keyboard("u");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  await expect.element(screen.getByTestId("picker")).toHaveFocus();
});

// 20
it("sends once with the send chord when all are answered, never on Enter or Space, and jumps to a blank before that", async () => {
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({
    onComplete,
    view: answered({ choice: 0 }, undefined, { choice: 1 }),
  });
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
  const send = screen.getByRole("button", { name: /Send picks/ });
  await expect.element(send).toBeDisabled();
  await press(screen, sendChord(), 2);
  expect(onComplete).not.toHaveBeenCalled();
  await userEvent.keyboard("1");
  await expect.element(send).toBeEnabled();
  await expect.element(status(screen)).toHaveTextContent('All 3 answered · resumes "Art eval"');
  await userEvent.keyboard("{Enter} ");
  expect(onComplete).not.toHaveBeenCalled();
  await userEvent.keyboard(sendChord());
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  await userEvent.keyboard(sendChord());
  expect(onComplete).toHaveBeenCalledOnce();
});

// 20a
it("selecting the last unanswered question enables Send picks without auto-submitting, and clicking Send picks sends", async () => {
  const onAnswer = vi.fn(async () => null);
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({
    onAnswer,
    onComplete,
    view: answered({ choice: 0 }, { choice: 1 }, undefined),
  });
  await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
  const send = screen.getByRole("button", { name: /Send picks/ });
  await expect.element(send).toBeDisabled();
  await userEvent.keyboard("n");
  await userEvent.keyboard("clean loop");
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("1");
  expect(onComplete).not.toHaveBeenCalled();
  await expect
    .element(screen.getByTestId("picker-option-1"))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(send).toBeEnabled();
  await userEvent.click(send);
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(onAnswer).toHaveBeenCalledWith({ questionIndex: 2, choice: 0, note: "clean loop" });
});

// 20b
it("re-picking on a single-question batch updates the radio selection and never sends until Send picks is clicked", async () => {
  const single: PicksBatchView = {
    ...view,
    questions: [{ prompt: "Only", options: [image("o1"), image("o2")] }],
  };
  const onAnswer = vi.fn(async () => null);
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete, view: single });
  const send = screen.getByRole("button", { name: /Send picks/ });
  await expect.element(send).toBeDisabled();
  await userEvent.keyboard("1");
  await userEvent.keyboard("2");
  await userEvent.keyboard("n");
  await expect.element(screen.getByRole("textbox", { name: "Note on question 1" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(onComplete).not.toHaveBeenCalled();
  await expect.element(send).toBeEnabled();
  await userEvent.click(send);
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 0, choice: 1 }],
  ]);
});

// 22
it("after sending, the bar says so, with Open thread and Back to Picks", async () => {
  const onComplete = vi.fn(async () => null);
  const all = answered({ choice: 0 }, { choice: 1 }, { choice: "tie" });
  const props = pickerProps({ onComplete, view: all });
  await page.viewport(1100, 780);
  await using screen = await render(<PickerView {...props} />);
  await stageReady(screen);
  await userEvent.keyboard(sendChord());
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  await expect.element(screen.getByRole("button", { name: /Sending…/ })).toBeDisabled();
  // The page reads the batch again once it is sent.
  await screen.rerender(<PickerView {...props} view={{ ...all, status: "answered" }} />);
  await expect.element(status(screen)).toHaveTextContent('Sent 3 picks to "Art eval".');
  await expect.element(screen.getByRole("link", { name: "Open thread" })).toBeInTheDocument();
  await expect.element(screen.getByRole("link", { name: "Back to Picks" })).toBeInTheDocument();
});

// 22a
it("a long thread title never moves Send picks", async () => {
  const threadTitle = "A thread with a very long title ".repeat(4).slice(0, 120);
  const all = { ...answered({ choice: 0 }, { choice: 1 }, { choice: "tie" }), threadTitle };
  const box = (element: Element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const inside = (inner: ReturnType<typeof box>, outer: ReturnType<typeof box>) =>
    inner.left >= outer.left &&
    inner.right <= outer.right &&
    inner.top >= outer.top &&
    inner.bottom <= outer.bottom;
  const viewport = { left: 0, top: 0, right: 1100, bottom: 780 };
  {
    await using screen = await renderPicker({ view: all });
    const footer = box(screen.getByTestId("picker-footer").element());
    const send = box(screen.getByRole("button", { name: /Send picks/ }).element());
    const line = status(screen).element();
    expect([
      rect(screen, "picker-bar").height,
      inside(send, footer),
      inside(send, viewport),
      line.scrollWidth > line.clientWidth,
    ]).toEqual([52, true, true, true]);
    await userEvent.hover(status(screen));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
        `All 3 answered · resumes "${threadTitle}"`,
      ),
    );
  }
  await using sent = await renderPicker({ view: { ...all, status: "answered" } });
  const footer = box(sent.getByTestId("picker-footer").element());
  expect([
    rect(sent, "picker-bar").height,
    inside(box(sent.getByRole("link", { name: "Open thread" }).element()), footer),
    inside(box(sent.getByRole("link", { name: "Back to Picks" }).element()), footer),
    inside(footer, viewport),
  ]).toEqual([52, true, true, true]);
});

// 23
it("opens a batch from anywhere on its inbox row, the thread from its link, and flags one answered but not sent", async () => {
  const batch = (answeredCount: number) => ({
    environmentId,
    environmentLabel: "This Mac",
    threadId: view.threadId,
    batchId: view.batchId,
    title: "Real person, round 3",
    threadTitle: "Art eval",
    required: false,
    firstPrompt: "Which face?",
    questionCount: 3,
    answeredCount,
    createdAt: DateTime.makeUnsafe(0),
  });
  await page.viewport(1100, 780);
  await using screen = await render(
    <ul>
      <PicksListRow batch={batch(0)} age="2m" />
      <PicksListRow batch={batch(3)} age="1h" />
    </ul>,
  );
  const [fresh, done] = screen.getByTestId("picks-row").all();
  if (fresh === undefined || done === undefined) throw new Error("two rows");
  expect([fresh.element().textContent, done.element().textContent]).toEqual([
    "Real person, round 30 of 3 answeredStartWhich face?·from Art eval·2m",
    "Real person, round 3Not sent3 of 3 answeredReview and sendWhich face?·from Art eval·1h",
  ]);
  const location = () => {
    const current = screen.router?.state.location;
    return current === undefined ? null : `${current.pathname}${current.searchStr}`;
  };
  // On the row's second line, away from the thread link: the stretched title link takes it.
  await userEvent.click(fresh, { position: { x: 900, y: 40 } });
  await vi.waitFor(() =>
    expect(location()).toBe(
      `/picks?environmentId=${encodeURIComponent(environmentId)}&threadId=${encodeURIComponent(view.threadId)}&batchId=${encodeURIComponent(view.batchId)}`,
    ),
  );
  await userEvent.click(done.getByRole("link", { name: "from Art eval" }));
  await vi.waitFor(() =>
    expect(location()).toBe(
      `/${encodeURIComponent(environmentId)}/${encodeURIComponent(view.threadId)}`,
    ),
  );
});

// 23b
it("deletes a batch from its inbox row without opening it, only where the row may", async () => {
  const batch = {
    environmentId,
    environmentLabel: "This Mac",
    threadId: view.threadId,
    batchId: view.batchId,
    title: "Real person, round 3",
    threadTitle: "Art eval",
    required: true,
    firstPrompt: "Which face?",
    questionCount: 3,
    answeredCount: 1,
    createdAt: DateTime.makeUnsafe(0),
  };
  const deleted: Array<string> = [];
  await page.viewport(1100, 780);
  await using screen = await render(
    <ul>
      <PicksListRow
        batch={batch}
        age="2m"
        onDelete={async () => {
          deleted.push(batch.batchId);
        }}
      />
      <PicksListRow batch={{ ...batch, title: "Read only" }} age="2m" />
    </ul>,
  );
  const startPath = screen.router?.state.location.pathname;
  expect(
    screen
      .getByTestId("picks-row-delete")
      .all()
      .map((button) => button.element().ariaLabel),
  ).toEqual(["Delete picks"]);
  await userEvent.click(screen.getByTestId("picks-row-delete"));
  await vi.waitFor(() => expect(deleted).toEqual([view.batchId]));
  // The button sits above the row's stretched link, so the batch did not open.
  expect(screen.router?.state.location.pathname).toBe(startPath);
});

// 24 (the card's label and links are copy; the list is what it shows of a sent batch)
it("lists a sent batch's answers by place, with can't tell and notes", async () => {
  await using screen = await render(
    <PickAnswersList
      view={{
        ...answered({ choice: 1 }, { choice: "tie", note: "same gait" }, { choice: 0 }),
        status: "answered",
      }}
    />,
  );
  const rows = screen.getByTestId("pick-answers").element().querySelectorAll("li");
  expect([...rows].map((row) => row.textContent)).toEqual([
    "1Which face?→Option 2",
    "2Which walk?→Can't tellsame gait",
    "3Which sprite?→Option 1",
  ]);
});

// 21: the save queue's tests from before, with Send picks for Done and a wait for each move.

it("answers with 1–4 and 0, takes a note with N until Esc, moves with arrows, and sends", async () => {
  const onAnswer = vi.fn(async () => null);
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete });
  await expect.element(screen.getByTestId("picker")).toHaveFocus();
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");

  await pickAndMove(screen, "2", 2);
  await pickAndMove(screen, "0", 3);
  // A 2-option question has no option 4.
  await userEvent.keyboard("4");
  await expect.element(status(screen)).toHaveTextContent("1 left · saved as you go");
  // The last box is the agent's exact size, pixelated.
  await expect.element(screen.getByTestId("media-c1")).toHaveAttribute("data-pixelated", "true");

  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 3");
  await userEvent.keyboard("n");
  const note = screen.getByRole("textbox", { name: "Note on question 2" });
  await expect.element(note).toHaveFocus();
  // In the note, digits are text, not picks.
  await userEvent.keyboard("1 stiff");
  await userEvent.keyboard("{Escape}");
  await expect.element(note).not.toHaveFocus();
  await expect.element(note).toHaveValue("1 stiff");

  // An earlier answer can change before sending, and stays put.
  await press(screen, "{ArrowLeft}", 1);
  await userEvent.keyboard("1");
  await press(screen, "{ArrowRight}{ArrowRight}", 3);
  await userEvent.keyboard("1");
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));

  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 1 }],
    [{ questionIndex: 1, choice: "tie" }],
    [{ questionIndex: 1, note: "1 stiff" }],
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 2, choice: 0 }],
  ]);
});

it("shows why and takes no answer when this connection can't answer", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, canAnswer: false });
  await userEvent.keyboard("1");
  await expect.element(status(screen)).toHaveTextContent("This connection can't answer picks.");
  expect(onAnswer).not.toHaveBeenCalled();
});

it("Send picks waits for pending saves and saves the open note first", async () => {
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete });
  await pickAndMove(screen, "1", 2);
  await pickAndMove(screen, "1", 3);
  await userEvent.keyboard("1");
  const send = screen.getByRole("button", { name: /Send picks/ });
  // Send is ready at once; it waits for the saves itself.
  await expect.element(send).toBeEnabled();
  await userEvent.keyboard("n");
  await userEvent.keyboard("late note");
  await userEvent.click(send);
  // While it waits, picks and the note are visibly off: they would land after its answers.
  await expect.element(screen.getByRole("radio", { name: "Option 2" })).toBeDisabled();
  await expect.element(screen.getByRole("radio", { name: /Can't tell/ })).toBeDisabled();
  await expect.element(screen.getByRole("textbox", { name: "Note on question 3" })).toBeDisabled();
  // Saves run one after another: each starts only when the one before ends.
  for (const index of [0, 1, 2]) {
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(index + 1));
    release(index);
  }
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(4));
  expect(onAnswer).toHaveBeenLastCalledWith({ questionIndex: 2, note: "late note" });
  expect(onComplete).not.toHaveBeenCalled();
  release(3);
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  // Finished: input stays off until the batch shows answered, so a key picks nothing.
  await userEvent.keyboard("1");
  await expect.element(screen.getByRole("radio", { name: "Option 2" })).toBeDisabled();
  expect(onAnswer).toHaveBeenCalledTimes(4);
});

it("a failed save takes back only its own question, and Send picks says so and goes there", async () => {
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete });
  await pickAndMove(screen, "1", 2);
  await pickAndMove(screen, "1", 3);
  await userEvent.keyboard("1");
  for (const index of [0, 1, 2]) {
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(index + 1));
    release(index);
  }
  // A changed answer to question 2 fails: it goes back to the saved one, the others stay.
  await press(screen, "{ArrowLeft}", 2);
  await userEvent.keyboard("2");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(4));
  release(3, "Saving failed.");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Saving failed.");
  await expect
    .element(screen.getByTestId("picker-option-1"))
    .toHaveAttribute("aria-checked", "true");
  // A later save succeeds and clears the alert; Send still won't finish with one unsaved.
  await press(screen, "{ArrowRight}", 3);
  await userEvent.keyboard("1");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(5));
  release(4);
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("An answer wasn't saved. Pick it again.");
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 3");
  expect(onComplete).not.toHaveBeenCalled();
  // Keys still reach the picker: pick it again.
  await userEvent.keyboard("1");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(6));
  expect(onAnswer).toHaveBeenLastCalledWith({ questionIndex: 1, choice: 0 });
});

it("a picker opened again on a batch saves after the one before, and Send picks sends the later answer", async () => {
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  const saveQueue = makePickSaveQueue();
  {
    await using first = await renderPicker({ onAnswer, onComplete, saveQueue });
    // Two answers on a slow connection, then the owner leaves with both still saving.
    await pickAndMove(first, "1", 2);
    await userEvent.keyboard("2");
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  }

  // Reopened: the server has the first and third answers, and the second is still saving.
  await using screen = await renderPicker({
    onAnswer,
    onComplete,
    saveQueue,
    view: answered({ choice: 0 }, undefined, { choice: 0 }),
  });
  await expect.element(counter(screen)).toHaveTextContent("Question 2 of 3");
  await userEvent.keyboard("3{Escape}");
  // The newer answer waits behind the saves the closed picker queued.
  expect(onAnswer).toHaveBeenCalledOnce();
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  for (const index of [0, 1, 2]) {
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(index + 1));
    release(index);
  }
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 1, choice: 1 }],
    [{ questionIndex: 1, choice: 2 }],
  ]);
});

it("two failed picks on one question go back to no answer, not the first pick", async () => {
  const { onAnswer, release } = heldSaves();
  await using screen = await renderPicker({ onAnswer });
  await expect
    .element(screen.getByRole("textbox", { name: "Note on question 1" }))
    .toHaveAttribute("maxlength", "2000");
  await userEvent.keyboard("12");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  release(0, "First failed.");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  release(1, "Second failed.");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Second failed.");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  expect(
    [1, 2].map((place) =>
      screen.getByTestId(`picker-option-${place}`).element().getAttribute("aria-checked"),
    ),
  ).toEqual(["false", "false"]);
  await expect.element(screen.getByTestId("picker-cell-1")).toHaveAttribute("data-state", "failed");
});

it("a note added on a reopened picker is sent alone, never with the choice it opened on", async () => {
  const { onAnswer, release } = heldSaves();
  const saveQueue = makePickSaveQueue();
  {
    await using _first = await renderPicker({ onAnswer, saveQueue });
    await userEvent.keyboard("12");
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  }
  // Reopened before the second choice landed: the view still shows option 1.
  await using _second = await renderPicker({ onAnswer, saveQueue, view: answered({ choice: 0 }) });
  await userEvent.keyboard("{ArrowLeft}n");
  await userEvent.keyboard("sharper");
  await userEvent.keyboard("{Escape}");
  for (const index of [0, 1]) {
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(index + 1));
    release(index);
  }
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(3));
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 0, choice: 1 }],
    [{ questionIndex: 0, note: "sharper" }],
  ]);
});

it("a choice made on a view that shows a note sends no note", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({
    onAnswer,
    view: answered({ choice: 0, note: "old" }),
  });
  await press(screen, "{ArrowLeft}", 1);
  await userEvent.keyboard("2");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  expect(onAnswer).toHaveBeenCalledWith({ questionIndex: 0, choice: 1 });
});

it("Send picks is in line with the saves: one made after it, in a reopened picker, lands after it", async () => {
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  const saveQueue = makePickSaveQueue();
  const all = answered({ choice: 0 }, { choice: 0 }, { choice: 0 });
  {
    await using screen = await renderPicker({ onAnswer, onComplete, saveQueue, view: all });
    await userEvent.keyboard("2");
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
    await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  }
  await using _second = await renderPicker({ onAnswer, onComplete, saveQueue, view: all });
  await userEvent.keyboard("1");
  release(0);
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  expect(onComplete).toHaveBeenCalledOnce();
  const [held, later] = onAnswer.mock.invocationCallOrder;
  const [done] = onComplete.mock.invocationCallOrder;
  expect([held, done, later].map((order) => order ?? 0).toSorted((a, b) => a - b)).toEqual([
    held,
    done,
    later,
  ]);
});

it("Send picks sends a note edited on another question that wasn't saved", async () => {
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({
    onAnswer,
    onComplete,
    view: answered({ choice: 0 }, { choice: 0 }, { choice: 0 }),
  });
  await userEvent.keyboard("n");
  await userEvent.keyboard("x");
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  release(0, "Note not saved.");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Note not saved.");
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  expect(onComplete).not.toHaveBeenCalled();
  release(1);
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, note: "x" }],
    [{ questionIndex: 0, note: "x" }],
  ]);
});

it("a reopened batch shows no picker until its saves land, then reads it again", async () => {
  const { onAnswer, release } = heldSaves();
  const saveQueue = makePickSaveQueue();
  void saveQueue.enqueue({ questionIndex: 0, fields: ["choice"] }, () => onAnswer());
  const onSettled = vi.fn();
  await using screen = await render(
    <PickBatchGate saveQueue={saveQueue} onSettled={onSettled}>
      {() => <p>Picker</p>}
    </PickBatchGate>,
  );
  await expect.element(screen.getByText("Saving…")).toBeInTheDocument();
  await expect.element(screen.getByText("Picker")).not.toBeInTheDocument();
  expect(onSettled).not.toHaveBeenCalled();
  release(0);
  await expect.element(screen.getByText("Picker")).toBeInTheDocument();
  expect(onSettled).toHaveBeenCalledOnce();
});

it("a reopened batch whose saves never land opens anyway after a while, saying so", async () => {
  const saveQueue = makePickSaveQueue();
  void saveQueue.enqueue(
    { questionIndex: 0, fields: ["choice"] },
    () => new Promise<string | null>(() => undefined),
  );
  const onSettled = vi.fn();
  await using screen = await render(
    <PickBatchGate saveQueue={saveQueue} onSettled={onSettled} stillSavingAfterMs={50}>
      {() => <p>Picker</p>}
    </PickBatchGate>,
  );
  await expect.element(screen.getByText("Picker")).toBeInTheDocument();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Earlier answers are still saving…");
  expect(onSettled).toHaveBeenCalledOnce();
});

it("a note that failed in a closed picker still stops Send picks after another picker re-picks", async () => {
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  const saveQueue = makePickSaveQueue();
  const all = answered({ choice: 0 }, { choice: 0 }, { choice: 0 });
  {
    await using _first = await renderPicker({ onAnswer, onComplete, saveQueue, view: all });
    await userEvent.keyboard("n");
    await userEvent.keyboard("x");
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  }
  release(0, "Note not saved.");
  await using screen = await renderPicker({ onAnswer, onComplete, saveQueue, view: all });
  await userEvent.keyboard("2");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  release(1);
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("A note wasn't saved. Write it again.");
  await expect.element(counter(screen)).toHaveTextContent("Question 1 of 3");
  expect(onComplete).not.toHaveBeenCalled();
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, note: "x" }],
    [{ questionIndex: 0, choice: 1 }],
  ]);
});

it("a pick after a note was sent carries no note", async () => {
  const onAnswer = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, view: answered({ choice: 0 }) });
  await press(screen, "{ArrowLeft}", 1);
  await userEvent.keyboard("n");
  await userEvent.keyboard("x");
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  await userEvent.keyboard("2");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, note: "x" }],
    [{ questionIndex: 0, choice: 1 }],
  ]);
});

// D3 (R3-02)
it("at 780×780 with the 256 px sidebar open, Send picks and sent-state buttons stay wholly inside the footer", async () => {
  await page.viewport(780, 780);
  const all: PicksBatchView = {
    ...view,
    questions: Array.from({ length: 20 }, (_, index) => ({
      prompt: `Question ${index + 1}`,
      options: [image(`q${index}-a`), image(`q${index}-b`)],
      answer: { choice: index % 3 === 2 ? "tie" : index % 2 },
    })),
  };
  const box = (element: Element) => {
    const { left, top, right, bottom, width } = element.getBoundingClientRect();
    return { left, top, right, bottom, width };
  };
  const inside = (inner: ReturnType<typeof box>, outer: ReturnType<typeof box>) =>
    inner.left >= outer.left &&
    inner.right <= outer.right &&
    inner.top >= outer.top &&
    inner.bottom <= outer.bottom;
  const viewport = { left: 0, top: 0, right: 780, bottom: 780, width: 780 };
  const withSidebar = (batchView: PicksBatchView) => (
    <div className="flex h-dvh w-full">
      <div className="w-64 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <PickerView {...pickerProps({ view: batchView })} />
      </div>
    </div>
  );
  {
    await using screen = await render(withSidebar(all));
    await stageReady(screen);
    const footer = box(screen.getByTestId("picker-footer").element());
    const sendBefore = box(screen.getByRole("button", { name: /Send picks/ }).element());
    expect([
      rect(screen, "picker-bar").height,
      inside(sendBefore, footer),
      inside(sendBefore, viewport),
    ]).toEqual([52, true, true]);
    const stageBefore = box(screen.getByTestId("picker-stage-1").element());
    await userEvent.keyboard("n");
    const textbox = screen.getByRole("textbox", { name: "Note on question 1" });
    await expect.element(textbox).toHaveFocus();
    const longNote = `${"x".repeat(1805)}\nsecond line\nthird line`;
    await userEvent.fill(textbox, longNote);
    const counterText = `${longNote.length.toLocaleString()} / ${(2000).toLocaleString()}`;
    await expect.element(screen.getByText(counterText)).toBeVisible();
    const control = textbox.element().closest('[data-slot="textarea-control"]');
    if (control === null) throw new Error("expected textarea-control wrapper");
    const controlRect = box(control);
    const sendButton = screen.getByRole("button", { name: /Send picks/ }).element();
    const sendRect = box(sendButton);
    expect(controlRect.width).toBeGreaterThanOrEqual(240);
    expect(sendRect).toEqual(sendBefore);
    expect(box(screen.getByTestId("picker-stage-1").element())).toEqual(stageBefore);
    const cx = (sendRect.left + sendRect.right) / 2;
    const cy = (sendRect.top + sendRect.bottom) / 2;
    expect(sendButton.contains(document.elementFromPoint(cx, cy))).toBe(true);
    const intersects =
      controlRect.left < sendRect.right &&
      controlRect.right > sendRect.left &&
      controlRect.top < sendRect.bottom &&
      controlRect.bottom > sendRect.top;
    expect(intersects).toBe(false);
    const stripRect = box(screen.getByTestId("picker-strip").element());
    expect(controlRect.bottom).toBeLessThanOrEqual(stripRect.top);
    const overlappingCells = Array.from({ length: 20 }, (_, index) =>
      screen.getByTestId(`picker-cell-${index + 1}`).element(),
    ).filter((cell) => {
      const cellRect = box(cell);
      const cellCx = (cellRect.left + cellRect.right) / 2;
      return cellCx >= controlRect.left && cellCx <= controlRect.right;
    });
    expect(overlappingCells.length).toBeGreaterThan(0);
    for (const cell of overlappingCells) {
      const cellRect = box(cell);
      const cellCx = (cellRect.left + cellRect.right) / 2;
      const cellCy = (cellRect.top + cellRect.bottom) / 2;
      expect(cell.contains(document.elementFromPoint(cellCx, cellCy))).toBe(true);
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText(counterText)).not.toBeInTheDocument();
  }
  {
    await using sent = await render(withSidebar({ ...all, status: "answered" }));
    await stageReady(sent);
    const footer = box(sent.getByTestId("picker-footer").element());
    expect([
      rect(sent, "picker-bar").height,
      inside(box(sent.getByRole("link", { name: "Open thread" }).element()), footer),
      inside(box(sent.getByRole("link", { name: "Back to Picks" }).element()), footer),
      inside(footer, viewport),
    ]).toEqual([52, true, true, true]);
  }
});

// D2
it("keeps Send picks visible as the single submit button, disabled until complete and in-bounds at 780×780 with sidebar open", async () => {
  const twoDone = answered({ choice: 0 }, { choice: 1 });
  {
    await using screen = await renderPicker({ view: twoDone });
    await expect.element(counter(screen)).toHaveTextContent("Question 3 of 3");
    await expect.element(status(screen)).toHaveTextContent("1 left · saved as you go");
    await expect.element(screen.getByRole("button", { name: /Send picks/ })).toBeDisabled();
    await userEvent.keyboard("1");
    await expect.element(status(screen)).toHaveTextContent('All 3 answered · resumes "Art eval"');
    await expect.element(screen.getByRole("button", { name: /Send picks/ })).toBeEnabled();
  }
  {
    await page.viewport(780, 780);
    await using screen = await render(
      <div className="flex h-dvh w-full">
        <div className="w-64 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col">
          <PickerView {...pickerProps({ view: twoDone })} />
        </div>
      </div>,
    );
    await stageReady(screen);
    const submit = screen.getByRole("button", { name: /Send picks/ });
    await expect.element(submit).toBeDisabled();
    const submitRect = submit.element().getBoundingClientRect();
    expect(submitRect.left).toBeGreaterThanOrEqual(0);
    expect(submitRect.right).toBeLessThanOrEqual(780);
  }
});

// D3
it("ignores a superseded pick's save failure and lets Send picks submit the newer choice", async () => {
  const single: PicksBatchView = {
    ...view,
    questions: [{ prompt: "Only", options: [image("o1"), image("o2")] }],
  };
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete, view: single });
  await userEvent.keyboard("1");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  await userEvent.keyboard("2");
  release(0, "First pick failed.");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  await expect
    .element(screen.getByTestId("picker-cell-1"))
    .toHaveAttribute("data-state", "answered");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  release(1);
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 0, choice: 1 }],
  ]);
});

// D4 (R3-03)
it("picking on a narrow exact-size flip card does not move the stage horizontally", async () => {
  await page.viewport(800, 560);
  await using screen = await render(
    <div className="flex h-dvh flex-col">
      <PickerView
        {...pickerProps({
          view: {
            ...view,
            questions: [
              {
                prompt: "Four narrow",
                display: { width: 200, height: 240 },
                options: [image("f1"), image("f2"), image("f3"), image("f4")],
              },
            ],
          },
        })}
      />
    </div>,
  );
  await stageReady(screen);
  await userEvent.keyboard("fff");
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 4 of 4");
  const leftBefore = rect(screen, "picker-stage-4").left;
  await userEvent.keyboard("1");
  await expect.element(screen.getByTestId("picker-flip-pick")).toBeInTheDocument();
  expect(rect(screen, "picker-stage-4").left).toBe(leftBefore);
});

// D3 (R7-01 — piggybacked note on superseded choice)
it("retries an unsaved piggybacked note when a superseded pick fails before Send picks", async () => {
  const single: PicksBatchView = {
    ...view,
    questions: [{ prompt: "Only", options: [image("o1"), image("o2")] }],
  };
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete, view: single });
  await userEvent.keyboard("n");
  const textbox = screen.getByRole("textbox", { name: "Note on question 1" });
  await userEvent.fill(textbox, "hello");
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("1");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
  await userEvent.keyboard("2");
  release(0, "First pick failed.");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  release(1);
  await expect.element(screen.getByTestId("picker-cell-1")).toHaveAttribute("data-state", "failed");
  await expect
    .element(screen.getByTestId("picker-option-2"))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(3));
  expect(onAnswer).toHaveBeenLastCalledWith({ questionIndex: 0, note: "hello" });
  release(2);
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  await expect
    .element(screen.getByTestId("picker-cell-1"))
    .toHaveAttribute("data-state", "answered");
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 0, note: "hello" }],
    [{ questionIndex: 0, choice: 1 }],
    [{ questionIndex: 0, note: "hello" }],
  ]);
});

// D3 (R7-02 — A -> B -> A note saves)
it("ignores a failed earlier note save even when a newer note save has the same text", async () => {
  const single: PicksBatchView = {
    ...view,
    questions: [{ prompt: "Only", options: [image("o1"), image("o2")], answer: { choice: 0 } }],
  };
  const { onAnswer, release } = heldSaves();
  const onComplete = vi.fn(async () => null);
  await using screen = await renderPicker({ onAnswer, onComplete, view: single });
  const textbox = screen.getByRole("textbox", { name: "Note on question 1" });

  await userEvent.keyboard("n");
  await userEvent.fill(textbox, "alpha");
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());

  await userEvent.keyboard("n");
  await userEvent.fill(textbox, "beta");
  await userEvent.keyboard("{Escape}");

  await userEvent.keyboard("n");
  await userEvent.fill(textbox, "alpha");
  await userEvent.keyboard("{Escape}");

  release(0, "First alpha failed.");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  await expect
    .element(screen.getByTestId("picker-cell-1"))
    .toHaveAttribute("data-state", "answered");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();

  release(1);
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(3));
  release(2);
  await userEvent.click(screen.getByRole("button", { name: /Send picks/ }));
  await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, note: "alpha" }],
    [{ questionIndex: 0, note: "beta" }],
    [{ questionIndex: 0, note: "alpha" }],
  ]);
});
