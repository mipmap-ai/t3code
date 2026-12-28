import { createContext, use, type ComponentProps } from "react";
import type { MessageId } from "@t3tools/contracts";
import { assistantList } from "@t3tools/shared/assistantList";
import { citationLinks } from "@t3tools/shared/assistantCitations";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import ChatMarkdown from "../ChatMarkdown";

export const ListDraftTarget = createContext<ComposerThreadTarget | null>(null);

export function AssistantListMarkdown({
  messageId,
  ...props
}: ComponentProps<typeof ChatMarkdown> & { messageId: MessageId }) {
  const target = use(ListDraftTarget);
  const { threadRef, text, isStreaming } = props;
  const prepare =
    target && threadRef && !isStreaming ? assistantList(text, { ...threadRef, messageId }) : null;
  const links = useComposerDraftStore((state) =>
    prepare && target ? citationLinks(state.getComposerDraft(target)?.prompt ?? "") : "",
  );
  const list = prepare?.(links);
  if (!list || !target) return <ChatMarkdown {...props} />;
  return (
    <ChatMarkdown
      {...props}
      className="assistant-list"
      text={list.text}
      taskLabels={list.labels}
      onTaskListChange={({ markerOffset, checked }) => {
        const store = useComposerDraftStore.getState();
        const next = list.toggle(
          store.getComposerDraft(target)?.prompt ?? "",
          markerOffset,
          checked,
        );
        if (next !== null) store.setPrompt(target, next);
      }}
    />
  );
}
