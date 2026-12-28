import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type AssistantCitation,
} from "@t3tools/contracts";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  collectAssistantCitations,
  withAssistantCitationComment,
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "./assistantCitations.ts";
import { nativeTask } from "./markdownTaskList.ts";

const parser = unified().use(remarkParse).use(remarkGfm);
export type ListSource = Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">;

function label(node: Nodes): string {
  if (node.type === "break") return "\n";
  if (node.type === "link") {
    const name = node.children.map(label).join("");
    return name === node.url ? name : name + " (" + node.url + ")";
  }
  if (node.type === "image") return node.alt ?? "";
  if ("value" in node) return node.value;
  return "children" in node ? node.children.map(label).join("") : "";
}

export function assistantList(markdown: string, source: ListSource | undefined, baseOffset = 0) {
  if (!source || !/^[ \t]*[-+*][ \t]+\S/m.test(markdown)) return null;
  const items: { offset: number; token: string; title: string }[] = [];
  function visit(node: Nodes) {
    if (
      node.type === "blockquote" ||
      (node.type === "list" && node.children.some((item) => item.checked != null))
    )
      return;
    if (node.type === "list" && !node.ordered) {
      for (const item of node.children) {
        const first = item.children[0];
        const offset = first?.position?.start.offset;
        if (first?.type !== "paragraph" || offset === undefined) continue;
        const text = item.children
          .filter((child) => child.type !== "list")
          .map(label)
          .join("\n\n")
          .trim();
        if (!text || text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) continue;
        const token = serializeAssistantCitation({
          version: 1,
          ...source!,
          text,
          start: baseOffset + offset,
          end: baseOffset + offset + text.length,
          prefix: "",
          suffix: "",
        });
        items.push({ offset, token, title: text });
      }
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(parser.parse(markdown));
  if (!items.length) return null;
  items.sort((a, b) => a.offset - b.offset);
  function selections(prompt: string) {
    return new Map(
      collectAssistantCitations(prompt).map(({ citation, source }) => [
        serializeAssistantCitation(withAssistantCitationComment(citation, "")),
        source,
      ]),
    );
  }
  return (draft: string) => {
    const selected = selections(draft);
    const labels = new Map<number, string>();
    const markers = new Map<number, string>();
    const checkedOffsets: number[] = [];
    let cursor = 0;
    let text = "";
    for (const { offset, token, title } of items) {
      text += markdown.slice(cursor, offset);
      labels.set(text.length, title);
      markers.set(text.length, token);
      const checked = selected.has(token);
      if (checked) checkedOffsets.push(offset);
      text += checked ? "[x] " : "[ ] ";
      cursor = offset;
    }
    text += markdown.slice(cursor);
    function toggle(current: string, markerOffset: number, checked: boolean) {
      const token = markers.get(markerOffset);
      if (!token) return null;
      const match = selections(current).get(token);
      if (checked === Boolean(match)) return null;
      if (match) return current.replace(current.includes(match + " ") ? match + " " : match, "");
      const next = current + (/\S$/.test(current) ? " " : "") + token + " ";
      return next.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS &&
        expandAssistantCitationsForProvider(next).length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
        ? next
        : null;
    }
    return {
      text,
      labels,
      // Native Markdown keeps local checkmarks even when a send clears the draft.
      nativeKey: checkedOffsets.join(","),
      toggle,
      native(current: string, index: number, checked: boolean, firstLine = 0) {
        // Native links can arrive as raw Markdown or attachment characters. Only the
        // renderer’s index identifies the same item across both representations.
        const task = nativeTask(text, index, firstLine);
        return task?.item.checked === !checked ? toggle(current, task.offset, checked) : null;
      },
    };
  };
}
