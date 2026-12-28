import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { readAloudController } from "../read-aloud/playback";
import { Pressable, View, ScrollView } from "react-native";
import { useGT } from "gt-react-native";
import {
  assistantList,
  listPicks,
  subscribeListPicks,
  toggleListPick,
  setListPicks,
  type ListSource,
} from "@t3tools/shared/assistantList";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { ReadAloudMarkdownText } from "../read-aloud/ReadAloudMarkdownText";

export const ListDraftKey = createContext<string | null>(null);

export function ListSummary({ threadKey }: { threadKey: string }) {
  const selected = useSyncExternalStore(subscribeListPicks, () => listPicks(threadKey));
  return selected ? <Summary threadKey={threadKey} selected={selected} /> : null;
}

function Summary({ threadKey, selected }: { threadKey: string; selected: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const items = collectAssistantCitations(selected);
  return (
    <View className="bg-background px-4">
      <View className="flex-row items-center justify-between">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          className="flex-row items-center gap-1 py-3"
          onPress={() => setOpen(!open)}
        >
          <Text className="text-sm text-primary">{gt`${{ count: items.length }} selected`}</Text>
          <SymbolView
            name={open ? "chevron.up" : "chevron.down"}
            size={14}
            tintColorClassName="accent-primary"
          />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          className="py-3"
          onPress={() => setListPicks(threadKey, "")}
        >
          <Text className="text-sm text-foreground-secondary">{gt`Clear`}</Text>
        </Pressable>
      </View>
      {open ? (
        <ScrollView
          style={{ maxHeight: 144 }}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
        >
          {items.map(({ citation, source }) => (
            <Text key={source} className="pb-2 text-sm text-foreground">
              • {citation.text}
            </Text>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

export function AssistantListText({
  source,
  baseOffset,
  readAloud,
  ...props
}: ComponentProps<typeof SelectableMarkdownText> & {
  baseOffset: number;
  source: ListSource | undefined;
  readAloud: ComponentProps<typeof ReadAloudMarkdownText>["readAloud"] | undefined;
}) {
  const key = useContext(ListDraftKey);
  const prepare = useMemo(
    () => (key ? assistantList(props.markdown, source, baseOffset) : null),
    [key, props.markdown, source, baseOffset],
  );
  const selected = useSyncExternalStore(subscribeListPicks, () => listPicks(prepare ? key : null));
  const body = (markdown: string) =>
    readAloud ? (
      <ReadAloudMarkdownText {...props} markdown={markdown} readAloud={readAloud} />
    ) : (
      <SelectableMarkdownText {...props} markdown={markdown} />
    );
  if (!key || !prepare) return body(props.markdown);
  const style = props.textStyle;
  return (
    <View>
      {prepare(selected)
        .parts()
        .map(({ markdown, start, token, title, checked, indent, interactive }) => {
          if (!token) return <View key={start}>{body(markdown)}</View>;
          const toggle = () => {
            if (!readAloud || !readAloudController.isReading(readAloud.id))
              toggleListPick(key, token);
          };
          const marker = (
            <Text
              style={{
                fontSize: style.fontSize,
                lineHeight: style.lineHeight,
                color: checked ? style.linkColor : style.mutedColor,
              }}
            >
              {checked ? "✓" : "•"}
            </Text>
          );
          const control = {
            accessibilityRole: "checkbox" as const,
            accessibilityLabel: title,
            accessibilityState: { checked: !!checked },
            onPress: toggle,
            onLongPress: () => undefined,
          };
          const rowStyle = {
            flexDirection: "row" as const,
            paddingLeft: Math.min(indent ?? 0, 10) * 7,
            paddingVertical: 3,
          };
          const content = <View style={{ flex: 1 }}>{body(markdown)}</View>;
          return interactive ? (
            <View key={start} style={rowStyle}>
              <Pressable {...control} hitSlop={5} className="w-7 items-center">
                {marker}
              </Pressable>
              {content}
            </View>
          ) : (
            <Pressable key={start} {...control} style={rowStyle}>
              <View className="w-7 items-center">{marker}</View>
              {content}
            </Pressable>
          );
        })}
    </View>
  );
}
