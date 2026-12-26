import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { readHostLoads, rememberHostLoad } from "@t3tools/client-runtime/host-loads";
import {
  chooseFallbackLoadBalancedEnvironment,
  chooseLoadBalancedEnvironment,
  type LoadBalancingCandidate,
} from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { serverEnvironment } from "../state/server";
import { useStableCallback } from "./useStableCallback";

// Read again every 15 seconds, when a reading stops counting as fresh, and after a failure too.
const hostLoadQuery = (environmentId: EnvironmentId) =>
  serverEnvironment.liveHostResources({ environmentId, input: {} });

// Keyed by content: callers derive the list every render.
const hostResourcesAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const evaluatedAt = Date.now();
    const resources = (
      environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])
    ).map((environmentId) => {
      const result = get(hostLoadQuery(environmentId));
      if (result._tag === "Success") {
        rememberHostLoad(environmentId, result.value, result.timestamp);
      }
      return {
        environmentId,
        resources: result._tag === "Success" ? result.value : null,
        receivedAt: result._tag === "Success" ? result.timestamp : 0,
        alwaysOn: get(serverEnvironment.configValueAtom(environmentId))?.environment.alwaysOn,
        pending: result._tag === "Initial" || result.waiting,
        failed: result._tag === "Failure",
      };
    });
    return { evaluatedAt, resources };
  }),
);

/**
 * Only mounted for unresolved automatic drafts, so idle clients do not poll hosts. `findUsedUp`
 * names the hosts whose account has nothing left for the draft's models.
 */
export function useLoadBalancedEnvironment(
  environmentIds: readonly EnvironmentId[],
  findUsedUp: (environmentIds: readonly EnvironmentId[], now: number) => ReadonlySet<string>,
) {
  const registry = useContext(RegistryContext);
  const findUsedUpStable = useStableCallback(findUsedUp);
  const refresh = (ids: readonly EnvironmentId[]) => {
    for (const environmentId of ids) {
      registry.refresh(hostLoadQuery(environmentId));
    }
  };
  /** `stayOn` keeps its machine while that can start work, so attachments there upload only once. */
  const refreshSelection = async (ids: readonly EnvironmentId[], stayOn?: EnvironmentId) => {
    const usedUp = findUsedUpStable(ids, Date.now());
    const canStart = (load: LoadBalancingCandidate) =>
      !usedUp.has(load.environmentId) && chooseLoadBalancedEnvironment([load], Date.now()) !== null;
    const loads = await readHostLoads({
      environmentIds: ids,
      read: async (environmentId, signal) => {
        const result = await executeAtomQuery(registry, hostLoadQuery(environmentId), {
          refresh: true,
          reportFailure: false,
          signal,
        });
        return result._tag === "Success" ? result.value : null;
      },
      alwaysOn: (environmentId) =>
        registry.get(serverEnvironment.configValueAtom(environmentId))?.environment.alwaysOn,
      canStart,
      preferred: stayOn,
      now: Date.now,
    });
    const staying = loads.find(({ environmentId }) => environmentId === stayOn);
    if (staying && canStart(staying)) return staying.environmentId;
    return chooseFallbackLoadBalancedEnvironment(loads, Date.now(), usedUp) as EnvironmentId | null;
  };
  const { evaluatedAt, resources } = useAtomValue(hostResourcesAtom(environmentIds.join("\n")));
  const pending = resources.some((resource) => resource.pending);
  const environmentId = chooseLoadBalancedEnvironment(
    resources,
    evaluatedAt,
    findUsedUp(environmentIds, evaluatedAt),
  ) as EnvironmentId | null;
  return {
    refresh,
    refreshSelection,
    pending,
    environmentId,
    failed: !pending && environmentId === null && resources.some((resource) => resource.failed),
  };
}
