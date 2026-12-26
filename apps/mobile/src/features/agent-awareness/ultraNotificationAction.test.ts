import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadPendingUserInput,
  ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { describe, expect, it } from "vite-plus/test";
import { resolveUltraNotificationReply } from "./ultraNotificationReply";

const action = {
  target: {
    environmentId: EnvironmentId.make("mini"),
    threadId: ThreadId.make("task"),
    requestId: RuntimeRequestId.make("ask"),
    kind: "question",
  },
  notificationId: "notification",
  eventId: "a".repeat(64),
  reply: "Keep silent",
} as const;
const question = {
  id: "sound",
  header: "Sound",
  question: "How should we notify you?",
  options: [],
  multiSelect: false,
  allowCustomAnswer: true,
};
const request: ThreadPendingUserInput = {
  requestId: action.target.requestId,
  createdAt: "2026-12-13T00:00:00Z",
  responseCapability: "live",
  questions: [question],
  dismissible: false,
};
const approval: ThreadPendingApproval = {
  requestId: action.target.requestId,
  createdAt: request.createdAt,
  requestKind: "command",
  responseCapability: "live",
};

describe("paired mobile notification replies", () => {
  it("binds each reply to one exact request with a deterministic command ID", () => {
    const pending = {
      approvals: [],
      userInputs: [{ ...request, requestId: RuntimeRequestId.make("other") }, request],
    };
    const expected = {
      questionId: "sound",
      command: {
        environmentId: "mini",
        input: {
          threadId: "task",
          requestId: "ask",
          answers: { sound: "Keep silent" },
          commandId: "ultra-reply-" + action.eventId,
        },
      },
    };
    expect(resolveUltraNotificationReply(action, pending)).toEqual(expected);
    expect(resolveUltraNotificationReply({ ...action, reply: "Replay" }, pending)).toEqual({
      ...expected,
      command: {
        ...expected.command,
        input: { ...expected.command.input, answers: { sound: "Replay" } },
      },
    });
  });
  it("ignores expired or replaced requests, including same-id approvals", () => {
    for (const item of [
      { ...request, requestId: RuntimeRequestId.make("other") },
      { ...request, responseCapability: "not_resumable" as const },
    ]) {
      expect(
        resolveUltraNotificationReply(action, { approvals: [approval], userInputs: [item] }),
      ).toBe("stale");
    }
  });
  it("refuses multi-select, choices-only, empty and multi-question forms", () => {
    for (const questions of [
      [{ ...question, multiSelect: true }],
      [{ ...question, allowCustomAnswer: false }],
      [],
      [question, question],
    ]) {
      expect(
        resolveUltraNotificationReply(action, {
          approvals: [],
          userInputs: [{ ...request, questions }],
        }),
      ).toBe("blocked");
    }
  });
  it("only reviews approvals even with injected reply text, and reviews ordinary question taps", () => {
    const review = { ...action, target: { ...action.target, kind: "approval" as const } };
    const pending = { approvals: [approval], userInputs: [request] };
    expect(resolveUltraNotificationReply(review, pending)).toBe("review");
    expect(
      resolveUltraNotificationReply(review, {
        ...pending,
        approvals: [{ ...approval, responseCapability: "not_resumable" }],
      }),
    ).toBe("stale");
    const { target, notificationId, eventId } = action;
    expect(resolveUltraNotificationReply({ target, notificationId, eventId }, pending)).toBe(
      "review",
    );
  });
});
