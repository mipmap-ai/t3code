import { createWaitingOnYouAtoms } from "@t3tools/client-runtime/state/waiting-on-you";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PicksBatchSummary } from "@t3tools/contracts/picks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { picksEnvironment } from "./picks";
import { environmentPresentations } from "./presentation";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

const NO_PICKS: ReadonlyArray<PicksBatchSummary> = [];

// A server without picks answers with an error, and lists nothing.
const picksAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      AsyncResult.getOrElse(get(picksEnvironment.list({ environmentId, input: {} })), () => null)
        ?.batches ?? NO_PICKS,
  ).pipe(Atom.withLabel(`mobile-waiting-picks:${environmentId}`)),
);

export const waitingOnYou = createWaitingOnYouAtoms({
  ...environmentThreadShells,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  picksAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
