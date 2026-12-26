import { MODEL_SLUG_ALIASES_BY_PROVIDER } from "@t3tools/contracts/model";
import {
  MODEL_ROUTING_UNKNOWN,
  isValidGregorianDate,
  type ModelRoutingAccessMode,
  type ModelRoutingCatalogEntry,
  type ModelRoutingResolvedProviderModel,
  type ModelRoutingResolvedServedModel,
} from "@t3tools/contracts/modelRouting";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { normalizeModelSlug } from "@t3tools/shared/model";
import { BUNDLED_MODEL_MANIFEST, type ModelManifestData } from "../provider/ModelManifest.ts";

const BUILTIN_DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
type BuiltinDriver = (typeof BUILTIN_DRIVERS)[number];

const DRIVER_FAMILY: Readonly<Record<BuiltinDriver, string>> = {
  claudeAgent: "anthropic",
  codex: "openai",
  antigravity: "google",
};

const DRIVER_CAPABILITIES: Readonly<
  Record<
    BuiltinDriver,
    {
      readonly access: ReadonlyArray<ModelRoutingAccessMode>;
      readonly structuredOutput: boolean;
    }
  >
> = {
  claudeAgent: {
    access: ["read_only", "worktree_write"],
    structuredOutput: true,
  },
  codex: {
    access: ["read_only", "worktree_write"],
    structuredOutput: true,
  },
  antigravity: {
    access: ["worktree_write"],
    structuredOutput: false,
  },
};

function collectOfferedModelSlugs(
  manifest: ModelManifestData,
  driver: BuiltinDriver,
): ReadonlyArray<string> {
  const slugs = new Set<string>();
  const providerCatalog = manifest.providers?.[driver];
  if (providerCatalog) {
    for (const model of providerCatalog.models) {
      slugs.add(model.slug);
    }
  }
  const current = manifest.currentModels[driver];
  if (current) {
    for (const slug of current) {
      slugs.add(slug);
    }
  }
  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[ProviderDriverKind.make(driver)];
  if (aliases) {
    for (const target of Object.values(aliases)) {
      slugs.add(target);
    }
  }
  return [...slugs];
}

function buildBuiltinCatalogEntries(
  manifest: ModelManifestData,
): ReadonlyArray<ModelRoutingCatalogEntry> {
  const entries: Array<ModelRoutingCatalogEntry> = [];
  for (const driver of BUILTIN_DRIVERS) {
    const family = DRIVER_FAMILY[driver];
    const caps = DRIVER_CAPABILITIES[driver];
    const slugs = collectOfferedModelSlugs(manifest, driver);
    for (const slug of slugs) {
      const base: ModelRoutingCatalogEntry = {
        driverKind: driver,
        providerModelId: slug,
        canonicalModel: slug,
        family,
        harnessCapabilities: {
          access: [...caps.access],
          structuredOutput: caps.structuredOutput,
        },
        rawModelIds: [slug],
        ...(driver === "claudeAgent" ? { datedSuffixPrefix: `${slug}-` } : {}),
      };
      entries.push(base);
    }
  }
  return entries;
}

export const BUILTIN_CANONICAL_CATALOG_ENTRIES: ReadonlyArray<ModelRoutingCatalogEntry> =
  buildBuiltinCatalogEntries(BUNDLED_MODEL_MANIFEST);

function providerKey(driverKind: string, providerModelId: string): string {
  return `${driverKind}\0${providerModelId}`;
}

const EIGHT_ASCII_DIGITS = /^[0-9]{8}$/;

function matchesDatedSuffix(rawModelId: string, datedSuffixPrefix: string): boolean {
  if (!rawModelId.startsWith(datedSuffixPrefix)) return false;
  const suffix = rawModelId.slice(datedSuffixPrefix.length);
  if (!EIGHT_ASCII_DIGITS.test(suffix)) return false;
  const year = Number(suffix.slice(0, 4));
  const month = Number(suffix.slice(4, 6));
  const day = Number(suffix.slice(6, 8));
  return isValidGregorianDate(year, month, day);
}

export interface CanonicalCatalog {
  readonly entries: ReadonlyArray<ModelRoutingCatalogEntry>;
  readonly resolveProviderModel: (
    driverKind: string,
    providerModelId: string,
  ) => ModelRoutingResolvedProviderModel;
  readonly resolveServedModel: (rawModelId: string) => ModelRoutingResolvedServedModel;
}

