import { useNavigation } from "@react-navigation/native";
import { PICK_TIE, type PickViewChoice } from "@t3tools/contracts/picks";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  type StyleProp,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import {
  type OpenPickBatch,
  useCanDeletePicks,
  useDeletePickBatch,
  useOpenPicks,
  usePickBatch,
} from "../../state/picks";
import { derivePicksViewport, PICKS_COLORS, PICKS_EDGE_PADDING } from "./picksLayout";

export function PicksInboxScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const window = useWindowDimensions();
  const metrics = useNativeLayoutMetrics();
  const insets = useSafeAreaInsets();
  const batches = useOpenPicks();
  const deleteBatch = useDeletePickBatch();

  const viewport = useMemo(
    () => derivePicksViewport(window.width, window.height, metrics),
    [metrics, window.height, window.width],
  );

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [renderedAt] = useState(() => Date.now());
  const selectedBatch = useMemo(() => {
    if (batches.length === 0) return null;
    if (selectedKey !== null) {
      const found = batches.find((b) => `${b.environmentId}:${b.batchId}` === selectedKey);
      if (found !== undefined) return found;
    }
    return batches[0] ?? null;
  }, [batches, selectedKey]);

  const batchActionLabel = (batch: OpenPickBatch): string => {
    if (batch.answeredCount === 0) return gt`Start`;
    if (batch.answeredCount >= batch.questionCount) return gt`Review & send`;
    return gt`Resume`;
  };

  const relativeAgeLabel = (createdAt: OpenPickBatch["createdAt"]): string => {
    const diffSec = Math.max(
      0,
      Math.floor((renderedAt - DateTime.toEpochMillis(createdAt)) / 1000),
    );
    if (diffSec < 60) return gt`Just now`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return gt`${{ n: mins }}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return gt`${{ n: hrs }}h ago`;
    return gt`${{ n: Math.floor(hrs / 24) }}d ago`;
  };

  const openBatch = (batch: OpenPickBatch) => {
    navigation.navigate("PickBatch", {
      environmentId: batch.environmentId,
      threadId: batch.threadId,
      batchId: batch.batchId,
    });
  };

  const renderBatchCard = (batch: OpenPickBatch, isExpandedList: boolean) => {
    const key = `${batch.environmentId}:${batch.batchId}`;
    const isSelected = isExpandedList && selectedBatch?.batchId === batch.batchId;
    const ratio = Math.min(Math.max(batch.answeredCount / Math.max(batch.questionCount, 1), 0), 1);
    const done = batch.answeredCount >= batch.questionCount;
    const actionLabel = batchActionLabel(batch);

    return (
      <Pressable
        key={key}
        accessibilityRole="button"
        accessibilityState={isExpandedList ? { selected: isSelected } : undefined}
        onPress={() => {
          if (isExpandedList) {
            setSelectedKey(key);
          } else {
            openBatch(batch);
          }
        }}
        style={[styles.batchCard, isSelected ? styles.batchCardSelected : styles.batchCardDefault]}
      >
        <View style={styles.cardHeaderRow}>
          <Text style={styles.cardTitle} numberOfLines={2}>
            {batch.title}
          </Text>
          <Text style={styles.ageText}>{relativeAgeLabel(batch.createdAt)}</Text>
        </View>

        <Text style={styles.cardPrompt} numberOfLines={2}>
          {batch.firstPrompt}
        </Text>

        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${ratio * 100}%` }]} />
        </View>

        <View style={styles.cardFooterRow}>
          <Text style={styles.cardMeta} numberOfLines={1}>
            {gt`${{ thread: batch.threadTitle }} · ${{ answered: batch.answeredCount }}/${{ total: batch.questionCount }} answered`}
          </Text>
          <View style={styles.cardFooterBadges}>
            {!isExpandedList ? (
              <DeletePicksButton
                batch={batch}
                onPress={() => deleteBatch(batch)}
                style={styles.deletePill}
                hitSlop={8}
              />
            ) : null}
            {done ? (
              <View style={styles.notSentBadge}>
                <Text style={styles.notSentBadgeText}>{gt`Not sent`}</Text>
              </View>
            ) : null}
            {!isExpandedList ? (
              <View style={[styles.ctaPill, done ? styles.ctaPillPrimary : styles.ctaPillTonal]}>
                <Text
                  style={[
                    styles.ctaPillText,
                    done ? styles.ctaPillTextPrimary : styles.ctaPillTextTonal,
                  ]}
                >
                  {actionLabel}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </Pressable>
    );
  };

  return (
    <View style={styles.screen}>
      <View style={[styles.header, { paddingTop: insets.top, minHeight: 56 + insets.top }]}>
        <Text style={styles.headerTitle}>{gt`Picks`}</Text>
        <View style={styles.openCountPill}>
          <Text style={styles.openCountText}>{gt`${{ count: batches.length }} open`}</Text>
        </View>
      </View>

      {batches.length === 0 ? (
        <View style={styles.emptyWrap}>
          <Text style={styles.emptyTitle}>{gt`No picks waiting`}</Text>
          <Text style={styles.emptyBody}>
            {gt`Blind image and video comparisons requested by your agents will show up here.`}
          </Text>
        </View>
      ) : viewport.hasHingeSplit ? (
        <View style={styles.hingeSplit}>
          <ScrollView
            style={{ width: viewport.leftWidth }}
            contentContainerStyle={styles.listContent}
          >
            {batches.map((batch) => renderBatchCard(batch, true))}
          </ScrollView>
          <View style={{ width: viewport.hingeWidth }} />
          <View style={[styles.detailPane, { width: viewport.rightWidth }]}>
            {selectedBatch !== null ? (
              <PicksInboxDetailPane
                batch={selectedBatch}
                actionLabel={batchActionLabel(selectedBatch)}
                onOpen={() => openBatch(selectedBatch)}
                onDelete={() => deleteBatch(selectedBatch)}
              />
            ) : null}
          </View>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.listContent}>
          {batches.map((batch) => renderBatchCard(batch, false))}
        </ScrollView>
      )}
    </View>
  );
}

