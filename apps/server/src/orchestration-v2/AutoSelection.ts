import {
  type CommandId,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import { autoLevelOf, isAutoSelection, keepAuto } from "@t3tools/shared/autoProvider";
import * as Effect from "effect/Effect";

import type * as AutoProvider from "../provider/AutoProvider.ts";
import { OrchestratorDispatchError, type OrchestratorV2Error } from "./Orchestrator.ts";

type Thread = Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;

interface AutoSelectionDeps {
  readonly autoProvider: (typeof AutoProvider.AutoProvider)["Service"];
  /** The thread with its unfinished runs. */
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
  const pick = (
    command: OrchestrationV2ServerCommand,
    input: Omit<AutoProvider.AutoPickInput, "requestKey">,
  ) =>
    deps.autoProvider.pick({ ...input, requestKey: command.commandId }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
            retryable: true,
          }),
      ),
    );

  const forThread = Effect.fn("AutoSelection.forThread")(function* <C extends ThreadCommand>(
    command: C,
  ): Effect.fn.Return<C, OrchestratorV2Error> {
    const sent = command.modelSelection;
    const namesAuto = isAutoSelection(sent);
    if (
      !namesAuto &&
      (continuesThread(command) || (!sent && command.type !== "message.dispatch"))
    ) {
      return command;
    }
    if (yield* deps.hasReceipt(command.commandId)) return command;
    const { thread, runs } = yield* deps.getThread(command.threadId);
    const current = thread.modelSelection;
    const work = {
      surface: "thread",
      projectId: thread.projectId,
      runtimeMode: thread.runtimeMode,
      threadId: thread.id,
    } as const;
    if (!current.auto) {
      if (!sent || !namesAuto) return command;
      const modelSelection = yield* pick(command, { ...work, requested: sent, inherited: current });
      return { ...command, modelSelection };
    }
    const isChoice =
      command.type === "thread.model-selection.set" || command.type === "provider.switch";
    if (sent && !namesAuto && !sent.auto && (isChoice || keepAuto(sent, current) === sent)) {
      const isPerson = command.type !== "message.dispatch" || command.createdBy === "user";
      if (isPerson) {
        yield* deps.autoProvider.overridden({ threadId: thread.id, from: current, to: sent });
      }
      return command;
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
      runs.length === 0;
    const moved = startsTurn ? yield* deps.autoProvider.move({ ...work, selection: next }) : null;
    if (moved) return { ...command, modelSelection: moved };
    return sent ? { ...command, modelSelection: next } : command;
  });

  return Effect.fn("AutoSelection.settle")(function* (
    command: OrchestrationV2ServerCommand,
  ): Effect.fn.Return<OrchestrationV2ServerCommand, OrchestratorV2Error> {
    switch (command.type) {
      case "message.dispatch":
      case "thread.model-selection.set":
      case "provider.switch":
      case "queued-run.edit":
      case "runtime-request.respond":
        return yield* forThread(command);
      case "thread.create":
      case "delegated_task.request": {
        if (
          !isAutoSelection(command.modelSelection) ||
          (yield* deps.hasReceipt(command.commandId))
        ) {
          return command;
        }
        const parent =
          command.type === "delegated_task.request"
            ? (yield* deps.getThread(command.parentThreadId)).thread
            : null;
        const modelSelection = yield* pick(command, {
          surface: parent ? "delegate" : "new_thread",
          projectId: command.type === "thread.create" ? command.projectId : parent!.projectId,
          runtimeMode: command.runtimeMode,
          requested: command.modelSelection,
          ...(parent
            ? { inherited: parent.modelSelection }
            : command.type === "thread.create"
              ? { threadId: command.threadId }
              : {}),
        });
        return { ...command, modelSelection };
      }
      default:
        return command;
    }
  });
};
