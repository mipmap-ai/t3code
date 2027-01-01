import {
  AUTO_PROVIDER_INSTANCE_ID,
  AUTO_PROVIDER_MODEL,
  type AutoProviderLevel,
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
} from "@t3tools/contracts";
import { AUTO_PROVIDER_LEVELS, autoLevelOf } from "@t3tools/shared/autoProvider";
import { REASONING_EFFORT_OPTION_IDS } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

/** How a target asks for Auto: by name, or by naming no provider or model. */
export interface AutoTarget {
  readonly request: "auto" | "default";
  readonly level?: AutoProviderLevel | undefined;
}

const refused = (message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));

/** Null when the target names a provider or model, or an option that only one of them has. */
export const readAutoTarget = (
  target: OrchestratorMcpTarget | undefined,
): Effect.Effect<AutoTarget | null, OrchestratorMcpFailure> => {
  const { providerInstanceId, driverKind, model, options = [] } = target ?? {};
  const isEffortOnly = options.every(({ id }) => REASONING_EFFORT_OPTION_IDS.includes(id));
  const level = autoLevelOf({ options }) ?? undefined;
  const isReadable = isEffortOnly && (options.length === 0 || level !== undefined);
  if (providerInstanceId === AUTO_PROVIDER_INSTANCE_ID) {
    if (driverKind !== undefined || (model !== undefined && model !== AUTO_PROVIDER_MODEL)) {
      return refused(
        'providerInstanceId "auto" picks the provider and model itself. Omit driverKind and model.',
      );
    }
    return isReadable
      ? Effect.succeed({ request: "auto", level })
      : refused(
          `providerInstanceId "auto" takes one option, effort: ${AUTO_PROVIDER_LEVELS.join(", ")}.`,
        );
  }
  const namesRoute =
    providerInstanceId !== undefined || driverKind !== undefined || model !== undefined;
  // Given but empty options clear the inherited ones, which is a choice about the inherited model.
  const isDefault = !namesRoute && isReadable && target?.options?.length !== 0;
  return Effect.succeed(isDefault ? { request: "default", level } : null);
};
