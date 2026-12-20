import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { Settings2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import { Button, InlineButton } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsGroup } from "../SettingsGroup";
import {
  BOT_STATUS_LABELS,
  BOT_STATUS_ORDER,
  effectiveManageFilter,
  isManageFilterActive,
  matchesManageFilter,
  runningInstallations,
  EMPTY_MANAGE_FILTER,
  type BotRow,
  type BotsHost,
  type BotStatus,
  type ManageFilter,
} from "./botsFleet.logic";
import { BotHostIcons, BotStatusText } from "./BotsParts";

const ALL = "all";

/** Every logical Bot once, with explicit filters that never come from a link's target. */
export function BotsManage({
  rows,
  hosts,
  filter: storedFilter,
  onFilterChange,
  onOpenBot,
  onConfigure,
  canConfigure,
  loading,
  notices,
  nameMatchCount,
}: {
  readonly rows: readonly BotRow[];
  readonly hosts: readonly BotsHost[];
  readonly filter: ManageFilter;
  readonly onFilterChange: (filter: ManageFilter) => void;
  readonly onOpenBot: (logicalBotId: string) => void;
  readonly onConfigure: (row: BotRow) => void;
  /** Configure stays open for a kept save even when no visible installation is editable. */
  readonly canConfigure: (row: BotRow) => boolean;
  readonly loading: boolean;
  /** Load errors and host warnings, already worded. */
  readonly notices: ReactNode;
  /** Logical Bots that share a name with another identity. */
  readonly nameMatchCount: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const filter = effectiveManageFilter(storedFilter, hosts);
  const matches = rows.filter((row) => matchesManageFilter(row, filter));
  const filtered = isManageFilterActive(filter);
  const environmentFilter = hosts.find((host) => host.environmentId === filter.environmentId);

  return (
    <div className="space-y-3">
      {notices}
      <div role="search" className="flex flex-wrap items-center gap-2 px-0.5">
        <Input
          type="search"
          size="sm"
          className="min-w-40 flex-1"
          aria-label={gt`Search Bots`}
          placeholder={gt`Search Bots, environments or triggers`}
          value={filter.query}
          onChange={(event) => onFilterChange({ ...filter, query: event.target.value })}
        />
        <Select
          value={filter.status}
          onValueChange={(status) => {
            if (status !== null) onFilterChange({ ...filter, status });
          }}
        >
          <SelectTrigger size="sm" className="w-auto min-w-32" aria-label={gt`Filter by status`}>
            <SelectValue>
              {filter.status === ALL
                ? gt`All statuses`
                : messages(BOT_STATUS_LABELS[filter.status])}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={ALL} label={gt`All statuses`}>
              <T>All statuses</T>
            </SelectItem>
            {BOT_STATUS_ORDER.map((status: BotStatus) => (
              <SelectItem key={status} value={status} label={messages(BOT_STATUS_LABELS[status])}>
                {messages(BOT_STATUS_LABELS[status])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {hosts.length > 1 ? (
          <Select
            value={filter.environmentId ?? ALL}
            onValueChange={(value) => {
              if (value === null) return;
              onFilterChange({
                ...filter,
                environmentId: value === ALL ? null : (value as EnvironmentId),
              });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-36"
              aria-label={gt`Filter by environment`}
            >
              <SelectValue>
                {environmentFilter ? (
                  <span className="flex items-center gap-1.5">
                    <EnvironmentMachineIcon kind={environmentFilter.machine} className="size-4" />
                    {environmentFilter.label}
                  </span>
                ) : (
                  gt`All environments`
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={ALL} label={gt`All environments`}>
                <T>All environments</T>
              </SelectItem>
              {hosts.map((host) => (
                <SelectItem key={host.environmentId} value={host.environmentId} label={host.label}>
                  <span className="flex min-w-0 items-center gap-2">
                    <EnvironmentMachineIcon kind={host.machine} className="size-4" />
                    <span className="truncate">{host.label}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>

      {matches.length > 0 ? (
        <SettingsGroup>
          {matches.map((row) => (
            <ManageRow
              key={row.logicalBotId}
              row={row}
              onOpen={() => onOpenBot(row.logicalBotId)}
              configurable={canConfigure(row)}
              onConfigure={() => onConfigure(row)}
            />
          ))}
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          <div className="px-4 py-6 text-center text-sm text-muted-foreground" role="status">
            {loading && !filtered ? (
              <T>Loading Bots…</T>
            ) : filtered ? (
              <span className="inline-flex flex-wrap items-center justify-center gap-1">
                <T>No matching Bots.</T>
                <InlineButton onClick={() => onFilterChange(EMPTY_MANAGE_FILTER)}>
                  <T>Clear filters</T>
                </InlineButton>
              </span>
            ) : (
              <T>
                No Bots yet. Create a Bot with standing instructions, run it on demand from the
                composer, or attach triggers to wake it automatically.
              </T>
            )}
          </div>
        </SettingsGroup>
      )}

      {matches.length > 0 ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {rows.length === 1
            ? gt`1 Bot · Each Bot counts once across environments.`
            : filtered
              ? gt`${{ shown: matches.length }} of ${{ total: rows.length }} Bots · Each Bot counts once across environments.`
              : gt`${{ total: rows.length }} Bots · Each Bot counts once across environments.`}
          {nameMatchCount > 0
            ? ` ${gt`Bots that share a name but not an identity are listed separately.`}`
            : ""}
        </p>
      ) : null}
    </div>
  );
}

function ManageRow({
  row,
  configurable,
  onOpen,
  onConfigure,
}: {
  readonly row: BotRow;
  readonly configurable: boolean;
  readonly onOpen: () => void;
  readonly onConfigure: () => void;
}) {
  const gt = useGT();
  const count = row.installations.length;
  const enabled = row.installations.filter((entry) => entry.health.bot.enabled).length;
  const running = runningInstallations(row.health);
  const triggers = row.installations.flatMap((entry) =>
    entry.health.bot.enabled ? (entry.triggers ?? []).filter((task) => task.enabled) : [],
  );
  const uniqueTriggers = [...new Map(triggers.map((task) => [task.id, task])).values()];
  const where = count > 1 ? gt`${{ enabled }} of ${{ count }} enabled` : row.representative.label;
  const next =
    running.length > 0
      ? gt`Running on ${{ hosts: running.map((entry) => row.installations.find((item) => item.health === entry)?.label ?? "").join(", ") }}`
      : row.health.paused
        ? null
        : uniqueTriggers.length === 0
          ? gt`On demand`
          : uniqueTriggers.length === 1
            ? uniqueTriggers[0]!.title
            : gt`${{ count: uniqueTriggers.length }} triggers`;
  return (
    <div className="flex min-w-0 items-center gap-2 px-2 py-1.5 sm:px-2.5" data-slot="settings-row">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1.5 py-1.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <BotHostIcons installations={row.installations} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{row.name}</span>
          <span className="block truncate text-xs text-muted-foreground">
            <BotStatusText status={row.status} />
            {` · ${where}`}
            {next ? ` · ${next}` : ""}
          </span>
        </span>
      </button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={gt`Configure ${{ name: row.name }}`}
        title={configurable ? gt`Configure` : gt`No environment you can edit is connected`}
        disabled={!configurable}
        onClick={onConfigure}
      >
        <Settings2Icon className="size-4" />
      </Button>
    </div>
  );
}
