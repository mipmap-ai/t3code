import { isSameNameBotGroup } from "@t3tools/client-runtime/bot-manage-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  type BotRowInstallation,
  type BotsHost,
  type BotStatus,
  type ManageFilter,
} from "./botsFleet.logic";
import { InstallationRow } from "./BotOverview";
import { BotHostIcons, BotStatusText } from "./BotsParts";

const ALL = "all";

/**
 * One entry per Bot: a Bot on several environments is a parent that edits all of them, over a row
 * per environment that edits only that one. A filter keeps a matching entry whole, so the parent
 * never edits an environment it does not show.
 */
export function BotsManage({
  rows,
  hosts,
  filter: storedFilter,
  onFilterChange,
  onOpenBot,
  onConfigure,
  onEditInstallation,
  onOpenInstallation,
  canConfigure,
  loading,
  notices,
  sameNameApart,
}: {
  readonly rows: readonly BotRow[];
  readonly hosts: readonly BotsHost[];
  readonly filter: ManageFilter;
  readonly onFilterChange: (filter: ManageFilter) => void;
  readonly onOpenBot: (logicalBotId: string) => void;
  readonly onConfigure: (row: BotRow) => void;
  readonly onEditInstallation: (installation: BotRowInstallation) => void;
  /** Opens the Overview of the exact Bot that environment runs. */
  readonly onOpenInstallation: (installation: BotRowInstallation) => void;
  /** Configure stays open for a kept save even when no visible installation is editable. */
  readonly canConfigure: (row: BotRow) => boolean;
  readonly loading: boolean;
  /** Load errors and host warnings, already worded. */
  readonly notices: ReactNode;
  /** Some entries share a name but could not be matched one per environment. */
  readonly sameNameApart: boolean;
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
          {matches.map((row) =>
            row.installations.length > 1 ? (
              <ManageGroup
                key={row.logicalBotId}
                row={row}
                configurable={canConfigure(row)}
                onConfigure={() => onConfigure(row)}
                onEditInstallation={onEditInstallation}
                onOpenBot={onOpenBot}
                onOpenInstallation={onOpenInstallation}
              />
            ) : (
              <ManageRow
                key={row.logicalBotId}
                row={row}
                onOpen={() => onOpenBot(row.logicalBotId)}
                action={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Configure ${{ name: row.name }}`}
                    title={
                      canConfigure(row)
                        ? gt`Configure`
                        : gt`No environment you can edit is connected`
                    }
                    disabled={!canConfigure(row)}
                    onClick={() => onConfigure(row)}
                  >
                    <Settings2Icon className="size-4" />
                  </Button>
                }
              />
            ),
          )}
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
          {sameNameApart
            ? ` ${gt`Bots with the same name are listed separately when one environment has more than one.`}`
            : ""}
        </p>
      ) : null}
    </div>
  );
}

function OverviewButton({
  label,
  onClick,
}: {
  readonly label: string;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  return (
    <Button size="xs" variant="ghost" aria-label={label} onClick={onClick}>
      {gt({ context: "Bot page" })`Overview`}
    </Button>
  );
}

function ManageGroup({
  row,
  configurable,
  onConfigure,
  onEditInstallation,
  onOpenBot,
  onOpenInstallation,
}: {
  readonly row: BotRow;
  readonly configurable: boolean;
  readonly onConfigure: () => void;
  readonly onEditInstallation: (installation: BotRowInstallation) => void;
  readonly onOpenBot: (logicalBotId: string) => void;
  readonly onOpenInstallation: (installation: BotRowInstallation) => void;
}) {
  const gt = useGT();
  // Bots grouped by name keep an Overview each: runs, history and triggers are never combined.
  const separate = isSameNameBotGroup(row.logicalBotId);
  return (
    <div role="group" aria-label={row.name}>
      <ManageRow
        row={row}
        openLabel={
          configurable
            ? gt`Edit ${{ name: row.name }} on all ${{ count: row.installations.length }} environments`
            : undefined
        }
        onOpen={configurable ? onConfigure : undefined}
        action={
          separate ? null : (
            <OverviewButton
              label={gt`Open ${{ name: row.name }} overview`}
              onClick={() => onOpenBot(row.logicalBotId)}
            />
          )
        }
      />
      <div className="ms-6 border-s border-border/60 pb-1.5 sm:ms-7">
        {row.installations.map((entry) => (
          <div
            key={`${entry.health.environmentId}:${entry.health.botId}`}
            className="flex min-w-0 items-center gap-1 pe-2 sm:pe-2.5"
          >
            <div className="min-w-0 flex-1">
              <InstallationRow
                entry={entry}
                issues={entry.health.issues}
                name={entry.health.bot.name === row.name ? undefined : entry.health.bot.name}
                onOpen={() => onEditInstallation(entry)}
              />
            </div>
            {separate ? (
              <OverviewButton
                label={gt`Open ${{ name: entry.health.bot.name }} overview on ${{ host: entry.label }}`}
                onClick={() => onOpenInstallation(entry)}
              />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function ManageRow({
  row,
  openLabel,
  onOpen,
  action,
}: {
  readonly row: BotRow;
  readonly openLabel?: string | undefined;
  /** Absent when no environment here can be edited; the rows below say why. */
  readonly onOpen: (() => void) | undefined;
  readonly action: ReactNode;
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
        disabled={onOpen === undefined}
        aria-description={openLabel}
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1.5 py-1.5 text-left outline-none enabled:hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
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
      {action}
    </div>
  );
}
