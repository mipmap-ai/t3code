import {
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { browserBotMutationStore, useBotMutationEntries } from "../../../state/botMutationStore";
import { BotMutationProgress } from "./BotMutationProgress";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const destinations: BotMutationDestination[] = [envA, envB].map((environmentId) => ({
  environmentId,
  connected: true,
  canMutate: true,
  mutationVersion: 1,
}));
const labels: Record<string, string> = { [envA]: "Studio", [envB]: "Laptop" };

const PLAN_ID = "mirror-mismatch-test";

function Progress() {
  const entry = useBotMutationEntries().get(PLAN_ID);
  if (!entry) return null;
  return (
    <BotMutationProgress
      entry={entry}
      title="Add trigger"
      destinations={destinations}
      environmentLabel={(environmentId) => labels[environmentId] ?? environmentId}
      onRetry={() => {}}
    />
  );
}

it("lets a mismatched signed mirror be re-entered without showing either secret", async () => {
  let operation = 0;
  const planned = planBotMutation(
    {
      planId: PLAN_ID,
      logicalBotId: "scout",
      hosts: [envA, envB].map((environmentId) => ({
        kind: "triggers" as const,
        environmentId,
        botId: "scout",
        cloudMode: "any" as const,
        changes: [
          {
            type: "create" as const,
            match: "hook",
            trigger: {
              title: "Deploy hook",
              prompt: "{{body}}",
              enabled: true,
              schedule: {
                type: "webhook" as const,
                signature: {
                  header: "x-hub-signature-256",
                  encoding: "hex" as const,
                  prefix: "sha256=",
                  secret: "planned-secret",
                },
              },
            },
          },
        ],
      })),
    },
    {
      newOperationId: () => `op-${++operation}`,
      newTriggerId: () => ScheduledTaskId.make(`trigger-${operation}`),
    },
  );
  if (!planned.ok) throw new Error(JSON.stringify(planned.issues));
  const bots = browserBotMutationStore();
  // After a restart the secrets are re-entered; the second one is a typo.
  await bots.begin(
    startBotMutationProgress(planned.plan),
    new Map([
      ["op-1", { secret: "right-secret" }],
      ["op-2", { secret: "typo-secret" }],
    ]),
  );

  await using _plan = { [Symbol.asyncDispose]: () => bots.discard(PLAN_ID) };
  await using screen = await render(<Progress />);

  await expect.element(screen.getByLabelText("New signing secret for Studio")).toBeVisible();
  const laptop = screen.getByLabelText("New signing secret for Laptop");
  await expect.element(laptop).toBeVisible();
  expect(screen.container.textContent).not.toMatch(/right-secret|typo-secret|planned-secret/);
  expect(laptop.element()).toHaveValue("");
  expect(screen.getByRole("button", { name: "Retry unfinished steps" }).query()).toBeNull();

  await userEvent.fill(laptop, "right-secret");
  await userEvent.click(screen.getByRole("button", { name: "Use for this step" }).nth(1));

  await expect
    .element(screen.getByRole("button", { name: "Retry unfinished steps" }))
    .toBeVisible();
  expect(screen.getByLabelText(/signing secret for/i).query()).toBeNull();
  expect(bots.getSnapshot().get(PLAN_ID)?.credentials.get("op-2")).toEqual({
    secret: "right-secret",
  });
  expect(screen.container.textContent).not.toMatch(/right-secret/);
});
