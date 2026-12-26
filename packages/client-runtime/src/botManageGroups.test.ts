import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import {
  botConfigurationHosts,
  botHostKey,
  compareBotField,
  createBotConfigurationDraft,
  editBotField,
  reviewBotConfiguration,
  saveBotConfiguration,
  type BotConfigurationPatch,
  type BotFieldLinks,
} from "./botConfiguration.ts";
import { buildBotFleet, type BotFleetView } from "./botFleet.ts";
import {
  botGroupMembers,
  botGroupsOverlap,
  groupManagedBots,
  hasUngroupedNameMatch,
  isSameNameBotGroup,
  resolveManagedBot,
} from "./botManageGroups.ts";

const decodeCatalog = Schema.decodeUnknownSync(ScheduledTaskListResult);
const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

interface Fixture {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly name?: string;
  readonly logicalBotId?: string;
  readonly instructions?: string;
  readonly description?: string;
  readonly links?: BotFieldLinks;
}

function fleet(bots: readonly Fixture[]): BotFleetView {
  return buildBotFleet(
    [envA, envB, envC].map((environmentId) => {
      const own = bots.filter((bot) => bot.environmentId === environmentId);
      return {
        environmentId,
        connected: true,
        fleet: null,
        canPatch: true,
        catalog: AsyncResult.success(
          decodeCatalog({
            tasks: [],
            bots: own.map((bot) => ({
              id: bot.id,
              name: bot.name ?? "Disk Cleanup",
              description: bot.description ?? "",
              instructions: bot.instructions ?? "Free up space",
              enabled: true,
              projectId: `project-${environmentId}`,
              modelSelection: { instanceId: `codex-${environmentId}`, model: "gpt-test" },
              runtimeMode: "approval-required",
              interactionMode: "default",
              threadMode: "new_thread",
              scheduling: "disabled",
              limitMinutes: null,
            })),
            botIdentities: own.map((bot) => ({
              botId: bot.id,
              logicalBotId: bot.logicalBotId ?? bot.id,
              revision: 4,
              fieldLinks: Object.entries(bot.links ?? {}).map(([field, linkGroupId]) => ({
                field,
                linkGroupId,
              })),
            })),
            botFeatures: { skills: true, cloud: true, configPatchVersion: 1 },
          }),
        ),
      };
    }),
    { window: "24h" },
  );
}

const diskCleanup: readonly Fixture[] = [
  { id: "cleanup-1", environmentId: envA, description: "Mini" },
  { id: "cleanup-2", environmentId: envB, instructions: "Only empty the trash" },
  { id: "cleanup-3", environmentId: envC },
];
const shown = (view: BotFleetView) =>
  groupManagedBots(view.bots).map((bot) => bot.installations.map((entry) => entry.botId));

it("edits three Disk Cleanup Bots with different ids together, writing only the changed field and no links", async () => {
  const view = fleet(diskCleanup);
  const entries = groupManagedBots(view.bots);
  expect(shown(view)).toEqual([["cleanup-1", "cleanup-2", "cleanup-3"]]);
  expect(isSameNameBotGroup(entries[0]!.logicalBotId)).toBe(true);
  expect(hasUngroupedNameMatch(entries)).toBe(false);
  // Only Manage groups them: the Fleet still counts three identities.
  expect(view.bots.map((bot) => bot.logicalBotId)).toEqual(["cleanup-1", "cleanup-2", "cleanup-3"]);

  const hosts = botConfigurationHosts(entries[0]!, view.hosts, new Map());
  expect(compareBotField(hosts, "name").differs).toBe(false);
  expect(compareBotField(hosts, "instructions").differs).toBe(true);

  const review = reviewBotConfiguration(
    editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "runtimeMode",
      "full-access",
      "keepLinks",
    ),
    hosts,
    { newGroupId: () => "unexpected-group", newOperationId: () => "operation" },
  );
  const sent: BotConfigurationPatch[] = [];
  const progress = await saveBotConfiguration(
    review,
    hosts,
    async (patch): Promise<BotConfigPatchResult> => {
      sent.push(patch);
      return {
        version: 1,
        status: "applied",
        operationId: patch.input.operationId,
        botId: patch.input.botId,
        revision: 5,
        changedFields: ["runtimeMode"],
        linkChangedFields: [],
        appliedAt: "2026-12-20T12:00:00.000Z",
        replayed: false,
      };
    },
    { newGroupId: () => "unexpected-group", newOperationId: () => "operation" },
  );
  expect(progress.complete).toBe(true);
  expect(sent).toEqual(
    diskCleanup.map(({ id, environmentId }) => ({
      environmentId,
      input: {
        version: 1,
        operationId: "operation",
        botId: id,
        expectedRevision: 4,
        set: { runtimeMode: "full-access" },
      },
    })),
  );
});

