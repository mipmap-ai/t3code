import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CopyIcon,
  FileDiffIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { use, useState } from "react";

import { TimelineRowCtx } from "../components/chat/timelineRowContext";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { toolCallDiff } from "../lib/toolCallDiff";
import { cn } from "../lib/utils";
import { readThreadTurnItems } from "../state/entities";
import { useTurnItemDetail } from "../state/queries";
import {
  parseReviewPatch,
  parseTestSummary,
  resultingHunks,
  resultingText,
  type ReviewHunk,
  type ReviewLine,
  type TestSummary,
} from "./turnReview.logic";

type FileChangeItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;
type CommandItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

const MAX_REVIEWED_FILES = 4;

function useItemDetail<I extends OrchestrationV2TurnItem>(item: I, needsFetch: boolean): I {
  const ctx = use(TimelineRowCtx);
  const detail = useTurnItemDetail(
    needsFetch
      ? {
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: item.threadId,
          itemId: item.id,
          revision: turnItemDetailRevision(item),
        }
      : null,
    ctx.turnItemSource?.detail,
  );
  const fetched = detail.data?.item;
  return fetched?.type === item.type ? (fetched as I) : item;
}

// Removed lines count on the old side, the rest on the new side, so each key is unique in a patch.
const lineKey = (line: ReviewLine | undefined) =>
  line === undefined ? "empty" : `${line.kind === "removed" ? "old" : "new"}:${line.number}`;

function CodeLines({
  hunks,
  showChanges,
}: {
  hunks: ReadonlyArray<ReviewHunk>;
  showChanges: boolean;
}) {
  return (
    <pre
      className="overflow-x-auto py-2 font-mono text-xs leading-6"
      data-supernova-code={showChanges ? "diff" : "result"}
      tabIndex={0}
    >
      {hunks.map((hunk) => (
        <code key={lineKey(hunk.lines[0])} className="block min-w-max" data-supernova-hunk="">
          {hunk.lines.map((line) => (
            <span
              key={lineKey(line)}
              className={cn(
                "block border-l-2 border-transparent pr-3",
                line.kind === "added" && "border-success bg-success/10",
                line.kind === "removed" && "border-destructive bg-destructive/10",
              )}
              data-supernova-line={line.kind}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "inline-block w-16 select-none pr-3 text-right text-muted-foreground",
                  line.kind === "added" && "text-success",
                  line.kind === "removed" && "text-destructive",
                )}
              >
                {line.number}
                {showChanges
                  ? line.kind === "added"
                    ? "  +"
                    : line.kind === "removed"
                      ? "  −"
                      : "   "
                  : ""}
              </span>
              {line.text}
            </span>
          ))}
        </code>
      ))}
    </pre>
  );
}

function FileReview({ item }: { item: FileChangeItem }) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const full = useItemDetail(item, item.diffStr === undefined && item.oldStr === undefined);
  const [showChanges, setShowChanges] = useState(true);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const { patch } = toolCallDiff({ ...full, status: full.status }, ctx.workspaceRoot);
  const parsed = parseReviewPatch(patch ?? "");
  if (parsed.hunks.length === 0) return null;
  const name = (full.changes?.[0]?.path ?? full.fileName).split("/").at(-1) ?? full.fileName;
  return (
    <section
      className="my-3 overflow-hidden rounded-lg border bg-card"
      data-testid="supernova-file-review"
      data-supernova-review="file"
      aria-label={gt`Changes to ${name}`}
    >
      <header
        className="flex items-center gap-2 border-b px-3 py-1 font-mono text-xs"
        data-supernova-review-head=""
      >
        <FileDiffIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        <SharedTooltipTrigger
          label={showChanges ? gt`View resulting code` : gt`Show changes`}
          render={
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-2xs text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              aria-pressed={showChanges}
              data-testid="supernova-diff-toggle"
              onClick={() => setShowChanges((value) => !value)}
            />
          }
        >
          {showChanges ? (
            <>
              <span className="text-success">+{parsed.additions}</span>
              <span className="text-destructive">−{parsed.deletions}</span>
              <span className="sr-only">
                <T>View resulting code</T>
              </span>
            </>
          ) : (
            <T>Show changes</T>
          )}
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          label={gt`Copy resulting code`}
          render={
            <button
              type="button"
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              aria-label={gt`Copy resulting code`}
              onClick={() => copyToClipboard(resultingText(parsed), undefined)}
            />
          }
        >
          {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </SharedTooltipTrigger>
      </header>
      <CodeLines
        hunks={showChanges ? parsed.hunks : resultingHunks(parsed)}
        showChanges={showChanges}
      />
    </section>
  );
}

