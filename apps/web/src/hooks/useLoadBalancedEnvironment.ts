import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  chooseFallbackLoadBalancedEnvironment,
  chooseLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext } from "react";

import { serverEnvironment } from "../state/server";

// Mirrors the freshness window in chooseLoadBalancedEnvironment.
const HOST_RESOURCES_FRESH_MS = 15_000;

// Keyed by content: callers derive the list every render.
const hostResourcesAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const evaluatedAt = Date.now();
    const resources = (
      environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])
    ).map((environmentId) => {
      const result = get(serverEnvironment.hostResources({ environmentId, input: {} }));
      return {
        environmentId,
        resources: result._tag === "Success" ? result.value : null,
        receivedAt: result._tag === "Success" ? result.timestamp : 0,
        alwaysOn: get(serverEnvironment.configValueAtom(environmentId))?.environment.alwaysOn,
        pending: result._tag === "Initial" || result.waiting,
        failed: result._tag === "Failure",
      };
    });
    // Refresh expiring readings instead of only re-evaluating the stale cache into null.
    const nextExpiry = Math.min(
      ...resources
        .map((resource) => resource.receivedAt + HOST_RESOURCES_FRESH_MS)
        .filter((expiresAt) => expiresAt >= evaluatedAt),
    );
    if (Number.isFinite(nextExpiry)) {
      const expiringIds = resources
        .filter((resource) => resource.receivedAt + HOST_RESOURCES_FRESH_MS === nextExpiry)
        .map((resource) => resource.environmentId);
      const timer = setTimeout(
        () => {
          for (const environmentId of expiringIds) {
            get.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
          }
          get.refreshSelf();
        },
        nextExpiry - evaluatedAt + 1,
      );
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { evaluatedAt, resources };
  }),
);

/** Only mounted for unresolved automatic drafts, so idle clients do not poll hosts. */
export function useLoadBalancedEnvironment(environmentIds: readonly EnvironmentId[]) {
  const registry = useContext(RegistryContext);
  const refresh = (ids: readonly EnvironmentId[]) => {
    for (const environmentId of ids) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };
  /** `stayOn` keeps its machine while that can start work, so attachments there upload only once. */
  const refreshSelection = async (ids: readonly EnvironmentId[], stayOn?: EnvironmentId) => {
    const candidates = await Promise.all(
      ids.map(async (environmentId) => {
        const result = await executeAtomQuery(
          registry,
          serverEnvironment.hostResources({ environmentId, input: {} }),
          { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
        );
        return {
          environmentId,
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: Date.now(),
          alwaysOn: registry.get(serverEnvironment.configValueAtom(environmentId))?.environment
            .alwaysOn,
        };
      }),
    );
    const now = Date.now();
    const staying = candidates.filter(({ environmentId }) => environmentId === stayOn);
    return (chooseLoadBalancedEnvironment(staying, now) ??
      chooseFallbackLoadBalancedEnvironment(candidates, now)) as EnvironmentId | null;
  };
  const { evaluatedAt, resources } = useAtomValue(hostResourcesAtom(environmentIds.join("\n")));
  const pending = resources.some((resource) => resource.pending);
  const environmentId = chooseLoadBalancedEnvironment(
    resources,
    evaluatedAt,
  ) as EnvironmentId | null;
  return {
    refresh,
    refreshSelection,
    pending,
    environmentId,
    failed: !pending && environmentId === null && resources.some((resource) => resource.failed),
  };
}
