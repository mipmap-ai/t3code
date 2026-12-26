import {
  neverAutoSaveTarget,
  pendingNeverAuto,
  type SentNeverAuto,
} from "@t3tools/client-runtime/never-auto";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { NewThreadEnvironmentRule } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettingsHydrated,
  useUpdateEnvironmentSettings,
} from "~/hooks/useSettings";
import type { EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentScopeDenied } from "~/state/session";
import {
  environmentsExcludedHere,
  newThreadEnvironmentRule,
  type NewThreadEnvironmentSettings,
} from "../chat/newThreadEnvironment.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";

type RuleChoice = NewThreadEnvironmentRule | "default";

const RULES = [
  { value: "default", label: msg({ context: "follow the setting for all machines" })`Default` },
  { value: "auto", label: msg("Auto balance") },
  { value: "last-used", label: msg("Last used") },
  { value: "exclude", label: msg("Never auto") },
] as const satisfies ReadonlyArray<{ value: RuleChoice; label: unknown }>;

function omit<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

/** Never auto is the machine's own setting; the other choices stay on this client. */
export function NewThreadMachineRow({
  environment,
  settings,
}: {
  readonly environment: EnvironmentPresentation;
  readonly settings: NewThreadEnvironmentSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const settingsHydrated = useClientSettingsHydrated();
  const canWriteSettings = !useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const updateMachineSettings = useUpdateEnvironmentSettings(environmentId);
  const [sent, setSent] = useState<SentNeverAuto<RuleChoice> | null>(null);
  const saving = pendingNeverAuto(sent, serverConfig);
  const rules = RULES.map((entry) => ({ ...entry, label: m(entry.label) }));
  const saved = newThreadEnvironmentRule(settings, environmentId, serverConfig) ?? "default";
  const target = neverAutoSaveTarget({
    config: serverConfig,
    connected: environment.connection.phase === "connected",
    canWriteSettings,
    excludedHere: environmentsExcludedHere(settings).includes(environmentId),
  });
  const blocked = target === "disconnected" || target === "forbidden";
  const note =
    target === "disconnected"
      ? gt`Connect to this environment to change Never auto.`
      : target === "forbidden"
        ? gt`Your session on this environment cannot change its settings.`
        : target === "client" && saved === "exclude"
          ? gt`Never auto applies on this device only.`
          : null;

  const saveHere = (value: RuleChoice) => {
    // Another row can have changed while this one waited for its machine.
    const current = getClientSettings();
    const others = omit(current.newThreadEnvironmentRules, environmentId);
    void updateClientSettings({
      newThreadEnvironmentRules:
        value === "default" ? others : { ...others, [environmentId]: value },
      // A legacy "Manual only" weight would otherwise keep reading as Never auto.
      loadBalancingWeights: omit(current.loadBalancingWeights, environmentId),
    });
  };
  const choose = (value: RuleChoice) => {
    const neverAuto = value === "exclude";
    if (target === "client" || neverAuto === (saved === "exclude")) {
      saveHere(value);
      return;
    }
    const over = serverConfig?.settings;
    setSent({ choice: value, over, saved: false });
    // A failure shows its own toast.
    updateMachineSettings(
      { neverAuto },
      {
        onSaved: () => {
          if (!neverAuto) saveHere(value);
          setSent({ choice: value, over, saved: true });
        },
        onFailed: () => setSent(null),
      },
    );
  };

  return (
    <EnvironmentRow
      kind={resolveEnvironmentMachineKind(serverConfig)}
      label={environment.label}
      subtitle={<EnvironmentTransportLabel environment={environment} />}
      detail={note === null ? null : <p className="text-xs text-muted-foreground">{note}</p>}
    >
      <Select
        items={rules}
        value={saving ?? saved}
        disabled={!settingsHydrated || saving !== null || (blocked && saved === "exclude")}
        onValueChange={(choice) => {
          const value = RULES.find((entry) => entry.value === choice)?.value;
          // Picking the current choice again fires too.
          if (value !== undefined && value !== saved) choose(value);
        }}
      >
        <SelectTrigger
          size="xs"
          className="w-32"
          aria-label={gt`${{ environment: environment.label }} new thread machine`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {rules.map(({ value, label }) => (
            <SelectItem key={value} value={value} disabled={blocked && value === "exclude"}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </EnvironmentRow>
  );
}
