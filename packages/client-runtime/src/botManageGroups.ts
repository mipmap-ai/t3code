import {
  mergeBotHealth,
  type BotInstallationHealth,
  type LogicalBotHealth,
} from "./botFleetHealth.ts";

/**
 * Manage shows same-name Bots on different environments under one parent, so "Disk Cleanup" set up
 * separately on three machines is one entry with three rows. This is presentation only: no
 * identity, link or id changes, and the Fleet, health and history keep counting them apart.
 */

// The members are in the id, so an open edit still finds them after a save renames some of them.
const GROUP_PREFIX = "same-name:";

const groupId = (logicalBotIds: readonly string[]) =>
  `${GROUP_PREFIX}${JSON.stringify([...logicalBotIds].sort())}`;

/** The logical Bots behind a Manage entry: several for a same-name group, otherwise the id itself. */
export function botGroupMembers(id: string): readonly string[] {
  if (!id.startsWith(GROUP_PREFIX)) return [id];
  try {
    const members: unknown = JSON.parse(id.slice(GROUP_PREFIX.length));
    if (Array.isArray(members) && members.every((member) => typeof member === "string"))
      return members;
  } catch {
    // Not one of ours, so it can only be a plain id.
  }
  return [id];
}

/** Members keep separate identities, so an edit across them never adds a link between them. */
export const isSameNameBotGroup = (id: string) => botGroupMembers(id).length > 1;

export function botGroupsOverlap(left: string, right: string): boolean {
  const members = new Set(botGroupMembers(left));
  return botGroupMembers(right).some((member) => members.has(member));
}

const normalizedName = (name: string) => name.trim().toLowerCase();

function sharedName(bot: LogicalBotHealth): string | null {
  const names = new Set(bot.installations.map((entry) => normalizedName(entry.bot.name)));
  const [name] = names;
  return names.size === 1 && name ? name : null;
}

/**
 * One entry per name when its Bots sit on different environments. If one environment holds two
 * Bots of that name, nothing says which one corresponds to the others, so all of them stay apart.
 */
export function groupManagedBots(bots: readonly LogicalBotHealth[]): readonly LogicalBotHealth[] {
  const byName = new Map<string, LogicalBotHealth[]>();
  for (const bot of bots) {
    const name = sharedName(bot);
    if (name !== null) byName.set(name, [...(byName.get(name) ?? []), bot]);
  }
  const grouped = new Map<LogicalBotHealth, LogicalBotHealth | null>();
  for (const members of byName.values()) {
    const environmentIds = members.flatMap((bot) =>
      bot.installations.map((entry) => entry.environmentId),
    );
    if (members.length < 2 || new Set(environmentIds).size < environmentIds.length) continue;
    const merged = mergeBotHealth(groupId(members.map((bot) => bot.logicalBotId)), members);
    members.forEach((bot, index) => grouped.set(bot, index === 0 ? merged : null));
  }
  return bots.flatMap((bot) => {
    const entry = grouped.get(bot);
    return entry === null ? [] : [entry ?? bot];
  });
}

/** Whether entries still share a name after grouping, which Manage explains. */
export function hasUngroupedNameMatch(entries: readonly LogicalBotHealth[]): boolean {
  const seen = new Set<string>();
  for (const entry of entries) {
    const names = new Set(entry.installations.map(({ bot }) => normalizedName(bot.name)));
    for (const name of names) {
      if (seen.has(name)) return true;
      seen.add(name);
    }
  }
  return false;
}

/** The logical Bot one installation belongs to, for the pages that never combine same-name Bots. */
export const owningLogicalBotId = (
  bots: readonly LogicalBotHealth[],
  target: Pick<BotInstallationHealth, "environmentId" | "botId">,
): string | undefined =>
  bots.find((bot) =>
    bot.installations.some(
      (entry) => entry.environmentId === target.environmentId && entry.botId === target.botId,
    ),
  )?.logicalBotId;

/** A Manage entry by id, with whichever of its members the view still shows. */
export function resolveManagedBot(
  bots: readonly LogicalBotHealth[],
  id: string,
): LogicalBotHealth | undefined {
  const members = botGroupMembers(id);
  if (members.length === 1) return bots.find((bot) => bot.logicalBotId === members[0]);
  const found = bots.filter((bot) => members.includes(bot.logicalBotId));
  return found.length === 0 ? undefined : mergeBotHealth(id, found);
}
