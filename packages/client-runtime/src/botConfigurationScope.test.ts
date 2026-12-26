import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTaskListResult, UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  reviewBotConfiguration,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotFieldLinks,
  type BotFieldScope,
} from "./botConfiguration.ts";
import {
  botConfigurationScopeIssues,
  botConfigurationScopeKey,
  createBotConfigurationScopeAtom,
} from "./botConfigurationScope.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

const bot = (overrides: Partial<UltraBot> = {}): UltraBot => ({
  id: "scout",
  name: "Scout",
  description: "Watches things",
  instructions: "Watch the queue",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  ...overrides,
});

const host = (
  environmentId: EnvironmentId,
  links: BotFieldLinks = {},
  overrides: Partial<BotConfigurationHost> = {},
): BotConfigurationHost => ({
  environmentId,
  bot: bot(),
  revision: 3,
  configPatchVersion: 1,
  links,
  status: "ready",
  ...overrides,
});

const catalog = (
  bots: readonly { readonly id?: string; readonly links?: BotFieldLinks }[],
  options: { readonly identities?: boolean } = {},
): ScheduledTaskListResult => ({
  bots: bots.map(({ id = "scout" }) => bot({ id })),
  ...(options.identities === false
    ? {}
    : {
        botIdentities: bots.map(({ id = "scout", links = {} }) => ({
          botId: id,
          logicalBotId: "scout",
          revision: 3,
          fieldLinks: Object.entries(links).map(([field, linkGroupId]) => ({
            field: field as keyof BotFieldLinks,
            linkGroupId: linkGroupId!,
          })),
        })),
      }),
  tasks: [],
});

type CatalogResult = AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>;

const readScope = (results: ReadonlyMap<EnvironmentId, CatalogResult>) => {
  const atoms = createBotConfigurationScopeAtom(
    {
      scheduledTasksLive: ({ environmentId }) => Atom.make(results.get(environmentId)!),
    },
    () => Atom.make("connected" as const),
  );
  const registry = AtomRegistry.make();
  const value = registry.get(atoms(botConfigurationScopeKey(results.keys())));
  registry.dispose();
  return value;
};

const ok = (value: ScheduledTaskListResult) => AsyncResult.success(value);
const key = (environmentId: EnvironmentId, botId = "scout") =>
  botHostKey({ environmentId, bot: bot({ id: botId }) });

/** A and C share `instructions` and `limitMinutes`; the view shows only A and B. */
const linkedAC: BotFieldLinks = { instructions: "g1", limitMinutes: "g9" };
const scopedAB = () => [host(envA, linkedAC), host(envB)];
const allCatalogs = (c: CatalogResult = ok(catalog([{ links: linkedAC }]))) =>
  readScope(
    new Map([
      [envA, ok(catalog([{ links: linkedAC }]))],
      [envB, ok(catalog([{}]))],
      [envC, c],
    ]),
  );
const draftAB = (hosts: readonly BotConfigurationHost[]) =>
  createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
const ids = () => {
  let n = 0;
  return { newGroupId: () => `new-${++n}`, newOperationId: () => `op-${++n}` };
};
const editInstructions = (draft: BotConfigurationDraft, scope: BotFieldScope) =>
  editBotField(draft, "instructions", "Watch the release", scope);

