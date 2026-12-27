import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KeepWorkingSetInput, KeepWorkingSnapshot } from "@t3tools/contracts/keepWorking";

type KeepWorkingMutationResult =
  | { readonly _tag: "Success"; readonly value: KeepWorkingSnapshot }
  | { readonly _tag: "Failure" };

export function buildKeepWorkingSetInput(
  threadId: ThreadId,
  state: Pick<KeepWorkingSnapshot, "enabled" | "revision">,
  enabled: boolean,
): KeepWorkingSetInput {
  return {
    threadId,
    enabled,
    ...(enabled && !state.enabled && state.revision !== undefined
      ? { expectedRevision: state.revision }
      : {}),
  };
}

export function shouldResetKeepWorkingSwitch(
  previousState: Pick<KeepWorkingSnapshot, "enabled">,
  result: KeepWorkingMutationResult,
): boolean {
  return (
    result._tag === "Failure" ||
    result.value.enabled === previousState.enabled ||
    result.value.revision === undefined
  );
}

/**
 * Remounts the iOS RN Switch when confirmed host state changes or a toggle fails,
 * so Fabric creates a fresh UISwitch (`_isInitialValueSet = NO`, `animated: NO`)
 * instead of racing `Switch.js`'s `SwitchCommands.setValue` against `updateProps`.
 */
export function keepWorkingSwitchKey(
  platformOs: string,
  state: Pick<KeepWorkingSnapshot, "enabled" | "revision">,
  resetCount: number,
): string | undefined {
  if (platformOs !== "ios") return undefined;
  return `${state.enabled ? "on" : "off"}:${state.revision ?? ""}:${resetCount}`;
}
