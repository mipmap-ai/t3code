import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot, UltraBotIdentity } from "@t3tools/contracts/scheduledTask";
import { expect, it } from "vite-plus/test";

import { groupBotsByIdentity, installationKey } from "./botIdentity.ts";

const mini = EnvironmentId.make("env-mini");
const air = EnvironmentId.make("env-air");
const karen = EnvironmentId.make("env-karen");

const bot = (id: string, name: string): UltraBot => ({
  id,
  name,
  description: "",
  instructions: "Do the job",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
});

const identity = (botId: string, revision: number, logicalBotId = botId): UltraBotIdentity => ({
  botId,
  logicalBotId,
  revision,
});

it("keeps mirrors together and same-name unrelated Bots apart across three hosts", () => {
  const installations = [
    { environmentId: karen, bot: bot("mirror", "Scout renamed") },
    { environmentId: mini, bot: bot("mirror", "Scout") },
    { environmentId: air, bot: bot("mirror", "Scout") },
    { environmentId: mini, bot: bot("triage-a", "Triage") },
    { environmentId: air, bot: bot("triage-b", "Triage") },
  ];
  const identities = new Map([
    [mini, [identity("mirror", 4), identity("triage-a", 1)]],
    [air, [identity("mirror", 2), identity("triage-b", 7)]],
    // An older host reports no identities; its Bot keeps its own id.
    [karen, undefined],
  ]);

  const { bots, nameMatches } = groupBotsByIdentity(installations, identities);

  expect(bots.map((entry) => entry.logicalBotId)).toEqual(["mirror", "triage-a", "triage-b"]);
  const mirror = bots[0]!;
  expect(mirror.installations.map((entry) => entry.environmentId)).toEqual([air, karen, mini]);
  expect([...mirror.revisions]).toEqual([
    [installationKey(air, "mirror"), 2],
    [installationKey(mini, "mirror"), 4],
  ]);
  expect(nameMatches).toEqual([["triage-a", "triage-b"]]);

  // Removing a host leaves the remaining installations and identities unchanged.
  const withoutAir = groupBotsByIdentity(
    installations.filter((entry) => entry.environmentId !== air),
    identities,
  );
  expect(withoutAir.bots.map((entry) => entry.logicalBotId)).toEqual(["mirror", "triage-a"]);
  expect(withoutAir.bots[0]!.installations.map((entry) => entry.environmentId)).toEqual([
    karen,
    mini,
  ]);
  expect(withoutAir.nameMatches).toEqual([]);
});

it("follows an explicit host link and never merges two installations on one host", () => {
  const { bots } = groupBotsByIdentity(
    [
      { environmentId: mini, bot: bot("scout", "Scout") },
      { environmentId: air, bot: bot("scout-air", "Scout (Air)") },
      { environmentId: air, bot: bot("scout-air-2", "Scout (Air) copy") },
    ],
    new Map([
      [mini, [identity("scout", 1)]],
      [air, [identity("scout-air", 3, "scout"), identity("scout-air-2", 1, "scout")]],
    ]),
  );
  expect(bots.map((entry) => [entry.logicalBotId, entry.installations.length])).toEqual([
    [installationKey(air, "scout-air-2"), 1],
    ["scout", 2],
  ]);
});
