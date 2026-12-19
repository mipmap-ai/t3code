import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  type BrowserDpopKey,
  type DesktopDpopKeyStorage,
  type LegacyDpopKeyStorage,
  loadOrCreateBrowserDpopKey,
} from "./dpop";

function memoryDesktop(initial: Record<string, string> = {}) {
  const slots = new Map(Object.entries(initial));
  const storage: DesktopDpopKeyStorage = {
    get: async (keyId) => slots.get(keyId) ?? null,
    createIfAbsent: async (keyId, privateJwk) => {
      const existing = slots.get(keyId);
      if (existing !== undefined) return existing;
      slots.set(keyId, privateJwk);
      return privateJwk;
    },
  };
  return { storage, slots };
}

const unavailableDesktop: DesktopDpopKeyStorage = {
  get: async () => null,
  createIfAbsent: async () => null,
};

function memoryLegacy(initial: Record<string, BrowserDpopKey> = {}) {
  const slots = new Map(Object.entries(initial));
  const storage: LegacyDpopKeyStorage = {
    read: (keyId) => Effect.sync(() => slots.get(keyId) ?? null),
    write: (keyId, key) => Effect.sync(() => void slots.set(keyId, key)),
  };
  return { storage, slots };
}

const keyId = "relay-dpop-proof-key";

describe("loadOrCreateBrowserDpopKey", () => {
  it.effect("creates a new desktop key in safeStorage, not IndexedDB", () =>
    Effect.gen(function* () {
      const desktop = memoryDesktop();
      const legacy = memoryLegacy();
      const key = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: desktop.storage,
        legacy: legacy.storage,
      });
      const stored = JSON.parse(desktop.slots.get(keyId) ?? "null");
      assert.deepStrictEqual(Object.keys(stored).toSorted(), ["crv", "d", "kty", "x", "y"]);
      assert.strictEqual(stored.x, key.publicJwk.x);
      assert.strictEqual(stored.y, key.publicJwk.y);
      assert.isFalse(key.privateKey.extractable);
      assert.strictEqual(legacy.slots.size, 0);
    }),
  );

  it.effect("reloads the same safeStorage key after IndexedDB is evicted", () =>
    Effect.gen(function* () {
      const desktop = memoryDesktop();
      const first = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: desktop.storage,
        legacy: memoryLegacy().storage,
      });
      const reloaded = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: desktop.storage,
        legacy: memoryLegacy().storage,
      });
      assert.strictEqual(reloaded.thumbprint, first.thumbprint);
      assert.deepStrictEqual(reloaded.publicJwk, first.publicJwk);
    }),
  );

  it.effect("keeps using a paired legacy IndexedDB key and leaves safeStorage empty", () =>
    Effect.gen(function* () {
      const paired = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: null,
        legacy: memoryLegacy().storage,
      });
      const desktop = memoryDesktop();
      const legacy = memoryLegacy({ [keyId]: paired });
      const key = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: desktop.storage,
        legacy: legacy.storage,
      });
      assert.strictEqual(key, paired);
      assert.strictEqual(desktop.slots.size, 0);
    }),
  );

  it.effect("prefers the safeStorage key when both stores hold one", () =>
    Effect.gen(function* () {
      const desktop = memoryDesktop();
      const fromDesktop = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: desktop.storage,
        legacy: memoryLegacy().storage,
      });
      const other = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: null,
        legacy: memoryLegacy().storage,
      });
      const key = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: desktop.storage,
        legacy: memoryLegacy({ [keyId]: other }).storage,
      });
      assert.strictEqual(key.thumbprint, fromDesktop.thumbprint);
    }),
  );

  it.effect("signs with the key safeStorage already holds when another caller won", () =>
    Effect.gen(function* () {
      const winner = memoryDesktop();
      const winnerKey = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: winner.storage,
        legacy: memoryLegacy().storage,
      });
      const winnerJwk = winner.slots.get(keyId) ?? "";
      const racing: DesktopDpopKeyStorage = {
        get: async () => null,
        createIfAbsent: async () => winnerJwk,
      };
      const key = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: racing,
        legacy: memoryLegacy().storage,
      });
      assert.strictEqual(key.thumbprint, winnerKey.thumbprint);
    }),
  );

  it.effect("falls back to IndexedDB when safeStorage is unavailable", () =>
    Effect.gen(function* () {
      const legacy = memoryLegacy();
      const key = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: unavailableDesktop,
        legacy: legacy.storage,
      });
      assert.strictEqual(legacy.slots.get(keyId), key);
      const reloaded = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: unavailableDesktop,
        legacy: legacy.storage,
      });
      assert.strictEqual(reloaded, key);
    }),
  );

  it.effect("uses IndexedDB outside the desktop app", () =>
    Effect.gen(function* () {
      const legacy = memoryLegacy();
      const key = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: null,
        legacy: legacy.storage,
      });
      assert.strictEqual(legacy.slots.get(keyId), key);
    }),
  );

  it.effect("fails instead of rotating when the safeStorage key is corrupt", () =>
    Effect.gen(function* () {
      const legacy = memoryLegacy();
      const error = yield* loadOrCreateBrowserDpopKey(keyId, {
        desktop: memoryDesktop({ [keyId]: "not json" }).storage,
        legacy: legacy.storage,
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "BrowserDpopError");
      assert.strictEqual(legacy.slots.size, 0);
    }),
  );
});
