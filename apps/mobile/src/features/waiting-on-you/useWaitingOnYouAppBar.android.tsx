import { useState } from "react";
import { useWindowDimensions, type LayoutChangeEvent } from "react-native";

import { useWaitingOnYouCount, WaitingOnYouPill } from "./WaitingOnYouPill";

/** Narrower bars, such as a split view's list, keep their title and show the number alone. */
const WORDS_BAR_WIDTH = 400;
const TITLE_GAP = 8;

/** The pill beside the app bar's actions, and the room its title leaves for it. */
export function useWaitingOnYouAppBar() {
  const { fontScale } = useWindowDimensions();
  const { count } = useWaitingOnYouCount();
  const [barWidth, setBarWidth] = useState(0);
  const [pillWidth, setPillWidth] = useState(0);
  return {
    onBarLayout: (event: LayoutChangeEvent) => setBarWidth(event.nativeEvent.layout.width),
    titleInset: count === 0 ? 0 : pillWidth + TITLE_GAP,
    pill: (
      <WaitingOnYouPill
        compact={barWidth < WORDS_BAR_WIDTH * Math.max(1, fontScale)}
        onWidth={setPillWidth}
      />
    ),
  };
}
