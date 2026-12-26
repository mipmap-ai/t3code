import {
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  MODEL_ROUTING_DEFAULT_TURN_TIMEOUT_MS,
  type ModelRoutingEvalDefinition,
  type ModelRoutingEvalTurnErrorCode,
  type ModelRoutingRequestEvidence,
  type ModelRoutingRoute,
  type ModelRoutingTurnTokenUsage,
} from "@t3tools/contracts/modelRouting";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { EvalTarget } from "./evalRunner.ts";

export interface EvalTurnExecutionInput {
  readonly runId: string;
  readonly route: ModelRoutingRoute;
  readonly target: EvalTarget;
  readonly evalDefinition: ModelRoutingEvalDefinition;
  readonly prompt: string;
  readonly cwd: string;
}

export interface EvalTurnExecutionResult {
  readonly text: string;
  readonly requestEvidence: ReadonlyArray<ModelRoutingRequestEvidence>;
  readonly tokenUsage?: ModelRoutingTurnTokenUsage;
}

export interface EvalTurnError {
  readonly code: ModelRoutingEvalTurnErrorCode;
  readonly detail: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

export function evalTurnHttpStatus(code: ModelRoutingEvalTurnErrorCode): number {
  switch (code) {
    case "invalid_grant":
      return 401;
    case "admission_refused":
      return 403;
    case "provider_fatal":
      return 422;
    case "circuit_open":
      return 423;
    case "rate_limited":
      return 429;
    case "turn_timeout":
      return 504;
    case "provider_transient":
    case "turn_failed":
      return 503;
  }
}

export function classifyEvalTurnError(
  raw: unknown,
  fallbackCode: ModelRoutingEvalTurnErrorCode = "provider_transient",
): EvalTurnError {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "code" in raw &&
    "detail" in raw &&
    "retryable" in raw
  ) {
    return raw as EvalTurnError;
  }
  const detail = raw instanceof Error ? raw.message : String(raw);
  const lower = detail.toLowerCase();
  if (lower.includes("invalid or expired eval grant")) {
    return { code: "invalid_grant", detail, retryable: false };
  }
  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    return { code: "rate_limited", detail, retryable: true };
  }
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return { code: "turn_timeout", detail, retryable: true };
  }
  if (
    lower.includes("provideradapterturnstarterror") ||
    lower.includes("not found") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("authentication") ||
    lower.includes("invalid_api_key") ||
    lower.includes("invalid api key") ||
    lower.includes("unsupported model") ||
    lower.includes("invalid request") ||
    /\b40[01349]\b/.test(lower)
  ) {
    return { code: "provider_fatal", detail, retryable: false };
  }
  return {
    code: fallbackCode,
    detail,
    retryable:
      fallbackCode === "provider_transient" ||
      fallbackCode === "rate_limited" ||
      fallbackCode === "turn_timeout" ||
      fallbackCode === "turn_failed",
  };
}

export class ModelRoutingTurnRunner extends Context.Service<
  ModelRoutingTurnRunner,
  {
    readonly runTurn: (
      input: EvalTurnExecutionInput,
    ) => Effect.Effect<EvalTurnExecutionResult, string | EvalTurnError>;
  }
>()("t3/modelRouting/turnRunner/ModelRoutingTurnRunner") {}

const DEFAULT_EVAL_TURN_TIMEOUT_MS = MODEL_ROUTING_DEFAULT_TURN_TIMEOUT_MS;

function toModelSelection(input: EvalTurnExecutionInput): ModelSelection {
  const options = Object.entries(input.target.options).map(([id, value]) => ({ id, value }));
  return {
    instanceId: ProviderInstanceId.make(input.route.providerInstanceId),
    model: input.target.providerModelId,
    ...(options.length > 0 ? { options } : {}),
  };
}

export function toRuntimePolicy(
  input: EvalTurnExecutionInput,
): ProviderAdapter.ProviderAdapterRuntimePolicy {
  const isWrite = input.evalDefinition.harnessAccess === "worktree_write";
  return {
    runtimeMode: isWrite ? "full-access" : "approval-required",
    interactionMode: "default",
    approvalPolicy: "never",
    cwd: input.cwd,
    sandboxPolicy: isWrite ? { type: "dangerFullAccess" } : { type: "readOnly" },
  };
}

function extractMessageText(message: {
  readonly text?: string;
  readonly content?: string;
}): string {
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  return "";
}

