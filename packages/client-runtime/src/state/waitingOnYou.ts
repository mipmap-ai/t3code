// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Undo holds and snooze ends run in web and native clients, outside an Effect runtime.
import type {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PicksBatchSummary } from "@t3tools/contracts/picks";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { deadlineStore } from "../clock.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { thrownErrorMessage } from "../errors/index.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { threadKey } from "./entities.ts";
import { type PendingSubagentRequest, presentThreadShell } from "./models.ts";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
  resolvePendingUserInputAnswer,
} from "./pendingUserInput.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./runtime.ts";
import { sameData } from "./sameData.ts";
import { nextSnoozeWakeAfter } from "./threadListLayout.ts";
import {
  type PendingThreadRequests,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  userInputDraftKey,
} from "./threadRequests.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { childAsksUser } from "./threadShell.ts";

/** How an entry is answered: in the list, or by opening its thread. */
export type WaitingKind = "question" | "approval" | "open";

export interface WaitingThread {
  readonly type: "thread";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  /** Epoch milliseconds. */
  readonly askedAt: number;
  readonly kind: WaitingKind;
  readonly requestId: RuntimeRequestId | null;
  /** The thread also waits on something only its own page can show, such as a sign-in. */
  readonly alsoOpen: boolean;
  /** A subagent or side chat, which opens beside its parent. */
  readonly isChild: boolean;
}

export interface WaitingPicks {
  readonly type: "picks";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly batchId: PicksBatchSummary["batchId"];
  readonly title: string;
  readonly prompt: string;
  readonly askedAt: number;
}

export type WaitingEntry = WaitingThread | WaitingPicks;

const NONE: ReadonlyArray<WaitingEntry> = [];

const sameEntries = (
  left: ReadonlyArray<WaitingEntry>,
  right: ReadonlyArray<WaitingEntry>,
): boolean => sameData(left, right);

function waitingSince(thread: OrchestrationV2ThreadShell): number {
  if (thread.pendingRuntimeRequest != null) {
    return DateTime.toEpochMillis(thread.pendingRuntimeRequest.createdAt);
  }
  const waits = (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.needsUserAction === true && task.needsUserActionAt !== undefined
      ? [Date.parse(task.needsUserActionAt)]
      : [],
  );
  return waits.length > 0 ? Math.min(...waits) : DateTime.toEpochMillis(thread.updatedAt);
}

function waitingThread(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): WaitingThread {
  const request = thread.pendingRuntimeRequest;
  const waits = backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);
  const kind: WaitingKind =
    request == null || request.kind === "auth_refresh" || request.userOnly === true
      ? "open"
      : request.kind === "user_input"
        ? "question"
        : "approval";
  return {
    type: "thread",
    key: threadKey({ environmentId, threadId: thread.id }),
    environmentId,
    threadId: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    askedAt: waitingSince(thread),
    kind,
    requestId: kind === "open" ? null : (request?.id ?? null),
    alsoOpen: waits,
    isChild: !isListedThreadLineage(thread.lineage),
  };
}

