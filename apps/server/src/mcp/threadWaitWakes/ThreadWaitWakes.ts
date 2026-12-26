import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  isDelegatedAppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  ORCHESTRATOR_MCP_THREAD_WAIT_NEXT,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { runOutcome } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import { forkParked } from "../../serverActivation.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import { threadManagementFailure } from "../OrchestratorMcpService.ts";
import * as ThreadWaitWakeStore from "./ThreadWaitWakeStore.ts";
import { type ThreadWaitOutcome, threadWaitWakeMessage } from "./threadWaitWakeMessage.ts";

type ThreadWaitWake = ThreadWaitWakeStore.ThreadWaitWake;

/** How long one look at the waited-for run lasts before the follower starts another. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
/** Past this a timed-out wait returns no `next`, so one thread cannot pile up followers. */
const MAX_OPEN_WAKES_PER_THREAD = 50;
/** What a linked environment's wait reports for an approval, which has no request id there. */
const WAITING = "waiting";
/** Stop reasons of a turn that a new message or /goal replaced, so the thread itself goes on. */
const REPLACED_TURN_PREFIX = "Stopped to ";

/** A wake's id starts with these, so a finished wait finds the queued message of its run. */
const targetKey = (wake: Pick<ThreadWaitWake, "callerThreadId" | "environmentId" | "threadId">) =>
  canonicalJsonDigest([wake.callerThreadId, wake.environmentId, wake.threadId]);
const runKey = (
  wake: Pick<ThreadWaitWake, "callerThreadId" | "environmentId" | "threadId">,
  runId: RunId,
) => `${targetKey(wake)}:${canonicalJsonDigest(runId)}:`;
const conditionKey = (wake: Pick<ThreadWaitWake, "untilDelegatedWorkSettled" | "untilOutput">) =>
  `${wake.untilDelegatedWorkSettled ? 1 : 0}${wake.untilOutput ? 1 : 0}`;

/** An outcome, with the requests that block the run when it needs an answer. */
type Look =
  | Exclude<ThreadWaitOutcome, { readonly type: "needs_answer" }>
  | { readonly type: "needs_answer"; readonly requests: ReadonlyArray<string> };

const isStop = (event: OrchestrationV2DomainEvent, sinceMs: number) =>
  event.type === "thread.archived" ||
  event.type === "thread.deleted" ||
  (event.type === "turn-item.updated" &&
    event.payload.type === "run_interrupt_request" &&
    !event.payload.message.startsWith(REPLACED_TURN_PREFIX) &&
    DateTime.toEpochMillis(event.payload.updatedAt) >= sinceMs);

