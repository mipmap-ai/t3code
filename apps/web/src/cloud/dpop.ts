import { msg } from "gt-react";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface BrowserDpopKey {
  readonly privateKey: CryptoKey;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

export class BrowserDpopError extends Schema.TaggedError<BrowserDpopError>()("BrowserDpopError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isBrowserDpopError = Schema.is(BrowserDpopError);

const DPOP_DATABASE_NAME = "t3code:cloud-auth";
const DPOP_DATABASE_VERSION = 1;
const DPOP_KEY_STORE_NAME = "keys";
const DPOP_KEY_ID = "relay-dpop-proof-key";
const decodeDpopPublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

export const layer = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

function dpopError(message: string, cause?: unknown) {
  return new BrowserDpopError({
    ...translatableMessage(message),
    ...(cause === undefined ? {} : { cause }),
  });
}

function openDpopDatabase(): Effect.Effect<IDBDatabase, BrowserDpopError> {
  return Effect.callback<IDBDatabase, BrowserDpopError>((resume) => {
    const request = indexedDB.open(DPOP_DATABASE_NAME, DPOP_DATABASE_VERSION);
    request.addEventListener("error", () =>
      resume(
        Effect.fail(dpopError(msg("Could not open DPoP key storage."), request.error ?? undefined)),
      ),
    );
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(DPOP_KEY_STORE_NAME)) {
        request.result.createObjectStore(DPOP_KEY_STORE_NAME);
      }
    });
    request.addEventListener("success", () => resume(Effect.succeed(request.result)));
  });
}

function readStoredBrowserDpopKey(
  keyId: string,
): Effect.Effect<BrowserDpopKey | null, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.succeed(null);
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<BrowserDpopKey | null, BrowserDpopError>((resume) => {
        const request = database
          .transaction(DPOP_KEY_STORE_NAME, "readonly")
          .objectStore(DPOP_KEY_STORE_NAME)
          .get(keyId);
        request.addEventListener("error", () =>
          resume(
            Effect.fail(dpopError(msg("Could not read DPoP key."), request.error ?? undefined)),
          ),
        );
        request.addEventListener("success", () =>
          resume(Effect.succeed((request.result as BrowserDpopKey | undefined) ?? null)),
        );
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

function writeStoredBrowserDpopKey(
  keyId: string,
  key: BrowserDpopKey,
): Effect.Effect<void, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.void;
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<void, BrowserDpopError>((resume) => {
        const transaction = database.transaction(DPOP_KEY_STORE_NAME, "readwrite");
        transaction.addEventListener("error", () =>
          resume(
            Effect.fail(
              dpopError(msg("Could not write DPoP key."), transaction.error ?? undefined),
            ),
          ),
        );
        transaction.addEventListener("complete", () => resume(Effect.void));
        transaction.objectStore(DPOP_KEY_STORE_NAME).put(key, keyId);
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

const DpopPrivateJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});
const DpopPrivateJwkJson = Schema.fromJsonString(DpopPrivateJwk);
const decodeDpopPrivateJwk = Schema.decodeUnknownEffect(DpopPrivateJwk);
const decodeDpopPrivateJwkJson = Schema.decodeUnknownEffect(DpopPrivateJwkJson);
const encodeDpopPrivateJwkJson = Schema.encodeEffect(DpopPrivateJwkJson);

/** Where the desktop app keeps keys outside Chromium's evictable storage. */
export interface DesktopDpopKeyStorage {
  readonly get: (keyId: string) => Promise<string | null>;
  /** Stores the key unless the slot has one; returns the slot's key, or null when unavailable. */
  readonly createIfAbsent: (keyId: string, privateJwk: string) => Promise<string | null>;
}

/** The IndexedDB slot every browser key lived in before desktop keys moved to safeStorage. */
export interface LegacyDpopKeyStorage {
  readonly read: (keyId: string) => Effect.Effect<BrowserDpopKey | null, BrowserDpopError>;
  readonly write: (keyId: string, key: BrowserDpopKey) => Effect.Effect<void, BrowserDpopError>;
}

const indexedDbKeyStorage: LegacyDpopKeyStorage = {
  read: readStoredBrowserDpopKey,
  write: writeStoredBrowserDpopKey,
};

function desktopKeyStorage(): DesktopDpopKeyStorage | null {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const get = bridge?.getDpopProofKey;
  const createIfAbsent = bridge?.createDpopProofKey;
  return get && createIfAbsent ? { get, createIfAbsent } : null;
}

const importBrowserDpopKey = Effect.fn("dpop.importBrowserDpopKey")(function* (
  privateJwk: typeof DpopPrivateJwk.Type,
) {
  const publicJwk = yield* decodeDpopPublicJwk({
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  }).pipe(Effect.mapError((cause) => dpopError(msg("Stored DPoP proof key is invalid."), cause)));
  const privateKey = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
      ]),
    catch: (cause) => dpopError(msg("Could not import DPoP private key."), cause),
  });
  return {
    privateKey,
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
  } satisfies BrowserDpopKey;
});

