import { makePickSaveQueue } from "@t3tools/client-runtime/picks";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { PICK_TIE, type PicksBatchView } from "@t3tools/contracts/picks";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { updateClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { I18nProvider } from "~/i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";
import { render } from "../../../test/render";
import { PickMediaElement, type PickMediaReady } from "./PickMedia";
import { PicksListRow } from "./PicksPage";
import { PickerView, type PickMediaProps } from "./PickerView";
import {
  answered,
  clipA,
  clipB,
  clips,
  counter,
  environmentId,
  heldSaves,
  image,
  pickerProps,
  png,
  press,
  RealMedia,
  rect,
  renderPicker,
  shows,
  stageReady,
  status,
  tab,
  textOption,
  twoHundred,
  video,
  view,
} from "./testing/pickerViewHarness";

it("never clips media corner pixels under card rounding, including 1024 px fit images and zero-mat exact boxes", async () => {
  await using screen = await renderPicker({
    Media: RealMedia,
    view: {
      ...view,
      questions: [
        { prompt: "Large fit", options: [image("large"), image("large2")] },
        {
          prompt: "Four fit",
          options: [image("large"), image("large2"), image("large3"), image("large4")],
        },
        {
          prompt: "Tight exact",
          display: { width: 506, height: 506 },
          options: [image("large"), image("large2")],
        },
        {
          prompt: "Oversized exact",
          display: { width: 1120, height: 300 },
          options: [image("large"), image("large2")],
        },
      ],
    },
  });
  const unclippedTopCorners = (cardSelector: string) => {
    const card = screen.getByTestId(cardSelector).element();
    const img = screen.getByRole("img", { name: "Option 1" }).element();
    const style = getComputedStyle(card);
    const border = Number.parseFloat(style.borderTopWidth) || 0;
    const innerRadius = Math.max(0, (Number.parseFloat(style.borderTopLeftRadius) || 0) - border);
    const cardBox = card.getBoundingClientRect();
    const imgBox = img.getBoundingClientRect();
    const insetX = imgBox.left - (cardBox.left + border);
    const insetY = imgBox.top - (cardBox.top + border);
    return insetX >= innerRadius && insetY >= innerRadius;
  };
  expect(unclippedTopCorners("picker-option-1")).toBe(true);
  await press(screen, "{ArrowRight}", 2, 4);
  expect(unclippedTopCorners("picker-option-1")).toBe(true);
  await press(screen, "{ArrowRight}", 3, 4);
  expect(unclippedTopCorners("picker-option-1")).toBe(true);
  await press(screen, "{ArrowRight}", 4, 4);
  expect(unclippedTopCorners("picker-flip")).toBe(true);
});

it("keeps video transport connected across row and flip resizes, and preserves button Space and IME composition", async () => {
  await using screen = await renderPicker({
    Media: RealMedia,
    view: {
      ...view,
      questions: [
        {
          prompt: "Resize walk",
          display: { width: 400, height: 280 },
          options: [video("v1"), video("v2")],
        },
      ],
    },
  });
  await vi.waitFor(() => expect(clips(screen).map((clip) => clip.paused)).toEqual([false, false]));
  const initialClips = clips(screen);
  expect(screen.container.querySelector('[data-testid="picker-flip"]')).toBeNull();

  // Tabbing to Keyboard shortcuts and pressing Space opens the popover instead of pausing playback.
  const shortcutsTrigger = screen.getByTestId("picker-shortcuts-trigger").element();
  shortcutsTrigger.focus();
  await userEvent.keyboard(" ");
  await expect.element(page.getByTestId("picker-shortcuts-popup")).toBeVisible();
  // The popover can be visible before it takes focus. Pressing ? on the trigger
  // instead would leave Space bound to the button and reopen the popover.
  await expect.element(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveFocus();
  expect(clips(screen).map((clip) => clip.paused)).toEqual([false, false]);
  await userEvent.keyboard("?");
  await expect.element(page.getByTestId("picker-shortcuts-popup")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("picker")).toHaveFocus();

  // Resize across the Flip Mode threshold while playing: the exact same video elements stay mounted.
  await page.viewport(780, 780);
  await expect.element(screen.getByTestId("picker-flip")).toBeVisible();
  expect(clips(screen)[0]).toBe(initialClips[0]);
  expect(clips(screen)[1]).toBe(initialClips[1]);
  await vi.waitFor(() =>
    expect(clips(screen).map((clip) => [clip.isConnected, clip.paused])).toEqual([
      [true, false],
      [true, false],
    ]),
  );
  await expect.element(screen.getByRole("button", { name: "Next frame" })).toBeEnabled();
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect(clips(screen).map((clip) => clip.paused)).toEqual([true, true]));

  // Resize back to row while paused: the same video elements stay paused and step frames together.
  await page.viewport(1100, 780);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="picker-flip"]')).toBeNull(),
  );
  expect(clips(screen)[0]).toBe(initialClips[0]);
  expect(clips(screen)[1]).toBe(initialClips[1]);
  await vi.waitFor(() =>
    expect(clips(screen).map((clip) => [clip.isConnected, clip.paused])).toEqual([
      [true, true],
      [true, true],
    ]),
  );
  const before = clips(screen).map((clip) => clip.currentTime);
  await userEvent.keyboard(".");
  await vi.waitFor(() => expect(clips(screen)[0]?.currentTime).not.toBe(before[0]));

  // Enter and Escape during IME composition do not blur or close the note field.
  await userEvent.keyboard("n");
  const textbox = screen.getByRole("textbox", { name: "Note on question 1" }).element();
  expect(document.activeElement).toBe(textbox);
  for (const key of ["Enter", "Escape"]) {
    const composingEvent = new KeyboardEvent("keydown", {
      key,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    textbox.dispatchEvent(composingEvent);
    expect(composingEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(textbox);
  }
});

it("flip mode counts an option as seen only once ready media is shown, and keeps the cue unclipped without moving the stage", async () => {
  const onAnswer = vi.fn(async () => null);
  const release: Array<() => void> = [];
  function DelayedFirstMedia({ option, onReady }: PickMediaProps) {
    const [loaded] = useState(() => (ready: PickMediaReady) => onReady(ready));
    const mount = useStableCallback((node: HTMLDivElement | null) => {
      if (node === null) return;
      const ready: PickMediaReady = { _tag: "Loaded", width: 640, height: 500, video: null };
      if (option.attachmentId === "slow1") release.push(() => loaded(ready));
      else loaded(ready);
    });
    return <div ref={mount}>{option.attachmentId}</div>;
  }
  await using screen = await renderPicker(
    {
      onAnswer,
      Media: DelayedFirstMedia,
      view: {
        ...view,
        questions: [
          {
            prompt: "Tall flip",
            display: { width: 640, height: 500 },
            options: [image("slow1"), image("fast2")],
          },
        ],
      },
    },
    { ready: false },
  );
  await expect.element(screen.getByTestId("picker-flip")).not.toBeVisible();
  // Flipping while option 1 is still loading moves to option 2 without marking option 1 seen.
  await userEvent.keyboard("f");
  release[0]?.();
  await expect.element(screen.getByTestId("picker-option-2")).toBeVisible();
  const stageBefore = rect(screen, "picker-stage-2");
  await userEvent.keyboard("2");
  expect(onAnswer).not.toHaveBeenCalled();
  const notice = screen.getByText("Press F to see option 1 first");
  await expect.element(notice).toBeVisible();
  const noticeBox = notice.element().getBoundingClientRect();
  const topBox = screen.getByTestId("picker-top").element().getBoundingClientRect();
  const stageBox = screen.getByTestId("picker-stage-2").element().getBoundingClientRect();
  expect([
    rect(screen, "picker-stage-2"),
    noticeBox.top >= topBox.top && noticeBox.bottom <= topBox.bottom,
    noticeBox.bottom <= stageBox.top,
  ]).toEqual([stageBefore, true, true]);
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-option-1")).toBeVisible();
  await userEvent.keyboard("2");
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
});

it("keeps video playback bar and 2-line guidance inside a 780×780 sidebar-open pane and disables Send picks on the sole blank", async () => {
  await page.viewport(780, 780);
  const longGuidance =
    "Compare stride timing, foot contact stability, and loop seam smoothness across both clips at 1x and half speed.";
  await using screen = await render(
    <div className="flex h-dvh w-full">
      <div className="w-64 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <PickerView
          {...pickerProps({
            Media: RealMedia,
            view: {
              ...view,
              questions: [
                {
                  prompt: "Which walk cycle holds cleaner ground contact?",
                  guidance: longGuidance,
                  display: { width: 160, height: 160, pixelated: true },
                  options: [video("v1"), video("v2")],
                },
              ],
            },
          })}
        />
      </div>
    </div>,
  );
  await expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();
  const topBox = screen.getByTestId("picker-top").element().getBoundingClientRect();
  const guidanceBox = screen.getByText(longGuidance).element().getBoundingClientRect();
  const regionBox = screen.getByTestId("picker-stage-region").element().getBoundingClientRect();
  const playbackBox = screen.getByTestId("picker-playback").element().getBoundingClientRect();
  expect([
    guidanceBox.left >= topBox.left && guidanceBox.right <= topBox.right,
    playbackBox.left >= regionBox.left && playbackBox.right <= regionBox.right,
    screen
      .getByRole("button", { name: /Send picks/ })
      .element()
      .hasAttribute("disabled"),
  ]).toEqual([true, true, true]);
});

it("keeps >= 58% prompt width in 524 px and sub-450 px panes when size chips hit their cap, and reveals the truncated label on Tab", async () => {
  await page.viewport(600, 780);
  const promptText =
    "Which of these generated studio portraits looks more like an unedited natural-light photograph?";
  await using screen = await render(
    <div className="flex h-dvh w-full">
      <div className="w-64 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <PickerView
          {...pickerProps({
            Media: RealMedia,
            view: {
              ...view,
              questions: [
                { prompt: promptText, options: [image("small"), image("large")] },
                { prompt: promptText, options: [image("wide"), image("tall")] },
              ],
            },
          })}
        />
      </div>
    </div>,
  );
  for (const viewportWidth of [600, 780]) {
    await page.viewport(viewportWidth, 780);
    for (const questionNumber of [1, 2]) {
      await shows(screen, questionNumber, 2);
      const topBox = screen.getByTestId("picker-top").element().getBoundingClientRect();
      const bandInnerWidth = topBox.width - 48;
      const promptBox = screen
        .getByRole("heading", { name: promptText })
        .element()
        .getBoundingClientRect();
      const chip = screen.getByTestId("picker-size").element();
      const chipBox = chip.getBoundingClientRect();
      expect([
        viewportWidth === 600 ? chip.scrollWidth > chip.clientWidth : true,
        promptBox.width >= bandInnerWidth * 0.58,
        chipBox.right <= topBox.right,
      ]).toEqual([true, true, true]);
      if (viewportWidth === 600 && questionNumber === 1) {
        const expectedChipText = chip.textContent;
        const shortcutsTrigger = screen.getByTestId("picker-shortcuts-trigger").element();
        shortcutsTrigger.focus();
        for (let step = 0; step < 4 && document.activeElement !== chip; step += 1) {
          await userEvent.keyboard("{Tab}");
        }
        expect(document.activeElement).toBe(chip);
        await vi.waitFor(() => {
          const popup = document.querySelector('[data-slot="tooltip-popup"]');
          expect(popup?.textContent).toBe(expectedChipText);
        });
        // No-op ArrowLeft on question 1 keeps focus on the chip and its tooltip open.
        await userEvent.keyboard("{ArrowLeft}");
        expect([
          document.activeElement === chip,
          document.querySelector('[data-slot="tooltip-popup"]')?.textContent === expectedChipText,
        ]).toEqual([true, true]);
      }
      if (questionNumber === 1) {
        await userEvent.keyboard("{ArrowRight}");
        if (viewportWidth === 600) {
          await shows(screen, 2, 2);
          expect(document.activeElement).toBe(screen.getByTestId("picker").element());
        }
      }
    }
    if (viewportWidth === 600) {
      const shortcutsTrigger = screen.getByTestId("picker-shortcuts-trigger").element();
      shortcutsTrigger.focus();
      await userEvent.keyboard("{ArrowLeft}");
      await shows(screen, 1, 2);
      expect(document.activeElement).toBe(shortcutsTrigger);
    }
  }
});

it("keeps wrapped 4-option exact Flip Mode controls scrollable, unclipped, and clickable on tall picked cards and sub-288 px panes, plus bounds 200-question strips", async () => {
  const tallPickedFlip: PicksBatchView = {
    ...view,
    questions: [
      {
        prompt: "Tall picked banner",
        display: { width: 112, height: 530 },
        answer: { choice: 0 },
        options: [image("n1"), image("n2"), image("n3"), image("n4")],
      },
    ],
  };
  {
    await page.viewport(780, 780);
    await using screen = await render(
      <div className="flex h-dvh w-full">
        <div className="w-64 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col">
          <PickerView {...pickerProps({ view: tallPickedFlip })} />
        </div>
      </div>,
    );
    await stageReady(screen);
    const region = screen.getByTestId("picker-stage-region").element();
    expect(getComputedStyle(region).overflowY).toBe("auto");
    const flipButton = screen.getByTestId("picker-flip-hint").element().closest("button");
    if (flipButton === null) throw new Error("expected flip button");
    flipButton.scrollIntoView({ block: "nearest" });
    const regionBox = region.getBoundingClientRect();
    const flipBox = screen.getByTestId("picker-flip").element().getBoundingClientRect();
    const buttonBox = flipButton.getBoundingClientRect();
    expect([
      buttonBox.left >= flipBox.left && buttonBox.right <= flipBox.right,
      buttonBox.top >= regionBox.top && buttonBox.bottom <= regionBox.bottom,
    ]).toEqual([true, true]);
    await userEvent.click(flipButton);
    await expect
      .element(screen.getByTestId("picker-flip-status"))
      .toHaveTextContent("Option 2 of 4");

    // Shrink into a genuinely sub-288 px stage (500 - 256 = 244 px pane -> 196 px stage region).
    await page.viewport(500, 780);
    await vi.waitFor(() => {
      const subFlipBox = screen.getByTestId("picker-flip").element().getBoundingClientRect();
      expect(subFlipBox.width <= 200).toBe(true);
    });
    const subFlipBox = screen.getByTestId("picker-flip").element().getBoundingClientRect();
    flipButton.scrollIntoView({ block: "nearest" });
    const subButtonBox = flipButton.getBoundingClientRect();
    const tabBoxes = [1, 2, 3, 4].map((n) => tab(screen, n).getBoundingClientRect());
    expect([
      tabBoxes.every((b) => b.left >= subFlipBox.left && b.right <= subFlipBox.right),
      subButtonBox.left >= subFlipBox.left && subButtonBox.right <= subFlipBox.right,
    ]).toEqual([true, true]);
    await userEvent.click(flipButton);
    await expect
      .element(screen.getByTestId("picker-flip-status"))
      .toHaveTextContent("Option 3 of 4");
    await userEvent.click(screen.getByTestId("picker-flip-tab-4"));
    await expect
      .element(screen.getByTestId("picker-flip-status"))
      .toHaveTextContent("Option 4 of 4");
  }
  {
    await page.viewport(1100, 780);
    await using big = await render(
      <div className="flex h-dvh w-full">
        <div className="w-64 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col">
          <PickerView {...pickerProps({ view: twoHundred })} />
        </div>
      </div>,
    );
    await stageReady(big);
    // Select question 200 while wide, then narrow to 780×780: auto-scroll keeps cell 200 in view.
    await userEvent.click(big.getByTestId("picker-cell-200"));
    await expect.element(counter(big)).toHaveTextContent("Question 200 of 200");
    await page.viewport(780, 780);
    const strip = big.getByTestId("picker-strip").element();
    await vi.waitFor(() => {
      const stripBox = strip.getBoundingClientRect();
      const cell200Box = big.getByTestId("picker-cell-200").element().getBoundingClientRect();
      expect(cell200Box.left >= stripBox.left && cell200Box.right <= stripBox.right).toBe(true);
    });
    const footerBox = big.getByTestId("picker-footer").element().getBoundingClientRect();
    const stripBox = strip.getBoundingClientRect();
    expect(stripBox.left >= footerBox.left && stripBox.right <= footerBox.right).toBe(true);
    // Pressing U wraps to question 1 without manual scrollLeft tampering, auto-scrolling cell 1 in.
    await userEvent.keyboard("u");
    await expect.element(counter(big)).toHaveTextContent("Question 1 of 200");
    const cell1Box = big.getByTestId("picker-cell-1").element().getBoundingClientRect();
    expect(cell1Box.left >= stripBox.left && cell1Box.right <= stripBox.right).toBe(true);
  }
});

it("shows a distinct keyboard focus-visible border on an already-picked card and >= 3:1 unanswered and tie progress contrast", async () => {
  await using screen = await renderPicker({
    view: answered({ choice: 0 }, { choice: PICK_TIE }),
  });
  await press(screen, "{ArrowLeft}", 2);
  await press(screen, "{ArrowLeft}", 1);
  const pickedCard = screen.getByTestId("picker-option-1").element();
  const unfocusedBorder = getComputedStyle(pickedCard).borderTopColor;
  for (let step = 0; step < 12 && document.activeElement !== pickedCard; step += 1) {
    await userEvent.keyboard("{Tab}");
  }
  expect(document.activeElement).toBe(pickedCard);
  expect(getComputedStyle(pickedCard).borderTopColor === unfocusedBorder).toBe(false);

  const parseColor = (cssColor: string): readonly [number, number, number, number] => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("expected 2d context");
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = cssColor;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
  };
  const composite = (
    fg: readonly [number, number, number, number],
    bg: readonly [number, number, number, number],
  ): readonly [number, number, number] => [
    fg[0] * fg[3] + bg[0] * (1 - fg[3]),
    fg[1] * fg[3] + bg[1] * (1 - fg[3]),
    fg[2] * fg[3] + bg[2] * (1 - fg[3]),
  ];
  const luminance = ([r, g, b]: readonly [number, number, number]) => {
    const channel = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const contrastAgainst = (
    fg: readonly [number, number, number, number],
    bg: readonly [number, number, number, number],
  ) => {
    const l1 = luminance([bg[0], bg[1], bg[2]]);
    const l2 = luminance(composite(fg, bg));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const footerBg = parseColor(
    getComputedStyle(screen.getByTestId("picker-footer").element()).backgroundColor,
  );
  const tieBar = screen.getByTestId("picker-cell-2").element().firstElementChild;
  const blankBar = screen.getByTestId("picker-cell-3").element().firstElementChild;
  if (tieBar === null || blankBar === null) throw new Error("expected cell bars");
  const tieRgba = parseColor(getComputedStyle(tieBar).backgroundColor);
  const blankRgba = parseColor(getComputedStyle(blankBar).borderTopColor);
  expect([
    screen.getByTestId("picker-cell-2").element().getAttribute("data-state"),
    contrastAgainst(tieRgba, footerBg) >= 3,
    contrastAgainst(blankRgba, footerBg) >= 3,
  ]).toEqual(["tie", true, true]);
});

it("preserves keyboard focus and plate focus styling across Flip Mode flips and flip-to-row resizes", async () => {
  await using screen = await renderPicker({
    view: {
      ...view,
      questions: [
        {
          prompt: "Flip focus check",
          display: { width: 420, height: 320 },
          options: [image("ff1"), image("ff2")],
        },
      ],
    },
  });
  await page.viewport(780, 780);
  await expect.element(screen.getByTestId("picker-flip")).toBeVisible();
  const flipPlate = screen.getByTestId("picker-flip").element();
  const unfocusedPlateBorder = getComputedStyle(flipPlate).borderTopColor;
  const option1 = screen.getByTestId("picker-option-1").element();
  const option2 = screen.getByTestId("picker-option-2").element();
  for (let step = 0; step < 12 && document.activeElement !== option1; step += 1) {
    await userEvent.keyboard("{Tab}");
  }
  expect(document.activeElement).toBe(option1);
  // Plate border visibly shows keyboard focus outside the opaque stage.
  expect(getComputedStyle(flipPlate).borderTopColor === unfocusedPlateBorder).toBe(false);

  // Pressing F flips to option 2 and hands focus to option 2 so subsequent shortcuts still work.
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 2 of 2");
  expect(document.activeElement).toBe(option2);
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 1 of 2");
  expect(document.activeElement).toBe(option1);

  // Focus a Flip Mode tab, resize while staying in Flip Mode (keeps focus on tab1), then widen into row mode (rescues focus to picker).
  const tab1 = screen.getByTestId("picker-flip-tab-1").element();
  tab1.focus();
  expect(document.activeElement).toBe(tab1);
  await page.viewport(700, 780);
  await vi.waitFor(() =>
    expect(screen.getByTestId("picker-stage-region").element().getBoundingClientRect().width).toBe(
      700,
    ),
  );
  expect(document.activeElement).toBe(tab1);
  await page.viewport(1100, 780);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="picker-flip"]')).toBeNull(),
  );
  expect(document.activeElement).toBe(screen.getByTestId("picker").element());
  await userEvent.keyboard("2");
  await expect
    .element(screen.getByTestId("picker-option-2"))
    .toHaveAttribute("aria-checked", "true");
});

it("lets Tab reveal clamped judging prompt and guidance tooltips, disables loading video transport, and keeps narrow multi-env inbox rows in bounds", async () => {
  await page.viewport(780, 780);
  const longPrompt =
    "Which candidate walk cycle maintains consistent ground-plane foot contact across both contact poses without ankle pop on frame twelve or shoulder drift at the loop boundary?";
  const longGuidance =
    "Inspect heel plant stability first, then check pelvis weight transfer through the passing pose, and ignore palette differences between the two test renders.";
  {
    const pendingReleases: Array<() => void> = [];
    function DelayedSecondVideo({
      option,
      label,
      fit,
      pixelated,
      longSide,
      onReady,
    }: PickMediaProps) {
      const [released, setReleased] = useState(option.attachmentId === "dv1");
      if (!released) {
        return (
          <div
            className="size-full"
            ref={(node) => {
              if (node !== null) pendingReleases.push(() => setReleased(true));
            }}
          />
        );
      }
      return (
        <PickMediaElement
          url={option.attachmentId === "dv1" ? clipA : clipB}
          kind={option.mediaKind}
          label={label}
          fit={fit}
          pixelated={pixelated}
          longSide={longSide}
          onReady={onReady}
        />
      );
    }
    await using screen = await render(
      <div className="flex h-dvh w-full">
        <div className="w-64 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col">
          <PickerView
            {...pickerProps({
              Media: DelayedSecondVideo,
              view: {
                ...view,
                questions: [
                  {
                    prompt: longPrompt,
                    guidance: longGuidance,
                    display: { width: 160, height: 160, pixelated: true },
                    options: [video("dv1"), video("dv2")],
                  },
                ],
              },
            })}
          />
        </div>
      </div>,
    );
    await expect.element(screen.getByTestId("picker-playback")).toBeVisible();
    // Wait for clip 1 to register while clip 2 is still held, then verify S leaves clip 1 at 1x.
    await vi.waitFor(() => {
      const firstClip = screen.container.querySelector("video");
      expect(firstClip !== null && firstClip.readyState >= 1).toBe(true);
    });
    const playbackButtons = Array.from(
      screen.getByTestId("picker-playback").element().querySelectorAll("button"),
    );
    expect([
      document.activeElement === screen.getByTestId("picker").element(),
      playbackButtons.length,
      playbackButtons.every((btn) => btn.disabled),
      screen.getByTestId("picker-playback-status").element().textContent,
    ]).toEqual([true, 5, true, "Loading options…"]);
    await userEvent.keyboard("s");
    expect(screen.container.querySelector("video")?.playbackRate).toBe(1);

    // Tabbing from shortcuts trigger visits clamped prompt, size chip, and clamped guidance tooltips.
    const promptEl = screen.getByTestId("picker-prompt").element();
    const guidanceEl = screen.getByTestId("picker-guidance").element();
    await vi.waitFor(() => expect([promptEl.tabIndex, guidanceEl.tabIndex]).toEqual([0, 0]));
    screen.getByTestId("picker-shortcuts-trigger").element().focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(promptEl);
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="tooltip-popup"]');
      expect(popup?.textContent).toBe(longPrompt);
    });
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(screen.getByTestId("picker-size").element());
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(guidanceEl);
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="tooltip-popup"]');
      expect(popup?.textContent).toBe(longGuidance);
    });

    // Once clip 2 finishes loading, transport enables cleanly at 1x.
    for (const release of pendingReleases) release();
    await stageReady(screen);
    await vi.waitFor(() => expect(playbackButtons.every((btn) => !btn.disabled)).toBe(true));
    expect(screen.getByRole("button", { name: /½×/ }).element().getAttribute("aria-pressed")).toBe(
      "false",
    );
  }
  {
    await using inbox = await render(
      <div className="flex h-dvh w-full">
        <div className="w-64 shrink-0" />
        <ul className="flex min-w-0 flex-1 flex-col gap-2 p-6">
          <PicksListRow
            batch={{
              environmentId,
              environmentLabel: "Staging Mac Studio Render Cluster East",
              threadId: ThreadId.make("thread:long"),
              threadTitle: "Character locomotion sprite pass round 14 with motion blur",
              batchId: TurnItemId.make("turn-item:pick-request:long"),
              title: "Walk cycle check",
              required: false,
              firstPrompt: "Which walk cycle holds cleaner ground contact across the loop?",
              answeredCount: 1,
              questionCount: 4,
              createdAt: DateTime.makeUnsafe(0),
            }}
            age="12m ago"
            showEnvironment
          />
          <PicksListRow
            batch={{
              environmentId,
              environmentLabel: "Staging Mac Studio Render Cluster East",
              threadId: ThreadId.make("thread:short"),
              threadTitle: "Art",
              batchId: TurnItemId.make("turn-item:pick-request:short"),
              title: "Short thread check",
              required: false,
              firstPrompt: longPrompt,
              answeredCount: 0,
              questionCount: 2,
              createdAt: DateTime.makeUnsafe(0),
            }}
            age="5m ago"
            showEnvironment
          />
        </ul>
      </div>,
    );
    const rows = inbox.container.querySelectorAll('[data-testid="picks-row"]');
    const row1Box = rows[0]?.getBoundingClientRect();
    const row2Box = rows[1]?.getBoundingClientRect();
    if (row1Box === undefined || row2Box === undefined) throw new Error("expected two inbox rows");
    const promptBox = inbox
      .getByText("Which walk cycle holds cleaner ground contact across the loop?")
      .element()
      .getBoundingClientRect();
    const age1Box = inbox.getByText("12m ago").element().getBoundingClientRect();
    const age2Box = inbox.getByText("5m ago").element().getBoundingClientRect();
    const longThreadLink = inbox
      .getByRole("link", { name: /from Character locomotion/ })
      .element()
      .getBoundingClientRect();
    const shortThreadLink = inbox
      .getByRole("link", { name: "from Art" })
      .element()
      .getBoundingClientRect();
    expect([
      promptBox.width >= 80,
      longThreadLink.width >= 60,
      shortThreadLink.width >= 40,
      age1Box.right <= row1Box.right,
      age2Box.right <= row2Box.right,
    ]).toEqual([true, true, true, true, true]);
  }
});

