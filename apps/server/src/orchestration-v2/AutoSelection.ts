import {
  type CommandId,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { autoLevelOf, isAutoSelection, keepAuto } from "@t3tools/shared/autoProvider";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import type * as AutoProvider from "../provider/AutoProvider.ts";
import { OrchestratorDispatchError, type OrchestratorV2Error } from "./Orchestrator.ts";

type Thread = Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;

interface AutoSelectionDeps {
  readonly autoProvider: (typeof AutoProvider.AutoProvider)["Service"];
  /** The thread with its unfinished runs, waiting ones included. */
  readonly getThread: (threadId: ThreadId) => Effect.Effect<Thread, OrchestratorV2Error>;
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
}

type ThreadCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    type:
      | "message.dispatch"
      | "thread.model-selection.set"
      | "provider.switch"
      | "queued-run.edit"
      | "runtime-request.respond";
  }
>;

interface Settled<C> {
  readonly command: C;
  /** A thread taken off Auto, to count once the command is accepted. */
  readonly override: AutoProvider.AutoOverride | null;
}

const settled = <C>(command: C, override: AutoProvider.AutoOverride | null = null): Settled<C> => ({
  command,
  override,
});

/** An agent's tool calls carry no author, only a command id of their own kind. */
const MCP_COMMAND = /^(command:)?mcp:/;

/** The server continues what the thread was doing, so the message goes where it was. */
const continuesThread = (command: ThreadCommand) =>
  command.type === "message.dispatch" &&
  (command.idleCompaction !== undefined ||
    command.notification !== undefined ||
    ("botFinish" in command && command.botFinish !== undefined) ||
    command.restartContinuationOfRunId !== undefined ||
    command.steerFollowUpOfRunId !== undefined ||
    command.usageLimitContinuationOfRunId !== undefined ||
    command.keepWorkingAfterRunId !== undefined);

/**
 * Gives a command the provider and model Auto stands for, before anything checks or runs it. On a
 * thread that is already on Auto, a client only sets the level: the thread keeps its provider until
 * that one can no longer serve it.
 */
export const settleAutoSelection = (deps: AutoSelectionDeps) => {
  const refused =
    (command: OrchestrationV2ServerCommand) => (cause: AutoProvider.AutoProviderUnavailableError) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
        retryable: true,
      });

  const pick = (
    command: OrchestrationV2ServerCommand,
    input: Omit<AutoProvider.AutoPickInput, "requestKey">,
  ) =>
    deps.autoProvider
      .pick({ ...input, requestKey: command.commandId })
      .pipe(Effect.mapError(refused(command)));

  const forThread = Effect.fn("AutoSelection.forThread")(function* <C extends ThreadCommand>(
    command: C,
  ): Effect.fn.Return<Settled<C>, OrchestratorV2Error> {
    const sent = command.modelSelection;
    const namesAuto = isAutoSelection(sent);
    if (
      !namesAuto &&
      (continuesThread(command) || (!sent && command.type !== "message.dispatch"))
    ) {
      return settled(command);
    }
    if (yield* deps.hasReceipt(command.commandId)) return settled(command);
    const { thread, runs } = yield* deps.getThread(command.threadId);
    const current = thread.modelSelection;
    const isRunning = runs.some(({ status }) => status !== "queued");
    const work = {
      surface: "thread",
      projectId: thread.projectId,
      runtimeMode: thread.runtimeMode,
      threadId: thread.id,
    } as const;
    if (!current.auto) {
      if (!sent || !namesAuto) return settled(command);
      const modelSelection = yield* pick(command, {
        ...work,
        requested: sent,
        inherited: current,
        isRunning,
      });
      return settled({ ...command, modelSelection });
    }
    const isChoice =
      command.type === "thread.model-selection.set" || command.type === "provider.switch";
    if (sent && !namesAuto && !sent.auto && (isChoice || keepAuto(sent, current) === sent)) {
      // A waiting message that left Auto was counted, and editing it is not another change.
      const isCounted = runs.some(
        (run) =>
          run.status === "queued" &&
          !run.modelSelection.auto &&
          (command.type === "queued-run.edit"
            ? run.id === command.runId
            : draftModelPickMatchesThread(sent, run.modelSelection)),
      );
      if (isCounted) return settled(command);
      const isAgent =
        MCP_COMMAND.test(command.commandId) ||
        (command.type === "message.dispatch" && command.createdBy !== "user");
      return settled(command, {
        threadId: thread.id,
        from: current,
        to: sent,
        by: isAgent ? "agent" : "person",
      });
    }

    let next: ModelSelection = current;
    if (sent?.auto && sent.instanceId === current.instanceId && sent.model === current.model) {
      next = { ...sent, auto: { ...current.auto, level: sent.auto.level } };
    } else if (sent) {
      const level = autoLevelOf(sent) ?? current.auto.level;
      if (level !== current.auto.level) next = yield* deps.autoProvider.atLevel(current, level);
    }
    const startsTurn =
      (command.type === "message.dispatch" || command.type === "runtime-request.respond") &&
      !isRunning;
    const moved = startsTurn
      ? yield* deps.autoProvider
          .move({ ...work, selection: next })
          .pipe(Effect.mapError(refused(command)))
      : null;
    if (moved) return settled({ ...command, modelSelection: moved });
    return settled(sent ? { ...command, modelSelection: next } : command);
  });

  return Effect.fn("AutoSelection.settle")(function* (
    command: OrchestrationV2ServerCommand,
  ): Effect.fn.Return<Settled<OrchestrationV2ServerCommand>, OrchestratorV2Error> {
    switch (command.type) {
      case "message.dispatch":
      case "thread.model-selection.set":
      case "provider.switch":
      case "queued-run.edit":
      case "runtime-request.respond":
        return yield* forThread(command);
      case "thread.create":
      case "delegated_task.request": {
        const threadId =
          command.type === "thread.create" ? command.threadId : derive.delegatedTaskThread(command);
        if (!isAutoSelection(command.modelSelection)) {
          yield* deps.autoProvider.started({ requestKey: command.commandId, threadId });
          return settled(command);
        }
        if (yield* deps.hasReceipt(command.commandId)) return settled(command);
        const parent =
          command.type === "delegated_task.request"
            ? (yield* deps.getThread(command.parentThreadId)).thread
            : null;
        const modelSelection = yield* pick(command, {
          surface: parent ? "delegate" : "new_thread",
          projectId: command.type === "thread.create" ? command.projectId : parent!.projectId,
          runtimeMode: command.runtimeMode,
          requested: command.modelSelection,
          threadId,
          ...(parent ? { inherited: parent.modelSelection } : {}),
        });
        return settled({ ...command, modelSelection });
      }
      default:
        return settled(command);
    }
  });
};
