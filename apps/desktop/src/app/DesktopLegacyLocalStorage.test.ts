import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";

const environmentFor = (input: {
  readonly appDataDirectory: string;
  readonly isDevelopment: boolean;
}) =>
  DesktopEnvironment.DesktopEnvironment.of({
    appDataDirectory: input.appDataDirectory,
    isDevelopment: input.isDevelopment,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

it.layer(NodeServices.layer)("DesktopLegacyLocalStorage", (it) => {
  it.effect("skips V1 Local Storage import in development", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const userDataPath = path.join(root, "user-data");
      const appDataDirectory = path.join(root, "app-data");
      yield* fs.makeDirectory(userDataPath, { recursive: true });
      yield* fs.makeDirectory(appDataDirectory, { recursive: true });

      const taken = yield* Effect.gen(function* () {
        const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
        yield* legacy.load(userDataPath);
        return yield* legacy.take;
      }).pipe(
        Effect.provide(DesktopLegacyLocalStorage.layer),
        Effect.provideService(
          DesktopEnvironment.DesktopEnvironment,
          environmentFor({ appDataDirectory, isDevelopment: true }),
        ),
      );

      expect(Option.isNone(taken)).toBe(true);
      expect(yield* fs.exists(path.join(userDataPath, "v1-local-storage-imported"))).toBe(false);
    }),
  );

  it.effect("writes the import marker when no V1 profile is present in production", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const userDataPath = path.join(root, "user-data");
      const appDataDirectory = path.join(root, "app-data");
      yield* fs.makeDirectory(userDataPath, { recursive: true });
      yield* fs.makeDirectory(appDataDirectory, { recursive: true });

      const taken = yield* Effect.gen(function* () {
        const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
        yield* legacy.load(userDataPath);
        yield* legacy.complete;
        return yield* legacy.take;
      }).pipe(
        Effect.provide(DesktopLegacyLocalStorage.layer),
        Effect.provideService(
          DesktopEnvironment.DesktopEnvironment,
          environmentFor({ appDataDirectory, isDevelopment: false }),
        ),
      );

      expect(Option.isNone(taken)).toBe(true);
      expect(yield* fs.exists(path.join(userDataPath, "v1-local-storage-imported"))).toBe(true);
    }),
  );
});