const generatePrivateJwk = Effect.gen(function* () {
  const generated = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ]) as Promise<CryptoKeyPair>,
    catch: (cause) => dpopError(msg("Could not generate DPoP proof key."), cause),
  });
  const exported = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", generated.privateKey),
    catch: (cause) => dpopError(msg("Could not export DPoP private key."), cause),
  }).pipe(
    Effect.flatMap(decodeDpopPrivateJwk),
    Effect.mapError((cause) =>
      isBrowserDpopError(cause)
        ? cause
        : dpopError(msg("Could not export DPoP private key."), cause),
    ),
  );
  const publicJwk = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", generated.publicKey),
    catch: (cause) => dpopError(msg("Could not export DPoP public key."), cause),
  }).pipe(
    Effect.flatMap((jwk) => decodeDpopPublicJwk(jwk)),
    Effect.mapError((cause) =>
      isBrowserDpopError(cause)
        ? cause
        : dpopError(msg("Generated DPoP public key is invalid."), cause),
    ),
  );
  return { ...publicJwk, d: exported.d } satisfies typeof DpopPrivateJwk.Type;
});

function desktopStorageCall<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => dpopError(msg("Could not reach desktop DPoP key storage."), cause),
  });
}

const importStoredJwk = (stored: string) =>
  decodeDpopPrivateJwkJson(stored).pipe(
    Effect.mapError((cause) => dpopError(msg("Stored DPoP proof key is invalid."), cause)),
    Effect.flatMap(importBrowserDpopKey),
  );

/**
 * Desktop keeps keys in safeStorage. A key already in IndexedDB keeps being used, because every
 * environment session it paired is bound to its thumbprint and the key cannot be exported to move.
 * IndexedDB stays the store when safeStorage is unavailable and outside the desktop app.
 */
export const loadOrCreateBrowserDpopKey = Effect.fn("dpop.loadOrCreateBrowserDpopKey")(function* (
  keyId: string,
  storage: {
    readonly desktop: DesktopDpopKeyStorage | null;
    readonly legacy: LegacyDpopKeyStorage;
  },
) {
  const { desktop, legacy } = storage;
  if (desktop !== null) {
    const stored = yield* desktopStorageCall(() => desktop.get(keyId));
    if (stored !== null) return yield* importStoredJwk(stored);
  }
  const legacyKey = yield* legacy.read(keyId);
  if (legacyKey !== null) return legacyKey;

  const privateJwk = yield* generatePrivateJwk;
  if (desktop !== null) {
    const encoded = yield* encodeDpopPrivateJwkJson(privateJwk).pipe(
      Effect.mapError((cause) => dpopError(msg("Could not export DPoP private key."), cause)),
    );
    const winner = yield* desktopStorageCall(() => desktop.createIfAbsent(keyId, encoded));
    if (winner !== null) return yield* importStoredJwk(winner);
  }
  const key = yield* importBrowserDpopKey(privateJwk);
  yield* legacy.write(keyId, key);
  return key;
});

/** The stored key, or a new one persisted on first use, as a DPoP proof key. */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  return yield* loadOrCreateNamedProofKey(DPOP_KEY_ID);
});

/** A separate key in its own slot of the same store, such as a host's recovery key. */
export const loadOrCreateNamedProofKey = Effect.fn("dpop.loadOrCreateNamedProofKey")(function* (
  keyId: string,
) {
  const signature = yield* Signature.Signature;
  const browserKey = yield* loadOrCreateBrowserDpopKey(keyId, {
    desktop: desktopKeyStorage(),
    legacy: indexedDbKeyStorage,
  });
  const privateKey = yield* Signature.privateKeyFromCryptoKey(
    Signature.ecdsaP256,
    browserKey.privateKey,
  ).pipe(Effect.mapError((cause) => dpopError(msg("Could not load DPoP proof key."), cause)));
  return {
    publicJwk: browserKey.publicJwk,
    sign: (signingInput) =>
      signature.sign(privateKey, signingInput).pipe(
        Effect.mapError(
          (cause) =>
            new DpopProof.DpopProofError({
              ...translatableMessage(msg("Could not sign DPoP proof.")),
              cause,
            }),
        ),
      ),
  } satisfies DpopProof.DpopProofKey;
});
