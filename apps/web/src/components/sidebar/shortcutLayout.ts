import * as Schema from "effect/Schema";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useLocalStorage } from "../../hooks/useLocalStorage";

const shortcutIds = ["settings", "pullRequests", "issues", "picks", "usage"] as const;
export type Shortcut = (typeof shortcutIds)[number];
const shortcutList = Schema.Array(Schema.Literals(shortcutIds));

export function useShortcuts() {
  const [saved, setOrder] = useLocalStorage(
    "t3code.sidebarShortcutOrder",
    shortcutIds,
    shortcutList,
  );
  const [extra, setExtra] = useLocalStorage("t3code.sidebarOverflow", [], shortcutList);
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const order = [...new Set([...saved, ...shortcutIds])];
  const disabled = [...hidden, ...extra];
  function toggle(id: Shortcut, checked: boolean) {
    if (id === "settings" || id === "picks") {
      setExtra((current) => (checked ? current.filter((key) => key !== id) : [...current, id]));
    } else {
      setHidden((current) => (checked ? current.filter((key) => key !== id) : [...current, id]));
    }
  }
  return { order, setOrder, disabled, toggle };
}
