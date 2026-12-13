import { pickWordSharedMasks } from "@t3tools/client-runtime/picks";
import type { Element, ElementContent, Root } from "hast";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { cn } from "~/lib/utils";
import { wordsHast, type WordsHastOptions } from "~/markdown/wordsHast";

const PICK_MARKDOWN_OPTIONS: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: true,
  insights: false,
  extensions: {},
};

/** Unwraps links, replaces images with alt text, and neutralizes Mermaid while preserving inline `<code>`. */
function makePickHastInert(node: Root | Element): void {
  const children = node.children;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (child === undefined || child.type !== "element") continue;
    if (child.tagName === "a") {
      children.splice(index, 1, ...child.children);
      index -= 1;
      continue;
    }
    if (child.tagName === "img") {
      const alt = typeof child.properties.alt === "string" ? child.properties.alt : "";
      children[index] = { type: "text", value: alt };
      continue;
    }
    if (
      child.tagName === "code" &&
      String(child.properties.className ?? "").includes("language-mermaid")
    ) {
      child.properties.className = ["language-text"];
    }
    makePickHastInert(child);
  }
}

function collectHastWords(node: Root | Element, out: Array<string>): void {
  for (const child of node.children) {
    if (child.type === "text") {
      for (const word of child.value.match(/\S+/g) ?? []) out.push(word);
    } else if (child.type === "element") {
      collectHastWords(child, out);
    }
  }
}

export function computeQuestionTextPresentation(
  options: ReadonlyArray<{ readonly text?: string | undefined; readonly mimeType: string }>,
  rawOverride: boolean,
  diffEnabled: boolean,
): ReadonlyArray<{
  readonly rawMode: boolean;
  readonly tree: Root | null;
  readonly sharedMask: ReadonlyArray<boolean> | null;
}> {
  const prepared = options.map((option) => {
    if (option.text === undefined) {
      return { rawMode: true, tree: null, words: [] };
    }
    const source = option.text;
    const rawMode = rawOverride || option.mimeType !== "text/markdown";
    if (rawMode) {
      return { rawMode: true, tree: null, words: source.match(/\S+/g) ?? [] };
    }
    const tree = wordsHast(source, PICK_MARKDOWN_OPTIONS);
    makePickHastInert(tree);
    const words: Array<string> = [];
    collectHastWords(tree, words);
    return { rawMode: false, tree, words };
  });
  const sharedMasks = diffEnabled ? pickWordSharedMasks(prepared.map((item) => item.words)) : null;
  return prepared.map((item, idx) => ({
    rawMode: item.rawMode,
    tree: item.tree,
    sharedMask: sharedMasks === null ? null : (sharedMasks[idx] ?? null),
  }));
}

interface DiffCursor {
  index: number;
  runSeq: number;
  readonly sharedMask: ReadonlyArray<boolean> | null;
  readonly slotClass: string;
}

function splitDiffRuns(
  value: string,
  cursor: DiffCursor,
): ReadonlyArray<{ readonly id: string; readonly text: string; readonly changed: boolean }> {
  const tokens = value.match(/\S+|\s+/g) ?? [];
  const runs: Array<{ readonly id: string; readonly text: string; readonly changed: boolean }> = [];
  for (const token of tokens) {
    const isSpace = /^\s+$/.test(token);
    const changed = isSpace ? false : !(cursor.sharedMask?.[cursor.index++] ?? false);
    const prev = runs.at(-1);
    if (prev !== undefined && prev.changed === changed) {
      runs[runs.length - 1] = { id: prev.id, text: prev.text + token, changed };
    } else {
      cursor.runSeq += 1;
      runs.push({ id: `run-${cursor.runSeq}`, text: token, changed });
    }
  }
  return runs;
}

function renderRawDiff(value: string, cursor: DiffCursor): ReactNode {
  if (cursor.sharedMask === null) return value;
  return splitDiffRuns(value, cursor).map((run) =>
    run.changed ? (
      <mark
        key={run.id}
        data-testid="picker-diff-mark"
        className={cn("rounded-xs px-0.5 text-white", cursor.slotClass)}
      >
        {run.text}
      </mark>
    ) : (
      run.text
    ),
  );
}

function transformHastChildren(
  children: ReadonlyArray<ElementContent>,
  cursor: DiffCursor,
): Array<ElementContent> {
  const out: Array<ElementContent> = [];
  for (const child of children) {
    if (child.type === "text") {
      for (const run of splitDiffRuns(child.value, cursor)) {
        if (run.changed) {
          out.push({
            type: "element",
            tagName: "mark",
            properties: {
              "data-testid": "picker-diff-mark",
              className: ["rounded-xs", "px-0.5", "text-white", cursor.slotClass],
            },
            children: [{ type: "text", value: run.text }],
          });
        } else {
          out.push({ type: "text", value: run.text });
        }
      }
    } else if (child.type === "element") {
      out.push({
        ...child,
        children: transformHastChildren(child.children, cursor),
      });
    } else {
      out.push(child);
    }
  }
  return out;
}