const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("Following a thread wait hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

/**
 * Wakes a thread once when a run it waited for ends or needs an answer. A `t3_thread_wait` that
 * times out records the wake here, on the caller's machine, so the caller can end its turn
 * instead of waiting again. One follower per wake watches the run, here or over a link.
 */
export class ThreadWaitWakes extends Context.Service<
  ThreadWaitWakes,
  {
    /**
     * The result the caller gets: with `next` when a timed-out wait will wake it. A finished
     * wait drops the wake that would report the same run. `environmentId` is the linked
     * environment that answered, if one did.
     */
    readonly afterWait: (
      scope: McpInvocationContext.McpInvocationScope,
      input: OrchestratorMcpThreadWaitInput,
      environmentId: EnvironmentId | null,
      result: OrchestratorMcpThreadWaitResult,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult>;
    /** Follows the wakes left open by the last run of this server. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/mcp/threadWaitWakes/ThreadWaitWakes") {}

const make = Effect.gen(function* () {
  const store = yield* ThreadWaitWakeStore.ThreadWaitWakeStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const random = yield* SecureRandom.SecureRandom;
  const followRetry = yield* RemoteDelegation.FollowRetrySchedule;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hereId = yield* environment.getEnvironmentId;
  // Held while a caller's wakes are recorded, dropped or delivered, never while one is followed.
  const callerLocks = yield* KeyedLock.make<ThreadId>();
  const followers = yield* FiberMap.make<string>();
  // What a caller was already woken for, so waiting again on a run that is still blocked by the
  // same request wakes it for the next change instead of at once. A restart may repeat one.
  const reportedRequests = new Map<string, Set<string>>();
  // A restart there continues the run under another id, which only its own answers tell.
  const runThere = new Map<string, RunId>();
  const reportKey = (wake: ThreadWaitWake) => `${runKey(wake, wake.runId)}${conditionKey(wake)}`;
  const reportedFor = (wake: ThreadWaitWake) => {
    const key = reportKey(wake);
    const known = reportedRequests.get(key) ?? new Set<string>();
    reportedRequests.set(key, known);
    return known;
  };

  const callerLeft = Effect.fn("ThreadWaitWakes.callerLeft")(function* (wake: ThreadWaitWake) {
    const shell = yield* threads.getThreadShell(wake.callerThreadId);
    if (shell == null || shell.archivedAt !== null || shell.deletedAt !== null) return true;
    const { turnItems } = yield* threads.getThreadRecords(wake.callerThreadId, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
    });
    return turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        !item.message.startsWith(REPLACED_TURN_PREFIX) &&
        DateTime.toEpochMillis(item.updatedAt) >= wake.createdAtMs,
    );
  });

  const lookHere = Effect.fn("ThreadWaitWakes.lookHere")(function* (wake: ThreadWaitWake) {
    const reported = reportedFor(wake);
    const sequence = yield* threads.getThreadEventSequence(wake.threadId);
    const shell = yield* threads.getThreadShell(wake.threadId);
    if (shell == null || shell.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was deleted.",
      });
    }
    const blocked = Effect.gen(function* () {
      const current = yield* threads.getThreadShell(wake.threadId);
      if (current?.activeRunId == null) return [];
      const { runtimeRequests } = yield* threads.getThreadRecords(
        wake.threadId,
        ["runtimeRequests"],
        { runtimeRequestStatuses: ["pending"] },
      );
      return runtimeRequests
        .filter((request) => request.responseCapability.type === "live")
        .map((request): string => request.id);
    });
    const untilBlocked = Stream.concat(
      Stream.make(undefined),
      threads.streamStoredEventsFrom({
        threadId: wake.threadId,
        afterSequence: sequence,
        eventType: "runtime-request.updated",
      }),
    ).pipe(
      Stream.mapEffect(() => blocked),
      Stream.filter((requests) => requests.some((id) => !reported.has(id))),
      Stream.runHead,
      Effect.map((asking): Look | undefined =>
        Option.isSome(asking) ? { type: "needs_answer", requests: asking.value } : undefined,
      ),
    );
    const untilEnded = threads
      .waitForThread({
        projectId: shell.projectId,
        threadId: wake.threadId,
        runId: wake.runId,
        timeoutMs: FOLLOW_WAIT_MS,
        ...(wake.untilDelegatedWorkSettled ? { untilDelegatedWorkSettled: true } : {}),
        ...(wake.untilOutput ? { untilOutput: true } : {}),
      })
      .pipe(
        Effect.mapError(threadManagementFailure),
        Effect.map((result): Look | undefined => {
          const run = result.resultRun ?? result.run;
          return result.timedOut || run === null
            ? undefined
            : { type: "ended", status: runOutcome(run) };
        }),
      );
    return yield* Effect.raceFirst(untilEnded, untilBlocked);
  });

  const lookThere = Effect.fn("ThreadWaitWakes.lookThere")(function* (
    wake: ThreadWaitWake,
    environmentId: EnvironmentId,
  ): Effect.fn.Return<Look | undefined, OrchestratorMcpFailure> {
    const reported = reportedFor(wake);
    const result = yield* forwarding.waitForThread(
      {
        environmentId: hereId,
        requestNamespace: `thread-wait:${wake.callerThreadId}`,
        thread: {
          threadId: wake.callerThreadId,
          providerSessionId: `thread-wait:${wake.threadId}`,
          providerInstanceId: wake.callerProviderInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      },
      environmentId,
      {
        threadId: wake.threadId,
        runId: wake.runId,
        timeoutMs: FOLLOW_WAIT_MS,
        ...(wake.untilDelegatedWorkSettled ? { untilDelegatedWorkSettled: true } : {}),
        ...(wake.untilOutput ? { untilOutput: true } : {}),
      },
      canonicalJsonDigest([...reported].filter((id) => id !== WAITING).toSorted()),
    );
    if (result.runId !== null) runThere.set(wake.id, result.runId);
    const questions = result.pendingQuestionRequestIds;
    if (questions !== undefined) {
      if (questions.some((id) => !reported.has(id))) {
        return { type: "needs_answer", requests: [...questions, WAITING] };
      }
      for (const id of reported) {
        if (id !== WAITING && !questions.some((question) => question === id)) reported.delete(id);
      }
      return undefined;
    }
    if (result.timedOut) {
      if (result.status !== "waiting") reported.delete(WAITING);
      else if (!reported.has(WAITING)) return { type: "needs_answer", requests: [WAITING] };
      return undefined;
    }
    return { type: "ended", status: result.resultRun?.status ?? result.status };
  });

  const deliver = Effect.fn("ThreadWaitWakes.deliver")(function* (
    wake: ThreadWaitWake,
    outcome: ThreadWaitOutcome,
  ) {
    yield* callerLocks.withLock(
      wake.callerThreadId,
      Effect.gen(function* () {
        const open = yield* store.listForCaller(wake.callerThreadId);
        if (!open.some(({ id }) => id === wake.id)) return;
        if (!(yield* callerLeft(wake))) {
          const names =
            wake.environmentId === null
              ? {
                  title: (yield* threads.getThreadShell(wake.threadId))?.title,
                  environment: undefined,
                }
              : {
                  title: undefined,
                  environment: Option.getOrUndefined(yield* links.get(wake.environmentId))?.label,
                };
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:thread-wait:${wake.id}`),
            threadId: wake.callerThreadId,
            messageId: MessageId.make(`message:thread-wait:${wake.id}`),
            ...threadWaitWakeMessage(wake, names, outcome),
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
        }
        yield* store.remove(wake.id);
      }),
    );
  });

  const lostReason = Effect.fn("ThreadWaitWakes.lostReason")(function* (
    wake: ThreadWaitWake,
    error: OrchestratorMcpFailure,
  ) {
    if (RemoteDelegation.isFinal(error)) return error.message;
    if (wake.environmentId === null || error.code !== "invalid_request") return undefined;
    // A link forgotten here only reads as a bad request.
    return Option.isNone(yield* links.get(wake.environmentId)) ? error.message : undefined;
  });

  /** One look at the run; true once the wake is delivered or dropped. */
  const followOnce = Effect.fn("ThreadWaitWakes.followOnce")(function* (wake: ThreadWaitWake) {
    const sequence = yield* threads.getThreadEventSequence(wake.callerThreadId);
    if (yield* callerLeft(wake)) {
      yield* store.remove(wake.id);
      return true;
    }
    const callerStopped = Stream.mergeAll(
      (["turn-item.updated", "thread.archived", "thread.deleted"] as const).map((eventType) =>
        threads.streamStoredEventsFrom({
          threadId: wake.callerThreadId,
          afterSequence: sequence,
          eventType,
        }),
      ),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.filter((stored) => isStop(stored.event, wake.createdAtMs)),
      Stream.runHead,
      Effect.as(undefined),
    );
    const look = wake.environmentId === null ? lookHere(wake) : lookThere(wake, wake.environmentId);
    const outcome = yield* look.pipe(
      Effect.catchTags({
        OrchestratorMcpFailure: (error) =>
          lostReason(wake, error).pipe(
            Effect.flatMap((reason) =>
              reason === undefined
                ? Effect.fail(error)
                : Effect.succeed<Look>({ type: "lost", reason }),
            ),
          ),
      }),
      Effect.raceFirst(callerStopped),
    );
    if (outcome === undefined) return false;
    yield* deliver(wake, outcome);
    if (outcome.type !== "needs_answer") reportedRequests.delete(reportKey(wake));
    else for (const id of outcome.requests) reportedFor(wake).add(id);
    return true;
  });

  const follow = (wake: ThreadWaitWake) =>
    FiberMap.run(
      followers,
      wake.id,
      followOnce(wake).pipe(
        failOnDefect,
        Effect.retry(followRetry),
        Effect.repeat({ while: (done) => !done }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Following a thread wait failed", cause),
        ),
        Effect.ensuring(Effect.sync(() => runThere.delete(wake.id))),
      ),
      { onlyIfMissing: true },
    );
  /** Whether a wait on `runId` is about the wake's run, which a restart may have continued. */
  const sameRun = Effect.fn("ThreadWaitWakes.sameRun")(function* (
    wake: ThreadWaitWake,
    runId: RunId,
  ) {
    if (wake.runId === runId) return true;
    if (wake.environmentId !== null) return runThere.get(wake.id) === runId;
    const { runs } = yield* threads.getThreadRecords(wake.threadId, ["runs"], {
      runIds: [wake.runId],
      includeRestartContinuations: true,
    });
    return runs.some((run) => run.id === runId);
  });

  const openWakes = Effect.fn("ThreadWaitWakes.openWakes")(function* (
    target: Pick<ThreadWaitWake, "callerThreadId" | "environmentId" | "threadId">,
  ) {
    const open = yield* store.listForCaller(target.callerThreadId);
    return {
      count: open.length,
      onTarget: open.filter(
        (wake) => wake.threadId === target.threadId && wake.environmentId === target.environmentId,
      ),
    };
  });

  /** The caller has read how the run ended, so nothing else reports it. */
  const dropFinished = Effect.fn("ThreadWaitWakes.dropFinished")(function* (
    target: Pick<ThreadWaitWake, "callerThreadId" | "environmentId" | "threadId">,
    input: OrchestratorMcpThreadWaitInput,
    result: OrchestratorMcpThreadWaitResult,
  ) {
    // A wait that asked for less has not seen what the wake is still waiting for.
    const answers = (wake: Pick<ThreadWaitWake, "untilDelegatedWorkSettled" | "untilOutput">) =>
      (!wake.untilDelegatedWorkSettled || input.untilDelegatedWorkSettled === true) &&
      (!wake.untilOutput || input.untilOutput === true);
    const { onTarget } = yield* openWakes(target);
    for (const wake of onTarget) {
      if (!answers(wake)) continue;
      const named = input.runId ?? result.runId;
      if (named !== null && !(yield* sameRun(wake, named))) continue;
      yield* store.remove(wake.id);
      yield* FiberMap.remove(followers, wake.id);
      reportedRequests.delete(reportKey(wake));
    }
    const prefixes = [input.runId, result.runId].flatMap((runId) =>
      runId == null ? [] : [`message:thread-wait:${runKey(target, runId)}`],
    );
    const { runs } = yield* threads.getThreadRecords(target.callerThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const run of runs) {
      const prefix = prefixes.find((candidate) => run.userMessageId?.startsWith(candidate));
      if (run.status !== "queued" || prefix === undefined) continue;
      const conditions = run.userMessageId.slice(prefix.length);
      if (
        !answers({
          untilDelegatedWorkSettled: conditions[0] === "1",
          untilOutput: conditions[1] === "1",
        })
      ) {
        continue;
      }
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:thread-wait-cancel:${run.userMessageId}`),
        threadId: target.callerThreadId,
        runId: run.id,
      });
    }
  });

  /** The caller's own unfinished task that runs on the thread it waited for. */
  const ownTask = Effect.fn("ThreadWaitWakes.ownTask")(function* (
    target: Pick<ThreadWaitWake, "callerThreadId" | "environmentId" | "threadId">,
    input: OrchestratorMcpThreadWaitInput,
    result: OrchestratorMcpThreadWaitResult,
  ) {
    const { subagents } = yield* threads.getThreadRecords(target.callerThreadId, ["subagents"], {
      subagentStatuses: ["idle", "pending", "running", "waiting"],
    });
    return subagents.find((task) => {
      if (task.origin !== "app_owned" || task.result !== null) return false;
      if (task.completionDelivery?.state === "disposed") return false;
      if (target.environmentId === null) return task.childThreadId === target.threadId;
      const remote = task.remoteChild;
      return (
        remote !== undefined &&
        remote.environmentId === target.environmentId &&
        remote.threadId === target.threadId &&
        (remote.runId === undefined ||
          input.runId === undefined ||
          remote.runId === input.runId ||
          remote.runId === result.runId)
      );
    });
  });

  const afterWait: ThreadWaitWakes["Service"]["afterWait"] = Effect.fn("ThreadWaitWakes.afterWait")(
    function* (scope, input, environmentId, result) {
      if (scope.thread === undefined || scope.client !== undefined) return result;
      const { threadId: callerThreadId, providerInstanceId } = scope.thread;
      const target = { callerThreadId, environmentId, threadId: input.threadId };
      if (!result.timedOut) {
        yield* callerLocks.withLock(callerThreadId, dropFinished(target, input, result));
        return result;
      }
      const runId = input.runId ?? result.runId;
      // Its own end would wake it only to look at itself.
      const ownThread = environmentId === null && input.threadId === callerThreadId;
      if (result.next !== undefined || runId === null || ownThread) return result;
      if ((yield* ownTask(target, input, result)) !== undefined) {
        // A linked environment does not know the task; here the service already added `next`, or
        // left it out because the child needs an answer.
        return environmentId === null || result.status === "waiting"
          ? result
          : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
      }
      const caller = yield* threads.getThreadShell(callerThreadId);
      // A turn stopped during its wait has nobody left to wake.
      if (caller?.activeRunId == null) return result;
      // Whoever started this work takes the end of its turn as the answer, so it keeps waiting.
      if (
        isDelegatedAppThread(caller) ||
        caller.workflowRun != null ||
        (yield* store.isReportingBotRun(callerThreadId))
      ) {
        return result;
      }
      const conditions = {
        untilDelegatedWorkSettled: input.untilDelegatedWorkSettled === true,
        untilOutput: input.untilOutput === true,
      };
      return yield* callerLocks.withLock(
        callerThreadId,
        Effect.gen(function* () {
          const { count, onTarget } = yield* openWakes(target);
          for (const wake of onTarget) {
            if (conditionKey(wake) !== conditionKey(conditions)) continue;
            if (!(yield* sameRun(wake, runId))) continue;
            // One from before the caller was stopped is about to be dropped, not reused.
            if (yield* callerLeft(wake)) continue;
            yield* follow(wake);
            return { ...result, next: ORCHESTRATOR_MCP_THREAD_WAIT_NEXT };
          }
          if (count >= MAX_OPEN_WAKES_PER_THREAD) return result;
          const uuid = yield* random.uuidV4();
          const wake: ThreadWaitWake = {
            ...target,
            ...conditions,
            id: `${runKey(target, runId)}${conditionKey(conditions)}:${uuid}`,
            callerProviderInstanceId: providerInstanceId,
            runId,
            createdAtMs: DateTime.toEpochMillis(yield* DateTime.now),
          };
          yield* store.add(wake);
          yield* follow(wake);
          return { ...result, next: ORCHESTRATOR_MCP_THREAD_WAIT_NEXT };
        }),
      );
    },
    (effect, _scope, input, _environmentId, result) =>
      effect.pipe(
        // Without a recorded wake the result stands as it is: no `next`, so the agent waits again.
        Effect.catch((cause) =>
          Effect.logWarning("Recording a wake for a thread wait failed", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(result)),
        ),
      ),
  );

  const start: ThreadWaitWakes["Service"]["start"] = () =>
    forkParked(
      store.list.pipe(
        Effect.flatMap((open) => Effect.forEach(open, follow, { discard: true })),
        Effect.ignoreCause({ log: true }),
      ),
    );

  return ThreadWaitWakes.of({ afterWait, start });
});

export const layer = Layer.effect(ThreadWaitWakes, make);
