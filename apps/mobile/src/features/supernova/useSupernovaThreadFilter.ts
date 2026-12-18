import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMemo } from "react";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  computeSupernovaFilterCounts,
  filterThreadsBySupernovaFilter,
  shouldFlattenSupernovaThreadList,
  type SupernovaThreadFilter,
} from "./supernovaWorkspace.logic";

export function useSupernovaThreadFilter(
  threads: readonly EnvironmentThreadShell[],
  filter: SupernovaThreadFilter,
  tag: string | null,
) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const isFavorite = useMemo(
    () => (thread: EnvironmentThreadShell) =>
      configs.get(thread.environmentId)?.settings.favoriteThreads?.[thread.id] === true,
    [configs],
  );
  const counts = useMemo(
    () => computeSupernovaFilterCounts(threads, isFavorite),
    [threads, isFavorite],
  );
  const matches = useMemo(
    () => filterThreadsBySupernovaFilter(threads, filter, tag, isFavorite),
    [threads, filter, tag, isFavorite],
  );
  return {
    counts,
    list: {
      threads: matches,
      isFavorite: filter === "all" || filter === "favorites" ? isFavorite : undefined,
      flattenShelves: shouldFlattenSupernovaThreadList(filter, tag),
      expandAllRows: tag !== null,
    },
  };
}