/**
 * Delete, shown only where this connection may delete the batch. A server that sends no
 * required flag predates picks.delete.
 */
function DeletePicksButton(props: {
  readonly batch: OpenPickBatch;
  readonly onPress: () => void;
  readonly style: StyleProp<ViewStyle>;
  readonly hitSlop?: number;
}) {
  const gt = useGT();
  const canDelete = useCanDeletePicks(props.batch.environmentId);
  if (!canDelete || props.batch.required === undefined) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Delete picks`}
      hitSlop={props.hitSlop}
      onPress={props.onPress}
      style={props.style}
    >
      <Text style={styles.deletePillText}>{gt`Delete`}</Text>
    </Pressable>
  );
}

function PicksInboxDetailPane(props: {
  readonly batch: OpenPickBatch;
  readonly actionLabel: string;
  readonly onOpen: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const { view, isLoading } = usePickBatch(
    props.batch.environmentId,
    props.batch.threadId,
    props.batch.batchId,
  );

  const formatAnswerChoice = (choice: PickViewChoice | undefined): string => {
    if (choice === undefined) return gt`Not answered yet`;
    if (choice === PICK_TIE) return gt`Can't tell`;
    return gt`Option ${{ n: choice + 1 }}`;
  };

  return (
    <View style={styles.detailCard}>
      <View style={styles.detailHeader}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.detailTitle}>{props.batch.title}</Text>
          <Text style={styles.cardMeta}>
            {gt`${{ thread: props.batch.threadTitle }} · ${{ answered: props.batch.answeredCount }}/${{ total: props.batch.questionCount }} answered`}
          </Text>
        </View>
        <DeletePicksButton
          batch={props.batch}
          onPress={props.onDelete}
          style={styles.detailDeleteButton}
        />
        <Pressable accessibilityRole="button" onPress={props.onOpen} style={styles.detailCtaButton}>
          <Text style={styles.detailCtaLabel}>{props.actionLabel}</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.detailQuestions}>
        {isLoading && view === null ? (
          <ActivityIndicator color={PICKS_COLORS.primary} />
        ) : view !== null ? (
          view.questions.map((q, idx) => (
            <View
              key={`${q.prompt}:${q.options.map((o) => o.attachmentId).join(",")}`}
              style={styles.detailQuestionRow}
            >
              <View style={styles.detailQuestionHeader}>
                <Text style={styles.detailQNum}>{gt`Q${{ n: idx + 1 }}`}</Text>
                <Text style={styles.detailQPrompt} numberOfLines={2}>
                  {q.prompt}
                </Text>
                <View
                  style={[
                    styles.answerBadge,
                    q.answer !== undefined ? styles.answerBadgeFilled : styles.answerBadgeEmpty,
                  ]}
                >
                  <Text
                    style={[
                      styles.answerBadgeText,
                      q.answer !== undefined ? styles.answerBadgeTextFilled : null,
                    ]}
                  >
                    {formatAnswerChoice(q.answer?.choice)}
                  </Text>
                </View>
              </View>
              {q.answer?.note ? (
                <Text style={styles.detailNote}>{gt`“${{ note: q.answer.note }}”`}</Text>
              ) : null}
            </View>
          ))
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: PICKS_COLORS.darkroom,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: PICKS_EDGE_PADDING,
    minHeight: 56,
    backgroundColor: PICKS_COLORS.chrome,
    borderBottomWidth: 1,
    borderBottomColor: PICKS_COLORS.outlineVariant,
  },
  headerTitle: {
    color: PICKS_COLORS.onSurface,
    fontSize: 22,
    fontWeight: "600",
  },
  openCountPill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    backgroundColor: PICKS_COLORS.secondaryContainer,
  },
  openCountText: {
    color: PICKS_COLORS.onSecondaryContainer,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  emptyWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 8,
  },
  emptyTitle: {
    color: PICKS_COLORS.onSurface,
    fontSize: 18,
    fontWeight: "600",
  },
  emptyBody: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 14,
    textAlign: "center",
    lineHeight: 20,
  },
  hingeSplit: {
    flex: 1,
    flexDirection: "row",
    paddingHorizontal: PICKS_EDGE_PADDING,
  },
  listContent: {
    paddingVertical: 14,
    paddingHorizontal: PICKS_EDGE_PADDING,
    gap: 12,
  },
  batchCard: {
    borderRadius: 16,
    padding: 16,
    gap: 10,
    backgroundColor: PICKS_COLORS.plinth,
    borderWidth: 1.5,
  },
  batchCardDefault: {
    borderColor: PICKS_COLORS.outlineVariant,
  },
  batchCardSelected: {
    borderColor: PICKS_COLORS.primary,
  },
  cardHeaderRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitle: {
    flex: 1,
    color: PICKS_COLORS.onSurface,
    fontSize: 16,
    fontWeight: "600",
  },
  ageText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
  },
  cardPrompt: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 13,
    lineHeight: 18,
  },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: PICKS_COLORS.outlineVariant,
    overflow: "hidden",
  },
  progressFill: {
    height: 6,
    backgroundColor: PICKS_COLORS.primary,
  },
  cardFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardMeta: {
    flex: 1,
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
  },
  ctaPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
  },
  cardFooterBadges: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  notSentBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    backgroundColor: PICKS_COLORS.surfaceContainerHigh,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  notSentBadgeText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 11,
    fontWeight: "600",
  },
  deletePill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  deletePillText: {
    color: PICKS_COLORS.error,
    fontSize: 12,
    fontWeight: "600",
  },
  detailDeleteButton: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    alignItems: "center",
    justifyContent: "center",
  },
  ctaPillPrimary: {
    backgroundColor: PICKS_COLORS.primary,
  },
  ctaPillTonal: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
  },
  ctaPillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  ctaPillTextPrimary: {
    color: PICKS_COLORS.onPrimary,
  },
  ctaPillTextTonal: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  detailPane: {
    paddingVertical: 14,
    flex: 1,
  },
  detailCard: {
    flex: 1,
    backgroundColor: PICKS_COLORS.plinth,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    padding: 18,
    gap: 14,
  },
  detailHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: PICKS_COLORS.outlineVariant,
    paddingBottom: 14,
  },
  detailTitle: {
    color: PICKS_COLORS.onSurface,
    fontSize: 18,
    fontWeight: "600",
  },
  detailCtaButton: {
    minHeight: 48,
    paddingHorizontal: 20,
    borderRadius: 24,
    backgroundColor: PICKS_COLORS.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  detailCtaLabel: {
    color: PICKS_COLORS.onPrimary,
    fontSize: 14,
    fontWeight: "700",
  },
  detailQuestions: {
    gap: 10,
    paddingBottom: 12,
  },
  detailQuestionRow: {
    backgroundColor: PICKS_COLORS.darkroom,
    borderRadius: 12,
    padding: 12,
    gap: 6,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  detailQuestionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  detailQNum: {
    color: PICKS_COLORS.primary,
    fontSize: 12,
    fontWeight: "700",
  },
  detailQPrompt: {
    flex: 1,
    color: PICKS_COLORS.onSurface,
    fontSize: 13,
    fontWeight: "500",
  },
  answerBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
  },
  answerBadgeFilled: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
  },
  answerBadgeEmpty: {
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  answerBadgeText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 11,
    fontWeight: "600",
  },
  answerBadgeTextFilled: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
  detailNote: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontStyle: "italic",
    paddingLeft: 24,
  },
});
