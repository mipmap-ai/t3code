import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot, UltraBotIdentity } from "@t3tools/contracts/scheduledTask";

export interface BotInstallation {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
}

export interface LogicalBot<T extends BotInstallation> {
  readonly logicalBotId: string;
  /** Ordered by environment id, then Bot id. At most one installation per environment. */
  readonly installations: readonly T[];
  /** Host revision per installation, keyed by `installationKey`; absent from older hosts. */
  readonly revisions: ReadonlyMap<string, number>;
}

export const installationKey = (environmentId: EnvironmentId, botId: string) =>
  `${environmentId}\0${botId}`;

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const normalizedName = (name: string) => name.trim().toLowerCase();

/**
 * Groups Bot installations by stable identity: an installation joins the logical Bot its host
 * reports, defaulting to its own id, so mirrors that reuse an id line up. Names never link
 * installations; same-name Bots with different identities are only reported as `nameMatches`.
 */
export function groupBotsByIdentity<T extends BotInstallation>(
  installations: readonly T[],
  identitiesByEnvironment: ReadonlyMap<EnvironmentId, readonly UltraBotIdentity[] | undefined>,
): {
  readonly bots: readonly LogicalBot<T>[];
  readonly nameMatches: readonly (readonly string[])[];
} {
  const revisions = new Map<string, number>();
  const groups = new Map<string, T[]>();
  const sorted = [...installations].sort(
    (left, right) =>
      compare(left.environmentId, right.environmentId) || compare(left.bot.id, right.bot.id),
  );
  for (const installation of sorted) {
    const identity = identitiesByEnvironment
      .get(installation.environmentId)
      ?.find((candidate) => candidate.botId === installation.bot.id);
    if (identity !== undefined)
      revisions.set(
        installationKey(installation.environmentId, installation.bot.id),
        identity.revision,
      );
    let logicalBotId = identity?.logicalBotId ?? installation.bot.id;
    // One host never holds two installations of one logical Bot; keep any extra apart.
    if (
      groups
        .get(logicalBotId)
        ?.some((member) => member.environmentId === installation.environmentId)
    )
      logicalBotId = installationKey(installation.environmentId, installation.bot.id);
    const group = groups.get(logicalBotId);
    if (group) group.push(installation);
    else groups.set(logicalBotId, [installation]);
  }

  const bots = [...groups.entries()]
    .sort(([left], [right]) => compare(left, right))
    .map(([logicalBotId, members]) => ({
      logicalBotId,
      installations: members,
      revisions: new Map(
        members.flatMap((member) => {
          const key = installationKey(member.environmentId, member.bot.id);
          const revision = revisions.get(key);
          return revision === undefined ? [] : [[key, revision] as const];
        }),
      ),
    }));

  const byName = new Map<string, string[]>();
  for (const bot of bots) {
    for (const name of new Set(
      bot.installations.map((member) => normalizedName(member.bot.name)),
    )) {
      if (name.length === 0) continue;
      const ids = byName.get(name);
      if (ids) ids.push(bot.logicalBotId);
      else byName.set(name, [bot.logicalBotId]);
    }
  }
  const nameMatches = [...byName.values()].filter((ids) => ids.length > 1);
  return { bots, nameMatches };
}
