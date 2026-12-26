import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  THREAD_TAG_COLORS,
  threadTagKey,
  type ThreadTagColor,
} from "@t3tools/contracts/threadTags";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  useMobileThreadTagCatalog,
  useMobileThreadTagCommands,
  useMobileThreadTagEditingSupported,
  useMobileThreadTagSuggestions,
} from "../../state/thread-tags";
import {
  MOBILE_TAG_CHIP_PALETTES,
  normalizeMobileTagInput,
  threadHasTag,
} from "./mobileThreadTags.logic";

export function ThreadTagsSheet(props: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadTags: ReadonlyArray<string>;
}) {
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const catalog = useMobileThreadTagCatalog();
  const editingSupported = useMobileThreadTagEditingSupported(props.threadRef?.environmentId);
  const { setTag, createTag } = useMobileThreadTagCommands();
  const [draftName, setDraftName] = useState("");
  const [selectedColor, setSelectedColor] = useState<ThreadTagColor>("violet");
  const [busy, setBusy] = useState(false);
  const sheetSessionKey =
    props.visible && props.threadRef
      ? `${props.threadRef.environmentId}:${props.threadRef.threadId}`
      : "";
  const [dismissedState, setDismissedState] = useState<{
    readonly key: string;
    readonly keys: ReadonlySet<string>;
  }>({ key: "", keys: new Set() });
  const dismissedKeys =
    dismissedState.key === sheetSessionKey ? dismissedState.keys : new Set<string>();

  const { loading: suggestionsLoading, suggestions } = useMobileThreadTagSuggestions(
    props.visible && editingSupported,
    props.threadRef,
    catalog,
    props.threadTags,
  );

  const normalizedDraft = normalizeMobileTagInput(draftName);
  const queryKey = threadTagKey(draftName);
  const visibleSuggestions =
    queryKey === "" ? suggestions.filter((entry) => !dismissedKeys.has(entry.key)) : [];
  const visibleSuggestionKeys = new Set(visibleSuggestions.map((entry) => entry.key));
  const unappliedSuggestions = visibleSuggestions.filter(
    (entry) => !threadHasTag(props.threadTags, entry.label),
  );
  const filteredCatalog = catalog.filter(
    (entry) =>
      (queryKey === "" && !visibleSuggestionKeys.has(entry.key)) ||
      (queryKey !== "" && entry.key.includes(queryKey)),
  );
  const canCreate = Boolean(props.threadRef && editingSupported && normalizedDraft && !busy);

  const handleToggleTag = async (tagLabel: string) => {
    if (!props.threadRef || !editingSupported || busy) return;
    const currentlyTagged = threadHasTag(props.threadTags, tagLabel);
    setBusy(true);
    void Haptics.selectionAsync();
    await setTag(props.threadRef, tagLabel, !currentlyTagged).finally(() => {
      setBusy(false);
    });
  };

  const handleApplyAllSuggested = async () => {
    const threadRef = props.threadRef;
    if (!threadRef || !editingSupported || busy || unappliedSuggestions.length === 0) return;
    setBusy(true);
    void Haptics.selectionAsync();
    await Promise.all(
      unappliedSuggestions.map((entry) => setTag(threadRef, entry.label, true)),
    ).finally(() => {
      setBusy(false);
    });
  };

  const handleDismissSuggestion = (key: string) => {
    setDismissedState((current) => {
      const next = new Set(current.key === sheetSessionKey ? current.keys : []);
      next.add(key);
      return { key: sheetSessionKey, keys: next };
    });
  };

  const handleCreateTag = async () => {
    if (!props.threadRef || !normalizedDraft || !editingSupported || busy) return;
    setBusy(true);
    const created = await createTag(props.threadRef, normalizedDraft, selectedColor).finally(() => {
      setBusy(false);
    });
    if (created) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setDraftName("");
    }
  };

  return (
    <Modal animationType="fade" onRequestClose={props.onClose} transparent visible={props.visible}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 justify-end bg-black/50"
      >
        <Pressable className="flex-1" onPress={props.onClose} />
        <View className="max-h-[75%] rounded-t-[24px] border-t border-border bg-card px-5 pb-8 pt-4">
          <View className="mb-3 flex-row items-center justify-between">
            <View className="flex-row items-center gap-2">
              <SymbolView name="tag" size={18} tintColorClassName="accent-primary" />
              <Text className="text-lg font-t3-bold text-foreground">{gt`Thread tags`}</Text>
            </View>
            <Pressable
              accessibilityLabel={gt`Close tags`}
              accessibilityRole="button"
              className="h-8 w-8 items-center justify-center rounded-full bg-subtle"
              onPress={props.onClose}
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground-secondary" />
            </Pressable>
          </View>

          {editingSupported ? (
            <View className="mb-4 gap-2.5 rounded-2xl border border-border bg-subtle p-3">
              <View className="flex-row items-center gap-2">
                <TextInput
                  accessibilityLabel={gt`New tag name`}
                  className="flex-1 rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground"
                  editable={!busy}
                  maxLength={40}
                  onChangeText={setDraftName}
                  onSubmitEditing={handleCreateTag}
                  placeholder={gt`Add a tag…`}
                  placeholderTextColor={themeAppearance === "dark" ? "#8794b0" : "#66738f"}
                  returnKeyType="done"
                  value={draftName}
                />
                <Pressable
                  accessibilityLabel={gt`Add tag`}
                  accessibilityRole="button"
                  className="rounded-xl bg-primary px-3.5 py-2"
                  disabled={!canCreate}
                  onPress={handleCreateTag}
                  style={{ opacity: canCreate ? 1 : 0.45 }}
                >
                  <Text className="text-sm font-t3-semibold text-primary-foreground">
                    {gt`Add`}
                  </Text>
                </Pressable>
              </View>
              <View className="flex-row items-center gap-2">
                {THREAD_TAG_COLORS.map((color) => {
                  const palette = MOBILE_TAG_CHIP_PALETTES[themeAppearance][color];
                  const active = selectedColor === color;
                  return (
                    <Pressable
                      key={color}
                      accessibilityLabel={color}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      className="h-7 w-7 items-center justify-center rounded-full border-2"
                      onPress={() => setSelectedColor(color)}
                      style={{
                        backgroundColor: palette.background,
                        borderColor: active ? palette.dot : "transparent",
                      }}
                    >
                      <View
                        className="h-3.5 w-3.5 rounded-full"
                        style={{ backgroundColor: palette.dot }}
                      />
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : (
            <Text className="mb-3 text-xs text-foreground-muted">
              {gt`This server does not support editing thread tags.`}
            </Text>
          )}

          <ScrollView showsVerticalScrollIndicator={false}>
            {queryKey === "" &&
            editingSupported &&
            (suggestionsLoading || visibleSuggestions.length > 0) ? (
              <View className="mb-3 gap-2 rounded-2xl border border-border bg-subtle p-3">
                <View className="flex-row items-center justify-between">
                  <View className="flex-row items-center gap-1.5">
                    <SymbolView name="tag" size={14} tintColorClassName="accent-primary" />
                    <Text className="text-xs font-t3-semibold uppercase tracking-wide text-foreground-muted">
                      {suggestionsLoading ? gt`Suggesting tags…` : gt`Suggested`}
                    </Text>
                  </View>
                  {!suggestionsLoading && unappliedSuggestions.length > 1 ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleApplyAllSuggested()}
                    >
                      <Text className="text-xs font-t3-semibold text-primary">{gt`Add all`}</Text>
                    </Pressable>
                  ) : null}
                </View>
                {suggestionsLoading ? (
                  <View className="flex-row items-center gap-2 py-2">
                    <ActivityIndicator size="small" />
                    <Text className="text-xs text-foreground-muted">{gt`Suggesting tags…`}</Text>
                  </View>
                ) : (
                  <View className="gap-1.5">
                    {visibleSuggestions.map((entry) => {
                      const active = threadHasTag(props.threadTags, entry.label);
                      const palette = MOBILE_TAG_CHIP_PALETTES[themeAppearance][entry.color];
                      return (
                        <View
                          key={entry.key}
                          className="flex-row items-center justify-between rounded-xl border bg-card px-3 py-2"
                          style={{
                            backgroundColor: active ? palette.background : undefined,
                            borderColor: active
                              ? palette.border
                              : themeAppearance === "dark"
                                ? "rgba(168,184,237,0.16)"
                                : "rgba(82,97,124,0.18)",
                          }}
                        >
                          <Pressable
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: active, disabled: busy }}
                            className="flex-1 flex-row items-center gap-2.5"
                            disabled={busy}
                            onPress={() => void handleToggleTag(entry.label)}
                          >
                            <View
                              className="h-3 w-3 rounded-full"
                              style={{ backgroundColor: palette.dot }}
                            />
                            <Text
                              className="flex-1 text-sm font-t3-medium text-foreground"
                              style={active ? { color: palette.text } : undefined}
                            >
                              {entry.label}
                            </Text>
                            <View className="rounded-md bg-subtle px-2 py-0.5">
                              <Text className="text-xs font-t3-semibold text-foreground">
                                {active ? gt`Added` : gt`Add`}
                              </Text>
                            </View>
                          </Pressable>
                          {!active ? (
                            <Pressable
                              accessibilityLabel={gt`Dismiss suggestion`}
                              accessibilityRole="button"
                              className="ml-1.5 h-6 w-6 items-center justify-center rounded-full"
                              onPress={() => handleDismissSuggestion(entry.key)}
                            >
                              <SymbolView
                                name="xmark"
                                size={12}
                                tintColorClassName="accent-foreground-secondary"
                              />
                            </Pressable>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>
            ) : null}
            {catalog.length === 0 ? (
              <Text className="py-6 text-center text-sm text-foreground-muted">
                {gt`No tags yet. Create one above.`}
              </Text>
            ) : (
              <View className="gap-2 pb-2">
                {filteredCatalog.map((entry) => {
                  const active = threadHasTag(props.threadTags, entry.label);
                  const palette = MOBILE_TAG_CHIP_PALETTES[themeAppearance][entry.color];
                  return (
                    <Pressable
                      key={entry.key}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: active, disabled: !editingSupported || busy }}
                      className="flex-row items-center justify-between rounded-xl border px-3.5 py-2.5"
                      disabled={!editingSupported || busy}
                      onPress={() => void handleToggleTag(entry.label)}
                      style={{
                        backgroundColor: active ? palette.background : "transparent",
                        borderColor: active
                          ? palette.border
                          : themeAppearance === "dark"
                            ? "rgba(168,184,237,0.16)"
                            : "rgba(82,97,124,0.18)",
                      }}
                    >
                      <View className="flex-row items-center gap-2.5">
                        <View
                          className="h-3 w-3 rounded-full"
                          style={{ backgroundColor: palette.dot }}
                        />
                        <Text
                          className="text-sm font-t3-medium text-foreground"
                          style={active ? { color: palette.text } : undefined}
                        >
                          {entry.label}
                        </Text>
                        <Text className="text-xs tabular-nums text-foreground-muted">
                          {entry.count}
                        </Text>
                      </View>
                      <SymbolView
                        name={active ? "checkmark.circle.fill" : "circle"}
                        size={18}
                        tintColor={active ? palette.dot : undefined}
                        tintColorClassName={active ? undefined : "accent-icon-muted"}
                      />
                    </Pressable>
                  );
                })}
              </View>
            )}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
