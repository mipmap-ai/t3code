import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { localFavoritesAtom, setLocalFavorite } from "./localFavorites";

export function useThreadFavorite(ref: ScopedThreadRef) {
  const { environmentId, threadId } = ref;
  const remote = useAtomValue(serverEnvironment.threadFavoritesAtom(environmentId), (entries) =>
    entries === null ? null : entries[threadId] === true,
  );
  const local = useAtomValue(localFavoritesAtom, (entries) => entries[scopedThreadKey(ref)]);
  const denied = useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const favorite = local ?? remote;
  const toggleFavorite = () => {
    if (favorite === null) return;
    if (denied || local !== undefined) {
      setLocalFavorite(ref, !favorite === remote ? undefined : !favorite);
      return;
    }
    void updateSettings({
      environmentId,
      input: { patch: { favoriteThreads: { [threadId]: favorite ? null : true } } },
    });
  };
  return { favorite, toggleFavorite };
}
