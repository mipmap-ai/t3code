import {
  resolveEnvironmentMachineKind,
  type NewThreadEnvironmentDefault,
  type NewThreadEnvironmentRule,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";

import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import type { EnvironmentPresentation } from "~/state/environments";
import {
  newThreadEnvironmentDefault,
  newThreadEnvironmentRule,
  type NewThreadEnvironmentSettings,
} from "../chat/newThreadEnvironment.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSearchableSetting } from "./settingsSearch";

const DEFAULTS = [
  { value: "auto", label: msg("Auto balance") },
  { value: "last-used", label: msg("Last used") },
  { value: "project", label: msg("Project's machine") },
] as const satisfies ReadonlyArray<{ value: NewThreadEnvironmentDefault; label: unknown }>;

type RuleChoice = NewThreadEnvironmentRule | "default";

const RULES = [
  { value: "default", label: msg({ context: "follow the setting for all machines" })`Default` },
  { value: "auto", label: msg("Auto balance") },
  { value: "last-used", label: msg("Last used") },
  { value: "exclude", label: msg("Never auto") },
] as const satisfies ReadonlyArray<{ value: RuleChoice; label: unknown }>;

const ruleSummaries = {
  auto: ({ environment }: { environment: string }) => msg`${{ environment }} auto balance`,
  "last-used": ({ environment }: { environment: string }) => msg`${{ environment }} last used`,
  exclude: ({ environment }: { environment: string }) => msg`${{ environment }} never auto`,
} as const;

function summarize(
  environments: ReadonlyArray<Pick<EnvironmentPresentation, "environmentId" | "label">>,
  settings: NewThreadEnvironmentSettings,
  resolve: MessageResolver,
): string {
  const fallback = newThreadEnvironmentDefault(settings);
  const parts = [resolve(DEFAULTS.find((entry) => entry.value === fallback)!.label)];
  for (const environment of environments) {
    const rule = newThreadEnvironmentRule(settings, environment.environmentId);
    if (rule !== undefined) {
      parts.push(resolve(ruleSummaries[rule]({ environment: environment.label })));
    }
  }
  return parts.join(" · ");
}

function omit<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

export function LoadBalancingSettings({
  environments,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const settings = useClientSettings((current) => ({
    loadBalancingEnabled: current.loadBalancingEnabled,
    loadBalancingWeights: current.loadBalancingWeights,
    newThreadEnvironment: current.newThreadEnvironment,
    newThreadEnvironmentRules: current.newThreadEnvironmentRules,
    newThreadLastEnvironment: current.newThreadLastEnvironment,
  }));
  const settingsHydrated = useClientSettingsHydrated();
  const gt = useGT();
  const m = useMessages();
  const defaults = DEFAULTS.map((entry) => ({ ...entry, label: m(entry.label) }));
  const rules = RULES.map((entry) => ({ ...entry, label: m(entry.label) }));

  if (environments.length < 2) return null;

  const { id, title } = searchableSetting("load-balancing");
  return (
    <FoldedSettingsSection
      id={id}
      title={title}
      summary={summarize(environments, settings, m)}
      control={
        <Select
          items={defaults}
          value={newThreadEnvironmentDefault(settings)}
          disabled={!settingsHydrated}
          onValueChange={(choice) => {
            const value = DEFAULTS.find((entry) => entry.value === choice)?.value;
            if (value === undefined) return;
            // Older clients read the switch this setting replaced.
            updateClientSettings({
              newThreadEnvironment: value,
              loadBalancingEnabled: value !== "project",
            });
          }}
        >
          <SelectTrigger size="xs" className="w-36" aria-label={gt`New threads start on`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {defaults.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Auto balance starts new threads in shared projects on the machine with the most free CPU
          and memory, judged by its live reading and its load over the last hour. Last used starts
          them on the machine you picked last. A machine's own choice applies when it was your last
          pick.
        </T>
      </p>
      {environments.map((environment) => (
        <EnvironmentRow
          key={environment.environmentId}
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          label={environment.label}
          subtitle={<EnvironmentTransportLabel environment={environment} />}
        >
          <Select
            items={rules}
            value={newThreadEnvironmentRule(settings, environment.environmentId) ?? "default"}
            disabled={!settingsHydrated}
            onValueChange={(choice) => {
              const value = RULES.find((entry) => entry.value === choice)?.value;
              if (value === undefined) return;
              const environmentId = environment.environmentId;
              const others = omit(settings.newThreadEnvironmentRules, environmentId);
              updateClientSettings({
                newThreadEnvironmentRules:
                  value === "default" ? others : { ...others, [environmentId]: value },
                // A legacy "Manual only" weight would otherwise keep reading as Never auto.
                loadBalancingWeights: omit(settings.loadBalancingWeights, environmentId),
              });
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
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </EnvironmentRow>
      ))}
    </FoldedSettingsSection>
  );
}
