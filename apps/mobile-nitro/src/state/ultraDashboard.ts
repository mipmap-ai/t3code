import { createUltraServerDashboardAtoms } from "@t3tools/client-runtime/state/ultra-server-dashboard";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const ultraDashboard = createUltraServerDashboardAtoms(connectionAtomRuntime);
