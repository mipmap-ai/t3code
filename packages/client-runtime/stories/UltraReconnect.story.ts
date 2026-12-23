import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { HostRef, StoryStep } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Connection } = Story;

/** Lets each listed attempt fail, checking how long the client then waits before the next one. */
const expectRetryWaits = (host: HostRef, waits: ReadonlyArray<number>): StoryStep =>
  Story.do(`retries after ${waits.join(", ")} ms`, (state) =>
    Effect.gen(function* () {
      for (const [index, wait] of waits.entries()) {
        const waiting = yield* state.awaitState(
          host.environmentId,
          (current) => current.phase === "backoff" && current.attempt === index + 1,
        );
        expect((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBe(wait);
        if (index < waits.length - 1) yield* TestClock.adjust(wait);
      }
    }),
  );

describe("Spec: Ultra Reconnect", () => {
  it.effect("reconnects within 30 seconds of a host coming back after a long outage", () => {
    const host = Story.Host.define("env-long-outage", {
      label: "Long Outage",
      httpBaseUrl: "https://long-outage.example.test",
    });
    return Story.make({ name: "ultra-retry-ceiling", hosts: [host] })(
      Connection.setEndpoint(host, { failSocketOpen: true }),
      Story.Client.registerBearer(host),
      expectRetryWaits(
        host,
        [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000],
      ),
      Connection.setEndpoint(host, { failSocketOpen: false }),
      Story.advance("30 seconds"),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
    );
  });

  it.effect("starts the retry ladder over when the network comes back", () => {
    const host = Story.Host.define("env-network-return", {
      label: "Network Return",
      httpBaseUrl: "https://network-return.example.test",
      dpopEnabled: true,
    });
    return Story.make({
      name: "ultra-retry-ladder-restarts",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    })(
      Story.Relay.linkHost(host),
      Connection.setEndpoint(host, { failSocketOpen: true }),
      Story.Client.registerRelay(host),
      expectRetryWaits(host, [2_000, 4_000, 8_000, 16_000, 30_000]),
      Story.Network.setStatus("offline"),
      Story.Client.awaitPhase(host, "offline"),
      Story.Network.setStatus("online"),
      // A network that just came back often fails its first attempt, so the next one comes soon.
      expectRetryWaits(host, [2_000]),
      Connection.setEndpoint(host, { failSocketOpen: false }),
      Story.advance("2 seconds"),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
    );
  });
});
