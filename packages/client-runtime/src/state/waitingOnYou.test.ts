import {
  CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PicksBatchSummary } from "@t3tools/contracts/picks";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import type { PendingThreadRequests, ThreadPendingUserInput } from "./threadRequests.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";
import {
  createWaitingAnswers,
  createWaitingOnYouAtoms,
  keepWaitingEntryFirst,
  nextWaitingQuestionStep,
  orderWaitingEntries,
  waitingCard,
  waitingOption,
  type WaitingSendResult,
  waitingSendResult,
  type WaitingThread,
} from "./waitingOnYou.ts";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");

const minutes = (count: number) => DateTime.add(v2Now, { minutes: count });

function thread(id: string, patch: Partial<OrchestrationV2ThreadShell> = {}) {
  const threadId = ThreadId.make(id);
  return {
    ...v2ThreadShell,
    id: threadId,
    title: id,
    lineage: { ...v2ThreadShell.lineage, rootThreadId: threadId },
    ...patch,
  };
}

const asks = (
  id: string,
  createdAt = v2Now,
  kind: "user_input" | "command" = "user_input",
): Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest"> => ({
  pendingRuntimeRequest: { id: RuntimeRequestId.make(id), kind, createdAt },
});

const under = (parent: string): Pick<OrchestrationV2ThreadShell, "lineage" | "status"> => ({
  status: "running",
  lineage: {
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
  },
});

function harness(threads: Partial<Record<"here" | "there", OrchestrationV2ThreadShell[]>>) {
  const snapshotAtom = Atom.family((id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>({
      ...v2ShellSnapshot,
      threads: threads[id as "here" | "there"] ?? [],
    }),
  );
  const connectionPhaseAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const picksAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<ReadonlyArray<PicksBatchSummary>>([]),
  );
  const pendingRequestsAtom = Atom.make<PendingThreadRequests | null>(null);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      [here, there].map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom,
    snapshotAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const waiting = createWaitingOnYouAtoms({
    catalogValueAtom,
    connectionPhaseAtom,
    ...shells,
    picksAtom,
    pendingRequestsAtom: () => pendingRequestsAtom,
  });
  const registry = AtomRegistry.make();
  registry.mount(waiting.entriesAtom);
  return {
    registry,
    waiting,
    connectionPhaseAtom,
    picksAtom,
    pendingRequestsAtom,
    snapshotAtom,
    list: () =>
      registry
        .get(waiting.entriesAtom)
        .map((entry) => `${entry.title}:${entry.type === "picks" ? "picks" : entry.kind}`),
  };
}

const idle = { status: "completed", latestRunRequestedAt: minutes(5) } as const;

