import { isNeverAuto } from "@t3tools/client-runtime/never-auto";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  NewThreadEnvironmentDefault,
  NewThreadEnvironmentRule,
} from "@t3tools/contracts/settings";

export interface NewThreadEnvironmentSettings {
  readonly loadBalancingEnabled: boolean;
  readonly loadBalancingWeights: Readonly<Record<string, number>>;
  readonly newThreadEnvironment?: NewThreadEnvironmentDefault | undefined;
  readonly newThreadEnvironmentRules: Readonly<Record<string, NewThreadEnvironmentRule>>;
  readonly newThreadLastEnvironment?: string | undefined;
}

type MachineConfig = Pick<ServerConfig, "settings"> | null | undefined;

/** `newThreadLastEnvironment` when Auto balance was the last pick. */
export const AUTO_ENVIRONMENT_PICK = "auto";

/** Before this setting existed, the Load balancing switch decided whether drafts start on Auto. */
export function newThreadEnvironmentDefault(
  settings: NewThreadEnvironmentSettings,
): NewThreadEnvironmentDefault {
  return settings.newThreadEnvironment ?? (settings.loadBalancingEnabled ? "auto" : "project");
}

/** A legacy "Manual only" weight reads as excluded until the machine gets a rule of its own. */
function ruleKeptHere(
  settings: NewThreadEnvironmentSettings,
  environmentId: string,
): NewThreadEnvironmentRule | undefined {
  return (
    settings.newThreadEnvironmentRules[environmentId] ??
    (settings.loadBalancingWeights[environmentId] === 0 ? "exclude" : undefined)
  );
}

/** The exclusions this client keeps to itself, which count until the machine has its own setting. */
export function environmentsExcludedHere(
  settings: NewThreadEnvironmentSettings,
): ReadonlyArray<EnvironmentId> {
  const known = new Set([
    ...Object.keys(settings.newThreadEnvironmentRules),
    ...Object.keys(settings.loadBalancingWeights),
  ]);
  return [...known]
    .filter((environmentId) => ruleKeptHere(settings, environmentId) === "exclude")
    .map((environmentId) => EnvironmentId.make(environmentId));
}

/** The machine's own Never auto comes before this client's rule for it. */
export function newThreadEnvironmentRule(
  settings: NewThreadEnvironmentSettings,
  environmentId: string,
  config: MachineConfig,
): NewThreadEnvironmentRule | undefined {
  const rule = ruleKeptHere(settings, environmentId);
  if (isNeverAuto(config, rule === "exclude")) return "exclude";
  return rule === "exclude" ? undefined : rule;
}

export function isExcludedFromAuto(
  settings: NewThreadEnvironmentSettings,
  environmentId: string,
  config: MachineConfig,
) {
  return newThreadEnvironmentRule(settings, environmentId, config) === "exclude";
}

export type NewThreadStart =
  | { readonly kind: "auto" }
  | { readonly kind: "project" }
  | { readonly kind: "environment"; readonly environmentId: string };

/**
 * Where an untouched draft starts. Picking Auto balance sticks under every default. The
 * last-picked machine's own rule wins over the default for all machines; an excluded machine is
 * never remembered.
 */
export function resolveNewThreadStart(
  settings: NewThreadEnvironmentSettings,
  configOf: (environmentId: string) => MachineConfig,
): NewThreadStart {
  const fallback = newThreadEnvironmentDefault(settings);
  const last = settings.newThreadLastEnvironment;
  if (last === AUTO_ENVIRONMENT_PICK) return { kind: "auto" };
  if (last === undefined) {
    return fallback === "project" ? { kind: "project" } : { kind: "auto" };
  }
  const rule = newThreadEnvironmentRule(settings, last, configOf(last));
  const mode =
    rule === "exclude" ? (fallback === "last-used" ? "auto" : fallback) : (rule ?? fallback);
  return mode === "last-used" ? { kind: "environment", environmentId: last } : { kind: mode };
}
