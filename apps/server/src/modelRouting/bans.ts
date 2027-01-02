import type {
  ModelRoutingPolicySnapshot,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";

import type { ModelManifestData } from "../provider/ModelManifest.ts";
import { describeBan } from "./admission.ts";
import { canonicalModelsNamed, createCanonicalCatalog } from "./canonicalCatalog.ts";

/** Why agents may not start this model, or null when nobody banned it. */
export function bannedModelMessage(
  routing: {
    readonly snapshot: ModelRoutingPolicySnapshot;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly manifest: ModelManifestData;
  },
  { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
): string | null {
  const { snapshot, providers, manifest } = routing;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const catalog = createCanonicalCatalog(snapshot.catalogAdditions.additions, manifest);
  // What an instance nobody lists would run is unknown, so any reading of the name counts against it.
  const names = (provider === undefined ? [undefined, ...providers] : [provider]).flatMap(
    (candidate) => canonicalModelsNamed(catalog, candidate, model),
  );
  // A ban on a model outside the catalog keeps the name it was given.
  const ban = snapshot.overrides.bans.find(
    ({ canonicalModel, driverKind }) =>
      [model, ...names].includes(canonicalModel) &&
      (driverKind === undefined || provider === undefined || driverKind === provider.driver),
  );
  return ban === undefined ? null : describeBan(ban);
}
