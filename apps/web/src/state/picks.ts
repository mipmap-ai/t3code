import { useAtomValue } from "@effect/atom-react";
import { createPicksEnvironmentAtoms } from "@t3tools/client-runtime/state/picks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PicksBatchSummary } from "@t3tools/contracts/picks";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironments } from "./environments";

export const picksEnvironment = createPicksEnvironmentAtoms(connectionAtomRuntime);

const openPicksAtom = environmentAtomList("web-picks-list", (environmentId) =>
  picksEnvironment.list({ environmentId, input: {} }),
);

export interface OpenPickBatch extends PicksBatchSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

/**
 * Open batches on every connected environment, newest first. An environment
 * whose server has no picks answers with an error, and lists nothing.
 */
export function useOpenPicks(): ReadonlyArray<OpenPickBatch> {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const results = useAtomValue(
    openPicksAtom(environmentIdsKey(connected.map((environment) => environment.environmentId))),
  );
  return connected
    .flatMap((environment, index) => {
      const result = results[index];
      const batches =
        result === undefined ? [] : (AsyncResult.getOrElse(result, () => null)?.batches ?? []);
      return batches.map((batch) => ({
        ...batch,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
      }));
    })
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    );
}
