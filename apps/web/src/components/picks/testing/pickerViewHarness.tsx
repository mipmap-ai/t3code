import { makePickSaveQueue } from "@t3tools/client-runtime/picks";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { PicksBatchView } from "@t3tools/contracts/picks";
import { expect, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isMacPlatform } from "~/lib/utils";
import { render, type Screen } from "../../../../test/render";
import clipA from "../../../../test/fixtures/picks/clip-a.webm?url";
import clipB from "../../../../test/fixtures/picks/clip-b.webm?url";
import { PickMediaElement } from "../PickMedia";
import { PickerView, type PickMediaProps, type PickOptionView } from "../PickerView";

export { clipA, clipB };

export const environmentId = EnvironmentId.make("environment:picks");

export const image = (attachmentId: string): PickOptionView => ({
  attachmentId,
  mediaKind: "image",
  mimeType: "image/png",
});

export const video = (attachmentId: string): PickOptionView => ({
  attachmentId,
  mediaKind: "video",
  mimeType: "video/webm",
});

const TEXT_PAYLOADS = new Map<string, string | undefined>();

export const textOption = (
  attachmentId: string,
  text: string | undefined,
  format: "markdown" | "plain" = "markdown",
): PickOptionView => {
  TEXT_PAYLOADS.set(attachmentId, text);
  return {
    attachmentId,
    mediaKind: "text",
    mimeType: format === "markdown" ? "text/markdown" : "text/plain",
  };
};

export const view: PicksBatchView = {
  threadId: ThreadId.make("thread:picks"),
  batchId: TurnItemId.make("turn-item:pick-request:picks"),
  title: "Real person, round 3",
  threadTitle: "Art eval",
  allowTie: true,
  status: "pending",
  questions: [
    { prompt: "Which face?", options: [image("a1"), image("a2")] },
    { prompt: "Which walk?", options: [image("b1"), image("b2"), image("b3")] },
    {
      prompt: "Which sprite?",
      display: { width: 64, height: 48, pixelated: true },
      options: [image("c1"), image("c2")],
    },
  ],
};

/** Stands in for the page's media: ready at once, as a 64×48 picture or registered text. */
function StubMedia({ option, pixelated, onReady }: PickMediaProps) {
  const report = useStableCallback((node: HTMLElement | null) => {
    if (node === null) return;
    if (option.mediaKind === "text") {
      const text = TEXT_PAYLOADS.has(option.attachmentId)
        ? TEXT_PAYLOADS.get(option.attachmentId)
        : option.attachmentId;
      onReady(
        text === undefined
          ? { _tag: "Failed" }
          : { _tag: "Loaded", width: 0, height: 0, video: null, text },
      );
      return;
    }
    onReady({ _tag: "Loaded", width: 64, height: 48, video: null });
  });
  if (option.mediaKind === "text") {
    return <span ref={report} hidden />;
  }
  return (
    <div ref={report} data-testid={`media-${option.attachmentId}`} data-pixelated={pixelated}>
      {option.attachmentId}
    </div>
  );
}

/** A PNG of `width` × `height` px, drawn here so no file is needed. */
export function png(width: number, height: number = width): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (context !== null) {
    context.fillStyle = "#c0ffee";
    context.fillRect(0, 0, width, height);
  }
  return canvas.toDataURL("image/png");
}

const MEDIA_URLS: Record<string, string> = {
  small: png(96),
  small2: png(96),
  large: png(1024),
  large2: png(1024),
  large3: png(1024),
  large4: png(1024),
  half1: png(1024, 512),
  half2: png(1024, 512),
  wide: png(320, 160),
  tall: png(160, 320),
  v1: clipA,
  v2: clipB,
  w1: clipA,
  w2: clipB,
};

