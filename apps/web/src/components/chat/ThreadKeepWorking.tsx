import { useAtomValue } from "@effect/atom-react";
import { keepWorkingDescription } from "@t3tools/client-runtime/state/server";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Checkbox } from "../ui/checkbox";
import { useThreadDetailsVisible } from "./useThreadDetailsVisible";

export function ThreadKeepWorking({ environmentId, threadId }: ScopedThreadRef) {
  const gt = useGT();
  const m = useMessages();
  const visible = useThreadDetailsVisible();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.keepWorking === true,
  );
  const allowed = useAtomValue(serverEnvironment.setKeepWorking.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    visible && supported && allowed
      ? serverEnvironment.keepWorking({ environmentId, input: { threadId } })
      : null,
  );
  const setKeepWorking = useAtomCommand(serverEnvironment.setKeepWorking);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = useId();
  const state = query.isSuccess ? query.data : null;
  if (!supported || !allowed || (!state && !query.error)) return null;

  const change = async (enabled: boolean) => {
    if (saving || !state) return;
    setSaving(true);
    const result = await setKeepWorking({
      environmentId,
      input: {
        threadId,
        enabled,
        ...(enabled && !state.enabled && state.revision !== undefined
          ? { expectedRevision: state.revision }
          : {}),
      },
    });
    setFailed(result._tag === "Failure");
    setSaving(false);
  };
  const label = gt`Keep working`;
  return (
    <div className="border-b border-border/65 px-2 py-1.5">
      <label
        htmlFor={id}
        className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-1.5 hover:bg-muted/50"
      >
        {state ? (
          <Checkbox
            id={id}
            aria-label={label}
            aria-describedby={`${id}-status`}
            checked={state.enabled}
            disabled={saving}
            onCheckedChange={(enabled) => void change(enabled)}
          />
        ) : null}
        <span className="min-w-0 text-sm leading-4 font-medium text-foreground/80">
          {label}
          <span
            id={`${id}-status`}
            role="status"
            className="mt-1 block text-xs font-normal wrap-anywhere text-muted-foreground"
          >
            {query.error ?? (state && keepWorkingDescription(state, m))}
          </span>
          {failed ? (
            <span
              role="alert"
              className="mt-1 block text-xs font-normal text-destructive"
            >{gt`Could not update Keep working.`}</span>
          ) : null}
        </span>
      </label>
    </div>
  );
}