describe("A and C linked, A and B in scope", () => {
  it.each(["once", "linked", "withLinked"] as const)(
    "blocks a %s edit of the shared group",
    (scope) => {
      const hosts = scopedAB();
      const draft = editInstructions(draftAB(hosts), scope);

      expect(botConfigurationScopeIssues(draft, hosts, allCatalogs())).toEqual([
        { kind: "outside-scope", environmentId: envC, field: "instructions", groupId: "g1" },
      ]);
    },
  );

  it("names the hazard the review alone cannot see", () => {
    const hosts = scopedAB();
    const review = reviewBotConfiguration(editInstructions(draftAB(hosts), "linked"), hosts, ids());

    // Without C the review reuses g1 for B, linking it to C with C's old value.
    expect(review.ready).toBe(true);
    expect(review.patches.map(({ environmentId, input }) => [environmentId, input.links])).toEqual([
      [envA, undefined],
      [envB, [{ field: "instructions", linkGroupId: "g1" }]],
    ]);
  });

  it("blocks clearing a shared clearable field", () => {
    const hosts = scopedAB();
    const draft = editBotField(draftAB(hosts), "limitMinutes", undefined, "once");

    expect(botConfigurationScopeIssues(draft, hosts, allCatalogs())).toEqual([
      { kind: "outside-scope", environmentId: envC, field: "limitMinutes", groupId: "g9" },
    ]);
  });

  it("passes once C is in scope, leaving the review to write it", () => {
    const hosts = [...scopedAB(), host(envC, linkedAC)];
    const draft = editInstructions(draftAB(hosts), "withLinked");

    expect(botConfigurationScopeIssues(draft, hosts, allCatalogs())).toEqual([]);
    expect(
      reviewBotConfiguration(draft, hosts, ids()).patches.map(({ environmentId }) => environmentId),
    ).toEqual([envA, envB, envC]);
  });

  it("passes with nothing selected", () => {
    const hosts = scopedAB();
    const draft = editInstructions(createBotConfigurationDraft(hosts, []), "linked");

    expect(botConfigurationScopeIssues(draft, hosts, allCatalogs())).toEqual([]);
  });
});

describe("exact installations", () => {
  it("counts a Bot on a visible host that a project filter hides", () => {
    const hosts = scopedAB();
    const catalogs = readScope(
      new Map([
        [envA, ok(catalog([{ links: linkedAC }, { id: "scout-docs", links: linkedAC }]))],
        [envB, ok(catalog([{}]))],
      ]),
    );

    expect(
      botConfigurationScopeIssues(editInstructions(draftAB(hosts), "once"), hosts, catalogs),
    ).toEqual([
      { kind: "outside-scope", environmentId: envA, field: "instructions", groupId: "g1" },
    ]);
  });

  it("checks both the group a selected host started in and the one it holds now", () => {
    const moved = [host(envA, { instructions: "g2" }), host(envB)];
    const draft = editInstructions(draftAB(scopedAB()), "linked");
    const catalogs = readScope(
      new Map([
        [envA, ok(catalog([{ links: { instructions: "g2" } }]))],
        [envB, ok(catalog([{}]))],
        [
          envC,
          ok(catalog([{ links: { instructions: "g2" } }, { id: "scout-x", links: linkedAC }])),
        ],
      ]),
    );

    expect(botConfigurationScopeIssues(draft, moved, catalogs)).toEqual([
      { kind: "outside-scope", environmentId: envC, field: "instructions", groupId: "g2" },
      { kind: "outside-scope", environmentId: envC, field: "instructions", groupId: "g1" },
    ]);
  });

  it("treats a host that left the view mid-edit as hidden", () => {
    const all = [...scopedAB(), host(envC, linkedAC)];
    const draft = editInstructions(draftAB(all), "linked");

    expect(botConfigurationScopeIssues(draft, scopedAB(), allCatalogs())).toEqual([
      { kind: "outside-scope", environmentId: envC, field: "instructions", groupId: "g1" },
    ]);
  });
});

describe("unrelated edits stay open", () => {
  it("ignores fields the draft does not edit", () => {
    const hosts = scopedAB();
    const draft = editBotField(draftAB(hosts), "name", "Ranger", "linked");

    expect(botConfigurationScopeIssues(draft, hosts, allCatalogs())).toEqual([]);
  });

  it("ignores hidden members of other groups and of unselected visible hosts", () => {
    const hosts = [host(envA), host(envB), host(envC, { instructions: "g3" })];
    const draft = editInstructions(draftAB(hosts), "withLinked");
    const catalogs = readScope(
      new Map([
        [envA, ok(catalog([{}, { id: "scout-docs", links: { instructions: "g3" } }]))],
        [envB, ok(catalog([{}]))],
        [envC, ok(catalog([{ links: { instructions: "g3" } }]))],
      ]),
    );

    expect(botConfigurationScopeIssues(draft, hosts, catalogs)).toEqual([]);
  });

  it("reads hidden Bots on hosts without identities as unlinked", () => {
    const hosts = scopedAB();
    const draft = editInstructions(draftAB(hosts), "linked");
    const catalogs = allCatalogs(ok(catalog([{ links: linkedAC }], { identities: false })));

    expect(botConfigurationScopeIssues(draft, hosts, catalogs)).toEqual([]);
  });

  it("does not block a visible stale member, which the review repairs later", () => {
    const hosts = [...scopedAB(), host(envC, linkedAC, { status: "offline" })];
    const draft = editInstructions(draftAB(hosts), "once");
    const lastRead = ok(catalog([{ links: linkedAC }]));
    const catalogs = allCatalogs(
      AsyncResult.failure(Cause.fail("offline"), { previousSuccess: Option.some(lastRead) }),
    );

    expect(botConfigurationScopeIssues(draft, hosts, catalogs)).toEqual([]);
    expect(reviewBotConfiguration(draft, hosts, ids()).deferred).toEqual([
      { environmentId: envC, botId: "scout", links: [{ field: "instructions", from: "g1" }] },
    ]);
  });
});