export function createCanonicalCatalog(
  additions: ReadonlyArray<ModelRoutingCatalogEntry> = [],
  manifest: ModelManifestData = BUNDLED_MODEL_MANIFEST,
): CanonicalCatalog {
  const byProviderKey = new Map<string, ModelRoutingCatalogEntry>();
  // A fetched manifest offers models newer than this build, and must not drop ones the build knows.
  for (const entry of [
    ...BUILTIN_CANONICAL_CATALOG_ENTRIES,
    ...buildBuiltinCatalogEntries(manifest),
  ]) {
    byProviderKey.set(providerKey(entry.driverKind, entry.providerModelId), entry);
  }
  for (const addition of additions) {
    const key = providerKey(addition.driverKind, addition.providerModelId);
    const builtin = byProviderKey.get(key);
    // Mappings saved before a model was built in lack its dated-snapshot rule.
    byProviderKey.set(
      key,
      builtin?.canonicalModel === addition.canonicalModel ? { ...builtin, ...addition } : addition,
    );
  }

  const mergedEntries = [...byProviderKey.values()];

  const byRawModelId = new Map<
    string,
    { readonly canonicalModel: string; readonly family: string }
  >();
  const datedRules: Array<{
    readonly datedSuffixPrefix: string;
    readonly canonicalModel: string;
    readonly family: string;
  }> = [];

  for (const entry of mergedEntries) {
    if (entry.rawModelIds) {
      for (const rawId of entry.rawModelIds) {
        byRawModelId.set(rawId, {
          canonicalModel: entry.canonicalModel,
          family: entry.family,
        });
      }
    }
    if (entry.datedSuffixPrefix !== undefined) {
      datedRules.push({
        datedSuffixPrefix: entry.datedSuffixPrefix,
        canonicalModel: entry.canonicalModel,
        family: entry.family,
      });
    }
  }

  // Additions also override any rawModelId or datedSuffixPrefix that a non-overridden built-in declared.
  for (const addition of additions) {
    if (addition.rawModelIds) {
      for (const rawId of addition.rawModelIds) {
        byRawModelId.set(rawId, {
          canonicalModel: addition.canonicalModel,
          family: addition.family,
        });
      }
    }
  }

  // Prefer additions' dated rules before built-in dated rules.
  const orderedDatedRules = [
    ...additions.flatMap((addition) =>
      addition.datedSuffixPrefix !== undefined
        ? [
            {
              datedSuffixPrefix: addition.datedSuffixPrefix,
              canonicalModel: addition.canonicalModel,
              family: addition.family,
            },
          ]
        : [],
    ),
    ...datedRules,
  ];

  return {
    entries: mergedEntries,
    resolveProviderModel(
      driverKind: string,
      providerModelId: string,
    ): ModelRoutingResolvedProviderModel {
      const entry = byProviderKey.get(providerKey(driverKind, providerModelId));
      if (!entry) {
        return {
          mapped: false,
          canonicalModel: MODEL_ROUTING_UNKNOWN,
          family: MODEL_ROUTING_UNKNOWN,
        };
      }
      return {
        mapped: true,
        canonicalModel: entry.canonicalModel,
        family: entry.family,
        harnessCapabilities: {
          access: [...entry.harnessCapabilities.access],
          structuredOutput: entry.harnessCapabilities.structuredOutput,
        },
      };
    },
    resolveServedModel(rawModelId: string): ModelRoutingResolvedServedModel {
      const exact = byRawModelId.get(rawModelId);
      if (exact) {
        return {
          mapped: true,
          canonicalModel: exact.canonicalModel,
          family: exact.family,
        };
      }
      for (const rule of orderedDatedRules) {
        if (matchesDatedSuffix(rawModelId, rule.datedSuffixPrefix)) {
          return {
            mapped: true,
            canonicalModel: rule.canonicalModel,
            family: rule.family,
          };
        }
      }
      return {
        mapped: false,
        canonicalModel: MODEL_ROUTING_UNKNOWN,
        family: MODEL_ROUTING_UNKNOWN,
      };
    },
  };
}

/**
 * What stays the same however a vendor writes a model: `claude-5.5-opus` on Cursor and
 * `us.anthropic.claude-opus-5-5-20260921-v1:0` on Bedrock are both Opus 5.5. Words may move, numbers may not.
 */
function spelling(name: string): string {
  const parts = name
    .toLowerCase()
    .replace(/^(?:[a-z-]+\.)+/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/[@-](?:\d{8}|\d{4}-\d{2}-\d{2}|latest|default)$/, "")
    .split(/[-._]/);
  const isNumber = (part: string) => /^\d+$/.test(part);
  const words = parts.filter((part) => !isNumber(part) && part !== "claude");
  return [...words.sort(), ...parts.filter(isNumber)].join("-");
}

/** Codex Max is a model of its own, not Codex at its highest level. */
const THINKING_LEVEL =
  /(?:-(?:none|minimal|low|medium|high|xhigh|(?<!codex-)max|thinking))+(?:-fast)?$/i;

function respelled(catalog: CanonicalCatalog, name: string): string | undefined {
  for (const candidate of [name, name.replace(THINKING_LEVEL, "")]) {
    const wanted = spelling(candidate);
    const entry = catalog.entries.find(({ canonicalModel }) => spelling(canonicalModel) === wanted);
    if (entry) return entry.canonicalModel;
  }
  return undefined;
}

/**
 * The canonical names of the model a provider runs for `name`, which may be its slug, an alias or a dated
 * snapshot, with or without a vendor prefix, a `[1m]` context suffix or a hub's `(high)` thinking level.
 * More than one when the catalog lists Antigravity's older ids, which end in a level, beside the model.
 */
export function canonicalModelsNamed(
  catalog: CanonicalCatalog,
  provider: Pick<ServerProvider, "driver" | "models"> | undefined,
  name: string,
): ReadonlyArray<string> {
  const withoutSuffix = (slug: string) => slug.replace(/(?:\[[^\]]*\]|\([^)]*\))+$/, "");
  const canonical = (slug: string) => {
    const own = catalog.resolveProviderModel(provider?.driver ?? "", slug);
    const known = own.mapped ? own : catalog.resolveServedModel(slug);
    return known.mapped ? known.canonicalModel : undefined;
  };
  const alias = withoutSuffix(name).toLowerCase();
  const advertised =
    provider?.models.find(({ slug }) => slug === name) ??
    provider?.models.find(({ aliases }) => aliases?.some((known) => known.toLowerCase() === alias));
  const slug = advertised?.slug ?? normalizeModelSlug(name, provider?.driver) ?? name;
  const model = withoutSuffix(slug);
  const unprefixed = model.slice(model.lastIndexOf("/") + 1);
  const found =
    canonical(slug) ??
    canonical(model) ??
    canonical(unprefixed) ??
    respelled(catalog, unprefixed) ??
    unprefixed;
  return provider?.driver === "antigravity"
    ? [...new Set([found, found.replace(/-(?:low|medium|high)$/, "")])]
    : [found];
}
