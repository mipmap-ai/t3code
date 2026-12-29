import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

const key = "t3code:supernova:local-favorites:v1";
const Overrides = Schema.Record(Schema.String, Schema.Boolean);
const empty: typeof Overrides.Type = {};
export const readLocalFavorites = () => readLocalStorageValue(key, empty, Overrides);

export const localFavoritesAtom = Atom.make((get) => {
  get.addFinalizer(subscribeLocalStorageKey(key, () => get.setSelf(readLocalFavorites())));
  return readLocalFavorites();
});

// A restricted connection can also hide a star set by the host owner.
export function setLocalFavorite(ref: ScopedThreadRef, value: boolean | undefined) {
  writeLocalStorageValue(
    key,
    (current) => {
      const next = { ...current };
      const id = scopedThreadKey(ref);
      if (value === undefined) delete next[id];
      else next[id] = value;
      return next;
    },
    empty,
    Overrides,
    { keepRejected: true },
  );
}
