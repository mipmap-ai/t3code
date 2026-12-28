import type { ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Path from "effect/Path";

import {
  completionActivityEnabled,
  type CompletionPolicyInput,
} from "../provider/completionPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

// A restart can replace userMessageId. All the original messages and live steers
// still belong to the same run, while a continuation can have its own run.
function completionTaskSource(run: OrchestrationV2Run, runs: readonly OrchestrationV2Run[]) {
  const runIds = [run.id];
  let current = run;
  const previousId = () =>
    current.restartContinuationOfRunId ??
    current.usageLimitContinuationOfRunId ??
    current.manualContinuationOfRunId;
  for (let index = runs.length - 1; index >= 0; index--) {
    const prior = previousId();
    const wake = current.workStartedAt;
    if (prior === undefined && wake === undefined) break;
    const candidate = runs[index]!;
    if (candidate.ordinal >= current.ordinal) continue;
    if (
      prior !== undefined
        ? candidate.id !== prior
        : wake === undefined ||
          candidate.startedAt === null ||
          DateTime.Order(orchestrationV2RunWorkStartedAt(candidate), wake) !== 0
    )
      continue;
    runIds.push(candidate.id);
    current = candidate;
  }
  if (previousId() !== undefined || current.workStartedAt !== undefined) return undefined;
  return {
    runIds,
    rootId: current.id,
    ...(current === run ? {} : { completionStartedAt: orchestrationV2RunWorkStartedAt(current) }),
  };
}

export interface CompletionActivityTracker {
  readonly markMutation: () => void;
  readonly read: Effect.Effect<"mutation" | "unknown">;
}

// Some adapters classify an unfamiliar tool by its name alone. Wait for a
// completed edit with file details before treating it as an observed change.
export function observedEdit(item: OrchestrationV2TurnItem) {
  return (
    item.type === "file_change" &&
    item.status === "completed" &&
    item.toolNonExecutionKind === undefined &&
    (item.operation !== undefined ||
      !!item.changes?.length ||
      !!item.diffStr ||
      item.newStr !== undefined ||
      (item.additions ?? 0) > 0 ||
      (item.deletions ?? 0) > 0)
  );
}

// A dispatched tool is an attempt, never evidence of success. No provider
// certifies every external action, so a missing observation cannot mean read-only.
const makeActivityTracker = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  // Nested MCP calls may leave no individual transcript item. Keep only run
  // IDs for continuations. After eviction or restart they fall back to unknown.
  const recent = new Set<RunId>();
  return (threadId: ThreadId, runIds: readonly RunId[]): CompletionActivityTracker => {
    let observed = false;
    let loaded = false;
    const markMutation = () => {
      observed = true;
      const id = runIds[0];
      if (!id) return;
      recent.add(id);
      if (recent.size > 1024) recent.delete(recent.values().next().value!);
    };
    const read = Effect.gen(function* () {
      if (!observed && runIds.some((id) => recent.has(id))) markMutation();
      if (!observed && !loaded) {
        const edited = yield* store
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: runIds,
            turnItemTypes: ["file_change"],
          })
          .pipe(
            Effect.map(({ turnItems }) => turnItems.some(observedEdit)),
            Effect.orElseSucceed(() => false),
          );
        loaded = true;
        if (edited) markMutation();
      }
      return observed ? ("mutation" as const) : ("unknown" as const);
    });
    return { markMutation, read };
  };
});

type CapturedContext = Omit<CompletionPolicyInput, "text" | "task" | "activity">;
export type CompletionRevision = (context: CapturedContext) => string | null;

export const makeCompletionTask = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const activity = (yield* completionActivityEnabled) ? yield* makeActivityTracker : undefined;
  // Keep only trusted first-turn observations in this supervisor session. A new
  // checkout, eviction or restart must leave a continuation without a Git base.
  const baselines = new Map<RunId, CapturedContext & { threadId: ThreadId }>();
  // Pick up new steers at each decision, without storing any message content.
  const forSource = (threadId: ThreadId, source: ReturnType<typeof completionTaskSource>) => ({
    completionRevision: (context: CapturedContext) => {
      if (!source) return null;
      const first = baselines.get(source.rootId);
      if (first) {
        return first.threadId === threadId &&
          first.cwd === context.cwd &&
          first.startedAtMs === context.startedAtMs
          ? first.startRevision
          : null;
      }
      if (source.completionStartedAt !== undefined || !context.startRevision) return null;
      baselines.set(source.rootId, { ...context, threadId });
      if (baselines.size > 1024) baselines.delete(baselines.keys().next().value!);
      return context.startRevision;
    },
    ...(activity && source ? { completionActivity: activity(threadId, source.runIds) } : {}),
    ...(source?.completionStartedAt === undefined
      ? {}
      : { completionStartedAt: source.completionStartedAt }),
    loadCompletionTask: Effect.fn("CompletionContext.loadTask")(
      function* () {
        if (!source) return undefined;
        const { messages } = yield* store.getThreadRecords(threadId, ["messages"], {
          messageRunIds: source.runIds,
          messageRoles: ["user"],
        });
        const seen = new Set(messages.map((message) => message.runId));
        if (!source.runIds.every((id) => seen.has(id))) return undefined;
        // Agent steers, wakes and delegated results also have role "user".
        const requests = messages.filter((message) => message.createdBy === "user");
        return requests.length > 0
          ? requests.map((message) => message.text).join("\n\n")
          : messages.map((message) => `[${message.createdBy}] ${message.text}`).join("\n\n");
      },
      Effect.orElseSucceed(() => undefined),
    ),
  });
  return (run: OrchestrationV2Run, runs: readonly OrchestrationV2Run[]) =>
    forSource(run.threadId, completionTaskSource(run, runs));
});

const readStartRevision = Effect.fn("CompletionContext.readStartRevision")(
  function* (cwd: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const windows = (yield* HostProcess.Platform) === "win32";
    const env = yield* HostProcess.Environment;
    const executable = windows
      ? path.join(env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe")
      : "/usr/bin/git";
    const result = yield* spawner.string(
      ChildProcess.make(executable, ["-C", cwd, "rev-parse", "--verify", "--quiet", "HEAD"], {
        cwd: path.parse(executable).root,
        env: {
          ...(windows ? { SystemRoot: env.SystemRoot } : {}),
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        extendEnv: false,
        shell: false,
        stdin: "ignore",
        stderr: "ignore",
      }),
    );
    const revision = result.trim();
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision) ? revision : null;
  },
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => null),
);

export const captureCompletionContext = Effect.fn("CompletionContext.capture")(function* (input: {
  readonly runtimePolicy: { readonly cwd: string | null };
  readonly run: Pick<OrchestrationV2Run, "startedAt">;
  readonly attempt: { readonly attemptOrdinal: number };
  readonly completionStartedAt?: DateTime.Utc;
  readonly completionRevision?: CompletionRevision;
}) {
  const path = yield* Path.Path;
  const cwd = input.runtimePolicy.cwd;
  if (!cwd || !path.isAbsolute(cwd) || input.run.startedAt === null) return undefined;
  // A retry may already have committed changes. Never substitute the new HEAD.
  const startRevision =
    input.attempt.attemptOrdinal === 1 && input.completionStartedAt === undefined
      ? yield* readStartRevision(cwd)
      : null;
  const context = {
    cwd,
    startedAtMs: DateTime.toEpochMillis(input.completionStartedAt ?? input.run.startedAt),
    startRevision,
  } satisfies CapturedContext;
  return input.completionRevision
    ? { ...context, startRevision: input.completionRevision(context) }
    : context;
});