describe("waiting list", () => {
  it("lists every machine's requests oldest first and leaves out what is put away", () => {
    const { registry, waiting, picksAtom, list } = harness({
      here: [
        thread("late", asks("r1", minutes(9))),
        thread("quiet"),
        thread("archived", { ...asks("r2"), archivedAt: v2Now }),
        thread("snoozed", {
          ...asks("r3"),
          snoozedAt: minutes(1),
          snoozedUntil: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
        }),
        thread("secret", {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("r4"),
            kind: "user_input",
            createdAt: minutes(4),
            userOnly: true,
          },
        }),
      ],
      there: [thread("early", asks("r5", minutes(1), "command"))],
    });
    registry.set(picksAtom(here), [
      {
        threadId: ThreadId.make("quiet"),
        batchId: TurnItemId.make("batch"),
        title: "Icons",
        threadTitle: "quiet",
        firstPrompt: "Which icon?",
        questionCount: 1,
        answeredCount: 0,
        createdAt: minutes(6),
      },
      {
        threadId: ThreadId.make("archived"),
        batchId: TurnItemId.make("old"),
        title: "Old icons",
        threadTitle: "archived",
        firstPrompt: "Which icon?",
        questionCount: 1,
        answeredCount: 0,
        createdAt: minutes(2),
      },
    ]);
    expect(list()).toEqual(["early:approval", "secret:open", "quiet:picks", "late:question"]);
    expect(registry.get(waiting.countAtom)).toBe(4);
  });

  it("lists a subagent's request once, on the subagent, and only when the user must answer", () => {
    const list = (
      parent: Partial<OrchestrationV2ThreadShell>,
      request: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest">,
    ) =>
      harness({
        here: [thread("parent", parent), thread("child", { ...under("parent"), ...request })],
      }).list();
    expect(list(idle, asks("question"))).toEqual(["child:question"]);
    // The coordinator is running, or is about to be woken for the question.
    expect(list({ status: "running" }, asks("question"))).toEqual([]);
    expect(list({ ...idle, latestRunRequestedAt: minutes(-5) }, asks("question"))).toEqual([]);
    expect(list({ status: "running" }, asks("approval", v2Now, "command"))).toEqual([
      "child:approval",
    ]);
  });

  it("leaves a nested question to a coordinator further up that still runs", () => {
    const nested = (root: Partial<OrchestrationV2ThreadShell>) =>
      harness({
        here: [
          thread("root", root),
          thread("middle", { ...under("root"), ...idle }),
          thread("leaf", { ...under("middle"), ...asks("question") }),
        ],
      }).list();
    expect(nested({ status: "running" })).toEqual([]);
    expect(nested(idle)).toEqual(["leaf:question"]);
  });

  it("points at the parent while a delegated task's machine is not connected", () => {
    const { registry, connectionPhaseAtom, list } = harness({
      here: [thread("parent", idle)],
      there: [
        thread("task", {
          ...asks("question"),
          status: "running",
          delegatedFrom: { environmentId: here, threadId: ThreadId.make("parent") },
        } as Partial<OrchestrationV2ThreadShell>),
        thread("other", asks("other")),
      ],
    });
    expect(list()).toEqual(["other:question", "task:question"]);
    registry.set(connectionPhaseAtom(there), "offline");
    expect(list()).toEqual(["parent:open"]);
  });

  it("drops an answered thread at once and shows it again when the host asks something new", () => {
    const { registry, waiting, snapshotAtom, list } = harness({
      here: [thread("one", asks("first")), thread("two", asks("second", minutes(1)))],
    });
    const target = {
      environmentId: here,
      threadId: ThreadId.make("one"),
      requestId: RuntimeRequestId.make("first"),
      title: "one",
      finishesThread: true,
    };
    waiting.hold(registry, target, () => Promise.resolve({ type: "sent" }), { immediate: false });
    expect(list()).toEqual(["two:question"]);
    waiting.undo(registry, registry.get(waiting.answersAtom)[0]!.key);
    expect(list()).toEqual(["one:question", "two:question"]);
    waiting.hold(registry, target, () => Promise.resolve({ type: "sent" }), { immediate: false });
    registry.set(snapshotAtom(here), {
      ...v2ShellSnapshot,
      threads: [thread("one", asks("next"))],
    });
    expect(list()).toEqual(["one:question"]);
    waiting.flush(registry);
  });
});

const target = {
  environmentId: here,
  threadId: ThreadId.make("one"),
  requestId: RuntimeRequestId.make("first"),
  title: "one",
  finishesThread: true,
};

function answerHarness(pending = true) {
  const timers: Array<{ readonly run: () => void; cancelled: boolean }> = [];
  const registry = AtomRegistry.make();
  const answers = createWaitingAnswers({
    isPending: () => pending,
    startTimer: (run) => {
      const timer = { run, cancelled: false };
      timers.push(timer);
      return () => void (timer.cancelled = true);
    },
  });
  let sent = 0;
  return {
    hold: (result: WaitingSendResult, immediate = false) => {
      const settled = Promise.resolve(result);
      answers.hold(
        registry,
        target,
        () => {
          sent += 1;
          return settled;
        },
        { immediate },
      );
    },
    elapse: async () => {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
      await Promise.resolve();
      await Promise.resolve();
    },
    undo: () => answers.undo(registry, registry.get(answers.answersAtom)[0]!.key),
    flush: (only?: ScopedThreadRef) => answers.flush(registry, only),
    status: () => registry.get(answers.answersAtom).map(({ status, error }) => error ?? status),
    sent: () => sent,
  };
}

