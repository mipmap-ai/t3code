import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { BotMutationProgress } from "./botMutations.ts";

/**
 * The plan without the given environments, keeping every other host's steps and operation ids;
 * null when no host would be left. Returns the same progress when none of them is in the plan.
 */
export function withoutBotMutationEnvironments(
  progress: BotMutationProgress,
  environmentIds: Iterable<EnvironmentId>,
): BotMutationProgress | null {
  const removed = new Set(environmentIds);
  const hosts = progress.plan.hosts.filter((host) => !removed.has(host.environmentId));
  if (hosts.length === progress.plan.hosts.length) return progress;
  if (hosts.length === 0) return null;
  const operations = botMutationOperationIds({ plan: { ...progress.plan, hosts } });
  return {
    plan: { ...progress.plan, hosts },
    records: new Map([...progress.records].filter(([operationId]) => operations.has(operationId))),
  };
}

/** Every operation id the plan still holds, to prune state keyed by operation. */
export function botMutationOperationIds(
  progress: Pick<BotMutationProgress, "plan">,
): ReadonlySet<string> {
  return new Set(progress.plan.hosts.flatMap((host) => host.steps.map((step) => step.operationId)));
}
