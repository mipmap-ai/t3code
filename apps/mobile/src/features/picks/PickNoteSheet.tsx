import { PICK_NOTE_MAX_LENGTH } from "@t3tools/contracts/picks";
import { useGT } from "gt-react-native";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PICKS_COLORS, type PicksViewportLayout } from "./picksLayout";

const NOTE_COUNTER_FROM = 1800;

export interface PickNoteSheetProps {
  readonly open: boolean;
  readonly questionNumber: number;
  readonly prompt: string;
  readonly value: string;
  readonly readOnly: boolean;
  readonly viewport: PicksViewportLayout;
  readonly onChangeText: (text: string) => void;
  readonly onClose: () => void;
}

export function PickNoteSheet(props: PickNoteSheetProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const showCounter = props.value.length >= NOTE_COUNTER_FROM;

  return (
    <Modal
      visible={props.open}
      transparent
      animationType={props.viewport.hasHingeSplit ? "fade" : "slide"}
      statusBarTranslucent
      onRequestClose={props.onClose}
    >
      <View
        style={[
          styles.backdrop,
          props.viewport.hasHingeSplit ? styles.backdropSide : styles.backdropBottom,
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss note sheet`}
          style={StyleSheet.absoluteFill}
          onPress={props.onClose}
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={
            props.viewport.hasHingeSplit
              ? [
                  styles.sideSheet,
                  {
                    width: Math.max(props.viewport.width - props.viewport.hingeRight, 320),
                    paddingTop: Math.max(insets.top, 16),
                    paddingBottom: Math.max(insets.bottom, 16),
                  },
                ]
              : [
                  styles.bottomSheet,
                  {
                    paddingBottom: Math.max(insets.bottom, 16),
                  },
                ]
          }
        >
          {!props.viewport.hasHingeSplit ? (
            <View style={styles.handleRow}>
              <View style={styles.dragHandle} />
            </View>
          ) : null}

          <View style={styles.headerRow}>
            <View style={styles.headerText}>
              <Text style={styles.title}>{gt`Note for Q${{ n: props.questionNumber }}`}</Text>
              <Text style={styles.subtitle} numberOfLines={2}>
                {props.prompt}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Done`}
              onPress={props.onClose}
              style={styles.doneButton}
            >
              <Text style={styles.doneLabel}>{gt`Done`}</Text>
            </Pressable>
          </View>

          <TextInput
            value={props.value}
            onChangeText={props.onChangeText}
            editable={!props.readOnly}
            autoFocus={props.open && !props.readOnly}
            multiline
            maxLength={PICK_NOTE_MAX_LENGTH}
            placeholder={
              props.readOnly
                ? gt`Batch has been sent. Notes are read-only.`
                : gt`Optional rationale for the agent (saved automatically)...`
            }
            placeholderTextColor={PICKS_COLORS.outline}
            textAlignVertical="top"
            style={[
              styles.input,
              props.viewport.hasHingeSplit ? styles.inputSide : styles.inputBottom,
            ]}
          />

          <View style={styles.footerRow}>
            <Text style={styles.hintText}>
              {props.readOnly ? gt`Read-only` : gt`Saved automatically`}
            </Text>
            {showCounter ? (
              <Text style={styles.counterText}>
                {props.value.length} / {PICK_NOTE_MAX_LENGTH}
              </Text>
            ) : null}
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: PICKS_COLORS.scrim,
  },
  backdropBottom: {
    justifyContent: "flex-end",
  },
  backdropSide: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  bottomSheet: {
    backgroundColor: PICKS_COLORS.plinth,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 20,
    paddingTop: 10,
    gap: 12,
    borderTopWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
  },
  sideSheet: {
    backgroundColor: PICKS_COLORS.plinth,
    borderTopLeftRadius: 24,
    borderBottomLeftRadius: 24,
    paddingHorizontal: 20,
    gap: 14,
    borderLeftWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    height: "100%",
  },
  handleRow: {
    alignItems: "center",
    paddingVertical: 4,
  },
  dragHandle: {
    width: 32,
    height: 4,
    borderRadius: 2,
    backgroundColor: PICKS_COLORS.outline,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  title: {
    color: PICKS_COLORS.onSurface,
    fontSize: 18,
    fontWeight: "600",
  },
  subtitle: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 13,
  },
  doneButton: {
    minWidth: 68,
    minHeight: 48,
    paddingHorizontal: 18,
    borderRadius: 24,
    backgroundColor: PICKS_COLORS.primaryContainer,
    alignItems: "center",
    justifyContent: "center",
  },
  doneLabel: {
    color: PICKS_COLORS.onPrimaryContainer,
    fontSize: 14,
    fontWeight: "600",
  },
  input: {
    backgroundColor: PICKS_COLORS.darkroom,
    color: PICKS_COLORS.onSurface,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: PICKS_COLORS.outlineVariant,
    padding: 14,
    fontSize: 15,
    lineHeight: 22,
  },
  inputBottom: {
    minHeight: 132,
    maxHeight: 220,
  },
  inputSide: {
    flex: 1,
    minHeight: 200,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  hintText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
  },
  counterText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
});