describe("answer hold", () => {
  it("sends once after the hold and says sent only when the host took it", async () => {
    const answer = answerHarness();
    answer.hold({ type: "sent" });
    answer.hold({ type: "sent" });
    expect([answer.sent(), answer.status()]).toEqual([0, ["held"]]);
    await answer.elapse();
    expect([answer.sent(), answer.status()]).toEqual([1, ["sent"]]);
    await answer.elapse();
    expect(answer.status()).toEqual(["done"]);
  });

  it("sends nothing after undo", async () => {
    const answer = answerHarness();
    answer.hold({ type: "sent" });
    answer.undo();
    await answer.elapse();
    answer.flush();
    expect([answer.sent(), answer.status()]).toEqual([0, []]);
  });

  it("flushes a held answer once, and only for the thread that opened", async () => {
    const answer = answerHarness();
    answer.hold({ type: "sent" });
    answer.flush({ environmentId: here, threadId: ThreadId.make("other") });
    expect(answer.status()).toEqual(["held"]);
    answer.flush();
    expect([answer.sent(), answer.status()]).toEqual([1, ["sending"]]);
    await answer.elapse();
    expect(answer.sent()).toBe(1);
  });

  it("keeps a failure's reason and lets the same request be answered again", async () => {
    const answer = answerHarness();
    answer.hold({ type: "failed", message: "Host is down" });
    await answer.elapse();
    expect(answer.status()).toEqual(["Host is down"]);
    answer.hold({ type: "sent" }, true);
    expect(answer.status()).toEqual(["sending"]);
    await answer.elapse();
    expect([answer.sent(), answer.status()]).toEqual([2, ["sent"]]);
  });

  it("does not send an answer to a request that closed during the hold", async () => {
    const answer = answerHarness(false);
    answer.hold({ type: "sent" });
    await answer.elapse();
    expect([answer.sent(), answer.status()]).toEqual([0, ["done"]]);
  });

  it("tells a request answered elsewhere from a real failure", () => {
    const refused = (cause: string) =>
      waitingSendResult(
        AsyncResult.failure(
          Cause.fail(new Error("Failed to dispatch command", { cause: new Error(cause) })),
        ),
      ).type;
    expect(refused("Runtime request request-1 is resolved.")).toBe("gone");
    expect(refused("Runtime request request-1 was not found.")).toBe("gone");
    expect(refused("Provider session ended.")).toBe("failed");

    // As it arrives from the host.
    const codec = Schema.toCodecJson(OrchestrationV2DispatchCommandError);
    const cause = "Runtime request request-1 is resolved.";
    const wire = Schema.encodeSync(codec)(
      new OrchestrationV2DispatchCommandError({
        commandId: CommandId.make("command"),
        commandType: "runtime-request.respond",
        message: cause,
        detail: cause,
        cause: new Error("Failed to dispatch orchestration command.", { cause }),
      }),
    );
    expect(
      waitingSendResult(
        AsyncResult.failure(
          Cause.fail(Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(wire)))),
        ),
      ),
    ).toEqual({ type: "gone" });
  });
});

const question = (
  id: string,
  patch: Partial<ThreadPendingUserInput["questions"][number]> = {},
) => ({
  id,
  header: id,
  question: `${id}?`,
  options: [
    { label: "Yes", description: "" },
    { label: "No", description: "" },
  ],
  multiSelect: false,
  required: true,
  ...patch,
});

const request = (
  id: string,
  createdAt: string,
  patch: Partial<ThreadPendingUserInput> = {},
): ThreadPendingUserInput => ({
  requestId: RuntimeRequestId.make(id),
  createdAt,
  questions: [question("one")],
  responseCapability: "live",
  dismissible: false,
  ...patch,
});

