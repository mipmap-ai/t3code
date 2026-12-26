import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

it("derives stable origin-scoped caller identities across same-thread session replacements while isolating callers, environments, and threads", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const thread1 = ThreadId.make("thread-1");
  const thread2 = ThreadId.make("thread-2");

  const session1 = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envA,
    requestNamespace: "provider-session-1",
    thread: {
      threadId: thread1,
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
  });
  const session2 = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envA,
    requestNamespace: "provider-session-2",
    thread: {
      threadId: thread1,
      providerSessionId: "provider-session-2",
      providerInstanceId: ProviderInstanceId.make("claude"),
    },
    client: undefined,
  });
  expect(session2).toBe(session1);

  // Different thread and different environment stay isolated.
  const otherThread = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envA,
    requestNamespace: "provider-session-3",
    thread: {
      threadId: thread2,
      providerSessionId: "provider-session-3",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
  });
  const otherEnv = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envB,
    requestNamespace: "provider-session-1",
    thread: {
      threadId: thread1,
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
  });
  expect(otherThread).not.toBe(session1);
  expect(otherEnv).not.toBe(session1);

  // Linked peer scopes isolate remote threads and link credentials; unlinked clients ignore senderThread.
  const linkedThread1 = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envB,
    requestNamespace: "client:link-1",
    thread: undefined,
    client: {
      sessionId: "link-1",
      label: "Laptop",
      access: "full-access",
      linked: true,
      senderThread: { environmentId: envA, threadId: thread1, title: "Thread 1" },
    },
  });
  const linkedThread1Again = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envB,
    requestNamespace: "client:link-1-rotated",
    thread: undefined,
    client: {
      sessionId: "link-1",
      label: "Laptop",
      access: "full-access",
      linked: true,
      senderThread: { environmentId: envA, threadId: thread1, title: "Renamed Thread 1" },
    },
  });
  const linkedThread2 = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envB,
    requestNamespace: "client:link-1",
    thread: undefined,
    client: {
      sessionId: "link-1",
      label: "Laptop",
      access: "full-access",
      linked: true,
      senderThread: { environmentId: envA, threadId: thread2, title: "Thread 2" },
    },
  });
  const spoofedLink = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envB,
    requestNamespace: "client:link-2",
    thread: undefined,
    client: {
      sessionId: "link-2",
      label: "Other Peer",
      access: "full-access",
      linked: true,
      senderThread: { environmentId: envA, threadId: thread1, title: "Thread 1" },
    },
  });
  expect(linkedThread1Again).toBe(linkedThread1);
  expect(linkedThread2).not.toBe(linkedThread1);
  expect(spoofedLink).not.toBe(linkedThread1);
  expect(linkedThread1).not.toBe(session1);

  // Outside OAuth clients and bare scopes fall back per session and cannot collide with thread tags.
  const clientA = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envA,
    requestNamespace: "client:sess-a",
    thread: undefined,
    client: {
      sessionId: "sess-a",
      label: "CLI",
      access: "full-access",
      senderThread: { environmentId: envA, threadId: thread1, title: "Ignored" },
    },
  });
  const clientB = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envA,
    requestNamespace: "client:sess-b",
    thread: undefined,
    client: {
      sessionId: "sess-b",
      label: "CLI",
      access: "full-access",
      senderThread: { environmentId: envA, threadId: thread1, title: "Ignored" },
    },
  });
  const forgedFallback = McpInvocationContext.stableRequestCallerIdentity({
    environmentId: envA,
    requestNamespace: session1,
    thread: undefined,
    client: undefined,
  });
  expect(clientA).not.toBe(clientB);
  expect(clientA).not.toBe(session1);
  expect(forgedFallback).not.toBe(session1);
  expect(
    McpInvocationContext.stableRequestCallerIdentity({
      environmentId: EnvironmentId.make("a:b"),
      requestNamespace: "ns",
      thread: {
        threadId: ThreadId.make("c"),
        providerSessionId: "ns",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
    }),
  ).not.toBe(
    McpInvocationContext.stableRequestCallerIdentity({
      environmentId: EnvironmentId.make("a"),
      requestNamespace: "ns",
      thread: {
        threadId: ThreadId.make("b:c"),
        providerSessionId: "ns",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
    }),
  );
});
