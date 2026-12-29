import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { expect, it } from "vite-plus/test";
import { readLocalFavorites, setLocalFavorite } from "./localFavorites";

it("keeps local additions and removals separate across hosts with the same thread id", () => {
  const thread = ThreadId.make("same");
  const a = scopeThreadRef(EnvironmentId.make("a"), thread);
  const b = scopeThreadRef(EnvironmentId.make("b"), thread);
  try {
    setLocalFavorite(a, true);
    expect(readLocalFavorites()[scopedThreadKey(b)]).toBeUndefined();
    setLocalFavorite(b, false);
    expect(readLocalFavorites()[scopedThreadKey(a)]).toBe(true);
    setLocalFavorite(a, undefined);
    expect(readLocalFavorites()[scopedThreadKey(a)]).toBeUndefined();
    expect(readLocalFavorites()[scopedThreadKey(b)]).toBe(false);
  } finally {
    setLocalFavorite(a, undefined);
    setLocalFavorite(b, undefined);
  }
});
