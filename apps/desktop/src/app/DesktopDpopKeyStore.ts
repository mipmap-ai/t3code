import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

/** A P-256 private JWK, the only key shape the renderer's DPoP signer imports. */
export const DpopPrivateJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});
const DpopPrivateJwkJson = Schema.fromJsonString(DpopPrivateJwk);
const decodeDpopPrivateJwkJson = Schema.decodeUnknownOption(DpopPrivateJwkJson);

const EncryptedDpopKeyDocument = Schema.Struct({
  version: Schema.Literal(1),
  encryptedKeys: Schema.String,
});
const EncryptedDpopKeyDocumentJson = fromLenientJson(EncryptedDpopKeyDocument);
const decodeDocument = Schema.decodeEffect(EncryptedDpopKeyDocumentJson);
const encodeDocument = Schema.encodeEffect(EncryptedDpopKeyDocumentJson);

const DpopKeyRecordsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeKeyRecords = Schema.decodeEffect(DpopKeyRecordsJson);
const encodeKeyRecords = Schema.encodeEffect(DpopKeyRecordsJson);

export class DesktopDpopKeyStoreError extends Schema.TaggedError<DesktopDpopKeyStoreError>()(
  "DesktopDpopKeyStoreError",
  {
    operation: Schema.Literals([
      "check-encryption-availability",
      "read",
      "decode",
      "encrypt",
      "write",
      "invalid-key",
    ]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Desktop DPoP key store failed during ${this.operation} at ${this.path}.`;
  }
}

/**
 * DPoP private keys encrypted with Electron safeStorage in the app's state directory.
 *
 * The renderer's IndexedDB lives in a best-effort Chromium storage bucket that the quota manager
 * evicts under disk pressure, while the connection catalog's DPoP-bound tokens stay on disk. Losing
 * the key there orphans every paired environment, so desktop keeps keys here instead.
 */
export class DesktopDpopKeyStore extends Context.Service<
  DesktopDpopKeyStore,
  {
    /** The stored private JWK, or none when absent or safeStorage cannot decrypt. */
    readonly get: (keyId: string) => Effect.Effect<Option.Option<string>, DesktopDpopKeyStoreError>;
    /**
     * Stores `privateJwk` unless the slot already holds a key, and returns the slot's key. None when
     * safeStorage is unavailable, so the caller falls back to its own storage.
     */
    readonly createIfAbsent: (
      keyId: string,
      privateJwk: string,
    ) => Effect.Effect<Option.Option<string>, DesktopDpopKeyStoreError>;
  }
>()("@t3tools/desktop/app/DesktopDpopKeyStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const random = yield* SecureRandom.SecureRandom;
  const keysPath = path.join(environment.stateDir, "dpop-proof-keys.json");
  // Read-modify-write of one file: concurrent creates for different slots must not drop each other.
  const lock = yield* Semaphore.make(1);
  const fail = (operation: DesktopDpopKeyStoreError["operation"]) => (cause: unknown) =>
    new DesktopDpopKeyStoreError({ operation, path: keysPath, cause });

  const encryptionAvailable = safeStorage.isEncryptionAvailable.pipe(
    Effect.mapError(fail("check-encryption-availability")),
  );

  const readRecords = Effect.gen(function* () {
    const raw = yield* fileSystem
      .readFileString(keysPath)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed<string | null>(null)
            : Effect.fail(fail("read")(error)),
        ),
      );
    if (raw === null) return {};
    const document = yield* decodeDocument(raw).pipe(Effect.mapError(fail("decode")));
    const encrypted = yield* Effect.fromResult(Base64.decode(document.encryptedKeys)).pipe(
      Effect.mapError(fail("decode")),
    );
    const decrypted = yield* safeStorage.decryptString(encrypted).pipe(Effect.option);
    if (Option.isNone(decrypted)) {
      // Electron regenerates its key when the OS keyring entry is lost. These keys are gone for
      // good, and so is the encrypted connection catalog whose tokens they were bound to.
      yield* Effect.logWarning("Desktop DPoP keys can no longer be decrypted; starting over.", {
        keysPath,
      });
      return {};
    }
    return yield* decodeKeyRecords(decrypted.value).pipe(Effect.mapError(fail("decode")));
  });

  const writeRecords = Effect.fn("desktop.dpopKeyStore.writeRecords")(function* (
    records: Readonly<Record<string, string>>,
  ) {
    const plaintext = yield* encodeKeyRecords(records).pipe(Effect.mapError(fail("encrypt")));
    const encrypted = yield* safeStorage
      .encryptString(plaintext)
      .pipe(Effect.mapError(fail("encrypt")));
    const contents = yield* encodeDocument({
      version: 1,
      encryptedKeys: Base64.encode(encrypted),
    }).pipe(Effect.mapError(fail("write")));
    const suffix = (yield* random.uuidV4()).replace(/-/g, "");
    const tempPath = `${keysPath}.${process.pid}.${suffix}.tmp`;
    yield* fileSystem
      .makeDirectory(path.dirname(keysPath), { recursive: true })
      .pipe(Effect.mapError(fail("write")));
    yield* fileSystem
      .writeFileString(tempPath, `${contents}\n`, { mode: 0o600 })
      .pipe(
        Effect.andThen(fileSystem.rename(tempPath, keysPath)),
        Effect.mapError(fail("write")),
        Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      );
  });

  return DesktopDpopKeyStore.of({
    get: Effect.fn("desktop.dpopKeyStore.get")(function* (keyId) {
      if (!(yield* encryptionAvailable)) return Option.none();
      const records = yield* lock.withPermit(readRecords);
      return Option.fromNullishOr(records[keyId]);
    }),
    createIfAbsent: Effect.fn("desktop.dpopKeyStore.createIfAbsent")(function* (keyId, privateJwk) {
      if (Option.isNone(decodeDpopPrivateJwkJson(privateJwk))) {
        return yield* fail("invalid-key")(undefined);
      }
      if (!(yield* encryptionAvailable)) return Option.none();
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const records = yield* readRecords;
          const existing = records[keyId];
          if (existing !== undefined) return Option.some(existing);
          yield* writeRecords({ ...records, [keyId]: privateJwk });
          return Option.some(privateJwk);
        }),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopDpopKeyStore, make);
