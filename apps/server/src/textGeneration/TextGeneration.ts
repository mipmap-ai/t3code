import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ModelSelection, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type {
  ProviderTextGeneration,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import { TextGenerationError } from "@t3tools/contracts";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export interface ServerThreadTitleGenerationInput extends ThreadTitleGenerationInput {
  /** When true, fail instead of silently rerouting to another provider/model if the requested selection is unavailable or exhausted. */
  readonly disableFallback?: boolean | undefined;
  /** Optional observer called with the final resolved selection right before provider dispatch. */
  readonly onResolvedModelSelection?: ((selection: ModelSelection) => void) | undefined;
}

export const DisableModelFallback = Context.Reference<boolean>(
  "t3/textGeneration/DisableModelFallback",
  { defaultValue: () => false },
);

export interface ServerTextGeneration extends Omit<ProviderTextGeneration, "generateThreadTitle"> {
  readonly generateThreadTitle: (
    input: ServerThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;
}

export class TextGeneration extends Context.Service<TextGeneration, ServerTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
    options?: {
      readonly disableFallback?: boolean | undefined;
      readonly onResolvedModelSelection?: ((selection: ModelSelection) => void) | undefined;
    },
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    if (
      options?.disableFallback !== true &&
      textGenerator !== undefined &&
      operation !== "generateReviewGuide"
    ) {
      options?.onResolvedModelSelection?.(selection);
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    if (options?.disableFallback === true && textGenerator !== undefined) {
      return yield* new TextGenerationError({
        operation,
        detail: `Requested text generation selection '${selection.instanceId}/${selection.model}' is unavailable.`,
      });
    }
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    const exhausted = exhaustedUsageWindow(selected, now, selection.model);
    if (options?.disableFallback === true) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read text generation model settings.",
              cause,
            }),
        ),
      );
      const advertisedModel = selected?.models.find((model) => model.slug === selection.model);
      const instanceConfig = settings.providerInstances[selection.instanceId]?.config;
      const customModelsValue =
        typeof instanceConfig === "object" &&
        instanceConfig !== null &&
        "customModels" in instanceConfig
          ? instanceConfig.customModels
          : undefined;
      const isExplicitCustomModel = readCustomModelEntries(customModelsValue).some(
        (entry) => entry.slug === selection.model,
      );
      const modelAvailable =
        advertisedModel !== undefined
          ? advertisedModel.supportsTextGeneration !== false
          : isExplicitCustomModel;
      if (
        unusable ||
        exhausted ||
        selected === undefined ||
        selected.enabled !== true ||
        !selected.installed ||
        selected.auth.status === "unauthenticated" ||
        selected.status === "error" ||
        !isProviderAvailable(selected) ||
        !isProviderTextGenerationCapable(selected) ||
        !modelAvailable ||
        textGeneratorForSelection(settings, selection.instanceId) !== undefined ||
        !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, selection.instanceId)
      ) {
        return yield* new TextGenerationError({
          operation,
          detail: `Requested text generation selection '${selection.instanceId}/${selection.model}' is unavailable.`,
        });
      }
    } else if (unusable || exhausted) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    options?.onResolvedModelSelection?.(selection);
    const dispatch = installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
    return yield* options?.disableFallback === true
      ? Effect.provideService(dispatch, DisableModelFallback, true)
      : dispatch;
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      const { disableFallback, onResolvedModelSelection, ...providerInput } = input;
      return generate(
        "generateThreadTitle",
        providerInput.modelSelection,
        providerInput.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              providerInput.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(providerInput).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...providerInput,
              linkedContext,
              modelSelection,
            });
          }),
        { disableFallback, onResolvedModelSelection },
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
