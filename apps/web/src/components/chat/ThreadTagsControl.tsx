import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadTagName, threadTagKey } from "@t3tools/contracts/threadTags";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import {
  useThreadTagCatalog,
  useThreadTagCommands,
  useThreadTagEditingSupported,
} from "../../state/threadTags";
import { ThreadTagDot, ThreadTagsPopover } from "../ThreadTagsPopover";

const decodeTagName = Schema.decodeUnknownOption(ThreadTagName);

/** The open thread's tags as removable chips, with a button that opens the tag editor. */
export function ThreadTagsControl(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const thread = useThreadShell(props.threadRef);
  const tags = thread?.tags ?? [];
  const catalog = useThreadTagCatalog(tags.length > 0);
  const editingSupported = useThreadTagEditingSupported(props.threadRef.environmentId);
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const editable = editingSupported && canOperate;
  const { setTag } = useThreadTagCommands();
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  if (tags.length === 0 && !editable) return null;
  return (
    <div data-testid="thread-tags-control" className="flex min-w-0 shrink items-center gap-1">
      {tags.map((tag) => {
        const key = threadTagKey(tag);
        const entry = catalog.find((candidate) => candidate.key === key);
        return (
          <span
            key={key}
            data-testid="thread-tag-chip"
            data-tag-key={key}
            className="inline-flex h-6 min-w-0 max-w-32 items-center gap-1 rounded-md bg-muted px-1.5 text-xs text-foreground"
          >
            {entry ? <ThreadTagDot color={entry.color} /> : null}
            <span className="min-w-0 truncate">{tag}</span>
            {editable ? (
              <button
                type="button"
                data-testid="thread-tag-chip-remove"
                aria-label={gt`Remove tag ${{ tag }}`}
                onClick={() => {
                  const name = decodeTagName(tag);
                  if (name._tag === "Some") void setTag(props.threadRef, name.value, false);
                }}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
              >
                <XIcon aria-hidden className="size-3" />
              </button>
            ) : null}
          </span>
        );
      })}
      {editable ? (
        <>
          <button
            ref={addButtonRef}
            type="button"
            data-testid="thread-tags-add"
            onClick={() => setEditing(true)}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-dashed border-border px-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <PlusIcon aria-hidden className="size-3" />
            {gt`Add tag`}
          </button>
          <ThreadTagsPopover
            threadRef={props.threadRef}
            open={editing}
            onOpenChange={setEditing}
            anchor={addButtonRef}
          />
        </>
      ) : null}
    </div>
  );
}
