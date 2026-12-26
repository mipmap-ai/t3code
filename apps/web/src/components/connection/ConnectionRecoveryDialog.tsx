import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { CheckCircle2Icon } from "lucide-react";

import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ConnectionDiagnosisPanel,
  useConnectionDiagnosis,
} from "../settings/ConnectionDiagnosisDetails";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  connectionRecoveryDialogEnvironmentIdAtom,
  deriveDesktopConnectionRecovery,
  type DesktopRecoveryActionKind,
  type DesktopRecoveryHopTone,
} from "./desktopConnectionRecovery.logic";
import { useDesktopConnectionProbe } from "./useDesktopConnectionProbe";

export function openConnectionRecoveryDialog(environmentId: EnvironmentId): void {
  appAtomRegistry.set(connectionRecoveryDialogEnvironmentIdAtom, environmentId);
}

function closeConnectionRecoveryDialog(): void {
  appAtomRegistry.set(connectionRecoveryDialogEnvironmentIdAtom, null);
}

const HOP_TONE_CLASSES: Record<DesktopRecoveryHopTone, string> = {
  ok: "border-success/50 text-success-foreground",
  warning: "border-warning/50 text-warning-foreground",
  error: "border-destructive/50 text-destructive",
  muted: "border-border text-muted-foreground",
};

const HOP_GLYPH: Record<DesktopRecoveryHopTone, string> = {
  ok: "✓",
  warning: "!",
  error: "✕",
  muted: "–",
};

export async function runDesktopRecoveryAction(input: {
  readonly kind: DesktopRecoveryActionKind;
  readonly environmentId: EnvironmentId;
  readonly onRetry: () => Promise<void> | void;
  readonly onOpenEnvironments: () => void;
}): Promise<void> {
  switch (input.kind) {
    case "open-tailscale": {
      const opened = await window.desktopBridge?.openTailscaleApp?.();
      if (!opened) {
        await window.desktopBridge?.openNetworkSettings?.();
      }
      return;
    }
    case "open-network-settings": {
      await window.desktopBridge?.openNetworkSettings?.();
      return;
    }
    case "retry": {
      await input.onRetry();
      return;
    }
    case "open-environments": {
      closeConnectionRecoveryDialog();
      input.onOpenEnvironments();
      return;
    }
  }
}

export function ConnectionRecoveryDialog() {
  const environmentId = useAtomValue(connectionRecoveryDialogEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const environment =
    environmentId === null
      ? null
      : (environments.find((item) => item.environmentId === environmentId) ?? null);

  return (
    <Dialog
      open={environment !== null}
      onOpenChange={(open) => {
        if (!open) closeConnectionRecoveryDialog();
      }}
    >
      <DialogPopup className="max-w-lg">
        {environment !== null ? (
          <ConnectionRecoveryDialogContent environment={environment} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ConnectionRecoveryDialogContent({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const { diagnosis, state } = useConnectionDiagnosis(environment);
  const isDisconnected = environment.connection.phase !== "connected";
  const probe = useDesktopConnectionProbe(isDisconnected);
  const recovery = deriveDesktopConnectionRecovery({
    environment,
    state,
    diagnosis,
    probe,
    resolve: messages,
  });

  const handleRetry = async () => {
    if (environment.entry.enabled === false) {
      await setEnvironmentEnabled({ environmentId: environment.environmentId, enabled: true });
    } else {
      await retryEnvironment(environment.environmentId);
    }
  };
  const handleOpenEnvironments = () => {
    void navigate({ to: "/settings/connections" });
  };

  if (recovery === null) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <CheckCircle2Icon className="size-4 text-success-foreground" />
              <T>Connected</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            {gt`${{ host: environment.label }} is reachable again and threads are syncing.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Button type="button" size="sm" onClick={closeConnectionRecoveryDialog}>
            <T>Done</T>
          </Button>
        </DialogPanel>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{recovery.title}</DialogTitle>
        <DialogDescription>{recovery.description}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid grid-cols-3 gap-2 rounded-lg border border-border/70 bg-muted/20 p-3">
            {recovery.hops.map((hop) => (
              <div key={hop.id} className="flex flex-col items-center gap-1 text-center">
                <span
                  aria-hidden
                  className={cn(
                    "flex size-7 items-center justify-center rounded-md border text-xs font-semibold",
                    HOP_TONE_CLASSES[hop.tone],
                  )}
                >
                  {HOP_GLYPH[hop.tone]}
                </span>
                <span className="max-w-full truncate text-xs font-medium text-foreground">
                  {hop.label}
                </span>
                <span
                  className={cn(
                    "max-w-full truncate text-2xs",
                    hop.tone === "ok"
                      ? "text-success-foreground"
                      : hop.tone === "warning"
                        ? "text-warning-foreground"
                        : hop.tone === "error"
                          ? "text-destructive"
                          : "text-muted-foreground",
                  )}
                >
                  {hop.status}
                </span>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() =>
                void runDesktopRecoveryAction({
                  kind: recovery.primaryAction.kind,
                  environmentId: environment.environmentId,
                  onRetry: handleRetry,
                  onOpenEnvironments: handleOpenEnvironments,
                })
              }
            >
              {recovery.primaryAction.label}
            </Button>
            {recovery.secondaryAction !== null ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  void runDesktopRecoveryAction({
                    kind: recovery.secondaryAction!.kind,
                    environmentId: environment.environmentId,
                    onRetry: handleRetry,
                    onOpenEnvironments: handleOpenEnvironments,
                  })
                }
              >
                {recovery.secondaryAction.label}
              </Button>
            ) : null}
          </div>

          {diagnosis !== null ? (
            <ConnectionDiagnosisPanel
              hostLabel={environment.label}
              diagnosis={diagnosis}
              onRetry={() => void handleRetry()}
              reloadsToRetry={environment.connection.signInMissing === true}
              onAddRoute={null}
            />
          ) : null}
        </div>
      </DialogPanel>
    </>
  );
}
