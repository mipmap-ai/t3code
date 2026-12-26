import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { PICKS_COLORS } from "../picks/picksLayout";

/**
 * Timeline card for a `pick_request` turn item. Tapping opens the full-screen Picks darkroom
 * for both pending and already-sent/cancelled batches.
 */
export function PickRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { item } = props.projectedItem;
  if (item.type !== "pick_request") return null;

  const isPending = item.pickStatus === "pending";
  const isCancelled = item.pickStatus === "cancelled" || item.pickStatus === "deleted";
  const statusLabel = isPending
    ? gt`Open picks`
    : item.pickStatus === "deleted"
      ? gt`Deleted`
      : isCancelled
        ? gt`Cancelled`
        : gt`Sent`;

  const title = item.title?.trim() ? item.title : gt`Picks request`;
  const questionCount = item.questionCount ?? 1;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={() => {
        navigation.navigate("PickBatch", {
          environmentId: props.environmentId,
          threadId: props.threadId,
          batchId: item.id,
        });
      }}
      style={styles.card}
    >
      <View style={styles.headerRow}>
        <Text style={styles.title} numberOfLines={2}>
          {title}
        </Text>
        <View
          style={[
            styles.badge,
            isPending
              ? styles.badgePending
              : isCancelled
                ? styles.badgeCancelled
                : styles.badgeSent,
          ]}
        >
          <Text
            style={[styles.badgeText, isPending ? styles.badgeTextPending : styles.badgeTextMuted]}
          >
            {statusLabel}
          </Text>
        </View>
      </View>
      <Text style={styles.subtitle}>
        {questionCount === 1
          ? gt`1 question · Tap to open`
          : gt`${{ count: questionCount }} questions · Tap to open`}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    padding: 14,
    gap: 6,
    backgroundColor: PICKS_COLORS.plinth,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    marginVertical: 4,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  title: {
    flex: 1,
    color: PICKS_COLORS.onSurface,
    fontSize: 15,
    fontWeight: "600",
  },
  subtitle: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
  },
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  badgePending: {
    backgroundColor: PICKS_COLORS.primary,
  },
  badgeSent: {
    backgroundColor: PICKS_COLORS.secondaryContainer,
  },
  badgeCancelled: {
    backgroundColor: PICKS_COLORS.surfaceContainerHigh,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  badgeTextPending: {
    color: PICKS_COLORS.onPrimary,
  },
  badgeTextMuted: {
    color: PICKS_COLORS.onSecondaryContainer,
  },
});
