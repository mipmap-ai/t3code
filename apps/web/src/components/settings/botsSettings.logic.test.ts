import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { configureDestinations, resolveConfigureDestination } from "./botsSettings.logic";

const laptop = EnvironmentId.make("laptop");
const secondary = EnvironmentId.make("secondary");
const readOnly = EnvironmentId.make("read-only");
const installation = (environmentId: EnvironmentId, writable: boolean) => ({
  writable,
  health: { environmentId },
});

describe("Configure destinations", () => {
  const installations = [
    installation(laptop, true),
    installation(readOnly, false),
    installation(secondary, true),
  ];

  it("offers only hosts this client can edit", () => {
    expect(configureDestinations(installations)).toEqual([
      installation(laptop, true),
      installation(secondary, true),
    ]);
  });

  it("resolves exactly the chosen host and never substitutes a peer", () => {
    expect(resolveConfigureDestination(installations, secondary)).toBe(installations[2]);
    expect(resolveConfigureDestination(installations, readOnly)).toBeUndefined();
    expect(resolveConfigureDestination([installation(laptop, true)], secondary)).toBeUndefined();
  });
});