function injectHastDiffMarks(tree: Root, cursor: DiffCursor): Root {
  if (cursor.sharedMask === null) return tree;
  const rootChildren: Array<Root["children"][number]> = [];
  for (const child of tree.children) {
    if (child.type === "text" || child.type === "element") {
      rootChildren.push(...transformHastChildren([child], cursor));
    } else {
      rootChildren.push(child);
    }
  }
  return { ...tree, children: rootChildren };
}

const PICK_MARKDOWN_COMPONENTS: Partial<Components> = {
  h1: ({ children }) => <h1 className="m-0 text-base font-semibold text-white">{children}</h1>,
  h2: ({ children }) => <h2 className="m-0 text-sm font-semibold text-white">{children}</h2>,
  h3: ({ children }) => (
    <h3 className="m-0 text-xs font-semibold tracking-wide text-white uppercase">{children}</h3>
  ),
  h4: ({ children }) => <h4 className="m-0 text-xs font-semibold text-white">{children}</h4>,
  h5: ({ children }) => <h5 className="m-0 text-xs font-semibold text-white/90">{children}</h5>,
  h6: ({ children }) => <h6 className="m-0 text-xs font-medium text-white/80">{children}</h6>,
  p: ({ children }) => <p className="m-0">{children}</p>,
  ul: ({ children }) => <ul className="m-0 flex list-disc flex-col gap-1 pl-5">{children}</ul>,
  ol: ({ children, start }) => (
    <ol start={start} className="m-0 flex list-decimal flex-col gap-1 pl-5">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="[&_ol]:mt-1 [&_ul]:mt-1">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="m-0 flex flex-col gap-1 border-l-2 border-white/25 pl-3 text-white/75 italic">
      {children}
    </blockquote>
  ),
  pre: ({ children }) => (
    <pre className="m-0 overflow-x-auto rounded-lg border border-white/12 bg-black/35 p-2.5 font-mono text-xs leading-relaxed text-white/95 [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="rounded bg-black/35 px-1 py-0.5 font-mono text-xs text-white/95">
      {children}
    </code>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead>{children}</thead>,
  tr: ({ children }) => <tr className="border-b border-white/12">{children}</tr>,
  th: ({ children }) => (
    <th className="border-b border-white/18 px-2 py-1 text-left font-semibold text-white">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="px-2 py-1 align-top">{children}</td>,
  hr: () => <hr className="my-1 border-white/15" />,
  strong: ({ children }) => <strong className="font-semibold text-white">{children}</strong>,
  del: ({ children }) => <del className="text-white/55">{children}</del>,
};

const SLOT_DIFF_CLASSES = [
  "bg-sky-400/28",
  "bg-emerald-400/28",
  "bg-amber-400/28",
  "bg-fuchsia-400/28",
] as const;

export function PickTextBody(props: {
  readonly place: number;
  readonly label: string;
  readonly text: string;
  readonly rawMode: boolean;
  readonly tree: Root | null;
  readonly sharedMask: ReadonlyArray<boolean> | null;
  readonly onScrollElement?: ((place: number, node: HTMLDivElement | null) => void) | undefined;
  readonly onStageScroll?: ((place: number, node: HTMLDivElement) => void) | undefined;
}) {
  const cursor: DiffCursor = {
    index: 0,
    runSeq: 0,
    sharedMask: props.sharedMask,
    slotClass: SLOT_DIFF_CLASSES[props.place % SLOT_DIFF_CLASSES.length] ?? "bg-sky-400/28",
  };
  return (
    <div
      ref={
        props.onScrollElement === undefined
          ? undefined
          : (node) => props.onScrollElement?.(props.place, node)
      }
      onScroll={
        props.onStageScroll === undefined
          ? undefined
          : (event) => props.onStageScroll?.(props.place, event.currentTarget)
      }
      role="region"
      aria-label={props.label}
      tabIndex={0}
      data-picker-text-scroller=""
      data-testid={`picker-text-stage-${props.place + 1}`}
      data-raw={props.rawMode ? "true" : "false"}
      className={cn(
        "size-full cursor-text overflow-y-auto px-4 py-3.5 text-left outline-none select-text focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.rawMode
          ? "bg-black/25 font-mono text-xs leading-relaxed whitespace-pre-wrap text-white/92"
          : "text-sm leading-relaxed text-white/90",
      )}
    >
      {props.rawMode || props.tree === null ? (
        renderRawDiff(props.text, cursor)
      ) : (
        <div className="flex flex-col gap-2.5">
          {toJsxRuntime(injectHastDiffMarks(props.tree, cursor), {
            Fragment,
            jsx,
            jsxs,
            ignoreInvalidStyle: true,
            components: PICK_MARKDOWN_COMPONENTS,
          })}
        </div>
      )}
    </div>
  );
}
