import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { BotConfigPatchInput, type BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskListResult, type UltraBot } from "@t3tools/contracts/scheduledTask";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildBotFleet } from "./botFleet.ts";
import {
  botConfigurationHosts,
  botFieldLinks,
  botHostKey,
  compareBotField,
  createBotConfigurationDraft,
  editBotField,
  missingBotReviewHosts,
  resolveLinkRepair,
  reviewBotConfiguration,
  saveBotConfiguration,
  settleBotConfiguration,
  type BotConfigurationHost,
  type BotConfigurationPatch,
  type BotConfigurationReview,
  type BotFieldLinks,
} from "./botConfiguration.ts";

const decodeCatalog = Schema.decodeSync(ScheduledTaskListResult);
const decodeProvider = Schema.decodeSync(ServerProvider);

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const envD = EnvironmentId.make("env-d");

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
  options: {
    bot?: Partial<UltraBot>;
    links?: BotFieldLinks;
    revision?: number | undefined;
    configPatchVersion?: number | undefined;
    status?: BotConfigurationHost["status"];
    models?: BotConfigurationHost["models"];
  } = {},
): BotConfigurationHost => ({
  environmentId,
  bot: bot(options.bot),
  revision: "revision" in options ? options.revision : 3,
  configPatchVersion: "configPatchVersion" in options ? options.configPatchVersion : 1,
  links: options.links ?? {},
  status: options.status ?? "ready",
  models: options.models,
});

const key = (environmentId: EnvironmentId) => botHostKey({ environmentId, bot: bot() });
const ids = () => {
  let group = 0;
  let operation = 0;
  return { newGroupId: () => `group-${++group}`, newOperationId: () => `op-${++operation}` };
};
const summary = (review: BotConfigurationReview) =>
  review.patches.map(({ environmentId, input }) => [environmentId, input.set, input.links]);

describe("linked fields", () => {
  const linkedAC = () => [
    host(envA, { links: { instructions: "g1" } }),
    host(envB),
    host(envC, { links: { instructions: "g1" } }),
  ];

  it("editing A+B linked shows C's link-only change without overwriting C", () => {
    const hosts = linkedAC();
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
      "instructions",
      "Watch the queue twice",
      "linked",
    );

    const review = reviewBotConfiguration(draft, hosts, ids());

    expect(review.ready).toBe(true);
    expect(review.patches).toEqual([
      {
        environmentId: envA,
        input: {
          version: 1,
          operationId: "op-1",
          botId: "scout",
          expectedRevision: 3,
          set: { instructions: "Watch the queue twice" },
          links: [{ field: "instructions", linkGroupId: "group-1" }],
        },
      },
      {
        environmentId: envB,
        input: {
          version: 1,
          operationId: "op-2",
          botId: "scout",
          expectedRevision: 3,
          set: { instructions: "Watch the queue twice" },
          links: [{ field: "instructions", linkGroupId: "group-1" }],
        },
      },
      {
        environmentId: envC,
        input: {
          version: 1,
          operationId: "op-3",
          botId: "scout",
          expectedRevision: 3,
          links: [{ field: "instructions", linkGroupId: null }],
        },
      },
    ]);
    expect(review.hosts.find((entry) => entry.key === key(envC))).toMatchObject({
      outsideSelection: true,
      linkOnly: true,
      values: [],
    });
  });

  it("including linked hosts writes C and keeps the existing group", () => {
    const hosts = linkedAC();
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
      "instructions",
      "Watch the queue twice",
      "withLinked",
    );

    const review = reviewBotConfiguration(draft, hosts, ids());

    expect(summary(review)).toEqual([
      [envA, { instructions: "Watch the queue twice" }, undefined],
      [
        envB,
        { instructions: "Watch the queue twice" },
        [{ field: "instructions", linkGroupId: "g1" }],
      ],
      [envC, { instructions: "Watch the queue twice" }, undefined],
    ]);
    expect(review.hosts.map(({ outsideSelection }) => outsideSelection)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("applying once unlinks the selected host and dissolves the pair it leaves", () => {
    const hosts = linkedAC();
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "instructions",
      "Only here",
      "once",
    );

    expect(summary(reviewBotConfiguration(draft, hosts, ids()))).toEqual([
      [envA, { instructions: "Only here" }, [{ field: "instructions", linkGroupId: null }]],
      [envC, undefined, [{ field: "instructions", linkGroupId: null }]],
    ]);
  });

  it("never links hosts because their values match, but can link them on purpose", () => {
    const hosts = [host(envA), host(envB)];
    expect(compareBotField(hosts, "instructions")).toEqual({
      differs: false,
      values: [{ value: "Watch the queue", keys: [key(envA), key(envB)] }],
      groups: [],
    });

    const once = reviewBotConfiguration(
      editBotField(
        createBotConfigurationDraft(hosts, [key(envA)]),
        "instructions",
        "Changed",
        "once",
      ),
      hosts,
      ids(),
    );
    expect(summary(once)).toEqual([[envA, { instructions: "Changed" }, undefined]]);

    const linkOnly = reviewBotConfiguration(
      editBotField(
        createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
        "instructions",
        "Watch the queue",
        "linked",
      ),
      hosts,
      ids(),
    );
    expect(summary(linkOnly)).toEqual([
      [envA, undefined, [{ field: "instructions", linkGroupId: "group-1" }]],
      [envB, undefined, [{ field: "instructions", linkGroupId: "group-1" }]],
    ]);
    expect(linkOnly.hosts.every((entry) => entry.linkOnly && !entry.outsideSelection)).toBe(true);
  });

  it("reads links from a host's identity", () => {
    expect(
      botFieldLinks([
        { field: "name", linkGroupId: "g1" },
        { field: "modelSelection", linkGroupId: "g2" },
      ]),
    ).toEqual({ name: "g1", modelSelection: "g2" });
    expect(botFieldLinks(undefined)).toEqual({});
  });
});

