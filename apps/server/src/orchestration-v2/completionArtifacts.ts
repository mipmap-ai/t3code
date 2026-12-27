import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

// These tools also publish their text in structured plan records. Keep the tool
// lifecycle but never expose a second, unchecked copy of its arguments or result.
const planTools = new Set(["ExitPlanMode", "TodoWrite", "TaskCreate", "TaskUpdate", "update_plan"]);

export function carriesArtifact(event: ProviderAdapterEvent): boolean {
  if (event.type === "plan.updated") return true;
  if (event.type !== "turn_item.updated") return false;
  const item = event.turnItem;
  switch (item.type) {
    case "proposed_plan":
    case "todo_list":
    case "reasoning":
      return true;
    case "compaction":
    case "handoff":
      return Boolean(item.summary || item.title);
    case "dynamic_tool":
      return item.toolName !== null && planTools.has(item.toolName);
    default:
      return false;
  }
}

function todoText(todo: {
  readonly explanation?: string | undefined;
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
}) {
  return [todo.explanation, ...todo.steps.map((step) => step.text)].filter(Boolean).join("\n");
}

export const filterArtifact = Effect.fnUntraced(function* (
  event: ProviderAdapterEvent,
  check: (text: string, key: string) => Effect.Effect<boolean>,
): Effect.fn.Return<ProviderAdapterEvent | undefined> {
  if (event.type === "plan.updated") {
    const { plan } = event;
    if (plan.kind === "proposed_plan" && plan.status === "draft") return undefined;
    const text = plan.kind === "proposed_plan" ? plan.markdown : todoText(plan);
    return !text || (yield* check(text, "plan:" + plan.id)) ? event : undefined;
  }
  if (event.type !== "turn_item.updated") return event;
  const item = event.turnItem;
  if (item.type === "dynamic_tool" && carriesArtifact(event)) {
    return { ...event, turnItem: { ...item, title: null, input: null, output: null } };
  }
  if (item.type === "compaction" || item.type === "handoff") {
    const { summary, ...rest } = item;
    const text = [item.title, summary].filter(Boolean).join("\n\n");
    return !text || (yield* check(text, "summary:" + item.id))
      ? event
      : { ...event, turnItem: { ...rest, title: null } };
  }
  if (item.type !== "proposed_plan" && item.type !== "todo_list" && item.type !== "reasoning")
    return event;
  if (item.type !== "todo_list" && item.streaming) return undefined;
  const key = item.type === "reasoning" ? "reasoning:" + item.id : "plan:" + item.planId;
  const body =
    item.type === "proposed_plan"
      ? item.markdown
      : item.type === "reasoning"
        ? item.text
        : todoText(item);
  const text = [item.title, body].filter(Boolean).join("\n\n");
  return !text || (yield* check(text, key)) ? event : undefined;
});
