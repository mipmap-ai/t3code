import {
  type DraftId,
  deriveEffectiveComposerModelState,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import {
  AUTO_PROVIDER_MODEL,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { autoModelSelection } from "@t3tools/shared/autoProvider";
import { autoPicker, useAutoBalances } from "../../autoProviderEntry";
import { type UnifiedSettings } from "@t3tools/contracts/settings";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import { resolveComposerProviderSelection } from "../ChatView.logic";

const NO_PROVIDER_MODELS: ServerProvider["models"] = [];

/**
 * The composer's provider, model and options. Its hooks come first: in the composer body they would
 * straddle later hooks and the derivations would lose their cache. On Auto these stay the concrete
 * ones, which skills, commands and access follow; only `picker` and `autoSelection` say Auto.
 */
export function useComposerProviderModel(
  input: Omit<Parameters<typeof resolveComposerProviderSelection>[0], "entries"> & {
    readonly providerStatuses: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly activeProjectId: ProjectId | null;
    readonly environmentId: EnvironmentId;
    readonly threadRef: ScopedThreadRef | DraftId;
    readonly threadModelSelection: ModelSelection | null | undefined;
    readonly projectModelSelection: ModelSelection | null | undefined;
    readonly promptInjectionState: ReturnType<typeof getComposerPromptInjectionState>;
    readonly threadStarted: boolean;
  },
) {
  const {
    providerStatuses,
    settings,
    activeProjectId,
    threadRef,
    threadModelSelection,
    projectModelSelection,
    promptInjectionState,
    candidateInstanceIds,
    lockedProvider,
    lockedInstanceId,
    threadStarted,
  } = input;
  const draftModelState = useComposerDraftModelState(threadRef);
  const autoBalances = useAutoBalances(input.environmentId);
  const providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry> = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProjectId,
  );
  const selection = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      draftModelSelectionApplies(draftModelState, threadStarted)
        ? draftModelState.activeProvider
        : null,
      ...candidateInstanceIds,
    ],
    lockedProvider,
    lockedInstanceId,
  });
  const selectedInstanceId =
    selection.selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
  const selectedProvider: ProviderDriverKind =
    selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection,
    projectModelSelection,
    settings,
  });
  const selectedProviderModels = selection.selectedProviderEntry?.models ?? NO_PROVIDER_MODELS;
  const composerProviderState = getComposerProviderState({
    provider: selectedProvider,
    model: modelState.selectedModel,
    models: selectedProviderModels,
    promptInjectionState,
    modelOptions: modelState.modelOptions?.[selectedInstanceId],
  });
  const draftSelection =
    draftModelSelectionApplies(draftModelState, threadStarted) && draftModelState.activeProvider
      ? draftModelState.modelSelectionByProvider[draftModelState.activeProvider]
      : undefined;
  const auto = autoPicker({
    balances: autoBalances,
    providers: providerStatuses,
    requested: draftSelection ?? threadModelSelection ?? projectModelSelection,
    threadSelection: threadStarted ? threadModelSelection : null,
  });
  const autoSelection = auto.level ? autoModelSelection(auto.level) : null;
  const picker =
    auto.entry && autoSelection
      ? {
          provider: auto.entry.driverKind,
          instanceId: auto.entry.instanceId,
          model: AUTO_PROVIDER_MODEL,
          models: auto.entry.models,
          modelOptions: autoSelection.options,
        }
      : {
          provider: selectedProvider,
          instanceId: selectedInstanceId,
          model: modelState.selectedModel,
          models: selectedProviderModels,
          modelOptions: modelState.modelOptions?.[selectedInstanceId],
        };
  return {
    autoEntry: auto.entry,
    autoSelection,
    picker,
    providerInstanceEntries,
    ...selection,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    selectedModel: modelState.selectedModel,
    composerProviderState,
  };
}