describe("link drift", () => {
  it("does not expand to a host that joined the linked group after the draft opened", () => {
    const before = [host(envA, { links: { name: "g1" } }), host(envB, { links: { name: "g1" } })];
    const draft = editBotField(
      createBotConfigurationDraft(before, [key(envA)]),
      "name",
      "Scout 2",
      "withLinked",
    );
    const after = [...before, host(envC, { links: { name: "g1" } })];

    expect(reviewBotConfiguration(draft, after, ids())).toMatchObject({
      ready: false,
      patches: [],
      issues: [{ kind: "drift", key: key(envC), field: "name" }],
    });
  });

  it("blocks when a member of a touched group disappears instead of unlinking the third host", () => {
    const before = [
      host(envA, { links: { name: "g1" } }),
      host(envC, { links: { name: "g1" } }),
      host(envD, { links: { name: "g1" } }),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(before, [key(envA)]),
      "name",
      "Only here",
      "once",
    );

    expect(summary(reviewBotConfiguration(draft, before, ids()))).toEqual([
      [envA, { name: "Only here" }, [{ field: "name", linkGroupId: null }]],
    ]);

    const review = reviewBotConfiguration(draft, before.slice(0, 2), ids());
    expect(review).toMatchObject({
      ready: false,
      patches: [],
      issues: [{ kind: "missing", key: key(envD) }],
    });
  });

  it("blocks when the survivor's own link changed since the draft", () => {
    const before = [host(envA, { links: { name: "g1" } }), host(envC, { links: { name: "g1" } })];
    const draft = editBotField(
      createBotConfigurationDraft(before, [key(envA)]),
      "name",
      "Only here",
      "once",
    );
    const after = [
      host(envA, { links: { name: "g1" } }),
      host(envC, { links: { name: "g1" } }),
      host(envD, { links: { name: "g1" } }),
    ];

    expect(reviewBotConfiguration(draft, after, ids()).issues).toEqual([
      { kind: "drift", key: key(envD), field: "name" },
    ]);
  });

  it("rebases over link changes in groups the edit does not touch", () => {
    const before = [host(envA), host(envB), host(envC)];
    const draft = editBotField(
      createBotConfigurationDraft(before, [key(envA)]),
      "name",
      "Only here",
      "once",
    );
    const after = [
      host(envA, { links: { scheduling: "g9" } }),
      host(envB, { links: { name: "g2" } }),
      host(envC, { links: { name: "g2" } }),
    ];

    expect(reviewBotConfiguration(draft, after, ids())).toMatchObject({
      ready: true,
      patches: [{ environmentId: envA, input: { set: { name: "Only here" } } }],
    });
  });
});

describe("patch shape", () => {
  it("sends explicit sets and clears and omits values a host already has", () => {
    const hosts = [
      host(envA, { bot: { limitMinutes: 30 } }),
      host(envB, { bot: { notifications: "all", description: "" } }),
    ];
    let draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    draft = editBotField(draft, "limitMinutes", undefined, "once");
    draft = editBotField(draft, "notifications", "all", "once");
    draft = editBotField(draft, "description", "", "once");

    const review = reviewBotConfiguration(draft, hosts, ids());

    expect(review.patches.map(({ input }) => [input.botId, input.set, input.clear])).toEqual([
      ["scout", { description: "", notifications: "all" }, ["limitMinutes"]],
    ]);
  });

  it("rejects clearing a required field", () => {
    const hosts = [host(envA)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "name",
      " ",
      "once",
    );
    expect(reviewBotConfiguration(draft, hosts, ids())).toMatchObject({
      ready: false,
      issues: [{ kind: "required", field: "name" }],
      patches: [],
    });
  });

  it("writes the model with each host's own provider instance and leaves local settings alone", () => {
    const models = [{ model: "gpt-next", options: [{ id: "effort", values: ["low", "high"] }] }];
    const hosts = [
      host(envA, { bot: { skills: ["local-skill"], mcpTool: { enabled: true } }, models }),
      host(envB, {
        bot: {
          projectId: ProjectId.make("other"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex-work"), model: "gpt-test" },
        },
        models,
      }),
    ];
    let draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    draft = editBotField(
      draft,
      "modelSelection",
      { model: "gpt-next", options: [{ id: "effort", value: "high" }] },
      "linked",
    );
    draft = {
      ...draft,
      edits: { ...draft.edits, projectId: { value: "x", scope: "once" } } as typeof draft.edits,
    };

    const review = reviewBotConfiguration(draft, hosts, ids());

    expect(review.ready).toBe(true);
    expect(review.patches.map(({ input }) => input.set)).toEqual([
      {
        modelSelection: {
          instanceId: "codex",
          model: "gpt-next",
          options: [{ id: "effort", value: "high" }],
        },
      },
      {
        modelSelection: {
          instanceId: "codex-work",
          model: "gpt-next",
          options: [{ id: "effort", value: "high" }],
        },
      },
    ]);
    expect(review.patches.every(({ input }) => input.clear === undefined)).toBe(true);
  });

  it("blocks a model or option a host's provider does not offer", () => {
    const hosts = [
      host(envA, { models: [{ model: "gpt-next", options: [{ id: "effort", values: ["low"] }] }] }),
      host(envB, { models: [{ model: "gpt-test" }] }),
      host(envC),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB), key(envC)]),
      "modelSelection",
      { model: "gpt-next", options: [{ id: "effort", value: "high" }] },
      "once",
    );

    expect(reviewBotConfiguration(draft, hosts, ids())).toMatchObject({
      ready: false,
      patches: [],
      issues: [
        { kind: "option-unavailable", key: key(envA), optionId: "effort" },
        { kind: "model-unavailable", key: key(envB) },
        { kind: "model-unverified", key: key(envC) },
      ],
    });
  });

  it("produces patches that round-trip through the wire contract", () => {
    const models = [{ model: "gpt-next" }];
    const hosts = [
      host(envA, { bot: { limitMinutes: 10 }, links: { scheduling: "g1" }, models }),
      host(envB, { models }),
      host(envC, { links: { scheduling: "g1" } }),
    ];
    let draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    draft = editBotField(draft, "modelSelection", { model: "gpt-next" }, "linked");
    draft = editBotField(draft, "limitMinutes", undefined, "once");
    draft = editBotField(draft, "scheduling", "self", "linked");
    draft = editBotField(draft, "autoSettle", false, "once");

    const review = reviewBotConfiguration(draft, hosts, ids());
    expect(review.ready).toBe(true);
    expect(review.patches).toHaveLength(3);

    const decode = Schema.decodeUnknownSync(BotConfigPatchInput);
    const encode = Schema.encodeSync(BotConfigPatchInput);
    for (const { input } of review.patches) expect(decode(encode(input))).toEqual(input);
  });
});