it("supports on-demand Side-by-side <-> Blink comparison (B), synchronized detail loupe (Z) across all candidates, and pure radio choices with single Send picks submit", async () => {
  await using screen = await renderPicker({
    Media: RealMedia,
    view: {
      ...view,
      questions: [{ prompt: "Pairwise portrait RLHF", options: [image("small"), image("small2")] }],
    },
  });
  // Darkroom viewport uses neutral #181b20 surround, Side-by-side is active, and there are no duplicate Pick 1..N footer buttons.
  expect([
    getComputedStyle(screen.getByTestId("picker-stage-region").element()).backgroundColor,
    screen.getByTestId("picker-mode-sbs").element().getAttribute("aria-pressed"),
    screen.getByTestId("picker-mode-blink").element().getAttribute("aria-pressed"),
    screen.container.querySelector('[data-testid="picker-flip"]') === null,
    screen.container.querySelector('[data-testid="picker-verdicts"]') === null,
    screen.getByRole("radiogroup", { name: "Pairwise portrait RLHF" }).element() !== null,
  ]).toEqual(["rgb(24, 27, 32)", "true", "false", true, true, true]);
  await expect.element(screen.getByRole("button", { name: /Send picks/ })).toBeDisabled();

  // Pressing Z opens synchronized detail loupes on both candidates, tracking normalized pointer coordinates.
  await userEvent.keyboard("z");
  await expect.element(screen.getByTestId("picker-loupe-1")).toBeInTheDocument();
  await expect.element(screen.getByTestId("picker-loupe-2")).toBeInTheDocument();
  const stage1Inner = screen.getByTestId("picker-stage-1").element().firstElementChild;
  if (!(stage1Inner instanceof HTMLElement)) throw new Error("expected stage inner box");
  const box = stage1Inner.getBoundingClientRect();
  stage1Inner.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: box.left + box.width * 0.25,
      clientY: box.top + box.height * 0.75,
    }),
  );
  await vi.waitFor(() =>
    expect([
      screen.getByTestId("picker-loupe-1").element().getAttribute("data-u"),
      screen.getByTestId("picker-loupe-2").element().getAttribute("data-u"),
      screen.getByTestId("picker-loupe-1").element().getAttribute("data-v"),
      screen.getByTestId("picker-loupe-2").element().getAttribute("data-v"),
    ]).toEqual(["0.25", "0.25", "0.75", "0.75"]),
  );

  // Pressing B switches a side-by-side question into voluntary in-place Blink mode; F cycles candidates; B returns.
  await userEvent.keyboard("b");
  await expect.element(screen.getByTestId("picker-flip")).toBeVisible();
  expect(screen.getByTestId("picker-mode-blink").element().getAttribute("aria-pressed")).toBe(
    "true",
  );
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 2 of 2");
  await userEvent.keyboard("b");
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="picker-flip"]')).toBeNull(),
  );

  // Selecting Option 2 radio checks it and enables the single Send picks submit button without auto-submitting.
  await userEvent.click(screen.getByRole("radio", { name: "Option 2" }));
  await expect
    .element(screen.getByTestId("picker-option-2"))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(screen.getByRole("button", { name: /Send picks/ })).toBeEnabled();
});

