import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeRestartCoordinator } from "./RestartCoordinator.ts";

type Work = { readonly runs: number; readonly other: number } | null;

type Gate = {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
};

// The next run-table read claims `gate` once and blocks on it, so a test can act mid-read.
const setup = Effect.gen(function* () {
  const restarts = yield* Ref.make(0);
  const work = yield* Ref.make<Work>({ runs: 0, other: 0 });
  const gate = yield* Ref.make<Gate | null>(null);
  const coordinator = yield* makeRestartCoordinator({
    restart: Ref.update(restarts, (count) => count + 1),
    activeWork: Effect.gen(function* () {
      const claimed = yield* Ref.getAndSet(gate, null);
      if (claimed !== null) {
        yield* Deferred.succeed(claimed.entered, undefined);
        yield* Deferred.await(claimed.release);
      }
      return yield* Ref.get(work);
    }),
    record: () => Effect.void,
  });
  const holdIdleCheck = Effect.gen(function* () {
    const held: Gate = {
      entered: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    yield* Ref.set(gate, held);
    const fiber = yield* Effect.forkChild(coordinator.idleCheck);
    yield* Deferred.await(held.entered);
    return Effect.gen(function* () {
      yield* Deferred.succeed(held.release, undefined);
      yield* Fiber.join(fiber);
      yield* TestClock.adjust("1 second");
    });
  });
  return { coordinator, restarts, work, holdIdleCheck };
});

describe("RestartCoordinator", () => {
  it.effect("a cancel during the idle check's read stops the restart", () =>
    Effect.gen(function* () {
      const { coordinator, restarts, holdIdleCheck } = yield* setup;
      yield* coordinator.schedule({ mode: "when-idle" });
      const release = yield* holdIdleCheck;
      expect((yield* coordinator.cancel).status).toBe("none");
      yield* release;
      expect(yield* Ref.get(restarts)).toBe(0);
      expect((yield* coordinator.state).status).toBe("none");
      yield* coordinator.idleCheck;
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(restarts)).toBe(0);
    }),
  );

  it.effect("a replacement during the idle check's read is not claimed by the stale check", () =>
    Effect.gen(function* () {
      const { coordinator, restarts, holdIdleCheck } = yield* setup;
      yield* coordinator.schedule({ mode: "when-idle" });
      const release = yield* holdIdleCheck;
      yield* coordinator.cancel;
      yield* coordinator.schedule({ mode: "when-idle" });
      yield* release;
      expect(yield* Ref.get(restarts)).toBe(0);
      expect((yield* coordinator.state).status).toBe("waiting-for-idle");
      yield* coordinator.idleCheck;
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(restarts)).toBe(1);
    }),
  );

  it.effect("restart now during the idle check's read restarts exactly once", () =>
    Effect.gen(function* () {
      const { coordinator, restarts, holdIdleCheck } = yield* setup;
      yield* coordinator.schedule({ mode: "when-idle" });
      const release = yield* holdIdleCheck;
      yield* coordinator.schedule({ mode: "now", confirmation: "restart-now" });
      yield* release;
      expect(yield* Ref.get(restarts)).toBe(1);
      expect((yield* coordinator.cancel).status).toBe("restarting");
      yield* coordinator.schedule({ mode: "now", confirmation: "restart-now" });
      yield* coordinator.idleCheck;
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(restarts)).toBe(1);
    }),
  );

  it.effect("waits while work is unknown and reports unknown run counts as null", () =>
    Effect.gen(function* () {
      const { coordinator, restarts, work } = yield* setup;
      yield* Ref.set(work, null);
      const state = yield* coordinator.schedule({ mode: "when-idle" });
      expect(state).toMatchObject({ status: "waiting-for-idle", activeRuns: null });
      yield* coordinator.idleCheck;
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(restarts)).toBe(0);
    }),
  );

  it.effect("is unavailable without a launcher hook and never restarts", () =>
    Effect.gen(function* () {
      const coordinator = yield* makeRestartCoordinator({
        restart: null,
        activeWork: Effect.succeed({ runs: 0, other: 0 }),
        record: () => Effect.void,
      });
      expect(yield* coordinator.schedule({ mode: "now", confirmation: "restart-now" })).toEqual({
        status: "unavailable",
        mode: null,
        requestedAt: null,
        activeRuns: 0,
        reason: "no-supervisor",
      });
    }),
  );
});