describe("host availability and drift", () => {
  it("blocks unreachable written hosts and defers link repairs on hosts outside the edit", () => {
    const hosts = [
      host(envA, { links: { scheduling: "g1" } }),
      host(envB, { status: "denied" }),
      host(envC, { links: { scheduling: "g1" }, status: "offline" }),
    ];
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);

    expect(
      reviewBotConfiguration(editBotField(draft, "scheduling", "self", "linked"), hosts, ids())
        .issues,
    ).toEqual([{ kind: "denied", key: key(envB) }]);

    const onlyA = { ...editBotField(draft, "scheduling", "self", "once"), selected: [key(envA)] };
    const review = reviewBotConfiguration(onlyA, hosts, ids());
    expect(review.ready).toBe(true);
    expect(review.patches.map((patch) => patch.environmentId)).toEqual([envA]);
    expect(review.deferred).toEqual([
      { environmentId: envC, botId: "scout", links: [{ field: "scheduling", from: "g1" }] },
    ]);
  });

  it("refuses hosts that cannot take patches and selections that disappeared", () => {
    const hosts = [
      host(envA, { revision: undefined }),
      host(envC, { configPatchVersion: undefined }),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB), key(envC)]),
      "scheduling",
      "self",
      "once",
    );
    expect(reviewBotConfiguration(draft, hosts, ids()).issues).toEqual([
      { kind: "missing", key: key(envB) },
      { kind: "unsupported", key: key(envA) },
      { kind: "unsupported", key: key(envC) },
    ]);
  });

  it("flags a field edited elsewhere but rebases over unrelated changes", () => {
    const before = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(before, [key(envA), key(envB)]),
      "instructions",
      "Mine",
      "once",
    );
    const after = [
      host(envA, { bot: { instructions: "Theirs" }, revision: 4 }),
      host(envB, { bot: { enabled: false }, revision: 5 }),
    ];

    const review = reviewBotConfiguration(draft, after, ids());

    expect(review.issues).toEqual([{ kind: "drift", key: key(envA), field: "instructions" }]);
    const rebased = reviewBotConfiguration({ ...draft, selected: [key(envB)] }, after, ids());
    expect(rebased.patches).toMatchObject([
      { environmentId: envB, input: { expectedRevision: 5 } },
    ]);
  });
});

describe("settling results", () => {
  const applied = (operationId: string, revision: number): BotConfigPatchResult => ({
    status: "applied",
    version: 1,
    operationId,
    botId: "scout",
    revision,
    changedFields: ["scheduling"],
    linkChangedFields: [],
    appliedAt: "2026-12-20T00:00:00.000Z",
    replayed: false,
  });

  it("retries unreached hosts with the same operation and sends conflicts back to review", () => {
    const hosts = [host(envA), host(envB), host(envC), host(envD)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "scheduling",
      "self",
      "linked",
    );
    const review = reviewBotConfiguration(draft, hosts, ids());

    const settled = settleBotConfiguration(
      review,
      new Map<string, BotConfigPatchResult>([
        [key(envA), applied("op-1", 4)],
        [
          key(envB),
          {
            status: "conflict",
            version: 1,
            operationId: "op-2",
            botId: "scout",
            expectedRevision: 3,
            currentRevision: 4,
          },
        ],
        [key(envD), applied("op-stale", 4)],
      ]),
    );

    expect(settled).toMatchObject({
      complete: false,
      applied: [key(envA)],
      needsReview: [key(envB)],
      retry: [review.patches[2], review.patches[3]],
    });
    expect(settled.retry.map(({ input }) => input.operationId)).toEqual(["op-3", "op-4"]);
  });

  it("completes only a ready review whose patches applied with this Bot's receipts", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "scheduling",
      "self",
      "once",
    );
    const review = reviewBotConfiguration(draft, hosts, ids());
    expect(
      settleBotConfiguration(
        review,
        new Map([
          [key(envA), applied("op-1", 4)],
          [key(envB), applied("op-2", 4)],
        ]),
      ),
    ).toMatchObject({ complete: true, applied: [key(envA), key(envB)], retry: [] });

    const otherBot = { ...applied("op-2", 4), botId: "other" };
    const settled = settleBotConfiguration(
      review,
      new Map([
        [key(envA), applied("op-1", 4)],
        [key(envB), otherBot],
      ]),
    );
    expect(settled).toMatchObject({ complete: false, applied: [key(envA)], needsReview: [] });
    expect(settled.retry).toEqual([review.patches[1]]);
    expect(settled.retry[0]!.input.operationId).toBe("op-2");
  });

  it("never completes a blocked review", () => {
    const hosts = [host(envA, { status: "offline" })];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "scheduling",
      "self",
      "once",
    );
    const review = reviewBotConfiguration(draft, hosts, ids());
    expect(review).toMatchObject({ ready: false, patches: [], deferred: [] });
    expect(settleBotConfiguration(review, new Map())).toMatchObject({
      complete: false,
      applied: [],
      retry: [],
    });
  });

  it("only resolves a link repair against its own installation", () => {
    const repair = {
      environmentId: envC,
      botId: "scout",
      links: [{ field: "name" as const, from: "g1" }],
    };
    const next = ids();
    const holding = { links: { name: "g1" } };
    expect(resolveLinkRepair(repair, host(envB, holding), next.newOperationId)).toEqual({
      status: "waiting",
    });
    expect(resolveLinkRepair(repair, host(envB), next.newOperationId)).toEqual({
      status: "waiting",
    });
    expect(
      resolveLinkRepair(
        repair,
        host(envC, { ...holding, bot: { id: "other" } }),
        next.newOperationId,
      ),
    ).toEqual({ status: "waiting" });
    expect(resolveLinkRepair(repair, host(envC, holding), next.newOperationId)).toMatchObject({
      status: "send",
      patch: { environmentId: envC, input: { operationId: "op-1", botId: "scout" } },
    });
  });

  it("is not complete while a link repair is deferred, and sends it once the host is back", () => {
    const hosts = [
      host(envA, { links: { name: "g1" } }),
      host(envC, { links: { name: "g1" }, status: "offline" }),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "name",
      "Only here",
      "once",
    );
    const review = reviewBotConfiguration(draft, hosts, ids());

    const settled = settleBotConfiguration(review, new Map([[key(envA), applied("op-1", 4)]]));
    expect(settled).toMatchObject({ complete: false, applied: [key(envA)], retry: [] });

    const [repair] = settled.deferred;
    const next = ids();
    expect(resolveLinkRepair(repair!, hosts[1]!, next.newOperationId)).toEqual({
      status: "waiting",
    });
    expect(
      resolveLinkRepair(
        repair!,
        host(envC, { links: { name: "g1" }, revision: 7 }),
        next.newOperationId,
      ),
    ).toEqual({
      status: "send",
      patch: {
        environmentId: envC,
        input: {
          version: 1,
          operationId: "op-1",
          botId: "scout",
          expectedRevision: 7,
          links: [{ field: "name", linkGroupId: null }],
        },
      },
    });
    expect(resolveLinkRepair(repair!, host(envC), next.newOperationId)).toEqual({
      status: "done",
    });
  });
});

/**
 * Hosts that apply patches the way the server does: a repeated operation returns its stored
 * receipt, a stale revision conflicts, and `lose` drops the reply after writing.
 */
