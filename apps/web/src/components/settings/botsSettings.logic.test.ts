import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { hasKeptConfigureSession, startConfigureSession } from "./bots/botConfigure.logic";
import { configureDestinations, configureEntry } from "./botsSettings.logic";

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
});

describe("Configure entry", () => {
  const laptopOnly = [installation(laptop, true)];

  it("edits a lone writable installation in place when no multi-host save is kept", () => {
    expect(configureEntry(laptopOnly, false)).toEqual({
      kind: "edit",
      installation: installation(laptop, true),
    });
    expect(
      configureEntry([installation(laptop, true), installation(readOnly, false)], false),
    ).toEqual({ kind: "configure" });
    expect(configureEntry([installation(readOnly, false)], false)).toBeNull();
    expect(configureEntry([], false)).toBeNull();
  });

  it("treats a clean multi-host session like no session once the scope narrows", () => {
    const clean = { ...startConfigureSession([]), stage: "compare" as const };
    const kept = hasKeptConfigureSession(clean);
    expect(configureEntry(laptopOnly, kept)).toEqual({
      kind: "edit",
      installation: installation(laptop, true),
    });
    expect(configureEntry([installation(readOnly, false)], kept)).toBeNull();
    expect(configureEntry([], kept)).toBeNull();
  });

  it("reopens a kept multi-host save after the scope narrows to one host or loses edit access", () => {
    // A two-host save left B owing a reply; B is now hidden, so only A shows.
    expect(configureEntry(laptopOnly, true)).toEqual({ kind: "configure" });
    expect(configureEntry([installation(readOnly, false)], true)).toEqual({ kind: "configure" });
    expect(configureEntry([], true)).toEqual({ kind: "configure" });
  });
});
