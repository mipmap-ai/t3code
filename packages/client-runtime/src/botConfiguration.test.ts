import {
  BotConfigPatchInput,
  type BotConfigPatchResult,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type UltraBot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  botFieldLinks,
  botHostKey,
  compareBotField,
  createBotConfigurationDraft,
  editBotField,
  resolveLinkRepair,
  reviewBotConfiguration,
  settleBotConfiguration,
  type BotConfigurationHost,
  type BotConfigurationReview,
  type BotFieldLinks,
} from "./botConfiguration.ts";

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
