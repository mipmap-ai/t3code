import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { mSource, type M } from "gt-i18n";

import { formatModelSlugName } from "@t3tools/shared/model";

import {
  botRuntimeModeLabels,
  groupBotChoices,
  type BotChoice,
  type BotChoiceGroup,
} from "./botEditor.ts";

/**
 * This device's Bot favorites and the host last chosen for each Bot, keyed by logical Bot so a
 * mirror on another host shares them. Hosts are only a preference: a remembered host that is
 * offline, removed or can't run the Bot is skipped, never sent to.
 */
export const BotPreferences = Schema.Struct({
  /** Pinned logical Bot ids, most recently pinned first. */
  pinned: Schema.Array(Schema.String),
  /** Logical Bot id → environment id of the host last chosen for it. */
  hosts: Schema.Record(Schema.String, Schema.String),
  /** Logical Bot ids whose host is never remembered, so every pick starts from the default. */
  forgetHosts: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type BotPreferences = typeof BotPreferences.Type;

export const EMPTY_BOT_PREFERENCES: BotPreferences = { pinned: [], hosts: {} };

const MAX_PINNED_BOTS = 32;
export const MAX_REMEMBERED_BOT_HOSTS = 64;

const isBotPreferences = Schema.is(BotPreferences);

/** Keeps whatever saved value is valid, so a damaged entry never blocks the composer. */
export function readBotPreferences(value: unknown): BotPreferences {
  if (isBotPreferences(value)) return value;
  if (typeof value !== "object" || value === null) return EMPTY_BOT_PREFERENCES;
  const record = value as { pinned?: unknown; hosts?: unknown; forgetHosts?: unknown };
  const pinned = Array.isArray(record.pinned)
    ? record.pinned.filter((id): id is string => typeof id === "string")
    : [];
  const hosts =
    typeof record.hosts === "object" && record.hosts !== null && !Array.isArray(record.hosts)
      ? Object.fromEntries(
          Object.entries(record.hosts).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};
  const forgetHosts = Array.isArray(record.forgetHosts)
    ? record.forgetHosts.filter((id): id is string => typeof id === "string")
    : [];
  return forgetHosts.length > 0 ? { pinned, hosts, forgetHosts } : { pinned, hosts };
}

export function isBotPinned(preferences: BotPreferences, logicalBotId: string): boolean {
  return preferences.pinned.includes(logicalBotId);
}

/**
 * The Fleet's Pinned group: pinned Bots in pin order (newest first), leaving out any already
 * listed above it. A pin whose Bot is not in the Fleet right now shows nothing.
 */
export function pinnedFleetBots<T extends { readonly logicalBotId: string }>(
  bots: readonly T[],
  preferences: BotPreferences,
  shown: ReadonlySet<string> = new Set(),
): T[] {
  const byId = new Map(bots.map((bot) => [bot.logicalBotId, bot]));
  return preferences.pinned.flatMap((id) => {
    const bot = byId.get(id);
    return bot && !shown.has(id) ? [bot] : [];
  });
}

function setBotPinned(
  preferences: BotPreferences,
  logicalBotId: string,
  pinned: boolean,
): BotPreferences {
  const rest = preferences.pinned.filter((id) => id !== logicalBotId);
  return {
    ...preferences,
    pinned: pinned ? [logicalBotId, ...rest].slice(0, MAX_PINNED_BOTS) : rest,
  };
}

export function toggleBotPin(preferences: BotPreferences, logicalBotId: string): BotPreferences {
  return setBotPinned(preferences, logicalBotId, !isBotPinned(preferences, logicalBotId));
}

/** Whether picks of this Bot's host are remembered on this device (the default). */
export function isBotHostRemembered(preferences: BotPreferences, logicalBotId: string): boolean {
  return !preferences.forgetHosts?.includes(logicalBotId);
}

/**
 * Remembers the host chosen for a Bot; the newest choice survives when the list is full. A Bot
 * whose host memory is off stays unchanged.
 */
export function rememberBotHost(
  preferences: BotPreferences,
  choice: Pick<BotChoice, "logicalBotId" | "environmentId">,
): BotPreferences {
  if (!isBotHostRemembered(preferences, choice.logicalBotId)) return preferences;
  if (preferences.hosts[choice.logicalBotId] === choice.environmentId) return preferences;
  const entries = Object.entries(preferences.hosts).filter(([id]) => id !== choice.logicalBotId);
  entries.push([choice.logicalBotId, choice.environmentId]);
  return {
    ...preferences,
    hosts: Object.fromEntries(entries.slice(-MAX_REMEMBERED_BOT_HOSTS)),
  };
}

/**
 * Turns host memory off (forgetting the remembered host) or back on (remembering `choice`, the
 * host the composer has now). Only this device's preference changes, never the saved Bot.
 */
export function setBotHostRemembered(
  preferences: BotPreferences,
  choice: Pick<BotChoice, "logicalBotId" | "environmentId">,
  remember: boolean,
): BotPreferences {
  const id = choice.logicalBotId;
  const others = (preferences.forgetHosts ?? []).filter((other) => other !== id);
  if (remember) {
    const { forgetHosts: _off, ...rest } = preferences;
    return rememberBotHost(others.length > 0 ? { ...rest, forgetHosts: others } : rest, choice);
  }
  const { [id]: _forgotten, ...hosts } = preferences.hosts;
  return {
    ...preferences,
    hosts,
    forgetHosts: [...others, id].slice(-MAX_REMEMBERED_BOT_HOSTS),
  };
}

function preferredBotHost(
  preferences: BotPreferences,
  logicalBotId: string,
): EnvironmentId | undefined {
  return preferences.hosts[logicalBotId] as EnvironmentId | undefined;
}

/** Whether a message can go to this installation now: its host lists it, with a live project. */
export function isUsableBotChoice(choice: Pick<BotChoice, "project" | "bot">): boolean {
  return !!choice.project && choice.bot.enabled;
}

/** The remembered host's installation when it can take the message, otherwise the group's pick. */
function preferredInstallation(group: BotChoiceGroup, preferences: BotPreferences): BotChoice {
  const host = preferredBotHost(preferences, group.logicalBotId);
  const remembered = group.installations.find(
    (choice) => choice.environmentId === host && isUsableBotChoice(choice),
  );
  return remembered ?? group.primary;
}

export type PreferredBotChoiceGroup = BotChoiceGroup & { readonly pinned: boolean };

/**
 * Pinned Bots first (in their existing order), and each group's primary moved to its remembered
 * host when that host can take the message. Everything else keeps `groupBotChoices` order.
 */
export function applyBotPreferences(
  groups: readonly BotChoiceGroup[],
  preferences: BotPreferences,
): PreferredBotChoiceGroup[] {
  const preferred = groups.map((group) => {
    const primary = preferredInstallation(group, preferences);
    return {
      ...group,
      primary,
      installations: [primary, ...group.installations.filter((choice) => choice !== primary)],
      pinned: isBotPinned(preferences, group.logicalBotId),
    };
  });
  return [...preferred.filter((g) => g.pinned), ...preferred.filter((g) => !g.pinned)];
}

/** `mobileBotPicker` results with pins and remembered hosts applied to its groups and matches. */
export function preferredBotPicker<
  T extends { readonly groups: readonly BotChoiceGroup[]; readonly matches: readonly BotChoice[] },
>(
  picker: T,
  preferences: BotPreferences,
): Omit<T, "groups"> & {
  readonly groups: PreferredBotChoiceGroup[];
} {
  const groups = applyBotPreferences(picker.groups, preferences);
  return { ...picker, groups, matches: groups.flatMap((group) => group.installations) };
}

/**
 * Every installation of the selected Bot, usable hosts first, for the composer chip's host
 * choice. Uses the picker's grouping, so a host never offers two installations of one Bot.
 */
export function botInstallations(
  choices: readonly BotChoice[],
  selected: Pick<BotChoice, "key"> | null | undefined,
): readonly BotChoice[] {
  if (!selected) return [];
  return (
    groupBotChoices(choices).find((group) =>
      group.installations.some((choice) => choice.key === selected.key),
    )?.installations ?? []
  );
}

/** The chip's one-line summary parts: where it runs, the model, and how much it may do alone. */
export function botChipSummary(
  choice: Pick<BotChoice, "bot" | "environment">,
  resolve: M = mSource,
) {
  return {
    host: choice.environment,
    model: formatModelSlugName(choice.bot.modelSelection.model),
    permissions: resolve(botRuntimeModeLabels[choice.bot.runtimeMode]),
  };
}

/** Below this width the chip splits into two lines, so permissions are never cut off. */
export const BOT_CHIP_ONE_LINE_MIN_WIDTH = 600;

/**
 * The chip's text: Bot and host on the first line, model and permissions on the second at phone
 * widths; one line when there is room. Each line is short enough to stay whole on a phone.
 */
export function botChipLines(
  parts: {
    readonly name: string;
    readonly host: string;
    readonly model: string;
    readonly permissions: string;
    readonly status?: string | undefined;
  },
  width: number,
): readonly string[] {
  const identity = parts.name + " · " + parts.host;
  const settings = [parts.model, parts.permissions, parts.status].filter(Boolean).join(" · ");
  return width >= BOT_CHIP_ONE_LINE_MIN_WIDTH
    ? [identity + " · " + settings]
    : [identity, settings];
}