export function createWaitingOnYouAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly environmentThreadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly environmentThreadIndexAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>;
  readonly pendingSubagentRequestsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, PendingSubagentRequest>>;
  readonly delegatedUnderParentAtom: Atom.Atom<ReadonlySet<string>>;
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  /** Open pick batches of one connected environment; empty while its server has none. */
  readonly picksAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<PicksBatchSummary>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  const allAtom = Atom.make((get): ReadonlyArray<WaitingEntry> => {
    const nowMs = Date.now();
    const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const environmentIds = Array.from(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const connected = new Set(
      environmentIds.filter((id) => get(input.connectionPhaseAtom(id)) === "connected"),
    );
    const delegated = get(input.delegatedUnderParentAtom);
    const hidden = get(input.hiddenThreadKeysAtom);
    const snoozed: Array<{ readonly snoozedUntil?: string | null }> = [];
    const parentOf = (
      ref: ScopedThreadRef,
      thread: OrchestrationV2ThreadShell,
    ): ScopedThreadRef | null => {
      if (!isListedThreadLineage(thread.lineage)) {
        return thread.lineage.parentThreadId === null
          ? null
          : { environmentId: ref.environmentId, threadId: thread.lineage.parentThreadId };
      }
      return delegated.has(threadKey(ref)) ? (thread.delegatedFrom ?? null) : null;
    };
    const find = (ref: ScopedThreadRef) =>
      get(input.environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId);
    const isAway = (ref: ScopedThreadRef, thread: OrchestrationV2ThreadShell) => {
      if (thread.archivedAt !== null || thread.deletedAt != null) return true;
      if (thread.lineage.hidden === true || hidden.has(threadKey(ref))) return true;
      if (thread.snoozedUntil == null) return false;
      const shell = presentThreadShell(
        ref.environmentId,
        thread,
        get(input.pendingSubagentRequestsAtom(ref.environmentId)).get(ref.threadId) ?? null,
      );
      if (!effectiveSnoozed(shell, { now })) return false;
      snoozed.push(shell);
      return true;
    };

    const entries = new Map<string, WaitingEntry>();
    // Tasks on machines that are not connected, kept until every reachable thread is listed.
    const unreachable: Array<{ readonly ref: ScopedThreadRef; readonly askedAt: number }> = [];
    for (const environmentId of environmentIds) {
      for (const thread of get(input.environmentThreadsAtom(environmentId))) {
        const request = thread.pendingRuntimeRequest;
        if (
          (request == null || request.kind === "auth_refresh") &&
          !backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])
        ) {
          continue;
        }
        // A moved thread answers from the machine it moved to.
        if (thread.handoff?.state === "departed") continue;
        const ref = { environmentId, threadId: thread.id };
        if (isAway(ref, thread)) continue;
        const isChild = !isListedThreadLineage(thread.lineage) || delegated.has(threadKey(ref));
        const ancestors: Array<OrchestrationV2ThreadShell> = [];
        const visited = new Set([threadKey(ref)]);
        let away = false;
        let reachable: ScopedThreadRef | null = null;
        let parentRef = parentOf(ref, thread);
        while (parentRef !== null && !visited.has(threadKey(parentRef))) {
          visited.add(threadKey(parentRef));
          const parent = find(parentRef);
          if (parent === undefined) break;
          ancestors.push(parent);
          if (isAway(parentRef, parent)) away = true;
          if (reachable === null && connected.has(parentRef.environmentId)) reachable = parentRef;
          parentRef = parentOf(parentRef, parent);
        }
        if (away || (isChild && !childAsksUser(thread, ancestors))) continue;
        if (connected.has(environmentId)) {
          const entry = waitingThread(environmentId, thread);
          entries.set(entry.key, entry);
        } else if (reachable !== null) {
          unreachable.push({ ref: reachable, askedAt: waitingSince(thread) });
        }
      }
    }
    for (const { ref, askedAt } of unreachable) {
      const thread = find(ref);
      const listed = entries.get(threadKey(ref));
      if (thread === undefined || (listed !== undefined && listed.askedAt <= askedAt)) continue;
      entries.set(
        threadKey(ref),
        listed === undefined
          ? { ...waitingThread(ref.environmentId, thread), kind: "open", requestId: null, askedAt }
          : { ...listed, askedAt },
      );
    }
    for (const environmentId of connected) {
      for (const batch of get(input.picksAtom(environmentId))) {
        const ref = { environmentId, threadId: batch.threadId };
        const thread = find(ref);
        if (thread !== undefined && isAway(ref, thread)) continue;
        const key = `picks:${JSON.stringify([environmentId, batch.threadId, batch.batchId])}`;
        entries.set(key, {
          type: "picks",
          key,
          environmentId,
          threadId: batch.threadId,
          batchId: batch.batchId,
          title: batch.threadTitle,
          prompt: batch.title || batch.firstPrompt,
          askedAt: DateTime.toEpochMillis(batch.createdAt),
        });
      }
    }

    const wakeAt = nextSnoozeWakeAfter(snoozed, nowMs);
    if (wakeAt !== null) {
      get.addFinalizer(deadlineStore(wakeAt).subscribe(() => get.refreshSelf()));
    }
    return entries.size === 0
      ? NONE
      : [...entries.values()].sort(
          (left, right) => left.askedAt - right.askedAt || (left.key < right.key ? -1 : 1),
        );
  }).pipe(
    Atom.withEquality<ReadonlyArray<WaitingEntry>>(sameEntries),
    Atom.withLabel("waiting-on-you-all"),
  );

  const answers = createWaitingAnswers({
    isPending: (registry, { environmentId, threadId, requestId }) => {
      const pending = registry.get(input.pendingRequestsAtom({ environmentId, threadId }));
      return (
        pending === null ||
        pending.approvals.some((request) => request.requestId === requestId) ||
        pending.userInputs.some((request) => request.requestId === requestId)
      );
    },
  });

  /** Everything waiting, oldest first, without threads whose requests were all just answered. */
  const entriesAtom = Atom.make((get): ReadonlyArray<WaitingEntry> => {
    const entries = get(allAtom);
    const answered = new Map(
      get(answers.answersAtom).flatMap((answer) =>
        answer.status === "failed" ? [] : [[answer.key, answer] as const],
      ),
    );
    if (answered.size === 0) return entries;
    return entries.filter((entry) => {
      if (entry.type === "picks" || entry.requestId === null || entry.alsoOpen) return true;
      const keyOf = (requestId: RuntimeRequestId) =>
        userInputDraftKey(entry.environmentId, entry.threadId, requestId);
      const answer = answered.get(keyOf(entry.requestId));
      if (answer === undefined) return true;
      const pending = get(input.pendingRequestsAtom(entry));
      if (pending === null) return !answer.finishesThread;
      return [...pending.approvals, ...pending.userInputs].some(
        ({ requestId }) => !answered.has(keyOf(requestId)),
      );
    });
  }).pipe(
    Atom.withEquality<ReadonlyArray<WaitingEntry>>(sameEntries),
    Atom.withLabel("waiting-on-you"),
  );
  const countAtom = Atom.make((get) => get(entriesAtom).length).pipe(
    Atom.withLabel("waiting-on-you-count"),
  );
  return { entriesAtom, countAtom, ...answers };
}