/** The real media element, with test files for the attachments. */
export function RealMedia({ option, label, fit, pixelated, longSide, onReady }: PickMediaProps) {
  const textPayload =
    option.mediaKind === "text"
      ? TEXT_PAYLOADS.has(option.attachmentId)
        ? TEXT_PAYLOADS.get(option.attachmentId)
        : option.attachmentId
      : undefined;
  const url =
    option.mediaKind === "text"
      ? textPayload === undefined
        ? `http://127.0.0.1:1/missing-pick-text/${encodeURIComponent(option.attachmentId)}`
        : `data:${option.mimeType};charset=utf-8,${encodeURIComponent(textPayload)}`
      : (MEDIA_URLS[option.attachmentId] ?? png(64));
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
}

export const pickerProps = (overrides: Partial<Parameters<typeof PickerView>[0]> = {}) => ({
  environmentId,
  view,
  saveQueue: makePickSaveQueue(),
  canAnswer: true,
  onAnswer: async () => null,
  onComplete: async () => null,
  Media: StubMedia,
  ...overrides,
});

/** The question on screen can take picks: its stages show once all its media is ready. */
export const stageReady = (screen: Screen) =>
  expect.element(screen.getByTestId("picker-stage-1")).toBeVisible();

/**
 * The picker as the page lays it out, a full-height column at the spec's window size, once its
 * first question can take picks (unless `ready` is false).
 */
export async function renderPicker(
  overrides: Partial<Parameters<typeof PickerView>[0]> = {},
  { ready = true }: { readonly ready?: boolean } = {},
): Promise<Screen> {
  await page.viewport(1100, 780);
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <div className="flex h-dvh flex-col">
        <PickerView {...pickerProps(overrides)} />
      </div>,
    ),
  );
  if (ready) await stageReady(screen);
  const owned = stack.move();
  return { ...screen, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

/** The view as the server would send it with these answers, by question. */
export const answered = (
  ...answers: ReadonlyArray<PicksBatchView["questions"][number]["answer"]>
): PicksBatchView => ({
  ...view,
  questions: view.questions.map((question, index) => {
    const answer = answers[index];
    return answer === undefined ? question : { ...question, answer };
  }),
});

/** An onAnswer whose saves finish only when the test says, in order. */
export function heldSaves() {
  const releases: Array<(failure: string | null) => void> = [];
  const onAnswer = vi.fn(() => new Promise<string | null>((resolve) => releases.push(resolve)));
  return {
    onAnswer,
    release: (index: number, failure: string | null = null) => releases[index]?.(failure),
  };
}

export const counter = (screen: Screen) => screen.getByTestId("picker-progress-question");
export const status = (screen: Screen) => screen.getByTestId("picker-status");
export const rect = (screen: Screen, testId: string) => {
  const box = screen.getByTestId(testId).element().getBoundingClientRect();
  return { left: box.left, top: box.top, width: box.width, height: box.height };
};
export const tab = (screen: Screen, number: number) =>
  screen.getByTestId(`picker-flip-tab-${number}`).element();
export const sendChord = () =>
  isMacPlatform(navigator.platform) ? "{Meta>}{Enter}{/Meta}" : "{Control>}{Enter}{/Control}";

/** Waits for question `number` of `total` to show and take picks. */
export async function shows(screen: Screen, number: number, total = view.questions.length) {
  await expect.element(counter(screen)).toHaveTextContent(`Question ${number} of ${total}`);
  await stageReady(screen);
}

/** Presses keys, then waits for question `number` to show and take picks. */
export async function press(screen: Screen, keys: string, number: number, total?: number) {
  await userEvent.keyboard(keys);
  await shows(screen, number, total);
}

/** Selects a radio choice and steps forward to `next` (1-based). */
export const pickAndMove = (screen: Screen, key: string, next: number) =>
  press(screen, `${key}{ArrowRight}`, next);

export const clips = (screen: Screen) => [...screen.container.querySelectorAll("video")];

export const twoHundred: PicksBatchView = {
  ...view,
  questions: Array.from({ length: 200 }, (_, index) => ({
    prompt: `Question ${index + 1}`,
    options: [image(`x${index}a`), image(`x${index}b`)],
  })),
};
