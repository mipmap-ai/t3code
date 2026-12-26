import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type {
  ModelRoutingOptionValue,
  ModelRoutingOptions,
  Sha256Hex,
} from "@t3tools/contracts/modelRouting";
import { canonicalJson, compareCodeUnits, sha256Hex } from "./canonicalJson.ts";

export interface NormalizedOptionsResult {
  readonly normalizedOptions: ModelRoutingOptions;
  readonly canonicalJson: string;
  readonly optionsHash: Sha256Hex;
}

export interface QualificationKeyInput {
  readonly driverKind: string;
  readonly harnessProfileVersion: string;
  readonly canonicalModel: string;
  readonly optionsHash: Sha256Hex;
  readonly evalId: string;
  readonly evalVersion: number;
  readonly evalDigest: Sha256Hex;
}

function defaultValueForDescriptor(
  descriptor: ProviderOptionDescriptor,
): ModelRoutingOptionValue | undefined {
  if (descriptor.type === "boolean") {
    return descriptor.currentValue ?? false;
  }
  const explicitDefault = descriptor.options.find((choice) => choice.isDefault);
  if (explicitDefault !== undefined) {
    return explicitDefault.id;
  }
  if (descriptor.currentValue !== undefined) {
    return descriptor.currentValue;
  }
  return descriptor.options[0]?.id;
}

function suppliedToMap(
  supplied:
    | Readonly<Record<string, ModelRoutingOptionValue | null | undefined>>
    | ReadonlyArray<ProviderOptionSelection>
    | undefined,
): ReadonlyMap<string, ModelRoutingOptionValue> {
  const map = new Map<string, ModelRoutingOptionValue>();
  if (!supplied) return map;
  if (Array.isArray(supplied)) {
    for (const entry of supplied) {
      map.set(entry.id, entry.value);
    }
    return map;
  }
  for (const [key, value] of Object.entries(supplied)) {
    if (value === null || value === undefined) continue;
    map.set(key, value);
  }
  return map;
}

export function normalizeOptions(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  supplied?:
    | Readonly<Record<string, ModelRoutingOptionValue | null | undefined>>
    | ReadonlyArray<ProviderOptionSelection>,
): NormalizedOptionsResult {
  const suppliedMap = suppliedToMap(supplied);
  const pairs: Array<readonly [string, ModelRoutingOptionValue]> = [];

  for (const descriptor of descriptors) {
    const provided = suppliedMap.get(descriptor.id);
    if (provided !== undefined) {
      pairs.push([descriptor.id, provided]);
      continue;
    }
    const fallback = defaultValueForDescriptor(descriptor);
    if (fallback !== undefined) {
      pairs.push([descriptor.id, fallback]);
    }
  }

  pairs.sort(([left], [right]) => compareCodeUnits(left, right));

  const normalizedOptions: Record<string, ModelRoutingOptionValue> = {};
  for (const [key, value] of pairs) {
    normalizedOptions[key] = value;
  }
  const canonical = canonicalJson(normalizedOptions);
  const optionsHash = sha256Hex(canonical);
  return {
    normalizedOptions,
    canonicalJson: canonical,
    optionsHash,
  };
}

export function formatQualificationKey(key: QualificationKeyInput): string {
  return canonicalJson({
    canonicalModel: key.canonicalModel,
    driverKind: key.driverKind,
    evalDigest: key.evalDigest,
    evalId: key.evalId,
    evalVersion: key.evalVersion,
    harnessProfileVersion: key.harnessProfileVersion,
    optionsHash: key.optionsHash,
  });
}

/** Hash of options that are already normalized (every key present), for record lookups. */
export function normalizedOptionsHash(options: ModelRoutingOptions): Sha256Hex {
  return sha256Hex(canonicalJson(options));
}
