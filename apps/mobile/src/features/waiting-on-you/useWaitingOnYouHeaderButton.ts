import { useControlTheme } from "../../components/ui/useControlTheme";
import { openWaitingOnYou, useWaitingOnYouCount } from "./WaitingOnYouPill";

/** The highest number SF Symbols draws in a circle. */
const LARGEST_SYMBOL = 50;

/** The count as a native bar button, which UIKit sizes and names; null when nothing waits. */
export function useWaitingOnYouHeaderButton() {
  const { colors } = useControlTheme();
  const { count, label } = useWaitingOnYouCount();
  if (count === 0) return null;
  return {
    accessibilityLabel: label,
    icon: count <= LARGEST_SYMBOL ? `${count}.circle.fill` : "exclamationmark.circle.fill",
    tintColor: colors["--color-warning-foreground"],
    separateBackground: true,
    onPress: openWaitingOnYou,
  };
}
