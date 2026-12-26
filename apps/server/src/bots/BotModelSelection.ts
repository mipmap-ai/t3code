import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsData,
} from "@t3tools/contracts/settings";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { legacyAntigravityFamily } from "../provider/acp/AntigravityConfig.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { providerDimensions } from "../telemetry/ProviderDimensions.ts";

const BotModelRole = Schema.Literals(["primary", "secondary"]);
export type BotModelRole = typeof BotModelRole.Type;

/** Why a run left the Bot's primary model. Reported to analytics, so it stays a closed set. */
const BotFallbackReason = Schema.Literals([
  "usage_limited",
  "provider_disabled",
  "provider_unavailable",
  "provider_unauthenticated",
  "model_unavailable",
]);
export type BotFallbackReason = typeof BotFallbackReason.Type;

/** What `ultra_bot_runs.model_choice` holds. It names exact models, so it never leaves this host. */
export const BotRunModel = Schema.Struct({
  selection: ModelSelection,
  role: BotModelRole,
  /** `null` for the primary model. */
  fallbackReason: Schema.NullOr(BotFallbackReason),
});
export type BotRunModel = typeof BotRunModel.Type;

type BotModels = Pick<UltraBot, "modelSelection" | "fallbackModelSelection" | "projectId">;

interface ResolveInput {
  readonly bot: BotModels;
  /** Each lists the models it offers in the Bot's project. */
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Providers whose first check has not finished, so their status says nothing yet. */
  readonly pending: ReadonlySet<ProviderInstanceId>;
  readonly settings: ServerSettingsData | undefined;
  readonly now: number;
}

/** True only when a finished, complete catalog lacks the model; any doubt counts as listed. */
function isModelMissing(provider: ServerProvider, model: string) {
  if (provider.updateRequiredModels?.some(({ slug }) => slug === model)) return true;
  // ACP agents switch catalogs by option.
  if (provider.driver === "acpRegistry") return false;
  if (provider.status !== "ready" || provider.modelsIncomplete || provider.modelsRetained)
    return false;
  // Some providers list only `default` until their models have loaded.
  if (provider.models.every(({ slug }) => slug === "default")) return false;
  const lowered = model.toLowerCase();
  if (
    provider.models.some(
      ({ slug, aliases }) =>
        slug === model || aliases?.some((alias) => alias.toLowerCase() === lowered),
    )
  )
    return false;
  return (
    provider.driver !== "antigravity" ||
    legacyAntigravityFamily(
      provider.models.map(({ slug }) => slug),
      model,
    ) === undefined
  );
}

function unusableReason(
  provider: ServerProvider | undefined,
  selection: ModelSelection,
  projectId: ProjectId,
  { settings, pending, now }: Pick<ResolveInput, "settings" | "pending" | "now">,
): BotFallbackReason | null {
  if (
    settings !== undefined &&
    !resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId)
  )
    return "provider_disabled";
  // An unavailable driver's placeholder also reports itself disabled, which nobody chose.
  if (provider === undefined || !isProviderAvailable(provider)) return "provider_unavailable";
  if (!provider.enabled) return "provider_disabled";
  if (provider.auth.status === "unauthenticated") return "provider_unauthenticated";
  if (pending.has(provider.instanceId) && !provider.installed && provider.status === "warning")
    return null;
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
function resolveBotRunModel(input: ResolveInput): BotRunModel {
  const { bot, providers } = input;
  const primary = { selection: bot.modelSelection, role: "primary", fallbackReason: null } as const;
  const fallback = bot.fallbackModelSelection;
  if (!fallback) return primary;
  const find = ({ instanceId }: ModelSelection) =>
    providers.find((provider) => provider.instanceId === instanceId);
  const reason = unusableReason(find(bot.modelSelection), bot.modelSelection, bot.projectId, input);
  if (reason === null) return primary;
  const target = find(fallback);
  if (!target?.installed || unusableReason(target, fallback, bot.projectId, input) !== null)
    return primary;
  return { selection: fallback, role: "secondary", fallbackReason: reason };
}

const workspaceScan = (provider: ServerProvider, workspaceRoot: string | null) =>
  provider.workspaceSnapshots?.find(({ cwd }) => cwd === workspaceRoot);

/** The Bot's folder can offer models its machine-wide catalog lacks; other folders' do not count. */
const inWorkspace = (provider: ServerProvider, workspaceRoot: string | null): ServerProvider => {
  const scan = workspaceScan(provider, workspaceRoot);
  return {
    ...provider,
    models: scan?.models ?? provider.models,
    ...(scan?.modelsPending ? { modelsIncomplete: true } : {}),
  };
};

/** Picks Bot models from what this host's providers currently report. */
export const makeBotModelChooser = Effect.gen(function* () {
  const registry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const instances = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry),
  );
  const serverSettings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const getProviders = registry?.getProviders ?? Effect.succeed<ReadonlyArray<ServerProvider>>([]);

  const choose = Effect.fn("BotModelChooser.choose")(function* (
    bot: BotModels,
    workspaceRoot: string | null,
  ) {
    const picks = bot.fallbackModelSelection
      ? [bot.modelSelection, bot.fallbackModelSelection]
      : [];
    const settings = yield* (
      serverSettings?.getSettings.pipe(Effect.orElseSucceed(() => undefined)) ?? Effect.undefined
    );
    let providers = yield* getProviders;
    const pending = new Set<ProviderInstanceId>();
    for (const { instanceId, model } of picks) {
      const instance = yield* instances?.getInstance(instanceId) ?? Effect.undefined;
      if (yield* instance?.snapshot.isAwaitingFirstCheck ?? Effect.succeed(instances === undefined))
        pending.add(instanceId);
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      if (registry === undefined || workspaceRoot === null || provider === undefined) continue;
      const scan = workspaceScan(provider, workspaceRoot);
      // Folders are scanned on demand, so an unfinished scan may still add this model.
      if (
        (scan === undefined || scan.modelsPending) &&
        isModelMissing({ ...provider, models: scan?.models ?? provider.models }, model)
      )
        providers = yield* registry
          .refreshWorkspaceSnapshot({ instanceId, cwd: workspaceRoot })
          .pipe(Effect.timeoutOption("10 seconds"), Effect.map(Option.getOrElse(() => providers)));
    }
    return resolveBotRunModel({
      bot,
      providers: providers.map((provider) => inWorkspace(provider, workspaceRoot)),
      pending,
      settings,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    });
  });

  /** What telemetry says about a run's model: catalog labels and closed enums only. */
  const describe = Effect.fn("BotModelChooser.describe")(function* (
    selection: ModelSelection,
    role: BotModelRole | null,
    fallbackReason: BotFallbackReason | null,
  ) {
    const { provider, model } = providerDimensions(yield* getProviders, selection);
    return {
      provider,
      model: model ?? null,
      botModelRole: role,
      botFallbackReason: fallbackReason,
    };
  });

  /** Describes a run that was started before anything recorded why it has its model. */
  const describeStarted = Effect.fn("BotModelChooser.describeStarted")(function* (
    bot: BotModels,
    selection: ModelSelection,
    workspaceRoot: string | null,
  ) {
    if (modelSelectionsEqual(selection, bot.modelSelection))
      return yield* describe(selection, "primary", null);
    if (!bot.fallbackModelSelection || !modelSelectionsEqual(selection, bot.fallbackModelSelection))
      return yield* describe(selection, null, null);
    const { fallbackReason } = yield* choose(bot, workspaceRoot);
    return yield* describe(selection, "secondary", fallbackReason);
  });

  return { choose, describe, describeStarted };
});
