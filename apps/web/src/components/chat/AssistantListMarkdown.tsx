import { createContext, use, useState, useSyncExternalStore, type ComponentProps } from "react";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  assistantList,
  subscribeListPicks,
  listPicks,
  setListPicks,
  toggleListPick,
} from "@t3tools/shared/assistantList";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import ChatMarkdown from "../ChatMarkdown";

export const ListDraftTarget = createContext<ComposerThreadTarget | null>(null);

function usePicks(key: string | null) {
  return useSyncExternalStore(subscribeListPicks, () => listPicks(key));
}

export function ListSummary({ target }: { target: ComposerThreadTarget | null }) {
  const key = target && typeof target !== "string" ? scopedThreadKey(target) : null;
  const selected = usePicks(key);
  if (!key || !selected) return null;
  return <Summary key={key} threadKey={key} selected={selected} />;
}

function Summary({ threadKey, selected }: { threadKey: string; selected: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const items = collectAssistantCitations(selected);
  const count = items.length;
  return (
    <div className="pointer-events-auto mb-1 w-full rounded-xl bg-background px-4 text-sm">
      <div className="flex items-center justify-between">
        <button
          type="button"
          className="flex items-center gap-1 py-2 text-primary"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {gt`${plural({ count }, { one: part`${{ count }} selected`, other: part`${{ count }} selected` })}`}
          <ChevronDownIcon className={open ? "size-4 rotate-180" : "size-4"} />
        </button>
        <button
          type="button"
          className="py-2 text-muted-foreground hover:text-foreground"
          onClick={() => setListPicks(threadKey, "")}
        >{gt`Clear`}</button>
      </div>
      {open && (
        <ul className="max-h-36 list-disc overflow-y-auto pb-2 pl-5 wrap-anywhere">
          {items.map(({ citation, source }) => (
            <li key={source}>{citation.text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function AssistantListMarkdown({
  messageId,
  ...props
}: ComponentProps<typeof ChatMarkdown> & { messageId: MessageId }) {
  const target = use(ListDraftTarget);
  const { threadRef, text, isStreaming } = props;
  const prepare =
    target && threadRef && !isStreaming ? assistantList(text, { ...threadRef, messageId }) : null;
  const key = prepare && threadRef ? scopedThreadKey(threadRef) : null;
  const selected = usePicks(key);
  const list = prepare?.(selected);
  if (!list || !key) return <ChatMarkdown {...props} />;
  return (
    <ChatMarkdown
      {...props}
      className="assistant-list"
      text={list.text}
      taskLabels={list.labels}
      onTaskListChange={({ markerOffset }) => {
        const token = list.markers.get(markerOffset);
        if (token) toggleListPick(key, token);
      }}
    />
  );
}
