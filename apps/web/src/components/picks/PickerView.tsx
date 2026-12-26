import {
  alignPausedClipTimes,
  circularClipPhaseDiff,
  clipsShareFrameLoop,
  firstUnanswered,
  INITIAL_PICK_FRAME_CADENCE,
  inStepTime,
  movedQuestion,
  nextUnanswered,
  observeClipFrameCadence,
  PICK_CARD_CHROME,
  PICK_CARD_GAP,
  PICK_DARKROOM_COLOR,
  PICK_PLINTH_COLOR,
  PICK_STAGE_COLOR,
  pickDrawnMediaRect,
  type PickerAnswer,
  pickerAnswers,
  pickerKeyAction,
  type PickField,
  type PickFrameCadenceState,
  pickerProgress,
  pickFrameLengths,
  pickLeaderClipIndex,
  pickPlaybackPosition,
  type PickRegion,
  type PickSaveQueue,
  pickSharedSide,
  pickSizeChip,
  pickStageBox,
  type PickStageLayout,
  pickStageLayout,
  pickStripCells,
  pickTextStageLayout,
  pickTextStats,
  resetPickFrameCadenceRun,
  savedNote,
  steppedTimes,
} from "@t3tools/client-runtime/picks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PICK_NOTE_MAX_LENGTH,
  PICK_TIE,
  type PickViewChoice,
  type PicksBatchView,
} from "@t3tools/contracts/picks";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
  Repeat2Icon,
  RotateCcwIcon,
} from "lucide-react";
import {
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn, isMacPlatform } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Separator } from "../ui/separator";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipCreateHandle, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { PickMediaReady } from "./PickMedia";
import { PicksHeader } from "./PicksHeader";
import { computeQuestionTextPresentation, PickTextBody } from "./PickTextStage";

export type PickOptionView = PicksBatchView["questions"][number]["options"][number];

export interface PickMediaProps {
  readonly environmentId: EnvironmentId;
  readonly option: PickOptionView;
  readonly label: string;
  readonly fit: "fit" | "exact";
  readonly pixelated: boolean;
  /** At default size, the longest side every option is drawn at; null for an exact box or till known. */
  readonly longSide: number | null;
  /** Incremented when Retry is pressed so failed asset URLs are freshly minted rather than served from cache. */
  readonly retryRevision?: number | undefined;
  /** Called once the media can show, or failed; picks wait until every option has. */
  readonly onReady: (ready: PickMediaReady) => void;
}

export interface PickerViewProps {
  readonly environmentId: EnvironmentId;
  readonly view: PicksBatchView;
  /** This batch's saves, shared with every other picker open on it. */
  readonly saveQueue: PickSaveQueue;
  /** Whether this connection may answer; the server checks again. */
  readonly canAnswer: boolean;
  /** Saves what the owner just did: a choice, a note, or both. Resolves to an error, or null. */
  readonly onAnswer: (input: {
    readonly questionIndex: number;
    readonly choice?: PickViewChoice;
    readonly note?: string;
  }) => Promise<string | null>;
  /** Finishes the batch. Resolves to an error message, or null once done. */
  readonly onComplete: () => Promise<string | null>;
  readonly Media: ComponentType<PickMediaProps>;
}

/** Notes this long show a counter. */
const NOTE_COUNTER_FROM = 1800;

interface Visit {
  readonly index: number;
  /** Bumped on every move, so each visit's media load and start afresh. */
  readonly visit: number;
}

interface FlipState {
  readonly visit: number;
  /** The place on show in flip mode. */
  readonly shown: number;
  readonly seen: ReadonlySet<number>;
  /** A pick was tried before every option was seen. */
  readonly blocked: boolean;
}

interface Playback {
  readonly visit: number;
  readonly paused: boolean;
  readonly half: boolean;
  readonly canStep: boolean;
  readonly position: ReturnType<typeof pickPlaybackPosition>;
}

interface PlaybackStore {
  readonly getSnapshot: () => Playback;
  readonly subscribe: (listener: () => void) => () => void;
  readonly set: (next: Playback) => void;
}

const samePlaybackPosition = (left: Playback["position"], right: Playback["position"]): boolean => {
  if (left === right) return true;
  if (left === null || right === null || left._tag !== right._tag) return false;
  if (left._tag === "Frame" && right._tag === "Frame") {
    return left.current === right.current && left.total === right.total;
  }
  if (left._tag === "Seconds" && right._tag === "Seconds") {
    return (
      left.mixedRates === right.mixedRates &&
      left.current.toFixed(2) === right.current.toFixed(2) &&
      left.total.toFixed(2) === right.total.toFixed(2)
    );
  }
  return false;
};

