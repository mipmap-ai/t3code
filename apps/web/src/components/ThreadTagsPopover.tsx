import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  THREAD_TAG_COLORS,
  THREAD_TAG_NAME_MAX_LENGTH,
  type ThreadTagColor,
  ThreadTagName,
  defaultThreadTagColor,
  threadTagKey,
} from "@t3tools/contracts/threadTags";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { CheckIcon, PlusIcon, TagIcon, XIcon } from "lucide-react";
import { type ComponentProps, useState } from "react";

import { cn } from "~/lib/utils";
import { useThreadShell } from "../state/entities";
import {
  useThreadTagCatalog,
  useThreadTagCommands,
  useThreadTagSuggestions,
} from "../state/threadTags";
import { THREAD_TAG_COLOR_VALUES, useThreadTagColorLabel } from "./threadTagColors";
import { Popover, PopoverPopup } from "./ui/popover";

const decodeTagName = Schema.decodeUnknownOption(ThreadTagName);

export function ThreadTagDot(props: {
  readonly color: ThreadTagColor;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2 shrink-0 rounded-full", props.className)}
      style={{ backgroundColor: THREAD_TAG_COLOR_VALUES[props.color] }}
    />
  );
}

/** Search, toggle and create tags for one thread. Opened from a row's menu or the chat header. */
export function ThreadTagsPopover(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly anchor: ComponentProps<typeof PopoverPopup>["anchor"];
}) {
  return (
    <Popover open={props.open && props.threadRef !== null} onOpenChange={props.onOpenChange}>
      <PopoverPopup
        anchor={props.anchor}
        align="start"
        side="bottom"
        width="sm"
        padding="compact"
        data-testid="thread-tags-popover"
      >
        {props.threadRef === null ? null : (
          <ThreadTagsEditor
            key={`${props.threadRef.environmentId}:${props.threadRef.threadId}`}
            threadRef={props.threadRef}
            onClose={() => props.onOpenChange(false)}
          />
        )}
      </PopoverPopup>
    </Popover>
  );
}