it("renders true-scale, aspect-preserving loupe pixels on 640×480 frames, letterboxed pairs, edges, and unclipped 48×48 sprites", async () => {
  const makeTargetPng = (width: number, height: number, markerSide: number): string => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (context !== null) {
      context.fillStyle = "#1020c0";
      context.fillRect(0, 0, width, height);
      context.fillStyle = "#ff2020";
      context.fillRect((width - markerSide) / 2, (height - markerSide) / 2, markerSide, markerSide);
      context.fillStyle = "#20ff40";
      context.fillRect(0, 0, 8, 8);
    }
    return canvas.toDataURL("image/png");
  };
  const urls: Record<string, string> = {
    frame1: makeTargetPng(640, 480, 20),
    frame2: makeTargetPng(640, 480, 20),
    wide1: makeTargetPng(320, 160, 20),
    tall2: makeTargetPng(160, 320, 20),
    tiny1: makeTargetPng(48, 48, 8),
    tiny2: makeTargetPng(48, 48, 8),
    micro1: makeTargetPng(16, 16, 4),
    micro2: makeTargetPng(16, 16, 4),
    micro3: makeTargetPng(16, 16, 4),
    micro4: makeTargetPng(16, 16, 4),
  };
  function TargetMedia({ option, label, fit, pixelated, longSide, onReady }: PickMediaProps) {
    return (
      <PickMediaElement
        url={urls[option.attachmentId] ?? png(64)}
        kind="image"
        label={label}
        fit={fit}
        pixelated={pixelated}
        longSide={longSide}
        onReady={onReady}
      />
    );
  }
  const measureRedSpan = (canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("expected 2d context");
    const dpr = window.devicePixelRatio || 1;
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const midX = Math.floor(canvas.width / 2);
    const midY = Math.floor(canvas.height / 2);
    const isRed = (px: number, py: number) => {
      const idx = (py * canvas.width + px) * 4;
      return (data[idx] ?? 0) > 180 && (data[idx + 2] ?? 255) < 80;
    };
    let redW = 0;
    for (let x = 0; x < canvas.width; x += 1) {
      if (isRed(x, midY)) redW += 1;
    }
    let redH = 0;
    for (let y = 0; y < canvas.height; y += 1) {
      if (isRed(midX, y)) redH += 1;
    }
    return { widthCss: redW / dpr, heightCss: redH / dpr };
  };

  await using screen = await renderPicker({
    Media: TargetMedia,
    view: {
      ...view,
      questions: [
        {
          prompt: "640x480 exact loupe check",
          display: { width: 640, height: 480 },
          options: [image("frame1"), image("frame2")],
        },
        {
          prompt: "Exact letterbox 320x320 check",
          display: { width: 320, height: 320 },
          options: [image("wide1"), image("tall2")],
        },
        {
          prompt: "Tiny sprite unclipped loupe check",
          display: { width: 48, height: 48, pixelated: true },
          options: [image("tiny1"), image("tiny2")],
        },
        {
          prompt: "Four 16x16 sprites non-overlapping loupe check",
          display: { width: 16, height: 16, pixelated: true },
          options: [image("micro1"), image("micro2"), image("micro3"), image("micro4")],
        },
      ],
    },
  });

  // 1) 640x480 at 1x with 2.5x loupe: 20x20 red center square must render at ~50x50 CSS px (true 2.5x, 1:1 aspect).
  await userEvent.keyboard("z");
  const flipLoupeCanvas = screen.getByTestId("picker-loupe-1").element().querySelector("canvas");
  if (!(flipLoupeCanvas instanceof HTMLCanvasElement)) throw new Error("expected loupe canvas");
  await vi.waitFor(() => {
    const span = measureRedSpan(flipLoupeCanvas);
    expect([
      Math.abs(span.widthCss - 50) <= 2,
      Math.abs(span.heightCss - 50) <= 2,
      Math.abs(span.widthCss - span.heightCss) <= 1,
    ]).toEqual([true, true, true]);
  });

  // Move pointer to (0, 0) top-left corner of image: top-left outside image is #2a2e36 stage pad, below-right of reticle is green corner marker.
  const img1 = screen.getByRole("img", { name: "Option 1" }).element();
  const img1Box = img1.getBoundingClientRect();
  screen
    .getByTestId("picker-stage-1")
    .element()
    .dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: img1Box.left,
        clientY: img1Box.top,
      }),
    );
  await vi.waitFor(() => {
    const context = flipLoupeCanvas.getContext("2d");
    if (context === null) throw new Error("expected 2d context");
    const cx = Math.floor(flipLoupeCanvas.width / 2);
    const cy = Math.floor(flipLoupeCanvas.height / 2);
    const outside = context.getImageData(cx - 6, cy - 6, 1, 1).data;
    const inside = context.getImageData(cx + 4, cy + 4, 1, 1).data;
    expect([
      outside[0] === 42 && outside[1] === 46 && outside[2] === 54,
      (inside[1] ?? 0) > 200 && (inside[0] ?? 255) < 80,
    ]).toEqual([true, true]);
  });

  // 2) Exact 320x320 box holding a 320x160 object-contain image: visible top sits 80 px inside innerBox (mat 12 + 80 = 92 px from stage top), maps to v=0.00, and 20x20 center marker renders at 50x50 CSS px (not 50x100).
  await press(screen, "{ArrowRight}", 2, 4);
  const exactStage = screen.getByTestId("picker-stage-1").element();
  const exactStageRect = exactStage.getBoundingClientRect();
  exactStage.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: exactStageRect.left + exactStageRect.width / 2,
      clientY: exactStageRect.top + 92,
    }),
  );
  await vi.waitFor(() => {
    expect([
      screen.getByTestId("picker-loupe-1").element().getAttribute("data-u"),
      Number(screen.getByTestId("picker-loupe-1").element().getAttribute("data-v")) <= 0.02,
    ]).toEqual(["0.50", true]);
  });
  exactStage.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: exactStageRect.left + exactStageRect.width / 2,
      clientY: exactStageRect.top + exactStageRect.height / 2,
    }),
  );
  const exactCanvas = screen.getByTestId("picker-loupe-1").element().querySelector("canvas");
  if (!(exactCanvas instanceof HTMLCanvasElement)) throw new Error("expected exact loupe canvas");
  await vi.waitFor(() => {
    const span = measureRedSpan(exactCanvas);
    expect([
      Math.abs(span.widthCss - 50) <= 2,
      Math.abs(span.heightCss - 50) <= 2,
      Math.abs(span.widthCss - span.heightCss) <= 1,
    ]).toEqual([true, true, true]);
  });

  // 3) 48x48 pixelated sprite with 4x loupe: 8x8 red center renders at 32x32 CSS px inside the docked 72x72 lens above the sprite.
  await press(screen, "{ArrowRight}", 3, 4);
  const spriteStage = screen.getByTestId("picker-stage-1").element();
  const spriteStageRect = spriteStage.getBoundingClientRect();
  spriteStage.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: spriteStageRect.left + spriteStageRect.width / 2,
      clientY: spriteStageRect.top + spriteStageRect.height / 2,
    }),
  );
  const spriteLoupe = screen.getByTestId("picker-loupe-1").element();
  const spriteCanvas = spriteLoupe.querySelector("canvas");
  if (!(spriteCanvas instanceof HTMLCanvasElement)) throw new Error("expected sprite loupe canvas");
  await vi.waitFor(() => {
    const span = measureRedSpan(spriteCanvas);
    expect([Math.abs(span.widthCss - 32) <= 1, Math.abs(span.heightCss - 32) <= 1]).toEqual([
      true,
      true,
    ]);
  });
  const loupeRect = spriteLoupe.getBoundingClientRect();
  const stage1Rect = spriteStage.getBoundingClientRect();
  const regionRect = screen.getByTestId("picker-stage-region").element().getBoundingClientRect();
  expect([
    loupeRect.width,
    loupeRect.height,
    loupeRect.bottom <= stage1Rect.top,
    loupeRect.top >= regionRect.top,
  ]).toEqual([72, 72, true, true]);

  // 4) Four 16x16 sprites keep all four docked lenses non-overlapping horizontally, omit the zoom badge below 56 px, and keep 1:1 canvas CSS-to-size dimensions without border shrink.
  await press(screen, "{ArrowRight}", 4, 4);
  const microLoupe1 = screen.getByTestId("picker-loupe-1").element();
  const microCanvas1 = microLoupe1.querySelector("canvas");
  if (!(microCanvas1 instanceof HTMLCanvasElement)) throw new Error("expected micro loupe canvas");
  const microRects = [1, 2, 3, 4].map((n) =>
    screen.getByTestId(`picker-loupe-${n}`).element().getBoundingClientRect(),
  );
  expect([
    (microRects[0]?.right ?? 0) < (microRects[1]?.left ?? 0),
    (microRects[1]?.right ?? 0) < (microRects[2]?.left ?? 0),
    (microRects[2]?.right ?? 0) < (microRects[3]?.left ?? 0),
    Math.round(microCanvas1.getBoundingClientRect().width) === Number(microCanvas1.dataset.size),
    microLoupe1.textContent,
  ]).toEqual([true, true, true, true, ""]);
});

