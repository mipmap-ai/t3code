import { lazy, Suspense } from "react";

import { isFeatureEnabled, useFeatureEnabled } from "../../featureControls";
import { toggleWaitingOnYou, useWaitingOnYouOpen } from "./waitingOnYouOpen";

const WaitingOnYouView = lazy(() => import("./WaitingOnYouView"));

/** The one place the list opens, beside whatever page is showing. */
export function WaitingOnYou() {
  const enabled = useFeatureEnabled("waitingOnYou");
  const open = useWaitingOnYouOpen((state) => state.open);
  if (!enabled || !open) return null;
  return (
    <Suspense fallback={null}>
      <WaitingOnYouView />
    </Suspense>
  );
}

export function toggleWaitingOnYouFromKey(event: KeyboardEvent): boolean {
  if (!isFeatureEnabled("waitingOnYou")) return false;
  event.preventDefault();
  event.stopPropagation();
  toggleWaitingOnYou();
  return true;
}
