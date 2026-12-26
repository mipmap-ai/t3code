import { portalCueSelector } from "@t3tools/client-runtime/bot-portal";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";

import { useQuietThreadVisibleTurnItemsValue } from "../../state/entities";

/**
 * The step a bot's portal shows. The selector must keep its identity between renders, which the
 * React Compiler can only guarantee when the run id arrives as an argument, not inside ChatView.
 */
export function usePortalCue(ref: ScopedThreadRef | null, runId: RunId | undefined) {
  return useQuietThreadVisibleTurnItemsValue(ref, portalCueSelector(runId));
}
