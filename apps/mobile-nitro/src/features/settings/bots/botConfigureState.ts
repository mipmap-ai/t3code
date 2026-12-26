import { useAtomValue } from "@effect/atom-react";
import {
  botConfigurationHosts,
  botHostKey,
  type BotConfigurationHost,
  type BotConfigurationDraft,
  type SharedBotModel,
} from "@t3tools/client-runtime/bot-configuration";
import {
  botConfigurationScopeIssues,
  botConfigurationScopeKey,
  createBotConfigurationScopeAtom,
} from "@t3tools/client-runtime/bot-configuration-scope";
import { resolveManagedBot } from "@t3tools/client-runtime/bot-manage-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { msg } from "gt-i18n";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { enabledBotEnvironments } from "./botConfigure.logic.ts";
import { buildBotFleetRows, loadingBotFleetHosts } from "./botFleetPresentation.logic.ts";
import { useBotFleet } from "./botFleetState.ts";

const scopeCatalogs = createBotConfigurationScopeAtom(
  serverEnvironment,
  environmentPresentations.connectionPhaseAtom,
);

/** Each installation host's live providers; a host whose config has not loaded is left out. */
const providersByHost = Atom.family((key: string) =>
  Atom.make((get) => {
    const providers = new Map<EnvironmentId, readonly ServerProvider[]>();
    for (const id of key === "" ? [] : (key.split("\n") as EnvironmentId[])) {
      const config = get(serverEnvironment.configValueAtom(id));
      if (config !== null) providers.set(id, config.providers);
    }
    return providers;
  }).pipe(Atom.withLabel(`nitro:bot-configure-providers:${key}`)),
);

function providerModel(
  providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
  host: BotConfigurationHost,
  model: string,
): ServerProviderModel | undefined {
  return providers
    .get(host.environmentId)
    ?.find(({ instanceId }) => instanceId === host.bot.modelSelection.instanceId)
    ?.models.find(({ slug }) => slug === model);
}

/**
 * One logical Bot's installations in the Settings scope (environments and project) as configuration
 * hosts: the only installations Configure shows, reviews or writes. Link membership is checked
 * against every enabled environment's catalog, so a linked installation the scope hides still
 * blocks the edit; only its host's label is shown, never its values.
 */
export function useBotConfiguration(logicalBotId: string) {
  const locale = useLocale();
  const m = useMessages();
  const onOff = (value: boolean) => (value ? m(msg("On")) : m(msg("Off")));
  const { view, environments } = useBotFleet();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const enabled = useMemo(() => enabledBotEnvironments(presentations), [presentations]);
  const loading = loadingBotFleetHosts(view);
  const row = useMemo(() => {
    const bot = resolveManagedBot(view.bots, logicalBotId);
    return bot && buildBotFleetRows({ ...view, bots: [bot] }, environments, locale)[0];
  }, [view, environments, locale, logicalBotId]);
  const installationIds = (row?.health.installations ?? [])
    .map((installation) => installation.environmentId)
    .toSorted()
    .join("\n");
  const providers = useAtomValue(providersByHost(installationIds));
  const catalogs = useAtomValue(scopeCatalogs(botConfigurationScopeKey(enabled.keys())));
  const labelOfEnvironment = (environmentId: EnvironmentId) =>
    enabled.get(environmentId) ?? environmentId;
  const hosts = useMemo(
    () =>
      row === undefined
        ? []
        : botConfigurationHosts(row.health, view.hosts, providers).toSorted((left, right) =>
            (enabled.get(left.environmentId) ?? left.environmentId).localeCompare(
              enabled.get(right.environmentId) ?? right.environmentId,
              locale,
            ),
          ),
    [row, view.hosts, providers, enabled, locale],
  );
  const labelOf = (key: string) => {
    const host = hosts.find((candidate) => botHostKey(candidate) === key);
    return labelOfEnvironment(host?.environmentId ?? (key.split("\0")[0] as EnvironmentId));
  };
  // platform/intlPolyfills.ts does not cover Intl.ListFormat.
  const list = (labels: readonly string[]) => labels.join(", ");
  /** Names a model, and its option choices, the way `host` lists them. */
  const modelLabel = (host: BotConfigurationHost | undefined, selection: SharedBotModel) => {
    const model = host === undefined ? undefined : providerModel(providers, host, selection.model);
    const name = model?.name ?? selection.model;
    const options = (selection.options ?? []).map(({ id, value }) => {
      const descriptor = model?.capabilities?.optionDescriptors?.find(
        (candidate) => candidate.id === id,
      );
      const choice =
        descriptor?.type === "select"
          ? descriptor.options.find((option) => option.id === value)?.label
          : undefined;
      return `${descriptor?.label ?? id}: ${choice ?? (typeof value === "boolean" ? onOff(value) : value)}`;
    });
    return [name, ...options].join(" · ");
  };
  const optionLabels = (host: BotConfigurationHost | undefined, model: string, id: string) => {
    const descriptor =
      host === undefined
        ? undefined
        : providerModel(providers, host, model)?.capabilities?.optionDescriptors?.find(
            (candidate) => candidate.id === id,
          );
    return {
      title: descriptor?.label ?? id,
      value: (value: string | boolean) =>
        typeof value === "boolean"
          ? onOff(value)
          : descriptor?.type === "select"
            ? (descriptor.options.find((option) => option.id === value)?.label ?? value)
            : value,
    };
  };
  /** Linked members no catalog here can vouch for, which the review cannot see. */
  const scopeIssues = (draft: BotConfigurationDraft) =>
    botConfigurationScopeIssues(draft, hosts, catalogs);
  return {
    row,
    hosts,
    loading,
    labelOf,
    labelOfEnvironment,
    list,
    modelLabel,
    optionLabels,
    scopeIssues,
  };
}
