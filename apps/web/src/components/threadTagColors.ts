import type { ThreadTagColor } from "@t3tools/contracts/threadTags";
import { msg, useMessages } from "gt-react";

/** The palette behind each color token; tag headers expose the value as `--sidebar-tag-color`. */
export const THREAD_TAG_COLOR_VALUES: Readonly<Record<ThreadTagColor, string>> = {
  blue: "#739fee",
  violet: "#b490f4",
  orange: "#eea25e",
  mint: "#45bd91",
  pink: "#ec779a",
  yellow: "#e1c45d",
};

const THREAD_TAG_COLOR_LABELS = {
  blue: msg({ context: "tag color" })`Blue`,
  violet: msg({ context: "tag color" })`Violet`,
  orange: msg({ context: "tag color" })`Orange`,
  mint: msg({ context: "tag color" })`Mint`,
  pink: msg({ context: "tag color" })`Pink`,
  yellow: msg({ context: "tag color" })`Yellow`,
} satisfies Record<ThreadTagColor, unknown>;

export function useThreadTagColorLabel(): (color: ThreadTagColor) => string {
  const m = useMessages();
  return (color) => m(THREAD_TAG_COLOR_LABELS[color]);
}
