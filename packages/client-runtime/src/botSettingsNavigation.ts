import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";

export interface BotSettingsNavigationTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

export type BotSettingsRequestListener = (target: BotSettingsNavigationTarget) => void;

export interface BotSettingsRequestStreamItem {
  readonly kind: "bot-settings-request";
  readonly messageId: MessageId;
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

interface TrackedBotSettingsMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly recordedAtMs: number;
}

const ELIGIBLE_MESSAGE_TTL_MS = 10 * 60_000;
const MAX_ELIGIBLE_MESSAGES = 256;

const eligibleMessages = new Map<string, TrackedBotSettingsMessage>();
const listenersByThread = new Map<string, Set<BotSettingsRequestListener>>();

function threadScopeKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return JSON.stringify([environmentId, threadId]);
}

function messageScopeKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
): string {
  return JSON.stringify([environmentId, threadId, messageId]);
}

function pruneExpiredMessages(nowMs: number): void {
  for (const [key, entry] of eligibleMessages) {
    if (nowMs - entry.recordedAtMs > ELIGIBLE_MESSAGE_TTL_MS) {
      eligibleMessages.delete(key);
    }
  }
}

export function readBotSettingsRequestStreamItem(
  item: OrchestrationV2ThreadStreamItem | BotSettingsRequestStreamItem,
): BotSettingsRequestStreamItem | null {
  if (item.kind !== "bot-settings-request") return null;
  if (
    item.messageId.length === 0 ||
    item.environmentId.length === 0 ||
    item.botId.trim().length === 0
  ) {
    return null;
  }
  return item;
}

export function recordBotSettingsNavigationMessage(
  sourceEnvironmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  messageId: MessageId,
  nowMs: number,
): void {
  if (messageId.length === 0) return;
  pruneExpiredMessages(nowMs);
  const key = messageScopeKey(sourceEnvironmentId, sourceThreadId, messageId);
  eligibleMessages.delete(key);
  while (eligibleMessages.size >= MAX_ELIGIBLE_MESSAGES) {
    const oldest = eligibleMessages.keys().next().value;
    if (oldest === undefined) break;
    eligibleMessages.delete(oldest);
  }
  eligibleMessages.set(key, {
    environmentId: sourceEnvironmentId,
    threadId: sourceThreadId,
    recordedAtMs: nowMs,
  });
}

export function forgetBotSettingsNavigationMessage(
  sourceEnvironmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  messageId: MessageId,
): void {
  eligibleMessages.delete(messageScopeKey(sourceEnvironmentId, sourceThreadId, messageId));
}

export function clearBotSettingsNavigationForThread(
  sourceEnvironmentId: EnvironmentId,
  sourceThreadId: ThreadId,
): void {
  for (const [key, entry] of eligibleMessages) {
    if (entry.environmentId === sourceEnvironmentId && entry.threadId === sourceThreadId) {
      eligibleMessages.delete(key);
    }
  }
}

export function clearBotSettingsNavigationForEnvironment(sourceEnvironmentId: EnvironmentId): void {
  for (const [key, entry] of eligibleMessages) {
    if (entry.environmentId === sourceEnvironmentId) {
      eligibleMessages.delete(key);
    }
  }
}

export function receiveBotSettingsRequest(
  sourceEnvironmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  request: BotSettingsRequestStreamItem,
  nowMs: number,
  onListenerError?: (error: unknown) => void,
): boolean {
  pruneExpiredMessages(nowMs);
  if (
    request.messageId.length === 0 ||
    request.environmentId.length === 0 ||
    request.botId.trim().length === 0
  ) {
    return false;
  }
  const key = messageScopeKey(sourceEnvironmentId, sourceThreadId, request.messageId);
  // Consume even without an active listener so moving away or blurring never replays later.
  if (!eligibleMessages.delete(key)) return false;
  const listeners = listenersByThread.get(threadScopeKey(sourceEnvironmentId, sourceThreadId));
  if (listeners === undefined || listeners.size === 0) return false;
  const target: BotSettingsNavigationTarget = {
    environmentId: request.environmentId,
    botId: request.botId,
  };
  for (const listener of Array.from(listeners)) {
    try {
      listener(target);
    } catch (error) {
      // Protect other subscribers and the thread stream without an unhandled microtask throw.
      onListenerError?.(error);
    }
  }
  return true;
}

export function subscribeBotSettingsRequests(
  sourceEnvironmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  listener: BotSettingsRequestListener,
): () => void {
  const key = threadScopeKey(sourceEnvironmentId, sourceThreadId);
  let listeners = listenersByThread.get(key);
  if (listeners === undefined) {
    listeners = new Set();
    listenersByThread.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByThread.get(key);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByThread.delete(key);
    }
  };
}
