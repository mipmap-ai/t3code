import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { newBotDestinations } from "./botNewDestinations";
import { startNewBotDraft, toggleNewBotHost } from "./botNewBot";

it("allows a ready destination and keeps a hidden selection removable after filtering", () => {
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const c = EnvironmentId.make("c");
  const contexts = new Map([
    [a, { unavailable: null }],
    [c, { unavailable: "offline" as const }],
  ]);
  const draft = toggleNewBotHost(startNewBotDraft("scout"), b);
  expect(newBotDestinations(contexts, draft.hosts)).toMatchObject([
    { environmentId: a, disabled: false, unavailable: null },
    { environmentId: c, disabled: true, unavailable: "offline" },
    { environmentId: b, disabled: false, unavailable: undefined },
  ]);
  expect(
    newBotDestinations(contexts, toggleNewBotHost(draft, b).hosts).map((h) => h.environmentId),
  ).toEqual([a, c]);
});
