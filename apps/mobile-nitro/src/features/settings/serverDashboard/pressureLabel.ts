import { activeCauses } from "@t3tools/client-runtime/state/ultra-server-dashboard";
import type { HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-i18n";
import type { MessageResolver } from "../../../i18n/messages.ts";

export function pressureLabel(
  m: MessageResolver,
  pressure: HostPressure | undefined,
  detail = false,
) {
  if (!pressure) return null;
  const labels = {
    disk: m(msg("Low disk space")),
    memory: m(msg("High memory pressure")),
    cpu: m(msg("CPU saturated")),
    io: m(msg("High disk I/O")),
  };
  const parts = activeCauses(pressure).map((kind) => labels[kind]);
  if (pressure.disk !== "none" && pressure.diskFreeBytes !== null) {
    parts.push(m(msg`${{ value: formatBytes(pressure.diskFreeBytes) }} free`));
    if (detail && pressure.diskRecoveryBytes != null)
      parts.push(
        m(
          msg`Free another ${{ value: formatBytes(pressure.diskRecoveryBytes) }} to clear this warning`,
        ),
      );
  }
  return parts.join(" · ") || null;
}
