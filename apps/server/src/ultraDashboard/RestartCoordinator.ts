import type {
  UltraRestartRequest,
  UltraRestartState,
} from "@t3tools/contracts/ultraServerDashboard";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

interface RestartRequest {
  readonly id: number;
  readonly mode: UltraRestartRequest["mode"];
  readonly requestedAt: number;
  readonly status: "waiting-for-idle" | "restarting";
}

type Transition<A> = readonly [A, RestartRequest | null];

/**
 * Every change to the standing request is one `Ref.modify`, so a cancel or replacement that lands
 * while the idle check awaits the database always wins over that stale check, and only one path
 * ever moves a request to `restarting`.
 */
export const makeRestartCoordinator = Effect.fn("RestartCoordinator.make")(function* (input: {
  /** The launcher's hook that starts this process again; null when nothing would. */
  readonly restart: Effect.Effect<void> | null;
  /** Null when the run table cannot be read, which never counts as idle. */
  readonly activeWork: Effect.Effect<{ readonly runs: number; readonly other: number } | null>;
  readonly record: (summary: string) => Effect.Effect<void>;
}) {
  const ref = yield* Ref.make<RestartRequest | null>(null);
  let nextId = 0;

  const state = Effect.gen(function* () {
    const request = yield* Ref.get(ref);
    const work = yield* input.activeWork;
    return {
      status: request?.status ?? (input.restart === null ? "unavailable" : "none"),
      mode: request?.mode ?? null,
      requestedAt: request?.requestedAt ?? null,
      activeRuns: work?.runs ?? null,
      reason: input.restart === null && request === null ? "no-supervisor" : null,
    } satisfies UltraRestartState;
  });

  const perform = Effect.gen(function* () {
    if (input.restart === null) return;
    yield* input.record("Restarting the server.");
    yield* Effect.logInfo("Ultra maintenance restart");
    // Reply before stopping: the restart closes this connection.
    yield* input.restart.pipe(Effect.delay("500 millis"), Effect.forkDetach);
  });

  const idleCheck = Effect.gen(function* () {
    const seen = yield* Ref.get(ref);
    if (seen?.status !== "waiting-for-idle") return;
    const work = yield* input.activeWork;
    if (work === null || work.runs !== 0 || work.other !== 0) return;
    const claimed = yield* Ref.modify(ref, (current): Transition<boolean> =>
      current?.id === seen.id && current.status === "waiting-for-idle"
        ? [true, { ...current, status: "restarting" }]
        : [false, current],
    );
    if (claimed) yield* perform;
  });

  const schedule = Effect.fn("RestartCoordinator.schedule")(function* (
    request: UltraRestartRequest,
  ) {
    if (input.restart === null) return yield* state;
    const next: RestartRequest = {
      id: ++nextId,
      mode: request.mode,
      requestedAt: yield* Clock.currentTimeMillis,
      status: request.mode === "now" ? "restarting" : "waiting-for-idle",
    };
    // A restart under way is final; a waiting request is replaced.
    const accepted = yield* Ref.modify(ref, (current): Transition<boolean> =>
      current?.status === "restarting" ? [false, current] : [true, next],
    );
    if (accepted) {
      yield* input.record(
        request.mode === "now" ? "Restart now requested." : "Restart when idle requested.",
      );
      if (request.mode === "now") yield* perform;
    }
    return yield* state;
  });

  const cancel = Effect.gen(function* () {
    const cancelled = yield* Ref.modify(ref, (current): Transition<boolean> =>
      current?.status === "waiting-for-idle" ? [true, null] : [false, current],
    );
    if (cancelled) yield* input.record("Restart when idle cancelled.");
    return yield* state;
  }).pipe(Effect.withSpan("RestartCoordinator.cancel"));

  return { state, idleCheck, schedule, cancel };
});
