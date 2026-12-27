import { assert, it } from "@effect/vitest";
import { NodeId, PlanId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { carriesArtifact, filterArtifact } from "./completionArtifacts.ts";

const driver = ProviderDriverKind.make("test");
const now = DateTime.makeUnsafe(0);
const plan = {
  id: PlanId.make("proposal"),
  threadId: ThreadId.make("thread"),
  nodeId: NodeId.make("node"),
  runId: null,
  status: "active",
} as const;
const item = {
  ...plan,
  id: TurnItemId.make("item"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  status: "completed",
  startedAt: now,
  updatedAt: now,
  completedAt: now,
} as const;
const claim = "The build passed.";
const check = (text: string) => Effect.succeed(!text.includes(claim));

it.effect("checks both copies of proposals and to-do text before storing either", () =>
  Effect.gen(function* () {
    const proposal = {
      type: "proposed_plan",
      planId: plan.id,
      markdown: claim,
      streaming: false,
    } as const;
    const todo = {
      steps: [{ id: "step", text: "Test", status: "completed" }],
      explanation: claim,
    } as const;
    const events: ProviderAdapterEvent[] = [
      { type: "plan.updated", driver, plan: { ...plan, kind: "proposed_plan", markdown: claim } },
      { type: "turn_item.updated", driver, turnItem: { ...item, ...proposal } },
      { type: "plan.updated", driver, plan: { ...plan, kind: "todo_list", ...todo } },
      {
        type: "turn_item.updated",
        driver,
        turnItem: { ...item, type: "todo_list", planId: plan.id, ...todo },
      },
      {
        type: "plan.updated",
        driver,
        plan: { ...plan, kind: "todo_list", steps: [{ ...todo.steps[0], text: claim }] },
      },
      {
        type: "turn_item.updated",
        driver,
        turnItem: { ...item, type: "reasoning", text: claim, streaming: false },
      },
    ];
    for (const event of events) {
      assert.isTrue(carriesArtifact(event));
      assert.isUndefined(yield* filterArtifact(event, check));
      assert.equal(yield* filterArtifact(event, () => Effect.succeed(true)), event);
    }
  }),
);

it.effect(
  "holds partial text and strips unchecked copies without losing tool or compaction status",
  () =>
    Effect.gen(function* () {
      const partial: ProviderAdapterEvent[] = [
        {
          type: "plan.updated",
          driver,
          plan: { ...plan, kind: "proposed_plan", markdown: claim, status: "draft" },
        },
        {
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...item,
            type: "proposed_plan",
            planId: plan.id,
            markdown: claim,
            streaming: true,
          },
        },
        {
          type: "turn_item.updated",
          driver,
          turnItem: { ...item, type: "reasoning", text: claim, streaming: true },
        },
      ];
      for (const event of partial) {
        assert.isUndefined(yield* filterArtifact(event, () => Effect.die("partial snapshot")));
      }
      const mirrors: ProviderAdapterEvent[] = [
        {
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...item,
            type: "dynamic_tool",
            toolName: "ExitPlanMode",
            input: { plan: claim },
            output: claim,
          },
        },
        {
          type: "turn_item.updated",
          driver,
          turnItem: { ...item, type: "compaction", driver, summary: claim },
        },
      ];
      for (const event of mirrors) {
        assert.isTrue(carriesArtifact(event));
        const filtered = yield* filterArtifact(event, check);
        assert.equal(
          filtered?.type === "turn_item.updated" && filtered.turnItem.status,
          "completed",
        );
        assert.notInclude(JSON.stringify(filtered), claim);
      }
    }),
);
