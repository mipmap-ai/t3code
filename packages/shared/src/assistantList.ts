import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  collectAssistantCitations,
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "./assistantCitations.ts";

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
  const items: {
    offset: number;
    token: string;
    title: string;
    start: number;
    end: number;
    interactive: boolean;
  }[] = [];
  const definitions: string[] = [];
  function visit(node: Nodes) {
    if (node.type === "definition" && node.position) {
      definitions.push(markdown.slice(node.position.start.offset, node.position.end.offset));
    }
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
        if (item.position)
          items.push({
            offset,
            token,
            title: text,
            start: item.position.start.offset ?? offset,
            end: first.position?.end.offset ?? offset,
            interactive: /\[|<|https?:|\x60|@|\$/.test(
              markdown.slice(offset, first.position?.end.offset),
            ),
          });
      }
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(parser.parse(markdown));
  if (!items.length) return null;
  items.sort((a, b) => a.offset - b.offset);
  return (selected: string) => {
    const labels = new Map<number, string>();
    const markers = new Map<number, string>();

    let cursor = 0;
    let text = "";
    for (const { offset, token, title } of items) {
      text += markdown.slice(cursor, offset);
      labels.set(text.length, title);
      markers.set(text.length, token);
      const checked = selected.includes(token);

      text += checked ? "[x] " : "[ ] ";
      cursor = offset;
    }
    text += markdown.slice(cursor);
    return {
      text,
      labels,
      markers,
      parts() {
        const parts: {
          markdown: string;
          start: number;
          token?: string;
          title?: string;
          checked?: boolean;
          indent?: number;
          interactive?: boolean;
        }[] = [];
        let at = 0;
        function references(body: string) {
          return definitions.length && body.includes("[")
            ? definitions.join("\n") + "\n\n" + body
            : body;
        }
        function plain(end: number) {
          const raw = markdown.slice(at, end).replace(/^([ \t]*\r?\n)+|\s+$/g, "");
          const indent = at ? (raw.match(/^ */)?.[0].length ?? 0) : 0;
          const body = references(
            indent ? raw.replace(new RegExp("^ {" + indent + "}", "gm"), "") : raw,
          );
          if (body) parts.push({ markdown: body, start: at });
        }
        for (const item of items) {
          plain(item.start);
          parts.push({
            markdown: references(markdown.slice(item.offset, item.end)),
            start: item.start,
            indent: item.start - markdown.lastIndexOf("\n", item.start - 1) - 1,
            token: item.token,
            title: item.title,
            checked: selected.includes(item.token),
            interactive: item.interactive,
          });
          at = item.end;
        }
        plain(markdown.length);
        return parts;
      },
    };
  };
}

const picks = new Map<string, string>();
const listeners = new Set<() => void>();

export function subscribeListPicks(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function listPicks(key: string | null) {
  return key ? (picks.get(key) ?? "") : "";
}

export function setListPicks(key: string, value: string) {
  if (value) picks.set(key, value);
  else picks.delete(key);
  for (const notify of listeners) notify();
}

export function toggleListPick(key: string, token: string) {
  const current = listPicks(key);
  const next = current.includes(token) ? current.replace(token + " ", "") : current + token + " ";
  if (
    next.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS &&
    expandAssistantCitationsForProvider(next).length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  )
    setListPicks(key, next);
}

export function withListPicks(key: string | null, text: string) {
  const selected = /^\s*\//.test(text) ? "" : listPicks(key);
  const outgoing = selected ? [text, selected.trimEnd()].filter(Boolean).join("\n\n") : text;
  return {
    text: outgoing,
    tooLong:
      !!selected &&
      (outgoing.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
        expandAssistantCitationsForProvider(outgoing).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
    restore() {
      if (!key || !selected) return;
      const current = listPicks(key);
      let missing = "";
      for (const { source } of collectAssistantCitations(selected))
        if (!current.includes(source)) missing += source + " ";
      setListPicks(key, missing + current);
    },
    commit() {
      if (!key || !selected) return;
      let current = listPicks(key);
      for (const { source } of collectAssistantCitations(selected))
        current = current.replace(source + " ", "");
      setListPicks(key, current);
    },
  };
}
