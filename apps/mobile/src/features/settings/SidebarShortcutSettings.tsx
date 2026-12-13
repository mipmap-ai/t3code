import { useGT } from "gt-react-native";
import { useState, useRef } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { shortcutIcons, useSidebarShortcuts } from "../layout/workspace/SidebarShortcuts";
import { SettingsSection } from "./components/SettingsSection";

export function SidebarShortcutSettings() {
  const gt = useGT();
  const { order, disabled, label, ready } = useSidebarShortcuts();
  const save = useAtomCommand(saveMobilePreferences);
  const start = useRef(0);
  const [drag, setDrag] = useState<{ from: number; offset: number } | null>(null);
  function destination(from: number, offset: number) {
    return Math.max(0, Math.min(order.length - 1, from + Math.round(offset / 52)));
  }
  function move(from: number, to: number) {
    if (from === to || !ready) return;
    const next = [...order];
    const [id] = next.splice(from, 1);
    if (!id) return;
    next.splice(to, 0, id);
    void save({ navigationTabOrder: next });
  }
  return (
    <SettingsSection title={gt`Sidebar shortcuts`}>
      {order.map((id, index) => {
        const target = drag ? destination(drag.from, drag.offset) : index;
        const offset = !drag
          ? 0
          : index === drag.from
            ? drag.offset
            : index > drag.from && index <= target
              ? -52
              : index < drag.from && index >= target
                ? 52
                : 0;
        return (
          <View
            key={id}
            style={{
              height: 52,
              transform: [{ translateY: offset }],
              zIndex: drag?.from === index ? 1 : 0,
            }}
            className="flex-row items-center gap-3 pr-4"
          >
            <View
              onStartShouldSetResponder={() => ready}
              onResponderGrant={(event) => {
                start.current = event.nativeEvent.pageY;
                setDrag({ from: index, offset: 0 });
              }}
              onResponderMove={(event) =>
                setDrag({ from: index, offset: event.nativeEvent.pageY - start.current })
              }
              onResponderRelease={(event) => {
                setDrag(null);
                move(index, destination(index, event.nativeEvent.pageY - start.current));
              }}
              onResponderTerminationRequest={() => false}
              onResponderTerminate={() => setDrag(null)}
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel={gt`Reorder ${{ label: label(id) }}`}
              accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
              onAccessibilityAction={(event) =>
                move(
                  index,
                  destination(index, event.nativeEvent.actionName === "increment" ? 52 : -52),
                )
              }
              className="size-12 items-center justify-center"
            >
              <SymbolView name="line.3.horizontal" size={19} tintColorClassName="accent-icon" />
            </View>
            <SymbolView name={shortcutIcons[id]} size={21} tintColorClassName="accent-icon" />
            <AppText className="flex-1 text-foreground">{label(id)}</AppText>
            <ThemedSwitch
              accessibilityLabel={label(id)}
              disabled={!ready}
              value={!disabled.includes(id)}
              onValueChange={(checked) =>
                void save({
                  sidebarOverflow: checked
                    ? disabled.filter((value) => value !== id)
                    : [...disabled, id],
                })
              }
            />
          </View>
        );
      })}
    </SettingsSection>
  );
}
