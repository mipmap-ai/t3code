import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  connectionCatalogDisplayUrl,
  hasRelayRoute,
} from "@t3tools/client-runtime/connection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { memo } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  activeComposerRecoveryEnvironmentIdAtom,
  deriveDesktopConnectionRecovery,
  selectSidebarRecoveryEnvironment,
} from "./desktopConnectionRecovery.logic";
import { ConnectionRecoveryDialog, openConnectionRecoveryDialog } from "./ConnectionRecoveryDialog";
import { useDesktopConnectionProbe } from "./useDesktopConnectionProbe";

const sidebarRecoveryTargetAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const activeComposerEnvironmentId = get(activeComposerRecoveryEnvironmentIdAtom);
  const items = [...presentations.entries()].map(([environmentId, presentation]) => ({
    environment: {
      ...presentation,
      environmentId,
      label: presentation.entry.target.label,
      displayUrl: connectionCatalogDisplayUrl(presentation.entry),
      relayManaged: hasRelayRoute(presentation.entry),
      pinned: presentation.entry.pinned === true,
    },
    state: AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    ),
  }));
  return selectSidebarRecoveryEnvironment(items, activeComposerEnvironmentId);
}).pipe(Atom.withLabel("web:sidebar-recovery-target"));

/**
 * Compact sidebar pill for a disconnected background environment, suppressed whenever the active
 * chat composer banner is already showing recovery for that same environment.
 */
export const SidebarConnectionRecoveryPill = memo(function SidebarConnectionRecoveryPill() {
  const messages = useMessages();
  const target = useAtomValue(sidebarRecoveryTargetAtom);
  const probe = useDesktopConnectionProbe(target !== null);

  const recovery =
    target === null
      ? null
      : deriveDesktopConnectionRecovery({
          environment: target.environment,
          state: target.state,
          diagnosis: null,
          probe,
          resolve: messages,
        });

  return (
    <>
      <ConnectionRecoveryDialog />
      {recovery === null ? null : (
        <div className="mx-(--sidebar-row-content-inset) shrink-0">
          <SharedTooltipTrigger
            render={
              <Button
                variant={recovery.variant === "error" ? "destructive-outline" : "warning-outline"}
                size="compact"
                data-connection-recovery-pill={recovery.environmentId}
                className="w-full justify-start"
                onClick={() => openConnectionRecoveryDialog(recovery.environmentId)}
              />
            }
            label={recovery.title}
            align="start"
          >
            <TriangleAlertIcon />
            <span className="min-w-0 truncate">{recovery.pillLabel}</span>
          </SharedTooltipTrigger>
        </div>
      )}
    </>
  );
});