function TestsReview({ item }: { item: CommandItem }) {
  const full = useItemDetail(item, turnItemNeedsDetailFetch(item));
  const summary: TestSummary | null = full.output
    ? parseTestSummary(full.output, full.input)
    : null;
  if (summary === null) return null;
  const failing = summary.failed > 0;
  const Icon = failing ? CircleAlertIcon : CircleCheckIcon;
  return (
    <details
      className="group/tests my-2 text-xs text-muted-foreground"
      data-testid="supernova-tests"
      data-supernova-review="tests"
      data-failing={failing ? "true" : undefined}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Icon
          aria-hidden="true"
          className={cn("size-3.5", failing ? "text-destructive" : "text-success")}
        />
        <strong className={cn("font-medium", failing ? "text-destructive" : "text-success")}>
          {failing ? (
            <T>
              <Var>{summary.failed}</Var> failed, <Var>{summary.passed}</Var> passed
            </T>
          ) : (
            <T>
              <Var>{summary.passed}</Var> tests passed
            </T>
          )}
        </strong>
        {summary.suite ? <span className="min-w-0 truncate">{summary.suite}</span> : null}
        <ChevronDownIcon
          aria-hidden="true"
          className="ml-auto size-3.5 transition-transform group-open/tests:rotate-180 motion-reduce:transition-none"
        />
      </summary>
      <div className="ml-1.5 border-l py-1 pl-3.5">
        <p className="m-0 mb-1 font-mono text-2xs break-all">{full.input}</p>
        {summary.cases.length > 0 ? (
          <ul className="m-0 list-none p-0">
            {summary.cases.map((test) => (
              <li
                key={`${test.status}:${test.name}`}
                className="flex items-center justify-between gap-3 py-0.5"
                data-supernova-test={test.status}
              >
                <span className="min-w-0 truncate">{test.name}</span>
                <span
                  className={cn(
                    "shrink-0 font-medium",
                    test.status === "passed"
                      ? "text-success"
                      : test.status === "failed"
                        ? "text-destructive"
                        : "",
                  )}
                >
                  {test.status === "passed" ? (
                    <T>passed</T>
                  ) : test.status === "failed" ? (
                    <T>failed</T>
                  ) : (
                    <T>skipped</T>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </details>
  );
}

/**
 * The run's edits and test runs under its answer: each changed file inline, switchable between
 * the change and the code it leaves, and each test command's result with its cases.
 */
export function TurnReview({ runId }: { runId: RunId }) {
  const ctx = use(TimelineRowCtx);
  if (ctx.threadRef === null) return null;
  const items = readThreadTurnItems(ctx.threadRef)
    .map((projected) => projected.item)
    .filter((item) => item.runId === runId);
  const files = items
    .filter(
      (item): item is FileChangeItem => item.type === "file_change" && item.status === "completed",
    )
    .slice(-MAX_REVIEWED_FILES);
  const commands = items.filter(
    (item): item is CommandItem => item.type === "command_execution" && item.monitor !== true,
  );
  if (files.length === 0 && commands.length === 0) return null;
  return (
    <div data-supernova-turn-review="">
      {files.map((item) => (
        <FileReview key={item.id} item={item} />
      ))}
      {commands.map((item) => (
        <TestsReview key={item.id} item={item} />
      ))}
    </div>
  );
}
