import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { BotFleetBot } from "./botFleet.ts";

const decodeBot = Schema.decodeUnknownSync(BotFleetBot);
const encodeBot = Schema.encodeSync(BotFleetBot);

const counts = {
  completed: 0,
  failed: 1,
  timedOut: 0,
  interrupted: 0,
  cancelled: 0,
  neverStarted: 0,
  refused: 0,
  dispatchFailed: 0,
};
const run = (executionId: string, outcome: string) => ({
  executionId,
  outcome,
  occurredAt: "2026-12-20T11:00:00.000Z",
  triggerId: "trigger-1",
  origin: "trigger",
  configRevision: 2,
});
const bot = {
  botId: "bot-1",
  logicalBotId: "bot-1",
  revision: 2,
  enabled: true,
  active: 0,
  queued: 0,
  totals: counts,
  buckets: [],
  latest: run("e2", "failed"),
  lastCompleted: null,
  lastProblem: run("e2", "failed"),
  latestByTrigger: [run("e2", "failed")],
  lastDispatchProblem: {
    kind: "refused",
    reason: "policy",
    executionId: null,
    occurredAt: "2026-12-20T10:00:00.000Z",
    triggerId: null,
  },
  fieldLinks: [],
};

it("drops only an evidence slot a newer host fills with an unknown outcome or kind", () => {
  expect(encodeBot(decodeBot(bot))).toEqual(bot);

  const decoded = decodeBot({
    ...bot,
    latest: run("e3", "paused_by_policy"),
    latestByTrigger: [run("e3", "paused_by_policy"), run("e2", "failed")],
    lastDispatchProblem: { ...bot.lastDispatchProblem, kind: "deferred" },
  });
  expect(decoded).toEqual({
    ...bot,
    latest: null,
    lastDispatchProblem: null,
  });
  expect(encodeBot(decoded)).toEqual({ ...bot, latest: null, lastDispatchProblem: null });
});
