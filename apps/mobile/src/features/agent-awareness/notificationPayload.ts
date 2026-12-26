import { scopedThreadKey } from "../../lib/scopedEntities";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import {
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadRequestFocus } from "../../state/thread-request-focus";

export interface OutcomeRecheck {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly kind: "completed" | "failed";
}

export interface BotPushActionIntent {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly action: "investigate" | "retry" | "pause";
  readonly eventId: string;
}

export interface UltraNotificationAction {
  readonly target: ThreadRequestFocus;
  readonly eventId: string;
  readonly notificationId: string;
  readonly reply?: string;
}

function validId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 1024 &&
    id !== "." &&
    id !== ".." &&
    !/[\s\p{Cc}\p{Cs}]/u.test(id)
  );
}

function requestAction(
  response: unknown,
  data: Record<string, unknown> | null,
): UltraNotificationAction | null {
  if (
    data?.rich !== "1" ||
    (data.kind !== "question" && data.kind !== "approval") ||
    typeof response !== "object" ||
    response === null ||
    !validId(data.environmentId) ||
    !validId(data.threadId) ||
    !validId(data.requestId) ||
    typeof data.eventId !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.eventId) ||
    data.deepLink !== undefined
  )
    return null;
  const notificationId = identifierFromNotificationResponse(response);
  if (!notificationId) return null;
  const reply =
    data.kind === "question" &&
    data.replyable === "1" &&
    "actionIdentifier" in response &&
    response.actionIdentifier === "ultra.reply" &&
    "userText" in response &&
    typeof response.userText === "string"
      ? response.userText.trim()
      : undefined;
  return {
    target: {
      kind: data.kind,
      environmentId: EnvironmentId.make(data.environmentId),
      threadId: ThreadId.make(data.threadId),
      requestId: RuntimeRequestId.make(data.requestId),
    },
    eventId: data.eventId,
    notificationId,
    ...(reply ? { reply } : {}),
  };
}

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

export function threadDeepLinkOnScreen(pathname: string): string | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return `/threads/${match[1]}/${match[2]}`;
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (data?.rich !== "1" && typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  // Ultra: an early usage reset names no thread; it opens Usage.
  if (data?.rich === "1" && data.kind === "usageReset" && validId(environmentId)) {
    return "/settings/usage";
  }
  return null;
}

const BOT_PUSH_ACTIONS: Record<string, BotPushActionIntent["action"]> = {
  "ultra.bot.investigate": "investigate",
  "ultra.bot.retry": "retry",
  "ultra.bot.pause": "pause",
};

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
  readonly recheck?: (input: OutcomeRecheck) => void;
  readonly botAction?: (input: BotPushActionIntent) => void;
}): UltraNotificationAction | null {
  const data = dataFromNotificationResponse(input.response);
  const responseId =
    typeof data?.eventId === "string" && data.eventId && typeof data.environmentId === "string"
      ? JSON.stringify([data.environmentId, data.eventId])
      : identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return null;
  }
  if (
    data?.rich === "1" &&
    data.deepLink === undefined &&
    data.kind === "failed" &&
    validId(data.environmentId) &&
    validId(data.threadId) &&
    validId(data.botId) &&
    typeof data.eventId === "string" &&
    /^[a-f0-9]{64}$/.test(data.eventId) &&
    responseId &&
    typeof input.response === "object" &&
    input.response !== null &&
    "actionIdentifier" in input.response &&
    typeof input.response.actionIdentifier === "string" &&
    input.botAction
  ) {
    const action = BOT_PUSH_ACTIONS[input.response.actionIdentifier];
    if (action) {
      const environmentId = EnvironmentId.make(data.environmentId);
      const threadId = ThreadId.make(data.threadId);
      input.handledResponseIds.add(responseId);
      if (action === "investigate") {
        const deepLink = extractAgentNotificationDeepLink(input.response);
        if (deepLink) input.navigate(deepLink);
      }
      input.botAction({
        environmentId,
        threadId,
        botId: data.botId,
        action,
        eventId: data.eventId,
      });
      return null;
    }
  }
  if (
    data?.rich === "1" &&
    data.deepLink === undefined &&
    ((data.kind === "completed" && data.outcome === "passed") ||
      (data.kind === "failed" && (data.outcome === "failed" || data.outcome === "blocked"))) &&
    validId(data.environmentId) &&
    validId(data.threadId) &&
    typeof data.runId === "string" &&
    /^[a-f0-9]{64}$/.test(data.runId) &&
    typeof data.eventId === "string" &&
    /^[a-f0-9]{64}$/.test(data.eventId) &&
    responseId
  ) {
    const environmentId = EnvironmentId.make(data.environmentId);
    const threadId = ThreadId.make(data.threadId);
    if (
      typeof input.response === "object" &&
      input.response !== null &&
      "actionIdentifier" in input.response &&
      input.response.actionIdentifier === "ultra.recheck" &&
      input.recheck
    ) {
      input.handledResponseIds.add(responseId);
      input.recheck({ environmentId, threadId, runId: data.runId, kind: data.kind });
      return null;
    }
    if (validId(data.proofMessageId)) {
      requestThreadMessageJump(
        scopedThreadKey(environmentId, threadId),
        MessageId.make(data.proofMessageId),
      );
    }
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
  return deepLink ? requestAction(input.response, data) : null;
}
