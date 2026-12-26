import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  firstUnanswered,
  movedQuestion,
  nextUnanswered,
  pickerAnswers,
  pickerProgress,
  pickSaveQueue,
  type PickerAnswer,
} from "@t3tools/client-runtime/picks";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { PICK_TIE, type PicksBatchView, type PickViewChoice } from "@t3tools/contracts/picks";
import type { VideoPlayer } from "expo-video";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { usePickBatch, usePickBatchActions } from "../../state/picks";
import {
  canPickInBlink,
  derivePicksViewport,
  firstUnseenOptionNumber,
  fitsSplitStage,
  PICKS_COLORS,
  PICKS_EDGE_PADDING,
  PICKS_PLINTH_FOOTER_HEIGHT,
  type PicksViewportLayout,
} from "./picksLayout";
import { PickLoupeCell, PickMediaStage, type PickVideoSyncState } from "./PickMediaView";
import { PickNoteSheet } from "./PickNoteSheet";

export type PickBatchRouteParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly batchId: string;
};

type PickBatchScreenProps = StaticScreenProps<PickBatchRouteParams>;

const FRAME_STEP_SECONDS = 1 / 24;

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0.0s";
  return `${seconds.toFixed(1)}s`;
}

export function PickBatchScreen(props: PickBatchScreenProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const metrics = useNativeLayoutMetrics();
  const viewport = useMemo(
    () => derivePicksViewport(window.width, window.height, metrics),
    [metrics, window.height, window.width],
  );

  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const batchId = TurnItemId.make(props.route.params.batchId);

  const { view, isLoading, error, refresh } = usePickBatch(environmentId, threadId, batchId);

  if (isLoading && view === null) {
    return (
      <View
        style={[
          styles.screen,
          styles.centered,
          { paddingTop: insets.top, paddingBottom: insets.bottom },
        ]}
      >
        <ActivityIndicator size="large" color={PICKS_COLORS.primary} />
        <Text style={styles.mutedBody}>{gt`Loading picks…`}</Text>
      </View>
    );
  }

  if (view === null) {
    return (
      <View
        style={[
          styles.screen,
          styles.centered,
          { paddingTop: insets.top, paddingBottom: insets.bottom, paddingHorizontal: 24 },
        ]}
      >
        <Text style={styles.errorHeading}>{gt`Couldn't open picks batch`}</Text>
        <Text style={styles.mutedBody}>{error ?? gt`This batch may no longer be available.`}</Text>
        <View style={styles.errorActions}>
          <Pressable accessibilityRole="button" onPress={refresh} style={styles.tonalButton}>
            <Text style={styles.tonalButtonLabel}>{gt`Retry`}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              if (navigation.canGoBack()) navigation.goBack();
            }}
            style={styles.outlinedButton}
          >
            <Text style={styles.outlinedButtonLabel}>{gt`Back`}</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <ActivePickBatch
      key={view.batchId}
      environmentId={environmentId}
      threadId={threadId}
      batchId={batchId}
      view={view}
      viewport={viewport}
      onBack={() => {
        if (navigation.canGoBack()) navigation.goBack();
      }}
    />
  );
}

