import { useNavigation } from "@react-navigation/native";
import { openSettings } from "../../settings/settings-navigation";
import { useAtomValue } from "@effect/atom-react";
import { layoutShortcuts } from "@t3tools/client-runtime/navigation-entries";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView } from "react-native";
import { ListRow } from "../../../components/ui/ListRow";
import { Sheet } from "../../../components/ui/Sheet";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { NAVIGATION_TAB_ORDER } from "./navigation-tab-order";
import { NAVIGATION_TAB_ICONS, WORKSPACE_TAB_LABELS } from "./navigation-tabs";

const shortcuts = [...NAVIGATION_TAB_ORDER, "settings"] as const;
export type Shortcut = (typeof shortcuts)[number];
export const shortcutIcons = { ...NAVIGATION_TAB_ICONS, settings: "gearshape" } as const;
export function useSidebarShortcuts() {
  const prefs = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(prefs) ? prefs.value : undefined;
  const previous = saved?.navigationTabOrder ?? [];
  const ids = previous.filter((id): id is Shortcut => shortcuts.some((item) => item === id));
  const order = [...new Set([...ids, ...shortcuts])].filter(
    (id) => !saved?.hiddenNavigationTabs?.includes(id),
  );
  const disabled = saved?.sidebarOverflow ?? [];
  const gt = useGT();
  const m = useMessages();
  function label(id: Shortcut) {
    return id === "settings" ? gt`Settings` : m(WORKSPACE_TAB_LABELS[id]);
  }
  return { order, disabled, label, ready: saved !== undefined };
}

export function useSidebarBar(width: number, selected: string) {
  const { order, disabled, label } = useSidebarShortcuts();
  const [open, setOpen] = useState(false);
  const { visible, overflow } = layoutShortcuts(
    order,
    disabled,
    Math.max(2, Math.floor(width / 52)),
  );
  const tabs: (Shortcut | "more")[] = [...visible];
  if (overflow.length) tabs.push("more");
  const active: Shortcut | "more" = visible.find((id) => id === selected) ?? "more";
  return { tabs, visible, overflow, active, label, open, setOpen };
}

export function ShortcutSheet({
  items,
  close,
  select,
}: {
  items: Shortcut[];
  close: () => void;
  select: (id: Shortcut) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { label } = useSidebarShortcuts();
  return (
    <Sheet title={gt`More`} onClose={close}>
      <ScrollView contentInsetAdjustmentBehavior="automatic">
        {items.map((id) => (
          <ListRow
            key={id}
            icon={shortcutIcons[id]}
            label={label(id)}
            onPress={() => {
              close();
              select(id);
            }}
          />
        ))}
        <ListRow
          icon="robot"
          label={gt`Bots`}
          onPress={() => {
            close();
            openSettings(navigation, "SettingsBots");
          }}
        />
        <ListRow
          icon="slider.horizontal.3"
          label={gt`Customize sidebar`}
          onPress={() => {
            close();
            openSettings(navigation, "SettingsAppearance");
          }}
        />
      </ScrollView>
    </Sheet>
  );
}
