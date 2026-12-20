import {
  botMutationView,
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { BOT_MUTATION_VERSION, ScheduledTaskId, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { randomUUID } from "../../../lib/utils";
import { browserBotMutationStore } from "../../../state/botMutationStore";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Radio, RadioGroup } from "../../ui/radio-group";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { removalRequest } from "./botMutations.logic";
import type { BotRow, BotRowInstallation } from "./botsFleet.logic";
import { useBotMutationRunner } from "./useBotMutations";

const ALL = "all";

/** Removal scope is always chosen explicitly: one exact installation, or every one you can edit. */
export function removalChoices(row: BotRow, destinations: readonly BotMutationDestination[]) {
  const writable = row.installations.filter((entry) => {
    const host = destinations.find((item) => item.environmentId === entry.health.environmentId);
    return (
      entry.writable &&
      entry.health.runs.active === 0 &&
      host?.connected &&
      (host.legacy ||
        (host.canMutate &&
          (host.mutationVersion ?? 0) >= BOT_MUTATION_VERSION &&
          entry.health.revision !== null))
    );
  });
  const kept = row.installations.filter((entry) => !writable.includes(entry));
  return { writable, kept };
}

export function BotRemoveDialog({
  row,
  destinations,
  onClose,
  onRemoved,
}: {
  readonly row: BotRow;
  readonly destinations: readonly BotMutationDestination[];
  readonly onClose: () => void;
  /** Every installation of this Bot is gone. */
  readonly onRemoved: () => void;
}) {
  const gt = useGT();
  const run = useBotMutationRunner();
  const legacy = useAtomCommand(serverEnvironment.botCommand, {
    label: "bot delete",
    reportFailure: false,
  });
  const { writable, kept } = removalChoices(row, destinations);
  const [choice, setChoice] = useState<string | null>(
    writable.length === 1 ? writable[0]!.health.environmentId : null,
  );
  const [busy, setBusy] = useState(false);
  const chosen =
    choice === ALL ? writable : writable.filter((entry) => entry.health.environmentId === choice);
  const remaining = row.installations.filter((entry) => !chosen.includes(entry));

  const supports = (entry: BotRowInstallation) => {
    const destination = destinations.find(
      (item) => item.environmentId === entry.health.environmentId,
    );
    return (
      (destination?.mutationVersion ?? 0) >= BOT_MUTATION_VERSION && entry.health.revision !== null
    );
  };

  const remove = async () => {
    if (chosen.length === 0 || busy) return;
    setBusy(true);
    const guarded = chosen.filter(supports);
    const older = chosen.filter((entry) => !supports(entry));
    let unresolved = false;
    if (guarded.length > 0) {
      const planned = planBotMutation(
        removalRequest(
          randomUUID(),
          row.logicalBotId,
          guarded.map((entry) => ({
            environmentId: entry.health.environmentId,
            botId: entry.health.botId,
            revision: entry.health.revision!,
          })),
        ),
        {
          newOperationId: randomUUID,
          newTriggerId: () => ScheduledTaskId.make(randomUUID()),
        },
      );
      if (planned.ok) {
        try {
          const store = browserBotMutationStore();
          await store.begin(startBotMutationProgress(planned.plan), planned.credentials);
          const progress = await run(planned.plan.planId, destinations);
          unresolved = progress === null || !botMutationView(progress, []).complete;
        } catch {
          unresolved = true;
        }
      } else unresolved = true;
    }
    // Older hosts have no revision check; they keep the single-installation delete they had.
    const failures: { readonly environmentId: EnvironmentId; readonly error: string }[] = [];
    for (const entry of older) {
      const result = await legacy({
        environmentId: entry.health.environmentId,
        input: { type: "delete", id: entry.health.botId },
      });
      if (result._tag === "Failure")
        failures.push({
          environmentId: entry.health.environmentId,
          error: String(squashAtomCommandFailure(result)),
        });
    }
    setBusy(false);
    onClose();
    if (failures.length > 0)
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not remove Bot`,
          description: failures
            .map(
              (failure) =>
                `${writable.find((entry) => entry.health.environmentId === failure.environmentId)?.label ?? ""}: ${failure.error}`,
            )
            .join(" · "),
        }),
      );
    if (unresolved)
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Removal not finished`,
          description: gt`Check the unfinished change on the Bots page.`,
        }),
      );
    if (!unresolved && failures.length === 0) {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Bot removed`,
          description:
            chosen.length === 1
              ? gt`Removed from ${{ host: chosen[0]!.label }}.`
              : gt`Removed from ${{ count: chosen.length }} environments.`,
        }),
      );
      if (remaining.length === 0) onRemoved();
    }
  };

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Remove “${{ name: row.name }}”?`}</DialogTitle>
          <DialogDescription>
            <T>This removes the Bot and its triggers from the environments you choose.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            {kept.some((entry) => entry.health.runs.active > 0) ? (
              <p className="text-sm text-muted-foreground">
                <T>Wait for the current run to finish before removing a running installation.</T>
              </p>
            ) : null}
            <RadioGroup
              aria-label={gt`Remove from`}
              value={choice}
              disabled={busy}
              onValueChange={(value) => setChoice(typeof value === "string" ? value : null)}
            >
              {writable.map((entry) => (
                <label
                  key={entry.health.environmentId}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-sm"
                >
                  <Radio value={entry.health.environmentId} />
                  <span className="min-w-0 truncate">{gt`Only on ${{ host: entry.label }}`}</span>
                </label>
              ))}
              {writable.length > 1 ? (
                <label className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-sm">
                  <Radio value={ALL} />
                  <span className="min-w-0">
                    {gt`All ${{ count: writable.length }} environments you can edit`}
                  </span>
                </label>
              ) : null}
            </RadioGroup>
            {chosen.length > 0 && remaining.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`${{ hosts: remaining.map((entry) => entry.label).join(", ") }} keep their installation and settings.`}
              </p>
            ) : null}
            {kept.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`You can't remove it from ${{ hosts: kept.map((entry) => entry.label).join(", ") }} here.`}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy || chosen.length === 0}
            onClick={() => void remove()}
          >
            {chosen.length === 1
              ? gt`Remove from ${{ host: chosen[0]!.label }}`
              : chosen.length > 1
                ? gt`Remove from ${{ count: chosen.length }} environments`
                : gt`Remove`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