function createPlaybackStore(): PlaybackStore {
  let current: Playback = {
    visit: 0,
    paused: false,
    half: false,
    canStep: false,
    position: null,
  };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => {
      if (
        current.visit === next.visit &&
        current.paused === next.paused &&
        current.half === next.half &&
        current.canStep === next.canStep &&
        samePlaybackPosition(current.position, next.position)
      ) {
        return;
      }
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * One question at a time, its options in the order the server shuffled them and labelled only by
 * place. Keys: 1–4 and 0 select radios, arrows move, U jumps to the next blank, N focuses the note,
 * Shift+N opens the last answered question's note, B/F/Z inspect, and Send picks submits.
 */
export function PickerView({
  environmentId,
  view,
  saveQueue,
  canAnswer,
  onAnswer,
  onComplete,
  Media,
}: PickerViewProps) {
  const gt = useGT();
  const idPrefix = useId();
  const promptHeadingId = `${idPrefix}-prompt`;
  const tieRadioId = `${idPrefix}-tie`;
  const mac = isMacPlatform(navigator.platform);
  const [at, setAt] = useState<Visit>(() => {
    const index = firstUnanswered(view.questions.map((question) => question.answer)) ?? 0;
    return { index, visit: 0 };
  });
  const index = at.index;
  // This picker's choices over the batch as read, choice only; `notes` overlays the notes.
  const [saved, setSaved] = useState<ReadonlyMap<number, PickerAnswer>>(() => new Map());
  // Notes edited in this mount (plus unanswered drafts and unattempted unblurred edits retained across reopening).
  const [notes, setNotes] = useState<ReadonlyMap<number, string>>(() => {
    const seeded = new Map<number, string>();
    for (const [questionIndex, draft] of saveQueue.getDraftNotes()) {
      const existingAnswer = view.questions[questionIndex]?.answer;
      if (existingAnswer === undefined) {
        if (savedNote(draft.text) !== undefined) seeded.set(questionIndex, draft.text);
      } else if (!draft.attempted && savedNote(draft.text) !== existingAnswer.note) {
        seeded.set(questionIndex, draft.text);
      }
    }
    return seeded;
  });
  // Unacknowledged note edits/clears whose blur save failed in an earlier mount, kept visible and promoted on focus or retry.
  const [restoredDrafts] = useState<ReadonlyMap<number, string>>(() => {
    const seeded = new Map<number, string>();
    for (const [questionIndex, draft] of saveQueue.getDraftNotes()) {
      const existingAnswer = view.questions[questionIndex]?.answer;
      if (
        existingAnswer !== undefined &&
        draft.attempted &&
        savedNote(draft.text) !== existingAnswer.note
      ) {
        seeded.set(questionIndex, draft.text);
      }
    }
    return seeded;
  });
  const [error, setError] = useState<string | null>(null);
  const [completing, setCompleting] = useState(false);
  const [retryRevision, setRetryRevision] = useState(0);
  // Questions whose latest save here failed, for the progress strip.
  const [failedSaves, setFailedSaves] = useState<ReadonlySet<number>>(() => new Set());
  const [lastAnswered, setLastAnswered] = useState<number | null>(null);
  // Where Shift+N came from: leaving that note goes back there.
  const [noteReturn, setNoteReturn] = useState<number | null>(null);
  const [noteFocused, setNoteFocused] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [blinkOverride, setBlinkOverride] = useState(false);
  const [loupeOn, setLoupeOn] = useState(false);
  const [loupePoint, setLoupePoint] = useState<{ readonly u: number; readonly v: number }>({
    u: 0.5,
    v: 0.5,
  });
  const [diffOn, setDiffOn] = useState(false);
  const [rawOverride, setRawOverride] = useState(false);
  const [syncScroll, setSyncScroll] = useState(true);
  const scrollNodes = useRef(new Map<number, HTMLDivElement>());
  const syncingScroll = useRef(false);
  const [rovingRadio, setRovingRadio] = useState<{
    readonly visit: number;
    readonly choice: PickViewChoice;
  } | null>(null);
  const [promptClamped, setPromptClamped] = useState(false);
  const [guidanceClamped, setGuidanceClamped] = useState(false);
  const [flip, setFlip] = useState<FlipState>({
    visit: 0,
    shown: 0,
    seen: new Set(),
    blocked: false,
  });
  const [media, setMedia] = useState<{
    readonly visit: number;
    readonly byPlace: ReadonlyMap<number, PickMediaReady>;
    readonly gens: ReadonlyMap<number, number>;
  }>({ visit: 0, byPlace: new Map(), gens: new Map() });
  const [playbackStore] = useState(createPlaybackStore);
  const [region, setRegion] = useState<PickRegion | null>(null);
  // Each question's choice as the server last confirmed it here: what a failed save goes back to.
  const acknowledged = useRef(new Map<number, PickerAnswer>());
  // Each question's choice as last made here, read by handlers that may run before a re-render.
  const latest = useRef(new Map<number, PickerAnswer>());
  const draftRevisions = useRef(new Map<number, number>());
  // The note this picker last sent for each question; one whose save failed is unsent again.
  const sentNotes = useRef(
    new Map<number, { readonly token: symbol; readonly text: string; pending: boolean }>(),
  );
  const failedFields = useRef(new Map<number, Set<PickField>>());
  // Set while Done runs: no pick or note may land after the saves it waits for.
  const finishing = useRef(false);
  // This visit's media as it became ready, each clip's frame length by place, leader's last time,
  // post-seek settle timestamps, and the shared playhead when frame-stepping.
  const stage = useRef<{
    visit: number;
    ready: Map<number, PickMediaReady>;
    gens: Map<number, number>;
    frames: Map<number, number>;
    presentedTimes: Map<number, number>;
    cadence: Map<number, PickFrameCadenceState>;
    seekCooldownUntil: Map<number, number>;
    leaderTime: number;
    stepTime: number | null;
    paused: boolean;
    rate: number;
  }>({
    visit: 0,
    ready: new Map(),
    gens: new Map(),
    frames: new Map(),
    presentedTimes: new Map(),
    cadence: new Map(),
    seekCooldownUntil: new Map(),
    leaderTime: 0,
    stepTime: null,
    paused: false,
    rate: 1,
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);
  const stageRegionRef = useRef<HTMLDivElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const visitFocusHandoff = useRef<"none" | "handoff" | "preserve">("none");
  const pendingFlipOptionFocus = useRef<number | null>(null);
  const lastArrangementState = useRef<{ visit: number; flip: boolean }>({ visit: -1, flip: false });
  const rescueDetachedFocus = useRef<{
    flipBar: boolean;
    modeToggle: boolean;
    optionPlace: number | null;
  }>({
    flipBar: false,
    modeToggle: false,
    optionPlace: null,
  });
  const noteFlipControlFocus = () => {
    const active = document.activeElement;
    const bar = stageRegionRef.current?.querySelector('[data-testid="picker-flip-bar"]');
    const modeToggle = containerRef.current?.querySelector('[data-testid="picker-mode-toggle"]');
    const inFlipBar =
      bar !== null && bar !== undefined && active instanceof Node && bar.contains(active);
    const inModeToggle =
      modeToggle !== null &&
      modeToggle !== undefined &&
      active instanceof Node &&
      modeToggle.contains(active);
    const optionMatch =
      active instanceof HTMLElement
        ? /^picker-option-(\d+)$/.exec(active.dataset.testid ?? "")
        : null;
    const optionPlace = optionMatch === null ? null : Number(optionMatch[1]) - 1;
    if (active === null || active === document.body) {
      rescueDetachedFocus.current = {
        flipBar: rescueDetachedFocus.current.flipBar || inFlipBar,
        modeToggle: rescueDetachedFocus.current.modeToggle || inModeToggle,
        optionPlace: null,
      };
    } else {
      rescueDetachedFocus.current = {
        flipBar: inFlipBar,
        modeToggle: inModeToggle,
        optionPlace,
      };
    }
  };
  // A ref callback, not an effect: keys reach the picker from the moment it shows. One
  // identity, so a re-render (each keystroke in the note) does not take focus back.
  const focusOnMount = useStableCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    node?.focus();
  });
  // Runs on committed question visits so focus leaves unmounted question controls without firing on no-op boundary arrows.
  const onVisitCommit = useStableCallback((node: HTMLSpanElement | null) => {
    if (node === null) return;
    const handoff = visitFocusHandoff.current;
    visitFocusHandoff.current = "none";
    const container = containerRef.current;
    if (handoff === "none" || container === null || document.activeElement === noteRef.current) {
      return;
    }
    if (
      handoff === "preserve" &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement.dataset.testid?.startsWith("picker-cell-")
    ) {
      const currentCell = container.querySelector<HTMLElement>(
        `[data-testid="picker-cell-${Number(node.dataset.index) + 1}"]`,
      );
      if (currentCell !== null) {
        currentCell.focus({ preventScroll: true });
        return;
      }
    }
    if (
      handoff === "handoff" ||
      !(document.activeElement instanceof Node && container.contains(document.activeElement))
    ) {
      container.focus({ preventScroll: true });
    }
  });
  const onFlipCommit = useStableCallback((node: HTMLSpanElement | null) => {
    if (node === null) return;
    const place = pendingFlipOptionFocus.current;
    pendingFlipOptionFocus.current = null;
    if (place === null) return;
    const nextOption = stageRegionRef.current?.querySelector<HTMLElement>(
      `[data-testid="picker-option-${place + 1}"]`,
    );
    if (nextOption !== null && nextOption !== undefined) {
      nextOption.focus({ preventScroll: true });
    } else {
      containerRef.current?.focus({ preventScroll: true });
    }
  });
  const measurePrompt = useStableCallback((node: HTMLHeadingElement | null) => {
    if (node === null) return;
    const sync = () => {
      const clamped = node.scrollHeight > node.clientHeight + 1;
      setPromptClamped((current) => (current === clamped ? current : clamped));
    };
    sync();
    const stop = observeResize(node, sync);
    return () => {
      stop();
      setPromptClamped(false);
    };
  });
  const measureGuidance = useStableCallback((node: HTMLParagraphElement | null) => {
    if (node === null) return;
    const sync = () => {
      const clamped = node.scrollHeight > node.clientHeight + 1;
      setGuidanceClamped((current) => (current === clamped ? current : clamped));
    };
    sync();
    const stop = observeResize(node, sync);
    return () => {
      stop();
      setGuidanceClamped(false);
    };
  });
  const measureRegion = useStableCallback((node: HTMLDivElement | null) => {
    stageRegionRef.current = node;
    if (node === null) return;
    return observeResize(node, ([entry]) => {
      if (entry === undefined) return;
      const { width, height } = entry.contentRect;
      noteFlipControlFocus();
      setRegion((current) =>
        current?.width === width && current.height === height ? current : { width, height },
      );
    });
  });

  const registerScrollNode = useStableCallback((place: number, node: HTMLDivElement | null) => {
    if (node === null) scrollNodes.current.delete(place);
    else scrollNodes.current.set(place, node);
  });
  const handleStageScroll = useStableCallback((sourcePlace: number, source: HTMLDivElement) => {
    if (!syncScroll || syncingScroll.current) return;
    const maxSource = source.scrollHeight - source.clientHeight;
    const ratio = maxSource > 0 ? source.scrollTop / maxSource : 0;
    syncingScroll.current = true;
    for (const [place, peer] of scrollNodes.current.entries()) {
      if (place === sourcePlace || !peer.isConnected) continue;
      const maxPeer = peer.scrollHeight - peer.clientHeight;
      peer.scrollTop = maxPeer > 0 ? Math.round(ratio * maxPeer) : 0;
    }
    requestAnimationFrame(() => {
      syncingScroll.current = false;
    });
  });

  const answers = pickerAnswers(view, saved);
  const progress = pickerProgress(answers);
  const question = view.questions[index];
  const answer = answers[index];
  const open = view.status === "pending" && canAnswer;
  const note =
    notes.get(index) ?? restoredDrafts.get(index) ?? view.questions[index]?.answer?.note ?? "";
  const video = question?.options.some((option) => option.mediaKind === "video") ?? false;
  const isText = question?.options.some((option) => option.mediaKind === "text") ?? false;
  const hasMarkdownText =
    isText && (question?.options.some((option) => option.mimeType === "text/markdown") ?? false);
  const ready = media.visit === at.visit ? media.byPlace : new Map<number, PickMediaReady>();
  const allSettled =
    question !== undefined && question.options.every((_, place) => ready.has(place));
  const hasFailedMedia =
    question !== undefined &&
    question.options.some((_, place) => ready.get(place)?._tag === "Failed");
  const allLoaded = allSettled && !hasFailedMedia;
  const sizes = question === undefined || isText ? undefined : sizesOf(question, ready, allSettled);
  const baseLayout =
    question === undefined || region === null
      ? null
      : isText
        ? pickTextStageLayout({
            optionCount: question.options.length,
            display: question.display,
            region,
          })
        : pickStageLayout({
            optionCount: question.options.length,
            display: question.display,
            region,
            video,
            sizes,
          });
  const canToggleBlink =
    baseLayout !== null && baseLayout.arrangement !== "flip" && (question?.options.length ?? 0) > 1;
  const layout: PickStageLayout | null =
    baseLayout === null || question === undefined || region === null
      ? null
      : blinkOverride && canToggleBlink
        ? isText
          ? pickTextStageLayout({
              optionCount: question.options.length,
              display: question.display,
              region,
              forceFlip: true,
            })
          : pickStageLayout({
              optionCount: question.options.length,
              display: question.display,
              region,
              video,
              sizes,
              forceFlip: true,
            })
        : baseLayout;
  const flipping = layout?.arrangement === "flip";
  const flipState: FlipState =
    flip.visit === at.visit ? flip : { visit: at.visit, shown: 0, seen: new Set(), blocked: false };
  const seenPlaces = allLoaded ? new Set(flipState.seen).add(flipState.shown) : flipState.seen;
  const unseenPlace =
    question === undefined ? -1 : question.options.findIndex((_, place) => !seenPlaces.has(place));
  const onArrangementCommit = useStableCallback((node: HTMLSpanElement | null) => {
    if (node === null) return;
    const visitNumber = Number(node.dataset.visit ?? -1);
    const nowFlip = node.dataset.flip === "true";
    const prev = lastArrangementState.current;
    const enteredFlip = prev.visit === visitNumber && !prev.flip && nowFlip;
    lastArrangementState.current = { visit: visitNumber, flip: nowFlip };
    const rescue = rescueDetachedFocus.current;
    rescueDetachedFocus.current = { flipBar: false, modeToggle: false, optionPlace: null };
    if (
      enteredFlip &&
      rescue.optionPlace !== null &&
      question !== undefined &&
      rescue.optionPlace >= 0 &&
      rescue.optionPlace < question.options.length
    ) {
      const targetPlace = rescue.optionPlace;
      setRovingRadio({ visit: visitNumber, choice: targetPlace });
      if (flipState.shown !== targetPlace) {
        pendingFlipOptionFocus.current = targetPlace;
        const nextSeen = allLoaded ? new Set(seenPlaces).add(targetPlace) : seenPlaces;
        setFlip({
          visit: visitNumber,
          shown: targetPlace,
          seen: nextSeen,
          blocked: false,
        });
      } else {
        stageRegionRef.current
          ?.querySelector<HTMLElement>(`[data-testid="picker-option-${targetPlace + 1}"]`)
          ?.focus({ preventScroll: true });
      }
      return;
    }
    const lostFlipBar = rescue.flipBar && !nowFlip;
    const lostModeToggle = rescue.modeToggle && node.dataset.canBlink !== "true";
    if (!lostFlipBar && !lostModeToggle) return;
    const container = containerRef.current;
    if (container !== null && container.isConnected && document.activeElement !== noteRef.current) {
      container.focus({ preventScroll: true });
    }
  });
  const mediaGens = media.visit === at.visit ? media.gens : new Map<number, number>();
  const tieChoices: ReadonlyArray<PickViewChoice> = view.allowTie ? ["tie"] : [];
  const logicalRadioChoices: ReadonlyArray<PickViewChoice> =
    question === undefined ? [] : [...question.options.map((_, place) => place), ...tieChoices];
  const visibleRadioChoices: ReadonlyArray<PickViewChoice> =
    question === undefined ? [] : flipping ? [flipState.shown, ...tieChoices] : logicalRadioChoices;
  const activeRadioChoice: PickViewChoice | undefined =
    rovingRadio !== null &&
    rovingRadio.visit === at.visit &&
    visibleRadioChoices.includes(rovingRadio.choice)
      ? rovingRadio.choice
      : answer !== undefined && visibleRadioChoices.includes(answer.choice)
        ? answer.choice
        : visibleRadioChoices[0];

  /**
   * Shows the question `target` picks from the one on screen as of this update, so repeated
   * keys between renders each move once.
   */
  const show = (target: (current: number) => number) => {
    const active = document.activeElement;
    if (
      containerRef.current !== null &&
      active instanceof Node &&
      containerRef.current.contains(active)
    ) {
      const inQuestionBand =
        (topRef.current?.contains(active) ?? false) ||
        (stageRegionRef.current?.contains(active) ?? false);
      visitFocusHandoff.current = inQuestionBand ? "handoff" : "preserve";
    } else {
      visitFocusHandoff.current = "none";
    }
    setAt((current) => {
      const next = target(current.index);
      if (next === current.index) return current;
      return { index: next, visit: current.visit + 1 };
    });
  };
  const go = (next: number) => show(() => next);
  const moveBy = (delta: -1 | 1) =>
    show((current) => movedQuestion(current, delta, view.questions.length));

  // Queued with any other picker's saves on this batch, so the server keeps the last one
  // made. A save carries only what the owner just did; the server merges it.
  const send = (
    input: Parameters<PickerViewProps["onAnswer"]>[0],
    current: {
      readonly choice?: () => boolean;
      readonly note?: () => boolean;
    } = {},
  ) => {
    const fields: Array<PickField> = [];
    if (input.choice !== undefined) fields.push("choice");
    if (input.note !== undefined) fields.push("note");
    return saveQueue
      .enqueue({ questionIndex: input.questionIndex, fields }, () => onAnswer(input))
      .then((failure) => {
        const entry = failedFields.current.get(input.questionIndex) ?? new Set<PickField>();
        let changed = false;
        if (input.choice !== undefined && (current.choice?.() ?? true)) {
          if (failure === null) changed = entry.delete("choice") || changed;
          else if (!entry.has("choice")) {
            entry.add("choice");
            changed = true;
          }
        }
        if (input.note !== undefined && (current.note?.() ?? true)) {
          if (failure === null) changed = entry.delete("note") || changed;
          else if (!entry.has("note")) {
            entry.add("note");
            changed = true;
          }
        }
        if (entry.size > 0) failedFields.current.set(input.questionIndex, entry);
        else failedFields.current.delete(input.questionIndex);
        if (changed) {
          const hasFailure = entry.size > 0;
          setFailedSaves((prev) => {
            if (prev.has(input.questionIndex) === hasFailure) return prev;
            const next = new Set(prev);
            if (hasFailure) next.add(input.questionIndex);
            else next.delete(input.questionIndex);
            return next;
          });
        }
        return failure;
      });
  };

  /** A note edited here, as it would be sent: trimmed, and blank to remove it. */
  const editedNote = (questionIndex: number) => {
    const text = notes.get(questionIndex);
    return text === undefined ? undefined : (savedNote(text) ?? "");
  };

  const sendNote = (questionIndex: number, text: string) => {
    const attempt = { token: Symbol(), text, pending: true };
    const revAtSend =
      draftRevisions.current.get(questionIndex) ??
      saveQueue.getDraftNotes().get(questionIndex)?.revision;
    if (revAtSend !== undefined) saveQueue.markDraftNoteAttempted(questionIndex, revAtSend);
    sentNotes.current.set(questionIndex, attempt);
    setError(null);
    void send(
      { questionIndex, note: text },
      { note: () => sentNotes.current.get(questionIndex)?.token === attempt.token },
    ).then((failure) => {
      if (failure === null) {
        attempt.pending = false;
        saveQueue.acknowledgeDraftNote(questionIndex, revAtSend ?? 0, text);
        return;
      }
      // The text stays in the box, unsent: the next blur or Done sends it again.
      if (sentNotes.current.get(questionIndex)?.token !== attempt.token) return;
      sentNotes.current.delete(questionIndex);
      setError(failure);
    });
  };

  /** Sends a question's note if it was edited here, isn't sent yet, and the question has a choice. */
  const flushNote = (questionIndex: number) => {
    const text = editedNote(questionIndex);
    const answered =
      latest.current.has(questionIndex) || view.questions[questionIndex]?.answer !== undefined;
    if (text === undefined || !answered) return;
    const priorSent = sentNotes.current.get(questionIndex);
    if (priorSent?.text === text) {
      if (!priorSent.pending) {
        const rev =
          draftRevisions.current.get(questionIndex) ??
          saveQueue.getDraftNotes().get(questionIndex)?.revision ??
          0;
        saveQueue.acknowledgeDraftNote(questionIndex, rev, text);
      }
      return;
    }
    sendNote(questionIndex, text);
  };

  // Done is queued behind every save made before it, here or in another picker on this
  // batch; it reports and refocuses on a failure. Resolves to whether the batch finished.
  const finishSaved = async () => {
    const outcome = await saveQueue.finish(onComplete);
    if (outcome._tag === "Unsaved") {
      const liveDrafts = saveQueue.getDraftNotes();
      const unsavedNoteIndices = outcome.unsaved
        .filter((item) => item.fields.has("note") && liveDrafts.has(item.questionIndex))
        .map((item) => item.questionIndex);
      if (unsavedNoteIndices.length > 0) {
        setNotes((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const qIdx of unsavedNoteIndices) {
            const live = liveDrafts.get(qIdx);
            if (!next.has(qIdx) && live !== undefined) {
              next.set(qIdx, live.text);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      const [first] = outcome.unsaved;
      setError(
        first === undefined || first.fields.has("choice")
          ? gt`An answer wasn't saved. Pick it again.`
          : gt`A note wasn't saved. Write it again.`,
      );
      if (first !== undefined) go(first.questionIndex);
      // Done is disabled while it runs, so focus fell to the page; keys must reach the picker.
      containerRef.current?.focus();
      return false;
    }
    if (outcome.result === null) saveQueue.clearDraftNotes();
    setError(outcome.result);
    if (outcome.result !== null) containerRef.current?.focus();
    return outcome.result === null;
  };

  const finish = () => {
    if (finishing.current || !open) return;
    // Every note edited here and not yet sent, on any question, goes before Done.
    for (const questionIndex of notes.keys()) flushNote(questionIndex);
    finishing.current = true;
    setCompleting(true);
    setError(null);
    // Reset unless it finished, even if a callback rejects (a promise, not try/finally: the
    // React Compiler doesn't compile that). A finished batch stays off until it shows closed.
    void finishSaved()
      .catch(() => false)
      .then((finished) => {
        if (finished) return;
        finishing.current = false;
        setCompleting(false);
      });
  };
  const choose = (choice: PickViewChoice, seenOverride?: ReadonlySet<number>): boolean => {
    if (!open || question === undefined || finishing.current || !allLoaded) return false;
    const effectiveSeen = seenOverride ?? seenPlaces;
    if (flipping && answer === undefined && effectiveSeen.size < question.options.length) {
      setRovingRadio({ visit: at.visit, choice: flipState.shown });
      setFlip({ ...flipState, seen: effectiveSeen, blocked: true });
      return false;
    }
    setRovingRadio({ visit: at.visit, choice });
    const questionIndex = index;
    const next: PickerAnswer = { choice };
    // Only a note changed here since it was last sent: one already sent may since have been
    // replaced in another window.
    const edited = editedNote(questionIndex);
    const priorSent = sentNotes.current.get(questionIndex);
    if (edited !== undefined && priorSent?.text === edited && !priorSent.pending) {
      const rev =
        draftRevisions.current.get(questionIndex) ??
        saveQueue.getDraftNotes().get(questionIndex)?.revision ??
        0;
      saveQueue.acknowledgeDraftNote(questionIndex, rev, edited);
    }
    const noteAttempt =
      edited === undefined || edited === priorSent?.text
        ? undefined
        : {
            token: Symbol(),
            text: edited,
            pending: true,
            revision:
              draftRevisions.current.get(questionIndex) ??
              saveQueue.getDraftNotes().get(questionIndex)?.revision,
          };
    if (noteAttempt !== undefined) {
      if (noteAttempt.revision !== undefined) {
        saveQueue.markDraftNoteAttempted(questionIndex, noteAttempt.revision);
      }
      sentNotes.current.set(questionIndex, noteAttempt);
    }
    latest.current.set(questionIndex, next);
    setSaved((current) => new Map(current).set(questionIndex, next));
    setError(null);
    void send(
      { questionIndex, choice, ...(noteAttempt === undefined ? {} : { note: noteAttempt.text }) },
      {
        choice: () => latest.current.get(questionIndex) === next,
        ...(noteAttempt === undefined
          ? {}
          : { note: () => sentNotes.current.get(questionIndex)?.token === noteAttempt.token }),
      },
    ).then((failure) => {
      if (failure === null) {
        acknowledged.current.set(questionIndex, next);
        if (noteAttempt !== undefined) {
          noteAttempt.pending = false;
          saveQueue.acknowledgeDraftNote(
            questionIndex,
            noteAttempt.revision ?? 0,
            noteAttempt.text,
          );
        }
        return;
      }
      const choiceStillCurrent = latest.current.get(questionIndex) === next;
      const noteStillCurrent =
        noteAttempt !== undefined &&
        sentNotes.current.get(questionIndex)?.token === noteAttempt.token;
      if (!choiceStillCurrent && !noteStillCurrent) return;
      if (noteStillCurrent) {
        sentNotes.current.delete(questionIndex);
      }
      if (choiceStillCurrent) {
        // Only if nothing newer was chosen for it: back to the last choice the server took.
        const confirmed = acknowledged.current.get(questionIndex);
        if (confirmed === undefined) latest.current.delete(questionIndex);
        else latest.current.set(questionIndex, confirmed);
        setSaved((current) => {
          if (current.get(questionIndex) !== next) return current;
          const restored = new Map(current);
          if (confirmed === undefined) restored.delete(questionIndex);
          else restored.set(questionIndex, confirmed);
          return restored;
        });
      }
      setError(failure);
    });
    setLastAnswered(questionIndex);
    return true;
  };

  const saveNote = () => {
    if (finishing.current || !open) return;
    flushNote(index);
  };

  const leaveNote = () => {
    const back = noteReturn;
    containerRef.current?.focus();
    if (back !== null) go(back);
  };

  const flipTo = (shown: number) => {
    if (question === undefined) return;
    const place = (shown + question.options.length) % question.options.length;
    const wasFocusedOption =
      document.activeElement instanceof HTMLElement &&
      document.activeElement.dataset.testid === `picker-option-${flipState.shown + 1}`;
    pendingFlipOptionFocus.current = wasFocusedOption ? place : null;
    if (wasFocusedOption) setRovingRadio({ visit: at.visit, choice: place });
    const seen = allLoaded
      ? new Set(flipState.seen).add(flipState.shown).add(place)
      : flipState.seen;
    setFlip({
      ...flipState,
      shown: place,
      seen,
      blocked: false,
    });
  };

  /** This visit's clips with their places, in place order. */
  const placedClips = () =>
    [...stage.current.ready.entries()]
      .toSorted(([left], [right]) => left - right)
      .flatMap(([place, readyItem]) =>
        readyItem._tag === "Loaded" && readyItem.video !== null
          ? [{ place, clip: readyItem.video }]
          : [],
      );
  const clips = () => placedClips().map(({ clip }) => clip);
  /** Each clip's frame length, in the order `clips` gives them. */
  const frameLengths = () =>
    pickFrameLengths(placedClips().map(({ place }) => stage.current.frames.get(place)));
  const leaderClip = () => {
    const placed = placedClips();
    const leaderIndex = pickLeaderClipIndex(
      placed.map(({ clip }) => clip),
      pickFrameLengths(placed.map(({ place }) => stage.current.frames.get(place))),
    );
    return leaderIndex === null ? undefined : placed[leaderIndex];
  };

  const readPlayback = (visit: number) => {
    if (stage.current.visit !== visit) return;
    const placed = placedClips();
    const playing = placed.map(({ clip }) => clip);
    playbackStore.set({
      visit,
      paused: playing.every((clip) => clip.paused),
      half: stage.current.rate === 0.5,
      canStep: placed.length > 0 && placed.every(({ place }) => stage.current.frames.has(place)),
      position: pickPlaybackPosition(playing, frameLengths()),
    });
  };

  const playAll = (playing: ReadonlyArray<HTMLVideoElement>) => {
    stage.current.paused = false;
    stage.current.stepTime = null;
    for (const clip of playing) {
      clip.playbackRate = stage.current.rate;
      void clip.play().catch(() => undefined);
    }
  };

  const seekClipTo = (place: number, clip: HTMLVideoElement, targetTime: number) => {
    if (Math.abs(clip.currentTime - targetTime) <= 0.0005) return;
    stage.current.presentedTimes.delete(place);
    const priorCadence = stage.current.cadence.get(place);
    if (priorCadence !== undefined) {
      stage.current.cadence.set(place, resetPickFrameCadenceRun(priorCadence));
    }
    clip.currentTime = targetTime;
  };

  /** Every clip from 0 together; a question opens at 1×, and Replay keeps the speed. */
  const startClips = (rate?: number) => {
    if (rate !== undefined) stage.current.rate = rate;
    const placed = placedClips();
    stage.current.presentedTimes.clear();
    for (const { place, clip } of placed) {
      clip.pause();
      clip.playbackRate = stage.current.rate;
      seekClipTo(place, clip, 0);
    }
    stage.current.leaderTime = 0;
    stage.current.stepTime = null;
    stage.current.seekCooldownUntil.clear();
    playAll(placed.map(({ clip }) => clip));
  };

  const alignPausedClips = (visit: number) => {
    if (stage.current.visit !== visit || !stage.current.paused) return;
    const placed = placedClips();
    const leader = leaderClip();
    const leaderFrame = leader === undefined ? undefined : stage.current.frames.get(leader.place);
    if (leader === undefined || leaderFrame === undefined) return;
    const anchorTime = stage.current.presentedTimes.get(leader.place) ?? leader.clip.currentTime;
    const aligned = alignPausedClipTimes(
      leader.clip,
      leaderFrame,
      anchorTime,
      placed.map(({ place, clip }) => ({
        clip,
        frame: stage.current.frames.get(place),
        presentedTime: stage.current.presentedTimes.get(place) ?? clip.currentTime,
      })),
    );
    const allCompatible = placed.every(({ place, clip }) => {
      const frame = stage.current.frames.get(place);
      return frame !== undefined && clipsShareFrameLoop(leader.clip, leaderFrame, clip, frame);
    });
    stage.current.stepTime = allCompatible ? aligned.playhead : null;
    placed.forEach(({ place, clip }, clipIdx) => {
      const target = aligned.times[clipIdx];
      if (target !== undefined && target !== null) {
        seekClipTo(place, clip, target);
      }
    });
  };

  /** Learns each clip's frame length over continuous runs and keeps equal-frame-count followers smoothly locked to the elected video leader. */
  const watchFrames = (visit: number, place: number, clip: HTMLVideoElement) => {
    const onFrame = (_now: number, frame: VideoFrameCallbackMetadata) => {
      const registered = stage.current.ready.get(place);
      if (
        stage.current.visit !== visit ||
        !clip.isConnected ||
        registered?._tag !== "Loaded" ||
        registered.video !== clip
      ) {
        return;
      }
      stage.current.presentedTimes.set(place, frame.mediaTime);
      const effectiveRate = clip.playbackRate > 0 ? clip.playbackRate : 1;
      const priorCadence = stage.current.cadence.get(place) ?? INITIAL_PICK_FRAME_CADENCE;
      const nextCadence = observeClipFrameCadence(priorCadence, {
        mediaTime: frame.mediaTime,
        presentedFrames: frame.presentedFrames,
        duration: clip.duration,
        rateMatches: Math.abs(effectiveRate - stage.current.rate) <= 0.01,
      });
      stage.current.cadence.set(place, nextCadence);
      if (nextCadence.frameDuration !== undefined) {
        const hadFrame = stage.current.frames.has(place);
        stage.current.frames.set(place, nextCadence.frameDuration);
        if (!hadFrame) {
          if (stage.current.paused) alignPausedClips(visit);
          readPlayback(visit);
        }
      }
      const leader = leaderClip();
      if (leader?.place === place && !clip.paused) {
        const baseRate = stage.current.rate;
        if (clip.playbackRate !== baseRate) clip.playbackRate = baseRate;
        const leaderFrame = stage.current.frames.get(place);
        if (leaderFrame !== undefined) {
          const softDeadband = leaderFrame * 0.35;
          const hardSeekThreshold = Math.max(leaderFrame * 2.5, 0.085);
          const now = performance.now();
          for (const { place: otherPlace, clip: other } of placedClips()) {
            if (otherPlace === place) continue;
            const followerFrame = stage.current.frames.get(otherPlace);
            if (
              followerFrame === undefined ||
              !clipsShareFrameLoop(clip, leaderFrame, other, followerFrame)
            ) {
              if (other.playbackRate !== baseRate) other.playbackRate = baseRate;
              continue;
            }
            if (other.paused || other.seeking) continue;
            const diff = circularClipPhaseDiff(clip.currentTime, other.currentTime, clip.duration);
            const absDiff = Math.abs(diff);
            if (absDiff <= softDeadband) {
              if (other.playbackRate !== baseRate) other.playbackRate = baseRate;
            } else if (absDiff <= hardSeekThreshold) {
              const nudged = diff > 0 ? baseRate * 0.96 : baseRate * 1.04;
              if (Math.abs(other.playbackRate - nudged) > 0.001) other.playbackRate = nudged;
            } else if (now >= (stage.current.seekCooldownUntil.get(otherPlace) ?? 0)) {
              stage.current.seekCooldownUntil.set(otherPlace, now + 300);
              if (other.playbackRate !== baseRate) other.playbackRate = baseRate;
              seekClipTo(otherPlace, other, clip.currentTime);
            }
          }
        }
        readPlayback(visit);
      }
      clip.requestVideoFrameCallback(onFrame);
    };
    clip.requestVideoFrameCallback(onFrame);
  };

  const attachVideoListeners = (visit: number, place: number, clip: HTMLVideoElement) => {
    watchFrames(visit, place, clip);
    const isCurrentClip = () => {
      if (stage.current.visit !== visit || !clip.isConnected) return false;
      const registered = stage.current.ready.get(place);
      return registered?._tag === "Loaded" && registered.video === clip;
    };
    const refresh = () => {
      if (isCurrentClip()) readPlayback(visit);
    };
    for (const type of ["play", "pause", "ratechange"]) {
      clip.addEventListener(type, refresh);
    }
    clip.addEventListener("seeking", () => {
      if (!isCurrentClip()) return;
      stage.current.presentedTimes.delete(place);
      const priorCadence = stage.current.cadence.get(place);
      if (priorCadence !== undefined) {
        stage.current.cadence.set(place, resetPickFrameCadenceRun(priorCadence));
      }
    });
    clip.addEventListener("seeked", () => {
      if (!isCurrentClip()) return;
      const perFrame = stage.current.frames.get(place) ?? 1 / 24;
      stage.current.seekCooldownUntil.set(place, performance.now() + perFrame * 1500);
      readPlayback(visit);
    });
    clip.addEventListener("timeupdate", () => {
      if (!isCurrentClip()) return;
      const leader = leaderClip();
      if (leader?.place !== place) return;
      readPlayback(visit);
      // Forward playback loop wrap: equal-rate, equal-frame-count followers resync if outside the smooth rate-lock band.
      if (!clip.paused && !clip.seeking && clip.currentTime + 0.05 < stage.current.leaderTime) {
        const leaderFrame = stage.current.frames.get(place);
        const now = performance.now();
        for (const { place: otherPlace, clip: other } of placedClips()) {
          if (otherPlace === place || other.paused || other.seeking) continue;
          const time = inStepTime(clip, other, leaderFrame, stage.current.frames.get(otherPlace));
          if (time !== null && now >= (stage.current.seekCooldownUntil.get(otherPlace) ?? 0)) {
            stage.current.seekCooldownUntil.set(otherPlace, now + 300);
            if (other.playbackRate !== stage.current.rate) other.playbackRate = stage.current.rate;
            seekClipTo(otherPlace, other, time);
          }
        }
      }
      stage.current.leaderTime = clip.currentTime;
    });
  };

  const onMediaReady = (visit: number, place: number, result: PickMediaReady) => {
    if (stage.current.visit !== visit) {
      if (visit < stage.current.visit) return;
      stage.current = {
        visit,
        ready: new Map(),
        gens: new Map(),
        frames: new Map(),
        presentedTimes: new Map(),
        cadence: new Map(),
        seekCooldownUntil: new Map(),
        leaderTime: 0,
        stepTime: null,
        paused: false,
        rate: 1,
      };
    }
    const existing = stage.current.ready.get(place);
    if (existing !== undefined) {
      if (result._tag === "Failed" && existing._tag !== "Failed") {
        if (existing._tag === "Loaded" && existing.video !== null) existing.video.pause();
        for (const clip of clips()) clip.pause();
        stage.current.paused = true;
        stage.current.ready.set(place, result);
        stage.current.gens.set(place, (stage.current.gens.get(place) ?? 0) + 1);
        noteFlipControlFocus();
        setMedia({
          visit,
          byPlace: new Map(stage.current.ready),
          gens: new Map(stage.current.gens),
        });
        readPlayback(visit);
        return;
      }
      const recoveredFromFailure = existing._tag === "Failed" && result._tag === "Loaded";
      const replacedVideo =
        result._tag === "Loaded" &&
        result.video !== null &&
        (existing._tag !== "Loaded" || existing.video !== result.video);
      if (!recoveredFromFailure && !replacedVideo) return;
      const prior = existing._tag === "Loaded" ? existing.video : null;
      prior?.pause();
      stage.current.ready.set(place, result);
      stage.current.gens.set(place, (stage.current.gens.get(place) ?? 0) + 1);
      const snapshot = new Map(stage.current.ready);
      const gensSnapshot = new Map(stage.current.gens);
      noteFlipControlFocus();
      setMedia({
        visit,
        byPlace: snapshot,
        gens: gensSnapshot,
      });
      if (result.video !== null) {
        const clip = result.video;
        clip.playbackRate = stage.current.rate;
        if (prior !== null) seekClipTo(place, clip, prior.currentTime);
        attachVideoListeners(visit, place, clip);
        if (recoveredFromFailure) {
          if (
            question !== undefined &&
            snapshot.size === question.options.length &&
            [...snapshot.values()].every((item) => item._tag === "Loaded")
          ) {
            startClips();
          }
        } else if (stage.current.paused) {
          clip.pause();
        } else {
          void clip.play().catch(() => undefined);
        }
      } else if (
        recoveredFromFailure &&
        question !== undefined &&
        snapshot.size === question.options.length &&
        [...snapshot.values()].every((item) => item._tag === "Loaded")
      ) {
        startClips();
      }
      readPlayback(visit);
      return;
    }
    stage.current.ready.set(place, result);
    stage.current.gens.set(place, (stage.current.gens.get(place) ?? 0) + 1);
    const snapshot = new Map(stage.current.ready);
    const gensSnapshot = new Map(stage.current.gens);
    noteFlipControlFocus();
    setMedia({ visit, byPlace: snapshot, gens: gensSnapshot });
    if (result._tag === "Loaded" && result.video !== null) {
      attachVideoListeners(visit, place, result.video);
    }
    if (
      question !== undefined &&
      snapshot.size === question.options.length &&
      [...snapshot.values()].every((item) => item._tag === "Loaded")
    ) {
      startClips(1);
      readPlayback(visit);
    }
  };

  const retryMedia = () => {
    setRetryRevision((current) => current + 1);
    setAt((current) => ({ index: current.index, visit: current.visit + 1 }));
    refocus();
  };

  const playPause = () => {
    if (!allLoaded) return;
    const placed = placedClips();
    const playing = placed.map(({ clip }) => clip);
    if (playing.every((clip) => clip.paused)) playAll(playing);
    else {
      stage.current.paused = true;
      for (const { clip } of placed) {
        clip.pause();
        clip.playbackRate = stage.current.rate;
      }
      alignPausedClips(at.visit);
      readPlayback(at.visit);
    }
  };
  const halfSpeed = () => {
    if (!allLoaded) return;
    const playing = clips();
    const rate = stage.current.rate === 0.5 ? 1 : 0.5;
    stage.current.rate = rate;
    for (const clip of playing) clip.playbackRate = rate;
    readPlayback(at.visit);
  };
  const replay = () => {
    if (!allLoaded) return;
    startClips();
  };
  const stepFrame = (delta: -1 | 1) => {
    const placed = placedClips();
    const canStep =
      placed.length > 0 && placed.every(({ place }) => stage.current.frames.has(place));
    if (!allLoaded || !canStep) return;
    stage.current.paused = true;
    const playing = placed.map(({ clip }) => clip);
    for (const clip of playing) {
      clip.pause();
      clip.playbackRate = stage.current.rate;
    }
    const stepped = steppedTimes(
      playing,
      frameLengths(),
      delta,
      stage.current.stepTime ?? leaderClip()?.clip.currentTime,
    );
    stage.current.stepTime = stepped.playhead;
    placed.forEach(({ place, clip }, clipIndex) => {
      const time = stepped.times[clipIndex];
      if (time !== undefined) seekClipTo(place, clip, time);
    });
    readPlayback(at.visit);
  };

  const setBlinkMode = (nextBlink: boolean) => {
    if (!canToggleBlink || nextBlink === blinkOverride || question === undefined) return;
    noteFlipControlFocus();
    if (nextBlink) {
      const focusedOptionMatch =
        document.activeElement instanceof HTMLElement
          ? /^picker-option-(\d+)$/.exec(document.activeElement.dataset.testid ?? "")
          : null;
      const focusedPlace = focusedOptionMatch === null ? null : Number(focusedOptionMatch[1]) - 1;
      const shown =
        focusedPlace !== null && focusedPlace >= 0 && focusedPlace < question.options.length
          ? focusedPlace
          : flipState.shown;
      const seen = allLoaded ? new Set(question.options.map((_, place) => place)) : flipState.seen;
      setFlip({
        visit: at.visit,
        shown,
        seen,
        blocked: false,
      });
    }
    setBlinkOverride(nextBlink);
  };

  const toggleLoupe = () => {
    setLoupeOn((current) => !current);
  };

  const stepRadio = (delta: -1 | 1) => {
    if (!open || question === undefined || finishing.current || !allLoaded) return;
    if (logicalRadioChoices.length === 0) return;
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const currentChoice: PickViewChoice | undefined =
      activeEl?.dataset.testid === "picker-tie"
        ? PICK_TIE
        : activeEl?.dataset.testid?.startsWith("picker-option-")
          ? Number(activeEl.dataset.testid.slice("picker-option-".length)) - 1
          : activeRadioChoice;
    const currentIdx =
      currentChoice === undefined ? 0 : Math.max(0, logicalRadioChoices.indexOf(currentChoice));
    const nextChoice =
      logicalRadioChoices[
        (currentIdx + delta + logicalRadioChoices.length) % logicalRadioChoices.length
      ];
    if (nextChoice === undefined) return;
    if (flipping) {
      const allAlreadySeen = answer !== undefined || seenPlaces.size >= question.options.length;
      if (!allAlreadySeen) {
        const candidateChoices = question.options.map((_, place) => place);
        const currentCandidateIdx =
          typeof currentChoice === "number"
            ? Math.max(0, candidateChoices.indexOf(currentChoice))
            : delta > 0
              ? -1
              : 0;
        const nextPlace =
          candidateChoices[
            (currentCandidateIdx + delta + candidateChoices.length) % candidateChoices.length
          ];
        if (nextPlace !== undefined) {
          setRovingRadio({ visit: at.visit, choice: nextPlace });
          if (flipState.shown === nextPlace) {
            containerRef.current
              ?.querySelector<HTMLElement>(`[data-testid="picker-option-${nextPlace + 1}"]`)
              ?.focus({ preventScroll: true });
          } else {
            pendingFlipOptionFocus.current = nextPlace;
            setFlip({
              visit: at.visit,
              shown: nextPlace,
              seen: allLoaded ? new Set(seenPlaces).add(nextPlace) : seenPlaces,
              blocked: false,
            });
          }
        }
        return;
      }
      if (typeof nextChoice === "number") {
        const nextSeen = new Set(seenPlaces).add(nextChoice);
        if (flipState.shown !== nextChoice) {
          pendingFlipOptionFocus.current = nextChoice;
          setFlip({
            visit: at.visit,
            shown: nextChoice,
            seen: nextSeen,
            blocked: false,
          });
        }
        if (!choose(nextChoice, nextSeen)) return;
        if (flipState.shown === nextChoice) {
          containerRef.current
            ?.querySelector<HTMLElement>(`[data-testid="picker-option-${nextChoice + 1}"]`)
            ?.focus({ preventScroll: true });
        }
        return;
      }
      if (!choose(PICK_TIE, seenPlaces)) return;
      containerRef.current
        ?.querySelector<HTMLElement>('[data-testid="picker-tie"]')
        ?.focus({ preventScroll: true });
      return;
    }
    if (!choose(nextChoice)) return;
    const selector =
      nextChoice === PICK_TIE
        ? '[data-testid="picker-tie"]'
        : `[data-testid="picker-option-${nextChoice + 1}"]`;
    containerRef.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const targetElement = event.target instanceof HTMLElement ? event.target : null;
    const textScrollerFocused =
      targetElement !== null && targetElement.closest("[data-picker-text-scroller]") !== null;
    if (
      textScrollerFocused &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      (event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " ")
    ) {
      return;
    }
    const radioFocused =
      !textScrollerFocused &&
      targetElement !== null &&
      targetElement.closest('[role="radio"]') !== null;
    const controlFocused =
      targetElement !== null &&
      targetElement !== containerRef.current &&
      targetElement !== noteRef.current &&
      targetElement.closest('button, a, [role="button"], [role="radio"]') !== null;
    const action = pickerKeyAction({
      key: event.key,
      optionCount: question?.options.length ?? 0,
      allowTie: view.allowTie,
      noteFocused: event.target === noteRef.current,
      radioFocused,
      controlFocused,
      composing: event.nativeEvent.isComposing || event.keyCode === 229,
      mod: mac ? event.metaKey : event.ctrlKey,
      modified: event.altKey || (mac ? event.ctrlKey : event.metaKey),
      shift: event.shiftKey,
      repeat: event.repeat,
      flip: flipping ?? false,
      canBlink: canToggleBlink,
      canLoupe: !isText && layout !== null,
      loupe: !isText && loupeOn && layout !== null,
      canDiff: isText && layout !== null,
      canToggleRaw: hasMarkdownText && layout !== null,
      video: video && allLoaded,
    });
    if (action === null) return;
    event.preventDefault();
    switch (action.type) {
      case "choose":
        choose(action.choice);
        return;
      case "move":
        moveBy(action.delta);
        return;
      case "step-radio":
        stepRadio(action.delta);
        return;
      case "pan-loupe":
        setLoupePoint((point) => ({
          u: Math.min(Math.max(point.u + action.du, 0), 1),
          v: Math.min(Math.max(point.v + action.dv, 0), 1),
        }));
        return;
      case "next-unanswered":
        goNextUnanswered();
        return;
      case "focus-note":
        noteRef.current?.focus();
        return;
      case "note-last-answered":
        if (lastAnswered !== null && lastAnswered !== index) {
          setNoteReturn(index);
          go(lastAnswered);
        }
        noteRef.current?.focus();
        return;
      case "leave-note":
        leaveNote();
        return;
      case "flip":
        flipTo(flipState.shown + action.delta);
        return;
      case "toggle-blink":
        setBlinkMode(!blinkOverride);
        return;
      case "toggle-loupe":
        toggleLoupe();
        return;
      case "toggle-diff":
        setDiffOn((current) => !current);
        return;
      case "toggle-raw":
        setRawOverride((current) => !current);
        return;
      case "send":
        sendPicks();
        return;
      case "play-pause":
        playPause();
        return;
      case "half-speed":
        halfSpeed();
        return;
      case "replay":
        replay();
        return;
      case "step":
        stepFrame(action.delta);
        return;
      case "toggle-shortcuts":
        setShortcutsOpen((current) => !current);
        return;
    }
  };

  const goNextUnanswered = () => {
    const target = nextUnanswered(answers, index);
    if (target !== null) go(target);
  };

  /** Sends when every question has an answer; until then, goes to the first blank. */
  const sendPicks = () => {
    if (!open) return;
    const blank = firstUnanswered(answers);
    if (blank === null) finish();
    else go(blank);
    containerRef.current?.focus();
  };

  /** After a button's action, keys keep reaching the picker: focus never stays on a button. */
  const refocus = () => containerRef.current?.focus();

  if (question === undefined) return null;
  const left = progress.total - progress.answered;
  const compactPane = region !== null && region.width < 620;
  const compactInspector = region !== null && region.width < 820;
  const inputOff = !open || completing;
  const sendKey = mac ? "⌘↵" : gt`Ctrl+↵`;
  const chip = layout === null ? null : pickSizeChip(layout, sizes);
  const chipLabel =
    isText && question.display === undefined
      ? layout === null
        ? null
        : hasMarkdownText
          ? rawOverride
            ? gt`Markdown (raw) · ${{ count: question.options.length }} options`
            : gt`Markdown · ${{ count: question.options.length }} options`
          : gt`Plain text · ${{ count: question.options.length }} options`
      : chip === null
        ? null
        : sizeChipText(gt, chip);
  const longSide = layout === null ? null : pickSharedSide(layout, sizes);
  const innerBox = layout === null ? null : pickStageBox(layout, sizes);
  // A blurred note shows its first line, with an ellipsis when it has more, over the textarea.
  const [firstLine = "", ...moreLines] = note.split("\n");
  const preview =
    noteFocused || note.length === 0 ? null : moreLines.length > 0 ? `${firstLine} …` : firstLine;
  const placeholder =
    lastAnswered !== null && lastAnswered !== index && noteReturn === null
      ? gt`Note on question ${{ current: index + 1 }} (N) · ⇧N for question ${{ last: lastAnswered + 1 }}`
      : gt`Note on question ${{ current: index + 1 }} (N)`;

  const loadedTexts = isText
    ? question.options.map((_, place) => {
        const item = ready.get(place);
        return item?._tag === "Loaded" ? item.text : undefined;
      })
    : null;
  const textPresentations =
    isText && loadedTexts !== null
      ? computeQuestionTextPresentation(
          question.options.map((option, place) => ({
            text: loadedTexts[place],
            mimeType: option.mimeType,
          })),
          rawOverride,
          diffOn && allLoaded,
        )
      : null;
  // A question's options are distinct files or text payloads, so each attachment names its option.
  const options = question.options.map((option, place) => {
    const loadedText = loadedTexts?.[place];
    const label = gt`Option ${{ number: place + 1 }}`;
    return {
      key: option.attachmentId,
      loaded: ready.get(place)?._tag === "Loaded",
      mediaGen: mediaGens.get(place) ?? 0,
      natural: sizes?.[place] ?? null,
      stats:
        option.mediaKind === "text" && loadedText !== undefined ? pickTextStats(loadedText) : null,
      node: (
        <>
          <Media
            key={`${at.visit}:${option.attachmentId}`}
            environmentId={environmentId}
            option={option}
            label={label}
            fit={layout?.kind ?? "fit"}
            pixelated={layout?.pixelated ?? false}
            longSide={longSide}
            retryRevision={retryRevision > 0 ? retryRevision : undefined}
            onReady={(result) => onMediaReady(at.visit, place, result)}
          />
          {option.mediaKind === "text" && loadedText !== undefined ? (
            <PickTextBody
              place={place}
              label={label}
              text={loadedText}
              rawMode={textPresentations?.[place]?.rawMode ?? true}
              tree={textPresentations?.[place]?.tree ?? null}
              sharedMask={textPresentations?.[place]?.sharedMask ?? null}
              onScrollElement={registerScrollNode}
              onStageScroll={handleStageScroll}
            />
          ) : null}
        </>
      ),
    };
  });
  const hasUnsentNoteDraft = answer === undefined && savedNote(note) !== undefined;

  return (
    <div
      ref={focusOnMount}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="picker"
      data-picker-darkroom=""
      className="dark flex min-h-0 flex-1 flex-col bg-background text-foreground outline-none"
    >
      <PicksHeader
        batch={{
          environmentId,
          threadId: view.threadId,
          title: view.title,
          threadTitle: view.threadTitle,
        }}
        inspector={
          layout === null
            ? undefined
            : {
                blink: flipping ?? false,
                canToggleBlink,
                onSetBlink: (nextBlink) => {
                  setBlinkMode(nextBlink);
                  refocus();
                },
                loupe: !isText && loupeOn,
                onToggleLoupe: () => {
                  toggleLoupe();
                  refocus();
                },
                text: isText
                  ? {
                      diff: diffOn,
                      onToggleDiff: () => {
                        setDiffOn((current) => !current);
                        refocus();
                      },
                      canToggleRaw: hasMarkdownText,
                      raw: rawOverride,
                      onToggleRaw: () => {
                        setRawOverride((current) => !current);
                        refocus();
                      },
                      canSyncScroll: !(flipping ?? false),
                      syncScroll,
                      onToggleSyncScroll: () => {
                        setSyncScroll((current) => !current);
                        refocus();
                      },
                    }
                  : undefined,
                compact: compactInspector,
              }
        }
        counter={
          <>
            {view.status === "answered" ? (
              <Badge variant="success" size="sm">
                {gt`Sent`}
              </Badge>
            ) : null}
            <span data-testid="picker-progress-question" className="font-medium text-foreground">
              {gt`Question ${{ current: index + 1 }} of ${{ total: progress.total }}`}
            </span>
          </>
        }
        shortcuts={{
          optionCount: question.options.length,
          canAnswer: open,
          sendKey,
          allowTie: view.allowTie,
          canBlink: canToggleBlink,
          canLoupe: !isText && layout !== null,
          canDiff: isText && layout !== null,
          canToggleRaw: hasMarkdownText && layout !== null,
          flip: flipping ?? false,
          video,
          open: shortcutsOpen,
          onOpenChange: (next) => {
            setShortcutsOpen(next);
            if (!next) refocus();
          },
        }}
      />

      <span key={at.visit} data-index={index} ref={onVisitCommit} hidden />
      <span key={`flip:${at.visit}:${flipState.shown}`} ref={onFlipCommit} hidden />
      <span
        key={`arrangement:${at.visit}:${flipping ?? false}:${canToggleBlink}:${region?.width ?? 0}x${region?.height ?? 0}`}
        data-visit={at.visit}
        data-flip={flipping ? "true" : "false"}
        data-can-blink={canToggleBlink ? "true" : "false"}
        ref={onArrangementCommit}
        hidden
      />
      <div
        ref={topRef}
        className="flex h-20 shrink-0 flex-col items-center justify-center gap-0.5 border-b border-border/60 bg-background px-6"
        data-testid="picker-top"
      >
        <div
          className="flex w-full max-w-4xl min-w-0 items-center justify-center"
          style={{ columnGap: "min(2%, 0.625rem)" }}
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <h2
                  id={promptHeadingId}
                  key={at.visit}
                  ref={measurePrompt}
                  tabIndex={promptClamped ? 0 : undefined}
                  data-testid="picker-prompt"
                  className="line-clamp-2 min-w-0 rounded-sm text-center text-base leading-5 font-semibold tracking-tight text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              {question.prompt}
            </TooltipTrigger>
            <TooltipPopup>{question.prompt}</TooltipPopup>
          </Tooltip>
          {chipLabel === null ? null : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="min-w-0 shrink truncate rounded-md border border-border/70 bg-muted/60 px-2 py-0.5 text-2xs text-muted-foreground tabular-nums outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    style={{ maxWidth: "39%" }}
                    data-testid="picker-size"
                  />
                }
              >
                {chipLabel}
              </TooltipTrigger>
              <TooltipPopup>{chipLabel}</TooltipPopup>
            </Tooltip>
          )}
        </div>
        {flipping && flipState.blocked && unseenPlace !== -1 ? (
          <Badge variant="warning-outline" size="sm" role="status">
            {gt`Press F to see option ${{ number: unseenPlace + 1 }} first`}
          </Badge>
        ) : question.guidance === undefined ? null : (
          <div className="flex w-full max-w-2xl min-w-0 justify-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <p
                    key={at.visit}
                    ref={measureGuidance}
                    tabIndex={guidanceClamped ? 0 : undefined}
                    data-testid="picker-guidance"
                    className="line-clamp-2 min-w-0 rounded-sm text-center text-sm leading-4.5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                {question.guidance}
              </TooltipTrigger>
              <TooltipPopup>{question.guidance}</TooltipPopup>
            </Tooltip>
          </div>
        )}
      </div>

      <div
        ref={measureRegion}
        data-testid="picker-stage-region"
        className={cn(
          "scrollbar-gutter-both relative flex min-h-0 flex-1 flex-col items-center-safe justify-center-safe px-6",
          layout?.oversized || layout?.arrangement === "flip" || hasFailedMedia || loupeOn
            ? "overflow-auto"
            : "overflow-hidden",
        )}
        style={{
          backgroundColor: PICK_DARKROOM_COLOR,
          boxShadow: "inset 0 1px 0 rgba(255,255,255,0.05), inset 0 -1px 0 rgba(0,0,0,0.35)",
        }}
      >
        <div
          aria-live="polite"
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center"
        >
          {!allSettled && layout !== null ? (
            <span className="inline-flex items-center gap-2 rounded-full border border-white/14 bg-card px-3.5 py-1.5 text-xs text-muted-foreground shadow-md">
              <Spinner aria-hidden className="size-3.5" />
              <span>{gt`Loading options…`}</span>
            </span>
          ) : null}
        </div>
        {hasFailedMedia && allSettled ? (
          <div
            role="alert"
            data-testid="picker-media-error"
            className="mb-3 inline-flex max-w-full items-center gap-2.5 rounded-lg border border-destructive/40 bg-card px-3 py-1.5 text-xs text-destructive-foreground shadow-md"
          >
            <span className="truncate">{gt`Couldn't load every option. Retry to answer.`}</span>
            <Button size="xs" variant="secondary" onClick={retryMedia}>
              {gt`Retry`}
            </Button>
          </div>
        ) : null}
        {layout === null || innerBox === null ? null : (
          <PickCards
            layout={layout}
            innerBox={innerBox}
            longSide={longSide}
            regionWidth={region?.width ?? null}
            isText={isText}
            options={options}
            chosen={answer?.choice}
            activeRadioChoice={activeRadioChoice}
            promptHeadingId={promptHeadingId}
            tieRadioId={view.allowTie ? tieRadioId : undefined}
            allSettled={allSettled}
            disabled={inputOff || !allLoaded}
            loupe={!isText && loupeOn ? loupePoint : null}
            onLoupeMove={setLoupePoint}
            onFocusRadio={(choice) => setRovingRadio({ visit: at.visit, choice })}
            onChoose={(place, fromPointer) => {
              choose(place);
              if (fromPointer) refocus();
            }}
            flip={{ shown: flipState.shown, seen: seenPlaces }}
            onFlip={(place) => {
              flipTo(place);
              refocus();
            }}
          />
        )}
        {video && layout !== null ? (
          <PlaybackRow
            visit={at.visit}
            store={playbackStore}
            ready={allLoaded}
            failed={hasFailedMedia && allSettled}
            compact={compactPane}
            onPlayPause={() => {
              playPause();
              refocus();
            }}
            onHalfSpeed={() => {
              halfSpeed();
              refocus();
            }}
            onReplay={() => {
              replay();
              refocus();
            }}
            onStep={(delta) => {
              stepFrame(delta);
              refocus();
            }}
          />
        ) : null}
      </div>

      <footer
        className="flex shrink-0 flex-col border-t border-border/60 bg-background px-6 pt-1"
        data-testid="picker-footer"
      >
        <ProgressStrip
          answers={answers}
          failed={failedSaves}
          current={index}
          width={region?.width ?? null}
          onGo={(target) => {
            go(target);
            refocus();
          }}
        />
        <div className="flex h-13 shrink-0 min-w-0 items-center gap-2" data-testid="picker-bar">
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="outline"
              size="icon"
              aria-label={gt`Previous question`}
              disabled={index === 0}
              onClick={() => {
                moveBy(-1);
                refocus();
              }}
            >
              <ChevronLeftIcon />
            </Button>
            <Button
              variant="outline"
              size="icon"
              aria-label={gt`Next question`}
              disabled={index === view.questions.length - 1}
              onClick={() => {
                moveBy(1);
                refocus();
              }}
            >
              <ChevronRightIcon />
            </Button>
          </div>
          {view.allowTie ? (
            <>
              <Separator orientation="vertical" className="mx-0.5 h-5" />
              <button
                id={tieRadioId}
                type="button"
                role="radio"
                aria-checked={answer?.choice === PICK_TIE}
                tabIndex={activeRadioChoice === PICK_TIE ? 0 : -1}
                data-testid="picker-tie"
                disabled={inputOff || !allLoaded}
                onFocus={() => setRovingRadio({ visit: at.visit, choice: PICK_TIE })}
                onClick={(event) => {
                  choose(PICK_TIE);
                  if (event.detail > 0) refocus();
                }}
                className={cn(
                  "group inline-flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-lg border px-3 text-base font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 sm:h-8 sm:px-2.5 sm:text-sm",
                  answer?.choice === PICK_TIE
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-input bg-popover text-foreground hover:bg-accent/50 dark:bg-input/32 dark:hover:bg-input/64",
                )}
              >
                <RadioDot checked={answer?.choice === PICK_TIE} tone="surface" />
                <span>{gt`Can't tell`}</span>
                {compactPane ? null : <Kbd>0</Kbd>}
              </button>
            </>
          ) : null}
          <div className="relative h-8 min-w-0 max-w-104 flex-[1_1_12rem]">
            <div
              className={cn(
                "absolute",
                noteFocused
                  ? "bottom-full left-0 z-30 mb-9 w-full min-w-64 rounded-lg border border-border bg-popover p-1 shadow-lg"
                  : "inset-x-0 bottom-0 z-10",
              )}
            >
              {noteFocused ? (
                <div className="flex items-center justify-between gap-2 px-1.5 pt-0.5 pb-1 text-2xs text-muted-foreground">
                  <span className="truncate">
                    {answer === undefined
                      ? gt`Draft kept · saves with your pick · ⇧Enter newline`
                      : gt`Enter or Esc saves · ⇧Enter newline`}
                  </span>
                  {note.length > NOTE_COUNTER_FROM ? (
                    <span className="shrink-0 tabular-nums">
                      {gt`${{ count: note.length.toLocaleString() }} / ${{ max: PICK_NOTE_MAX_LENGTH.toLocaleString() }}`}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <Textarea
                ref={noteRef}
                rows={noteFocused ? 3 : 1}
                wrap={noteFocused ? "soft" : "off"}
                maxLength={PICK_NOTE_MAX_LENGTH}
                size="sm"
                aria-label={gt`Note on question ${{ current: index + 1 }}`}
                placeholder={placeholder}
                disabled={inputOff}
                value={note}
                style={{
                  maxHeight: noteFocused ? "calc(6lh + 6px)" : "calc(1lh + 6px)",
                  overflow: noteFocused ? "auto" : "hidden",
                  resize: "none",
                  ...(preview !== null ? { color: "transparent" } : {}),
                }}
                onChange={(event) => {
                  const nextText = event.target.value;
                  setNotes(new Map(notes).set(index, nextText));
                  const serverNote = view.questions[index]?.answer?.note;
                  if ((savedNote(nextText) ?? undefined) === serverNote) {
                    saveQueue.setDraftNote(index, undefined);
                    draftRevisions.current.delete(index);
                  } else {
                    const rev = saveQueue.setDraftNote(index, nextText);
                    if (rev !== undefined) draftRevisions.current.set(index, rev);
                  }
                }}
                onFocus={() => {
                  setNoteFocused(true);
                  const live = saveQueue.getDraftNotes().get(index);
                  if (!notes.has(index) && restoredDrafts.has(index) && live !== undefined) {
                    setNotes(new Map(notes).set(index, live.text));
                  }
                }}
                onBlur={() => {
                  setNoteFocused(false);
                  setNoteReturn(null);
                  saveNote();
                }}
              />
            </div>
            {preview === null ? null : (
              <span
                aria-hidden
                data-testid="picker-note-preview"
                className={cn(
                  "pointer-events-none absolute inset-x-0 bottom-0 z-20 truncate px-2.5 py-1 text-base sm:text-sm",
                  inputOff ? "text-muted-foreground" : "text-foreground",
                )}
                style={{ height: "calc(1lh + 2 * var(--spacing))" }}
              >
                {preview}
              </span>
            )}
          </div>
          <div className="ml-auto min-w-0 flex-[0_1000_auto]">
            {error === null ? (
              <StatusLine
                status={view.status}
                open={open}
                completing={completing}
                left={left}
                total={progress.total}
                threadTitle={view.threadTitle}
                unsentDraftNote={hasUnsentNoteDraft}
              />
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <p role="alert" className="truncate text-sm text-destructive">
                      {error}
                    </p>
                  }
                />
                <TooltipPopup>{error}</TooltipPopup>
              </Tooltip>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ForwardButtons
              pulse={lastAnswered !== null}
              environmentId={environmentId}
              threadId={view.threadId}
              status={view.status}
              open={open}
              completing={completing}
              complete={progress.complete}
              compact={compactPane}
              sendKey={sendKey}
              onSend={() => {
                sendPicks();
                refocus();
              }}
            />
          </div>
        </div>
      </footer>
    </div>
  );
}

/** Each option's natural size once all have loaded (null for one that failed). */
function sizesOf(
  question: PicksBatchView["questions"][number],
  ready: ReadonlyMap<number, PickMediaReady>,
  allReady: boolean,
): ReadonlyArray<PickRegion | null> | undefined {
  if (!allReady) return undefined;
  return question.options.map((_, place) => {
    const result = ready.get(place);
    return result?._tag === "Loaded" ? { width: result.width, height: result.height } : null;
  });
}

function sizeChipText(
  gt: ReturnType<typeof useGT>,
  chip: NonNullable<ReturnType<typeof pickSizeChip>>,
): string {
  switch (chip._tag) {
    case "Actual":
      return gt`Actual size · ${{ width: chip.width }} × ${{ height: chip.height }} px`;
    case "Scaled":
      return gt`Scaled to fit · ${{ width: chip.width }} × ${{ height: chip.height }} px`;
    case "Matched":
      return gt`Scaled to match · ${{ width: chip.width }} × ${{ height: chip.height }} px · options differ in size`;
    case "Mixed":
      return chip.scaled
        ? gt`Scaled to match · longest side ${{ side: chip.side }} px · options differ in shape`
        : gt`Actual size · longest side ${{ side: chip.side }} px · options differ in shape`;
    case "Exact": {
      const exact = gt`Exact size · ${{ width: chip.width }} × ${{ height: chip.height }} px`;
      return [
        exact,
        ...(chip.pixelated ? [gt`pixelated`] : []),
        ...(chip.oversized ? [gt`larger than this window`] : []),
      ].join(" · ");
    }
  }
}

function RadioDot({
  checked,
  tone,
}: {
  readonly checked: boolean;
  readonly tone: "dark" | "surface";
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
        checked
          ? "border-primary bg-primary"
          : tone === "dark"
            ? "border-white/35 bg-white/5 group-hover:border-white/65"
            : "border-muted-foreground/55 bg-background group-hover:border-foreground/70",
      )}
    >
      {checked ? (
        <span
          className={cn(
            "size-1.5 rounded-full",
            tone === "dark" ? "bg-white" : "bg-primary-foreground",
          )}
        />
      ) : null}
    </span>
  );
}

const cardCornerClass = (mat: number) =>
  mat >= 12 ? "rounded-xl" : mat >= 6 ? "rounded-t-lg rounded-b-xl" : "rounded-t-none rounded-b-xl";

const FLIP_MIN_INNER_WIDTH = 288;

const LOUPE_MIN_SIZE = 72;
const LOUPE_MAX_SIZE = 144;
const compactLoupeSize = (stageWidth: number) => Math.max(40, Math.min(88, stageWidth));
const isCompactLoupeMedia = (mediaRect: { readonly width: number; readonly height: number }) =>
  mediaRect.width < 96 || mediaRect.height < 96;

function LoupeLens(props: {
  readonly optionsRootRef: RefObject<HTMLDivElement | null>;
  readonly place: number;
  readonly u: number;
  readonly v: number;
  readonly zoom: number;
  readonly pixelated: boolean;
  readonly docked: boolean;
  readonly compactGap?: boolean | undefined;
  readonly sizeOverride?: number | undefined;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly mediaRect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
}) {
  const {
    optionsRootRef,
    place,
    u,
    v,
    zoom,
    pixelated,
    docked,
    compactGap = true,
    sizeOverride,
    stageWidth,
    stageHeight,
    mediaRect,
  } = props;
  const size =
    sizeOverride ??
    (docked
      ? compactLoupeSize(stageWidth)
      : Math.max(
          LOUPE_MIN_SIZE,
          Math.min(LOUPE_MAX_SIZE, Math.round(Math.min(stageWidth, stageHeight) * 0.45)),
        ));
  const targetX = mediaRect.left + u * mediaRect.width;
  const targetY = mediaRect.top + v * mediaRect.height;
  const maxLeft = Math.max(4, stageWidth - size - 4);
  const maxTop = Math.max(4, stageHeight - size - 4);
  const left = Math.min(Math.max(Math.round(targetX - size / 2), 4), maxLeft);
  const top = Math.min(Math.max(Math.round(targetY - size / 2), 4), maxTop);
  const drawRef = useRef<(() => void) | null>(null);

  const mountCanvas = useStableCallback((canvas: HTMLCanvasElement | null) => {
    if (canvas === null) {
      drawRef.current = null;
      return undefined;
    }
    const resolveSource = () => {
      const stageNode = optionsRootRef.current?.querySelector<HTMLElement>(
        `[data-testid="picker-stage-${place + 1}"]`,
      );
      return stageNode?.querySelector<HTMLImageElement | HTMLVideoElement>("img, video") ?? null;
    };
    let source = resolveSource();
    const draw = () => {
      if (source === null || !source.isConnected) {
        source = resolveSource();
      }
      const curU = Number(canvas.dataset.u ?? 0.5);
      const curV = Number(canvas.dataset.v ?? 0.5);
      const curZoom = Number(canvas.dataset.zoom ?? 2.5);
      const curPixelated = canvas.dataset.pixelated === "true";
      const curSize = Number(canvas.dataset.size ?? 72);
      const drawnW = Number(canvas.dataset.mediaW ?? curSize);
      const drawnH = Number(canvas.dataset.mediaH ?? curSize);
      const dpr = window.devicePixelRatio || 1;
      const targetPixels = Math.round(curSize * dpr);
      if (canvas.width !== targetPixels) canvas.width = targetPixels;
      if (canvas.height !== targetPixels) canvas.height = targetPixels;
      const context = canvas.getContext("2d");
      if (context === null) return;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, curSize, curSize);
      context.fillStyle = PICK_STAGE_COLOR;
      context.fillRect(0, 0, curSize, curSize);
      const dstW = drawnW * curZoom;
      const dstH = drawnH * curZoom;
      const dstX = curSize / 2 - curU * dstW;
      const dstY = curSize / 2 - curV * dstH;
      if (
        source instanceof HTMLImageElement &&
        source.naturalWidth > 0 &&
        source.naturalHeight > 0
      ) {
        context.imageSmoothingEnabled = !curPixelated;
        try {
          context.drawImage(
            source,
            0,
            0,
            source.naturalWidth,
            source.naturalHeight,
            dstX,
            dstY,
            dstW,
            dstH,
          );
        } catch {
          // Cross-origin stub media falls back to the neutral loupe backdrop.
        }
      } else if (
        source instanceof HTMLVideoElement &&
        source.videoWidth > 0 &&
        source.videoHeight > 0 &&
        source.readyState >= 2
      ) {
        context.imageSmoothingEnabled = !curPixelated;
        try {
          context.drawImage(
            source,
            0,
            0,
            source.videoWidth,
            source.videoHeight,
            dstX,
            dstY,
            dstW,
            dstH,
          );
        } catch {
          // Cross-origin stub media falls back to the neutral loupe backdrop.
        }
      }
    };
    drawRef.current = draw;
    draw();
    if (source instanceof HTMLImageElement) {
      const boundImg = source;
      boundImg.addEventListener("load", draw);
      return () => {
        drawRef.current = null;
        boundImg.removeEventListener("load", draw);
      };
    }
    if (source instanceof HTMLVideoElement) {
      const boundVideo = source;
      let active = true;
      const onVideoFrame = () => {
        if (!active || !boundVideo.isConnected) return;
        draw();
        boundVideo.requestVideoFrameCallback(onVideoFrame);
      };
      boundVideo.requestVideoFrameCallback(onVideoFrame);
      for (const eventName of ["loadeddata", "seeked", "play", "pause"]) {
        boundVideo.addEventListener(eventName, draw);
      }
      return () => {
        active = false;
        drawRef.current = null;
        for (const eventName of ["loadeddata", "seeked", "play", "pause"]) {
          boundVideo.removeEventListener(eventName, draw);
        }
      };
    }
    return () => {
      drawRef.current = null;
    };
  });

  const repaintOnChange = useStableCallback((node: HTMLSpanElement | null) => {
    if (node !== null) drawRef.current?.();
  });

  return (
    <div
      aria-hidden
      data-testid={`picker-loupe-${place + 1}`}
      data-u={u.toFixed(2)}
      data-v={v.toFixed(2)}
      className={cn(
        "pointer-events-none z-30 overflow-hidden rounded-lg bg-black/85 shadow-lg shadow-black/60",
        docked ? cn("relative shrink-0", compactGap && "mb-1.5") : "absolute",
      )}
      style={docked ? { width: size, height: size } : { width: size, height: size, left, top }}
    >
      <canvas
        ref={mountCanvas}
        data-u={u}
        data-v={v}
        data-zoom={zoom}
        data-pixelated={pixelated}
        data-size={size}
        data-media-w={mediaRect.width}
        data-media-h={mediaRect.height}
        className="size-full"
      />
      <span
        key={`${u}:${v}:${zoom}:${pixelated}:${size}:${mediaRect.width}:${mediaRect.height}`}
        ref={repaintOnChange}
        hidden
      />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-lg inset-ring inset-ring-white/75"
      />
      {size >= 56 ? (
        <span className="absolute top-1 right-1 rounded bg-black/65 px-1 py-0.5 text-2xs leading-none font-medium text-white/90 tabular-nums">
          {`${zoom}×`}
        </span>
      ) : null}
      <span className="absolute top-1/2 left-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/75 shadow-2xs" />
    </div>
  );
}

function PickCards(props: {
  readonly layout: PickStageLayout;
  readonly innerBox: PickRegion;
  readonly longSide: number | null;
  readonly regionWidth: number | null;
  readonly isText: boolean;
  readonly options: ReadonlyArray<{
    readonly key: string;
    readonly loaded: boolean;
    readonly mediaGen: number;
    readonly natural: PickRegion | null;
    readonly stats: { readonly words: number; readonly lines: number } | null;
    readonly node: ReactNode;
  }>;
  readonly chosen: PickViewChoice | undefined;
  readonly activeRadioChoice: PickViewChoice | undefined;
  readonly promptHeadingId: string;
  readonly tieRadioId: string | undefined;
  readonly allSettled: boolean;
  readonly disabled: boolean;
  readonly loupe: { readonly u: number; readonly v: number } | null;
  readonly onLoupeMove: (point: { readonly u: number; readonly v: number }) => void;
  readonly onFocusRadio: (choice: number) => void;
  readonly onChoose: (place: number, fromPointer: boolean) => void;
  readonly flip: {
    readonly shown: number;
    readonly seen: ReadonlySet<number>;
  };
  readonly onFlip: (place: number) => void;
}) {
  const gt = useGT();
  const optionsRootRef = useRef<HTMLDivElement | null>(null);
  const [focusedFlipOption, setFocusedFlipOption] = useState<number | null>(null);
  const { layout, innerBox, longSide } = props;
  const stageWidth = innerBox.width + 2 * layout.mat;
  const stageHeight = innerBox.height + 2 * layout.mat;
  const flipInnerWidth =
    props.regionWidth === null
      ? stageWidth
      : Math.max(
          stageWidth,
          Math.min(FLIP_MIN_INNER_WIDTH, Math.max(0, props.regionWidth - PICK_CARD_CHROME.width)),
        );
  const corners = props.isText ? "rounded-xl" : cardCornerClass(layout.mat);
  const stageTopRadius = props.isText ? 10 : layout.mat >= 12 ? 10 : layout.mat >= 6 ? 6 : 0;
  const isFlip = layout.arrangement === "flip";
  const shownChosen = isFlip && props.chosen === props.flip.shown;
  const flipFocusVisible = isFlip && focusedFlipOption === props.flip.shown;
  const cardWidth = stageWidth + PICK_CARD_CHROME.width;
  const showWordLabel = cardWidth >= 156;
  const loupeZoom = layout.pixelated ? 4 : 2.5;
  const mediaRects = props.options.map((option) =>
    pickDrawnMediaRect({
      natural: option.natural,
      innerBox,
      layout,
      longSide,
    }),
  );
  const anyDockedLoupe =
    !isFlip &&
    props.loupe !== null &&
    props.allSettled &&
    props.options.some((option, place) => {
      const rect = mediaRects[place];
      return option.loaded && rect !== undefined && isCompactLoupeMedia(rect);
    });
  const dockedTopPad = 6;
  const dockedGap = 6;
  const dockedSize = compactLoupeSize(stageWidth);
  const dockedExtraHeight = anyDockedLoupe ? dockedSize + dockedTopPad + dockedGap : 0;
  const optionCount = Math.max(1, props.options.length);
  const flipCardWidth = flipInnerWidth + PICK_CARD_CHROME.width;
  const flipTotalHeight = stageHeight + PICK_CARD_CHROME.height;
  const sideMaxBlinkLens =
    Math.floor((flipTotalHeight - Math.max(0, optionCount - 1) * 8) / optionCount) - 28;
  const sideBlinkLoupeSize = Math.max(64, Math.min(112, sideMaxBlinkLens));
  const sideBlinkLoupeRail =
    isFlip &&
    props.regionWidth !== null &&
    sideMaxBlinkLens >= 64 &&
    flipCardWidth + 12 + sideBlinkLoupeSize + 16 <= props.regionWidth;
  const topBlinkOverflowingHorizontally =
    props.regionWidth !== null && flipCardWidth > props.regionWidth;
  const topBlinkAvailWidth = Math.max(
    180,
    Math.min(flipCardWidth, props.regionWidth ?? flipCardWidth),
  );
  const topMaxSingleRowLens =
    Math.floor((topBlinkAvailWidth - 12 - Math.max(0, optionCount - 1) * 8) / optionCount) - 14;
  const topBlinkLoupeSize = Math.max(
    48,
    Math.min(stageHeight > 360 ? 84 : 104, topMaxSingleRowLens),
  );
  const blinkLoupeSize = sideBlinkLoupeRail ? sideBlinkLoupeSize : topBlinkLoupeSize;
  const stageStyle = {
    width: stageWidth,
    height: stageHeight,
    padding: layout.mat,
    backgroundColor: PICK_STAGE_COLOR,
    borderTopLeftRadius: isFlip || anyDockedLoupe ? 0 : stageTopRadius,
    borderTopRightRadius: isFlip || anyDockedLoupe ? 0 : stageTopRadius,
  };
  const stageWithLoupe = (place: number) => {
    const option = props.options[place];
    const mediaRect =
      mediaRects[place] ??
      pickDrawnMediaRect({
        natural: option?.natural,
        innerBox,
        layout,
        longSide,
      });
    const docked = anyDockedLoupe;
    const showLoupe =
      !isFlip && props.loupe !== null && props.allSettled && option?.loaded === true;
    return (
      <div
        className="relative flex flex-col items-center"
        style={{
          width: stageWidth,
          height: stageHeight + dockedExtraHeight,
          paddingTop: anyDockedLoupe ? dockedTopPad : 0,
        }}
      >
        {showLoupe && docked ? (
          <LoupeLens
            key={`loupe:${option?.mediaGen ?? 0}`}
            optionsRootRef={optionsRootRef}
            place={place}
            u={props.loupe.u}
            v={props.loupe.v}
            zoom={loupeZoom}
            pixelated={layout.pixelated}
            docked
            stageWidth={stageWidth}
            stageHeight={stageHeight}
            mediaRect={mediaRect}
          />
        ) : anyDockedLoupe ? (
          <div
            aria-hidden
            className="mb-1.5 shrink-0"
            style={{ width: dockedSize, height: dockedSize }}
          />
        ) : null}
        <div className="relative shrink-0" style={{ width: stageWidth, height: stageHeight }}>
          <div
            key="stage"
            data-testid={`picker-stage-${place + 1}`}
            className={cn(
              "flex shrink-0 items-center justify-center overflow-hidden",
              !props.allSettled && "invisible pointer-events-none opacity-0",
            )}
            style={stageStyle}
            onPointerMove={
              props.loupe === null
                ? undefined
                : (event) => {
                    const stageRect = event.currentTarget.getBoundingClientRect();
                    if (mediaRect.width <= 0 || mediaRect.height <= 0) return;
                    const u = Math.min(
                      Math.max(
                        (event.clientX - (stageRect.left + mediaRect.left)) / mediaRect.width,
                        0,
                      ),
                      1,
                    );
                    const v = Math.min(
                      Math.max(
                        (event.clientY - (stageRect.top + mediaRect.top)) / mediaRect.height,
                        0,
                      ),
                      1,
                    );
                    props.onLoupeMove({ u, v });
                  }
            }
          >
            <div
              className="relative flex items-center justify-center overflow-hidden"
              style={{ width: innerBox.width, height: innerBox.height }}
            >
              {option?.node}
            </div>
          </div>
          {showLoupe && !docked ? (
            <LoupeLens
              key={`loupe:${option?.mediaGen ?? 0}`}
              optionsRootRef={optionsRootRef}
              place={place}
              u={props.loupe.u}
              v={props.loupe.v}
              zoom={loupeZoom}
              pixelated={layout.pixelated}
              docked={false}
              stageWidth={stageWidth}
              stageHeight={stageHeight}
              mediaRect={mediaRect}
            />
          ) : null}
        </div>
      </div>
    );
  };

  // One stable element tree across flip, row and grid so media elements never unmount when
  // window resizes or newly measured dimensions switch the arrangement.
  const blinkLoupePoint = isFlip && props.allSettled ? props.loupe : null;
  const blinkLoupesNode =
    blinkLoupePoint === null ? null : (
      <div
        data-testid="picker-blink-loupes"
        className={cn(
          "flex items-center justify-center gap-2",
          sideBlinkLoupeRail
            ? "shrink-0 flex-col"
            : cn(
                "sticky top-2 z-30 mb-2 flex-wrap rounded-xl bg-black/80 p-1.5 shadow-lg shadow-black/45 backdrop-blur-xs",
                topBlinkOverflowingHorizontally ? "left-6 self-start" : "max-w-full",
              ),
        )}
        style={
          !sideBlinkLoupeRail && topBlinkOverflowingHorizontally && props.regionWidth !== null
            ? { width: props.regionWidth }
            : undefined
        }
      >
        {props.options.map((option, place) => {
          if (!option.loaded) return null;
          const mediaRect =
            mediaRects[place] ??
            pickDrawnMediaRect({
              natural: option.natural,
              innerBox,
              layout,
              longSide,
            });
          const shown = props.flip.shown === place;
          const chosen = props.chosen === place;
          return (
            <div
              key={option.key}
              className={cn(
                "flex flex-col items-center gap-1 rounded-xl border p-1.5 shadow-md shadow-black/35",
                chosen ? "border-primary/80" : shown ? "border-white/45" : "border-white/14",
              )}
              style={{ backgroundColor: PICK_PLINTH_COLOR }}
            >
              <LoupeLens
                key={`loupe:${option.mediaGen}`}
                optionsRootRef={optionsRootRef}
                place={place}
                u={blinkLoupePoint.u}
                v={blinkLoupePoint.v}
                zoom={loupeZoom}
                pixelated={layout.pixelated}
                docked
                compactGap={false}
                sizeOverride={blinkLoupeSize}
                stageWidth={stageWidth}
                stageHeight={stageHeight}
                mediaRect={mediaRect}
              />
              <span className="inline-flex items-center gap-1 text-2xs font-semibold text-white/85 tabular-nums">
                <span>{gt`Option ${{ number: place + 1 }}`}</span>
                {chosen ? <CheckIcon className="size-3 text-primary" aria-hidden /> : null}
              </span>
            </div>
          );
        })}
      </div>
    );
  return (
    <div
      ref={optionsRootRef}
      className={cn(
        "flex shrink-0 items-center",
        sideBlinkLoupeRail && blinkLoupesNode !== null
          ? "flex-row justify-center gap-3"
          : "flex-col",
        !props.allSettled && "invisible pointer-events-none opacity-0",
      )}
      data-testid="picker-options"
    >
      {!sideBlinkLoupeRail ? blinkLoupesNode : null}
      <div
        data-testid={isFlip ? "picker-flip" : undefined}
        className={cn(
          isFlip
            ? cn(
                "relative flex flex-col border-2 shadow-lg shadow-black/35",
                corners,
                shownChosen
                  ? flipFocusVisible
                    ? "border-white ring-2 ring-inset ring-ring"
                    : "border-primary ring-2 ring-primary/35"
                  : flipFocusVisible
                    ? "border-ring ring-2 ring-inset ring-ring/50"
                    : "border-white/14",
              )
            : "contents",
        )}
        style={isFlip ? { backgroundColor: PICK_PLINTH_COLOR } : undefined}
      >
        <div
          role="radiogroup"
          aria-labelledby={props.promptHeadingId}
          aria-owns={props.tieRadioId}
          className={cn(isFlip ? "relative mx-auto" : "flex flex-wrap justify-center")}
          style={
            isFlip
              ? {
                  width: flipInnerWidth,
                  height: stageHeight + dockedExtraHeight,
                  backgroundColor: PICK_STAGE_COLOR,
                  borderTopLeftRadius: stageTopRadius,
                  borderTopRightRadius: stageTopRadius,
                }
              : {
                  gap: PICK_CARD_GAP,
                  width: layout.arrangement === "grid" ? 2 * cardWidth + PICK_CARD_GAP : undefined,
                }
          }
        >
          {props.options.map((option, place) => {
            const isChosen = props.chosen === place;
            const hiddenInFlip = isFlip && props.flip.shown !== place;
            const cardClassName = cn(
              isFlip
                ? cn(
                    "absolute inset-0 flex cursor-pointer items-center justify-center outline-none",
                    props.disabled && "cursor-default",
                    hiddenInFlip && "invisible pointer-events-none opacity-0",
                  )
                : cn(
                    "group relative flex shrink-0 cursor-pointer flex-col border-2 shadow-lg shadow-black/30 outline-none transition-[border-color,box-shadow]",
                    props.disabled && "cursor-default",
                    corners,
                    isChosen
                      ? "border-primary ring-2 ring-primary/35 focus-visible:border-white focus-visible:ring-inset focus-visible:ring-ring"
                      : "border-white/14 hover:border-white/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                  ),
            );
            const plinthNode = isFlip ? null : (
              <span
                data-picker-plinth=""
                className={cn(
                  "relative flex h-9 w-full items-center border-t border-white/8",
                  showWordLabel ? "justify-between px-3" : "justify-center gap-2 px-2.5",
                )}
                style={{ borderBottomLeftRadius: 10, borderBottomRightRadius: 10 }}
              >
                <span className="flex items-center gap-2">
                  <RadioDot checked={isChosen} tone="dark" />
                  {showWordLabel ? (
                    <span
                      className={cn(
                        "text-xs font-medium transition-colors",
                        isChosen ? "text-white" : "text-white/75 group-hover:text-white/95",
                      )}
                    >
                      {gt`Option ${{ number: place + 1 }}`}
                    </span>
                  ) : null}
                </span>
                <span className="flex items-center gap-2">
                  {option.stats === null || !showWordLabel ? null : (
                    <span
                      data-testid={`picker-text-stats-${place + 1}`}
                      className="text-2xs text-white/50 tabular-nums"
                    >
                      {gt`${{ words: option.stats.words }}w · ${{ lines: option.stats.lines }}L`}
                    </span>
                  )}
                  <span
                    className={cn(
                      "inline-flex h-5 min-w-5 items-center justify-center rounded px-1.5 text-xs font-semibold tabular-nums transition-colors",
                      isChosen
                        ? "bg-primary text-primary-foreground"
                        : "border border-white/18 bg-white/10 text-white/90 group-hover:bg-white/18",
                    )}
                  >
                    {place + 1}
                  </span>
                </span>
              </span>
            );
            if (props.isText) {
              return (
                <div
                  key={option.key}
                  role="radio"
                  data-testid={`picker-option-${place + 1}`}
                  aria-label={gt`Option ${{ number: place + 1 }}`}
                  aria-checked={isChosen}
                  aria-disabled={props.disabled ? true : undefined}
                  aria-hidden={isFlip ? hiddenInFlip : undefined}
                  tabIndex={
                    !props.disabled && !hiddenInFlip && props.activeRadioChoice === place ? 0 : -1
                  }
                  onFocus={(event) => {
                    props.onFocusRadio(place);
                    if (event.currentTarget.matches(":focus-visible")) setFocusedFlipOption(place);
                  }}
                  onBlur={() =>
                    setFocusedFlipOption((current) => (current === place ? null : current))
                  }
                  onKeyDown={(event) => {
                    if (
                      event.target !== event.currentTarget ||
                      props.disabled ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.altKey ||
                      event.shiftKey
                    ) {
                      return;
                    }
                    if (event.key === " " || event.key === "Enter") {
                      event.preventDefault();
                      props.onChoose(place, false);
                    }
                  }}
                  onClick={(event) => {
                    if (props.disabled) return;
                    const target = event.target instanceof HTMLElement ? event.target : null;
                    const onPlinth = target?.closest("[data-picker-plinth]") !== null;
                    if (!onPlinth && (window.getSelection()?.toString().length ?? 0) > 0) return;
                    props.onChoose(place, event.detail > 0);
                  }}
                  className={cardClassName}
                  style={isFlip ? undefined : { minWidth: 44, backgroundColor: PICK_PLINTH_COLOR }}
                >
                  {stageWithLoupe(place)}
                  {plinthNode}
                </div>
              );
            }
            return (
              <button
                key={option.key}
                type="button"
                role="radio"
                data-testid={`picker-option-${place + 1}`}
                aria-label={gt`Option ${{ number: place + 1 }}`}
                aria-checked={isChosen}
                aria-hidden={isFlip ? hiddenInFlip : undefined}
                tabIndex={!hiddenInFlip && props.activeRadioChoice === place ? 0 : -1}
                disabled={props.disabled}
                onFocus={(event) => {
                  props.onFocusRadio(place);
                  if (event.currentTarget.matches(":focus-visible")) setFocusedFlipOption(place);
                }}
                onBlur={() =>
                  setFocusedFlipOption((current) => (current === place ? null : current))
                }
                onClick={(event) => props.onChoose(place, event.detail > 0)}
                className={cardClassName}
                style={isFlip ? undefined : { minWidth: 44, backgroundColor: PICK_PLINTH_COLOR }}
              >
                {stageWithLoupe(place)}
                {plinthNode}
              </button>
            );
          })}
        </div>
        {isFlip ? (
          <div
            data-testid="picker-flip-bar"
            className="relative flex min-h-9 w-0 min-w-full flex-wrap items-center gap-x-2 gap-y-1 border-t border-white/10 px-2.5 py-1.5 text-xs text-white/80"
            style={{ borderBottomLeftRadius: 10, borderBottomRightRadius: 10 }}
          >
            <div className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-white/14 bg-black/30 p-0.5">
              {props.options.map((option, place) => {
                const shown = props.flip.shown === place;
                const chosen = props.chosen === place;
                return (
                  <button
                    key={option.key}
                    type="button"
                    aria-pressed={shown}
                    aria-label={
                      chosen
                        ? gt`Show option ${{ number: place + 1 }}, your pick`
                        : gt`Show option ${{ number: place + 1 }}`
                    }
                    data-testid={`picker-flip-tab-${place + 1}`}
                    data-shown={shown}
                    data-chosen={chosen}
                    onClick={() => props.onFlip(place)}
                    className={cn(
                      "relative inline-flex h-5 min-w-6 cursor-pointer items-center justify-center gap-0.5 rounded-full px-2 text-xs font-semibold tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      shown ? "bg-white text-black" : "text-white/80 hover:bg-white/12",
                    )}
                  >
                    {place + 1}
                    {chosen ? (
                      <CheckIcon className={cn("size-3", shown ? "text-black" : "text-white")} />
                    ) : null}
                    {props.flip.seen.has(place) ? null : (
                      <span
                        aria-hidden
                        className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary"
                      />
                    )}
                  </button>
                );
              })}
            </div>
            <span
              className="min-w-0 truncate font-medium text-white tabular-nums"
              data-testid="picker-flip-status"
            >
              {gt`Option ${{ shown: props.flip.shown + 1 }} of ${{ total: props.options.length }}`}
            </span>
            <button
              type="button"
              onClick={() => props.onFlip(props.flip.shown + 1)}
              className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded border border-white/20 bg-white/8 px-1.5 text-2xs font-medium text-white/90 transition-colors outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Repeat2Icon className="size-3" aria-hidden />
              <span data-testid="picker-flip-hint">{gt`F flips`}</span>
            </button>
            <div className="ml-auto flex min-w-0 shrink items-center gap-2">
              {typeof props.chosen === "number" && props.chosen !== props.flip.shown ? (
                <span
                  className="truncate rounded bg-primary/25 px-1.5 py-0.5 text-2xs font-medium text-white"
                  data-testid="picker-flip-pick"
                >
                  {gt`Your pick: option ${{ number: props.chosen + 1 }}`}
                </span>
              ) : null}
              <button
                type="button"
                tabIndex={-1}
                aria-hidden
                disabled={props.disabled}
                onClick={() => props.onChoose(props.flip.shown, true)}
                className={cn(
                  "group inline-flex h-6 min-w-0 shrink cursor-pointer items-center gap-1.5 rounded border px-2 text-2xs font-medium transition-colors outline-none disabled:cursor-default disabled:opacity-60",
                  shownChosen
                    ? "border-primary/70 bg-primary/20 text-white"
                    : "border-white/20 bg-white/6 text-white/85 hover:border-white/40 hover:bg-white/12",
                )}
              >
                <RadioDot checked={shownChosen} tone="dark" />
                <span
                  className="truncate"
                  data-testid={shownChosen ? "picker-flip-pick" : undefined}
                >
                  {shownChosen
                    ? gt`Your pick: option ${{ number: props.flip.shown + 1 }}`
                    : gt`Option ${{ number: props.flip.shown + 1 }}`}
                </span>
                <span
                  className={cn(
                    "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded px-1 text-2xs font-semibold tabular-nums",
                    shownChosen
                      ? "bg-primary text-primary-foreground"
                      : "border border-white/18 bg-white/10 text-white/90",
                  )}
                >
                  {props.flip.shown + 1}
                </span>
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {sideBlinkLoupeRail ? blinkLoupesNode : null}
    </div>
  );
}

function PlaybackRow(props: {
  readonly visit: number;
  readonly store: PlaybackStore;
  readonly ready: boolean;
  readonly failed: boolean;
  readonly compact: boolean;
  readonly onPlayPause: () => void;
  readonly onHalfSpeed: () => void;
  readonly onReplay: () => void;
  readonly onStep: (delta: -1 | 1) => void;
}) {
  const gt = useGT();
  const snapshot = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot);
  const playback = snapshot.visit === props.visit ? snapshot : null;
  const paused = playback?.paused ?? false;
  const half = playback?.half ?? false;
  const position = playback?.position ?? null;
  const where =
    position === null
      ? []
      : position._tag === "Frame"
        ? [gt`frame ${{ current: position.current }} of ${{ total: position.total }}`]
        : [
            gt`${{ current: position.current.toFixed(2) }} / ${{ total: position.total.toFixed(2) }} s`,
            ...(position.mixedRates ? [gt`clips differ in frame rate`] : []),
          ];
  const readout = props.ready
    ? [paused ? gt`Paused` : gt`Playing`, half ? gt`½×` : gt`1×`, ...where].join(" · ")
    : props.failed
      ? gt`Couldn't load options`
      : gt`Loading options…`;
  const controlClass =
    "inline-flex h-6 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-white/85 transition-colors outline-none hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
  const keyClass =
    "inline-flex h-4 min-w-4 items-center justify-center rounded border border-white/18 bg-white/8 px-1 font-sans text-2xs font-medium text-white/75";
  return (
    <div
      className="mt-3 inline-flex h-9 max-w-full min-w-0 shrink-0 items-center gap-1 rounded-xl border border-white/14 px-1.5 text-white shadow-md shadow-black/30"
      style={{ backgroundColor: PICK_PLINTH_COLOR }}
      data-testid="picker-playback"
    >
      <button
        type="button"
        disabled={!props.ready}
        onClick={props.onPlayPause}
        className={controlClass}
      >
        {paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
        {paused ? gt`Play` : gt`Pause`}
        {props.compact ? null : <kbd className={keyClass}>{gt`Space`}</kbd>}
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          aria-label={gt`Previous frame`}
          disabled={!props.ready || !(playback?.canStep ?? false)}
          onClick={() => props.onStep(-1)}
          className={cn(controlClass, props.compact && "w-6 px-0")}
        >
          <ChevronLeftIcon className="size-3.5" />
          {props.compact ? null : <kbd className={keyClass}>,</kbd>}
        </button>
        <button
          type="button"
          aria-label={gt`Next frame`}
          disabled={!props.ready || !(playback?.canStep ?? false)}
          onClick={() => props.onStep(1)}
          className={cn(controlClass, props.compact && "w-6 px-0")}
        >
          {props.compact ? null : <kbd className={keyClass}>.</kbd>}
          <ChevronRightIcon className="size-3.5" />
        </button>
      </div>
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-white/14" />
      <button
        type="button"
        aria-pressed={half}
        disabled={!props.ready}
        onClick={props.onHalfSpeed}
        className={cn(controlClass, half && "bg-white/18 text-white")}
      >
        {gt`½×`}
        {props.compact ? null : <kbd className={keyClass}>S</kbd>}
      </button>
      <button
        type="button"
        disabled={!props.ready}
        onClick={props.onReplay}
        className={controlClass}
      >
        <RotateCcwIcon className="size-3.5" />
        {gt`Replay`}
        {props.compact ? null : <kbd className={keyClass}>R</kbd>}
      </button>
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-white/14" />
      <Tooltip>
        <TooltipTrigger
          render={
            <p
              className="min-w-0 truncate px-1.5 text-xs text-white/70 tabular-nums"
              data-testid="picker-playback-status"
            >
              {readout}
            </p>
          }
        />
        <TooltipPopup>{readout}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

/** A question's place in the batch is what the strip and the server both call it by. */
const numbered = <A,>(items: ReadonlyArray<A>) =>
  items.map((item, index) => ({ item, index, number: index + 1 }));

function ProgressStrip(props: {
  readonly answers: ReadonlyArray<PickerAnswer | undefined>;
  readonly failed: ReadonlySet<number>;
  readonly current: number;
  readonly width: number | null;
  readonly onGo: (index: number) => void;
}) {
  const gt = useGT();
  // One tooltip for every cell: a batch has up to 200.
  const [tooltip] = useState(() => TooltipCreateHandle<string>());
  const lastCenteredKey = useRef<string | null>(null);
  if (props.width === null) return <div className="h-5" />;
  const stripWidth = props.width;
  const centerKey = `${props.current}:${stripWidth}`;
  const keepCurrentInView = (node: HTMLButtonElement | null) => {
    if (node === null || stripWidth <= 0 || lastCenteredKey.current === centerKey) return;
    lastCenteredKey.current = centerKey;
    const strip = node.parentElement;
    if (strip === null || strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft = Math.max(0, node.offsetLeft - (strip.clientWidth - node.offsetWidth) / 2);
  };
  const { cell, gap } = pickStripCells(props.answers.length, stripWidth);
  const currentRing = cell >= 10 ? "inset-ring-2" : "inset-ring";
  return (
    <div
      className="scrollbar-gutter-both relative flex h-5 w-full max-w-full items-center justify-center-safe overflow-x-auto"
      style={{ gap, scrollbarWidth: "none" }}
      data-testid="picker-strip"
    >
      <Tooltip handle={tooltip}>{({ payload }) => <TooltipPopup>{payload}</TooltipPopup>}</Tooltip>
      {numbered(props.answers).map(({ item: answer, index, number }) => {
        const state = props.failed.has(index)
          ? "failed"
          : answer === undefined
            ? "unanswered"
            : answer.choice === PICK_TIE
              ? "tie"
              : "answered";
        const label =
          answer === undefined
            ? gt`Question ${{ number }} · unanswered`
            : [
                answer.choice === PICK_TIE
                  ? gt`Question ${{ number }} · can't tell`
                  : gt`Question ${{ number }} · picked ${{ choice: answer.choice + 1 }}`,
                ...(answer.note === undefined ? [] : [gt`note`]),
              ].join(" · ");
        const current = index === props.current;
        return (
          <TooltipTrigger
            key={number}
            handle={tooltip}
            payload={label}
            render={
              <button
                ref={current ? keepCurrentInView : undefined}
                type="button"
                data-testid={`picker-cell-${number}`}
                data-state={state}
                aria-label={label}
                aria-current={current ? "step" : undefined}
                tabIndex={current ? 0 : -1}
                onClick={() => props.onGo(index)}
                className="flex h-5 shrink-0 cursor-pointer items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                style={{ width: cell }}
              />
            }
          >
            <span
              className={cn(
                "block w-full rounded-full transition-colors",
                current ? "h-2.5" : state === "tie" ? "h-1.5" : "h-2",
                current && currentRing,
                state === "failed" &&
                  (current ? "bg-destructive inset-ring-foreground" : "bg-destructive"),
                state === "unanswered" &&
                  (current
                    ? "bg-primary/15 inset-ring-primary"
                    : "border border-foreground/60 bg-muted-foreground/15"),
                state === "answered" &&
                  (current ? "bg-primary inset-ring-foreground/65" : "bg-primary/85"),
                state === "tie" &&
                  (current ? "bg-muted-foreground inset-ring-primary" : "bg-muted-foreground"),
              )}
            />
          </TooltipTrigger>
        );
      })}
    </div>
  );
}

function StatusLine(props: {
  readonly status: PicksBatchView["status"];
  readonly open: boolean;
  readonly completing: boolean;
  readonly left: number;
  readonly total: number;
  readonly threadTitle: string;
  readonly unsentDraftNote: boolean;
}) {
  const gt = useGT();
  const text =
    props.status === "answered"
      ? props.total === 1
        ? gt`Sent 1 pick to "${{ thread: props.threadTitle }}".`
        : gt`Sent ${{ count: props.total }} picks to "${{ thread: props.threadTitle }}".`
      : props.status === "cancelled"
        ? gt`These picks were closed.`
        : props.status === "deleted"
          ? gt`You deleted these picks.`
          : !props.open
            ? gt`This connection can't answer picks.`
            : props.completing
              ? null
              : props.left > 0
                ? props.unsentDraftNote
                  ? gt`${{ count: props.left }} left · note saves with your pick`
                  : gt`${{ count: props.left }} left · saved as you go`
                : gt`All ${{ count: props.total }} answered · resumes "${{ thread: props.threadTitle }}"`;
  return text === null ? null : (
    <Tooltip>
      <TooltipTrigger
        render={
          <p className="truncate text-sm text-muted-foreground" data-testid="picker-status">
            {text}
          </p>
        }
      />
      <TooltipPopup>{text}</TooltipPopup>
    </Tooltip>
  );
}

function ForwardButtons(props: {
  /** Ring the send button once when it enables after a pick here. */
  readonly pulse: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: PicksBatchView["threadId"];
  readonly status: PicksBatchView["status"];
  readonly open: boolean;
  readonly completing: boolean;
  readonly complete: boolean;
  readonly compact: boolean;
  readonly sendKey: string;
  readonly onSend: () => void;
}) {
  const gt = useGT();
  const pulseOnMount = useStableCallback((node: HTMLButtonElement | null) => {
    if (node === null || !props.pulse) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    node.animate(
      [{ boxShadow: "0 0 0 0 var(--color-ring)" }, { boxShadow: "0 0 0 8px transparent" }],
      { duration: 700, easing: "ease-out" },
    );
  });
  const openThread = (
    <Button
      variant={props.status === "answered" ? "default" : "outline"}
      className="whitespace-nowrap"
      render={
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: props.environmentId, threadId: props.threadId }}
        />
      }
    >
      {gt`Open thread`}
    </Button>
  );
  if (props.status === "answered") {
    return (
      <>
        {openThread}
        <Button variant="outline" className="whitespace-nowrap" render={<Link to="/picks" />}>
          {gt`Back to Picks`}
        </Button>
      </>
    );
  }
  if (!props.open) return openThread;
  if (props.completing) {
    return (
      <Button disabled className="whitespace-nowrap">
        <Spinner />
        {gt`Sending…`}
      </Button>
    );
  }
  return (
    <Button
      key={props.complete ? "send-ready" : "send-incomplete"}
      ref={props.complete ? pulseOnMount : undefined}
      variant={props.complete ? "default" : "outline"}
      disabled={!props.complete}
      data-testid="picker-submit"
      className="whitespace-nowrap"
      onClick={props.onSend}
    >
      {gt`Send picks`}
      {props.compact ? null : (
        <Kbd variant={props.complete ? "on-primary" : "default"}>{props.sendKey}</Kbd>
      )}
    </Button>
  );
}