describe("answering", () => {
  it("steps through a request's questions and sends once all required ones are answered", () => {
    const questions = [question("one"), question("two"), question("three", { required: false })];
    const yes = { selectedOptionValues: ["Yes"] };
    expect(nextWaitingQuestionStep(questions, { one: yes }, 0)).toEqual({
      type: "question",
      index: 1,
    });
    expect(nextWaitingQuestionStep(questions, { one: yes }, 2)).toEqual({
      type: "question",
      index: 1,
    });
    expect(nextWaitingQuestionStep(questions, { one: yes, two: yes }, 2)).toEqual({
      type: "send",
      answers: { one: "Yes", two: "Yes" },
    });
  });

  it("moves to a thread's next request, and to the thread for what only it can answer", () => {
    const entry: WaitingThread = {
      type: "thread",
      key: "one",
      environmentId: here,
      threadId: ThreadId.make("one"),
      projectId: v2ThreadShell.projectId,
      title: "one",
      askedAt: 0,
      kind: "question",
      requestId: RuntimeRequestId.make("b"),
      alsoOpen: false,
      isChild: false,
    };
    const pending = {
      approvals: [],
      userInputs: [
        request("b", "2026-06-20T00:02:00.000Z"),
        request("a", "2026-06-20T00:01:00.000Z", { responseCapability: "message" }),
      ],
    };
    const card = (answered: ReadonlyArray<string>, options = {}) =>
      waitingCard(entry, pending, {
        canAnswer: true,
        answeredKeys: new Set(answered),
        hasAttachments: () => false,
        ...options,
      });
    const key = (id: string) => JSON.stringify([here, "one", id]);
    expect(card([])).toMatchObject({ request: { requestId: "a" }, finishesThread: false });
    expect(card([key("a")])).toMatchObject({ request: { requestId: "b" }, finishesThread: true });
    expect(card([], { canAnswer: false }).type).toBe("open");
    expect(card([], { hasAttachments: () => true }).type).toBe("open");
    expect(
      waitingCard(
        entry,
        { approvals: [], userInputs: [request("b", "", { responseCapability: "not_resumable" })] },
        { canAnswer: true, answeredKeys: new Set(), hasAttachments: () => false },
      ).type,
    ).toBe("open");
  });

  it("clears a thread once each of its requests has an answer on its way", () => {
    const { registry, waiting, pendingRequestsAtom, list } = harness({
      here: [thread("one", asks("a"))],
    });
    const [a, b] = [request("a", ""), request("b", "")];
    registry.set(pendingRequestsAtom, { approvals: [], userInputs: [a, b] });
    const answer = (id: string, finishesThread: boolean) =>
      waiting.hold(
        registry,
        { ...target, requestId: RuntimeRequestId.make(id), finishesThread },
        () => new Promise(() => {}),
        { immediate: false },
      );
    answer("a", false);
    expect(list()).toEqual(["one:question"]);
    answer("b", true);
    expect(list()).toEqual([]);
    waiting.undo(registry, registry.get(waiting.answersAtom)[0]!.key);
    expect(list()).toEqual(["one:question"]);
    waiting.flush(registry);
  });

  it("sends a held answer only while the thread still lists its request", async () => {
    const send = (pending: ReadonlyArray<string> | null) => {
      const { registry, waiting, pendingRequestsAtom } = harness({
        here: [thread("one", asks("first"))],
      });
      registry.set(
        pendingRequestsAtom,
        pending && { approvals: [], userInputs: pending.map((id) => request(id, "")) },
      );
      let sent = 0;
      waiting.hold(
        registry,
        target,
        () => {
          sent += 1;
          return new Promise(() => {});
        },
        { immediate: false },
      );
      waiting.flush(registry);
      return [sent, registry.get(waiting.answersAtom)[0]!.status];
    };
    expect(send(["first"])).toEqual([1, "sending"]);
    expect(send(["other"])).toEqual([0, "done"]);
    // Not loaded: the host decides.
    expect(send(null)).toEqual([1, "sending"]);
  });

  it("keeps the entry being read in front of one that asked earlier but arrived later", () => {
    const { registry, waiting } = harness({
      here: [thread("reading", asks("a", minutes(5)))],
      there: [thread("earlier", asks("b"))],
    });
    const entries = registry.get(waiting.entriesAtom);
    const titles = (key: string | null) =>
      keepWaitingEntryFirst(entries, key).map(({ title }) => title);
    expect(titles(null)).toEqual(["earlier", "reading"]);
    expect(titles(entries[1]!.key)).toEqual(["reading", "earlier"]);
    expect(titles("gone")).toEqual(["earlier", "reading"]);
  });

  it("marks only the agent's own recommendation and puts Later entries last", () => {
    expect(waitingOption("Ship it (Recommended)", 0)).toEqual({
      label: "Ship it",
      recommended: true,
    });
    expect(waitingOption("Ship it", 0).recommended).toBe(false);
    expect(waitingOption("Wait (Recommended)", 1).recommended).toBe(false);
    const { registry, waiting } = harness({
      here: [thread("a", asks("a")), thread("b", asks("b", minutes(1)))],
    });
    const entries = registry.get(waiting.entriesAtom);
    waiting.later(registry, entries[0]!.key);
    expect(
      orderWaitingEntries(entries, registry.get(waiting.laterKeysAtom)).map(({ title }) => title),
    ).toEqual(["b", "a"]);
  });
});
