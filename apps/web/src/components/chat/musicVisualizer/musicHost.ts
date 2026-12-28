import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { environmentCatalog } from "../../../connection/catalog";
import { isLoopbackHostname } from "../../../environments/primary/target";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { readPreparedConnection } from "../../../state/session";

export function selectMusicHost(
  connections: Iterable<PreparedConnection>,
): PreparedConnection | null {
  // A sandboxed desktop may not see the host's environment-id file. SSH tunnels also
  // use loopback, so only consider an unambiguous direct pairing here.
  let match: PreparedConnection | null = null;
  for (const connection of connections) {
    if (
      connection.target._tag !== "BearerConnectionTarget" ||
      !isLoopbackHostname(new URL(connection.httpBaseUrl).hostname)
    )
      continue;
    if (match) return null;
    match = connection;
  }
  return match;
}

export function readMusicHost() {
  const localId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localId !== null) return readPreparedConnection(localId);
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const connections: PreparedConnection[] = [];
  for (const [id, entry] of catalog.entries) {
    if (entry.target._tag !== "BearerConnectionTarget") continue;
    const prepared = readPreparedConnection(id);
    if (prepared) connections.push(prepared);
  }
  return selectMusicHost(connections);
}