function ActivePickBatch(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly batchId: TurnItemId;
  readonly view: PicksBatchView;
  readonly viewport: PicksViewportLayout;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { saveAnswer, completeBatch } = usePickBatchActions(
    props.environmentId,
    props.threadId,
    props.batchId,
  );
  const saveQueue = useMemo(
    () =>
      pickSaveQueue({
        environmentId: props.environmentId,
        threadId: props.threadId,
        batchId: props.batchId,
      }),
    [props.batchId, props.environmentId, props.threadId],
  );

  const [savedOverrides, setSavedOverrides] = useState<ReadonlyMap<number, PickerAnswer>>(
    () => new Map(),
  );
  const [noteDrafts, setNoteDrafts] = useState<ReadonlyMap<number, string>>(() => new Map());
  const [questionIndex, setQuestionIndex] = useState<number>(() => {
    const initial = pickerAnswers(props.view, new Map());
    return firstUnanswered(initial) ?? 0;
  });
  const [sentLocal, setSentLocal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [noteSheetOpen, setNoteSheetOpen] = useState(false);
  const [retryRevision, setRetryRevision] = useState(0);

  const [manualBlink, setManualBlink] = useState<boolean | null>(null);
  const [blinkShown, setBlinkShown] = useState(0);
  const [blinkSeen, setBlinkSeen] = useState<ReadonlySet<number>>(() => new Set());
  const [mediaFailed, setMediaFailed] = useState<ReadonlySet<number>>(() => new Set());
  const [blinkBlocked, setBlinkBlocked] = useState(false);
  const failedWritesRef = useRef<
    Map<number, { readonly choice?: PickViewChoice; readonly note?: string }>
  >(new Map());

  const [loupeActive, setLoupeActive] = useState(false);
  const [loupeZoom, setLoupeZoom] = useState<2.5 | 4>(2.5);
  const [loupePos, setLoupePos] = useState({ x: 0.5, y: 0.5 });

  const [videoSync, setVideoSync] = useState<PickVideoSyncState>({
    paused: false,
    halfSpeed: false,
    seekNonce: 0,
    seekTime: null,
  });
  const [videoTime, setVideoTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const scrubbingRef = useRef(false);
  const scrubberWidthRef = useRef(1);
  const playersRef = useRef<Map<number, VideoPlayer>>(new Map());

  const answers = useMemo(
    () => pickerAnswers(props.view, savedOverrides),
    [props.view, savedOverrides],
  );
  const progress = useMemo(() => pickerProgress(answers), [answers]);
  const isCancelled = props.view.status === "cancelled";
  const isDeleted = props.view.status === "deleted";
  const readOnly = props.view.status !== "pending" || sentLocal;
  const locked = readOnly || submitting;
  const question = props.view.questions[questionIndex];
  const currentAnswer = answers[questionIndex];
  const hasVideo = question?.options.some((opt) => opt.mediaKind === "video") ?? false;

  const estimatedStageHeight = Math.max(
    props.viewport.height - insets.top - insets.bottom - 290,
    260,
  );
  const splitFits = useMemo(
    () =>
      question === undefined
        ? true
        : fitsSplitStage({
            optionCount: question.options.length,
            display: question.display,
            viewport: props.viewport,
            stageHeight: estimatedStageHeight,
          }),
    [estimatedStageHeight, props.viewport, question],
  );
  const effectiveBlink = manualBlink ?? !splitFits;

  const choiceLabel = (choice: PickViewChoice | undefined): string => {
    if (choice === undefined) return gt`Unanswered`;
    if (choice === PICK_TIE) return gt`Can't tell`;
    return gt`Option ${{ n: choice + 1 }}`;
  };

  const pendingNoteFlushRef = useRef<{
    readonly questionIndex: number;
    readonly text: string;
  } | null>(null);
  const noteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const enqueuePersist = useCallback(
    (
      qIndex: number,
      payload: { readonly choice?: PickViewChoice; readonly note?: string },
      fields: ReadonlyArray<"choice" | "note">,
      draftRevision?: number,
    ) => {
      void saveQueue
        .enqueue({ questionIndex: qIndex, fields }, () =>
          saveAnswer({ questionIndex: qIndex, ...payload }),
        )
        .then((err) => {
          if (err !== null) {
            failedWritesRef.current.set(qIndex, {
              ...failedWritesRef.current.get(qIndex),
              ...payload,
            });
            setSaveError(err);
          } else {
            const existing = failedWritesRef.current.get(qIndex);
            if (existing !== undefined) {
              const remainingChoice = fields.includes("choice") ? undefined : existing.choice;
              const remainingNote = fields.includes("note") ? undefined : existing.note;
              if (remainingChoice === undefined && remainingNote === undefined) {
                failedWritesRef.current.delete(qIndex);
              } else {
                failedWritesRef.current.set(qIndex, {
                  ...(remainingChoice !== undefined ? { choice: remainingChoice } : {}),
                  ...(remainingNote !== undefined ? { note: remainingNote } : {}),
                });
              }
            }
            if (draftRevision !== undefined) {
              saveQueue.acknowledgeDraftNote(qIndex, draftRevision, payload.note);
            }
          }
        });
    },
    [saveAnswer, saveQueue],
  );

  const flushPendingNote = useCallback(() => {
    if (noteTimerRef.current !== null) {
      clearTimeout(noteTimerRef.current);
      noteTimerRef.current = null;
    }
    const pending = pendingNoteFlushRef.current;
    pendingNoteFlushRef.current = null;
    if (pending === null) return;
    const answerForQuestion = answers[pending.questionIndex];
    if (answerForQuestion === undefined) return;
    const revision = saveQueue.setDraftNote(pending.questionIndex, pending.text);
    enqueuePersist(pending.questionIndex, { note: pending.text }, ["note"], revision);
  }, [answers, enqueuePersist, saveQueue]);

  const selectQuestion = useCallback(
    (nextIndex: number) => {
      flushPendingNote();
      setQuestionIndex(nextIndex);
      setManualBlink(null);
      setBlinkShown(0);
      setBlinkSeen(new Set());
      setMediaFailed(new Set());
      setBlinkBlocked(false);
      setLoupePos({ x: 0.5, y: 0.5 });
      setVideoTime(0);
      setVideoDuration(0);
      setVideoSync({ paused: false, halfSpeed: false, seekNonce: 0, seekTime: 0 });
    },
    [flushPendingNote],
  );

  const handleBlinkSelect = useCallback((idx: number) => {
    setBlinkShown(idx);
    setBlinkBlocked(false);
  }, []);

  const handleMediaReady = useCallback((idx: number, ok: boolean) => {
    if (!ok) {
      setMediaFailed((prev) => {
        if (prev.has(idx)) return prev;
        const next = new Set(prev);
        next.add(idx);
        return next;
      });
      return;
    }
    setMediaFailed((prev) => {
      if (!prev.has(idx)) return prev;
      const next = new Set(prev);
      next.delete(idx);
      return next;
    });
    setBlinkSeen((prev) => {
      if (prev.has(idx)) return prev;
      const next = new Set(prev);
      next.add(idx);
      return next;
    });
  }, []);

  const handleChoose = useCallback(
    (choice: PickViewChoice) => {
      if (locked || noteSheetOpen || question === undefined) return;
      if (
        !canPickInBlink({
          flipping: effectiveBlink,
          hasAnswer: currentAnswer !== undefined,
          seenCount: blinkSeen.size,
          optionCount: question.options.length,
        })
      ) {
        setBlinkBlocked(true);
        return;
      }
      setBlinkBlocked(false);
      setSaveError(null);
      const qIndex = questionIndex;
      if (pendingNoteFlushRef.current?.questionIndex === qIndex) {
        if (noteTimerRef.current !== null) {
          clearTimeout(noteTimerRef.current);
          noteTimerRef.current = null;
        }
        pendingNoteFlushRef.current = null;
      }
      const currentNote = noteDrafts.get(qIndex) ?? currentAnswer?.note;
      const includeNote =
        currentAnswer === undefined && currentNote !== undefined && currentNote.length > 0;
      setSavedOverrides((prev) => {
        const next = new Map(prev);
        next.set(qIndex, {
          choice,
          ...(currentNote !== undefined && currentNote.length > 0 ? { note: currentNote } : {}),
        });
        return next;
      });
      const payload = includeNote ? { choice, note: currentNote } : { choice };
      const fields: ReadonlyArray<"choice" | "note"> = includeNote
        ? ["choice", "note"]
        : ["choice"];
      const revision = includeNote ? saveQueue.setDraftNote(qIndex, currentNote) : undefined;
      enqueuePersist(qIndex, payload, fields, revision);
    },
    [
      blinkSeen.size,
      currentAnswer,
      effectiveBlink,
      enqueuePersist,
      locked,
      noteDrafts,
      noteSheetOpen,
      question,
      questionIndex,
      saveQueue,
    ],
  );

  const handleNoteChange = useCallback(
    (text: string) => {
      if (locked) return;
      const qIndex = questionIndex;
      setNoteDrafts((prev) => {
        const next = new Map(prev);
        next.set(qIndex, text);
        return next;
      });
      const revision = saveQueue.setDraftNote(qIndex, text);
      if (currentAnswer !== undefined) {
        setSavedOverrides((prev) => {
          const next = new Map(prev);
          next.set(qIndex, {
            choice: currentAnswer.choice,
            ...(text.length > 0 ? { note: text } : {}),
          });
          return next;
        });
        pendingNoteFlushRef.current = { questionIndex: qIndex, text };
        if (noteTimerRef.current !== null) clearTimeout(noteTimerRef.current);
        noteTimerRef.current = setTimeout(() => {
          pendingNoteFlushRef.current = null;
          noteTimerRef.current = null;
          enqueuePersist(qIndex, { note: text }, ["note"], revision);
        }, 350);
      }
    },
    [currentAnswer, enqueuePersist, locked, questionIndex, saveQueue],
  );

  const handleRetry = useCallback(() => {
    setSaveError(null);
    setSubmitError(null);
    setMediaFailed(new Set());
    setRetryRevision((r) => r + 1);
    const pendingFailed = [...failedWritesRef.current.entries()];
    failedWritesRef.current.clear();
    for (const [qIndex, payload] of pendingFailed) {
      const fields: Array<"choice" | "note"> = [];
      if (payload.choice !== undefined) fields.push("choice");
      if (payload.note !== undefined) fields.push("note");
      if (fields.length > 0) {
        enqueuePersist(qIndex, payload, fields);
      }
    }
  }, [enqueuePersist]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes any pending note timer on unmount
  useEffect(
    () => () => {
      if (noteTimerRef.current !== null) {
        clearTimeout(noteTimerRef.current);
        noteTimerRef.current = null;
      }
    },
    [],
  );

  const handleSend = useCallback(async () => {
    if (locked || noteSheetOpen || !progress.complete) return;
    flushPendingNote();
    setSubmitting(true);
    setSubmitError(null);
    const outcome = await saveQueue.finish(() => completeBatch());
    setSubmitting(false);
    if (outcome._tag === "Unsaved") {
      setSubmitError(gt`Some answers could not be saved. Retry before sending.`);
      return;
    }
    if (outcome.result !== null) {
      setSubmitError(outcome.result);
      return;
    }
    setSentLocal(true);
  }, [completeBatch, flushPendingNote, gt, locked, noteSheetOpen, progress.complete, saveQueue]);

  const handleVideoRegister = useCallback((idx: number, player: VideoPlayer | null) => {
    if (player === null) {
      playersRef.current.delete(idx);
    } else {
      playersRef.current.set(idx, player);
    }
  }, []);

  const handleVideoProgress = useCallback(
    (idx: number, currentTime: number, duration: number) => {
      const leader = effectiveBlink ? blinkShown : 0;
      if (idx !== leader || scrubbingRef.current) return;
      setVideoTime(currentTime);
      if (duration > 0) setVideoDuration(duration);
    },
    [blinkShown, effectiveBlink],
  );

  const seekAllVideos = useCallback(
    (targetSeconds: number, pause = false) => {
      const clamped = Math.max(
        0,
        videoDuration > 0 ? Math.min(targetSeconds, videoDuration) : targetSeconds,
      );
      setVideoTime(clamped);
      setVideoSync((prev) => ({
        ...prev,
        paused: pause ? true : prev.paused,
        seekNonce: prev.seekNonce + 1,
        seekTime: clamped,
      }));
    },
    [videoDuration],
  );

  const currentNoteText = noteDrafts.get(questionIndex) ?? currentAnswer?.note ?? "";
  const nextBlankIndex = nextUnanswered(answers, questionIndex);
  const unseenNumber =
    question === undefined ? null : firstUnseenOptionNumber(blinkSeen, question.options.length);

  if (question === undefined) return null;

  const sizeChip =
    question.display === undefined
      ? null
      : question.display.pixelated
        ? gt`${{ w: question.display.width }}×${{ h: question.display.height }} px · crisp`
        : gt`${{ w: question.display.width }}×${{ h: question.display.height }} px`;
  const loupeCellSize = props.viewport.hasHingeSplit ? 156 : 124;

  const computeCardBox = (): { readonly width: number; readonly height: number } => {
    if (effectiveBlink) {
      const w = props.viewport.leftWidth - 28;
      const h = Math.min(estimatedStageHeight - PICKS_PLINTH_FOOTER_HEIGHT - 28, 380);
      return { width: Math.max(w, 160), height: Math.max(h, 160) };
    }
    if (props.viewport.hasHingeSplit) {
      const paneW = Math.min(props.viewport.leftWidth, props.viewport.rightWidth) - 28;
      const rows = question.options.length > 2 ? 2 : 1;
      const h =
        Math.floor((estimatedStageHeight - (rows - 1) * 12) / rows) -
        PICKS_PLINTH_FOOTER_HEIGHT -
        24;
      return { width: Math.max(paneW, 140), height: Math.max(Math.min(h, 340), 120) };
    }
    if (question.options.length <= 2) {
      const w = props.viewport.leftWidth - 28;
      const h = Math.floor((estimatedStageHeight - 12) / 2) - PICKS_PLINTH_FOOTER_HEIGHT - 24;
      return { width: Math.max(w, 140), height: Math.max(Math.min(h, 240), 120) };
    }
    const w = Math.floor((props.viewport.leftWidth - 12) / 2) - 28;
    const h = Math.floor((estimatedStageHeight - 12) / 2) - PICKS_PLINTH_FOOTER_HEIGHT - 24;
    return { width: Math.max(w, 110), height: Math.max(Math.min(h, 190), 100) };
  };

  const cardBox = computeCardBox();
  const displayedW = question.display
    ? Math.min(question.display.width, cardBox.width)
    : cardBox.width;
  const displayedH = question.display
    ? Math.min(question.display.height, cardBox.height)
    : cardBox.height;

  const renderPlinthCard = (optionIndex: number, showFooterRadio = true) => {
    const option = question.options[optionIndex];
    if (option === undefined) return null;
    const selected = currentAnswer?.choice === optionIndex;
    return (
      <View
        key={`${questionIndex}-${option.attachmentId}`}
        style={[
          styles.plinthCard,
          selected ? styles.plinthCardSelected : styles.plinthCardUnselected,
        ]}
      >
        <PickMediaStage
          environmentId={props.environmentId}
          option={option}
          optionIndex={optionIndex}
          display={question.display}
          retryRevision={retryRevision}
          boxWidth={cardBox.width}
          boxHeight={cardBox.height}
          loupeActive={loupeActive}
          loupeZoom={loupeZoom}
          loupeX={loupePos.x}
          loupeY={loupePos.y}
          loupeCellSize={loupeCellSize}
          onLoupeMove={(x, y) => setLoupePos({ x, y })}
          videoSync={videoSync}
          onMediaReady={handleMediaReady}
          onVideoRegister={handleVideoRegister}
          onVideoProgress={handleVideoProgress}
        />
        {showFooterRadio ? (
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked: selected, disabled: locked }}
            accessibilityLabel={gt`Option ${{ n: optionIndex + 1 }}`}
            disabled={locked}
            onPress={() => handleChoose(optionIndex)}
            style={styles.plinthFooter}
          >
            <View style={[styles.radioOuter, selected && styles.radioOuterSelected]}>
              {selected ? <View style={styles.radioInner} /> : null}
            </View>
            <Text style={styles.plinthLabel}>{gt`Option ${{ n: optionIndex + 1 }}`}</Text>
            {selected ? <Text style={styles.selectedTag}>{gt`Selected`}</Text> : null}
          </Pressable>
        ) : (
          <View style={styles.plinthFooter}>
            <Text style={styles.plinthLabel}>{gt`Showing Option ${{ n: optionIndex + 1 }}`}</Text>
            <Text style={styles.plinthHint}>
              {gt`${{ seen: blinkSeen.size }} / ${{ total: question.options.length }} seen`}
            </Text>
          </View>
        )}
      </View>
    );
  };

  const renderProgressStrip = () => {
    const total = props.view.questions.length;
    const renderSegment = (idx: number) => {
      const q = props.view.questions[idx];
      const segKey = q ? `${idx}-${q.prompt}` : `q-${idx}`;
      const answered = answers[idx] !== undefined;
      const current = idx === questionIndex;
      return (
        <Pressable
          key={segKey}
          accessibilityRole="button"
          accessibilityLabel={
            answered
              ? gt`Question ${{ n: idx + 1 }}, answered`
              : gt`Question ${{ n: idx + 1 }}, unanswered`
          }
          onPress={() => selectQuestion(idx)}
          style={styles.progressTouchTarget}
        >
          <View style={styles.progressBarWrap}>
            <View
              style={[
                styles.progressPill,
                answered ? styles.progressPillAnswered : styles.progressPillUnanswered,
                current ? styles.progressPillCurrent : null,
              ]}
            />
            {current ? <View style={styles.progressUnderline} /> : null}
          </View>
        </Pressable>
      );
    };

    if (total > 8) {
      return (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.progressScrollContent}
        >
          {Array.from({ length: total }, (_, i) => (
            <View
              key={
                props.view.questions[i]?.prompt
                  ? `${i}-${props.view.questions[i]?.prompt}`
                  : `qs-${i}`
              }
              style={styles.progressScrollItem}
            >
              {renderSegment(i)}
            </View>
          ))}
        </ScrollView>
      );
    }

    if (props.viewport.hasHingeSplit && total >= 2) {
      const splitAt = Math.ceil(total / 2);
      return (
        <View style={styles.hingeRow}>
          <View style={[styles.progressHalf, { width: props.viewport.leftWidth }]}>
            {Array.from({ length: splitAt }, (_, i) => renderSegment(i))}
          </View>
          <View style={{ width: props.viewport.hingeWidth }} />
          <View style={[styles.progressHalf, { width: props.viewport.rightWidth }]}>
            {Array.from({ length: total - splitAt }, (_, i) => renderSegment(splitAt + i))}
          </View>
        </View>
      );
    }

    return (
      <View style={styles.progressSingleRow}>
        {Array.from({ length: total }, (_, i) => renderSegment(i))}
      </View>
    );
  };

  return (
    <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <View style={styles.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Back to picks`}
          onPress={props.onBack}
          style={styles.iconButton48}
        >
          <Text style={styles.iconGlyph}>←</Text>
        </Pressable>

        <View style={styles.topBarTitleWrap}>
          <Text style={styles.topBarTitle} numberOfLines={1}>
            {props.view.title}
          </Text>
          <Text style={styles.topBarSubtitle} numberOfLines={1}>
            {gt`Q${{ current: questionIndex + 1 }} of ${{ total: props.view.questions.length }} · ${{ answered: progress.answered }}/${{ total: props.view.questions.length }} answered`}
          </Text>
        </View>

        <View
          style={[styles.statusBadge, readOnly ? styles.statusBadgeSent : styles.statusBadgeDraft]}
        >
          <Text style={[styles.statusBadgeText, readOnly ? styles.statusBadgeTextSent : null]}>
            {isDeleted
              ? gt`Deleted`
              : isCancelled
                ? gt`Cancelled`
                : readOnly
                  ? gt`Sent`
                  : gt`Not sent`}
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Toggle Blink compare`}
          accessibilityState={{ selected: effectiveBlink }}
          onPress={() => setManualBlink((prev) => !(prev ?? !splitFits))}
          style={[styles.toggleChip48, effectiveBlink && styles.toggleChipActive]}
        >
          <Text style={[styles.toggleChipLabel, effectiveBlink && styles.toggleChipLabelActive]}>
            {gt`Blink`}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Toggle Detail Loupe`}
          accessibilityState={{ selected: loupeActive }}
          onPress={() => setLoupeActive((prev) => !prev)}
          style={[styles.toggleChip48, loupeActive && styles.toggleChipActive]}
        >
          <Text style={[styles.toggleChipLabel, loupeActive && styles.toggleChipLabelActive]}>
            {gt`Loupe`}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.stageScroll}
        contentContainerStyle={styles.stageScrollContent}
        bounces={false}
      >
        <View style={styles.promptBand}>
          <View style={styles.promptTopRow}>
            <Text style={styles.promptText}>{question.prompt}</Text>
            {sizeChip !== null ? (
              <View style={styles.metaChip}>
                <Text style={styles.metaChipText}>{sizeChip}</Text>
              </View>
            ) : null}
          </View>
          {question.guidance ? <Text style={styles.guidanceText}>{question.guidance}</Text> : null}
          {blinkBlocked && unseenNumber !== null ? (
            <View style={styles.warningChip}>
              <Text style={styles.warningChipText}>
                {gt`See option ${{ n: unseenNumber }} before picking`}
              </Text>
            </View>
          ) : null}
          {saveError !== null || submitError !== null || mediaFailed.size > 0 ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>
                {submitError ??
                  saveError ??
                  gt`Couldn't load option ${{ n: ([...mediaFailed][0] ?? 0) + 1 }}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={handleRetry}
                style={styles.retryInline}
              >
                <Text style={styles.retryInlineText}>{gt`Retry`}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {effectiveBlink ? (
          props.viewport.hasHingeSplit ? (
            <View style={styles.hingeRow}>
              <View style={{ width: props.viewport.leftWidth }}>
                {renderPlinthCard(blinkShown, false)}
              </View>
              <View style={{ width: props.viewport.hingeWidth }} />
              <View style={[styles.blinkRightPane, { width: props.viewport.rightWidth }]}>
                <Text style={styles.sectionLabel}>{gt`Inspect option`}</Text>
                <View style={styles.blinkSegmented}>
                  {question.options.map((opt, idx) => {
                    const active = idx === blinkShown;
                    const seen = blinkSeen.has(idx);
                    return (
                      <Pressable
                        key={opt.attachmentId}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => handleBlinkSelect(idx)}
                        style={[styles.blinkSegBtn, active && styles.blinkSegBtnActive]}
                      >
                        <Text style={[styles.blinkSegText, active && styles.blinkSegTextActive]}>
                          {seen ? gt`Option ${{ n: idx + 1 }} ✓` : gt`Option ${{ n: idx + 1 }}`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <Text style={[styles.sectionLabel, { marginTop: 12 }]}>{gt`Your pick`}</Text>
                <View style={styles.blinkRadioList}>
                  {question.options.map((opt, idx) => {
                    const selected = currentAnswer?.choice === idx;
                    return (
                      <Pressable
                        key={opt.attachmentId}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: readOnly }}
                        disabled={readOnly}
                        onPress={() => handleChoose(idx)}
                        style={[styles.blinkRadioRow, selected && styles.blinkRadioRowSelected]}
                      >
                        <View style={[styles.radioOuter, selected && styles.radioOuterSelected]}>
                          {selected ? <View style={styles.radioInner} /> : null}
                        </View>
                        <Text style={styles.plinthLabel}>{gt`Option ${{ n: idx + 1 }}`}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>
          ) : (
            <View style={styles.compactStageStack}>
              {renderPlinthCard(blinkShown, true)}
              <View style={styles.blinkSegmented}>
                {question.options.map((opt, idx) => {
                  const active = idx === blinkShown;
                  const seen = blinkSeen.has(idx);
                  return (
                    <Pressable
                      key={opt.attachmentId}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => handleBlinkSelect(idx)}
                      style={[styles.blinkSegBtn, active && styles.blinkSegBtnActive]}
                    >
                      <Text style={[styles.blinkSegText, active && styles.blinkSegTextActive]}>
                        {seen ? gt`Option ${{ n: idx + 1 }} ✓` : gt`Option ${{ n: idx + 1 }}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )
        ) : props.viewport.hasHingeSplit ? (
          <View style={styles.hingeRow}>
            <View style={[styles.hingeColumn, { width: props.viewport.leftWidth }]}>
              {question.options
                .map((_, i) => i)
                .filter((i) => i % 2 === 0)
                .map((i) => renderPlinthCard(i, true))}
            </View>
            <View style={{ width: props.viewport.hingeWidth }} />
            <View style={[styles.hingeColumn, { width: props.viewport.rightWidth }]}>
              {question.options
                .map((_, i) => i)
                .filter((i) => i % 2 === 1)
                .map((i) => renderPlinthCard(i, true))}
            </View>
          </View>
        ) : question.options.length <= 2 ? (
          <View style={styles.compactStageStack}>
            {question.options.map((_, i) => renderPlinthCard(i, true))}
          </View>
        ) : (
          <View style={styles.compactGrid}>
            {question.options.map((opt, i) => (
              <View
                key={opt.attachmentId}
                style={{ width: Math.floor((props.viewport.leftWidth - 12) / 2) }}
              >
                {renderPlinthCard(i, true)}
              </View>
            ))}
          </View>
        )}

        {loupeActive ? (
          <View style={styles.loupePanel}>
            <View style={styles.loupeHeader}>
              <Text style={styles.sectionLabel}>{gt`Detail loupe · drag on plate to pan`}</Text>
              <View style={styles.zoomChips}>
                {([2.5, 4] as const).map((z) => (
                  <Pressable
                    key={z}
                    accessibilityRole="button"
                    accessibilityState={{ selected: loupeZoom === z }}
                    onPress={() => setLoupeZoom(z)}
                    style={[styles.zoomChip, loupeZoom === z && styles.zoomChipActive]}
                  >
                    <Text
                      style={[styles.zoomChipText, loupeZoom === z && styles.zoomChipTextActive]}
                    >
                      {z}×
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            {props.viewport.hasHingeSplit ? (
              <View style={styles.hingeRow}>
                <View style={[styles.loupeHalf, { width: props.viewport.leftWidth }]}>
                  {question.options
                    .slice(0, Math.ceil(question.options.length / 2))
                    .map((opt, idx) => (
                      <PickLoupeCell
                        key={opt.attachmentId}
                        environmentId={props.environmentId}
                        option={opt}
                        optionIndex={idx}
                        retryRevision={retryRevision}
                        zoom={loupeZoom}
                        loupeX={loupePos.x}
                        loupeY={loupePos.y}
                        displayedWidth={displayedW}
                        displayedHeight={displayedH}
                        cellSize={loupeCellSize}
                        pixelated={Boolean(question.display?.pixelated)}
                        selected={currentAnswer?.choice === idx}
                      />
                    ))}
                </View>
                <View style={{ width: props.viewport.hingeWidth }} />
                <View style={[styles.loupeHalf, { width: props.viewport.rightWidth }]}>
                  {question.options
                    .slice(Math.ceil(question.options.length / 2))
                    .map((opt, offset) => {
                      const idx = Math.ceil(question.options.length / 2) + offset;
                      return (
                        <PickLoupeCell
                          key={opt.attachmentId}
                          environmentId={props.environmentId}
                          option={opt}
                          optionIndex={idx}
                          retryRevision={retryRevision}
                          zoom={loupeZoom}
                          loupeX={loupePos.x}
                          loupeY={loupePos.y}
                          displayedWidth={displayedW}
                          displayedHeight={displayedH}
                          cellSize={loupeCellSize}
                          pixelated={Boolean(question.display?.pixelated)}
                          selected={currentAnswer?.choice === idx}
                        />
                      );
                    })}
                </View>
              </View>
            ) : (
              <View style={styles.loupeRowCompact}>
                {question.options.map((opt, idx) => (
                  <PickLoupeCell
                    key={opt.attachmentId}
                    environmentId={props.environmentId}
                    option={opt}
                    optionIndex={idx}
                    retryRevision={retryRevision}
                    zoom={loupeZoom}
                    loupeX={loupePos.x}
                    loupeY={loupePos.y}
                    displayedWidth={displayedW}
                    displayedHeight={displayedH}
                    cellSize={loupeCellSize}
                    pixelated={Boolean(question.display?.pixelated)}
                    selected={currentAnswer?.choice === idx}
                  />
                ))}
              </View>
            )}
          </View>
        ) : null}

        {hasVideo ? (
          <View style={styles.transportCard}>
            <View
              style={props.viewport.hasHingeSplit ? styles.hingeRow : styles.transportCompactStack}
            >
              <View
                style={[
                  styles.transportButtons,
                  props.viewport.hasHingeSplit ? { width: props.viewport.leftWidth - 24 } : null,
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={videoSync.paused ? gt`Play all` : gt`Pause all`}
                  onPress={() => setVideoSync((p) => ({ ...p, paused: !p.paused }))}
                  style={styles.transportBtn}
                >
                  <Text style={styles.transportBtnText}>
                    {videoSync.paused ? gt`Play` : gt`Pause`}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Replay all`}
                  onPress={() => seekAllVideos(0, false)}
                  style={styles.transportBtn}
                >
                  <Text style={styles.transportBtnText}>{gt`Replay`}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Toggle half speed`}
                  accessibilityState={{ selected: videoSync.halfSpeed }}
                  onPress={() => setVideoSync((p) => ({ ...p, halfSpeed: !p.halfSpeed }))}
                  style={[styles.transportBtn, videoSync.halfSpeed && styles.transportBtnActive]}
                >
                  <Text
                    style={[
                      styles.transportBtnText,
                      videoSync.halfSpeed && styles.transportBtnTextActive,
                    ]}
                  >
                    0.5×
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Step back one frame`}
                  onPress={() => seekAllVideos(videoTime - FRAME_STEP_SECONDS, true)}
                  style={styles.transportBtn}
                >
                  <Text style={styles.transportBtnText}>-1f</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Step forward one frame`}
                  onPress={() => seekAllVideos(videoTime + FRAME_STEP_SECONDS, true)}
                  style={styles.transportBtn}
                >
                  <Text style={styles.transportBtnText}>+1f</Text>
                </Pressable>
              </View>

              {props.viewport.hasHingeSplit ? (
                <View style={{ width: props.viewport.hingeWidth }} />
              ) : null}

              <View
                style={[
                  styles.scrubberRow,
                  props.viewport.hasHingeSplit ? { width: props.viewport.rightWidth - 24 } : null,
                ]}
              >
                <View
                  accessibilityRole="adjustable"
                  accessibilityLabel={gt`Video timeline scrubber`}
                  onLayout={(e) => {
                    scrubberWidthRef.current = Math.max(e.nativeEvent.layout.width, 1);
                  }}
                  onStartShouldSetResponder={() => true}
                  onMoveShouldSetResponder={() => true}
                  onResponderGrant={(e) => {
                    scrubbingRef.current = true;
                    const ratio = Math.min(
                      Math.max(e.nativeEvent.locationX / scrubberWidthRef.current, 0),
                      1,
                    );
                    if (videoDuration > 0) seekAllVideos(ratio * videoDuration, false);
                  }}
                  onResponderMove={(e) => {
                    const ratio = Math.min(
                      Math.max(e.nativeEvent.locationX / scrubberWidthRef.current, 0),
                      1,
                    );
                    if (videoDuration > 0) seekAllVideos(ratio * videoDuration, false);
                  }}
                  onResponderRelease={() => {
                    scrubbingRef.current = false;
                  }}
                  onResponderTerminate={() => {
                    scrubbingRef.current = false;
                  }}
                  style={styles.scrubberTrackTouch}
                >
                  <View style={styles.scrubberTrack}>
                    <View
                      style={[
                        styles.scrubberFill,
                        {
                          width: `${
                            videoDuration > 0
                              ? Math.min(Math.max((videoTime / videoDuration) * 100, 0), 100)
                              : 0
                          }%`,
                        },
                      ]}
                    />
                  </View>
                </View>
                <Text style={styles.timecodeText}>
                  {formatTime(videoTime)} / {formatTime(videoDuration)}
                </Text>
              </View>
            </View>
          </View>
        ) : null}
      </ScrollView>

      <View style={styles.progressSection}>
        {renderProgressStrip()}
        {nextBlankIndex !== null && !readOnly ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => selectQuestion(nextBlankIndex)}
            style={styles.nextBlankChip}
          >
            <Text style={styles.nextBlankText}>
              {gt`Next blank (Q${{ n: nextBlankIndex + 1 }})`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.bottomBar}>
        <View style={styles.bottomLeftGroup}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Previous question`}
            disabled={questionIndex === 0}
            onPress={() =>
              selectQuestion(movedQuestion(questionIndex, -1, props.view.questions.length))
            }
            style={[styles.iconButton48, questionIndex === 0 && styles.disabledControl]}
          >
            <Text style={styles.iconGlyph}>‹</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Next question`}
            disabled={questionIndex >= props.view.questions.length - 1}
            onPress={() =>
              selectQuestion(movedQuestion(questionIndex, 1, props.view.questions.length))
            }
            style={[
              styles.iconButton48,
              questionIndex >= props.view.questions.length - 1 && styles.disabledControl,
            ]}
          >
            <Text style={styles.iconGlyph}>›</Text>
          </Pressable>

          {props.view.allowTie ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                selected: currentAnswer?.choice === PICK_TIE,
                disabled: readOnly,
              }}
              disabled={readOnly}
              onPress={() => handleChoose(PICK_TIE)}
              style={[
                styles.actionChip48,
                currentAnswer?.choice === PICK_TIE && styles.actionChipSelected,
                readOnly && styles.disabledControl,
              ]}
            >
              <Text
                style={[
                  styles.actionChipText,
                  currentAnswer?.choice === PICK_TIE && styles.actionChipTextSelected,
                ]}
              >
                {gt`Can't tell`}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Rationale note`}
            onPress={() => setNoteSheetOpen(true)}
            style={[
              styles.actionChip48,
              currentNoteText.trim().length > 0 && styles.actionChipHasNote,
            ]}
          >
            <Text style={styles.actionChipText}>
              {currentNoteText.trim().length > 0 ? gt`Note •` : gt`Note`}
            </Text>
          </Pressable>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: readOnly || !progress.complete || submitting }}
          disabled={readOnly || !progress.complete || submitting}
          onPress={() => void handleSend()}
          style={[
            styles.sendButton,
            (readOnly || !progress.complete || submitting) && styles.sendButtonDisabled,
          ]}
        >
          <Text
            style={[
              styles.sendButtonLabel,
              (readOnly || !progress.complete || submitting) && styles.sendButtonLabelDisabled,
            ]}
          >
            {isDeleted
              ? gt`Deleted`
              : isCancelled
                ? gt`Cancelled`
                : readOnly
                  ? gt`Sent`
                  : submitting
                    ? gt`Sending…`
                    : gt`Send picks`}
          </Text>
        </Pressable>
      </View>

      <PickNoteSheet
        open={noteSheetOpen}
        questionNumber={questionIndex + 1}
        prompt={`${question.prompt} (${choiceLabel(currentAnswer?.choice)})`}
        value={currentNoteText}
        readOnly={locked}
        viewport={props.viewport}
        onChangeText={handleNoteChange}
        onClose={() => {
          flushPendingNote();
          setNoteSheetOpen(false);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: PICKS_COLORS.darkroom,
  },
  centered: {
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
  },
  errorHeading: {
    color: PICKS_COLORS.onSurface,
    fontSize: 18,
    fontWeight: "600",
  },
  mutedBody: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 14,
    textAlign: "center",
  },
  errorActions: {
    flexDirection: "row",
    gap: 12,
    marginTop: 8,
  },
  tonalButton: {
    minHeight: 48,
    paddingHorizontal: 20,
    borderRadius: 24,
    backgroundColor: PICKS_COLORS.primaryContainer,
    alignItems: "center",
    justifyContent: "center",
  },
  tonalButtonLabel: {
    color: PICKS_COLORS.onPrimaryContainer,
    fontSize: 14,
    fontWeight: "600",
  },
  outlinedButton: {
    minHeight: 48,
    paddingHorizontal: 20,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outline,
    alignItems: "center",
    justifyContent: "center",
  },
  outlinedButtonLabel: {
    color: PICKS_COLORS.onSurface,
    fontSize: 14,
    fontWeight: "600",
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: PICKS_COLORS.chrome,
    paddingHorizontal: 8,
    minHeight: 56,
    gap: 6,
    borderBottomWidth: 1,
    borderBottomColor: PICKS_COLORS.outlineVariant,
  },
  iconButton48: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  iconGlyph: {
    color: PICKS_COLORS.onSurface,
    fontSize: 20,
    fontWeight: "600",
  },
  topBarTitleWrap: {
    flex: 1,
    minWidth: 0,
  },
  topBarTitle: {
    color: PICKS_COLORS.onSurface,
    fontSize: 16,
    fontWeight: "600",
  },
  topBarSubtitle: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  statusBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  statusBadgeDraft: {
    backgroundColor: PICKS_COLORS.surfaceContainerHigh,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  statusBadgeSent: {
    backgroundColor: PICKS_COLORS.primaryContainer,
  },
  statusBadgeText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 11,
    fontWeight: "600",
  },
  statusBadgeTextSent: {
    color: PICKS_COLORS.onPrimaryContainer,
  },
  toggleChip48: {
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  toggleChipActive: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
    borderColor: PICKS_COLORS.primary,
  },
  toggleChipLabel: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontWeight: "600",
  },
  toggleChipLabelActive: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  stageScroll: {
    flex: 1,
  },
  stageScrollContent: {
    paddingHorizontal: PICKS_EDGE_PADDING,
    paddingVertical: 12,
    gap: 12,
  },
  promptBand: {
    gap: 6,
  },
  promptTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  promptText: {
    flex: 1,
    color: PICKS_COLORS.onSurface,
    fontSize: 16,
    fontWeight: "600",
    lineHeight: 22,
  },
  metaChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: PICKS_COLORS.plinth,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  metaChipText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  guidanceText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 13,
    lineHeight: 18,
  },
  warningChip: {
    alignSelf: "flex-start",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 10,
    backgroundColor: PICKS_COLORS.warningSurface,
  },
  warningChipText: {
    color: PICKS_COLORS.warningText,
    fontSize: 12,
    fontWeight: "600",
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    backgroundColor: PICKS_COLORS.errorContainer,
    gap: 10,
  },
  errorBannerText: {
    flex: 1,
    color: PICKS_COLORS.onErrorContainer,
    fontSize: 12,
  },
  retryInline: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 18,
    backgroundColor: PICKS_COLORS.error,
    alignItems: "center",
    justifyContent: "center",
  },
  retryInlineText: {
    color: PICKS_COLORS.onError,
    fontSize: 12,
    fontWeight: "600",
  },
  hingeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  hingeColumn: {
    gap: 12,
  },
  compactStageStack: {
    gap: 12,
  },
  compactGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  plinthCard: {
    borderRadius: 16,
    overflow: "hidden",
    backgroundColor: PICKS_COLORS.plinth,
    borderWidth: 2,
  },
  plinthCardUnselected: {
    borderColor: PICKS_COLORS.outlineVariant,
  },
  plinthCardSelected: {
    borderColor: PICKS_COLORS.primary,
  },
  plinthFooter: {
    minHeight: 48,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: PICKS_COLORS.plinth,
    borderTopWidth: 1,
    borderTopColor: PICKS_COLORS.outlineVariant,
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: PICKS_COLORS.outline,
    alignItems: "center",
    justifyContent: "center",
  },
  radioOuterSelected: {
    borderColor: PICKS_COLORS.primary,
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: PICKS_COLORS.primary,
  },
  plinthLabel: {
    color: PICKS_COLORS.onSurface,
    fontSize: 14,
    fontWeight: "600",
    flex: 1,
  },
  plinthHint: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
  },
  selectedTag: {
    color: PICKS_COLORS.primary,
    fontSize: 12,
    fontWeight: "600",
  },
  blinkRightPane: {
    gap: 10,
    paddingTop: 4,
  },
  sectionLabel: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  blinkSegmented: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  blinkSegBtn: {
    flex: 1,
    minWidth: 96,
    minHeight: 48,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    backgroundColor: PICKS_COLORS.plinth,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  blinkSegBtnActive: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
    borderColor: PICKS_COLORS.primary,
  },
  blinkSegText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 13,
    fontWeight: "600",
  },
  blinkSegTextActive: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  blinkRadioList: {
    gap: 8,
  },
  blinkRadioRow: {
    minHeight: 48,
    borderRadius: 14,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: PICKS_COLORS.plinth,
    borderWidth: 1.5,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  blinkRadioRowSelected: {
    borderColor: PICKS_COLORS.primary,
  },
  loupePanel: {
    backgroundColor: PICKS_COLORS.plinth,
    borderRadius: 16,
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  loupeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  zoomChips: {
    flexDirection: "row",
    gap: 6,
  },
  zoomChip: {
    minWidth: 48,
    minHeight: 36,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  zoomChipActive: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
    borderColor: PICKS_COLORS.primary,
  },
  zoomChipText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontWeight: "600",
  },
  zoomChipTextActive: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  loupeHalf: {
    flexDirection: "row",
    justifyContent: "space-around",
    gap: 10,
  },
  loupeRowCompact: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-around",
    gap: 10,
  },
  transportCard: {
    backgroundColor: PICKS_COLORS.plinth,
    borderRadius: 16,
    padding: 12,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  transportCompactStack: {
    gap: 10,
  },
  transportButtons: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  transportBtn: {
    minHeight: 44,
    minWidth: 52,
    paddingHorizontal: 10,
    borderRadius: 12,
    backgroundColor: PICKS_COLORS.surfaceContainerHigh,
    alignItems: "center",
    justifyContent: "center",
  },
  transportBtnActive: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
  },
  transportBtnText: {
    color: PICKS_COLORS.onSurface,
    fontSize: 12,
    fontWeight: "600",
  },
  transportBtnTextActive: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  scrubberRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
  },
  scrubberTrackTouch: {
    flex: 1,
    minHeight: 44,
    justifyContent: "center",
  },
  scrubberTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: PICKS_COLORS.outlineVariant,
    overflow: "hidden",
  },
  scrubberFill: {
    height: 6,
    backgroundColor: PICKS_COLORS.primary,
  },
  timecodeText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  progressSection: {
    backgroundColor: PICKS_COLORS.chrome,
    paddingHorizontal: PICKS_EDGE_PADDING,
    paddingTop: 4,
    paddingBottom: 2,
    borderTopWidth: 1,
    borderTopColor: PICKS_COLORS.outlineVariant,
    gap: 4,
  },
  progressSingleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  progressScrollContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 8,
  },
  progressScrollItem: {
    minWidth: 36,
  },
  progressHalf: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  progressTouchTarget: {
    flex: 1,
    minHeight: 48,
    justifyContent: "center",
  },
  progressBarWrap: {
    alignItems: "stretch",
    gap: 4,
  },
  progressPill: {
    height: 8,
    borderRadius: 4,
  },
  progressPillUnanswered: {
    backgroundColor: "transparent",
    borderWidth: 1.5,
    borderColor: PICKS_COLORS.outline,
  },
  progressPillAnswered: {
    backgroundColor: PICKS_COLORS.primary,
  },
  progressPillCurrent: {
    height: 11,
  },
  progressUnderline: {
    height: 2,
    borderRadius: 1,
    backgroundColor: PICKS_COLORS.onSurface,
  },
  nextBlankChip: {
    alignSelf: "flex-end",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
  },
  nextBlankText: {
    color: PICKS_COLORS.primary,
    fontSize: 12,
    fontWeight: "600",
  },
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: PICKS_COLORS.chrome,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  bottomLeftGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexWrap: "wrap",
    flex: 1,
  },
  actionChip48: {
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    backgroundColor: PICKS_COLORS.plinth,
    alignItems: "center",
    justifyContent: "center",
  },
  actionChipSelected: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
    borderColor: PICKS_COLORS.primary,
  },
  actionChipHasNote: {
    borderColor: PICKS_COLORS.primary,
  },
  actionChipText: {
    color: PICKS_COLORS.onSurface,
    fontSize: 13,
    fontWeight: "600",
  },
  actionChipTextSelected: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  sendButton: {
    minHeight: 48,
    paddingHorizontal: 20,
    borderRadius: 24,
    backgroundColor: PICKS_COLORS.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButtonDisabled: {
    backgroundColor: PICKS_COLORS.surfaceContainerHigh,
  },
  sendButtonLabel: {
    color: PICKS_COLORS.onPrimary,
    fontSize: 14,
    fontWeight: "700",
  },
  sendButtonLabelDisabled: {
    color: PICKS_COLORS.outline,
  },
  disabledControl: {
    opacity: 0.4,
  },
});