it("keeps one Bot's own links when a same-name edit also writes a separate Bot", async () => {
  const links: BotFieldLinks = { instructions: "g1", runtimeMode: "g2" };
  const view = fleet([
    { id: "linked", environmentId: envA, links },
    { id: "linked", environmentId: envB, links },
    { id: "separate", environmentId: envC, instructions: "Only empty the trash" },
  ]);
  const [entry] = groupManagedBots(view.bots);
  const hosts = botConfigurationHosts(entry!, view.hosts, new Map());
  const [a, b, c] = hosts.map(botHostKey) as [string, string, string];
  const ids = { newGroupId: () => "new-group", newOperationId: () => "operation" };
  const plan = (selected: readonly string[], value: string, live = hosts) =>
    reviewBotConfiguration(
      editBotField(createBotConfigurationDraft(live, selected), "instructions", value, "keepLinks"),
      live,
      ids,
    );
  const writes = (review: ReturnType<typeof plan>) =>
    review.patches.map(({ environmentId, input }) => [environmentId, input.set, input.links]);
  const set = { instructions: "Tidy" };
  const unlink = [{ field: "instructions", linkGroupId: null }];

  const review = plan([a, b, c], "Tidy");
  expect(writes(review)).toEqual([
    [envA, set, undefined],
    [envB, set, undefined],
    [envC, set, undefined],
  ]);

  // B's answer is lost: the retry resends only its unchanged patch, still without a link change.
  const sent: BotConfigurationPatch[] = [];
  const send = (lost?: EnvironmentId) => async (patch: BotConfigurationPatch) => {
    sent.push(patch);
    if (patch.environmentId === lost) throw new Error("Connection lost");
    return {
      version: 1,
      status: "applied",
      operationId: patch.input.operationId,
      botId: patch.input.botId,
      revision: 5,
      changedFields: ["instructions"],
      linkChangedFields: [],
      appliedAt: "2026-12-20T12:00:00.000Z",
      replayed: false,
    } satisfies BotConfigPatchResult;
  };
  const partial = await saveBotConfiguration(review, hosts, send(envB), ids);
  expect(partial.complete).toBe(false);
  const retried = await saveBotConfiguration(review, hosts, send(), ids, partial);
  expect(retried.complete).toBe(true);
  expect(sent).toEqual([...review.patches, review.patches[1]]);

  // Leaving B out diverges A from it, so that link ends; C never joins one.
  expect(writes(plan([a, c], "Tidy"))).toEqual([
    [envA, set, unlink],
    [envB, undefined, unlink],
    [envC, set, undefined],
  ]);
  // A already holds this value, so its link with B is left alone.
  expect(writes(plan([a, c], "Free up space"))).toEqual([
    [envC, { instructions: "Free up space" }, undefined],
  ]);

  // A and B stay linked when a third linked installation is left out.
  const wider = fleet([
    { id: "linked", environmentId: envA, links },
    { id: "linked", environmentId: envB, links },
    { id: "linked", environmentId: envC, links },
  ]);
  const three = botConfigurationHosts(wider.bots[0]!, wider.hosts, new Map());
  const relinked = [{ field: "instructions", linkGroupId: "new-group" }];
  expect(writes(plan(three.slice(0, 2).map(botHostKey), "Tidy", three))).toEqual([
    [envA, set, relinked],
    [envB, set, relinked],
    [envC, undefined, unlink],
  ]);

  // A link that moved after the draft started still stops the edit.
  const draft = editBotField(
    createBotConfigurationDraft(hosts, [a, b, c]),
    "instructions",
    "Tidy",
    "keepLinks",
  );
  const moved = hosts.map((host) => (botHostKey(host) === b ? { ...host, links: {} } : host));
  expect(reviewBotConfiguration(draft, moved, ids)).toMatchObject({
    ready: false,
    patches: [],
    issues: [{ kind: "drift", key: b, field: "instructions" }],
  });
});

it("keeps an open edit on the same Bots after a rename reaches only some of them", () => {
  const { logicalBotId } = groupManagedBots(fleet(diskCleanup).bots)[0]!;
  const renamed = fleet([{ ...diskCleanup[0]!, name: "Tidy" }, diskCleanup[1]!, diskCleanup[2]!]);
  expect(shown(renamed)).toEqual([["cleanup-1"], ["cleanup-2", "cleanup-3"]]);
  expect(
    resolveManagedBot(renamed.bots, logicalBotId)?.installations.map((entry) => entry.botId),
  ).toEqual(["cleanup-1", "cleanup-2", "cleanup-3"]);

  // The narrower entry still finds the wider edit it belongs to.
  const [tidy, rest] = groupManagedBots(renamed.bots);
  expect(botGroupsOverlap(logicalBotId, tidy!.logicalBotId)).toBe(true);
  expect(botGroupsOverlap(logicalBotId, rest!.logicalBotId)).toBe(true);
  expect(botGroupsOverlap(tidy!.logicalBotId, rest!.logicalBotId)).toBe(false);
  expect(resolveManagedBot(renamed.bots, "gone")).toBeUndefined();
});

it("leaves same-name Bots apart when one environment has two, and never merges other names", () => {
  const twice = fleet([...diskCleanup, { id: "cleanup-4", environmentId: envC }]);
  expect(shown(twice)).toEqual([["cleanup-1"], ["cleanup-2"], ["cleanup-3"], ["cleanup-4"]]);
  expect(hasUngroupedNameMatch(groupManagedBots(twice.bots))).toBe(true);

  const mirrors = fleet([
    { id: "scout", environmentId: envA, name: "Scout" },
    { id: "scout", environmentId: envB, name: "Ranger" },
    { id: "solo", environmentId: envC },
  ]);
  const entries = groupManagedBots(mirrors.bots);
  expect(entries.map((entry) => entry.logicalBotId)).toEqual(["scout", "solo"]);
  expect(entries).toEqual(mirrors.bots);
  expect(botGroupMembers("same-name:not json")).toEqual(["same-name:not json"]);
});
