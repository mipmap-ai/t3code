import type { HostPressure, HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import { useGT } from "gt-react";
import { formatBytes } from "~/lib/formatBytes";
import { activeCauses } from "@t3tools/client-runtime/state/ultra-server-dashboard";

export function PressureDetails({
  pressure,
  level,
  detail = false,
}: {
  readonly pressure: HostPressure | null;
  readonly level: HostPressureLevel | null;
  readonly detail?: boolean;
}) {
  const gt = useGT();
  if (!level || level === "none") return null;
  const labels = {
    memory: gt`High memory pressure`,
    disk: gt`Low disk space`,
    cpu: gt`CPU saturated`,
    io: gt`High disk I/O`,
  };
  const causes = pressure ? activeCauses(pressure) : [];
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      {causes.length === 0
        ? level === "severe"
          ? gt({ context: "machine pressure level" })`Severe pressure`
          : gt({ context: "machine pressure level" })`Elevated pressure`
        : causes.map((kind) => (
            <span
              key={kind}
              className={
                pressure?.[kind] === "severe"
                  ? "text-destructive-foreground"
                  : "text-warning-foreground"
              }
            >
              {pressure?.[kind] === "severe" && (
                <>{gt({ context: "machine pressure level" })`Severe pressure`} · </>
              )}
              {labels[kind]}
              {kind === "disk" && pressure?.diskFreeBytes != null && (
                <> · {gt`${{ value: formatBytes(pressure.diskFreeBytes) }} free`}</>
              )}
              {detail && kind === "disk" && pressure?.diskRecoveryBytes != null && (
                <>
                  {" "}
                  ·{" "}
                  {gt`Free another ${{ value: formatBytes(pressure.diskRecoveryBytes) }} to clear this warning`}
                </>
              )}
            </span>
          ))}
    </span>
  );
}
