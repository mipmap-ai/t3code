import { createContext, useContext, useMemo, useState, type ComponentProps } from "react";
import { assistantList, type ListSource } from "@t3tools/shared/assistantList";
import {
  useListCitations,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { ReadAloudMarkdownText } from "../read-aloud/ReadAloudMarkdownText";

export const ListDraftKey = createContext<string | null>(null);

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
  const links = useListCitations(prepare ? key : null);
  const list = prepare?.(links);
  const [reset, setReset] = useState(0);
  const content =
    list && key
      ? {
          ...props,
          markdown: list.text,
          onTaskListItemPress: ({ index, checked }: { index: number; checked: boolean }) => {
            const next = list.native(getComposerDraftSnapshot(key).text, index, checked);
            if (next !== null) setComposerDraftText(key, next);
            else setReset((n) => n + 1);
          },
        }
      : props;
  return readAloud ? (
    <ReadAloudMarkdownText
      key={`${reset}:${list?.nativeKey ?? ""}`}
      {...content}
      readAloud={readAloud}
    />
  ) : (
    <SelectableMarkdownText key={`${reset}:${list?.nativeKey ?? ""}`} {...content} />
  );
}
