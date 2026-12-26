import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { TurnBookmarkRecord } from "@t3tools/contracts/turnBookmarks";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { Modal, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export function ThreadBookmarksSheet(props: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly bookmarks: ReadonlyArray<TurnBookmarkRecord>;
  readonly onJumpToBookmark: (messageId: MessageId) => void;
  readonly onRemoveBookmark: (messageId: MessageId) => void;
  readonly onClearBookmarks: () => void;
}) {
  const gt = useGT();

  return (
    <Modal animationType="fade" onRequestClose={props.onClose} transparent visible={props.visible}>
      <View className="flex-1 justify-end bg-black/50">
        <Pressable className="flex-1" onPress={props.onClose} />
        <View className="max-h-[75%] rounded-t-[24px] border-t border-border bg-card px-5 pb-8 pt-4">
          <View className="mb-3 flex-row items-center justify-between">
            <View className="flex-row items-center gap-2">
              <SymbolView name="bookmark.fill" size={18} tintColorClassName="accent-primary" />
              <Text className="text-lg font-t3-bold text-foreground">{gt`Bookmarks`}</Text>
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="text-xs font-t3-semibold tabular-nums text-foreground-secondary">
                  {props.bookmarks.length}
                </Text>
              </View>
            </View>
            <View className="flex-row items-center gap-2">
              {props.bookmarks.length > 0 ? (
                <Pressable
                  accessibilityLabel={gt`Clear bookmarks`}
                  accessibilityRole="button"
                  className="rounded-full bg-subtle px-2.5 py-1"
                  onPress={() => {
                    void Haptics.selectionAsync();
                    props.onClearBookmarks();
                  }}
                >
                  <Text className="text-xs font-t3-medium text-foreground-secondary">
                    {gt`Clear`}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityLabel={gt`Close bookmarks`}
                accessibilityRole="button"
                className="h-8 w-8 items-center justify-center rounded-full bg-subtle"
                onPress={props.onClose}
              >
                <SymbolView
                  name="xmark"
                  size={14}
                  tintColorClassName="accent-foreground-secondary"
                />
              </Pressable>
            </View>
          </View>

          <ScrollView showsVerticalScrollIndicator={false}>
            {props.bookmarks.length === 0 ? (
              <Text className="py-6 text-center text-sm text-foreground-muted">
                {gt`No bookmarked turns yet. Tap the bookmark icon below any assistant reply.`}
              </Text>
            ) : (
              <View className="gap-2.5 pb-2">
                {props.bookmarks.map((bookmark) => (
                  <View
                    key={bookmark.messageId}
                    className="flex-row items-start gap-2 rounded-2xl border border-border bg-subtle p-3"
                  >
                    <Pressable
                      accessibilityRole="button"
                      className="min-w-0 flex-1 gap-1"
                      onPress={() => {
                        void Haptics.selectionAsync();
                        props.onJumpToBookmark(bookmark.messageId);
                        props.onClose();
                      }}
                    >
                      {bookmark.userPrompt ? (
                        <Text
                          className="text-xs font-t3-semibold text-foreground"
                          numberOfLines={1}
                        >
                          {bookmark.userPrompt}
                        </Text>
                      ) : null}
                      <Text className="text-xs text-foreground-secondary" numberOfLines={2}>
                        {bookmark.assistantPreview ?? gt`Bookmarked reply`}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityLabel={gt`Remove bookmark`}
                      accessibilityRole="button"
                      className="h-7 w-7 items-center justify-center rounded-full"
                      onPress={() => {
                        void Haptics.selectionAsync();
                        props.onRemoveBookmark(bookmark.messageId);
                      }}
                    >
                      <SymbolView name="trash" size={14} tintColorClassName="accent-icon-muted" />
                    </Pressable>
                  </View>
                ))}
              </View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
