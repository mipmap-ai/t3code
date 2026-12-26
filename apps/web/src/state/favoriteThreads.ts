import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "./presentation";

/** Starred threads across environments, by `scopedThreadKey`. */
export function favoriteThreadKeys(
  configs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [environmentId, config] of configs) {
    for (const threadId of Object.keys(config.settings?.favoriteThreads ?? {})) {
      keys.add(scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(threadId))));
    }
  }
  return keys;
}

const favoriteThreadKeysAtom = Atom.make((get) => {
  const next = favoriteThreadKeys(get(environmentPresentations.serverConfigsAtom));
  const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
  // Config pushes are frequent; an unchanged set must not re-render the sidebar.
  return previous !== null &&
    previous.size === next.size &&
    [...next].every((key) => previous.has(key))
    ? previous
    : next;
}).pipe(Atom.withLabel("web-favorite-thread-keys"));

export function useFavoriteThreadKeys(): ReadonlySet<string> {
  return useAtomValue(favoriteThreadKeysAtom);
}