it("blocks verdicts on failed media until Retry reloads the candidate, supports roving radiogroup arrows and Shift+Arrow loupe pan, and keeps darkroom chrome dark in light theme", async () => {
  let failSecond = true;
  const onAnswer = vi.fn(async () => null);
  function FlakyMedia({ option, label, fit, pixelated, longSide, onReady }: PickMediaProps) {
    if (option.attachmentId === "flaky2" && failSecond) {
      return (
        <PickMediaElement
          url={null}
          kind="image"
          label={label}
          fit={fit}
          pixelated={pixelated}
          longSide={longSide}
          onReady={onReady}
        />
      );
    }
    return (
      <PickMediaElement
        url={png(120)}
        kind="image"
        label={label}
        fit={fit}
        pixelated={pixelated}
        longSide={longSide}
        onReady={onReady}
      />
    );
  }

  await using screen = await renderPicker({
    onAnswer,
    Media: FlakyMedia,
    view: {
      ...view,
      questions: [
        { prompt: "Flaky pair", options: [image("ok1"), image("flaky2")] },
        { prompt: "Second pair", options: [image("ok3"), image("ok4")] },
      ],
    },
  });

  // Darkroom chrome wraps header, prompt band, and footer in low-luminance surfaces even in light mode.
  const topBg = getComputedStyle(screen.getByTestId("picker-top").element()).backgroundColor;
  const footerBg = getComputedStyle(screen.getByTestId("picker-footer").element()).backgroundColor;
  expect([topBg, footerBg]).toEqual(["rgb(28, 31, 38)", "rgb(28, 31, 38)"]);

  // Failed media shows retry banner, disables all radios including Can't tell, omits loupe on the failed card, and blocks keyboard picks.
  await expect.element(screen.getByTestId("picker-media-error")).toBeVisible();
  await expect.element(screen.getByRole("radio", { name: "Option 1" })).toBeDisabled();
  await expect.element(screen.getByRole("radio", { name: "Option 2" })).toBeDisabled();
  await expect.element(screen.getByRole("radio", { name: /Can't tell/ })).toBeDisabled();
  await userEvent.keyboard("z");
  await expect.element(screen.getByTestId("picker-loupe-1")).toBeInTheDocument();
  expect(screen.container.querySelector('[data-testid="picker-loupe-2"]')).toBeNull();
  await userEvent.keyboard("10");
  expect(onAnswer).not.toHaveBeenCalled();

  // Clicking Retry reloads the failed option and re-enables the radiogroup.
  failSecond = false;
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await expect.element(screen.getByTestId("picker-media-error")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("radio", { name: "Option 2" })).toBeEnabled();
  await expect.element(screen.getByTestId("picker-loupe-2")).toBeInTheDocument();

  // Shift+Arrow pans the loupe from the keyboard.
  await userEvent.keyboard("{Shift>}{ArrowRight}{ArrowDown}{/Shift}");
  expect([
    screen.getByTestId("picker-loupe-1").element().getAttribute("data-u"),
    screen.getByTestId("picker-loupe-1").element().getAttribute("data-v"),
  ]).toEqual(["0.55", "0.55"]);

  // Roving tabindex: exactly one radio has tabIndex=0, and ArrowRight inside the radiogroup cycles Option 1 -> Option 2 -> Can't tell -> Option 1 without changing questions.
  const opt1 = screen.getByTestId("picker-option-1").element();
  const opt2 = screen.getByTestId("picker-option-2").element();
  const tie = screen.getByTestId("picker-tie").element();
  expect([opt1.tabIndex, opt2.tabIndex, tie.tabIndex]).toEqual([0, -1, -1]);
  opt1.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect([
    document.activeElement === opt2,
    opt2.getAttribute("aria-checked"),
    opt2.tabIndex,
    opt1.tabIndex,
  ]).toEqual([true, "true", 0, -1]);
  await userEvent.keyboard("{ArrowRight}");
  expect([document.activeElement === tie, tie.getAttribute("aria-checked"), tie.tabIndex]).toEqual([
    true,
    "true",
    0,
  ]);
  await userEvent.keyboard("{ArrowRight}");
  expect([
    document.activeElement === opt1,
    opt1.getAttribute("aria-checked"),
    counter(screen).element().textContent,
  ]).toEqual([true, "true", "Question 1 of 2"]);

  // Focusing the picker container itself preserves ArrowRight batch navigation to Question 2, and a Loaded -> Failed transition mid-visit re-blocks verdicts.
  screen.getByTestId("picker").element().focus();
  await press(screen, "{ArrowRight}", 2, 2);
  await expect.element(screen.getByRole("radio", { name: "Option 2" })).toBeEnabled();
  screen.getByAltText("Option 2").element().dispatchEvent(new Event("error"));
  await expect.element(screen.getByTestId("picker-media-error")).toBeVisible();
  await expect.element(screen.getByRole("radio", { name: "Option 2" })).toBeDisabled();
  await expect.element(screen.getByRole("radio", { name: /Can't tell/ })).toBeDisabled();
});

it("keeps Blink detail crops simultaneous, preserves exact stage heights and mixed-aspect alignment when docked loupes open, and rescues focus across both resize directions", async () => {
  const makeEdgePng = (width: number, height: number): string => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (context !== null) {
      context.fillStyle = "#1020c0";
      context.fillRect(0, 0, width, height);
      context.fillStyle = "#00ff40";
      context.fillRect(0, 0, width, 2);
      context.fillStyle = "#ff4000";
      context.fillRect(0, height - 2, width, 2);
    }
    return canvas.toDataURL("image/png");
  };
  const edgeUrls: Record<string, string> = {
    blink1: makeEdgePng(640, 480),
    blink2: makeEdgePng(640, 480),
    zero1: makeEdgePng(224, 80),
    zero2: makeEdgePng(224, 80),
    mixCompact: makeEdgePng(200, 80),
    mixTall: makeEdgePng(200, 120),
    resize1: makeEdgePng(420, 320),
    resize2: makeEdgePng(420, 320),
  };
  function EdgeMedia({ option, label, fit, pixelated, longSide, onReady }: PickMediaProps) {
    return (
      <PickMediaElement
        url={edgeUrls[option.attachmentId] ?? png(64)}
        kind="image"
        label={label}
        fit={fit}
        pixelated={pixelated}
        longSide={longSide}
        onReady={onReady}
      />
    );
  }

  await page.viewport(1100, 780);
  await using screen = await renderPicker({
    Media: EdgeMedia,
    view: {
      ...view,
      questions: [
        {
          prompt: "Forced Blink simultaneous loupe strip",
          display: { width: 640, height: 480 },
          options: [image("blink1"), image("blink2")],
        },
        {
          prompt: "Zero-mat docked loupe unclipped",
          display: { width: 224, height: 80 },
          options: [image("zero1"), image("zero2")],
        },
        {
          prompt: "Mixed compact + non-compact symmetric dock",
          options: [image("mixCompact"), image("mixTall")],
        },
        {
          prompt: "Resize focus handoff 420x320",
          display: { width: 420, height: 320 },
          options: [image("resize1"), image("resize2")],
        },
      ],
    },
  });

  // 1) Forced Blink at 1100x780 places picker-blink-loupes in a vertical side rail beside picker-flip so BOTH detail crops are visible simultaneously AND the entire 640x480 stage + flip bar stay inside picker-stage-region with zero vertical overflow; narrowing to 700x780 switches picker-blink-loupes to sticky top mode.
  const blinkHeightBefore = Math.round(
    screen.getByTestId("picker-stage-1").element().getBoundingClientRect().height,
  );
  await userEvent.keyboard("z");
  await expect.element(screen.getByTestId("picker-blink-loupes")).toBeVisible();
  const blinkL1 = screen.getByTestId("picker-loupe-1").element().getBoundingClientRect();
  const blinkL2 = screen.getByTestId("picker-loupe-2").element().getBoundingClientRect();
  const blinkStage = screen.getByTestId("picker-stage-1").element().getBoundingClientRect();
  const blinkFlip = screen.getByTestId("picker-flip").element().getBoundingClientRect();
  const blinkFlipBar = screen.getByTestId("picker-flip-bar").element().getBoundingClientRect();
  const blinkRegion = screen.getByTestId("picker-stage-region").element().getBoundingClientRect();
  expect([
    blinkL1.width > 0 && blinkL2.width > 0,
    blinkL1.bottom < blinkL2.top,
    blinkFlip.right <= blinkL1.left,
    blinkFlipBar.bottom <= blinkRegion.bottom,
    Math.round(blinkStage.height),
  ]).toEqual([true, true, true, true, blinkHeightBefore]);
  await page.viewport(700, 780);
  await vi.waitFor(() =>
    expect(getComputedStyle(screen.getByTestId("picker-blink-loupes").element()).position).toBe(
      "sticky",
    ),
  );
  await page.viewport(1100, 780);

  // 2) Narrow stage region (476 px contentRect at 540 px viewport with px-6 + scrollbar-gutter-both -> zero mat for two 224x80 exact candidates): docked loupe keeps stage height at exact 80 px with zero top/bottom clipping and exact v=0/v=1 pointer mapping.
  await page.viewport(540, 780);
  await press(screen, "{ArrowRight}", 2, 4);
  const zeroStage = screen.getByTestId("picker-stage-1").element();
  const zeroImg = screen.getByAltText("Option 1").element();
  await vi.waitFor(() => {
    const sRect = zeroStage.getBoundingClientRect();
    const iRect = zeroImg.getBoundingClientRect();
    expect([
      Math.round(sRect.height),
      Math.round(iRect.height),
      Math.round(iRect.top - sRect.top),
      Math.round(sRect.bottom - iRect.bottom),
    ]).toEqual([80, 80, 0, 0]);
  });
  const zeroStageRect = zeroStage.getBoundingClientRect();
  zeroStage.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: zeroStageRect.left + zeroStageRect.width / 2,
      clientY: zeroStageRect.top,
    }),
  );
  await vi.waitFor(() =>
    expect(screen.getByTestId("picker-loupe-1").element().getAttribute("data-v")).toBe("0.00"),
  );
  zeroStage.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: zeroStageRect.left + zeroStageRect.width / 2,
      clientY: zeroStageRect.bottom,
    }),
  );
  await vi.waitFor(() =>
    expect(screen.getByTestId("picker-loupe-1").element().getAttribute("data-v")).toBe("1.00"),
  );

  // 3) Mixed 200x80 and 200x120 candidates at 1100x780 both dock symmetrically above their stages without floating over blank space.
  await page.viewport(1100, 780);
  await press(screen, "{ArrowRight}", 3, 4);
  const mixLoupe1 = screen.getByTestId("picker-loupe-1").element().getBoundingClientRect();
  const mixLoupe2 = screen.getByTestId("picker-loupe-2").element().getBoundingClientRect();
  const mixStage1 = screen.getByTestId("picker-stage-1").element().getBoundingClientRect();
  const mixStage2 = screen.getByTestId("picker-stage-2").element().getBoundingClientRect();
  expect([
    mixLoupe1.bottom <= mixStage1.top,
    mixLoupe2.bottom <= mixStage2.top,
    Math.abs(mixLoupe1.top - mixLoupe2.top) <= 1,
  ]).toEqual([true, true, true]);

  // 4) Resize focus handoff: focusing Side by side at 1100x780 and narrowing into forced Blink restores focus to picker so F works; focusing Flip tab and widening back restores focus to picker; focusing Option 2 at 1100x780 and narrowing into forced Blink carries Option 2 into Blink with focus preserved on Option 2.
  await userEvent.keyboard("z");
  await press(screen, "{ArrowRight}", 4, 4);
  const sideBySide = screen.getByTestId("picker-mode-sbs");
  await expect.element(sideBySide).toBeVisible();
  const sbsBtn = sideBySide.element();
  sbsBtn.focus();
  expect(document.activeElement).toBe(sbsBtn);
  await page.viewport(780, 780);
  await expect.element(screen.getByTestId("picker-flip")).toBeVisible();
  await expect.element(screen.getByTestId("picker")).toHaveFocus();
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 2 of 2");
  const flipTab2 = screen.getByTestId("picker-flip-tab-2").element();
  flipTab2.focus();
  expect(document.activeElement).toBe(flipTab2);
  await page.viewport(1100, 780);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="picker-flip"]')).toBeNull(),
  );
  await expect.element(screen.getByTestId("picker")).toHaveFocus();

  const option2Radio = screen.getByTestId("picker-option-2").element();
  option2Radio.focus();
  expect(document.activeElement).toBe(option2Radio);
  await page.viewport(780, 780);
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 2 of 2");
  await expect.element(screen.getByTestId("picker-option-2")).toHaveFocus();
  await page.viewport(1100, 780);
});