function fakeHosts(initial: readonly BotConfigurationHost[]) {
  const state = new Map(initial.map((entry) => [botHostKey(entry), entry]));
  const receipts = new Map<string, BotConfigPatchResult>();
  const lose = new Set<string>();
  const sent: BotConfigurationPatch[] = [];
  const send = vi.fn(async (patch: BotConfigurationPatch): Promise<BotConfigPatchResult> => {
    sent.push(patch);
    const { input } = patch;
    const k = botHostKey({ environmentId: patch.environmentId, bot: bot({ id: input.botId }) });
    const stored = receipts.get(input.operationId);
    if (stored?.status === "applied") return { ...stored, replayed: true };
    const current = state.get(k)!;
    if (current.revision !== input.expectedRevision)
      return {
        status: "conflict",
        version: 1,
        operationId: input.operationId,
        botId: input.botId,
        expectedRevision: input.expectedRevision,
        currentRevision: current.revision!,
      };
    const links: Record<string, string | undefined> = { ...current.links };
    for (const { field, linkGroupId } of input.links ?? []) links[field] = linkGroupId ?? undefined;
    const revision = current.revision! + 1;
    state.set(k, {
      ...current,
      revision,
      bot: { ...current.bot, ...(input.set as Partial<UltraBot>) },
      links: Object.fromEntries(Object.entries(links).filter(([, group]) => group !== undefined)),
    });
    const receipt: BotConfigPatchResult = {
      status: "applied",
      version: 1,
      operationId: input.operationId,
      botId: input.botId,
      revision,
      changedFields: Object.keys(input.set ?? {}),
      linkChangedFields: (input.links ?? []).map(({ field }) => field),
      appliedAt: "2026-12-20T00:00:00.000Z",
      replayed: false,
    };
    receipts.set(input.operationId, receipt);
    if (lose.has(k)) {
      lose.delete(k);
      throw new Error("connection lost");
    }
    return receipt;
  });
  return {
    send,
    sent,
    lose: (environmentId: EnvironmentId) => lose.add(key(environmentId)),
    live: () => [...state.values()],
  };
}

const repairIds = () => {
  let operation = 0;
  return { newGroupId: () => "unused", newOperationId: () => `repair-${++operation}` };
};

