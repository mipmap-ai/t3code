import {
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  type UltraBot,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export type BotModelRole = "primary" | "secondary";

/** Why a run left the Bot's primary model. Reported to analytics, so it stays a closed set. */
export type BotFallbackReason =
  | "usage_limited"
  | "provider_disabled"
  | "provider_unavailable"
  | "provider_unauthenticated"
  | "model_unavailable";

export interface BotRunModel {
  readonly selection: ModelSelection;
  readonly role: BotModelRole;
  /** `null` for the primary model. */
  readonly fallbackReason: BotFallbackReason | null;
}

interface ResolveInput {
  readonly bot: Pick<UltraBot, "modelSelection" | "fallbackModelSelection" | "projectId">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings | undefined;
  readonly now: number;
  /** What an earlier attempt at the same run chose, which stands while the Bot still has it. */
  readonly captured?: Pick<BotRunModel, "role" | "fallbackReason"> | undefined;
}

/** Until a provider's first check it reports itself as not installed, with a warning. */
const isUnchecked = (provider: ServerProvider) =>
  !provider.installed && provider.status === "warning";

/** True only when a finished, complete catalog lacks the model; any doubt counts as listed. */
function isModelMissing(provider: ServerProvider, model: string) {
  if (provider.updateRequiredModels?.some(({ slug }) => slug === model)) return true;
  // ACP agents switch catalogs by option, and Antigravity accepts ids with an effort suffix.
  if (provider.driver === "acpRegistry" || provider.driver === "antigravity") return false;
  if (provider.status !== "ready" || provider.modelsIncomplete || provider.modelsRetained)
    return false;
  // Some providers list only `default` until their models have loaded.
  if (provider.models.every(({ slug }) => slug === "default")) return false;
  const lowered = model.toLowerCase();
  return ![
    ...provider.models,
    ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.models ?? []),
  ].some(
    ({ slug, aliases }) =>
      slug === model || aliases?.some((alias) => alias.toLowerCase() === lowered),
  );
}

function unusableReason(
  provider: ServerProvider | undefined,
  selection: ModelSelection,
  projectId: ProjectId,
  { settings, now }: Pick<ResolveInput, "settings" | "now">,
): BotFallbackReason | null {
  if (
    provider?.enabled === false ||
    (settings !== undefined &&
      !resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId))
  )
    return "provider_disabled";
  if (provider === undefined || !isProviderAvailable(provider)) return "provider_unavailable";
  if (provider.auth.status === "unauthenticated") return "provider_unauthenticated";
  if (isUnchecked(provider)) return null;
  if (!provider.installed || provider.status === "error" || provider.status === "disabled")
    return "provider_unavailable";
  if (isModelMissing(provider, selection.model)) return "model_unavailable";
  return exhaustedUsageWindow(provider, now, selection.model) ? "usage_limited" : null;
}

/**
 * The model a Bot run starts with. Threads fall back only when the default model is out of usage;
 * nobody watches a Bot fire, so it also leaves a primary that cannot start at all. The secondary
 * must itself be ready, otherwise the run stays on the primary and fails there, as without one.
 */
export function resolveBotRunModel(input: ResolveInput): BotRunModel {
  const { bot, providers } = input;
  const primary = { selection: bot.modelSelection, role: "primary", fallbackReason: null } as const;
  const fallback = bot.fallbackModelSelection;
  if (!fallback || input.captured?.role === "primary") return primary;
  if (input.captured) return { selection: fallback, ...input.captured };
  const find = ({ instanceId }: ModelSelection) =>
    providers.find((provider) => provider.instanceId === instanceId);
  const reason = unusableReason(find(bot.modelSelection), bot.modelSelection, bot.projectId, input);
  if (reason === null) return primary;
  const target = find(fallback);
  if (!target?.installed || unusableReason(target, fallback, bot.projectId, input) !== null)
    return primary;
  return { selection: fallback, role: "secondary", fallbackReason: reason };
}
