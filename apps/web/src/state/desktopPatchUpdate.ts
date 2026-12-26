import { useAtomValue } from "@effect/atom-react";
import type { DesktopBridge, DesktopPatchUpdateState } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

type DesktopPatchUpdateBridge = Pick<DesktopBridge, "getPatchUpdateState" | "onPatchUpdateState">;

const INITIAL_STATE_READ_ATTEMPT_COUNT = 3;

export class DesktopPatchUpdateStateReadError extends Schema.TaggedError<DesktopPatchUpdateStateReadError>()(
  "DesktopPatchUpdateStateReadError",
  {
    attemptCount: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Failed to read the initial patch update state after ${{ count: this.attemptCount }} attempts.`,
    ];
  }
}

function getDesktopPatchUpdateBridge(): DesktopPatchUpdateBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

export function createDesktopPatchUpdateStateAtom(
  getBridge: () => DesktopPatchUpdateBridge | undefined,
) {
  const updates = Stream.callback<DesktopPatchUpdateState | null>((queue) =>
    Effect.gen(function* () {
      const bridge = getBridge();
      if (!bridge) {
        Queue.offerUnsafe(queue, null);
        return yield* Effect.never;
      }

      let receivedUpdate = false;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          bridge.onPatchUpdateState((state) => {
            receivedUpdate = true;
            Queue.offerUnsafe(queue, state);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      const initialState = yield* Effect.tryPromise({
        try: () => bridge.getPatchUpdateState(),
        catch: (cause) =>
          new DesktopPatchUpdateStateReadError({
            attemptCount: INITIAL_STATE_READ_ATTEMPT_COUNT,
            cause,
          }),
      }).pipe(
        Effect.retry({ times: INITIAL_STATE_READ_ATTEMPT_COUNT - 1 }),
        Effect.catchTags({
          DesktopPatchUpdateStateReadError: (error) =>
            Effect.logError(error.message, {
              error,
              errorTag: error._tag,
              attemptCount: error.attemptCount,
            }).pipe(Effect.as(null)),
        }),
      );
      if (!receivedUpdate && initialState !== null) {
        Queue.offerUnsafe(queue, initialState);
      }

      return yield* Effect.never;
    }),
  );

  return Atom.make(updates, { initialValue: null }).pipe(
    Atom.keepAlive,
    Atom.withLabel("desktop:patch-update-state"),
  );
}

const desktopPatchUpdateStateAtom = createDesktopPatchUpdateStateAtom(getDesktopPatchUpdateBridge);

/** Patch updates on a build made by T3 Patcher; null before the first read, or outside the desktop app. */
export function useDesktopPatchUpdateState(): DesktopPatchUpdateState | null {
  return AsyncResult.getOrElse(useAtomValue(desktopPatchUpdateStateAtom), () => null);
}