it("steps Blink radios through all candidates before tie while preserving the unseen-option guard, recovers Failed -> Loaded images on the same visit, and retains failed edits/clears on answered notes", async () => {
  const onAnswer = vi.fn(async () => null);
  await page.viewport(1100, 780);
  await using blinkScreen = await renderPicker({
    onAnswer,
    view: {
      ...view,
      questions: [
        {
          prompt: "Four-option Blink radio arrow order",
          display: { width: 640, height: 480 },
          options: [image("f1"), image("f2"), image("f3"), image("f4")],
        },
      ],
    },
  });
  // Reverse ArrowLeft from Option 1 before all options are seen wraps directly to Option 4 without stalling on Can't tell, then ArrowRight traverses Option 1 -> 2 -> 3 without recording a premature verdict.
  const opt1 = blinkScreen.getByTestId("picker-option-1").element();
  opt1.focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 4 of 4");
  await expect.element(blinkScreen.getByTestId("picker-option-4")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 1 of 4");
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 2 of 4");
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 3 of 4");
  expect(onAnswer).not.toHaveBeenCalled();

  // Now that all 4 options have been seen (1, 4, 2, 3), ArrowRight cycles Option 3 -> Option 4 -> Can't tell -> Option 1 -> Option 2.
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 4 of 4");
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(blinkScreen.getByTestId("picker-tie")).toHaveFocus();
  await expect
    .element(blinkScreen.getByTestId("picker-tie"))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 1 of 4");
  await expect.element(blinkScreen.getByTestId("picker-option-1")).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(blinkScreen.getByTestId("picker-flip-status"))
    .toHaveTextContent("Option 2 of 4");
  expect(onAnswer.mock.calls).toEqual([
    [{ questionIndex: 0, choice: 3 }],
    [{ questionIndex: 0, choice: "tie" }],
    [{ questionIndex: 0, choice: 0 }],
    [{ questionIndex: 0, choice: 1 }],
  ]);

  // Same-visit Failed -> Loaded image recovery (e.g. AsyncResult.waiting(Failure) -> Success on Retry).
  function DelayedRecoveryMedia({
    option,
    label,
    fit,
    pixelated,
    longSide,
    retryRevision,
    onReady,
  }: PickMediaProps) {
    const [url, setUrl] = useState<string | null>(() =>
      option.attachmentId === "flakyImg" ? null : png(96),
    );
    const kickRecovery = useStableCallback((node: HTMLSpanElement | null) => {
      if (node !== null && retryRevision !== undefined && url === null) {
        queueMicrotask(() => setUrl(png(96)));
      }
    });
    return (
      <>
        <span ref={kickRecovery} hidden />
        <PickMediaElement
          url={url}
          kind="image"
          label={label}
          fit={fit}
          pixelated={pixelated}
          longSide={longSide}
          onReady={onReady}
        />
      </>
    );
  }
  await using recoveryScreen = await renderPicker({
    Media: DelayedRecoveryMedia,
    view: {
      ...view,
      questions: [{ prompt: "Async Retry recovery", options: [image("okImg"), image("flakyImg")] }],
    },
  });
  await expect.element(recoveryScreen.getByTestId("picker-media-error")).toBeVisible();
  await userEvent.click(recoveryScreen.getByRole("button", { name: "Retry" }));
  await expect.element(recoveryScreen.getByTestId("picker-media-error")).not.toBeInTheDocument();
  await expect.element(recoveryScreen.getByRole("radio", { name: "Option 2" })).toBeEnabled();

  // Answered-question failed rationale edit AND intentional clear both persist across reopening until acknowledged.
  const { onAnswer: flakySave, release } = heldSaves();
  const noteQueue = makePickSaveQueue();
  const preAnswered = answered(
    { choice: 0, note: "stale server note" },
    { choice: 1 },
    { choice: 0 },
  );
  {
    await using first = await renderPicker({
      onAnswer: flakySave,
      saveQueue: noteQueue,
      view: preAnswered,
    });
    // Question 1 starts on first unanswered? All 3 are answered -> starts on Question 1: clear "stale server note" to "".
    const q1Note = first.getByRole("textbox", { name: "Note on question 1" });
    await userEvent.clear(q1Note);
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(flakySave).toHaveBeenCalledTimes(1));
    release(0, "Save failed");
    await press(first, "{ArrowRight}", 2, 3);
    await userEvent.keyboard("n");
    await userEvent.keyboard("unsaved rationale edit");
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(flakySave).toHaveBeenCalledTimes(2));
    release(1, "Save failed");
  }
  {
    await using second = await renderPicker({
      onAnswer: async () => null,
      saveQueue: noteQueue,
      view: preAnswered,
    });
    // Question 1 keeps intentional empty clear "" instead of reverting to "stale server note", and Question 2 keeps "unsaved rationale edit".
    await expect
      .element(second.getByRole("textbox", { name: "Note on question 1" }))
      .toHaveValue("");
    await press(second, "{ArrowRight}", 2, 3);
    await expect
      .element(second.getByRole("textbox", { name: "Note on question 2" }))
      .toHaveValue("unsaved rationale edit");
  }

  // Trailing whitespace added while a note save is in flight is acknowledged when the save succeeds so a later server update is not overwritten.
  const { onAnswer: heldSpaceSave, release: releaseSpaceSave } = heldSaves();
  const spaceQueue = makePickSaveQueue();
  {
    await using _spaceMount = await renderPicker({
      onAnswer: heldSpaceSave,
      saveQueue: spaceQueue,
      view: answered({ choice: 0 }, { choice: 1 }, { choice: 0 }),
    });
    await userEvent.keyboard("n");
    await userEvent.keyboard("clean rationale");
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(heldSpaceSave).toHaveBeenCalledTimes(1));
    await userEvent.keyboard("n");
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{Escape}");
    releaseSpaceSave(0);
    await spaceQueue.settled();
  }
  expect(spaceQueue.getDraftNotes().size).toBe(0);
});

