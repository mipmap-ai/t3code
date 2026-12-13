import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = ["pullRequests", "issues", "usage"] as const;

export const NAVIGATION_ENTRY_LABELS = {
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  usage: msg("Usage"),
};

export function layoutShortcuts<T extends string>(
  order: readonly T[],
  disabled: readonly string[],
  capacity: number,
) {
  const enabled = order.filter((id) => !disabled.includes(id));
  const limit =
    enabled.length === order.length && order.length <= capacity
      ? capacity
      : Math.max(0, capacity - 1);
  const visible = enabled.slice(0, limit);
  return { visible, overflow: order.filter((id) => !visible.includes(id)) };
}
