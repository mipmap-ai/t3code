import type { ReactNode } from "react";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { useSupernovaFlat } from "../supernova/useSupernovaFlat";

/**
 * What stands where the composer would for a thread that takes no messages. `children` say what
 * the thread is and how it is doing, then any actions.
 */
export function ReadOnlyComposerBar(props: {
  readonly children: ReactNode;
  /** It sits on the page's `SupernovaDock`, which replaces the bar's own pill. */
  readonly docked?: boolean;
}) {
  const flat = useSupernovaFlat() && props.docked === true;
  return (
    // The Button's pill radius plus the 8px + 1px border inset, so its corner runs concentric.
    // Fixed rather than rounded-full: large text would otherwise grow the curve into the text.
    <View
      className={cn(
        "flex-row items-center gap-3 border py-2",
        flat
          ? "border-transparent px-1"
          : "rounded-[31px] android:rounded-[33px] border-border-subtle bg-card-alt pe-2 ps-4",
      )}
    >
      {props.children}
    </View>
  );
}
