import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atomRegistry";

const SLOW_RPC_ACK_THRESHOLD_MS = 15_000;
/**
 * Updates wait for package installs; VCS refreshes may wait for background work and network calls.
 * Give these requests longer than the normal 15s warning threshold.
 */
const LONG_RUNNING_RPC_ACK_THRESHOLD_MS = 120_000;
const MAX_TRACKED_RPC_ACK_REQUESTS = 256;
let slowRpcAckThresholdMs = SLOW_RPC_ACK_THRESHOLD_MS;

export interface SlowRpcAckRequest {
  readonly requestId: string;
  readonly startedAt: string;
  readonly startedAtMs: number;
  readonly tag: string;
  readonly method: string;
  readonly thresholdMs: number;
}

interface PendingRpcAckRequest {
  readonly request: SlowRpcAckRequest;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

const pendingRpcAckRequests = new Map<string, PendingRpcAckRequest>();
// Background reports nobody waits on. A busy host delays them first, and warning
// about a request the user never made does not say what is wrong. A sign-in wait
// lasts as long as the user takes on the forge.
const untrackedRpcAckMethods = new Set<string>([
  WS_METHODS.serverGetUsageSummary,
  WS_METHODS.serverReportClientActivity,
  WS_METHODS.sourceControlSignInWait,
]);
/**
 * Reads also made in the background, such as diff totals in a thread header. Their slow
 * answers warn only while a view that shows them is open; otherwise they wait here quietly.
 */
const attentionRpcAckMethods = new Map<string, number>([[WS_METHODS.reviewGetDiffPreview, 0]]);
const quietSlowRpcAckRequests = new Map<string, SlowRpcAckRequest>();
const longRunningRpcAckMethods = new Set<string>([
  WS_METHODS.serverUpdateProvider,
  WS_METHODS.serverRefreshProviders,
  WS_METHODS.serverUpdateServer,
  WS_METHODS.vcsRefreshStatus,
]);

const slowRpcAckRequestsAtom = Atom.make<ReadonlyArray<SlowRpcAckRequest>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("slow-rpc-ack-requests"),
);

function setSlowRpcAckRequests(requests: ReadonlyArray<SlowRpcAckRequest>) {
  appAtomRegistry.set(slowRpcAckRequestsAtom, [...requests]);
}

function getSlowRpcAckRequestsValue(): ReadonlyArray<SlowRpcAckRequest> {
  return appAtomRegistry.get(slowRpcAckRequestsAtom);
}

function shouldTrackRpcAck(method: string): boolean {
  return (
    !method.includes("subscribe") &&
    !method.startsWith("pullRequests.") &&
    !untrackedRpcAckMethods.has(method)
  );
}

function rpcAckThresholdMs(method: string): number {
  return longRunningRpcAckMethods.has(method)
    ? Math.max(slowRpcAckThresholdMs, LONG_RUNNING_RPC_ACK_THRESHOLD_MS)
    : slowRpcAckThresholdMs;
}

export function trackRpcRequestSent(requestId: string, method: string, tag = method): void {
  if (!shouldTrackRpcAck(method)) {
    return;
  }

  clearTrackedRpcRequest(requestId);
  evictOldestPendingRpcRequestIfNeeded();

  const startedAtMs = Date.now();
  const thresholdMs = rpcAckThresholdMs(method);
  const request: SlowRpcAckRequest = {
    requestId,
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
    tag,
    method,
    thresholdMs,
  };
  const timeoutId = setTimeout(() => {
    pendingRpcAckRequests.delete(requestId);
    if (attentionRpcAckMethods.get(method) === 0) quietSlowRpcAckRequests.set(requestId, request);
    else appendSlowRpcAckRequest(request);
  }, thresholdMs);

  pendingRpcAckRequests.set(requestId, {
    request,
    timeoutId,
  });
}

export function acknowledgeRpcRequest(requestId: string): void {
  clearTrackedRpcRequest(requestId);
  quietSlowRpcAckRequests.delete(requestId);
  const slowRequests = getSlowRpcAckRequestsValue();
  if (!slowRequests.some((request) => request.requestId === requestId)) {
    return;
  }

  setSlowRpcAckRequests(slowRequests.filter((request) => request.requestId !== requestId));
}

function clearTrackedRpcRequest(requestId: string): void {
  const pending = pendingRpcAckRequests.get(requestId);
  if (!pending) {
    return;
  }

  clearTimeout(pending.timeoutId);
  pendingRpcAckRequests.delete(requestId);
}

function appendSlowRpcAckRequest(request: SlowRpcAckRequest): void {
  const requests = [...getSlowRpcAckRequestsValue(), request];
  if (requests.length <= MAX_TRACKED_RPC_ACK_REQUESTS) {
    setSlowRpcAckRequests(requests);
    return;
  }

  setSlowRpcAckRequests(requests.slice(-MAX_TRACKED_RPC_ACK_REQUESTS));
}

function evictOldestPendingRpcRequestIfNeeded(): void {
  while (pendingRpcAckRequests.size >= MAX_TRACKED_RPC_ACK_REQUESTS) {
    const oldestRequestId = pendingRpcAckRequests.keys().next().value;
    if (oldestRequestId === undefined) {
      return;
    }

    clearTrackedRpcRequest(oldestRequestId);
  }
}

/**
 * Marks a view that shows `method`'s answers as open, so its slow requests warn; returns the
 * release. Slow requests already waiting surface on open and go quiet again on the last release.
 */
export function watchRpcAckMethod(method: string): () => void {
  const watchers = attentionRpcAckMethods.get(method);
  if (watchers === undefined) return () => {};
  attentionRpcAckMethods.set(method, watchers + 1);
  if (watchers === 0) {
    const waiting = [...quietSlowRpcAckRequests.values()].filter(
      (request) => request.method === method,
    );
    for (const request of waiting) {
      quietSlowRpcAckRequests.delete(request.requestId);
      appendSlowRpcAckRequest(request);
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (attentionRpcAckMethods.get(method) ?? 1) - 1;
    attentionRpcAckMethods.set(method, remaining);
    if (remaining > 0) return;
    const slow = getSlowRpcAckRequestsValue();
    const hidden = slow.filter((request) => request.method === method);
    if (hidden.length === 0) return;
    for (const request of hidden) quietSlowRpcAckRequests.set(request.requestId, request);
    setSlowRpcAckRequests(slow.filter((request) => request.method !== method));
  };
}

export function subscribeSlowRpcAckRequests(
  listener: (requests: ReadonlyArray<SlowRpcAckRequest>) => void,
): () => void {
  return appAtomRegistry.subscribe(slowRpcAckRequestsAtom, listener);
}
