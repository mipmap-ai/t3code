import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import { botFleetKey } from "@t3tools/client-runtime/bot-fleet";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";

import {
  botCommandAccessAtom,
  botFleetAtoms,
  botFleetCatalogsAtom,
  botFleetWindowAtom,
} from "../../../state/bot-fleet";
import { useEnvironments } from "../../../state/environments";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";
import {
  botCreatableEnvironmentIds,
  botFleetEnvironments,
  scopeBotFleetCatalogs,
} from "./botFleetPresentation";

const viewerTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

/**
 * The shared Fleet view for the hosts and project in the Settings scope and the Bots window. Every
 * Bots page reads the same atom, so Fleet, Manage and Overview agree on identity, health and window.
 */
export function useBotFleet() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const { selectedIds, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const window = useAtomValue(botFleetWindowAtom);
  const setWindow = useAtomSet(botFleetWindowAtom);
  const fleetEnvironments = botFleetEnvironments(
    environments.map((entry) => ({
      environmentId: entry.environmentId,
      enabled: entry.entry.enabled,
      connected: entry.connection.phase === "connected",
    })),
    selectedIds,
    selectedProjectKey === null
      ? null
      : projectGroups.find((group) => group.key === selectedProjectKey),
  );
  const timeZone = viewerTimeZone();
  const view = useAtomValue(
    botFleetAtoms(botFleetKey({ environments: fleetEnvironments, window, timeZone })),
  );
  const environmentKey = fleetEnvironments.map((entry) => entry.environmentId).join(",");
  const catalogs = scopeBotFleetCatalogs(
    useAtomValue(botFleetCatalogsAtom(environmentKey)),
    fleetEnvironments,
  );
  const commandable = useAtomValue(botCommandAccessAtom(environmentKey));
  const byId = new Map(environments.map((entry) => [entry.environmentId, entry]));
  const unknownHost = gt`Unknown environment`;
  const hostLabel = (environmentId: EnvironmentId) => byId.get(environmentId)?.label ?? unknownHost;
  const hostKind = (environmentId: EnvironmentId) =>
    resolveEnvironmentMachineKind(byId.get(environmentId)?.serverConfig ?? null);
  const hostConnected = (environmentId: EnvironmentId) =>
    byId.get(environmentId)?.connection.phase === "connected";
  const hostOutdated = (environmentId: EnvironmentId) =>
    needsBotHostUpdate(byId.get(environmentId)?.serverConfig?.environment);
  const creatableHosts = botCreatableEnvironmentIds(fleetEnvironments, commandable).flatMap(
    (environmentId) => {
      const environment = byId.get(environmentId);
      return environment ? [environment] : [];
    },
  );
  return {
    view,
    catalogs,
    window,
    setWindow,
    hostLabel,
    hostKind,
    hostConnected,
    /** Whether this host runs a server too old to change Bots. */
    hostOutdated,
    /** Whether this host, in the Fleet scope, lets this client send Bot commands right now. */
    canCommandBots: (environmentId: EnvironmentId) => commandable.has(environmentId),
    /** Hosts a new Bot can be created on: connected, in scope and open to Bot commands. */
    creatableHosts,
    /** Whether New Bot has a host it can create on now, outdated hosts aside. */
    canCreateBot: creatableHosts.some((environment) => !hostOutdated(environment.environmentId)),
  };
}