function ThreadTagsEditor(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const colorLabel = useThreadTagColorLabel();
  const thread = useThreadShell(props.threadRef);
  const catalog = useThreadTagCatalog(true);
  const { setTag, createTag } = useThreadTagCommands();
  const [query, setQuery] = useState("");
  const [pickedColor, setPickedColor] = useState<ThreadTagColor | null>(null);
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const threadTagKeysList = (thread?.tags ?? []).map(threadTagKey);
  const threadKeys = new Set(threadTagKeysList);
  const { loading: suggestionsLoading, suggestions } = useThreadTagSuggestions(
    props.threadRef,
    catalog,
    threadTagKeysList,
  );
  const trimmed = query.trim();
  const queryKey = threadTagKey(trimmed);
  const visibleSuggestions =
    queryKey === "" ? suggestions.filter((entry) => !dismissedKeys.has(entry.key)) : [];
  const visibleSuggestionKeys = new Set(visibleSuggestions.map((entry) => entry.key));
  const unappliedSuggestions = visibleSuggestions.filter((entry) => !threadKeys.has(entry.key));
  const options = catalog.filter(
    (entry) =>
      (queryKey === "" && !visibleSuggestionKeys.has(entry.key)) ||
      (queryKey !== "" && entry.key.includes(queryKey)),
  );
  const exists = catalog.some((entry) => entry.key === queryKey);
  const newName = trimmed === "" || exists ? null : decodeTagName(trimmed);
  const tooLong = trimmed.length > THREAD_TAG_NAME_MAX_LENGTH;
  const color = pickedColor ?? defaultThreadTagColor(trimmed);

  const toggle = (label: string, key: string) => {
    const name = decodeTagName(label);
    if (name._tag === "None") return;
    void setTag(props.threadRef, name.value, !threadKeys.has(key));
  };
  const applyAllSuggested = () => {
    for (const entry of unappliedSuggestions) {
      const name = decodeTagName(entry.label);
      if (name._tag === "Some") {
        void setTag(props.threadRef, name.value, true);
      }
    }
  };
  const dismissSuggestion = (key: string) => {
    setDismissedKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
  };
  const create = () => {
    if (newName === null || newName._tag === "None") return;
    void createTag(props.threadRef, newName.value, color);
    setQuery("");
    setPickedColor(null);
  };

  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold">{thread?.title ?? ""}</span>
        <button
          type="button"
          aria-label={gt`Close tag editor`}
          onClick={props.onClose}
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <XIcon aria-hidden className="size-3.5" />
        </button>
      </div>
      <input
        autoFocus
        value={query}
        data-testid="thread-tags-search"
        aria-label={gt`Search or create a tag`}
        placeholder={gt`Search or create a tag`}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const match = catalog.find((entry) => entry.key === queryKey);
          if (match) toggle(match.label, match.key);
          else create();
        }}
        className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      />
      {queryKey === "" && (suggestionsLoading || visibleSuggestions.length > 0) ? (
        <div
          data-testid="thread-tags-suggested"
          className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/40 p-1.5"
        >
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="inline-flex items-center gap-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
              <TagIcon aria-hidden className="size-3 text-primary" />
              {suggestionsLoading ? gt`Suggesting tags…` : gt`Suggested`}
            </span>
            {!suggestionsLoading && unappliedSuggestions.length > 1 ? (
              <button
                type="button"
                data-testid="thread-tags-add-all"
                onClick={applyAllSuggested}
                className="cursor-pointer rounded px-1 py-0.5 text-2xs font-medium text-primary hover:bg-accent"
              >
                {gt`Add all`}
              </button>
            ) : null}
          </div>
          {suggestionsLoading ? (
            <div aria-busy className="flex flex-col gap-1 px-0.5 py-0.5">
              <div className="h-7 w-full animate-pulse rounded-md bg-muted" />
              <div className="h-7 w-4/5 animate-pulse rounded-md bg-muted" />
            </div>
          ) : (
            <div role="group" aria-label={gt`Suggested`} className="flex flex-col gap-1">
              {visibleSuggestions.map((entry) => {
                const checked = threadKeys.has(entry.key);
                return (
                  <div
                    key={entry.key}
                    data-testid="thread-tags-suggestion"
                    data-tag-key={entry.key}
                    className="flex items-center gap-1 rounded-md bg-background/80 px-1.5 py-1"
                  >
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      data-testid="thread-tags-option"
                      data-tag-key={entry.key}
                      onClick={() => toggle(entry.label, entry.key)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none"
                    >
                      <ThreadTagDot color={entry.color} className="size-2.5" />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {entry.label}
                      </span>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-2xs font-medium",
                          checked
                            ? "bg-primary/15 text-primary"
                            : "bg-muted text-foreground hover:bg-accent",
                        )}
                      >
                        {checked ? (
                          <>
                            <CheckIcon aria-hidden className="size-3" />
                            {gt`Added`}
                          </>
                        ) : (
                          <>
                            <PlusIcon aria-hidden className="size-3" />
                            {gt`Add`}
                          </>
                        )}
                      </span>
                    </button>
                    {!checked ? (
                      <button
                        type="button"
                        aria-label={gt`Dismiss suggestion ${{ tag: entry.label }}`}
                        onClick={() => dismissSuggestion(entry.key)}
                        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <XIcon aria-hidden className="size-3" />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
      {options.length > 0 ? (
        <div role="group" aria-label={gt`Tags`} className="flex max-h-48 flex-col overflow-y-auto">
          {options.map((entry) => {
            const checked = threadKeys.has(entry.key);
            return (
              <button
                key={entry.key}
                type="button"
                role="menuitemcheckbox"
                aria-checked={checked}
                data-testid="thread-tags-option"
                data-tag-key={entry.key}
                onClick={() => toggle(entry.label, entry.key)}
                className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              >
                <ThreadTagDot color={entry.color} className="size-2.5" />
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                {checked ? <CheckIcon aria-hidden className="size-3.5 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {tooLong ? (
        <p role="status" className="text-xs text-destructive-foreground">
          {gt`Tag names can be at most ${{ max: THREAD_TAG_NAME_MAX_LENGTH }} characters.`}
        </p>
      ) : newName !== null && newName._tag === "Some" ? (
        <div className="flex flex-col gap-2 border-t border-border pt-2">
          <div role="group" aria-label={gt`Tag color`} className="flex gap-1.5">
            {THREAD_TAG_COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={colorLabel(swatch)}
                aria-pressed={swatch === color}
                data-testid="thread-tags-swatch"
                data-tag-color={swatch}
                onClick={() => setPickedColor(swatch)}
                className={cn(
                  "grid size-6 cursor-pointer place-items-center rounded-md",
                  swatch === color && "ring-1 ring-foreground",
                )}
              >
                <ThreadTagDot color={swatch} className="size-4" />
              </button>
            ))}
          </div>
          <button
            type="button"
            data-testid="thread-tags-create"
            onClick={create}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md bg-primary px-2 text-left text-primary-foreground hover:bg-primary/90"
          >
            <ThreadTagDot color={color} />
            <span className="min-w-0 truncate">{gt`Create "${{ name: trimmed }}"`}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
