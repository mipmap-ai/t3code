import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../../lib/utils";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import {
  BOT_STATUS_LABELS,
  BOT_STATUS_ORDER,
  BOT_STATUS_TONE,
  type BotRowInstallation,
  type BotStatus,
} from "./botsFleet.logic";

/** A Fleet card, in the same surface as a grouped Settings section. */
export function BotsPane({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      {...props}
      className={cn(
        "min-w-0 rounded-xl border border-border/60 bg-card/40 p-4 shadow-xs/5",
        className,
      )}
    />
  );
}

export function BotsPaneHeader({
  title,
  id,
  action,
}: {
  readonly title: ReactNode;
  readonly id?: string | undefined;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-3">
      <h3 id={id} className="text-sm font-semibold text-foreground">
        {title}
      </h3>
      {action ? <div className="flex shrink-0 items-center gap-1.5">{action}</div> : null}
    </div>
  );
}

export interface BotsCrumb {
  /** The page it stands for; a Bot may be named like a page. */
  readonly key: "fleet" | "manage" | "bot" | "configure" | "create";
  readonly label: string;
  readonly onSelect?: (() => void) | undefined;
}

/** Bots › Manage Bots › Name: the last crumb is the page heading, the rest go back. */
export function BotsHeader({
  crumbs,
  actions,
}: {
  readonly crumbs: readonly BotsCrumb[];
  readonly actions?: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 sm:px-4">
      <nav aria-label={gt`Bots pages`} className="min-w-0">
        <ol className="flex min-w-0 items-center gap-1 text-base">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            return (
              <li key={crumb.key} className="flex min-w-0 items-center gap-1">
                {last ? (
                  <h2
                    aria-current="page"
                    className="flex min-h-7 min-w-0 items-center truncate font-semibold text-foreground"
                  >
                    {crumb.label}
                  </h2>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={crumb.onSelect}
                      className="min-h-7 shrink-0 rounded-sm text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      {crumb.label}
                    </button>
                    <ChevronRightIcon
                      aria-hidden
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
      {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}

/** The host's machine icon before a Bot's name; several hosts stack, never more than three. */
export function BotHostIcons({
  installations,
  className,
}: {
  readonly installations: readonly Pick<BotRowInstallation, "health" | "host">[];
  readonly className?: string | undefined;
}) {
  const shown = installations.slice(0, 3);
  const extra = installations.length - shown.length;
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center text-muted-foreground",
        shown.length > 1 && "-space-x-1.5",
        className,
      )}
    >
      {shown.map((entry) => (
        <span
          key={entry.health.environmentId}
          className={cn(
            "flex size-6 items-center justify-center rounded-md border border-border/70 bg-background",
            shown.length === 1 && "border-transparent bg-transparent",
          )}
        >
          <EnvironmentMachineIcon kind={entry.host?.machine ?? "server"} className="size-4" />
        </span>
      ))}
      {extra > 0 ? <span className="ms-2.5 text-xs tabular-nums">+{extra}</span> : null}
    </span>
  );
}

export function BotStatusText({
  status,
  className,
}: {
  readonly status: BotStatus;
  readonly className?: string | undefined;
}) {
  const messages = useMessages();
  return (
    <span className={cn(BOT_STATUS_TONE[status].text, className)}>
      {messages(BOT_STATUS_LABELS[status])}
    </span>
  );
}

export function BotStatusDot({ status }: { readonly status: BotStatus }) {
  return (
    <span
      aria-hidden
      className="inline-block size-2 shrink-0 rounded-full"
      style={{ background: BOT_STATUS_TONE[status].fill }}
    />
  );
}

/** A static ring of statuses; segments come from counts, so nothing repaints. */
export function BotHealthRing({
  counts,
  total,
  label,
}: {
  readonly counts: Readonly<Record<BotStatus, number>>;
  readonly total: number;
  readonly label: ReactNode;
}) {
  const shares = BOT_STATUS_ORDER.map((status) =>
    total === 0 ? 0 : (counts[status] / total) * 100,
  );
  const segments = BOT_STATUS_ORDER.flatMap((status, index) => {
    const share = shares[index] ?? 0;
    if (share === 0) return [];
    const from = shares.slice(0, index).reduce((sum, value) => sum + value, 0);
    return [`${BOT_STATUS_TONE[status].fill} ${from}% ${from + share}%`];
  });
  return (
    <div
      aria-hidden
      className="grid aspect-square w-28 shrink-0 place-items-center rounded-full"
      style={{
        background: segments.length > 0 ? `conic-gradient(${segments.join(",")})` : "var(--border)",
      }}
    >
      <div className="flex size-[80%] flex-col items-center justify-center rounded-full bg-background leading-tight">
        {label}
      </div>
    </div>
  );
}
