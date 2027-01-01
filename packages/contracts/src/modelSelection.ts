import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ForwardCompatibleOptional, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** The instance id that means "pick the provider for me". No provider instance may use it. */
export const AUTO_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("auto");
export const AUTO_PROVIDER_MODEL = "auto";

export const AutoProviderLevel = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);
export type AutoProviderLevel = typeof AutoProviderLevel.Type;

/** Marks a selection that Auto chose, so the thread stays on Auto and says so. */
export const ModelSelectionAuto = Schema.Struct({
  /** The level that was asked for; the one in use is in the selection's options. */
  level: AutoProviderLevel,
  /** Metrics only: whether someone asked for Auto or an agent's default was used. */
  request: Schema.optionalKey(Schema.Literals(["auto", "default"])),
  /** Metrics only: what would have run without Auto. */
  without: Schema.optionalKey(
    Schema.Struct({ driver: TrimmedNonEmptyString, model: TrimmedNonEmptyString }),
  ),
});
export type ModelSelectionAuto = typeof ModelSelectionAuto.Type;

const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
  auto: Schema.optionalKey(ModelSelectionAuto),
});

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  // Keep decoding array or object forms; advertised MCP JSON Schema uses the object map.
  options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
  auto: ForwardCompatibleOptional(ModelSelectionAuto),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({
      decode: (raw) => {
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : typeof raw.provider === "string"
              ? raw.provider
              : undefined;
        const base: Record<string, unknown> = {
          instanceId: instanceIdSource,
          model: raw.model,
        };
        if (raw.options !== undefined && raw.options !== null) base.options = raw.options;
        if (raw.auto !== undefined) base.auto = raw.auto;
        return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          instanceId: value.instanceId,
          model: value.model,
        };
        if (value.options !== undefined) base.options = value.options;
        if (value.auto !== undefined) base.auto = value.auto;
        return Effect.succeed(base as typeof ModelSelectionSource.Type);
      },
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;
