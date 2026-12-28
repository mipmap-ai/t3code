import { assert, it } from "@effect/vitest";
import { MessageId, RunAttemptId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { CompletionPolicy } from "../provider/completionPolicy.ts";
import {
  makeCompletionGate,
  checkOutboundMessage,
  recordCompletionMutation,
  cancelCompletionCheck,
} from "./completionGate.ts";

const threadId = ThreadId.make("thread");
const attemptId = RunAttemptId.make("attempt");
const driver = ProviderDriverKind.make("test");
const now = DateTime.makeUnsafe(0);
const base = { threadId, runId: null, nodeId: null, updatedAt: now };
const reply = (text: string, id: string) =>
  ({
    type: "message.updated",
    driver,
    message: {
      ...base,
      createdAt: now,
      createdBy: "agent",
      creationSource: "provider",
      role: "assistant",
      id: MessageId.make(id),
      text,
      streaming: false,
      attachments: [],
    },
  }) satisfies ProviderAdapterEvent;
const item = {
  ...base,
  id: TurnItemId.make("tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
};
const setup = (policy: CompletionPolicy, loadTask = () => Effect.succeed("Check the build")) =>
  makeCompletionGate({
    threadId,
    attemptId,
    sessionId: "session",
    context: { cwd: "/", startRevision: null, startedAtMs: 0 },
    current: Effect.succeed(true),
    loadTask,
    policy,
  });

it.effect("checks a claim split across tools, then lets the agent correct it", () =>
  Effect.gen(function* () {
    const checked: string[] = [];
    const gate = yield* setup(({ text }) => {
      checked.push(text);
      return Effect.succeed(text.includes("passed") ? "withhold" : "allow");
    });
    const start = reply("The build", "one");
    assert.equal(yield* gate.filter(start, 1), start);
    const tool = {
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...item,
        type: "dynamic_tool",
        toolName: "send_to_user",
        input: { message: "passed" },
        output: { sentMessage: "passed" },
      },
    } satisfies ProviderAdapterEvent;
    const redacted = yield* gate.filter(tool, 2);
    assert.deepEqual(redacted, {
      ...tool,
      turnItem: { ...tool.turnItem, input: null, output: null },
    });
    assert.equal(checked.at(-1), "The build\n\npassed");
    const hook = {
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...item,
        type: "notification",
        source: { kind: "system" },
        outcome: "updated",
        summary: "Continue",
        detail: "The build passed",
      },
    } satisfies ProviderAdapterEvent;
    assert.isUndefined(yield* gate.filter(hook, 3));
    const next = reply("is still running.", "two");
    assert.equal(yield* gate.filter(next, 4), next);
    assert.equal(checked.at(-1), "The build\n\nis still running.");
  }),
);

it.effect("saved Bot sends still require the current session and stop with the run", () =>
  Effect.gen(function* () {
    let current = true;
    const gate = yield* makeCompletionGate({
      threadId,
      attemptId,
      sessionId: "session",
      context: undefined,
      loadTask: undefined,
      current: Effect.sync(() => current),
      isSavedBotRun: Effect.succeed(true),
      policy: () => Effect.die("unexpected policy call"),
    });
    yield* Effect.acquireUseRelease(
      gate.open,
      () =>
        Effect.gen(function* () {
          assert.isFalse(yield* checkOutboundMessage(threadId, "Done", "stale"));
          assert.isTrue(yield* checkOutboundMessage(threadId, "Done", "session"));
          current = false;
          assert.isFalse(yield* checkOutboundMessage(threadId, "Done", "session"));
          current = true;
          yield* cancelCompletionCheck(threadId, attemptId);
          assert.isFalse(yield* checkOutboundMessage(threadId, "Done", "session"));
        }),
      () => gate.close,
    );
  }),
);

it.effect("Stop revokes a pending tool decision and rejects a stale provider session", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const gate = yield* setup(() =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    );
    yield* Effect.acquireUseRelease(
      gate.open,
      () =>
        Effect.gen(function* () {
          assert.isFalse(yield* checkOutboundMessage(threadId, "Done", "stale"));
          const check = yield* Effect.forkChild(checkOutboundMessage(threadId, "Done", "session"));
          yield* Deferred.await(started);
          yield* cancelCompletionCheck(threadId, attemptId);
          assert.isFalse(yield* Fiber.join(check));
          assert.isUndefined(yield* gate.filter(reply("Done", "late"), 1));
        }),
      () => gate.close,
    );
  }),
);

it.effect("rechecks a pending decision after a steer and refuses a stale pass", () =>
  Effect.gen(function* () {
    let current = "Check the build";
    const seen: string[] = [];
    const gate = yield* setup(
      ({ task }) => {
        seen.push(task);
        current = "Also check the tests";
        return Effect.succeed(task === current ? "withhold" : "verified");
      },
      () => Effect.succeed(current),
    );
    assert.isUndefined(yield* gate.filter(reply("Done", "one"), 1));
    assert.deepEqual(seen, ["Check the build", "Also check the tests"]);
  }),
);

it.effect.each(["file", "tool"] as const)(
  "rechecks identical text after a %s mutation without inferring success",
  (kind) =>
    Effect.gen(function* () {
      let edited = false;
      const seen: string[] = [];
      const gate = yield* makeCompletionGate({
        threadId,
        attemptId,
        sessionId: "session",
        context: { cwd: "/", startedAtMs: 0, startRevision: null },
        completionActivity: {
          markMutation: () => {
            edited = true;
          },
          read: Effect.sync(() => (edited ? ("mutation" as const) : ("unknown" as const))),
        },
        current: Effect.succeed(true),
        loadTask: () => Effect.succeed("Check the build"),
        policy: ({ text, activity, startRevision }) =>
          Effect.gen(function* () {
            assert.isNull(startRevision);
            seen.push(activity + " " + text);
            if (kind === "tool" && activity === "unknown")
              yield* recordCompletionMutation(threadId, "session");
            return activity === "mutation" ? ("withhold" as const) : ("allow" as const);
          }),
      });
      yield* Effect.acquireRelease(gate.open, () => gate.close);
      yield* recordCompletionMutation(threadId, "wrong");
      assert.isFalse(edited);
      const report = reply("Done", "one");
      if (kind === "file") {
        yield* gate.filter(
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...item,
              type: "file_change",
              fileName: "main.ts",
              operation: "edit",
              status: "waiting",
            },
          },
          1,
        );
        yield* gate.filter(
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...item,
              type: "file_change",
              fileName: "main.ts",
              operation: "edit",
              toolNonExecutionKind: "declined",
            },
          },
          1,
        );
        yield* gate.filter(
          {
            type: "turn_item.updated",
            driver,
            turnItem: { ...item, type: "file_change", fileName: "custom_tool" },
          },
          1,
        );
        assert.equal(yield* gate.filter(report, 1), report);
        yield* gate.filter(
          {
            type: "turn_item.updated",
            driver,
            turnItem: { ...item, type: "file_change", fileName: "main.ts", operation: "edit" },
          },
          2,
        );
      }
      assert.isUndefined(yield* gate.filter(report, 3));
      assert.deepEqual(seen, ["unknown Done", "mutation Done"]);
    }),
);