it("retains unanswered draft rationales across reopening a batch, increments retryRevision on Retry, syncs videos when Option 1 is an image without seek loops, and localizes inspector + Retry in Japanese", async () => {
  // 1) Draft rationale persistence across unmount/remount + honest status copy + Retry revision increment.
  const sharedQueue = makePickSaveQueue();
  const seenRevisions: Array<number | undefined> = [];
  let failLoad = true;
  function RevisionMedia({
    option,
    label,
    fit,
    pixelated,
    longSide,
    retryRevision,
    onReady,
  }: PickMediaProps) {
    if (option.attachmentId === "a2") seenRevisions.push(retryRevision);
    return (
      <PickMediaElement
        url={failLoad && option.attachmentId === "a2" ? null : png(96)}
        kind="image"
        label={label}
        fit={fit}
        pixelated={pixelated}
        longSide={longSide}
        onReady={onReady}
      />
    );
  }
  const onAnswer = vi.fn(async () => null);
  startI18n();
  await updateClientSettings({ language: "ja" });
  await whenLocaleReady();
  {
    await page.viewport(1100, 780);
    await using firstMount = await render(
      <div className="flex h-dvh flex-col">
        <I18nProvider>
          <PickerView
            {...pickerProps({
              saveQueue: sharedQueue,
              onAnswer,
              Media: RevisionMedia,
            })}
          />
        </I18nProvider>
      </div>,
      { locale: false },
    );
    await expect
      .element(firstMount.getByTestId("picker-media-error"))
      .toHaveTextContent(
        "すべての選択肢を読み込めませんでした。回答するには再試行してください。再試行",
      );
    failLoad = false;
    await userEvent.click(firstMount.getByRole("button", { name: "再試行" }));
    await expect.element(firstMount.getByTestId("picker-media-error")).not.toBeInTheDocument();
    expect([...new Set(seenRevisions)]).toEqual([undefined, 1]);

    await userEvent.hover(firstMount.getByTestId("picker-loupe-toggle"));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
        "詳細ルーペ (Z)",
      ),
    );

    // Type a draft note on unanswered Question 1, check honest save status, and unmount (leaving for inbox).
    await userEvent.keyboard("n");
    await userEvent.keyboard("draft kept across inbox");
    await userEvent.keyboard("{Escape}");
    await expect
      .element(status(firstMount))
      .toHaveTextContent("残り 3 件 · メモは選択時に保存されます");
  }
  await updateClientSettings({ language: "en" });
  await whenLocaleReady();
  {
    await using reopened = await render(
      <div className="flex h-dvh flex-col">
        <I18nProvider>
          <PickerView
            {...pickerProps({
              saveQueue: sharedQueue,
              onAnswer,
              Media: RevisionMedia,
            })}
          />
        </I18nProvider>
      </div>,
      { locale: false },
    );
    await stageReady(reopened);
    await expect
      .element(reopened.getByRole("textbox", { name: "Note on question 1" }))
      .toHaveValue("draft kept across inbox");
    await expect.element(status(reopened)).toHaveTextContent("3 left · note saves with your pick");
    await userEvent.keyboard("1");
    await vi.waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith({
        questionIndex: 0,
        choice: 0,
        note: "draft kept across inbox",
      }),
    );
  }

  // 2) Mixed [image, video, video] elects video leader cleanly, avoids follower seek-storms during playback, and isolates PlaybackRow updates from PickerView re-renders.
  const MixedVideoMedia = vi.fn(
    ({ option, label, fit, pixelated, longSide, onReady }: PickMediaProps) => {
      const url =
        option.mediaKind === "image" ? png(96) : option.attachmentId === "v1" ? clipA : clipB;
      return (
        <PickMediaElement
          url={url}
          kind={option.mediaKind}
          label={label}
          fit={fit}
          pixelated={pixelated}
          longSide={longSide}
          onReady={onReady}
        />
      );
    },
  );
  await using videoScreen = await renderPicker({
    Media: MixedVideoMedia,
    view: {
      ...view,
      questions: [
        {
          prompt: "Image + two videos sync check",
          options: [image("img0"), video("v1"), video("v2")],
        },
      ],
    },
  });
  await vi.waitFor(() => {
    const videos = [...videoScreen.container.querySelectorAll("video")];
    expect(videos.length === 2 && videos.every((item) => !item.paused)).toBe(true);
  });
  const videos = [...videoScreen.container.querySelectorAll("video")];
  const follower = videos[1];
  if (follower === undefined) throw new Error("expected follower video");
  // Chromium also fires "seeking" at each native loop of these one-second clips.
  // Count every correction the picker issues, even if the browser coalesces events.
  using followerSeeks = vi.spyOn(follower, "currentTime", "set");
  const baselineRenders = MixedVideoMedia.mock.calls.length;
  // The readout counts frames only after it learns their length, which takes longer under load.
  await vi.waitFor(
    () =>
      expect(videoScreen.getByTestId("picker-playback-status").element().textContent).toMatch(
        /^Playing · 1× · frame ([6-9]|1\d|2\d) of/,
      ),
    { timeout: 8_000 },
  );
  expect(followerSeeks.mock.calls.length).toBeLessThanOrEqual(1);
  expect(MixedVideoMedia).toHaveBeenCalledTimes(baselineRenders);
});

