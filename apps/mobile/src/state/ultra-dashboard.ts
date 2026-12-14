import { createUltraServerDashboardAtoms } from "@t3tools/client-runtime/state/ultra-server-dashboard";

import { connectionAtomRuntime } from "../connection/runtime";

export const ultraDashboard = createUltraServerDashboardAtoms(connectionAtomRuntime);