export type WaitingOnYouAtoms = ReturnType<typeof createWaitingOnYouAtoms>;

export type WaitingCard =
  | { readonly type: "loading" }
  | { readonly type: "open" }
  | {
      readonly type: "question";
      readonly request: ThreadPendingUserInput;
      readonly finishesThread: boolean;
    }
  | {
      readonly type: "approval";
      readonly request: ThreadPendingApproval;
      readonly finishesThread: boolean;
    };

/** What a thread's entry shows now: its oldest request that can be answered from the list. */
export function waitingCard(
  entry: WaitingThread,
  pending: PendingThreadRequests | null,
  options: {
    readonly canAnswer: boolean;
    /** Request keys with an answer on its way. */
    readonly answeredKeys: ReadonlySet<string>;
    /** Files on an answer upload from the thread's own composer. */
    readonly hasAttachments: (request: ThreadPendingUserInput) => boolean;
  },
): WaitingCard {
  if (entry.requestId === null || !options.canAnswer) return { type: "open" };
  if (pending === null) return { type: "loading" };
  const unanswered = ({ requestId }: { readonly requestId: RuntimeRequestId }) =>
    !options.answeredKeys.has(userInputDraftKey(entry.environmentId, entry.threadId, requestId));
  const requests = [
    ...pending.userInputs
      .filter(unanswered)
      .map((request) => ({ type: "question" as const, request })),
    ...pending.approvals
      .filter(unanswered)
      .map((request) => ({ type: "approval" as const, request })),
  ].sort((left, right) =>
    left.request.createdAt < right.request.createdAt
      ? -1
      : left.request.createdAt > right.request.createdAt
        ? 1
        : 0,
  );
  const next = requests.find((item) =>
    item.type === "question"
      ? item.request.responseCapability !== "not_resumable" && !options.hasAttachments(item.request)
      : item.request.responseCapability === "live",
  );
  if (next === undefined) return { type: "open" };
  return { ...next, finishesThread: requests.length === 1 && !entry.alsoOpen };
}

