import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopDpopKeyStore from "../../app/DesktopDpopKeyStore.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const DpopKeyId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));

export const getDpopProofKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_DPOP_PROOF_KEY_CHANNEL,
  payload: DpopKeyId,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.dpopProofKey.get")(function* (keyId) {
    const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
    return Option.getOrNull(yield* store.get(keyId));
  }),
});

export const createDpopProofKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CREATE_DPOP_PROOF_KEY_CHANNEL,
  payload: Schema.Struct({ keyId: DpopKeyId, privateJwk: Schema.String }),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.dpopProofKey.create")(function* (input) {
    const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
    return Option.getOrNull(yield* store.createIfAbsent(input.keyId, input.privateJwk));
  }),
});
