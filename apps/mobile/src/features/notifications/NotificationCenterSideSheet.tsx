import { useEffect } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

import { useHardwareBack } from "../../lib/backHandler";
import { WORKSPACE_PANE_TIMING } from "../layout/workspace-pane-animation";
import { closeNotificationCenter, useNotificationCenterOpen } from "./notificationCenter";
import { NotificationCenterContent } from "./NotificationCenterContent";

export const NOTIFICATION_SIDE_SHEET_WIDTH = 340;

/**
 * Expanded / Z Fold unfolded presentation:
 * Material 3 Standard Side Sheet docked on the trailing edge beside the active thread.
 */
export function NotificationCenterSideSheet(props: { readonly enabled: boolean }) {
  const open = useNotificationCenterOpen();
  const visible = props.enabled && open;
  const insets = useSafeAreaInsets();
  const progress = useSharedValue(visible ? 1 : 0);

  useHardwareBack(visible, () => {
    closeNotificationCenter();
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the docked M3 side sheet width and slide-in transition
  useEffect(() => {
    progress.set(withTiming(visible ? 1 : 0, WORKSPACE_PANE_TIMING));
  }, [progress, visible]);

  const containerStyle = useAnimatedStyle(
    () => ({
      width: progress.value * NOTIFICATION_SIDE_SHEET_WIDTH,
      opacity: progress.value,
      transform: [{ translateX: (1 - progress.value) * 24 }],
    }),
    [],
  );

  if (!props.enabled) return null;

  return (
    <Animated.View
      accessibilityElementsHidden={!visible}
      collapsable={false}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
      pointerEvents={visible ? "auto" : "none"}
      className="shrink-0 overflow-hidden border-l border-border bg-screen"
      style={containerStyle}
    >
      <Animated.View
        className="flex-1"
        style={{
          width: NOTIFICATION_SIDE_SHEET_WIDTH,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        <NotificationCenterContent variant="side-sheet" onClose={closeNotificationCenter} />
      </Animated.View>
    </Animated.View>
  );
}
