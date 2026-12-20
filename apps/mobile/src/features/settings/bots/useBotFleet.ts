import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { botFleetKey } from "@t3tools/client-runtime/bot-fleet";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import { botFleetAtoms, botFleetCatalogsAtom, botFleetWindowAtom } from "../../../state/bot-fleet";
import { useEnvironments } from "../../../state/environments";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";
import { botFleetEnvironments, scopeBotFleetCatalogs } from "./botFleetPresentation";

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
  const catalogs = scopeBotFleetCatalogs(
    useAtomValue(
      botFleetCatalogsAtom(fleetEnvironments.map((entry) => entry.environmentId).join(",")),
    ),
    fleetEnvironments,
  );
  const byId = new Map(environments.map((entry) => [entry.environmentId, entry]));
  const unknownHost = gt`Unknown environment`;
  const hostLabel = (environmentId: EnvironmentId) => byId.get(environmentId)?.label ?? unknownHost;
  const hostKind = (environmentId: EnvironmentId) =>
    resolveEnvironmentMachineKind(byId.get(environmentId)?.serverConfig ?? null);
  const hostConnected = (environmentId: EnvironmentId) =>
    byId.get(environmentId)?.connection.phase === "connected";
  return {
    view,
    catalogs,
    window,
    setWindow,
    hostLabel,
    hostKind,
    hostConnected,
    /** Hosts a new Bot can be created on: connected and in scope. */
    creatableHosts: fleetEnvironments
      .filter((entry) => entry.connected)
      .flatMap((entry) => {
        const environment = byId.get(entry.environmentId);
        return environment ? [environment] : [];
      }),
  };
}