const RECOMMENDED = /\s*[([]recommended[)\]]\s*$/i;

/** Only the agent's own "(Recommended)" on the first option marks a recommendation. */
export function waitingOption(
  label: string,
  index: number,
): { readonly label: string; readonly recommended: boolean } {
  return index === 0 && RECOMMENDED.test(label) && label.replace(RECOMMENDED, "") !== ""
    ? { label: label.replace(RECOMMENDED, ""), recommended: true }
    : { label, recommended: false };
}

export type WaitingQuestionStep =
  | { readonly type: "question"; readonly index: number }
  | { readonly type: "send"; readonly answers: Record<string, PendingUserInputAnswer> };

/** Where to go after the question at `index`: the next one, one still unanswered, or send. */
export function nextWaitingQuestionStep(
  questions: ReadonlyArray<PendingUserInputQuestion>,
  drafts: Record<string, PendingUserInputDraftAnswer>,
  index: number,
): WaitingQuestionStep {
  if (index + 1 < questions.length) return { type: "question", index: index + 1 };
  const answers = buildPendingUserInputAnswers(questions, drafts);
  if (answers !== null) return { type: "send", answers };
  const missing = questions.findIndex(
    (question) => !canLeaveWaitingQuestion(question, drafts[question.id]),
  );
  return { type: "question", index: Math.max(0, missing) };
}

export function canLeaveWaitingQuestion(
  question: PendingUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
): boolean {
  return (
    resolvePendingUserInputAnswer(question, draft) !== null ||
    (question.required === false && !draft?.attachmentsBlocked)
  );
}

/** Entries put off with "Later" go last, in the order they were put off. */
export function orderWaitingEntries(
  entries: ReadonlyArray<WaitingEntry>,
  laterKeys: ReadonlyArray<string>,
): ReadonlyArray<WaitingEntry> {
  if (laterKeys.length === 0) return entries;
  const rank = new Map(laterKeys.map((key, index) => [key, index + 1] as const));
  return [...entries].sort((left, right) => (rank.get(left.key) ?? 0) - (rank.get(right.key) ?? 0));
}

/**
 * Keeps the entry being read in front, so one that asked earlier but arrived later, from a machine
 * that just connected, does not take its place under the reader's thumb.
 */
export function keepWaitingEntryFirst(
  entries: ReadonlyArray<WaitingEntry>,
  key: string | null,
): ReadonlyArray<WaitingEntry> {
  const kept = entries.find((entry) => entry.key === key);
  return kept === undefined || kept === entries[0]
    ? entries
    : [kept, ...entries.filter((entry) => entry !== kept)];
}

const UNDO_HOLD_MS = 5_000;
const SENT_NOTICE_MS = 3_000;

export type WaitingSendResult =
  | { readonly type: "sent" }
  /** Answered or closed somewhere else first. */
  | { readonly type: "gone" }
  | { readonly type: "failed"; readonly message: string };

interface WaitingAnswerTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

export interface WaitingAnswer extends WaitingAnswerTarget {
  /** `userInputDraftKey` of the request. */
  readonly key: string;
  readonly title: string;
  /** Nothing else on the thread waits, so its entry leaves the list. */
  readonly finishesThread: boolean;
  /** `done` answers show no notice; they keep the entry away until the thread's shell catches up. */
  readonly status: "held" | "sending" | "sent" | "done" | "failed";
  readonly error: string | null;
}

const startTimer = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/**
 * Holds each answer for a few seconds so it can be undone, then sends it. One store per client:
 * an answer outlives the row it was given on.
 */
