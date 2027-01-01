import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as AutoProvider from "../provider/AutoProvider.ts";
import { settleAutoSelection } from "./AutoSelection.ts";

const at = DateTime.makeUnsafe("2026-09-03T12:00:00.000Z");
const threadId = ThreadId.make("thread:auto");
const on = (id: string, auto?: ModelSelection["auto"]): ModelSelection => ({
  instanceId: ProviderInstanceId.make(id),
  model: `${id}-model`,
  ...(auto ? { auto } : {}),
});
const requested: ModelSelection = {
  instanceId: ProviderInstanceId.make("auto"),
  model: "auto",
  options: [{ id: "effort", value: "low" }],
};
const stored = on("claudeAgent", { level: "high", request: "default" });

const settle = (
  command: OrchestrationV2ServerCommand,
  current: ModelSelection,
  {
    isBusy = false,
    waiting = undefined as ModelSelection | undefined,
    isSpent = false,
    pins = [] as Array<ModelSelection>,
  } = {},
) =>
  settleAutoSelection({
    autoProvider: {
      ...AutoProvider.AutoProvider.defaultValue(),
      pick: () => Effect.succeed(on("codex", { level: "low", request: "auto" })),
      move: ({ selection }) =>
        Effect.succeed(isSpent ? { ...on("codex"), auto: selection.auto! } : null),
      atLevel: (selection, level) =>
        Effect.succeed({ ...selection, auto: { ...selection.auto, level } }),
    },
    getThread: () =>
      Effect.succeed({
        thread: makeThread(threadId, at, { modelSelection: current }),
        runs: [
          ...(isBusy ? [makeRun(threadId, RunId.make("run:one"), at, { status: "running" })] : []),
          ...(waiting
            ? [
                makeRun(threadId, RunId.make("run:two"), at, {
                  status: "queued",
                  modelSelection: waiting,
                }),
              ]
            : []),
        ],
      }),
    hasReceipt: () => Effect.succeed(false),
  })(command).pipe(
    Effect.map(({ command, override }) => {
      if (override) pins.push(override.to);
      return "modelSelection" in command ? command.modelSelection : undefined;
    }),
  );

const message = (modelSelection?: ModelSelection): OrchestrationV2ServerCommand => ({
  type: "message.dispatch",
  commandId: CommandId.make("command:one"),
  threadId,
  messageId: MessageId.make("message:one"),
  text: "Go on",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
  ...(modelSelection ? { modelSelection } : {}),
});
const choose = (modelSelection: ModelSelection): OrchestrationV2ServerCommand => ({
  type: "thread.model-selection.set",
  commandId: CommandId.make("command:one"),
  threadId,
  modelSelection,
});

describe("settleAutoSelection", () => {
  it.effect("turns Auto on for a thread that had a model", () =>
    Effect.gen(function* () {
      const picked = on("codex", { level: "low", request: "auto" });
      assert.deepEqual(yield* settle(message(requested), on("claudeAgent")), picked);
      assert.deepEqual(yield* settle(choose(requested), on("claudeAgent")), picked);
    }),
  );

  it.effect("keeps an Auto thread where it is and takes only a new level", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* settle(message(), stored));
      const lower = { ...stored, auto: { level: "low", request: "default" } } as const;
      assert.deepEqual(yield* settle(message(requested), stored), lower);
      // A client that was behind names the provider the thread has left.
      assert.deepEqual(yield* settle(message(on("codex", { level: "low" })), stored), lower);
    }),
  );

  it.effect("lets a person's own pick through untouched", () =>
    Effect.gen(function* () {
      const pins: Array<ModelSelection> = [];
      assert.deepEqual(yield* settle(message(on("codex")), stored, { pins }), on("codex"));
      // Choosing the model Auto already uses pins the thread to it.
      const same = on("claudeAgent");
      assert.deepEqual(yield* settle(choose(same), stored, { pins }), same);
      assert.deepEqual(pins, [on("codex"), same]);
      yield* settle(choose(same), on("codex"), { pins });
      // A message that already waits for this model is counted once.
      yield* settle(message(on("codex")), stored, { pins, isBusy: true, waiting: on("codex") });
      assert.lengthOf(pins, 2);
      // One that waited for another model says nothing about this choice.
      yield* settle(choose(same), stored, { pins, isBusy: true, waiting: on("codex") });
      assert.lengthOf(pins, 3);
    }),
  );

  it.effect("moves a spent thread with its next message, but not under a running turn", () =>
    Effect.gen(function* () {
      const moved = { ...on("codex"), auto: stored.auto! };
      assert.deepEqual(yield* settle(message(), stored, { isSpent: true }), moved);
      assert.deepEqual(yield* settle(message(stored), stored, { isSpent: true }), moved);
      assert.isUndefined(yield* settle(message(), stored, { isSpent: true, isBusy: true }));
      assert.deepEqual(yield* settle(message(on("claudeAgent")), stored, { isSpent: true }), moved);
    }),
  );
});
