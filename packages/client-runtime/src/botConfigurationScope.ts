import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ULTRA_BOT_LINKABLE_FIELDS,
  type ScheduledTaskListResult,
} from "@t3tools/contracts/scheduledTask";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  botFieldLinks,
  botHostKey,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotFieldLinks,
  type SharedBotField,
} from "./botConfiguration.ts";
import type { BotFleetAtomSources } from "./botFleet.ts";
import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import { installationKey } from "./botIdentity.ts";

/** Only where an installation is and what it links; a hidden Bot's values never leave its host. */
export interface BotScopeInstallation {
  /** `installationKey`, the same key `botHostKey` gives a visible host. */
  readonly key: string;
  readonly links: BotFieldLinks;
}

export interface BotScopeCatalog {
  readonly environmentId: EnvironmentId;
  /** Every Bot on the host, in every project; undefined while its catalog has never been read. */
  readonly installations: readonly BotScopeInstallation[] | undefined;
  /** The first read is still in flight, as opposed to failed. */
  readonly loading: boolean;
}

export type BotScopeCatalogs = readonly BotScopeCatalog[];

export type BotConfigurationScopeIssue =
  /** An installation the view hides shares this edited field's link group with a selected one. */
  | {
      readonly kind: "outside-scope";
      readonly environmentId: EnvironmentId;
      readonly field: SharedBotField;
      readonly groupId: string;
    }
  /** The host's catalog is unread, so it may hide a member of this edited field's link group. */
  | {
      readonly kind: "membership-unknown";
      readonly environmentId: EnvironmentId;
      readonly field: SharedBotField;
      readonly groupId: string;
      readonly loading: boolean;
    };

export const botConfigurationScopeKey = (environmentIds: Iterable<EnvironmentId>) =>
  JSON.stringify([...new Set(environmentIds)].sort());

function scopeCatalog(
  environmentId: EnvironmentId,
  result: AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>,
  phase: EnvironmentConnectionPhase | undefined,
): BotScopeCatalog {
  // A failed refresh keeps the last catalog it read, so known members stay known.
  const catalog = Option.getOrUndefined(AsyncResult.value(result));
  if (catalog === undefined)
    return {
      environmentId,
      installations: undefined,
      loading: AsyncResult.isInitial(result) && (phase === "connected" || phase === "connecting"),
    };
  const links = new Map(
    (catalog.botIdentities ?? []).map((identity) => [identity.botId, identity.fieldLinks]),
  );
  return {
    environmentId,
    installations: (catalog.bots ?? []).map((bot) => ({
      key: installationKey(environmentId, bot.id),
      links: botFieldLinks(links.get(bot.id)),
    })),
    loading: false,
  };
}

/**
 * Link membership on every enabled host, keyed by `botConfigurationScopeKey`. Reads only the live
 * catalogs a Fleet view already holds, never Fleet or history reads; subscribe while editing.
 */
export function createBotConfigurationScopeAtom(
  server: Pick<BotFleetAtomSources, "scheduledTasksLive">,
  connectionPhaseAtom: (id: EnvironmentId) => Atom.Atom<EnvironmentConnectionPhase | undefined>,
) {
  return Atom.family((key: string) =>
    Atom.make((get): BotScopeCatalogs =>
      (JSON.parse(key) as EnvironmentId[]).map((environmentId) =>
        scopeCatalog(
          environmentId,
          get(server.scheduledTasksLive({ environmentId, input: {} })),
          get(connectionPhaseAtom(environmentId)),
        ),
      ),
    ).pipe(Atom.withLabel(`bot-configuration-scope:${key}`)),
  );
}

/**
 * Edits a filtered view cannot review safely: an edited field whose link group, as a selected
 * installation held it at draft start or holds now, has a member outside `hosts`. The review only
 * sees `hosts`, so such an edit would silently reuse, strand or skip that member's group. Hosts
 * are the view's visible installations; catalogs must cover every enabled host.
 */
export function botConfigurationScopeIssues(
  draft: BotConfigurationDraft,
  hosts: readonly BotConfigurationHost[],
  catalogs: BotScopeCatalogs,
): readonly BotConfigurationScopeIssue[] {
  const current = new Map(hosts.map((host) => [botHostKey(host), host.links]));
  const issues = new Map<string, BotConfigurationScopeIssue>();
  const report = (issue: BotConfigurationScopeIssue) => {
    const id = JSON.stringify([issue.kind, issue.environmentId, issue.field, issue.groupId]);
    if (!issues.has(id)) issues.set(id, issue);
  };
  for (const field of ULTRA_BOT_LINKABLE_FIELDS) {
    if (!draft.edits[field]) continue;
    const groups = new Set(
      draft.selected.flatMap((key) =>
        [draft.base.get(key)?.links[field], current.get(key)?.[field]].filter(
          (group) => group !== undefined,
        ),
      ),
    );
    if (groups.size === 0) continue;
    for (const { environmentId, installations, loading } of catalogs) {
      if (installations === undefined) {
        for (const groupId of groups)
          report({ kind: "membership-unknown", environmentId, field, groupId, loading });
        continue;
      }
      for (const installation of installations) {
        const groupId = installation.links[field];
        if (current.has(installation.key) || groupId === undefined || !groups.has(groupId))
          continue;
        report({ kind: "outside-scope", environmentId, field, groupId });
      }
    }
  }
  return [...issues.values()];
}