export const layerLiveTurnRunner = Layer.effect(
  ModelRoutingTurnRunner,
  Effect.gen(function* () {
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;

    const runTurn = Effect.fn("ModelRoutingTurnRunner.runTurn")(function* (
      input: EvalTurnExecutionInput,
    ): Effect.fn.Return<EvalTurnExecutionResult, EvalTurnError> {
      const instanceId = ProviderInstanceId.make(input.route.providerInstanceId);
      const instance = yield* instances.getInstance(instanceId);
      if (instance === undefined) {
        return yield* Effect.fail<EvalTurnError>({
          code: "provider_fatal",
          detail: `Provider instance ${input.route.providerInstanceId} not found.`,
          retryable: false,
        });
      }
      const adapter = instance.orchestrationAdapter;

      const modelSelection = toModelSelection(input);
      const runtimePolicy = toRuntimePolicy(input);
      const threadId = ThreadId.make(`eval-thread-${input.runId}`);
      const providerSessionId = ProviderSessionId.make(`eval-session-${input.runId}`);
      const runId = RunId.make(input.runId);
      const attemptId = RunAttemptId.make(`eval-attempt-${input.runId}`);
      const rootNodeId = NodeId.make(`eval-node-${input.runId}`);
      const messageId = MessageId.make(`eval-msg-${input.runId}`);
      const now = yield* DateTime.now;
      const turnTimeoutMs = input.evalDefinition.turnTimeoutMs ?? DEFAULT_EVAL_TURN_TIMEOUT_MS;

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* adapter
            .openSession({
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
            })
            .pipe(
              Effect.mapError((error) =>
                classifyEvalTurnError(`Failed to open eval session: ${String(error)}`),
              ),
            );

          const providerThread = yield* session
            .ensureThread({
              threadId,
              title: `Eval ${input.evalDefinition.evalId}`,
              modelSelection,
              runtimePolicy,
              providerSessionId,
              forceNewNativeThread: true,
            })
            .pipe(
              Effect.mapError((error) =>
                classifyEvalTurnError(`Failed to create eval thread: ${String(error)}`),
              ),
            );

          const appThread: OrchestrationV2AppThread = {
            id: threadId,
            projectId: ProjectId.make("model-routing-eval"),
            title: `Eval ${input.evalDefinition.evalId}`,
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: runtimePolicy.runtimeMode,
            interactionMode: runtimePolicy.interactionMode,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            createdAt: now,
            updatedAt: now,
            createdBy: "system",
            creationSource: "server",
          };

          const done = yield* Deferred.make<
            { readonly status: string; readonly error?: string },
            never
          >();
          const assistantMessages = new Map<string, string>();
          let observedModel: string | null = null;
          let observedTokenUsage: ModelRoutingTurnTokenUsage | undefined;

          const eventStream =
            session.subscribeEvents !== undefined
              ? (yield* session.subscribeEvents()).events
              : session.events;

          const eventFiber = yield* Stream.runForEach(eventStream, (event) =>
            Effect.sync(() => {
              if (event.type === "message.updated") {
                if (event.message.role === "assistant") {
                  assistantMessages.set(event.message.id, extractMessageText(event.message));
                }
              } else if (event.type === "provider_turn.updated") {
                const turn = event.providerTurn;
                if (typeof turn.model === "string" && turn.model.trim().length > 0) {
                  observedModel = turn.model.trim();
                }
                if (turn.turnTokenUsage !== undefined) {
                  const u = turn.turnTokenUsage;
                  const inputTokens = u.inputTokens ?? 0;
                  const outputTokens = u.outputTokens ?? 0;
                  const cachedInputTokens = u.cachedInputTokens ?? 0;
                  const cacheCreationTokens = u.cacheCreationTokens ?? 0;
                  if (inputTokens > 0 || outputTokens > 0) {
                    observedTokenUsage = {
                      inputTokens,
                      outputTokens,
                      cachedInputTokens,
                      cacheCreationTokens,
                      reportedCostUsd: null,
                    };
                  }
                } else if (turn.tokenUsage !== undefined) {
                  const u = turn.tokenUsage;
                  const inputTokens = u.inputTokens ?? 0;
                  const outputTokens = u.outputTokens ?? 0;
                  const cachedInputTokens = u.cachedInputTokens ?? 0;
                  if (inputTokens > 0 || outputTokens > 0) {
                    observedTokenUsage = {
                      inputTokens,
                      outputTokens,
                      cachedInputTokens,
                      cacheCreationTokens: 0,
                      reportedCostUsd: null,
                    };
                  }
                }
                if (
                  turn.status === "completed" ||
                  turn.status === "failed" ||
                  turn.status === "interrupted" ||
                  turn.status === "cancelled"
                ) {
                  Deferred.doneUnsafe(
                    done,
                    Exit.succeed({
                      status: turn.status,
                      ...(turn.status !== "completed"
                        ? { error: `Eval turn ended with status ${turn.status}.` }
                        : {}),
                    }),
                  );
                }
              }
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Deferred.succeed(done, {
                status: "failed",
                error: `Eval event stream failed: ${String(cause)}`,
              }).pipe(Effect.asVoid),
            ),
            Effect.forkScoped,
          );

          yield* session
            .startTurn({
              appThread,
              threadId,
              runId,
              runOrdinal: PositiveInt.make(1),
              providerTurnOrdinal: PositiveInt.make(1),
              attemptId,
              rootNodeId,
              providerThread,
              message: {
                messageId,
                text: input.prompt,
                attachments: [],
                createdBy: "user",
                creationSource: "server",
              },
              modelSelection,
              runtimePolicy,
            })
            .pipe(
              Effect.mapError((error) =>
                classifyEvalTurnError(`Failed to start eval turn: ${String(error)}`),
              ),
            );

          const outcome = yield* Deferred.await(done);
          yield* Fiber.interrupt(eventFiber).pipe(Effect.ignoreCause);

          if (outcome.status !== "completed") {
            return yield* Effect.fail(
              classifyEvalTurnError(outcome.error ?? `Eval turn ${outcome.status}.`, "turn_failed"),
            );
          }

          const text = [...assistantMessages.values()].join("\n").trim();
          const requestEvidence: ReadonlyArray<ModelRoutingRequestEvidence> = [
            {
              requestId: `req-${input.runId}`,
              role: "primary",
              rawModelId: observedModel,
              canonicalModel: input.target.canonicalModel,
              family: input.route.family,
              outboundOptions: input.target.options,
            },
          ];
          return {
            text,
            requestEvidence,
            ...(observedTokenUsage !== undefined ? { tokenUsage: observedTokenUsage } : {}),
          };
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: turnTimeoutMs,
          orElse: () =>
            Effect.fail<EvalTurnError>({
              code: "turn_timeout",
              detail: `Eval turn timed out after ${String(turnTimeoutMs)}ms.`,
              retryable: true,
            }),
        }),
      );
    });

    return ModelRoutingTurnRunner.of({ runTurn });
  }),
);
