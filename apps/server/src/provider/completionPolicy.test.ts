import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { completionActivityEnabled, makeCompletionPolicy } from "./completionPolicy.ts";

const setup = Effect.fn("CompletionPolicy.test.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  // A runner's TMPDIR can have writable ancestors that disqualify the policy.
  const dir = yield* fs.makeTempDirectoryScoped({ directory: "/tmp" });
  const cwd = `${dir}/project`;
  const file = `${dir}/policy`;
  yield* fs.makeDirectory(cwd);
  const input = {
    cwd,
    task: "Check the build",
    startedAtMs: 123,
    startRevision: null,
    text: 'How about "tomorrow"?\n$(exit 1)',
  };
  const policyFor = Effect.fn("CompletionPolicy.test.policyFor")(function* (
    command: string,
    version?: string,
  ) {
    const [policy, activityEnabled] = yield* Effect.all([
      makeCompletionPolicy(),
      completionActivityEnabled,
    ]).pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_COMPLETION_POLICY: command,
        T3CODE_COMPLETION_POLICY_VERSION: version,
      }),
    );
    assert.equal(activityEnabled, version === "2");
    assert.isDefined(policy);
    return policy;
  });
  return { fs, dir, file, input, policyFor };
});

it.effect("a version alone enables neither a policy nor activity tracking", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* completionActivityEnabled);
    assert.isUndefined(yield* makeCompletionPolicy());
  }).pipe(
    Effect.provideService(HostProcess.Environment, { T3CODE_COMPLETION_POLICY_VERSION: "2" }),
    Effect.provide(NodeServices.layer),
  ),
);

// The test executables use /bin/sh.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("completion policy", () => {
  it.live("uses the host command with a clean environment and one JSON request on stdin", () =>
    Effect.gen(function* () {
      const { fs, file, input, policyFor } = yield* setup();
      yield* fs.writeFileString(
        file,
        `#!/bin/sh
[ "$#" = 0 ] && [ "$PWD" = / ] && [ "$PATH" = /usr/bin:/bin ] && [ -z "$T3CODE_COMPLETION_POLICY" ] || exit 1
cat > "$0.input"
echo '{ "decision" : "allow" }'
`,
        { mode: 0o700 },
      );
      for (const version of [undefined, "1"]) {
        const policy = yield* policyFor(file, version);
        assert.equal(yield* policy({ ...input, activity: "mutation" }), "allow");
        assert.equal(
          yield* fs.readFileString(`${file}.input`),
          JSON.stringify({ version: 1, ...input }) + "\n",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("sends activity only on v2 and leaves the decision to the host for identical text", () =>
    Effect.gen(function* () {
      const { fs, file, input, policyFor } = yield* setup();
      yield* fs.writeFileString(
        file,
        `#!/bin/sh
cat > "$0.input"
echo '{"decision":"withhold"}'
`,
        { mode: 0o700 },
      );
      const policy = yield* policyFor(file, "2");
      for (const activity of ["mutation", "readOnly", undefined] as const) {
        assert.equal(yield* policy({ ...input, activity }), "withhold");
        assert.equal(
          yield* fs.readFileString(`${file}.input`),
          JSON.stringify({ version: 2, ...input, activity: activity ?? "unknown" }) + "\n",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("rejects an unsupported policy version without invoking the command", () =>
    Effect.gen(function* () {
      const { fs, file, input, policyFor } = yield* setup();
      yield* fs.writeFileString(
        file,
        '#!/bin/sh\ncat > "$0.input"\necho \'{"decision":"allow"}\'\n',
        { mode: 0o700 },
      );
      for (const version of ["", " 2", "3"]) {
        const policy = yield* policyFor(file, version);
        assert.equal(yield* policy(input), "withhold");
      }
      assert.isFalse(yield* fs.exists(`${file}.input`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("only accepts an unambiguous decision from a successful process", () =>
    Effect.gen(function* () {
      const { fs, file, input, policyFor } = yield* setup();
      const policy = yield* policyFor(file);
      for (const [response, status, expected] of [
        ['{"decision":"verified"}', 0, "verified"],
        ['{"decision":"verified"}', 1, "withhold"],
        ['{"decision":"withhold","decision":"allow"}', 0, "withhold"],
        ['{"decision":"allow","other":true}', 0, "withhold"],
        ['{"decision":"allow"}' + " ".repeat(1024), 0, "withhold"],
        ["", 0, "withhold"],
      ] as const) {
        yield* fs.writeFileString(
          file,
          `#!/bin/sh\ncat >/dev/null\necho '${response}'\nexit ${status}\n`,
          { mode: 0o700 },
        );
        assert.equal(yield* policy(input), expected);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "only disables an absent policy and never runs a workspace command, even through links",
    () =>
      Effect.gen(function* () {
        const { fs, dir, file, input, policyFor } = yield* setup();
        assert.isUndefined(
          yield* makeCompletionPolicy().pipe(Effect.provideService(HostProcess.Environment, {})),
        );
        const local = `${input.cwd}/policy`;
        yield* fs.writeFileString(
          local,
          '#!/bin/sh\ntouch "$0.ran"\necho \'{"decision":"allow"}\'\n',
          { mode: 0o700 },
        );
        yield* fs.symlink(local, file);
        for (const command of ["", "./policy", `${dir}/missing`, local, file]) {
          const policy = yield* policyFor(command);
          assert.equal(yield* policy(input), "withhold");
        }
        assert.isFalse(yield* fs.exists(`${local}.ran`));
        assert.isFalse(yield* fs.exists(`${file}.ran`));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("withholds a timed-out check and preserves cancellation", () =>
    Effect.gen(function* () {
      const { fs, file, input, policyFor } = yield* setup();
      yield* fs.writeFileString(file, "#!/bin/sh\n", { mode: 0o700 });
      const started = yield* Queue.unbounded<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.andThen(Queue.offer(started, undefined), Effect.never),
      );
      const policy = yield* policyFor(file).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const fiber = yield* policy(input).pipe(Effect.forkChild);
      yield* Queue.take(started);
      yield* TestClock.adjust("120 seconds");
      assert.equal(yield* Fiber.join(fiber), "withhold");
      const cancelled = yield* policy(input).pipe(Effect.forkChild);
      yield* Queue.take(started);
      yield* Fiber.interrupt(cancelled);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(cancelled)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a policy replaceable through a writable parent directory", () =>
    Effect.gen(function* () {
      const { fs, dir, file, input, policyFor } = yield* setup();
      yield* fs.writeFileString(
        file,
        '#!/bin/sh\ncat >/dev/null\necho \'{"decision":"verified"}\'\n',
        { mode: 0o700 },
      );
      const policy = yield* policyFor(file);
      assert.equal(yield* policy(input), "verified");
      yield* fs.chmod(dir, 0o770);
      assert.equal(yield* policy(input), "withhold");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
