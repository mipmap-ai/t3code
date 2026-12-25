import { useAtomValue } from "@effect/atom-react";
import { part, plural, useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { waitingOnYou } from "../../state/waitingOnYou";

export const openWaitingOnYou = () => rootNavigationRef.navigate("WaitingOnYou");

export function useWaitingOnYouCount(): { readonly count: number; readonly label: string } {
  const gt = useGT();
  const count = useAtomValue(waitingOnYou.countAtom);
  return {
    count,
    label: gt`${plural(
      { count },
      {
        one: part`${{ count }} waiting on you`,
        other: part`${{ count }} waiting on you`,
      },
    )}`,
  };
}

/** How many threads wait on the user, for a header with room for a view; opens the list. */
export function WaitingOnYouPill({
  compact,
  onWidth,
}: {
  /** Shows the number alone, where the words would crowd out the title. */
  readonly compact: boolean;
  readonly onWidth: (width: number) => void;
}) {
  const { count, label } = useWaitingOnYouCount();
  if (count === 0) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={8}
      onLayout={(event) => onWidth(event.nativeEvent.layout.width)}
      onPress={openWaitingOnYou}
      className="h-8 min-w-8 items-center justify-center rounded-full border border-warning-border bg-warning px-2.5 active:opacity-70"
    >
      <AppText
        textRole="label"
        numberOfLines={1}
        className="font-t3-medium text-warning-foreground"
      >
        {compact ? String(count) : label}
      </AppText>
    </Pressable>
  );
}
