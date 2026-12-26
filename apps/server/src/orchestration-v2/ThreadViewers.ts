import type {
  AuthSessionId,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { HtmlPreviewTheme } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface BotSettingsNavigationRequest {
  readonly messageId: MessageId;
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

const MAX_USER_MESSAGE_SESSIONS = 2_048;
const BOT_SETTINGS_QUEUE_CAPACITY = 16;

interface BotSettingsSubscriber {
  readonly sessionId: AuthSessionId;
  readonly queue: Queue.Queue<BotSettingsNavigationRequest>;
}

const userMessageKey = (threadId: ThreadId, messageId: MessageId) =>
  `${threadId}\u0000${messageId}`;

export class ThreadViewers extends Context.Service<
  ThreadViewers,
  {
    /** Counts a client viewing `threadId` until the enclosing scope closes. */
    readonly view: (threadId: string) => Effect.Effect<void, never, Scope.Scope>;
    readonly whenViewed: (threadId: string) => Effect.Effect<void>;
    readonly isViewed: (threadId: string) => boolean;
    readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
    readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
    readonly recordUserMessageSession: (
      threadId: ThreadId,
      messageId: MessageId,
      sessionId: AuthSessionId,
    ) => void;
    /** Subscribes a live, opted-in client session to transient Bot settings requests until scope release. */
    readonly openBotSettingsQueue: (
      threadId: ThreadId,
      sessionId: AuthSessionId,
    ) => Effect.Effect<Queue.Dequeue<BotSettingsNavigationRequest>, never, Scope.Scope>;
    /** Pushes a live-only Bot settings navigation request to opted-in viewers of `threadId`. */
    readonly requestBotSettingsNavigation: (
      threadId: ThreadId,
      request: BotSettingsNavigationRequest,
    ) => Effect.Effect<{ readonly delivered: number }>;
  }
>()("t3/orchestration-v2/ThreadViewers") {}

export const layer = Layer.sync(ThreadViewers, () => {
  const viewers = new Map<string, number>();
  const waiting = new Map<string, Set<() => void>>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();
  const userMessageSessions = new Map<string, AuthSessionId>();
  const botSettingsSubscribers = new Map<ThreadId, Set<BotSettingsSubscriber>>();

  return ThreadViewers.of({
    view: Effect.fn("ThreadViewers.view")(function* (threadId: string) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          viewers.set(threadId, (viewers.get(threadId) ?? 0) + 1);
          const listeners = waiting.get(threadId);
          if (listeners) {
            waiting.delete(threadId);
            for (const wake of listeners) wake();
          }
        }),
        () =>
          Effect.sync(() => {
            const remaining = (viewers.get(threadId) ?? 1) - 1;
            if (remaining > 0) viewers.set(threadId, remaining);
            else viewers.delete(threadId);
          }),
      );
    }),
    whenViewed: Effect.fn("ThreadViewers.whenViewed")((threadId) =>
      Effect.callback<void>((resume) => {
        if (viewers.has(threadId)) return resume(Effect.void);
        const listeners = waiting.get(threadId) ?? new Set<() => void>();
        waiting.set(threadId, listeners);
        const wake = () => resume(Effect.void);
        listeners.add(wake);
        return Effect.sync(() => {
          listeners.delete(wake);
          if (listeners.size === 0 && waiting.get(threadId) === listeners) waiting.delete(threadId);
        });
      }),
    ),
    isViewed: (threadId) => viewers.has(threadId),
    previewTheme: (threadId) => [...(previewThemes.get(threadId) ?? [])].at(-1),
    // Once a viewer leaves, use the previous viewer's palette without persisting device settings.
    watchPreviewTheme: (threadId, theme) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.sync(() => {
            const active = previewThemes.get(threadId) ?? new Set<HtmlPreviewTheme>();
            const entry = { ...theme };
            active.add(entry);
            previewThemes.set(threadId, active);
            return { active, entry };
          }),
          ({ active, entry }) =>
            Effect.sync(() => {
              active.delete(entry);
              if (active.size === 0) previewThemes.delete(threadId);
            }),
        ).pipe(Effect.as(Stream.succeed(true as const).pipe(Stream.concat(Stream.never)))),
      ),
    recordUserMessageSession: (threadId, messageId, sessionId) => {
      const key = userMessageKey(threadId, messageId);
      if (userMessageSessions.has(key)) return;
      if (userMessageSessions.size >= MAX_USER_MESSAGE_SESSIONS) {
        const oldest = userMessageSessions.keys().next().value;
        if (oldest !== undefined) userMessageSessions.delete(oldest);
      }
      userMessageSessions.set(key, sessionId);
    },
    openBotSettingsQueue: Effect.fn("ThreadViewers.openBotSettingsQueue")(function* (
      threadId: ThreadId,
      sessionId: AuthSessionId,
    ) {
      const { queue } = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          const queue = yield* Queue.sliding<BotSettingsNavigationRequest>(
            BOT_SETTINGS_QUEUE_CAPACITY,
          );
          const subscriber: BotSettingsSubscriber = { sessionId, queue };
          const active = botSettingsSubscribers.get(threadId) ?? new Set<BotSettingsSubscriber>();
          active.add(subscriber);
          botSettingsSubscribers.set(threadId, active);
          return subscriber;
        }),
        (subscriber) =>
          Effect.sync(() => {
            const active = botSettingsSubscribers.get(threadId);
            if (active !== undefined) {
              active.delete(subscriber);
              if (active.size === 0) botSettingsSubscribers.delete(threadId);
            }
          }).pipe(Effect.andThen(Queue.shutdown(subscriber.queue))),
      );
      return queue;
    }),
    requestBotSettingsNavigation: Effect.fn("ThreadViewers.requestBotSettingsNavigation")(
      function* (threadId: ThreadId, request: BotSettingsNavigationRequest) {
        return yield* Effect.sync(() => {
          const active = botSettingsSubscribers.get(threadId);
          if (active === undefined || active.size === 0) return { delivered: 0 };
          const originatingSessionId = userMessageSessions.get(
            userMessageKey(threadId, request.messageId),
          );
          if (originatingSessionId === undefined) return { delivered: 0 };
          let delivered = 0;
          for (const subscriber of active) {
            if (subscriber.sessionId !== originatingSessionId) continue;
            if (Queue.offerUnsafe(subscriber.queue, request)) {
              delivered += 1;
            }
          }
          return { delivered };
        });
      },
    ),
  });
});