it("aligns paused clips across a frame boundary, keeps 4-option narrow Blink loupes in bounds across horizontal scroll, and submits restored rationales on Send picks", async () => {
  // 1) Pausing two 24 fps clips straddling the 83.3 ms frame boundary snaps both to the leader's presented frame.
  {
    await page.viewport(1100, 780);
    await using pauseScreen = await renderPicker({
      Media: RealMedia,
      view: {
        ...view,
        questions: [{ prompt: "Boundary pause check", options: [video("v1"), video("v2")] }],
      },
    });
    await expect.element(pauseScreen.getByRole("button", { name: "Next frame" })).toBeEnabled();
    // Frame length is learned from presented frames and runs long while the browser drops them.
    await vi.waitFor(
      () =>
        expect(pauseScreen.getByTestId("picker-playback-status").element().textContent).toContain(
          "of 24",
        ),
      { timeout: 8_000 },
    );
    const [leadVideo, followVideo] = clips(pauseScreen);
    if (leadVideo === undefined || followVideo === undefined) throw new Error("expected 2 videos");
    const frameIdx = (time: number) => Math.floor((time + 0.0011) * 24);
    // The picker aligns to the leader's presented frame, which can trail currentTime under load,
    // so track it the same way the picker does.
    let leadPresented = leadVideo.currentTime;
    const trackLead = (_now: number, frame: VideoFrameCallbackMetadata) => {
      leadPresented = frame.mediaTime;
      leadVideo.requestVideoFrameCallback(trackLead);
    };
    leadVideo.requestVideoFrameCallback(trackLead);
    // Straddle the 83.3 ms frame-2/frame-3 boundary across the two playing clips, wait for leader presentation at >= 86 ms, then pause.
    leadVideo.currentTime = 0.086;
    followVideo.currentTime = 0.068;
    await vi.waitFor(() =>
      expect(!leadVideo.seeking && !followVideo.seeking && frameIdx(leadPresented) >= 2).toBe(true),
    );
    // Both clips keep playing: seek the follower once to the frame before the leader's, and in the callback that sees it
    // land (before either clip plays on) confirm they're on different frames and press Space.
    const picker = pauseScreen.getByTestId("picker").element();
    const straddle = await new Promise<{ readonly lead: number; readonly follow: number }>(
      (resolve) => {
        followVideo.addEventListener(
          "seeked",
          () => {
            const frames = {
              lead: frameIdx(leadPresented),
              follow: frameIdx(followVideo.currentTime),
            };
            if (frames.lead !== frames.follow) {
              picker.dispatchEvent(
                new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }),
              );
            }
            resolve(frames);
          },
          { once: true },
        );
        followVideo.currentTime = Math.max(0, frameIdx(leadPresented) / 24 - 1 / 48);
      },
    );
    expect(straddle.follow).not.toBe(straddle.lead);
    await vi.waitFor(() =>
      expect([
        leadVideo.paused,
        followVideo.paused,
        !leadVideo.seeking,
        !followVideo.seeking,
      ]).toEqual([true, true, true, true]),
    );
    // Both land on the leader's presented frame, never the follower's earlier one. Under load the
    // leader can present one more frame before the pause lands, so that frame may be the next one.
    const pausedFrames = [frameIdx(leadVideo.currentTime), frameIdx(followVideo.currentTime)];
    expect(pausedFrames[1]).toBe(pausedFrames[0]);
    expect([straddle.lead, straddle.lead + 1]).toContain(pausedFrames[0]);
  }

  // 2) At 780×780 with 256 px sidebar open, a 4-option 640×480 Blink loupe rail keeps all 4 crops inside the stage viewport at both horizontal scroll limits.
  {
    await page.viewport(780, 780);
    await using narrowBlink = await render(
      <div className="flex h-dvh w-full">
        <div className="w-64 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col">
          <PickerView
            {...pickerProps({
              Media: RealMedia,
              view: {
                ...view,
                questions: [
                  {
                    prompt: "Wide 4-option Blink loupe horizontal scroll",
                    display: { width: 640, height: 480 },
                    options: [image("large"), image("large2"), image("large3"), image("large4")],
                  },
                ],
              },
            })}
          />
        </div>
      </div>,
    );
    await stageReady(narrowBlink);
    await userEvent.keyboard("z");
    const regionEl = narrowBlink.getByTestId("picker-stage-region").element();
    const barEl = narrowBlink.getByTestId("picker-blink-loupes").element();
    const allCropsInBounds = () => {
      const rBox = regionEl.getBoundingClientRect();
      const cards = [...barEl.children];
      return (
        cards.length === 4 &&
        cards.every((card) => {
          const cBox = card.getBoundingClientRect();
          return cBox.left >= rBox.left - 1 && cBox.right <= rBox.right + 1;
        })
      );
    };
    regionEl.scrollLeft = 0;
    expect(allCropsInBounds()).toBe(true);
    regionEl.scrollLeft = regionEl.scrollWidth;
    await vi.waitFor(() => expect(regionEl.scrollLeft > 100 && allCropsInBounds()).toBe(true));
  }

  // 3) Unblurred unmounted rationale edits/clears on answered questions are flushed on Send picks, and failed-save restored rationales succeed on retry Send picks.
  await page.viewport(1100, 780);
  const unblurredAnswers = vi.fn(async () => null);
  const unblurredComplete = vi.fn(async () => null);
  const unblurredQueue = makePickSaveQueue();
  const baseAnswered = answered(
    { choice: 0, note: "old server note" },
    { choice: 1 },
    { choice: 0 },
  );
  {
    await using first = await renderPicker({
      onAnswer: unblurredAnswers,
      onComplete: unblurredComplete,
      saveQueue: unblurredQueue,
      view: baseAnswered,
    });
    await userEvent.clear(first.getByRole("textbox", { name: "Note on question 1" }));
    await press(first, "{Escape}{ArrowRight}", 2, 3);
    // Clear Q1 sent on Escape; now edit Q2 WITHOUT blurring before unmount (simulating Back gesture).
    await userEvent.keyboard("n");
    await userEvent.keyboard("unblurred rationale");
  }
  unblurredAnswers.mockClear();
  {
    await using reopened = await renderPicker({
      onAnswer: unblurredAnswers,
      onComplete: unblurredComplete,
      saveQueue: unblurredQueue,
      view: baseAnswered,
    });
    await userEvent.click(reopened.getByRole("button", { name: /Send picks/ }));
    await vi.waitFor(() => expect(unblurredComplete).toHaveBeenCalledOnce());
    expect(unblurredAnswers.mock.calls).toEqual([
      [{ questionIndex: 1, note: "unblurred rationale" }],
    ]);
  }
});

