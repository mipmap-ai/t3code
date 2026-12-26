import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import * as Atom from "effect/reactivity/Atom";

export interface ThreadRequestFocus extends ScopedThreadRef {
  readonly requestId: RuntimeRequestId;
  readonly kind: "approval" | "question";
}

export const threadRequestFocusAtom = Atom.make<ThreadRequestFocus | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:thread-request-focus"),
);

export const userInputDraftsByRequestKeyAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:user-input-drafts"));