describe("unread catalogs", () => {
  it("keeps the last catalog a failed refresh read", () => {
    const hosts = scopedAB();
    const lastRead = ok(catalog([{ links: linkedAC }]));
    const catalogs = allCatalogs(
      AsyncResult.failure(Cause.fail("timeout"), { previousSuccess: Option.some(lastRead) }),
    );

    expect(
      botConfigurationScopeIssues(editInstructions(draftAB(hosts), "once"), hosts, catalogs),
    ).toEqual([
      { kind: "outside-scope", environmentId: envC, field: "instructions", groupId: "g1" },
    ]);
  });

  it.each([
    ["loading", AsyncResult.initial(true), true],
    ["failed", AsyncResult.failure<ScheduledTaskListResult, string>(Cause.fail("timeout")), false],
  ] as const)("guards existing groups while a catalog is %s", (_label, result, loading) => {
    const hosts = scopedAB();
    const draft = editInstructions(draftAB(hosts), "linked");

    expect(botConfigurationScopeIssues(draft, hosts, allCatalogs(result))).toEqual([
      {
        kind: "membership-unknown",
        environmentId: envC,
        field: "instructions",
        groupId: "g1",
        loading,
      },
    ]);
  });

  it("leaves edits that touch no existing group alone", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editInstructions(draftAB(hosts), "linked");

    expect(
      botConfigurationScopeIssues(draft, hosts, allCatalogs(AsyncResult.initial(true))),
    ).toEqual([]);
  });
});

it("follows catalog changes and reads only each host's live catalog", () => {
  const live = new Map([
    [envA, Atom.make<CatalogResult>(ok(catalog([{ links: linkedAC }])))],
    [envB, Atom.make<CatalogResult>(ok(catalog([{}])))],
    [envC, Atom.make<CatalogResult>(AsyncResult.initial(true))],
  ]);
  const asked: unknown[] = [];
  const phase = Atom.make<"connected" | "offline" | "reconnecting" | "connecting">("connected");
  const atoms = createBotConfigurationScopeAtom(
    {
      scheduledTasksLive: (target) => {
        asked.push(target);
        return live.get(target.environmentId)!;
      },
    },
    () => phase,
  );
  const registry = AtomRegistry.make();
  const scope = atoms(botConfigurationScopeKey([envC, envA, envB, envA]));
  const hosts = scopedAB();
  const draft = editInstructions(draftAB(hosts), "linked");
  const issues = () => botConfigurationScopeIssues(draft, hosts, registry.get(scope));

  expect(issues()).toMatchObject([{ kind: "membership-unknown", environmentId: envC }]);
  for (const state of ["offline", "reconnecting", "connecting", "connected"] as const) {
    registry.set(phase, state);
    expect(issues()).toMatchObject([
      {
        kind: "membership-unknown",
        environmentId: envC,
        loading: state === "connecting" || state === "connected",
      },
    ]);
  }
  registry.set(live.get(envC)!, ok(catalog([{ links: linkedAC }])));
  registry.set(phase, "offline");
  expect(issues()).toMatchObject([{ kind: "outside-scope", environmentId: envC }]);
  registry.set(live.get(envC)!, ok(catalog([{ links: { limitMinutes: "g9" } }])));
  expect(issues()).toEqual([]);

  expect(atoms(botConfigurationScopeKey([envB, envA, envC]))).toBe(scope);
  expect(new Set(asked.map((target) => JSON.stringify(target)))).toEqual(
    new Set(
      [envA, envB, envC].map((environmentId) => JSON.stringify({ environmentId, input: {} })),
    ),
  );
  registry.dispose();
});