it("renders GFM and plain-text picks via attachment fetch with word diff, raw source, synced scroll, scroller keyboard isolation, drag-copy guard, 2x2 grid, blink, and retry", async () => {
  await page.viewport(1100, 780);
  const onAnswer = vi.fn(async () => null);
  const longLines = Array.from(
    { length: 28 },
    (_, idx) => `- Shared item ${idx + 1}\n  - Nested detail ${idx + 1}`,
  ).join("\n");
  const textBatch: PicksBatchView = {
    ...view,
    questions: [
      {
        prompt: "Which release note draft reads clearer?",
        options: [
          textOption(
            "t1",
            `# C#\n\nBuilds finish **twice as fast** on local caches.\n\n\`\`\` ts\nconst mode = "shared";\n\`\`\`\n\n${longLines}`,
            "markdown",
          ),
          textOption(
            "t2",
            `# C#\n\nBuilds finish **three times faster** on remote caches.\n\n\`\`\` ts\nconst mode = "shared";\n\`\`\`\n\n${longLines}`,
            "markdown",
          ),
        ],
      },
      {
        prompt: "Which plain-text log summary is easiest to scan?",
        options: [
          textOption("p1", "status: ok\nlatency: 12ms", "plain"),
          textOption("p2", "status: ok\nlatency: 18ms", "plain"),
          textOption("p3", "status: warn\nlatency: 45ms", "plain"),
        ],
      },
      {
        prompt: "Missing text payload",
        options: [
          textOption(
            "m1",
            "Run `pnpm test` via [guide](https://example.com) ![diagram-alt](https://example.com/diagram.png)",
            "markdown",
          ),
          textOption("m2", undefined, "markdown"),
        ],
      },
    ],
  };

  await using screen = await renderPicker({
    Media: RealMedia,
    view: textBatch,
    onAnswer,
  });

  // 1) GFM Markdown renders literal "# C#", spaced info-string fences ("``` ts"), nested lists, and stats.
  await expect.element(screen.getByTestId("picker-size")).toHaveTextContent("Markdown · 2 options");
  expect(screen.container.querySelector('[data-testid="picker-loupe-toggle"]')).toBeNull();
  await expect.element(screen.getByRole("heading", { name: "C#" }).first()).toBeVisible();
  expect(
    screen.getByTestId("picker-text-stage-1").element().querySelectorAll("li ul li").length,
  ).toBe(28);
  expect(
    screen.getByTestId("picker-text-stage-1").element().querySelector("pre code")?.textContent,
  ).toContain('const mode = "shared";');
  await expect.element(screen.getByTestId("picker-text-stats-1")).toBeVisible();
  expect(screen.container.querySelectorAll('[data-testid="picker-diff-mark"]').length).toBe(0);

  // 2) Pressing D enables word-level diff highlights; pressing M switches to raw Markdown source.
  await userEvent.keyboard("d");
  await vi.waitFor(() => {
    const marks = [...screen.container.querySelectorAll('[data-testid="picker-diff-mark"]')].map(
      (el) => el.textContent,
    );
    expect(marks).toEqual(["twice", "as", "fast", "local", "three", "times", "faster", "remote"]);
  });
  await userEvent.keyboard("m");
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Markdown (raw) · 2 options");
  expect(screen.getByTestId("picker-text-stage-1").element().dataset.raw).toBe("true");
  await userEvent.keyboard("m");
  expect(screen.getByTestId("picker-text-stage-1").element().dataset.raw).toBe("false");

  // 3) Focusing the reading region keeps ArrowDown and Space local to scrolling without picking an option.
  const stage1 = screen.getByTestId("picker-text-stage-1").element();
  const stage2 = screen.getByTestId("picker-text-stage-2").element();
  stage1.focus();
  expect(document.activeElement).toBe(stage1);
  await userEvent.keyboard("{ArrowDown} ");
  expect(onAnswer).not.toHaveBeenCalled();

  // 4) Sync scroll locks proportional vertical scroll across cards until toggled off.
  expect(stage1.scrollHeight > stage1.clientHeight).toBe(true);
  stage1.scrollTop = 120;
  stage1.dispatchEvent(new Event("scroll", { bubbles: true }));
  await vi.waitFor(() => expect(stage2.scrollTop).toBeGreaterThan(80));
  await userEvent.click(screen.getByTestId("picker-sync-scroll-toggle"));
  stage1.scrollTop = 0;
  stage1.dispatchEvent(new Event("scroll", { bubbles: true }));
  expect(stage2.scrollTop).toBeGreaterThan(80);

  // 5) Non-empty text selection inside the reading stage suppresses accidental card-click picking, while plinth click picks.
  const headingNode = screen.getByRole("heading", { name: "C#" }).first().element();
  const selection = window.getSelection();
  selection?.removeAllRanges();
  const range = document.createRange();
  range.selectNodeContents(headingNode);
  selection?.addRange(range);
  expect((window.getSelection()?.toString().length ?? 0) > 0).toBe(true);
  headingNode.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
  );
  expect(onAnswer).not.toHaveBeenCalled();

  const plinth1 = screen
    .getByTestId("picker-option-1")
    .element()
    .querySelector("[data-picker-plinth]");
  if (!(plinth1 instanceof HTMLElement)) throw new Error("expected plinth");
  plinth1.click();
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledWith({ questionIndex: 0, choice: 0 }));
  selection?.removeAllRanges();

  // 6) Question 2: 3 plain-text options in a 2x2 grid without Raw toggle, plus Blink (B) + F cycling.
  await press(screen, "{ArrowRight}", 2, 3);
  await expect
    .element(screen.getByTestId("picker-size"))
    .toHaveTextContent("Plain text · 3 options");
  expect(screen.container.querySelector('[data-testid="picker-raw-toggle"]')).toBeNull();
  const opt1Box = rect(screen, "picker-option-1");
  const opt2Box = rect(screen, "picker-option-2");
  const opt3Box = rect(screen, "picker-option-3");
  expect([opt1Box.top === opt2Box.top, opt3Box.top > opt1Box.top]).toEqual([true, true]);

  await userEvent.keyboard("b");
  await expect.element(screen.getByTestId("picker-flip")).toBeVisible();
  await userEvent.keyboard("f");
  await expect.element(screen.getByTestId("picker-flip-status")).toHaveTextContent("Option 2 of 3");

  // 7) Question 3: failed HTTP fetch keeps loaded Markdown plate rendered (inline code intact, links/images inert) with diff gated until Retry recovers.
  await userEvent.keyboard("b");
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByTestId("picker-media-error")).toBeVisible();
  await expect.element(screen.getByTestId("picker-size")).toHaveTextContent("Markdown · 2 options");
  const q3Stage1 = screen.getByTestId("picker-text-stage-1").element();
  expect(q3Stage1.dataset.raw).toBe("false");
  expect(q3Stage1.querySelector("code")?.textContent).toBe("pnpm test");
  expect(q3Stage1.querySelector("a")).toBeNull();
  expect(q3Stage1.querySelector("img")).toBeNull();
  expect(q3Stage1).toHaveTextContent("Run pnpm test via guide diagram-alt");
  expect(screen.container.querySelectorAll('[data-testid="picker-diff-mark"]').length).toBe(0);

  textOption(
    "m2",
    "Run `pnpm check` via [guide](https://example.com) ![diagram-alt](https://example.com/diagram.png)",
    "markdown",
  );
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  const q3Stage2 = screen.getByTestId("picker-text-stage-2");
  await expect.element(q3Stage2).toHaveTextContent("Run pnpm check via guide diagram-alt");
  expect(q3Stage2.element().querySelector("code")?.textContent).toBe("pnpm check");
  expect(
    [...screen.container.querySelectorAll('[data-testid="picker-diff-mark"]')].map(
      (el) => el.textContent,
    ),
  ).toEqual(["test", "check"]);
});
