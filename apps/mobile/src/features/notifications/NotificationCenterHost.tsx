import { useGT } from "gt-react-native";

import { Sheet } from "../../components/ui/Sheet";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { closeNotificationCenter, useNotificationCenterOpen } from "./notificationCenter";
import { NotificationCenterContent } from "./NotificationCenterContent";

/**
 * Compact phone (candy-bar / Z Fold cover screen) presentation:
 * native Material 3 Modal Bottom Sheet with drag handle and detents.
 * On unfolded / tablet layouts, AdaptiveWorkspaceLayout hosts the docked Side Sheet instead.
 */
export function NotificationCenterHost() {
  const gt = useGT();
  const { layout } = useAdaptiveWorkspaceLayout();
  const open = useNotificationCenterOpen();

  if (!open || layout.usesSplitView) return null;

  return (
    <Sheet title={gt`Notifications`} onClose={closeNotificationCenter}>
      <NotificationCenterContent variant="sheet" onClose={closeNotificationCenter} />
    </Sheet>
  );
}