describe("saving", () => {
  const editAll = (hosts: readonly BotConfigurationHost[], scope: "once" | "linked" = "once") =>
    reviewBotConfiguration(
      editBotField(
        createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
        "scheduling",
        "self",
        scope,
      ),
      hosts,
      ids(),
    );

  it("resends a lost reply unchanged and never resends an applied patch", async () => {
    const hosts = [host(envA), host(envB)];
    const server = fakeHosts(hosts);
    const review = editAll(hosts);
    server.lose(envB);

    const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
    expect(first).toMatchObject({ complete: false, applied: [key(envA)], needsReview: [] });
    expect(first.retry).toEqual([review.patches[1]]);

    // The client has not seen B's new revision yet; the replay still answers with its receipt.
    const second = await saveBotConfiguration(review, hosts, server.send, repairIds(), first);
    expect(server.sent.map(({ input }) => input.operationId)).toEqual(["op-1", "op-2", "op-2"]);
    expect(second).toMatchObject({ complete: true, applied: [key(envA), key(envB)], retry: [] });
    expect(second.results.get(key(envB))).toMatchObject({ status: "applied", replayed: true });

    const third = await saveBotConfiguration(
      review,
      server.live(),
      server.send,
      repairIds(),
      second,
    );
    expect(server.send).toHaveBeenCalledTimes(3);
    expect(third.complete).toBe(true);
  });

  it("sends nothing more after a conflict until the edit is reviewed again", async () => {
    const hosts = [host(envA), host(envB), host(envC)];
    const server = fakeHosts([host(envA, { revision: 4 }), host(envB), host(envC)]);
    server.lose(envC);
    const review = editAll(hosts);

    const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
    expect(first).toMatchObject({
      complete: false,
      applied: [key(envB)],
      needsReview: [key(envA)],
      retry: [review.patches[2]],
    });

    const second = await saveBotConfiguration(review, hosts, server.send, repairIds(), first);
    expect(server.send).toHaveBeenCalledTimes(3);
    expect(second).toMatchObject({ complete: false, needsReview: [key(envA)] });
  });

  it("skips present destinations no longer reachable or permitted", async () => {
    const hosts = [host(envA), host(envB), host(envC), host(envD)];
    const review = editAll(hosts);
    const server = fakeHosts(hosts);
    const live = [
      host(envA, { status: "denied" }),
      host(envB, { configPatchVersion: 0 }),
      host(envC, { status: "stale" }),
      host(envD, { status: "offline" }),
    ];

    const progress = await saveBotConfiguration(review, live, server.send, repairIds());
    expect(server.send).not.toHaveBeenCalled();
    expect(progress).toMatchObject({ complete: false, applied: [], needsReview: [] });
    expect(progress.retry).toEqual(review.patches);

    const back = await saveBotConfiguration(review, hosts, server.send, repairIds(), progress);
    expect(back.complete).toBe(true);
    expect(server.sent).toEqual(review.patches);
  });

  it("sends nothing while a reviewed installation is replaced, and resumes if it returns", async () => {
    const hosts = [host(envA), host(envB)];
    const review = editAll(hosts);
    const server = fakeHosts(hosts);
    const replaced = [hosts[0]!, host(envB, { bot: { id: "replacement" } })];

    const held = await saveBotConfiguration(review, replaced, server.send, repairIds());
    expect(server.send).not.toHaveBeenCalled();
    expect(held).toMatchObject({ complete: false, applied: [], needsReview: [key(envB)] });
    expect(held.retry).toEqual(review.patches);

    const back = await saveBotConfiguration(review, hosts, server.send, repairIds(), held);
    expect(back).toMatchObject({ complete: true, needsReview: [] });
    expect(server.sent).toEqual(review.patches);
  });

  it("holds every send while an unlinked target is gone after a lost reply", async () => {
    const hosts = [host(envA), host(envB), host(envC)];
    const review = editAll(hosts);
    const server = fakeHosts(hosts);
    server.lose(envB);

    const first = await saveBotConfiguration(
      review,
      [hosts[0]!, hosts[1]!, host(envC, { status: "offline" })],
      server.send,
      repairIds(),
    );
    expect(first).toMatchObject({ applied: [key(envA)], needsReview: [] });
    expect(first.retry).toEqual(review.patches.slice(1));

    const applied = server.live()[0]!;
    const held = await saveBotConfiguration(
      review,
      [applied, hosts[2]!],
      server.send,
      repairIds(),
      first,
    );
    expect(server.send).toHaveBeenCalledTimes(2);
    expect(held).toMatchObject({
      complete: false,
      applied: [key(envA)],
      needsReview: [key(envB)],
    });
    expect(held.retry).toEqual(review.patches.slice(1));

    // The client has not seen B's new revision; the same operation answers with its receipt.
    const back = await saveBotConfiguration(
      review,
      [applied, ...hosts.slice(1)],
      server.send,
      repairIds(),
      held,
    );
    expect(server.sent.map(({ input }) => input.operationId)).toEqual([
      "op-1",
      "op-2",
      "op-2",
      "op-3",
    ]);
    expect(back).toMatchObject({ complete: true, needsReview: [], retry: [] });
  });

  describe("missing destinations", () => {
    it("names an unanswered destination that left view, and clears once it is back", async () => {
      const hosts = [host(envA), host(envB), host(envC)];
      const review = editAll(hosts);
      const server = fakeHosts(hosts);
      expect(missingBotReviewHosts(review, null, hosts)).toEqual([]);
      expect(missingBotReviewHosts(review, null, hosts.slice(0, 2))).toEqual([key(envC)]);

      server.lose(envB);
      const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
      const applied = server.live()[0]!;
      // A applied and left, B's receipt was lost and it left too, C answered and left.
      expect(missingBotReviewHosts(review, first, [])).toEqual([key(envB)]);
      expect(missingBotReviewHosts(review, first, [applied, hosts[1]!])).toEqual([]);

      const back = await saveBotConfiguration(
        review,
        [applied, ...hosts.slice(1)],
        server.send,
        repairIds(),
        first,
      );
      expect(server.sent.map(({ input }) => input.operationId)).toEqual([
        "op-1",
        "op-2",
        "op-3",
        "op-2",
      ]);
      expect(back).toMatchObject({ complete: true, needsReview: [] });
    });

    it("counts a replaced Bot as missing until its exact installation returns", () => {
      const hosts = [host(envA), host(envB)];
      const review = editAll(hosts);
      const replaced = [hosts[0]!, host(envB, { bot: { id: "replacement" } })];
      expect(missingBotReviewHosts(review, null, replaced)).toEqual([key(envB)]);
      expect(missingBotReviewHosts(review, null, hosts)).toEqual([]);
    });

    it("leaves a conflict or rejection to review rather than calling it missing", async () => {
      const hosts = [host(envA), host(envB)];
      const review = editAll(hosts);
      const server = fakeHosts([host(envA, { revision: 4 }), host(envB)]);
      const progress = await saveBotConfiguration(review, hosts, server.send, repairIds());
      expect(progress.needsReview).toEqual([key(envA)]);
      expect(missingBotReviewHosts(review, progress, [])).toEqual([]);
    });

    it("includes an owed link repair and ignores another review's progress", async () => {
      const hosts = [
        host(envA, { links: { name: "g1" } }),
        host(envC, { links: { name: "g1" }, status: "offline" }),
      ];
      const draft = editBotField(
        createBotConfigurationDraft(hosts, [key(envA)]),
        "name",
        "Only here",
        "once",
      );
      const review = reviewBotConfiguration(draft, hosts, ids());
      const server = fakeHosts(hosts);
      const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
      expect(missingBotReviewHosts(review, first, [server.live()[0]!])).toEqual([key(envC)]);

      const other = reviewBotConfiguration(draft, hosts, ids());
      expect(missingBotReviewHosts(other, first, [])).toEqual([key(envA), key(envC)]);
    });

    describe("absent members of a touched link group", () => {
      // A and C share g1; A+B apply once, so C is left alone in g1 and owes a deferred unlink.
      const setup = (options: { serverB?: number } = {}) => {
        const hosts = [
          host(envA, { links: { instructions: "g1" } }),
          host(envB),
          host(envC, { links: { instructions: "g1" }, status: "offline" }),
          host(envD, { links: { instructions: "g2" } }),
        ];
        const review = reviewBotConfiguration(
          editBotField(
            createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
            "instructions",
            "Watch the queue twice",
            "once",
          ),
          hosts,
          ids(),
        );
        expect(review.ready).toBe(true);
        expect(review.deferred.map(({ environmentId }) => environmentId)).toEqual([envC]);
        const server = fakeHosts([
          hosts[0]!,
          host(envB, { revision: options.serverB ?? 3 }),
          host(envC, { links: { instructions: "g1" } }),
          hosts[3]!,
        ]);
        const live = (environmentId: EnvironmentId) =>
          server.live().find((entry) => entry.environmentId === environmentId)!;
        return { hosts, review, server, live };
      };

      it("names an applied host hidden by a scope change until it is back, then repairs only C", async () => {
        const { hosts, review, server, live } = setup();
        const repair = repairIds();
        const first = await saveBotConfiguration(review, hosts, server.send, repair);
        expect(first).toMatchObject({ applied: [key(envA), key(envB)], retry: [] });
        expect(first.deferred).toEqual(review.deferred);

        const narrowed = [live(envB), live(envC)];
        expect(missingBotReviewHosts(review, first, narrowed)).toEqual([key(envA)]);
        // Saving anyway still sends nothing, and keeps the repair for when A returns.
        const held = await saveBotConfiguration(review, narrowed, server.send, repair, first);
        expect(held).toMatchObject({ complete: false, needsReview: [key(envA)] });
        expect(held.deferred).toEqual(review.deferred);
        expect(missingBotReviewHosts(review, held, narrowed)).toEqual([key(envA)]);

        const restored = [live(envA), live(envB), live(envC), live(envD)];
        expect(missingBotReviewHosts(review, held, restored)).toEqual([]);
        const done = await saveBotConfiguration(review, restored, server.send, repair, held);
        expect(
          server.sent.map(({ environmentId, input }) => [environmentId, input.operationId]),
        ).toEqual([
          [envA, "op-1"],
          [envB, "op-2"],
          [envC, "repair-1"],
        ]);
        expect(server.sent[2]!.input).toMatchObject({
          links: [{ field: "instructions", linkGroupId: null }],
        });
        expect(done).toMatchObject({ complete: true, needsReview: [], deferred: [] });
        expect(live(envC).links).toEqual({});
      });

      it("keeps a lost reply's operation while the hidden host is named", async () => {
        const { hosts, review, server, live } = setup();
        const repair = repairIds();
        server.lose(envB);
        const first = await saveBotConfiguration(review, hosts, server.send, repair);
        expect(first.retry).toEqual([review.patches[1]]);

        expect(missingBotReviewHosts(review, first, [hosts[1]!, live(envC)])).toEqual([key(envA)]);

        // The client has not seen B's new revision; the same operation answers with its receipt.
        const restored = [live(envA), hosts[1]!, live(envC)];
        expect(missingBotReviewHosts(review, first, restored)).toEqual([]);
        const second = await saveBotConfiguration(review, restored, server.send, repair, first);
        expect(server.sent.map(({ input }) => input.operationId)).toEqual([
          "op-1",
          "op-2",
          "op-2",
          "repair-1",
        ]);
        expect(second).toMatchObject({ complete: true, needsReview: [] });
      });

      it("ignores absent hosts outside touched groups and repairs C without them", async () => {
        const { hosts, review, server, live } = setup();
        const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
        // B applied unlinked, D is linked only in a group the edit leaves alone.
        const narrowed = [live(envA), live(envC)];
        expect(missingBotReviewHosts(review, first, narrowed)).toEqual([]);

        const done = await saveBotConfiguration(review, narrowed, server.send, repairIds(), first);
        expect(server.sent.map(({ input }) => input.operationId)).toEqual([
          "op-1",
          "op-2",
          "repair-1",
        ]);
        expect(done).toMatchObject({ complete: true, needsReview: [] });
      });

      it("leaves a conflict or actual link drift to review", async () => {
        const conflict = setup({ serverB: 9 });
        const conflicted = await saveBotConfiguration(
          conflict.review,
          conflict.hosts,
          conflict.server.send,
          repairIds(),
        );
        expect(conflicted.needsReview).toEqual([key(envB)]);
        expect(missingBotReviewHosts(conflict.review, conflicted, [conflict.live(envC)])).toEqual(
          [],
        );

        const drift = setup();
        const first = await saveBotConfiguration(
          drift.review,
          drift.hosts,
          drift.server.send,
          repairIds(),
        );
        const moved = [host(envB, { links: { instructions: "g9" } }), drift.live(envC)];
        expect(missingBotReviewHosts(drift.review, first, moved)).toEqual([]);
        const held = await saveBotConfiguration(
          drift.review,
          moved,
          drift.server.send,
          repairIds(),
          first,
        );
        expect(held.needsReview).toContain(key(envB));
        expect(drift.server.send).toHaveBeenCalledTimes(2);
      });

      it("names nothing once the edit is complete", async () => {
        const { hosts, review, server, live } = setup();
        const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
        const restored = [live(envA), live(envB), live(envC)];
        const progress = await saveBotConfiguration(
          review,
          restored,
          server.send,
          repairIds(),
          first,
        );
        expect(progress.complete).toBe(true);
        expect(missingBotReviewHosts(review, progress, [live(envB), live(envC)])).toEqual([]);
      });
    });

    it("ignores a blocked review, which sends nothing", () => {
      const hosts = [host(envA), host(envB, { status: "offline" })];
      const review = editAll(hosts);
      expect(review.ready).toBe(false);
      expect(missingBotReviewHosts(review, null, [])).toEqual([]);
    });
  });

  it("never sends a patch the review did not cover", async () => {
    const hosts = [host(envA), host(envB)];
    const server = fakeHosts(hosts);
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "scheduling",
      "self",
      "once",
    );
    const reviewed = reviewBotConfiguration(draft, hosts, ids());
    const stray: BotConfigurationPatch = {
      environmentId: envB,
      input: { ...reviewed.patches[0]!.input, operationId: "op-stray" },
    };
    const tampered = { ...reviewed, patches: [...reviewed.patches, stray] };

    const progress = await saveBotConfiguration(tampered, hosts, server.send, repairIds());
    expect(server.sent).toEqual(reviewed.patches);
    expect(progress).toMatchObject({ complete: false, applied: [key(envA)], retry: [stray] });
  });

  it("refuses to send once a touched link group gained or lost a member", async () => {
    const hosts = [
      host(envA, { links: { scheduling: "g1" } }),
      host(envB, { links: { scheduling: "g1" } }),
      host(envC, { links: { scheduling: "g1" } }),
    ];
    const review = reviewBotConfiguration(
      editBotField(
        createBotConfigurationDraft(hosts, [key(envA)]),
        "scheduling",
        "self",
        "withLinked",
      ),
      hosts,
      ids(),
    );
    expect(review.patches).toHaveLength(3);
    const server = fakeHosts(hosts);

    const joined = [...hosts, host(envD, { links: { scheduling: "g1" } })];
    expect(await saveBotConfiguration(review, joined, server.send, repairIds())).toMatchObject({
      complete: false,
      needsReview: [key(envD)],
    });
    const left = [hosts[0]!, hosts[1]!, host(envC)];
    expect(await saveBotConfiguration(review, left, server.send, repairIds())).toMatchObject({
      needsReview: [key(envC)],
    });
    expect(
      await saveBotConfiguration(review, hosts.slice(0, 2), server.send, repairIds()),
    ).toMatchObject({ needsReview: [key(envC)] });
    expect(server.send).not.toHaveBeenCalled();
  });

  it("refuses a link-only change once the third host moved to another group", async () => {
    const hosts = [
      host(envA, { links: { instructions: "g1" } }),
      host(envB),
      host(envC, { links: { instructions: "g1" } }),
    ];
    const review = reviewBotConfiguration(
      editBotField(
        createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
        "instructions",
        "Watch the queue twice",
        "linked",
      ),
      hosts,
      ids(),
    );
    const server = fakeHosts(hosts);
    const moved = [hosts[0]!, hosts[1]!, host(envC, { links: { instructions: "g7" } })];

    const progress = await saveBotConfiguration(review, moved, server.send, repairIds());
    expect(server.send).not.toHaveBeenCalled();
    expect(progress.needsReview).toEqual([key(envC)]);
  });

  it("continues a partial link edit from live state that shows its own applied patches", async () => {
    const hosts = [host(envA), host(envB)];
    const review = editAll(hosts, "linked");
    const server = fakeHosts(hosts);
    server.lose(envB);

    const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
    expect(first.retry).toEqual([review.patches[1]]);

    const second = await saveBotConfiguration(
      review,
      server.live(),
      server.send,
      repairIds(),
      first,
    );
    expect(second).toMatchObject({ complete: true, needsReview: [], retry: [] });
    expect(server.sent.map(({ input }) => input.operationId)).toEqual(["op-1", "op-2", "op-2"]);
    expect(server.live().map(({ links }) => links.scheduling)).toEqual(["group-1", "group-1"]);
  });

  describe("deferred link repairs", () => {
    const setup = () => {
      const hosts = [
        host(envA, { links: { name: "g1" } }),
        host(envC, { links: { name: "g1" }, status: "offline" }),
      ];
      const review = reviewBotConfiguration(
        editBotField(createBotConfigurationDraft(hosts, [key(envA)]), "name", "Only here", "once"),
        hosts,
        ids(),
      );
      return { hosts, review, server: fakeHosts(hosts) };
    };
    const online = (revision = 3) => host(envC, { links: { name: "g1" }, revision });

    it("repairs once the host is back and resends the same repair after a lost reply", async () => {
      const { hosts, review, server } = setup();
      const repair = repairIds();

      const first = await saveBotConfiguration(review, hosts, server.send, repair);
      expect(first).toMatchObject({ complete: false, applied: [key(envA)], retry: [] });
      expect(first.deferred).toEqual(review.deferred);

      server.lose(envC);
      const back = [server.live()[0]!, online()];
      const second = await saveBotConfiguration(review, back, server.send, repair, first);
      expect(second).toMatchObject({ complete: false, applied: [key(envA)], needsReview: [] });
      expect(second.retry).toEqual([
        {
          environmentId: envC,
          input: {
            version: 1,
            operationId: "repair-1",
            botId: "scout",
            expectedRevision: 3,
            links: [{ field: "name", linkGroupId: null }],
          },
        },
      ]);

      const third = await saveBotConfiguration(review, back, server.send, repair, second);
      expect(server.sent.map(({ input }) => input.operationId)).toEqual([
        "op-1",
        "repair-1",
        "repair-1",
      ]);
      expect(third).toMatchObject({
        complete: true,
        applied: [key(envA), key(envC)],
        deferred: [],
        retry: [],
      });
      expect(third.results.get(key(envC))).toMatchObject({ status: "applied", replayed: true });

      await saveBotConfiguration(review, server.live(), server.send, repair, third);
      expect(server.send).toHaveBeenCalledTimes(3);
    });

    it("holds a repair whose host is gone and resends the same repair once it returns", async () => {
      const { hosts, review, server } = setup();
      const repair = repairIds();
      const first = await saveBotConfiguration(review, hosts, server.send, repair);
      server.lose(envC);
      const applied = server.live()[0]!;
      const back = [applied, online()];
      const lost = await saveBotConfiguration(review, back, server.send, repair, first);
      expect(lost.retry.map(({ input }) => input.operationId)).toEqual(["repair-1"]);

      const held = await saveBotConfiguration(review, [applied], server.send, repair, lost);
      expect(server.send).toHaveBeenCalledTimes(2);
      expect(held).toMatchObject({
        complete: false,
        applied: [key(envA)],
        needsReview: [key(envC)],
        deferred: review.deferred,
      });
      expect(held.retry).toEqual(lost.retry);

      const resumed = await saveBotConfiguration(review, back, server.send, repair, held);
      expect(server.sent.map(({ input }) => input.operationId)).toEqual([
        "op-1",
        "repair-1",
        "repair-1",
      ]);
      expect(resumed).toMatchObject({
        complete: true,
        applied: [key(envA), key(envC)],
        needsReview: [],
      });
    });

    it("counts a repair done without sending when the host already left the group", async () => {
      const { hosts, review, server } = setup();
      const first = await saveBotConfiguration(review, hosts, server.send, repairIds());
      const back = [server.live()[0]!, host(envC, { links: { name: "g4" } })];

      const second = await saveBotConfiguration(review, back, server.send, repairIds(), first);
      expect(server.send).toHaveBeenCalledTimes(1);
      expect(second).toMatchObject({ complete: true, applied: [key(envA), key(envC)] });
    });

    it("holds repairs until every patch applied", async () => {
      const { hosts, review } = setup();
      const server = fakeHosts([host(envA, { links: { name: "g1" }, revision: 9 }), hosts[1]!]);

      const progress = await saveBotConfiguration(
        review,
        [hosts[0]!, online()],
        server.send,
        repairIds(),
      );
      expect(server.sent.map(({ environmentId }) => environmentId)).toEqual([envA]);
      expect(progress).toMatchObject({
        complete: false,
        needsReview: [key(envA)],
        deferred: review.deferred,
      });
    });

    it("stops at a conflicting repair", async () => {
      const { hosts, review } = setup();
      const server = fakeHosts([hosts[0]!, online(8)]);
      const first = await saveBotConfiguration(review, hosts, server.send, repairIds());

      const second = await saveBotConfiguration(
        review,
        [server.live()[0]!, online(3)],
        server.send,
        repairIds(),
        first,
      );
      expect(second).toMatchObject({ complete: false, needsReview: [key(envC)] });
      await saveBotConfiguration(
        review,
        [server.live()[0]!, online(8)],
        server.send,
        repairIds(),
        second,
      );
      expect(server.send).toHaveBeenCalledTimes(2);
    });
  });

  it("ignores receipts for another operation and keeps the patch for retry", async () => {
    const hosts = [host(envA)];
    const review = editAll(hosts);
    const send = vi.fn(async (patch: BotConfigurationPatch): Promise<BotConfigPatchResult> => ({
      status: "applied",
      version: 1,
      operationId: "someone-else",
      botId: patch.input.botId,
      revision: 4,
      changedFields: [],
      linkChangedFields: [],
      appliedAt: "2026-12-20T00:00:00.000Z",
      replayed: false,
    }));

    const progress = await saveBotConfiguration(review, hosts, send, repairIds());
    expect(progress).toMatchObject({ complete: false, applied: [], retry: review.patches });
    expect(progress.results.size).toBe(0);
  });

  it("keeps other hosts' answers when send throws before returning a promise", async () => {
    const hosts = [host(envA), host(envB)];
    const review = editAll(hosts);
    const server = fakeHosts(hosts);
    const send = (patch: BotConfigurationPatch) => {
      if (patch.environmentId === envB) throw new Error("socket closed");
      return server.send(patch);
    };

    const progress = await saveBotConfiguration(review, hosts, send, repairIds());
    expect(progress).toMatchObject({ complete: false, applied: [key(envA)], needsReview: [] });
    expect(progress.retry).toEqual([review.patches[1]]);
  });

  describe("progress from another review", () => {
    const linked = (status: BotConfigurationHost["status"] = "ready") => [
      host(envA, { links: { name: "g1" } }),
      host(envC, { links: { name: "g1" }, status }),
    ];
    const prefixed = (prefix: string) => {
      let operation = 0;
      return {
        newGroupId: () => `${prefix}-group`,
        newOperationId: () => `${prefix}-${++operation}`,
      };
    };
    const repairEdit = (hosts: readonly BotConfigurationHost[], prefix: string) =>
      reviewBotConfiguration(
        editBotField(createBotConfigurationDraft(hosts, [key(envA)]), "name", "Only here", "once"),
        hosts,
        prefixed(prefix),
      );

    it("does not count another review's applied host as this review's repair", async () => {
      const ready = [host(envA), host(envC)];
      const earlier = editAll(ready);
      const earlierProgress = await saveBotConfiguration(
        earlier,
        ready,
        fakeHosts(ready).send,
        repairIds(),
      );
      expect(earlierProgress.applied).toEqual([key(envA), key(envC)]);

      const review = repairEdit(linked("offline"), "b");
      expect(review.deferred).toHaveLength(1);
      const server = fakeHosts(linked());
      const progress = await saveBotConfiguration(
        review,
        linked(),
        server.send,
        prefixed("b-repair"),
        earlierProgress,
      );
      expect(server.sent.map(({ input }) => input.operationId)).toEqual(["b-1", "b-repair-1"]);
      expect(progress).toMatchObject({ complete: true, applied: [key(envA), key(envC)] });
      expect(progress.review).toBe(review);
      expect(server.live().map(({ links }) => links.name)).toEqual([undefined, undefined]);

      await saveBotConfiguration(review, server.live(), server.send, repairIds(), {
        ...progress,
      });
      expect(server.send).toHaveBeenCalledTimes(2);
    });

    it("never resends another review's pending repair", async () => {
      const earlier = repairEdit(linked("offline"), "a");
      const earlierServer = fakeHosts(linked());
      const earlierIds = prefixed("a-repair");
      const first = await saveBotConfiguration(
        earlier,
        linked("offline"),
        earlierServer.send,
        earlierIds,
      );
      earlierServer.lose(envC);
      const pending = await saveBotConfiguration(
        earlier,
        linked(),
        earlierServer.send,
        earlierIds,
        first,
      );
      expect(pending.retry.map(({ input }) => input.operationId)).toEqual(["a-repair-1"]);

      const review = repairEdit(linked("offline"), "b");
      const server = fakeHosts(linked());
      const ids = prefixed("b-repair");
      server.lose(envC);
      const lost = await saveBotConfiguration(review, linked(), server.send, ids, pending);
      expect(lost.retry.map(({ input }) => input.operationId)).toEqual(["b-repair-1"]);

      // Before the client sees C's new revision, a retry resends the same repair for its receipt.
      const retried = await saveBotConfiguration(review, linked(), server.send, ids, lost);
      expect(server.sent.map(({ input }) => input.operationId)).toEqual([
        "b-1",
        "b-repair-1",
        "b-repair-1",
      ]);
      expect(retried).toMatchObject({ complete: true, applied: [key(envA), key(envC)] });
      expect(retried.results.get(key(envC))).toMatchObject({ replayed: true });
    });
  });

  it("sends nothing for a blocked review and refuses a second save of one review at once", async () => {
    const offline = [host(envA, { status: "offline" })];
    const server = fakeHosts(offline);
    expect(
      await saveBotConfiguration(editAll(offline), offline, server.send, repairIds()),
    ).toMatchObject({ complete: false, retry: [] });
    expect(server.send).not.toHaveBeenCalled();

    const hosts = [host(envA)];
    const review = editAll(hosts);
    const pending = saveBotConfiguration(review, hosts, server.send, repairIds());
    await expect(saveBotConfiguration(review, hosts, server.send, repairIds())).rejects.toThrow();
    expect((await pending).complete).toBe(true);
    expect(server.send).toHaveBeenCalledTimes(1);
  });
});