export function createWaitingAnswers(input: {
  readonly isPending: (registry: AtomRegistry.AtomRegistry, target: WaitingAnswerTarget) => boolean;
  readonly startTimer?: typeof startTimer;
}) {
  const schedule = input.startTimer ?? startTimer;
  const answersAtom = Atom.make<ReadonlyArray<WaitingAnswer>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("waiting-on-you-answers"),
  );
  const laterKeysAtom = Atom.make<ReadonlyArray<string>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("waiting-on-you-later"),
  );
  const held = new Map<
    string,
    { readonly cancel: () => void; readonly send: () => Promise<WaitingSendResult> }
  >();

  const update = (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    change: Pick<WaitingAnswer, "status"> & Partial<Pick<WaitingAnswer, "error">>,
  ) =>
    registry.set(
      answersAtom,
      registry
        .get(answersAtom)
        .map((answer) => (answer.key === key ? { ...answer, ...change } : answer)),
    );

  const fire = async (registry: AtomRegistry.AtomRegistry, answer: WaitingAnswerTarget) => {
    const key = userInputDraftKey(answer.environmentId, answer.threadId, answer.requestId);
    const entry = held.get(key);
    if (entry === undefined) return;
    held.delete(key);
    entry.cancel();
    if (!input.isPending(registry, answer)) {
      update(registry, key, { status: "done" });
      return;
    }
    update(registry, key, { status: "sending" });
    const result = await entry.send();
    if (result.type === "failed") {
      update(registry, key, { status: "failed", error: result.message });
      return;
    }
    update(registry, key, { status: result.type === "sent" ? "sent" : "done" });
    if (result.type === "sent") {
      schedule(() => update(registry, key, { status: "done" }), SENT_NOTICE_MS);
    }
  };

  return {
    answersAtom,
    laterKeysAtom,
    /** `immediate` sends without a hold, for a thread whose own composer could send meanwhile. */
    hold: (
      registry: AtomRegistry.AtomRegistry,
      answer: WaitingAnswerTarget & Pick<WaitingAnswer, "title" | "finishesThread">,
      send: () => Promise<WaitingSendResult>,
      options: { readonly immediate: boolean },
    ): void => {
      const key = userInputDraftKey(answer.environmentId, answer.threadId, answer.requestId);
      const earlier = registry.get(answersAtom);
      if (earlier.some((item) => item.key === key && item.status !== "failed")) return;
      held.set(key, {
        cancel: schedule(() => void fire(registry, answer), UNDO_HOLD_MS),
        send,
      });
      registry.set(answersAtom, [
        ...earlier.filter((item) => item.key !== key),
        { ...answer, key, status: "held", error: null },
      ]);
      if (options.immediate) void fire(registry, answer);
    },
    undo: (registry: AtomRegistry.AtomRegistry, key: string): void => {
      const entry = held.get(key);
      if (entry === undefined) return;
      held.delete(key);
      entry.cancel();
      registry.set(
        answersAtom,
        registry.get(answersAtom).filter((answer) => answer.key !== key),
      );
    },
    /** Sends held answers now: all of them, or one thread's when it opens. */
    flush: (registry: AtomRegistry.AtomRegistry, only?: ScopedThreadRef): void => {
      for (const answer of registry.get(answersAtom)) {
        if (answer.status !== "held") continue;
        if (
          only !== undefined &&
          (answer.environmentId !== only.environmentId || answer.threadId !== only.threadId)
        ) {
          continue;
        }
        void fire(registry, answer);
      }
    },
    later: (registry: AtomRegistry.AtomRegistry, key: string): void =>
      registry.set(laterKeysAtom, [
        ...registry.get(laterKeysAtom).filter((item) => item !== key),
        key,
      ]),
  };
}

// The host names the request's own state when it refuses a second answer.
const ANSWERED_ELSEWHERE =
  /Runtime request \S+ (?:was not found|is (?!pending\b)\w+)|Runtime request \S+ no longer exists/;

function answeredElsewhere(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") return ANSWERED_ELSEWHERE.test(current);
    if (typeof current !== "object") return false;
    if ("message" in current && ANSWERED_ELSEWHERE.test(String(current.message))) return true;
    current = "cause" in current ? current.cause : null;
  }
  return false;
}

export function waitingSendResult(
  result: AtomCommandResult<unknown, unknown>,
  resolve: M = mSource,
): WaitingSendResult {
  if (result._tag === "Success") return { type: "sent" };
  const error = squashAtomCommandFailure(result);
  if (answeredElsewhere(error)) return { type: "gone" };
  return {
    type: "failed",
    message:
      thrownErrorMessage(error, resolve) ??
      resolve(msg("Your answer could not be sent. Try again.")),
  };
}
