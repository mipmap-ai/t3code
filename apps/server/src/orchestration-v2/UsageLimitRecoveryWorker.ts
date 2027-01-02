import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent, RunId } from "@t3tools/contracts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as AutoProvider from "../provider/AutoProvider.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { REFILL_POLL_MS, UsageLimitRefill } from "../usage/UsageLimitRefill.ts";
import { limitRecoveryCommand, snoozeHoldsLimitResume } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const refill = yield* UsageLimitRefill;
  const autoProvider = yield* AutoProvider.AutoProvider;
  const due = DueHint.make();
  /**
   * Accounts read as spent since each waiting run failed. Losing an entry, such as in a restart,
   * only means that the run waits for its scheduled reset.
   */
  const spentAccounts = new Map<RunId, Set<string>>();
  /** When each waiting run was last offered another provider. */
  const moveTriedAt = new Map<RunId, number>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(refill.changes, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      includePendingResumes: true,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    // An account counts as refilled only after it was read as spent: a provider can refuse a turn
    // while reported usage still shows room, and resuming on that alone would loop.
    let awaitingRefill = false;
    const refilled = Effect.fnUntraced(function* (thread: (typeof candidates)[number]) {
      const runId = thread.latestRunId;
      const recovery = thread.limitRecovery;
      if (runId === null || !recovery?.autoResume || Date.parse(recovery.resetAt) <= nowMs)
        return false;
      awaitingRefill = true;
      const readings = yield* refill.read({
        instanceId: thread.providerInstanceId,
        model: thread.latestRunModel,
        since: DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt),
      });
      const spent = spentAccounts.get(runId) ?? new Set();
      if (readings.some(({ account, state }) => state === "open" && spent.has(account)))
        return true;
      for (const { account, state } of readings) if (state === "spent") spent.add(account);
      spentAccounts.set(runId, spent);
      return false;
    });
    const moved = Effect.fnUntraced(function* (thread: (typeof candidates)[number]) {
      const runId = thread.latestRunId;
      const { limitRecovery: recovery, modelSelection: selection } = thread;
      if (!selection.auto || runId === null || !recovery?.autoResume) return null;
      if (Date.parse(recovery.resetAt) <= nowMs || recovery.runId !== runId) return null;
      if (snoozeHoldsLimitResume(thread.snoozedUntil, recovery, true, nowMs)) return null;
      if (nowMs - (moveTriedAt.get(runId) ?? -Infinity) < REFILL_POLL_MS) return null;
      moveTriedAt.set(runId, nowMs);
      const { id: threadId, projectId, runtimeMode } = thread;
      return yield* autoProvider
        .move({ surface: "recovery", threadId, projectId, runtimeMode, selection })
        .pipe(Effect.orElseSucceed(() => null));
    });
    const waiting = new Set(candidates.map((thread) => thread.latestRunId));
    for (const runId of spentAccounts.keys()) if (!waiting.has(runId)) spentAccounts.delete(runId);
    for (const runId of moveTriedAt.keys()) if (!waiting.has(runId)) moveTriedAt.delete(runId);
    let acted = false;
    for (const thread of candidates) {
      const isRefilled = yield* refilled(thread);
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        isRefilled,
        isRefilled ? null : yield* moved(thread),
      );
      if (command === null) continue;
      acted = true;
      // One refill buys one attempt, so a refused early resume is not repeated on every tick.
      if (thread.latestRunId !== null) spentAccounts.delete(thread.latestRunId);
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    const pollAt = awaitingRefill ? nowMs + REFILL_POLL_MS : Infinity;
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, pollAt), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
