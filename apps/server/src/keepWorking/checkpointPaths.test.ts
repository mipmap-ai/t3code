import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { workspaceCheckpointPaths } from "./checkpointPaths.ts";

const vcs = VcsDriverRegistry.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("distinguishes nested workspace edits from namesakes elsewhere in the worktree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-paths-" });
    const cwd = path.join(root, "apps", "server");
    yield* fs.makeDirectory(cwd, { recursive: true });
    const unresolved = yield* workspaceCheckpointPaths(new Set(["parser.ts"]), cwd);
    assert.equal(unresolved.size, 1);
    assert.isFalse(unresolved.has("parser.ts"));
    yield* process.run({
      operation: "checkpointPaths.test.init",
      command: "git",
      cwd: root,
      args: ["init"],
      timeoutMs: 10_000,
    });
    const target = "apps/server/parser.ts";
    const outside = new Set(["parser.ts", "apps/server-other/parser.ts"]);
    const paths = new Set([target, ...outside]);
    const nested = yield* workspaceCheckpointPaths(paths, cwd);
    assert.isTrue(nested.has("parser.ts"));
    assert.equal(nested.size, 3);
    assert.isFalse((yield* workspaceCheckpointPaths(outside, cwd)).has("parser.ts"));
    assert.deepEqual(yield* workspaceCheckpointPaths(paths, root), paths);
  }).pipe(Effect.provide(vcs)),
);