describe("configuration hosts", () => {
  const catalog = (revision: number, model: string) =>
    decodeCatalog({
      bots: [
        {
          ...bot(),
          modelSelection: { instanceId: "codex-work", model },
          skills: ["local-skill"],
        },
      ],
      botIdentities: [
        {
          botId: "scout",
          logicalBotId: "scout",
          revision,
          fieldLinks: [{ field: "instructions", linkGroupId: "g1" }],
        },
      ],
      botFeatures: { skills: true, cloud: true, fleetVersion: 1, configPatchVersion: 1 },
      tasks: [],
    });
  const provider = (instanceId: string, enabled = true) =>
    decodeProvider({
      instanceId,
      driver: "codex",
      enabled,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-20T00:00:00.000Z",
      models: [
        {
          slug: "gpt-next",
          name: "GPT Next",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
              { id: "fast", label: "Fast", type: "boolean" },
            ],
          },
        },
        { slug: "gpt-test", name: "GPT Test", isCustom: false, capabilities: null },
      ],
    });

  it("derives each installation's revision, links, status and own provider's models", () => {
    const source = (environmentId: EnvironmentId, revision: number, canPatch = true) => ({
      environmentId,
      connected: true,
      catalog: AsyncResult.success(catalog(revision, "gpt-test")),
      fleet: null,
      canPatch,
    });
    const fleet = buildBotFleet(
      [
        source(envA, 4),
        source(envB, 2, false),
        { ...source(envC, 6), connected: false },
        source(envD, 1),
      ],
      { window: "24h" },
    );
    const providers = new Map([
      [envA, [provider("codex"), provider("codex-work")]],
      [envB, [provider("codex-work", false)]],
      [envC, [provider("codex")]],
    ]);

    const hosts = botConfigurationHosts(fleet.bots[0]!, fleet.hosts, providers);

    expect(
      hosts.map(({ environmentId, revision, configPatchVersion, links, status }) => ({
        environmentId,
        revision,
        configPatchVersion,
        links,
        status,
      })),
    ).toEqual([
      {
        environmentId: envA,
        revision: 4,
        configPatchVersion: 1,
        links: { instructions: "g1" },
        status: "ready",
      },
      {
        environmentId: envB,
        revision: 2,
        configPatchVersion: 1,
        links: { instructions: "g1" },
        status: "denied",
      },
      {
        environmentId: envC,
        revision: 6,
        configPatchVersion: 1,
        links: { instructions: "g1" },
        status: "stale",
      },
      {
        environmentId: envD,
        revision: 1,
        configPatchVersion: 1,
        links: { instructions: "g1" },
        status: "ready",
      },
    ]);
    expect(hosts[0]!.models).toEqual([
      {
        model: "gpt-next",
        options: [
          { id: "effort", values: ["low", "high"] },
          { id: "fast", values: [true, false] },
        ],
      },
      { model: "gpt-test", options: [] },
    ]);
    expect(hosts.slice(1).map(({ models }) => models)).toEqual([[], [], undefined]);
    expect(hosts[0]!.bot.skills).toEqual(["local-skill"]);

    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "modelSelection",
      { model: "gpt-next", options: [{ id: "effort", value: "high" }] },
      "once",
    );
    expect(reviewBotConfiguration(draft, hosts, ids()).patches).toMatchObject([
      {
        environmentId: envA,
        input: {
          expectedRevision: 4,
          set: {
            modelSelection: {
              instanceId: "codex-work",
              model: "gpt-next",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
      },
    ]);
  });
});
