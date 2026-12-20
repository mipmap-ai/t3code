import type { NewThreadEnvironmentDefault, NewThreadEnvironmentRule } from "@t3tools/contracts";

export interface NewThreadEnvironmentSettings {
  readonly loadBalancingEnabled: boolean;
  readonly loadBalancingWeights: Readonly<Record<string, number>>;
  readonly newThreadEnvironment?: NewThreadEnvironmentDefault | undefined;
  readonly newThreadEnvironmentRules: Readonly<Record<string, NewThreadEnvironmentRule>>;
  readonly newThreadLastEnvironment?: string | undefined;
}

/** `newThreadLastEnvironment` when Auto balance was the last pick. */
export const AUTO_ENVIRONMENT_PICK = "auto";

/** Before this setting existed, the Load balancing switch decided whether drafts start on Auto. */
export function newThreadEnvironmentDefault(
  settings: NewThreadEnvironmentSettings,
): NewThreadEnvironmentDefault {
  return settings.newThreadEnvironment ?? (settings.loadBalancingEnabled ? "auto" : "project");
}

/** A legacy "Manual only" weight reads as excluded until the machine gets a rule of its own. */
export function newThreadEnvironmentRule(
  settings: NewThreadEnvironmentSettings,
  environmentId: string,
): NewThreadEnvironmentRule | undefined {
  return (
    settings.newThreadEnvironmentRules[environmentId] ??
    (settings.loadBalancingWeights[environmentId] === 0 ? "exclude" : undefined)
  );
}

export function isExcludedFromAuto(settings: NewThreadEnvironmentSettings, environmentId: string) {
  return newThreadEnvironmentRule(settings, environmentId) === "exclude";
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
export function resolveNewThreadStart(settings: NewThreadEnvironmentSettings): NewThreadStart {
  const fallback = newThreadEnvironmentDefault(settings);
  const last = settings.newThreadLastEnvironment;
  if (last === AUTO_ENVIRONMENT_PICK) return { kind: "auto" };
  if (last === undefined) {
    return fallback === "project" ? { kind: "project" } : { kind: "auto" };
  }
  const rule = newThreadEnvironmentRule(settings, last);
  const mode =
    rule === "exclude" ? (fallback === "last-used" ? "auto" : fallback) : (rule ?? fallback);
  return mode === "last-used" ? { kind: "environment", environmentId: last } : { kind: mode };
}
