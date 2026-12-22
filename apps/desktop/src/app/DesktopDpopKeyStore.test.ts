import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopDpopKeyStore from "./DesktopDpopKeyStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const jwkA = '{"kty":"EC","crv":"P-256","x":"xa","y":"ya","d":"da"}';
const jwkB = '{"kty":"EC","crv":"P-256","x":"xb","y":"yb","d":"db"}';

// `key` models Electron's os_crypt key: replacing it orphans everything encrypted before.
function layerSafeStorageFor(available: boolean, key: Ref.Ref<string>) {
  const prefix = Ref.get(key).pipe(Effect.map((current) => `encrypted:${current}:`));
  return Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Effect.succeed(available),
    encryptString: (value) =>
      prefix.pipe(Effect.map((current) => textEncoder.encode(`${current}${value}`))),
    decryptString: (value) =>
      Effect.gen(function* () {
        const decoded = textDecoder.decode(value);
        const current = yield* prefix;
        if (!decoded.startsWith(current)) {
          return yield* new ElectronSafeStorage.ElectronSafeStorageDecryptError({
            cause: new Error("invalid encrypted keys"),
          });
        }
        return decoded.slice(current.length);
      }),
    selectedStorageBackend: Effect.succeedNone,
  } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
}

function layerFor(baseDir: string, available: boolean, key: Ref.Ref<string>) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  return DesktopDpopKeyStore.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerEnvironment,
        layerSafeStorageFor(available, key),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
}

/** Runs `effect` against a fresh store for each call, sharing one state directory. */
const withStateDir = <A, E>(
  test: (
    run: <B, F>(
      effect: Effect.Effect<
        B,
        F,
        | DesktopDpopKeyStore.DesktopDpopKeyStore
        | DesktopEnvironment.DesktopEnvironment
        | FileSystem.FileSystem
        | Path.Path
      >,
      options?: { readonly available?: boolean },
    ) => Effect.Effect<B, F>,
    osKey: Ref.Ref<string>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-dpop-key-store-test-",
    });
    const osKey = yield* Ref.make("key-1");
    return yield* test(
      (effect, options) =>
        effect.pipe(
          Effect.provide(Layer.orDie(layerFor(baseDir, options?.available ?? true, osKey))),
        ),
      osKey,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const store = DesktopDpopKeyStore.DesktopDpopKeyStore;

describe("DesktopDpopKeyStore", () => {
  it.effect("creates a key and reads it back after a restart", () =>
    withStateDir((run) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.get("relay"))),
          Option.none(),
        );
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.createIfAbsent("relay", jwkA))),
          Option.some(jwkA),
        );
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.get("relay"))),
          Option.some(jwkA),
        );
      }),
    ),
  );

  it.effect("keeps the first key in a slot and returns it to later creators", () =>
    withStateDir((run) =>
      Effect.gen(function* () {
        const [first, second] = yield* run(
          Effect.flatMap(store, (s) =>
            Effect.all([s.createIfAbsent("relay", jwkA), s.createIfAbsent("relay", jwkB)], {
              concurrency: "unbounded",
            }),
          ),
        );
        assert.deepStrictEqual(first, second);
        assert.deepStrictEqual(yield* run(Effect.flatMap(store, (s) => s.get("relay"))), first);
      }),
    ),
  );

  it.effect("does not lose a slot when different slots are created concurrently", () =>
    withStateDir((run) =>
      Effect.gen(function* () {
        yield* run(
          Effect.flatMap(store, (s) =>
            Effect.all([s.createIfAbsent("relay", jwkA), s.createIfAbsent("management", jwkB)], {
              concurrency: "unbounded",
            }),
          ),
        );
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.get("relay"))),
          Option.some(jwkA),
        );
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.get("management"))),
          Option.some(jwkB),
        );
      }),
    ),
  );

  it.effect("encrypts keys at rest", () =>
    withStateDir((run) =>
      Effect.gen(function* () {
        const raw = yield* run(
          Effect.gen(function* () {
            yield* (yield* store).createIfAbsent("relay", jwkA);
            const environment = yield* DesktopEnvironment.DesktopEnvironment;
            const path = yield* Path.Path;
            const fileSystem = yield* FileSystem.FileSystem;
            return yield* fileSystem.readFileString(
              path.join(environment.stateDir, "dpop-proof-keys.json"),
            );
          }),
        );
        assert.notInclude(raw, '"d":"da"');
        assert.include(raw, '"encryptedKeys"');
      }),
    ),
  );

  it.effect("reports unavailable safeStorage so the caller can fall back", () =>
    withStateDir((run) =>
      Effect.gen(function* () {
        const options = { available: false };
        assert.deepStrictEqual(
          yield* run(
            Effect.flatMap(store, (s) => s.createIfAbsent("relay", jwkA)),
            options,
          ),
          Option.none(),
        );
        assert.deepStrictEqual(
          yield* run(
            Effect.flatMap(store, (s) => s.get("relay")),
            options,
          ),
          Option.none(),
        );
      }),
    ),
  );

  it.effect("starts over when the OS encryption key was replaced", () =>
    withStateDir((run, osKey) =>
      Effect.gen(function* () {
        yield* run(Effect.flatMap(store, (s) => s.createIfAbsent("relay", jwkA)));
        yield* Ref.set(osKey, "key-2");
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.get("relay"))),
          Option.none(),
        );
        assert.deepStrictEqual(
          yield* run(Effect.flatMap(store, (s) => s.createIfAbsent("relay", jwkB))),
          Option.some(jwkB),
        );
      }),
    ),
  );

  it.effect("rejects a value that is not a P-256 private JWK", () =>
    withStateDir((run) =>
      Effect.gen(function* () {
        const result = yield* run(
          Effect.flatMap(store, (s) => s.createIfAbsent("relay", '{"kty":"EC"}')),
        ).pipe(Effect.flip);
        assert.strictEqual(result.operation, "invalid-key");
      }),
    ),
  );
});
